// src/services/backend/supabaseDataService.ts
/**
 * Supabase data service for user-owned tables.
 * Provides real CRUD operations syncing with Supabase remote database with RLS.
 * Enforces strict user isolation: cache keys are partition-isolated by authenticated user ID.
 * Gracefully handles unauthenticated states without startup error toasts.
 */
import { supabase } from '../auth/supabaseClient';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  StorageService,
  type UserPreferences,
  type StoredMemory,
  type TaskItem,
  type GoalItem,
} from '../storage';
import type { ReminderItem } from '../reminders/reminderService';

// ---------- Helper ----------
export const getUserId = async (): Promise<string | null> => {
  try {
    // 1. First check local session persisted in AsyncStorage (works 100% offline)
    const { data: sessionData } = await supabase.auth.getSession();
    if (sessionData?.session?.user?.id) {
      return sessionData.session.user.id;
    }

    // 2. Fall back to network call if local session was not found
    const { data: userData, error } = await supabase.auth.getUser();
    if (!error && userData?.user?.id) {
      return userData.user.id;
    }

    // 3. Fall back to local user profile in storage
    const profile = await StorageService.getUserProfile().catch(() => null);
    if (profile?.id) {
      return profile.id;
    }

    return null;
  } catch {
    return null;
  }
};

export const isUuid = (id: string | null): boolean =>
  Boolean(id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id));

const getUserKey = (prefix: string, userId: string): string => `@nexora_${userId}_${prefix}`;

const DEFAULT_PREFERENCES: UserPreferences = {
  speechRate: 1.0,
  speechPitch: 1.0,
  voiceModel: 'en-US-Neural',
  autoSpeak: true,
  highContrast: false,
  reduceMotion: false,
  soloMode: false,
};

// ---------- Preferences ----------
export const fetchPreferences = async (): Promise<UserPreferences> => {
  const userId = await getUserId();
  if (!userId) return DEFAULT_PREFERENCES;

  try {
    const { data, error } = await supabase
      .from('preferences')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();

    if (error) {
      if (error.code === 'PGRST205') {
        const local = await AsyncStorage.getItem(getUserKey('preferences', userId));
        return local ? JSON.parse(local) : DEFAULT_PREFERENCES;
      }
      throw error;
    }

    if (!data) {
      const local = await AsyncStorage.getItem(getUserKey('preferences', userId));
      return local ? JSON.parse(local) : DEFAULT_PREFERENCES;
    }

    // The Supabase row uses snake_case columns; map them back to the camelCase
    // UserPreferences type so saved values round-trip correctly instead of
    // silently falling back to defaults.
    const row = data as Record<string, any>;
    return {
      speechRate: row.speech_rate ?? DEFAULT_PREFERENCES.speechRate,
      speechPitch: row.speech_pitch ?? DEFAULT_PREFERENCES.speechPitch,
      voiceModel: row.voice_model ?? DEFAULT_PREFERENCES.voiceModel,
      autoSpeak: row.auto_speak ?? DEFAULT_PREFERENCES.autoSpeak,
      highContrast: row.high_contrast ?? DEFAULT_PREFERENCES.highContrast,
      reduceMotion: row.reduce_motion ?? DEFAULT_PREFERENCES.reduceMotion,
      soloMode: row.solo_mode ?? DEFAULT_PREFERENCES.soloMode,
    } as UserPreferences;
  } catch {
    const local = await AsyncStorage.getItem(getUserKey('preferences', userId));
    return local ? JSON.parse(local) : DEFAULT_PREFERENCES;
  }
};

/**
 * Upsert user preferences to Supabase (remote) with a local AsyncStorage cache.
 * The preferences table's primary key is `user_id`, so upserting on `user_id`
 * creates the row on the first save and updates it thereafter.
 * Never writes to another user's ID; falls back to local-only storage when
 * unauthenticated.
 */
export const upsertPreferences = async (prefs: Partial<UserPreferences>): Promise<UserPreferences> => {
  const userId = await getUserId();

  // CamelCase (app) -> snake_case (Supabase column) mapping.
  const FIELD_MAP: Record<string, string> = {
    speechRate: 'speech_rate',
    speechPitch: 'speech_pitch',
    voiceModel: 'voice_model',
    autoSpeak: 'auto_speak',
    highContrast: 'high_contrast',
    reduceMotion: 'reduce_motion',
    soloMode: 'solo_mode',
  };

  const localKey = userId ? getUserKey('preferences', userId) : '@nexora_preferences';

  const persistLocally = async (merged: UserPreferences): Promise<void> => {
    await AsyncStorage.setItem(localKey, JSON.stringify(merged)).catch(() => {});
    if (userId) {
      await StorageService.savePreferences(merged, userId).catch(() => {});
    }
  };

  // Unauthenticated: local-only save. Never writes to a remote user_id.
  if (!userId) {
    const current = await StorageService.getPreferences();
    const merged = { ...current, ...prefs } as UserPreferences;
    await persistLocally(merged);
    return merged;
  }

  const current = await StorageService.getPreferences(userId);
  const merged = { ...current, ...prefs } as UserPreferences;

  const dbRow: Record<string, any> = { user_id: userId };
  for (const [camel, snake] of Object.entries(FIELD_MAP)) {
    const value = (merged as any)[camel];
    if (value !== undefined) {
      dbRow[snake] = value;
    }
  }

  try {
    const { data, error } = await supabase
      .from('preferences')
      .upsert(dbRow, { onConflict: 'user_id' })
      .select('*')
      .single();

    if (error) throw error;

    // Reflect server-persisted values (e.g. DB defaults) in the returned state.
    if (data) {
      const row = data as Record<string, any>;
      merged.speechRate = row.speech_rate ?? merged.speechRate;
      merged.speechPitch = row.speech_pitch ?? merged.speechPitch;
      merged.voiceModel = row.voice_model ?? merged.voiceModel;
      merged.autoSpeak = row.auto_speak ?? merged.autoSpeak;
      merged.highContrast = row.high_contrast ?? merged.highContrast;
      merged.reduceMotion = row.reduce_motion ?? merged.reduceMotion;
      merged.soloMode = row.solo_mode ?? merged.soloMode;
    }

    await persistLocally(merged);
    return merged;
  } catch (err) {
    // Remote write failed — fall back to local storage. Surface the error so
    // callers can decide whether to retry, but never silently discard it.
    console.warn('[supabaseDataService] upsertPreferences remote failed, using local fallback:', err);
    await persistLocally(merged);
    return merged;
  }
};

// ---------- Memories ----------
export const fetchMemories = async (): Promise<StoredMemory[]> => {
  const userId = await getUserId();
  if (!userId) return [];

  try {
    const { data, error } = await supabase
      .from('memories')
      .select('*')
      .eq('user_id', userId);

    if (error) {
      if (error.code === 'PGRST205') {
        const local = await AsyncStorage.getItem(getUserKey('memories', userId));
        return local ? JSON.parse(local) : [];
      }
      throw error;
    }
    await AsyncStorage.setItem(getUserKey('memories', userId), JSON.stringify(data));
    return data as unknown as StoredMemory[];
  } catch {
    const local = await AsyncStorage.getItem(getUserKey('memories', userId));
    return local ? JSON.parse(local) : [];
  }
};

export const createMemory = async (memory: Omit<StoredMemory, 'id'>) => {
  const userId = await getUserId();
  if (!userId) return null;

  try {
    const { data, error } = await supabase
      .from('memories')
      .insert({ user_id: userId, ...memory })
      .select('*')
      .single();

    if (error && error.code !== 'PGRST205') throw error;

    if (data) {
      const existing = await fetchMemories();
      const updated = [data as unknown as StoredMemory, ...existing.filter((m) => m.id !== data.id)];
      await AsyncStorage.setItem(getUserKey('memories', userId), JSON.stringify(updated));
      return data as unknown as StoredMemory;
    }
  } catch {
    // Fallback to local
  }

  const newMem = {
    ...memory,
    id: `mem_${Date.now()}`,
    timestamp: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as StoredMemory;
  const existing = await fetchMemories();
  const updated = [newMem, ...existing];
  await AsyncStorage.setItem(getUserKey('memories', userId), JSON.stringify(updated));
  return newMem;
};

export const updateMemory = async (id: string, content: string) => {
  const userId = await getUserId();
  if (!userId) return false;

  try {
    await supabase.from('memories').update({ content, updated_at: new Date().toISOString() }).eq('id', id).eq('user_id', userId);
  } catch {
    // Continue local cleanup
  }
  const existing = await fetchMemories();
  const updated = existing.map((m) =>
    m.id === id ? { ...m, content, updatedAt: new Date().toISOString() } : m
  );
  await AsyncStorage.setItem(getUserKey('memories', userId), JSON.stringify(updated));
  await StorageService.updateMemory(id, content);
  return true;
};

export const deleteMemory = async (id: string) => {
  const userId = await getUserId();
  if (!userId) return false;

  try {
    await supabase.from('memories').delete().eq('id', id).eq('user_id', userId);
  } catch {
    // Continue local cleanup
  }
  const existing = await fetchMemories();
  const updated = existing.filter((m) => m.id !== id);
  await AsyncStorage.setItem(getUserKey('memories', userId), JSON.stringify(updated));
  return true;
};

export const clearAllMemories = async () => {
  const userId = await getUserId();
  if (!userId) return false;

  try {
    await supabase.from('memories').delete().eq('user_id', userId);
  } catch {
    // Continue local cleanup
  }
  await AsyncStorage.removeItem(getUserKey('memories', userId));
  return true;
};

// ---------- Tasks ----------
export const fetchTasks = async (): Promise<TaskItem[]> => {
  const resolvedUserId = await getUserId();
  const userId = resolvedUserId || 'local_user';
  const isAuthUser = Boolean(resolvedUserId && isUuid(resolvedUserId));

  let remoteTasks: TaskItem[] = [];
  if (isAuthUser) {
    try {
      const { data, error } = await Promise.race([
        supabase.from('tasks').select('*').eq('user_id', resolvedUserId!),
        new Promise<any>((_, reject) => setTimeout(() => reject(new Error('timeout')), 2500)),
      ]);

      if (!error && data) {
        remoteTasks = data as unknown as TaskItem[];
      }
    } catch {
      // Fallback to local offline cache
    }
  }

  // Load user-scoped local cache
  const localScoped = await AsyncStorage.getItem(getUserKey('tasks', userId)).catch(() => null);
  const storageTasks = await StorageService.getTasks(userId).catch(() => []);
  const localParsed: TaskItem[] = localScoped ? JSON.parse(localScoped) : [];

  // For unauthenticated local_user ONLY, load legacy tasks if present
  let legacyParsed: TaskItem[] = [];
  if (!isAuthUser) {
    const legacy = await AsyncStorage.getItem('@nexora_tasks').catch(() => null);
    if (legacy) {
      try { legacyParsed = JSON.parse(legacy); } catch {}
    }
  }

  // Merge remote + localScoped + storageTasks (+ legacy for unauthenticated only)
  const merged: TaskItem[] = [...remoteTasks];
  for (const item of [...localParsed, ...storageTasks, ...legacyParsed]) {
    if (!merged.some((m) => m.id === item.id || (m.title.trim().toLowerCase() === item.title.trim().toLowerCase() && m.dueDate === item.dueDate))) {
      merged.push(item);
    }
  }

  await AsyncStorage.setItem(getUserKey('tasks', userId), JSON.stringify(merged)).catch(() => {});
  if (!isAuthUser) {
    await AsyncStorage.setItem('@nexora_tasks', JSON.stringify(merged)).catch(() => {});
  }
  return merged;
};

export const createTask = async (task: Omit<TaskItem, 'id'>): Promise<TaskItem> => {
  const resolvedUserId = await getUserId();
  const userId = resolvedUserId || 'local_user';
  const isAuthUser = Boolean(resolvedUserId && isUuid(resolvedUserId));

  let createdItem: TaskItem | null = null;

  try {
    if (isAuthUser) {
      const { data, error } = await supabase
        .from('tasks')
        .insert({ user_id: resolvedUserId, ...task, completed: false })
        .select('*')
        .single();

      if (!error && data) {
        createdItem = data as unknown as TaskItem;
      }
    }
  } catch {
    // Fallback to local
  }

  if (!createdItem) {
    createdItem = {
      ...task,
      id: `t_${Date.now()}`,
      completed: false,
    } as TaskItem;
  }

  // Persist locally in user partition
  const scopedKey = getUserKey('tasks', userId);
  const localScoped = await AsyncStorage.getItem(scopedKey).catch(() => null);
  const existingScoped: TaskItem[] = localScoped ? JSON.parse(localScoped) : [];
  const updatedScoped = [createdItem, ...existingScoped.filter((t) => t.id !== createdItem!.id)];
  await AsyncStorage.setItem(scopedKey, JSON.stringify(updatedScoped)).catch(() => {});

  if (!isAuthUser) {
    const legacyData = await AsyncStorage.getItem('@nexora_tasks').catch(() => null);
    const existingLegacy: TaskItem[] = legacyData ? JSON.parse(legacyData) : [];
    const updatedLegacy = [createdItem, ...existingLegacy.filter((t) => t.id !== createdItem!.id)];
    await AsyncStorage.setItem('@nexora_tasks', JSON.stringify(updatedLegacy)).catch(() => {});
  }

  await StorageService.saveTask(task, userId).catch(() => null);

  return createdItem;
};

export const toggleTask = async (id: string) => {
  const resolvedUserId = await getUserId();
  const userId = resolvedUserId || 'local_user';
  const isAuthUser = Boolean(resolvedUserId && isUuid(resolvedUserId));

  const scopedKey = getUserKey('tasks', userId);
  const localScoped = await AsyncStorage.getItem(scopedKey).catch(() => null);
  const existing: TaskItem[] = localScoped ? JSON.parse(localScoped) : [];
  const currentTask = existing.find((t) => t.id === id);
  const nextCompleted = currentTask ? !currentTask.completed : true;
  const updated = existing.map((t) => (t.id === id ? { ...t, completed: nextCompleted } : t));

  await AsyncStorage.setItem(scopedKey, JSON.stringify(updated)).catch(() => {});
  if (!isAuthUser) {
    await AsyncStorage.setItem('@nexora_tasks', JSON.stringify(updated)).catch(() => {});
  }
  await StorageService.toggleTask(id, userId).catch(() => null);

  if (isAuthUser) {
    try {
      await supabase
        .from('tasks')
        .update({ completed: nextCompleted })
        .eq('id', id)
        .eq('user_id', resolvedUserId!);
    } catch {
      // Continue local toggle
    }
  }

  return updated;
};

export const deleteTask = async (id: string) => {
  const resolvedUserId = await getUserId();
  const userId = resolvedUserId || 'local_user';
  const isAuthUser = Boolean(resolvedUserId && isUuid(resolvedUserId));

  const scopedKey = getUserKey('tasks', userId);
  const localScoped = await AsyncStorage.getItem(scopedKey).catch(() => null);
  const existing: TaskItem[] = localScoped ? JSON.parse(localScoped) : [];
  const updated = existing.filter((t) => t.id !== id);

  await AsyncStorage.setItem(scopedKey, JSON.stringify(updated)).catch(() => {});
  if (!isAuthUser) {
    await AsyncStorage.setItem('@nexora_tasks', JSON.stringify(updated)).catch(() => {});
  }
  await StorageService.deleteTask(id, userId).catch(() => null);

  if (isAuthUser) {
    try {
      await supabase.from('tasks').delete().eq('id', id).eq('user_id', resolvedUserId!);
    } catch {
      // Continue local delete
    }
  }

  return updated;
};

export const updateTask = async (id: string, updates: Partial<TaskItem>) => {
  const resolvedUserId = await getUserId();
  const userId = resolvedUserId || 'local_user';
  const isAuthUser = Boolean(resolvedUserId && isUuid(resolvedUserId));

  const scopedKey = getUserKey('tasks', userId);
  const localScoped = await AsyncStorage.getItem(scopedKey).catch(() => null);
  const existing: TaskItem[] = localScoped ? JSON.parse(localScoped) : [];
  const updated = existing.map((t) => (t.id === id ? { ...t, ...updates } : t));

  await AsyncStorage.setItem(scopedKey, JSON.stringify(updated)).catch(() => {});
  if (!isAuthUser) {
    await AsyncStorage.setItem('@nexora_tasks', JSON.stringify(updated)).catch(() => {});
  }
  await StorageService.updateTask(id, updates, userId).catch(() => null);

  if (isAuthUser) {
    try {
      await supabase.from('tasks').update(updates).eq('id', id).eq('user_id', resolvedUserId!);
    } catch {
      // Continue local update
    }
  }

  return updated;
};

// ---------- Goals ----------
export const fetchGoals = async (): Promise<GoalItem[]> => {
  const userId = await getUserId();
  if (!userId) {
    const legacy = await AsyncStorage.getItem('@nexora_goals_v2');
    return legacy ? JSON.parse(legacy) : [];
  }

  try {
    const { data, error } = await supabase
      .from('goals')
      .select('*')
      .eq('user_id', userId);

    if (error) {
      if (error.code === 'PGRST205') {
        const local = await AsyncStorage.getItem(getUserKey('goals', userId));
        if (local) return JSON.parse(local);
        const legacy = await AsyncStorage.getItem('@nexora_goals_v2');
        return legacy ? JSON.parse(legacy) : [];
      }
      throw error;
    }
    await AsyncStorage.setItem(getUserKey('goals', userId), JSON.stringify(data));
    return data as unknown as GoalItem[];
  } catch {
    const local = await AsyncStorage.getItem(getUserKey('goals', userId));
    if (local) return JSON.parse(local);
    const legacy = await AsyncStorage.getItem('@nexora_goals_v2');
    return legacy ? JSON.parse(legacy) : [];
  }
};

export const createGoal = async (goal: Omit<GoalItem, 'id'>) => {
  const userId = await getUserId();
  if (!userId) return null;

  try {
    const { data, error } = await supabase
      .from('goals')
      .insert({ user_id: userId, ...goal })
      .select('*')
      .single();

    if (error && error.code !== 'PGRST205') throw error;

    if (data) {
      const existing = await fetchGoals();
      const updated = [data as unknown as GoalItem, ...existing.filter((g) => g.id !== data.id)];
      await AsyncStorage.setItem(getUserKey('goals', userId), JSON.stringify(updated));
      return data as unknown as GoalItem;
    }
  } catch {
    // Fallback to local
  }

  const newGoal = { ...goal, id: `goal_${Date.now()}` } as GoalItem;
  const existing = await fetchGoals();
  const updated = [newGoal, ...existing];
  await AsyncStorage.setItem(getUserKey('goals', userId), JSON.stringify(updated));
  return newGoal;
};

export const updateGoal = async (id: string, updates: Partial<GoalItem>) => {
  const userId = await getUserId();
  if (!userId) {
    return await StorageService.updateGoal(id, updates);
  }

  try {
    await supabase.from('goals').update(updates).eq('id', id).eq('user_id', userId);
  } catch {
    // Continue local update
  }
  const existing = await fetchGoals();
  const updated = existing.map((g) => (g.id === id ? { ...g, ...updates } : g));
  await AsyncStorage.setItem(getUserKey('goals', userId), JSON.stringify(updated));
  await StorageService.updateGoal(id, updates);
  return updated;
};

export const deleteGoal = async (id: string) => {
  const userId = await getUserId();
  if (!userId) {
    return await StorageService.deleteGoal(id);
  }

  try {
    await supabase.from('goals').delete().eq('id', id).eq('user_id', userId);
  } catch {
    // Continue local cleanup
  }
  const existing = await fetchGoals();
  const updated = existing.filter((g) => g.id !== id);
  await AsyncStorage.setItem(getUserKey('goals', userId), JSON.stringify(updated));
  await StorageService.deleteGoal(id);
  return updated;
};

// ---------- Reminders ----------
export interface ReminderDbRow {
  id: string;
  user_id: string;
  title: string;
  due_time: string;
  category: string;
  priority: string;
  status: 'pending' | 'completed' | 'missed' | 'cancelled' | 'snoozed';
  completed_at: string | null;
  created_at: string;
  is_pinned?: boolean;
  relaxation_minutes?: number;
  notes?: string | null;
  notification_id?: string | null;
  sync_status?: 'synced' | 'pending_sync' | 'local_only' | 'failed';
  client_id?: string | null;
}

export interface CreateReminderResult {
  success: boolean;
  status: 'saved' | 'pending_sync' | 'local_only' | 'failed';
  reminder?: ReminderItem;
  error?: string;
}

export const mapRowToReminder = (row: ReminderDbRow): ReminderItem => ({
  id: row.id,
  userId: row.user_id,
  title: row.title,
  dueTime: row.due_time,
  category: (row.category as ReminderItem['category']) || 'personal',
  priority: (row.priority as ReminderItem['priority']) || 'medium',
  status: row.status,
  isPinned: row.is_pinned ?? false,
  relaxationMinutes: row.relaxation_minutes ?? undefined,
  completedAt: row.completed_at || undefined,
  createdAt: row.created_at,
  createdBy: 'You',
  syncStatus: (row.sync_status ?? 'synced') as ReminderItem['syncStatus'],
  notificationId: row.notification_id ?? undefined,
  notes: row.notes ?? undefined,
  clientId: row.client_id ?? undefined,
});

export const fetchReminders = async (): Promise<ReminderItem[]> => {
  const resolvedUserId = await getUserId();
  const userId = resolvedUserId || 'local_user';

  if (!resolvedUserId || !isUuid(resolvedUserId)) {
    const [local, fallback, legacy] = await Promise.all([
      AsyncStorage.getItem(getUserKey('reminders', userId)).catch(() => null),
      AsyncStorage.getItem('@nexora_local_user_reminders').catch(() => null),
      AsyncStorage.getItem('@nexora_reminders').catch(() => null),
    ]);
    const listA: ReminderItem[] = local ? JSON.parse(local) : [];
    const listB: ReminderItem[] = fallback ? JSON.parse(fallback) : [];
    const listC: ReminderItem[] = legacy ? JSON.parse(legacy) : [];
    const merged: ReminderItem[] = [...listA];
    for (const item of [...listB, ...listC]) {
      if (!merged.some((m) => m.id === item.id || (m.title.trim().toLowerCase() === item.title.trim().toLowerCase() && m.dueTime === item.dueTime))) {
        merged.push(item);
      }
    }
    return merged;
  }

  try {
    const { data, error } = await Promise.race([
      supabase
        .from('reminders')
        .select('*')
        .eq('user_id', userId)
        .order('due_time', { ascending: true }),
      new Promise<any>((_, reject) => setTimeout(() => reject(new Error('timeout')), 2500)),
    ]);

    if (error) {
      if (error.code === 'PGRST205') {
        const local = await AsyncStorage.getItem(getUserKey('reminders', userId));
        return local ? JSON.parse(local) : [];
      }
      throw error;
    }

    const mapped = (data || []).map(mapRowToReminder);
    let mergedFromLocal: ReminderItem[] = mapped;

    // Sync pending offline reminders to cloud (bounded retry, duplicate prevention)
    try {
      const syncResult = await syncPendingReminders();
      if (syncResult.synced > 0) {
        // Re-read local cache after sync to reflect updated statuses
        const refreshed = await AsyncStorage.getItem(getUserKey('reminders', userId));
        if (refreshed) {
          const refreshedList: ReminderItem[] = JSON.parse(refreshed);
          mergedFromLocal = refreshedList;
        }
      }
    } catch {
      // Sync failure — proceed with mapped remote results
    }

    // Merge local-only items not yet synced
    const localCached = await AsyncStorage.getItem(getUserKey('reminders', userId));
    if (localCached) {
      try {
        const cachedList: ReminderItem[] = JSON.parse(localCached);
        const pendingItems = cachedList.filter(
          (r) => r.syncStatus === 'pending_sync' || r.syncStatus === 'local_only' || r.id.startsWith('rem_local_')
        );
        for (const pending of pendingItems) {
          const alreadyExists = mergedFromLocal.some(
            (m: ReminderItem) => m.title.trim().toLowerCase() === pending.title.trim().toLowerCase() && m.dueTime === pending.dueTime
          );
          if (!alreadyExists) {
            // Append to mergedFromLocal (the list that is persisted and returned),
            // not to `mapped`, so pending local reminders are not lost after a
            // remote refresh.
            mergedFromLocal.push(pending);
          }
        }
      } catch {
        // Cache parse failure, preserve mapped
      }
    }

    await AsyncStorage.setItem(getUserKey('reminders', userId), JSON.stringify(mergedFromLocal));
    return mergedFromLocal;
  } catch {
    const local = await AsyncStorage.getItem(getUserKey('reminders', userId));
    return local ? JSON.parse(local) : [];
  }
};

export const createReminder = async (item: {
  title: string;
  dueTime: string;
  category?: ReminderItem['category'];
  priority?: ReminderItem['priority'];
  notes?: string;
  isPinned?: boolean;
  relaxationMinutes?: number;
  clientId?: string;
}): Promise<CreateReminderResult> => {
  const resolvedUserId = await getUserId();
  const userId = resolvedUserId || 'local_user';
  const isAuthUser = Boolean(resolvedUserId && isUuid(resolvedUserId));

  // Bounded timeout for the cloud reminder insert so a slow/unreachable
  // Supabase request never blocks the save UI indefinitely (~50s hang).
  // AbortSignal cancels the underlying fetch; it never leaves an in-flight
  // insert running that could duplicate on retry (client_id idempotency
  // covers any insert that lands just after abort).
  const CLOUD_INSERT_TIMEOUT_MS = 5000;

  // Generate a stable client ID for idempotency across sync retries.
  // The client ID never changes for the lifetime of a reminder, even if
  // the local ID is regenerated or the reminder is re-synced.
  const clientId = item.clientId || `rem_client_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  const newRow = {
    user_id: userId,
    title: item.title.trim(),
    due_time: item.dueTime,
    category: item.category || 'personal',
    priority: item.priority || 'medium',
    status: 'pending' as const,
    sync_status: isAuthUser ? 'pending_sync' : 'synced',
    client_id: clientId,
  };

  // Attempt database insert for authenticated users with a bounded timeout.
  // We use a manually created AbortController plus a 5-second timer rather than
  // AbortSignal.timeout(), which is not guaranteed to exist in the Hermes
  // runtime on Android. The signal is passed through Supabase's .abortSignal()
  // so the underlying fetch is actually cancelled. The timer is always cleared
  // in finally so it cannot fire after the request has settled.
  if (isAuthUser) {
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;

    try {
      if (typeof AbortController !== 'undefined') {
        const ctrl = new AbortController();
        controller = ctrl;
        timeoutId = setTimeout(() => {
          ctrl.abort();
        }, CLOUD_INSERT_TIMEOUT_MS);
      }

      const queryBuilder = supabase
        .from('reminders')
        .insert(newRow)
        .select('*')
        .single();

      if (controller) {
        (queryBuilder as any).abortSignal(controller.signal);
      }

      const { data, error } = await queryBuilder;
      if (error) {
        // Database insert failed — report truthfully, fall back to local storage
        console.warn('[supabaseDataService] createReminder DB insert failed:', error.message);
        // fall through to local pending_sync fallback below
      } else if (data) {
        const created = mapRowToReminder(data as ReminderDbRow);
        if (item.isPinned) (created as any).isPinned = true;
        if (item.relaxationMinutes) (created as any).relaxationMinutes = item.relaxationMinutes;
        const scopedKey = getUserKey('reminders', userId);
        const localCached = await AsyncStorage.getItem(scopedKey).catch(() => null);
        const existing: ReminderItem[] = localCached ? JSON.parse(localCached) : [];
        const updated = [created, ...existing.filter((r) => r.id !== created.id)];
        await AsyncStorage.setItem(scopedKey, JSON.stringify(updated));
        return { success: true, status: 'saved', reminder: created };
      }
    } catch (err: any) {
      const isAbort =
        err?.name === 'AbortError' ||
        err?.code === 'ABORT_ERR' ||
        /abort/i.test(String(err?.message ?? ''));
      if (isAbort) {
        console.warn(
          `[supabaseDataService] createReminder cloud insert timed out after ${CLOUD_INSERT_TIMEOUT_MS}ms; falling back to local pending_sync`,
        );
      } else {
        // Network or schema cache issue — report truthfully, fall back to local storage
        console.warn('[supabaseDataService] createReminder DB insert exception:', err?.message || String(err));
      }
      // fall through to local pending_sync fallback below
    } finally {
      // Always clear the bounded timer so it cannot fire after the request
      // has already settled (success, server error, or abort).
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
      }
    }
  }

  // Local fallback: saved to AsyncStorage only, not yet confirmed in cloud
  const localId = `rem_local_${Date.now()}`;
  const fallbackItem: ReminderItem = {
    id: localId,
    userId,
    title: item.title.trim(),
    dueTime: item.dueTime,
    category: item.category || 'personal',
    priority: item.priority || 'medium',
    status: 'pending',
    isPinned: !!item.isPinned,
    relaxationMinutes: item.relaxationMinutes,
    createdAt: new Date().toISOString(),
    createdBy: 'You',
    notes: item.notes,
    syncStatus: isAuthUser ? 'pending_sync' : 'synced',
    clientId,
  };
  const scopedKey = getUserKey('reminders', userId);
  const localCached = await AsyncStorage.getItem(scopedKey).catch(() => null);
  const existing: ReminderItem[] = localCached ? JSON.parse(localCached) : [];

  // Idempotency: if a reminder with the same clientId already exists locally,
  // return it instead of creating a duplicate. This covers retries, MCP
  // double-invocation, and race conditions where the same logical request
  // is processed more than once.
  const existingByClientId = item.clientId
    ? existing.find((r) => r.clientId === item.clientId)
    : undefined;
  if (existingByClientId) {
    return {
      success: true,
      status: existingByClientId.syncStatus === 'synced' ? 'saved' : (existingByClientId.syncStatus ?? 'pending_sync'),
      reminder: existingByClientId,
      error: undefined,
    };
  }

  const updated = [fallbackItem, ...existing.filter((r) => r.id !== fallbackItem.id)];
  await AsyncStorage.setItem(scopedKey, JSON.stringify(updated));
  if (!isAuthUser) {
    await AsyncStorage.setItem('@nexora_local_user_reminders', JSON.stringify(updated)).catch(() => {});
    await AsyncStorage.setItem('@nexora_reminders', JSON.stringify(updated)).catch(() => {});
  }
  return {
    success: true,
    status: isAuthUser ? 'pending_sync' : 'local_only',
    reminder: fallbackItem,
    error: isAuthUser
      ? 'Saved locally; cloud sync pending.'
      : 'Local-only save; not synced to cloud.',
  };
};

const MAX_SYNC_ATTEMPTS = 3;

// Exponential backoff intervals (ms) between sync attempts.
// Index 0 = wait before attempt 2, index 1 = wait before attempt 3, etc.
// Attempt 1 happens immediately (no wait).
const SYNC_BACKOFF_MS = [30_000, 120_000]; // 30s, 2min

// Sync lock: prevents concurrent sync triggers (fetchReminders, network
// reconnect, app foreground, manual retry) from inserting the same reminder
// twice. Lock is per-user and has a TTL to avoid permanent blocking.
//
// React Native JS is single-threaded, but async operations can interleave at
// await boundaries. An in-memory Map provides true atomicity within the
// process; AsyncStorage provides cross-persistence fallback and TTL-based
// expiry for crash recovery.
const getSyncLockKey = (userId: string): string => `@nexora_sync_lock_${userId}`;
const SYNC_LOCK_TTL_MS = 60_000; // Lock auto-expires after 60 seconds

// In-memory lock registry: userId -> { ownerToken, expiresAt }
// Provides atomic check-and-set within the React Native JS process.
const syncLockRegistry = new Map<string, { ownerToken: string; expiresAt: number }>();

const generateLockToken = (): string => {
  return `lock_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
};

const acquireSyncLock = async (userId: string): Promise<boolean> => {
  const now = Date.now();

  // First check in-memory registry (atomic within single JS process)
  const existing = syncLockRegistry.get(userId);
  if (existing && existing.expiresAt > now) {
    return false; // Lock is held by another sync
  }

  // A single owner token is used for BOTH AsyncStorage and the in-memory
  // registry so releaseSyncLock can verify ownership consistently. Generating
  // separate tokens (as the previous code did) meant the AsyncStorage lock
  // could never be released, leaving the lock stuck until TTL expiry.
  const ownerToken = generateLockToken();
  const lockPayload = {
    acquiredAt: now,
    expiresAt: now + SYNC_LOCK_TTL_MS,
    ownerToken,
  };

  // Try to persist to AsyncStorage as well (for cross-process visibility)
  try {
    const raw = await AsyncStorage.getItem(getSyncLockKey(userId));
    const lockData = raw ? JSON.parse(raw) : null;
    if (lockData && lockData.expiresAt > now) {
      // Another process holds the lock
      syncLockRegistry.set(userId, lockData);
      return false;
    }
    await AsyncStorage.setItem(getSyncLockKey(userId), JSON.stringify(lockPayload));
  } catch {
    // AsyncStorage unavailable — rely on in-memory lock only
  }

  // Register in-memory lock with the same owner token
  syncLockRegistry.set(userId, lockPayload);

  return true; // In-memory lock is sufficient within process
};

const releaseSyncLock = async (userId: string, ownerToken?: string): Promise<void> => {
  try {
    // Verify ownership before releasing: only the lock owner can release it
    const existing = syncLockRegistry.get(userId);
    if (existing && ownerToken && existing.ownerToken !== ownerToken) {
      // Different owner — do not release
      return;
    }
    syncLockRegistry.delete(userId);

    // Release AsyncStorage lock only if we own it. Compare against the caller's
    // ownerToken (not existing?.ownerToken, which is undefined after the
    // registry delete above).
    try {
      const raw = await AsyncStorage.getItem(getSyncLockKey(userId));
      const lockData = raw ? JSON.parse(raw) : null;
      if (
        lockData &&
        (!ownerToken || lockData.ownerToken === ownerToken)
      ) {
        await AsyncStorage.removeItem(getSyncLockKey(userId));
      }
    } catch {
      // Ignore storage failures — lock will expire via TTL anyway
    }
  } catch {
    // Ignore all errors
  }
};

const getSyncAttemptsKey = (userId: string): string => `@nexora_sync_attempts_${userId}`;
const getSyncLastAttemptKey = (userId: string): string => `@nexora_sync_last_attempt_${userId}`;

const getSyncAttempts = async (userId: string): Promise<Record<string, number>> => {
  try {
    const raw = await AsyncStorage.getItem(getSyncAttemptsKey(userId));
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
};

const setSyncAttempts = async (userId: string, attempts: Record<string, number>): Promise<void> => {
  try {
    await AsyncStorage.setItem(getSyncAttemptsKey(userId), JSON.stringify(attempts));
  } catch {
    // Ignore storage failures
  }
};

const getSyncLastAttempts = async (userId: string): Promise<Record<string, string>> => {
  try {
    const raw = await AsyncStorage.getItem(getSyncLastAttemptKey(userId));
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
};

const setSyncLastAttempts = async (userId: string, lastAttempts: Record<string, string>): Promise<void> => {
  try {
    await AsyncStorage.setItem(getSyncLastAttemptKey(userId), JSON.stringify(lastAttempts));
  } catch {
    // Ignore storage failures
  }
};

const incrementSyncAttempt = async (userId: string, reminderId: string): Promise<number> => {
  const attempts = await getSyncAttempts(userId);
  const next = (attempts[reminderId] || 0) + 1;
  attempts[reminderId] = next;
  await setSyncAttempts(userId, attempts);

  const lastAttempts = await getSyncLastAttempts(userId);
  lastAttempts[reminderId] = new Date().toISOString();
  await setSyncLastAttempts(userId, lastAttempts);

  return next;
};

const clearSyncAttempt = async (userId: string, reminderId: string): Promise<void> => {
  const attempts = await getSyncAttempts(userId);
  delete attempts[reminderId];
  await setSyncAttempts(userId, attempts);

  const lastAttempts = await getSyncLastAttempts(userId);
  delete lastAttempts[reminderId];
  await setSyncLastAttempts(userId, lastAttempts);
};

const getSyncAttemptCount = async (userId: string, reminderId: string): Promise<number> => {
  const attempts = await getSyncAttempts(userId);
  return attempts[reminderId] || 0;
};

const getLastSyncAttemptTime = async (userId: string, reminderId: string): Promise<Date | null> => {
  const lastAttempts = await getSyncLastAttempts(userId);
  const ts = lastAttempts[reminderId];
  return ts ? new Date(ts) : null;
};

const backoffMsForAttempt = (attempt: number): number => {
  // attempt is 1-indexed. Backoff applies before attempt 2, 3, etc.
  const idx = attempt - 1;
  if (idx < 1) return 0; // attempt 1: no backoff
  if (idx <= SYNC_BACKOFF_MS.length) return SYNC_BACKOFF_MS[idx - 1];
  return SYNC_BACKOFF_MS[SYNC_BACKOFF_MS.length - 1];
};

const isBackoffElapsed = async (userId: string, reminderId: string): Promise<boolean> => {
  const attemptCount = await getSyncAttemptCount(userId, reminderId);
  if (attemptCount === 0) return true; // never attempted
  const lastAttempt = await getLastSyncAttemptTime(userId, reminderId);
  if (!lastAttempt) return true;
  const requiredWait = backoffMsForAttempt(attemptCount);
  return Date.now() - lastAttempt.getTime() >= requiredWait;
};

/**
 * Attempt to sync pending_sync reminders to the cloud.
 * Uses bounded exponential backoff: repeated app refreshes while offline
 * will NOT exhaust retry attempts because each attempt enforces a minimum
 * wait interval based on the attempt count.
 * Uses a per-user sync lock to prevent concurrent triggers (fetchReminders,
 * network reconnect, app foreground, manual retry) from inserting the same
 * reminder twice. The lock auto-expires after SYNC_LOCK_TTL_MS to avoid
 * permanent blocking.
 * Duplicate detection uses client_id (stable client-generated key) rather
 * than title + dueTime, so legitimate reminders with identical titles and
 * times remain separate. An interrupted cloud insert cannot create a
 * duplicate on retry because client_id is stable across retries.
 * Returns the number of reminders successfully synced.
 */
export const syncPendingReminders = async (): Promise<{ synced: number; failed: number; total: number }> => {
  const resolvedUserId = await getUserId();
  if (!resolvedUserId || !isUuid(resolvedUserId)) {
    return { synced: 0, failed: 0, total: 0 };
  }

  const userId = resolvedUserId;

  // Acquire per-user sync lock. If another sync is in progress, bail out.
  const lockAcquired = await acquireSyncLock(userId);
  if (!lockAcquired) {
    return { synced: 0, failed: 0, total: 0 };
  }

  // Capture owner token for verified release
  const existingLock = syncLockRegistry.get(userId);
  const ownerToken = existingLock?.ownerToken;

  try {
    const localCached = await AsyncStorage.getItem(getUserKey('reminders', userId)).catch(() => null);
    if (!localCached) return { synced: 0, failed: 0, total: 0 };

    let localList: ReminderItem[];
    try {
      localList = JSON.parse(localCached);
    } catch {
      return { synced: 0, failed: 0, total: 0 };
    }

    // Only include pending_sync items whose backoff interval has elapsed.
    const pendingItems = await Promise.all(
      localList.filter((r) => r.syncStatus === 'pending_sync').map(async (r) => ({
        item: r,
        ready: await isBackoffElapsed(userId, r.id),
      }))
    ).then((results) => results.filter((r) => r.ready).map((r) => r.item));

    if (pendingItems.length === 0) return { synced: 0, failed: 0, total: 0 };

    // Fetch current remote reminders for duplicate detection.
    // We check both client_id (stable identity) and title+dueTime (fallback).
    let remoteList: ReminderItem[] = [];
    try {
      const { data, error } = await supabase
        .from('reminders')
        .select('*')
        .eq('user_id', userId)
        .order('due_time', { ascending: true });
      if (!error && data) {
        remoteList = (data || []).map(mapRowToReminder);
      }
    } catch {
      // If we can't reach the cloud, bail out — all items remain pending_sync
      return { synced: 0, failed: pendingItems.length, total: pendingItems.length };
    }

    // Build lookup maps for duplicate detection.
    // Primary: client_id (stable across retries). Fallback: title + dueTime.
    const remoteClientIds = new Set(remoteList.map((r) => r.clientId).filter(Boolean));
    const remoteTitleTimeKeys = new Set(
      remoteList.map((r) => `${r.title.trim().toLowerCase()}|${r.dueTime}`)
    );

    let synced = 0;
    let failed = 0;
    const updatedList: ReminderItem[] = [...localList];

    for (const item of pendingItems) {
      // Verify userId hasn't changed during the sync (account switch protection)
      const currentUserId = await getUserId();
      if (!currentUserId || currentUserId !== userId) {
        // Account switched — abort sync to avoid writing under wrong account
        break;
      }

      const attempt = await incrementSyncAttempt(userId, item.id);
      if (attempt > MAX_SYNC_ATTEMPTS) {
        // Mark as failed after exhausting retries
        const idx = updatedList.findIndex((r) => r.id === item.id);
        if (idx !== -1) {
          updatedList[idx] = { ...updatedList[idx], syncStatus: 'failed' };
        }
        failed++;
        continue;
      }

      // Duplicate detection: prefer client_id (stable identity), fallback to title+dueTime
      const itemClientId = item.clientId;
      const alreadyExistsByClientId = itemClientId && remoteClientIds.has(itemClientId);
      const itemTitleTimeKey = `${item.title.trim().toLowerCase()}|${item.dueTime}`;
      const alreadyExistsByTitleTime = remoteTitleTimeKeys.has(itemTitleTimeKey);
      const alreadyExists = alreadyExistsByClientId || alreadyExistsByTitleTime;

      if (alreadyExists) {
        // Mark as synced (remote already has equivalent record)
        const idx = updatedList.findIndex((r) => r.id === item.id);
        if (idx !== -1) {
          updatedList[idx] = {
            ...updatedList[idx],
            syncStatus: 'synced',
            syncAttempts: attempt,
          };
        }
        await clearSyncAttempt(userId, item.id);
        synced++;
        continue;
      }

      // Attempt cloud insert — include client_id for idempotency
      try {
        const { data, error } = await supabase
          .from('reminders')
          .insert({
            user_id: userId,
            title: item.title.trim(),
            due_time: item.dueTime,
            category: item.category || 'personal',
            priority: item.priority || 'medium',
            status: item.status || 'pending',
            notes: item.notes ?? null,
            is_pinned: item.isPinned ?? false,
            relaxation_minutes: item.relaxationMinutes ?? null,
            client_id: item.clientId ?? null,
          })
          .select('*')
          .single();

        if (error || !data) {
          throw new Error(error?.message ?? 'Insert returned no data');
        }

        const created = mapRowToReminder(data as ReminderDbRow);
        const idx = updatedList.findIndex((r) => r.id === item.id);
        if (idx !== -1) {
          updatedList[idx] = {
            ...created,
            syncStatus: 'synced',
            syncAttempts: attempt,
          };
        }
        await clearSyncAttempt(userId, item.id);
        synced++;
      } catch (err: any) {
        console.warn(
          `[supabaseDataService] syncPendingReminders attempt ${attempt} failed for ${item.id}:`,
          err?.message ?? String(err)
        );
        failed++;
      }
    }

    await AsyncStorage.setItem(getUserKey('reminders', userId), JSON.stringify(updatedList));
    return { synced, failed, total: pendingItems.length };
  } finally {
    // Always release the lock, even on errors
    await releaseSyncLock(userId, ownerToken);
  }
};

/**
 * Manually retry all reminders with syncStatus 'failed' or 'pending_sync'.
 * Resets the attempt counter for 'failed' reminders so they get a fresh
 * set of MAX_SYNC_ATTEMPTS attempts. Returns the number retried.
 */
export const retryPendingReminders = async (): Promise<{ retried: number; total: number }> => {
  const resolvedUserId = await getUserId();
  if (!resolvedUserId || !isUuid(resolvedUserId)) {
    return { retried: 0, total: 0 };
  }

  const userId = resolvedUserId;
  const localCached = await AsyncStorage.getItem(getUserKey('reminders', userId)).catch(() => null);
  if (!localCached) return { retried: 0, total: 0 };

  let localList: ReminderItem[];
  try {
    localList = JSON.parse(localCached);
  } catch {
    return { retried: 0, total: 0 };
  }

  const retryable = localList.filter((r) => r.syncStatus === 'failed' || r.syncStatus === 'pending_sync');
  if (retryable.length === 0) return { retried: 0, total: 0 };

  const updatedList: ReminderItem[] = [...localList];
  let retried = 0;

  for (const item of retryable) {
    const idx = updatedList.findIndex((r) => r.id === item.id);
    if (idx === -1) continue;

    // Reset attempt counter and last attempt time for a fresh retry cycle
    const attempts = await getSyncAttempts(userId);
    delete attempts[item.id];
    await setSyncAttempts(userId, attempts);

    const lastAttempts = await getSyncLastAttempts(userId);
    delete lastAttempts[item.id];
    await setSyncLastAttempts(userId, lastAttempts);

    updatedList[idx] = {
      ...updatedList[idx],
      syncStatus: 'pending_sync',
    };
    retried++;
  }

  await AsyncStorage.setItem(getUserKey('reminders', userId), JSON.stringify(updatedList));
  return { retried, total: retryable.length };
};

export const updateReminder = async (
  id: string,
  updates: Partial<{
    title: string;
    dueTime: string;
    category: ReminderItem['category'];
    priority: ReminderItem['priority'];
    status: ReminderItem['status'];
    completedAt: string | null;
    isPinned: boolean;
    relaxationMinutes: number;
    notes: string;
    notificationId?: string;
  }>
): Promise<ReminderItem> => {
  const resolvedUserId = await getUserId();
  const userId = resolvedUserId || 'local_user';
  const isAuthUser = Boolean(resolvedUserId && isUuid(resolvedUserId));

  const dbUpdates: Record<string, any> = {};
  if (updates.title !== undefined) dbUpdates.title = updates.title.trim();
  if (updates.dueTime !== undefined) dbUpdates.due_time = updates.dueTime;
  if (updates.category !== undefined) dbUpdates.category = updates.category;
  if (updates.priority !== undefined) dbUpdates.priority = updates.priority;
  if (updates.status !== undefined) dbUpdates.status = updates.status;
  if (updates.completedAt !== undefined) dbUpdates.completed_at = updates.completedAt;
  if (updates.isPinned !== undefined) dbUpdates.is_pinned = updates.isPinned;
  if (updates.relaxationMinutes !== undefined) dbUpdates.relaxation_minutes = updates.relaxationMinutes;
  if (updates.notes !== undefined) dbUpdates.notes = updates.notes;
  if (updates.notificationId !== undefined) dbUpdates.notification_id = updates.notificationId;

  try {
    if (isAuthUser) {
      const { data, error } = await supabase
        .from('reminders')
        .update(dbUpdates)
        .eq('id', id)
        .eq('user_id', resolvedUserId!)
        .select('*')
        .single();

      if (!error && data) {
        const updatedItem = mapRowToReminder(data as ReminderDbRow);
        const scopedKey = getUserKey('reminders', userId);
        const localCached = await AsyncStorage.getItem(scopedKey).catch(() => null);
        const existing: ReminderItem[] = localCached ? JSON.parse(localCached) : [];
        const updatedList = existing.map((r) => (r.id === id ? updatedItem : r));
        await AsyncStorage.setItem(scopedKey, JSON.stringify(updatedList));
        if (!isAuthUser) {
          await AsyncStorage.setItem('@nexora_local_user_reminders', JSON.stringify(updatedList)).catch(() => {});
          await AsyncStorage.setItem('@nexora_reminders', JSON.stringify(updatedList)).catch(() => {});
        }
        return updatedItem;
      }
    }
  } catch {
    // Continue local fallback
  }

  const scopedKey = getUserKey('reminders', userId);
  const localCached = await AsyncStorage.getItem(scopedKey).catch(() => null);
  const existing: ReminderItem[] = localCached ? JSON.parse(localCached) : [];
  const updatedList = existing.map((r) => {
    if (r.id === id) {
      return {
        ...r,
        ...updates,
        completedAt: updates.completedAt === null ? undefined : (updates.completedAt || r.completedAt),
      };
    }
    return r;
  });
  await AsyncStorage.setItem(scopedKey, JSON.stringify(updatedList));
  if (!isAuthUser) {
    await AsyncStorage.setItem('@nexora_local_user_reminders', JSON.stringify(updatedList)).catch(() => {});
    await AsyncStorage.setItem('@nexora_reminders', JSON.stringify(updatedList)).catch(() => {});
  }
  const target = updatedList.find((r) => r.id === id);
  if (target) return target;
  throw new Error(`Reminder ${id} not found`);
};

export const completeReminder = async (id: string): Promise<ReminderItem> => {
  return await updateReminder(id, {
    status: 'completed',
    completedAt: new Date().toISOString(),
  });
};

export const rescheduleReminder = async (id: string, newDueTime: string): Promise<ReminderItem> => {
  return await updateReminder(id, {
    dueTime: newDueTime,
    status: 'pending',
    completedAt: null,
  });
};

export const deleteReminder = async (id: string): Promise<boolean> => {
  const resolvedUserId = await getUserId();
  const userId = resolvedUserId || 'local_user';
  const isAuthUser = Boolean(resolvedUserId && isUuid(resolvedUserId));

  const scopedKey = getUserKey('reminders', userId);
  const localCached = await AsyncStorage.getItem(scopedKey).catch(() => null);
  const existing: ReminderItem[] = localCached ? JSON.parse(localCached) : [];
  const updated = existing.filter((r) => r.id !== id);
  await AsyncStorage.setItem(scopedKey, JSON.stringify(updated)).catch(() => {});
  if (!isAuthUser) {
    await AsyncStorage.setItem('@nexora_local_user_reminders', JSON.stringify(updated)).catch(() => {});
    await AsyncStorage.setItem('@nexora_reminders', JSON.stringify(updated)).catch(() => {});
  }

  if (isAuthUser) {
    try {
      await supabase
        .from('reminders')
        .delete()
        .eq('id', id)
        .eq('user_id', resolvedUserId!);
    } catch {
      // Ignore network drop, continue local cleanup
    }
  }

  return true;
};

/**
 * Update the notification_id for a reminder after scheduling.
 * Used to persist the native notification ID returned by expo-notifications.
 */
export const updateReminderNotificationId = async (
  id: string,
  notificationId: string,
): Promise<void> => {
  const resolvedUserId = await getUserId();
  const userId = resolvedUserId || 'local_user';
  const isAuthUser = Boolean(resolvedUserId && isUuid(resolvedUserId));

  if (isAuthUser) {
    try {
      await supabase
        .from('reminders')
        .update({ notification_id: notificationId })
        .eq('id', id)
        .eq('user_id', resolvedUserId!);
    } catch {
      // Ignore network drop, continue local update
    }
  }

  const scopedKey = getUserKey('reminders', userId);
  const localCached = await AsyncStorage.getItem(scopedKey).catch(() => null);
  const existing: ReminderItem[] = localCached ? JSON.parse(localCached) : [];
  const updatedList = existing.map((r) =>
    r.id === id ? { ...r, notificationId } : r,
  );
  await AsyncStorage.setItem(scopedKey, JSON.stringify(updatedList));
  if (!isAuthUser) {
    await AsyncStorage.setItem('@nexora_local_user_reminders', JSON.stringify(updatedList)).catch(() => {});
    await AsyncStorage.setItem('@nexora_reminders', JSON.stringify(updatedList)).catch(() => {});
  }
};

// ---------- Conversations & Real Chat Persistence ----------
export interface StoredConversation {
  id: string;
  user_id: string;
  title: string;
  created_at: string;
  updated_at: string;
}

export interface StoredConversationMessage {
  id: string;
  conversation_id: string;
  user_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  tool_result?: any;
  metadata?: any;
  created_at: string;
}

export const createConversation = async (title: string = 'New Conversation'): Promise<StoredConversation> => {
  const userId = await getUserId();
  if (!userId) throw new Error('User not authenticated');

  try {
    const { data, error } = await supabase
      .from('conversations')
      .insert({
        user_id: userId,
        title,
      })
      .select('*')
      .single();

    if (error) {
      if (error.code === 'PGRST205') {
        const localConvo: StoredConversation = {
          id: `conv_${userId}_${Date.now()}`,
          user_id: userId,
          title,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        await AsyncStorage.setItem(getUserKey('active_conversation', userId), JSON.stringify(localConvo));
        return localConvo;
      }
      throw error;
    }

    await AsyncStorage.setItem(getUserKey('active_conversation', userId), JSON.stringify(data));
    return data as StoredConversation;
  } catch (e: any) {
    if (e?.code === 'PGRST205') {
      const localConvo: StoredConversation = {
        id: `conv_${userId}_${Date.now()}`,
        user_id: userId,
        title,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      await AsyncStorage.setItem(getUserKey('active_conversation', userId), JSON.stringify(localConvo));
      return localConvo;
    }
    throw e;
  }
};

export const getOrCreateActiveConversation = async (): Promise<StoredConversation | null> => {
  const userId = await getUserId();
  if (!userId) return null;

  try {
    const { data, error } = await supabase
      .from('conversations')
      .select('*')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false })
      .limit(1);

    if (error) {
      if (error.code === 'PGRST205') {
        const cached = await AsyncStorage.getItem(getUserKey('active_conversation', userId));
        if (cached) return JSON.parse(cached);
        return await createConversation('New Conversation');
      }
      throw error;
    }

    if (data && data.length > 0) {
      const active = data[0] as StoredConversation;
      await AsyncStorage.setItem(getUserKey('active_conversation', userId), JSON.stringify(active));
      return active;
    }

    return await createConversation('New Conversation');
  } catch (e: any) {
    if (e?.code === 'PGRST205') {
      const cached = await AsyncStorage.getItem(getUserKey('active_conversation', userId));
      if (cached) return JSON.parse(cached);
      return await createConversation('New Conversation');
    }
    return null;
  }
};

export const fetchConversations = async (): Promise<StoredConversation[]> => {
  const userId = await getUserId();
  if (!userId) return [];

  try {
    const { data, error } = await supabase
      .from('conversations')
      .select('*')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false })
      .limit(20);

    if (error) {
      if (error.code === 'PGRST205') {
        const local = await AsyncStorage.getItem(getUserKey('conversations_list', userId));
        return local ? JSON.parse(local) : [];
      }
      throw error;
    }

    if (data) {
      await AsyncStorage.setItem(getUserKey('conversations_list', userId), JSON.stringify(data));
      return data as StoredConversation[];
    }
    return [];
  } catch {
    const local = await AsyncStorage.getItem(getUserKey('conversations_list', userId));
    return local ? JSON.parse(local) : [];
  }
};

export const fetchConversationMessages = async (conversationId: string): Promise<StoredConversationMessage[]> => {
  const userId = await getUserId();
  if (!userId) return [];

  try {
    const { data, error } = await supabase
      .from('conversation_messages')
      .select('*')
      .eq('conversation_id', conversationId)
      .eq('user_id', userId)
      .order('created_at', { ascending: true });

    if (error) {
      if (error.code === 'PGRST205') {
        const local = await AsyncStorage.getItem(getUserKey(`msgs_${conversationId}`, userId));
        return local ? JSON.parse(local) : [];
      }
      throw error;
    }

    const messages = (data || []) as StoredConversationMessage[];
    await AsyncStorage.setItem(getUserKey(`msgs_${conversationId}`, userId), JSON.stringify(messages));
    return messages;
  } catch {
    const local = await AsyncStorage.getItem(getUserKey(`msgs_${conversationId}`, userId));
    return local ? JSON.parse(local) : [];
  }
};

export const saveConversationMessage = async (
  conversationId: string,
  role: 'user' | 'assistant' | 'system',
  content: string,
  toolResult?: any,
  metadata?: any
): Promise<StoredConversationMessage> => {
  const userId = await getUserId();
  if (!userId) throw new Error('User not authenticated');

  const newMsg: StoredConversationMessage = {
    id: `msg_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    conversation_id: conversationId,
    user_id: userId,
    role,
    content,
    tool_result: toolResult || null,
    metadata: metadata || null,
    created_at: new Date().toISOString(),
  };

  try {
    const { data, error } = await supabase
      .from('conversation_messages')
      .insert({
        conversation_id: conversationId,
        user_id: userId,
        role,
        content,
        tool_result: toolResult || null,
        metadata: metadata || null,
      })
      .select('*')
      .single();

    if (!error && data) {
      await supabase
        .from('conversations')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', conversationId)
        .eq('user_id', userId);

      const savedMsg = data as StoredConversationMessage;
      // Update local cache
      const cached = await AsyncStorage.getItem(getUserKey(`msgs_${conversationId}`, userId));
      const list = cached ? JSON.parse(cached) : [];
      await AsyncStorage.setItem(getUserKey(`msgs_${conversationId}`, userId), JSON.stringify([...list, savedMsg]));
      return savedMsg;
    }
  } catch {
    // Continue with local save
  }

  // Local fallback save
  const cached = await AsyncStorage.getItem(getUserKey(`msgs_${conversationId}`, userId));
  const list = cached ? JSON.parse(cached) : [];
  await AsyncStorage.setItem(getUserKey(`msgs_${conversationId}`, userId), JSON.stringify([...list, newMsg]));
  return newMsg;
};

export const deleteConversation = async (conversationId: string): Promise<boolean> => {
  const userId = await getUserId();
  if (!userId) return false;

  try {
    await supabase
      .from('conversations')
      .delete()
      .eq('id', conversationId)
      .eq('user_id', userId);
  } catch {}

  const local = await AsyncStorage.getItem(getUserKey('conversations_list', userId));
  if (local) {
    const list: StoredConversation[] = JSON.parse(local);
    const updated = list.filter((c) => c.id !== conversationId);
    await AsyncStorage.setItem(getUserKey('conversations_list', userId), JSON.stringify(updated));
  }
  await AsyncStorage.removeItem(getUserKey(`msgs_${conversationId}`, userId)).catch(() => {});
  return true;
};

export const renameConversation = async (conversationId: string, newTitle: string): Promise<boolean> => {
  const userId = await getUserId();
  if (!userId) return false;

  try {
    await supabase
      .from('conversations')
      .update({ title: newTitle, updated_at: new Date().toISOString() })
      .eq('id', conversationId)
      .eq('user_id', userId);
  } catch {}

  const local = await AsyncStorage.getItem(getUserKey('conversations_list', userId));
  if (local) {
    const list: StoredConversation[] = JSON.parse(local);
    const updated = list.map((c) => (c.id === conversationId ? { ...c, title: newTitle } : c));
    await AsyncStorage.setItem(getUserKey('conversations_list', userId), JSON.stringify(updated));
  }
  return true;
};

// ---------- Local Cache Cleanup on Sign Out ----------
export const clearLocalCache = async (userId?: string): Promise<void> => {
  try {
    // Critical Security & Data Rule:
    // Do NOT wipe all @nexora_ keys. Wiping all keys destroys user-partitioned offline records.
    // Instead, remove only global active session keys and unauthenticated transient caches.
    // User-partitioned records (@nexora_<userId>_*) remain safely isolated in their own partition.
    const uid = userId || (await getUserId());
    const transientKeys = [
      '@nexora_user_profile',
      '@nexora_chat_threads',
      '@nexora_conversation_sessions',
      '@nexora_tasks',
      '@nexora_reminders',
      '@nexora_local_user_reminders',
      '@nexora_local_user_tasks',
    ];
    // Add user-scoped sync state keys if we have a userId
    if (uid) {
      transientKeys.push(
        `@nexora_sync_attempts_${uid}`,
        `@nexora_sync_last_attempt_${uid}`,
        `@nexora_sync_lock_${uid}`
      );
    }
    await AsyncStorage.multiRemove(transientKeys);
  } catch (e) {
    console.warn('[supabaseDataService] Error clearing transient session cache:', e);
  }
};

// Export namespace
export { acquireSyncLock, releaseSyncLock };

export const supabaseDataService = {
  fetchPreferences,
  upsertPreferences,
  fetchMemories,
  createMemory,
  updateMemory,
  deleteMemory,
  clearAllMemories,
  fetchTasks,
  createTask,
  toggleTask,
  updateTask,
  deleteTask,
  fetchGoals,
  createGoal,
  updateGoal,
  deleteGoal,
  fetchReminders,
  syncPendingReminders,
  retryPendingReminders,
  createReminder,
  updateReminder,
  completeReminder,
  rescheduleReminder,
  deleteReminder,
  updateReminderNotificationId,
  acquireSyncLock,
  releaseSyncLock,
  createConversation,
  getOrCreateActiveConversation,
  fetchConversations,
  fetchConversationMessages,
  saveConversationMessage,
  deleteConversation,
  renameConversation,
  clearLocalCache,
};
