/**
 * NEXORA AI — Real Reminders & Notification Architecture
 * Handles persistent reminder creation, cancellation, completion,
 * missed reminder detection, and native device alarm/notification scheduling.
 * Sources of truth: live public.reminders table in Supabase via supabaseDataService
 * Local offline scheduler: native Android notification alarms via expo-notifications.
 */

import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import { supabaseDataService, updateReminderNotificationId, acquireSyncLock, releaseSyncLock, getUserId, isUuid } from '../backend/supabaseDataService';
import { CreateReminderResult } from '../backend/supabaseDataService';
import { SpeechService } from '../voice/speechService';
import { StorageService } from '../storage';

// Configure foreground notification handling so alerts show banner and play sound (native mobile only)
if (Platform.OS !== 'web') {
  try {
    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: true,
        shouldSetBadge: true,
      }),
    });
  } catch {}
}

export interface ReminderItem {
  id: string;
  userId?: string;
  title: string;
  dueTime: string; // ISO date-time string
  category: 'study' | 'work' | 'fitness' | 'personal' | 'medication' | 'social';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  status: 'pending' | 'completed' | 'missed' | 'cancelled' | 'snoozed';
  isPinned?: boolean;
  relaxationMinutes?: number;
  isShared?: boolean;
  groupId?: string;
  groupName?: string;
  createdBy: string;
  notes?: string;
  createdAt: string;
  completedAt?: string;
  notified?: boolean;
  syncStatus?: 'synced' | 'pending_sync' | 'local_only' | 'failed';
  notificationId?: string;
  syncAttempts?: number;
  lastSyncAttempt?: string; // ISO timestamp of last sync attempt
  clientId?: string; // Client-generated idempotency key for stable identity across sync retries
}

export const ReminderService = {
  /**
   * Request native or web notification permissions and configure Android channel
   */
  async ensureNotificationPermissions(): Promise<boolean> {
    try {
      if (Platform.OS === 'web') {
        if (typeof window !== 'undefined' && 'Notification' in window) {
          if (Notification.permission === 'granted') return true;
          if (Notification.permission !== 'denied') {
            const res = await Notification.requestPermission();
            return res === 'granted';
          }
        }
        return false;
      }

      if (Platform.OS === 'android') {
        await Notifications.setNotificationChannelAsync('nexora-reminders', {
          name: 'NEXORA Reminders & Alarms',
          importance: Notifications.AndroidImportance.MAX,
          vibrationPattern: [0, 250, 250, 250],
          lightColor: '#00E5FF',
          sound: 'default',
          enableLights: true,
          enableVibrate: true,
          showBadge: true,
        });
      }

      const { status: existingStatus } = await Notifications.getPermissionsAsync();
      let finalStatus = existingStatus;
      if (existingStatus !== 'granted') {
        const { status } = await Notifications.requestPermissionsAsync();
        finalStatus = status;
      }
      return finalStatus === 'granted';
    } catch (e) {
      console.warn('[ReminderService] Notification permissions check warning:', e);
      return false;
    }
  },

  /**
   * Schedule a native offline alarm/notification for a reminder
   */
  async scheduleNativeNotification(reminder: ReminderItem): Promise<string | undefined> {
    try {
      const targetDate = new Date(reminder.dueTime);
      const diffMs = targetDate.getTime() - Date.now();

      // Only schedule future reminders
      if (diffMs <= 0) {
        return undefined;
      }

      if (Platform.OS === 'web') {
        const hasPerm = await this.ensureNotificationPermissions();
        if (hasPerm && typeof window !== 'undefined' && 'Notification' in window) {
          const timeoutId = setTimeout(() => {
            try {
              new Notification(`⏰ Reminder: ${reminder.title}`, {
                body: reminder.notes || `Scheduled for ${targetDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
              });
            } catch {}
          }, Math.min(diffMs, 2147483647));
          return `web_timer_${timeoutId}`;
        }
        return undefined;
      }

      const hasPermission = await this.ensureNotificationPermissions();
      if (!hasPermission) {
        console.warn('[ReminderService] Notification permission not granted; saved to database only.');
        return undefined;
      }

      const notificationId = await Notifications.scheduleNotificationAsync({
        identifier: `rem_${reminder.id}`,
        content: {
          title: `⏰ Reminder: ${reminder.title}`,
          body: reminder.notes || `Scheduled for ${targetDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
          data: { reminderId: reminder.id, category: reminder.category },
          sound: true,
          priority: Notifications.AndroidNotificationPriority.MAX,
        },
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.DATE,
          date: targetDate,
          channelId: 'nexora-reminders',
        },
      });

      return notificationId;
    } catch (err) {
      console.warn('[ReminderService] Failed to schedule native notification:', err);
      return undefined;
    }
  },

  /**
   * Cancel a scheduled native notification by reminder ID
   */
  async cancelNativeNotification(reminderId: string): Promise<void> {
    try {
      if (Platform.OS === 'web') {
        return;
      }
      await Notifications.cancelScheduledNotificationAsync(`rem_${reminderId}`).catch(() => {});
    } catch {}
  },

  /**
   * Retrieve all reminders and automatically evaluate missed states
   */
  async getReminders(): Promise<ReminderItem[]> {
    try {
      let reminders = await supabaseDataService.fetchReminders();
      const now = new Date();
      const missedToUpdate: string[] = [];

      // Detect missed reminders
      reminders = reminders.map((rem) => {
        if (rem.status === 'pending' && new Date(rem.dueTime) < now) {
          missedToUpdate.push(rem.id);
          return { ...rem, status: 'missed' as const };
        }
        return rem;
      });

      // Asynchronously update missed status in database
      if (missedToUpdate.length > 0) {
        Promise.all(
          missedToUpdate.map((id) =>
            supabaseDataService.updateReminder(id, { status: 'missed' }).catch(() => null)
          )
        ).catch(() => {});
      }

      return reminders;
    } catch {
      return [];
    }
  },

  /**
   * Create and persist a new reminder both in database and on native device scheduler
   */
  async createReminder(
    title: string,
    dueTime: string,
    category: ReminderItem['category'] = 'personal',
    priority: ReminderItem['priority'] = 'medium',
    options?: {
      isShared?: boolean;
      groupId?: string;
      groupName?: string;
      notes?: string;
      isPinned?: boolean;
      relaxationMinutes?: number;
      speak?: boolean;
      voiceLanguage?: string;
      clientId?: string;
    }
  ): Promise<CreateReminderResult> {
    // Idempotency gate: if a reminder with the same clientId already exists
    // locally, return it instead of creating a duplicate. This covers MCP
    // double-invocation, retries, and race conditions.
    if (options?.clientId) {
      try {
        const allReminders = await this.getReminders();
        const existing = allReminders.find((r) => r.clientId === options.clientId);
        if (existing) {
          return {
            success: true,
            status: existing.syncStatus === 'synced' ? 'saved' : (existing.syncStatus ?? 'pending_sync'),
            reminder: existing,
            error: undefined,
          };
        }
      } catch {
        // If dedup check fails, proceed with creation (best effort)
      }
    }

    const result = await supabaseDataService.createReminder({
      title: title.trim(),
      dueTime,
      category,
      priority,
      notes: options?.notes,
      isPinned: options?.isPinned,
      relaxationMinutes: options?.relaxationMinutes,
      clientId: options?.clientId,
    });

    // Schedule real native device notification so alarm triggers even when app is closed.
    // Notification scheduling is best-effort: a failure here must NEVER cause the reminder
    // creation to be reported as failed — the reminder is already persisted.
    //
    // Local device notifications are scheduled for every successful save (including
    // pending_sync / local_only) because they are device-local and do not require a
    // server-side record. Skipping them would mean reminders created while offline never fire.
    if (result.success && result.reminder && result.reminder.id) {
      const notificationId = await this.scheduleNativeNotification(result.reminder);

      // Persist the native notification id back to the reminder record so it can be
      // cancelled/updated later. Only do this for server-backed records (status === 'saved');
      // for pending_sync / local_only the local id is replaced once the reminder syncs.
      if (notificationId && result.status === 'saved') {
        await supabaseDataService
          .updateReminder(result.reminder.id, { notificationId })
          .catch(() => {});
      }

      // Voice alert is NOT scheduled here. Voice alerts for scheduled reminders
      // require background processing at due time, which is not available on mobile
      // without additional native code. expo-speech only works in the foreground,
      // so speaking at creation time would announce the reminder immediately instead
      // of at its due time — which is incorrect. The notification itself (with sound)
      // fires at the due time via the OS alarm subsystem.
    }

    return result;
  },

  /**
   * Verify that a created reminder was actually persisted and is retrievable
   * through the existing reminder data service (Supabase + local cache).
   *
   * A reminder is considered verified ONLY when:
   *  - The save reported status 'saved' (cloud insert succeeded), AND
   *  - The reminder is retrievable via ReminderService.getReminders()
   *    matching by client_id (idempotency key) or reminder id.
   *
   * pending_sync / local_only / failed statuses are NOT treated as verified
   * success. This single method is the shared verification used by both Chat
   * (AppContext.sendMessage) and Voice (LiveVoiceScreen) so both modalities
   * apply identical persistence rules.
   *
   * @param saveResult - the CreateReminderResult from ReminderService.createReminder
   * @param allReminders - optional pre-fetched reminders to avoid a duplicate DB request
   */
  async verifyReminderPersistence(
    saveResult: CreateReminderResult,
    allReminders?: ReminderItem[]
  ): Promise<{
    saved: boolean;
    status:
      | 'saved'
      | 'pending_sync'
      | 'local_only'
      | 'failed'
      | 'verification_failed';
    reminder?: ReminderItem;
  }> {
    const reminders = allReminders ?? (await this.getReminders());
    const reminder = saveResult.reminder;

    if (saveResult.status === 'saved' && reminder) {
      const savedReminder = reminders.find(
        (r) => r.clientId === reminder.clientId || r.id === reminder.id
      );
      if (savedReminder) {
        return { saved: true, status: 'saved', reminder: savedReminder };
      }
      // Cloud insert reported success but reminder is not retrievable.
      return { saved: false, status: 'verification_failed', reminder };
    }

    return {
      saved: false,
      status: saveResult.status,
      reminder,
    };
  },

  /**
   * Mark reminder as completed and cancel scheduled alarm
   */
  async completeReminder(id: string): Promise<ReminderItem[]> {
    await this.cancelNativeNotification(id);
    const updatedItem = await supabaseDataService.completeReminder(id);
    const existing = await this.getReminders();
    return existing.map((r) => (r.id === id ? updatedItem : r));
  },

  /**
   * Cancel / Delete a reminder, archive to safe recovery history, and clear native scheduled alarm
   */
  async cancelReminder(id: string): Promise<ReminderItem[]> {
    await this.cancelNativeNotification(id);
    const existing = await this.getReminders();
    const target = existing.find((r) => r.id === id);
    if (target) {
      await StorageService.archiveDeletedReminder(target).catch(() => {});
    }
    await supabaseDataService.deleteReminder(id);
    return existing.filter((r) => r.id !== id);
  },

  /**
   * Reschedule a reminder and update native alarm
   */
  async rescheduleReminder(id: string, newDueTime: string): Promise<ReminderItem[]> {
    await this.cancelNativeNotification(id);
    const updatedItem = await supabaseDataService.rescheduleReminder(id, newDueTime);
    const existing = await this.getReminders();
    const updated = existing.map((r) => (r.id === id ? updatedItem : r));
    if (updatedItem) {
      this.scheduleNativeNotification(updatedItem).catch(() => {});
    }
    return updated;
  },

  /**
   * Snooze a reminder for specified minutes (default 10)
   */
  async snoozeReminder(id: string, minutes: number = 10): Promise<ReminderItem[]> {
    await this.cancelNativeNotification(id);
    const newDueTime = new Date(Date.now() + minutes * 60 * 1000).toISOString();
    const updatedItem = await supabaseDataService.updateReminder(id, {
      dueTime: newDueTime,
      status: 'snoozed',
      completedAt: null,
    });
    const existing = await this.getReminders();
    const updated = existing.map((r) => (r.id === id ? updatedItem : r));
    if (updatedItem) {
      this.scheduleNativeNotification(updatedItem).catch(() => {});
    }
    return updated;
  },

  /**
   * Pin or unpin a reminder for priority visibility
   */
  async togglePinReminder(id: string): Promise<ReminderItem[]> {
    const existing = await this.getReminders();
    const target = existing.find((r) => r.id === id);
    if (!target) return existing;
    const isPinned = !target.isPinned;
    const updatedItem = await supabaseDataService.updateReminder(id, {
      isPinned,
    });
    return existing.map((r) => (r.id === id ? updatedItem : r));
  },

  /**
   * Edit title or time of an existing reminder (updates record, never duplicates)
   */
  async updateReminderDetails(
    id: string,
    updates: { title?: string; dueTime?: string; category?: ReminderItem['category']; priority?: ReminderItem['priority']; notes?: string; relaxationMinutes?: number }
  ): Promise<ReminderItem[]> {
    await this.cancelNativeNotification(id);
    const updatedItem = await supabaseDataService.updateReminder(id, updates);
    const existing = await this.getReminders();
    const updated = existing.map((r) => (r.id === id ? updatedItem : r));
    if (updatedItem && updatedItem.status !== 'completed') {
      this.scheduleNativeNotification(updatedItem).catch(() => {});
    }
    return updated;
  },

  /**
   * Get missed reminders that need attention
   */
  async getMissedReminders(): Promise<ReminderItem[]> {
    const reminders = await this.getReminders();
    return reminders.filter((r) => r.status === 'missed');
  },

  /**
   * Speak a reminder aloud using the device TTS engine.
   * Best-effort: TTS failure must never prevent reminder creation from succeeding.
   * Respects quiet hours if preferences are provided.
   *
   * NOTE: This uses expo-speech which only works while the app is in the foreground.
   * Background/terminated-app TTS is NOT reliable on Android without additional native
   * code. This method is foreground-only by design.
   */
  async speakReminder(
    reminder: ReminderItem,
    language?: string,
    preferences?: { notificationsEnabled?: boolean; quietHoursEnabled?: boolean; quietHoursStart?: string; quietHoursEnd?: string },
  ): Promise<void> {
    // Voice announcements are opt-in: only speak if notifications are enabled
    if (preferences?.notificationsEnabled === false) {
      return;
    }

    // Respect quiet hours if configured
    if (preferences?.quietHoursEnabled && preferences.quietHoursStart && preferences.quietHoursEnd) {
      if (this.isWithinQuietHours(preferences.quietHoursStart, preferences.quietHoursEnd)) {
        return;
      }
    }

    const text = `Reminder: ${reminder.title}`;

    try {
      await SpeechService.speak(text, {
        language: language || 'en-US',
        rate: 0.95,
        pitch: 1.0,
      });
    } catch {
      // TTS failure must never prevent reminder creation or notification scheduling
      console.warn('[ReminderService] TTS failed for reminder:', reminder.id);
    }
  },

  /**
   * Check if the current time falls within the configured quiet hours window.
   * Handles overnight windows (e.g., 22:00 to 07:00).
   */
  isWithinQuietHours(startTime: string, endTime: string): boolean {
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();

    const [startH, startM] = startTime.split(':').map(Number);
    const startMinutes = startH * 60 + startM;

    const [endH, endM] = endTime.split(':').map(Number);
    const endMinutes = endH * 60 + endM;

    if (startMinutes < endMinutes) {
      // Same-day window (e.g., 22:00 to 23:00)
      return nowMinutes >= startMinutes && nowMinutes < endMinutes;
    } else {
      // Overnight window (e.g., 22:00 to 07:00)
      return nowMinutes >= startMinutes || nowMinutes < endMinutes;
    }
  },

  /**
   * Manually retry all reminders with syncStatus 'failed' or 'pending_sync'.
   * Resets attempt counters for 'failed' reminders so they get a fresh
   * set of MAX_SYNC_ATTEMPTS attempts. Returns the number retried.
   */
  async retryPendingReminders(): Promise<{ retried: number; total: number }> {
    return supabaseDataService.retryPendingReminders();
  },

  /**
   * Schedule native notifications for all pending reminders with future due times.
   * Called on app startup and foreground resumption to rebuild in-memory alarm state
   * after process death or reboot. Best-effort: failures are logged but not thrown.
   */
  async scheduleAllPendingReminders(): Promise<{ scheduled: number; skipped: number }> {
    const resolvedUserId = await getUserId();
    if (!resolvedUserId || !isUuid(resolvedUserId)) {
      return { scheduled: 0, skipped: 0 };
    }

    const userId = resolvedUserId;

    // Acquire per-user sync lock to prevent concurrent scheduling triggers
    const lockAcquired = await acquireSyncLock(userId);
    if (!lockAcquired) {
      return { scheduled: 0, skipped: 0 };
    }

    try {
      const reminders = await this.getReminders();
      const now = Date.now();
      let scheduled = 0;
      let skipped = 0;

      for (const reminder of reminders) {
        // Only schedule pending reminders with future due times
        if (reminder.status !== 'pending') {
          skipped++;
          continue;
        }

        const dueTime = new Date(reminder.dueTime).getTime();
        if (dueTime <= now) {
          // Past-due reminders should not be scheduled
          skipped++;
          continue;
        }

        try {
          const notificationId = await this.scheduleNativeNotification(reminder);
          if (notificationId) {
            scheduled++;
          } else {
            skipped++;
          }
        } catch {
          // Best-effort: never throw
          skipped++;
        }
      }

      return { scheduled, skipped };
    } finally {
      // Always release the lock, even on errors
      await releaseSyncLock(userId);
    }
  },
};
