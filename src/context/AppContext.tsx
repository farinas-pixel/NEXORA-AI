import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { AppState } from 'react-native';
import type { AvatarState } from '../config/constants';
import type { TabName } from '../components/common/BottomNavBar';
import {
  StoredMemory,
  TaskItem,
  SmartDevice,
  UserPreferences,
  UserProfile,
 StorageService } from '../services/storage';
import { SpeechService } from '../services/voice/speechService';
import { ToolManager } from '../services/tools/toolManager';
import { supabase } from '../services/auth/supabaseClient';
import { signIn as supabaseSignIn, signUp as supabaseSignUp, signOut as supabaseSignOut, resetPassword as supabaseResetPassword, restoreSession, type RestoreSessionResult } from '../services/auth/authService';
import { supabaseDataService } from '../services/backend/supabaseDataService';
import * as SecureStore from '../services/secureStore';
import { AIBrain, RobotReaction, VisualEnvironment, InferredContext, DetectedLanguage, AgentRole } from '../services/ai/aiBrain';
import { NetworkService } from '../services/network/networkService';
import { ReminderService, ReminderItem } from '../services/reminders/reminderService';
import { CreateReminderResult } from '../services/backend/supabaseDataService';
import { SocialService } from '../services/social/socialService';
import { AppLanguage, TranslationKey, translate } from '../i18n';

export interface ChatMessage {
  id: string;
  sender: 'user' | 'nex';
  text: string;
  timestamp: string;
  imageUri?: string;
  attachment?: {
    name: string;
    type: string;
    size: number;
    uri: string;
  };
  toolResult?: {
    toolName: string;
    output: string;
  };
  reminderConfirmation?: {
    saved: boolean;
    status: 'saved' | 'pending_sync' | 'local_only' | 'failed' | 'verification_failed';
    title?: string;
    dueTime?: string;
    category?: string;
    section?: string;
    message?: string;
  };
  inferredContext?: InferredContext;
  selectedAgent?: AgentRole;
  detectedLanguage?: DetectedLanguage;
  followUpSuggestions?: string[];
  robotReaction?: RobotReaction;
}

export type BotMode =
  | 'general'
  | 'study'
  | 'cooking'
  | 'coding'
  | 'travel'
  | 'fitness'
  | 'home'
  | 'entertainment'
  | 'assistant';

interface AppContextType {
  // Auth & Profile
  isAuthenticated: boolean;
  user: UserProfile | null;
  signIn: (email: string, password: string) => Promise<boolean>;
  signUp: (name: string, email: string, password: string) => Promise<{ success: boolean; requiresEmailConfirmation?: boolean }>;
  signOut: () => Promise<void>;
  resetPassword: (email: string) => Promise<any>;
  updateUserProfile: (updates: Partial<UserProfile>) => Promise<UserProfile>;

  // Avatar & Mode
  avatarState: AvatarState;
  robotReaction: RobotReaction;
  setRobotReaction: (reaction: RobotReaction) => void;
  visualEnvironment: VisualEnvironment;
  activeMode: BotMode;
  setActiveMode: (mode: BotMode) => void;
  setAvatarState: (state: AvatarState) => void;

  // Navigation
  activeTab: TabName;
  setActiveTab: (tab: TabName) => void;

  // Chat & AI
  activeConversationId: string | null;
  setActiveConversationId: (id: string | null) => void;
  startNewConversation: () => Promise<string>;
  switchConversation: (id: string) => Promise<void>;
  messages: ChatMessage[];
  sendMessage: (text: string, imageUri?: string, attachment?: any) => Promise<void>;
  clearChat: () => void;

  // Voice & Speech
  isSpeaking: boolean;
  speakText: (text: string) => Promise<void>;
  stopSpeaking: () => Promise<void>;

  // Memory Vault
  memories: StoredMemory[];
  addMemory: (category: StoredMemory['category'], content: string, securityTier: StoredMemory['securityTier']) => Promise<void>;
  updateMemory: (id: string, content: string) => Promise<void>;
  deleteMemory: (id: string) => Promise<void>;
  clearAllMemories: () => Promise<void>;

  // Tasks & Daily Planner
  tasks: TaskItem[];
  addTask: (title: string, category: TaskItem['category'], priority: TaskItem['priority'], dueDate?: string) => Promise<void>;
  refreshTasks?: () => Promise<void>;
  toggleTask: (id: string) => Promise<void>;
  deleteTask: (id: string) => Promise<void>;

  // Reminders
  reminders: ReminderItem[];
  missedReminders: ReminderItem[];
  refreshReminders: () => Promise<ReminderItem[]>;
  createReminder: (title: string, dueTime: string, category?: ReminderItem['category'], priority?: ReminderItem['priority']) => Promise<CreateReminderResult>;
  completeReminder: (id: string) => Promise<void>;
  rescheduleReminder: (id: string, newDueTime: string) => Promise<void>;
  cancelReminder: (id: string) => Promise<void>;

  // Smart Home
  devices: SmartDevice[];
  toggleDevice: (id: string) => Promise<void>;

  // Preferences
  preferences: UserPreferences;
  updatePreferences: (prefs: Partial<UserPreferences>) => Promise<void>;

  // Localization & Onboarding
  appLanguage: AppLanguage;
  setAppLanguage: (lang: AppLanguage) => Promise<void>;
  aiLanguage: string;
  setAiLanguage: (lang: string) => Promise<void>;
  hasCompletedOnboarding: boolean;
  completeOnboarding: () => Promise<void>;
  resetOnboarding: () => Promise<void>;
  hasCompletedIntro: boolean;
  completeIntro: () => Promise<void>;
  resetIntro: () => Promise<void>;
  hasSelectedLanguage: boolean;
  completeLanguageSelection: () => Promise<void>;
  resetLanguageSelection: () => Promise<void>;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;

  // Network State
  isOnline: boolean;

  // Authentication Initialization Lifecycle
  isAuthReady: boolean;
  restoreStatus: 'idle' | 'restoring' | 'success' | 'no-session' | 'error';
  restoreError: Error | null;
  retryRestoreSession: () => Promise<void>;
}

const INITIAL_MESSAGES: ChatMessage[] = [];

const DEFAULT_ENVIRONMENT: VisualEnvironment = {
  context: 'general',
  accentColor: '#00E5FF',
  glowColor: '#00E5FF',
  ambientTone: 'rgba(0, 229, 255, 0.08)',
  particlesPreset: 'subtle_cyan',
  backdropDescription: 'Sovereign companion space',
};

const AppContext = createContext<AppContextType | undefined>(undefined);

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [isAuthReady, setIsAuthReady] = useState<boolean>(false);
  const [user, setUser] = useState<UserProfile | null>(null);

  // User ref to ensure asynchronous and lifecycle callbacks always reference the latest user without triggering render/effect cycles
  const userRef = useRef<UserProfile | null>(user);
  useEffect(() => {
    userRef.current = user;
  }, [user]);

  // Lifecycle guards for session restoration to guarantee single execution per provider mount,
  // while safely handling React Strict Mode preliminary unmount/remount cycles
  const sessionRestoreStartedRef = useRef<boolean>(false);
  const hasCompletedAuthResolutionRef = useRef<boolean>(false);

  const [avatarState, setAvatarState] = useState<AvatarState>('idle');
  const [robotReaction, setRobotReaction] = useState<RobotReaction>('idle');
  const [visualEnvironment, setVisualEnvironment] = useState<VisualEnvironment>(DEFAULT_ENVIRONMENT);
  const [activeMode, setActiveMode] = useState<BotMode>('general');
  const [activeTab, setActiveTab] = useState<TabName>('Home');
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>(INITIAL_MESSAGES);
  const [isSpeaking, setIsSpeaking] = useState<boolean>(false);

  const [memories, setMemories] = useState<StoredMemory[]>([]);
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [reminders, setReminders] = useState<ReminderItem[]>([]);
  const [missedReminders, setMissedReminders] = useState<ReminderItem[]>([]);
  const [devices, setDevices] = useState<SmartDevice[]>([]);
  const [preferences, setPreferences] = useState<UserPreferences>({
    speechRate: 1.0,
    speechPitch: 1.0,
    voiceModel: 'en-US-Neural',
    autoSpeak: true,
    highContrast: false,
    reduceMotion: false,
    soloMode: false,
  });

  const [appLanguage, setAppLanguageState] = useState<AppLanguage>('en-US');
  const [aiLanguage, setAiLanguageState] = useState<string>('auto');
  const [hasCompletedOnboarding, setHasCompletedOnboarding] = useState<boolean>(false);
  const [hasCompletedIntro, setHasCompletedIntro] = useState<boolean>(false);
  const [hasSelectedLanguage, setHasSelectedLanguage] = useState<boolean>(false);
  const [restoreStatus, setRestoreStatus] = useState<'idle' | 'restoring' | 'success' | 'no-session' | 'error'>('idle');
  const [restoreError, setRestoreError] = useState<Error | null>(null);

  const [isOnline, setIsOnline] = useState<boolean>(true);

  const refreshReminders = useCallback(async (): Promise<ReminderItem[]> => {
    try {
      const all = await ReminderService.getReminders();
      setReminders(all);
      setMissedReminders(all.filter((r) => r.status === 'missed'));
      return all;
    } catch (e) {
      console.warn('[AppContext] Failed to refresh reminders:', e);
      return [];
    }
  }, []);

  const loadUserData = useCallback(async (targetUserId?: string) => {
    try {
      // NOTE: Automatic targeted data reset has been disabled on startup.
      // DataResetService.ensureTargetedReset() is preserved as an exported
      // service method for explicit/test invocation only — it no longer runs
      // automatically and therefore cannot destructively reset production user
      // data (reminders/tasks) on fresh web visits or during auth restoration.
      const { data: sessionData } = await supabase.auth.getSession();
      const currentUserId = targetUserId || userRef.current?.id || sessionData?.session?.user?.id;

      const [savedMems, savedTasks, savedPrefs, savedReminders, activeConvo] = await Promise.all([
        supabaseDataService.fetchMemories().catch(() => []),
        supabaseDataService.fetchTasks().catch(() => []),
        supabaseDataService.fetchPreferences().catch(() => null),
        ReminderService.getReminders().catch(() => []),
        currentUserId ? supabaseDataService.getOrCreateActiveConversation().catch(() => null) : Promise.resolve(null),
      ]);
      setMemories(savedMems);
      setTasks(savedTasks);
      if (savedPrefs) {
        setPreferences(savedPrefs);
      }
      setReminders(savedReminders);
      setMissedReminders(savedReminders.filter((r) => r.status === 'missed'));

      // Schedule native notifications for pending reminders after app restart
      // This rebuilds in-memory alarm state after process death or reboot
      try {
        const syncResult = await ReminderService.scheduleAllPendingReminders();
        if (syncResult.scheduled > 0) {
          console.log(
            `[AppContext] Scheduled ${syncResult.scheduled} pending reminder notifications`,
          );
        }
      } catch (e) {
        console.warn('[AppContext] scheduleAllPendingReminders notice:', e);
      }
      if (activeConvo) {
        setActiveConversationId(activeConvo.id);
        const storedMsgs = await supabaseDataService.fetchConversationMessages(activeConvo.id).catch(() => []);
        if (storedMsgs && storedMsgs.length > 0) {
          const mapped: ChatMessage[] = storedMsgs.map((m) => {
            const meta = m.metadata || {};
            return {
              id: m.id,
              sender: m.role === 'user' ? 'user' : 'nex',
              text: m.content,
              timestamp: new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
              imageUri: meta.imageUri,
            attachment: meta.attachment,
              toolResult: m.tool_result || undefined,
              inferredContext: meta.inferredContext,
              selectedAgent: meta.selectedAgent,
              detectedLanguage: meta.detectedLanguage,
              followUpSuggestions: meta.followUpSuggestions,
              robotReaction: meta.robotReaction,
            };
          });
          setMessages(mapped);
        } else {
          setMessages([]);
        }
      }
    } catch (e) {
      console.error('[AppContext] Failed to load user data:', e);
    }
  }, []); // Stable callback: userRef ensures freshness without invalidating effect hooks

  const loadUserDataRef = useRef(loadUserData);
  useEffect(() => {
    loadUserDataRef.current = loadUserData;
  }, [loadUserData]);

  // Monitor hardware network state: offline fallback and auto-reconnect
  useEffect(() => {
    let isMounted = true;

    // Check initial network connection
    NetworkService.checkConnection().then((state) => {
      if (!isMounted) return;
      setIsOnline(state.isOnline);
      if (!state.isOnline) {
        setAvatarState('offline');
        setRobotReaction('attention');
      }
    });

    // Subscribe to network changes
    const unsubscribe = NetworkService.subscribe((state) => {
      if (!isMounted) return;
      setIsOnline(state.isOnline);

      if (state.isOnline) {
        // Reconnected to internet
        setAvatarState('idle');
        setRobotReaction('idle');
        loadUserDataRef.current().catch((e) => {
          console.warn('[AppContext] Network reconnect loadUserData notice:', e);
        });
        // Retry any pending reminders now that connectivity is restored
        ReminderService.retryPendingReminders().catch((e) => {
          console.warn('[AppContext] Network reconnect retryPendingReminders notice:', e);
        });
        supabaseDataService.syncPendingReminders().catch((e) => {
          console.warn('[AppContext] Network reconnect syncPendingReminders notice:', e);
        });
        ReminderService.scheduleAllPendingReminders().catch((e) => {
          console.warn('[AppContext] Network reconnect scheduleAllPendingReminders notice:', e);
        });
      } else {
        // Lost internet connection
        setAvatarState('offline');
        setRobotReaction('attention');
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, []); // Registered once per provider mount lifecycle

  // Sync pending reminders when app returns to foreground
  useEffect(() => {
    let isMounted = true;
    const subscription = AppState.addEventListener('change', (nextAppState) => {
      if (!isMounted) return;
      if (nextAppState === 'active') {
        // App came to foreground — retry pending reminders
        ReminderService.retryPendingReminders().catch((e) => {
          console.warn('[AppContext] Foreground retryPendingReminders notice:', e);
        });
        supabaseDataService.syncPendingReminders().catch((e) => {
          console.warn('[AppContext] Foreground syncPendingReminders notice:', e);
        });
        ReminderService.scheduleAllPendingReminders().catch((e) => {
          console.warn('[AppContext] Foreground scheduleAllPendingReminders notice:', e);
        });
      }
    });

    return () => {
      isMounted = false;
      subscription.remove();
    };
  }, []); // Registered once per provider mount lifecycle

  // Prevent overlapping restoration requests
  const restoreInProgressRef = useRef<boolean>(false);

  // Session restoration with bounded retry. Extracted so it can be reused by
  // retryRestoreSession without duplicating logic.
  const performSessionRestore = useCallback(async (): Promise<void> => {
    // Prevent overlapping restoration requests
    if (restoreInProgressRef.current) {
      return;
    }
    restoreInProgressRef.current = true;

    // Hard deadline: guarantee isAuthReady is set within 20 seconds regardless of
    // what happens inside the restore loop. This prevents the splash screen from
    // remaining stuck indefinitely if Supabase is unreachable, a storage operation
    // hangs, or any other unexpected delay occurs. A hard-deadline resolution does
    // NOT authenticate the user — isAuthenticated stays false and is only set to
    // true on result.status === 'success' from restoreSession().
    const HARD_DEADLINE_MS = 20000;
    let hardDeadlineResolved = false;
    const hardDeadlineTimer = setTimeout(() => {
      if (hardDeadlineResolved) return;
      hardDeadlineResolved = true;
      if (!hasCompletedAuthResolutionRef.current) {
        console.warn(
          '[AppContext] Session restoration hard deadline exceeded — forcing isAuthReady=true',
        );
        setIsAuthenticated(false);
        setUser(null);
        userRef.current = null;
        StorageService.setActiveUser(null);
        setRestoreStatus('error');
        setRestoreError(new Error('Session restoration hard deadline exceeded'));
        setIsAuthReady(true);
        hasCompletedAuthResolutionRef.current = true;
      }
    }, HARD_DEADLINE_MS);

    try {
      const SESSION_RESTORE_TIMEOUT_MS = 10000;
      const MAX_RESTORE_RETRIES = 1;

      let finalRestoreStatus: 'idle' | 'restoring' | 'success' | 'no-session' | 'error' = 'idle';

      setRestoreStatus('restoring');
      setRestoreError(null);

      for (let attempt = 0; attempt <= MAX_RESTORE_RETRIES; attempt++) {
        try {
          const result = await Promise.race([
            restoreSession(),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('Session restoration timeout')), SESSION_RESTORE_TIMEOUT_MS)
            ),
          ]);

          // restoreSession now returns a typed result instead of swallowing errors.
          if (result.status === 'success') {
            StorageService.setActiveUser(result.profile.id);
            userRef.current = result.profile;
            setUser(result.profile);
            setIsAuthenticated(true);
            setRestoreStatus('success');
            finalRestoreStatus = 'success';
            setRestoreError(null);
            StorageService.isolateAndMigrateLegacyRecords(result.profile.id).catch((e) => {
              console.warn('[AppContext] Safe legacy migration notice:', e);
            });
            loadUserDataRef.current(result.profile.id).catch((e) => {
              console.warn('[AppContext] Startup loadUserData notice:', e);
            });
            SocialService.syncPublicProfile(result.profile.name, result.profile.email).catch(() => {});
            break;
          }

          if (result.status === 'no-session') {
            // Genuine confirmed no-session — route to Welcome, not retry.
            setIsAuthenticated(false);
            setUser(null);
            userRef.current = null;
            StorageService.setActiveUser(null);
            setRestoreStatus('no-session');
            finalRestoreStatus = 'no-session';
            setRestoreError(null);
            break;
          }

          // result.status === 'error': network/Supabase failure — treat as uncertain,
          // retry if attempts remain, otherwise mark uncertain without setting isAuthReady.
          if (attempt < MAX_RESTORE_RETRIES) {
            continue;
          }
          setRestoreStatus('error');
          finalRestoreStatus = 'error';
          setRestoreError(result.error);
        } catch (err) {
          // Timeout or unexpected exception from Promise.race
          if (attempt < MAX_RESTORE_RETRIES) {
            continue;
          }
          setRestoreStatus('error');
          finalRestoreStatus = 'error';
          setRestoreError(err as Error);
        }
      }

      hardDeadlineResolved = true;
      clearTimeout(hardDeadlineTimer);
      hasCompletedAuthResolutionRef.current = true;
      // Set isAuthReady once the restore attempt reaches any terminal state
      // (success, no-session, or error). A restore error does NOT authenticate
      // the user — isAuthenticated remains false and is only set to true on
      // result.status === 'success' above.
      setIsAuthReady(true);
    } catch (err) {
      hardDeadlineResolved = true;
      clearTimeout(hardDeadlineTimer);
      // Defensive: guarantee isAuthReady is set even if an unexpected throw
      // escapes the restore loop, so a failed optional service can never keep
      // the app stuck on the Splash screen.
      console.error('[AppContext] Session restoration threw unexpectedly:', err);
      setRestoreStatus('error');
      setRestoreError(err as Error);
      setIsAuthReady(true);
    } finally {
      hardDeadlineResolved = true;
      clearTimeout(hardDeadlineTimer);
      restoreInProgressRef.current = false;
    }
  }, []);

  const retryRestoreSession = useCallback(async () => {
    await performSessionRestore();
  }, [performSessionRestore]);

      // Load persistent data on startup, including auth session & local preferences
  useEffect(() => {
    let isMounted = true;

    // Prevent duplicate execution within the same provider lifecycle
    if (sessionRestoreStartedRef.current) {
      return;
    }
    sessionRestoreStartedRef.current = true;

    (async () => {
      try {
        const [savedLang, savedAiLang, savedOnboarded, savedIntro, savedLangSelected, savedDevices] = await Promise.all([
          StorageService.getAppLanguage(),
          StorageService.getAiLanguage(),
          StorageService.getOnboardingCompleted(),
          StorageService.getIntroCompleted(),
          StorageService.getLanguageSelected(),
          StorageService.getDevices(),
        ]);
        if (!isMounted) return;
        setAppLanguageState(savedLang);
        setAiLanguageState(savedAiLang);
        setHasCompletedOnboarding(savedOnboarded);
        setHasCompletedIntro(savedIntro);
        setHasSelectedLanguage(savedLangSelected || savedLang !== 'en-US');
        setDevices(savedDevices);
      } catch (err) {
        console.warn('[AppContext] Error loading local startup preferences:', err);
      }

      await performSessionRestore();
    })();

    return () => {
      isMounted = false;
      // If unmounted before auth resolution completed (e.g. Strict Mode preliminary cycle), allow subsequent mount to restore
      if (!hasCompletedAuthResolutionRef.current) {
        sessionRestoreStartedRef.current = false;
      }
    };
  }, [performSessionRestore]);

  const signIn = useCallback(async (email: string, password: string) => {
    const result = await supabaseSignIn(email, password);
    if (!result.ok) {
      const err: any = new Error(result.error ?? 'Login failed');
      err.isEmailNotConfirmed = result.isEmailNotConfirmed;
      throw err;
    }
    const profile = result.profile!;
    StorageService.setActiveUser(profile.id);
    userRef.current = profile;
    setUser(profile);
    setIsAuthenticated(true);
    // Safely isolate and migrate legacy records for verified owner
    StorageService.isolateAndMigrateLegacyRecords(profile.id).catch((e) => {
      console.warn('[AppContext] Safe legacy migration notice on sign-in:', e);
    });
    // Unblock UI navigation immediately while data synchronizes in background
    loadUserDataRef.current(profile.id).catch((e) => {
      console.warn('[AppContext] Background loadUserData after sign-in failed:', e);
    });
    SocialService.syncPublicProfile(profile.name, profile.email).catch(() => {});
    return true;
  }, []);

  const signUp = useCallback(async (name: string, email: string, password: string) => {
    const result = await supabaseSignUp(name, email, password);
    if (!result.ok) {
      throw new Error(result.error ?? 'Signup failed');
    }
    if (result.requiresEmailConfirmation) {
      return { success: true, requiresEmailConfirmation: true };
    }
    const profile = result.profile!;
    StorageService.setActiveUser(profile.id);
    userRef.current = profile;
    setUser(profile);
    setIsAuthenticated(true);
    // Unblock UI navigation immediately while data synchronizes in background
    loadUserDataRef.current(profile.id).catch((e) => {
      console.warn('[AppContext] Background loadUserData after sign-up failed:', e);
    });
    SocialService.syncPublicProfile(profile.name, profile.email).catch(() => {});
    return { success: true, requiresEmailConfirmation: false };
  }, []);

  const resetPassword = useCallback(async (email: string) => {
    const result = await supabaseResetPassword(email);
    if (!result.ok) {
      throw new Error(result.error ?? 'Reset failed');
    }
    return true;
  }, []);

  const signOut = useCallback(async () => {
    // Capture userId BEFORE clearing active user, so sync state keys can be cleaned up
    const currentUserId = userRef.current?.id;
    userRef.current = null;
    StorageService.setActiveUser(null);
    try {
      await StorageService.clearUserSession();
    } catch (e) {
      console.warn('[AppContext] Error clearing user session from storage:', e);
    }
    try {
      await supabaseSignOut();
    } catch (e) {
      console.warn('[AppContext] Error during supabaseSignOut:', e);
    }

    // Clear sync state for the signing-out user to prevent cross-account contamination
    if (currentUserId) {
      await supabaseDataService.clearLocalCache(currentUserId);
    } else {
      await supabaseDataService.clearLocalCache();
    }

    setUser(null);
    setIsAuthenticated(false);
    setActiveConversationId(null);
    setMemories([]);
    setTasks([]);
    setReminders([]);
    setMissedReminders([]);
    setMessages([]);
    setDevices([]);
    setPreferences({
      speechRate: 1.0,
      speechPitch: 1.0,
      voiceModel: 'en-US-Neural',
      autoSpeak: true,
      highContrast: false,
      reduceMotion: false,
      soloMode: false,
    });
  }, []);

  const startNewConversation = useCallback(async (): Promise<string> => {
    try {
      const newConvo = await supabaseDataService.createConversation('New Conversation');
      setActiveConversationId(newConvo.id);
      setMessages([]);
      return newConvo.id;
    } catch (e) {
      console.error('[AppContext] Failed to start new conversation:', e);
      throw e;
    }
  }, []);

  const switchConversation = useCallback(async (id: string): Promise<void> => {
    try {
      setActiveConversationId(id);
      const storedMsgs = await supabaseDataService.fetchConversationMessages(id);
      if (storedMsgs && storedMsgs.length > 0) {
        const mapped: ChatMessage[] = storedMsgs.map((m) => {
          const meta = m.metadata || {};
          return {
            id: m.id,
            sender: m.role === 'user' ? 'user' : 'nex',
            text: m.content,
            timestamp: new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            imageUri: meta.imageUri,
            attachment: meta.attachment,
            toolResult: m.tool_result || undefined,
            inferredContext: meta.inferredContext,
            selectedAgent: meta.selectedAgent,
            detectedLanguage: meta.detectedLanguage,
            followUpSuggestions: meta.followUpSuggestions,
            robotReaction: meta.robotReaction,
          };
        });
        setMessages(mapped);
      } else {
        setMessages([]);
      }
    } catch (e) {
      console.warn('[AppContext] Failed to switch conversation:', e);
    }
  }, []);

  const speakText = useCallback(
    async (text: string) => {
      await SpeechService.speak(text, {
        rate: preferences.speechRate,
        pitch: preferences.speechPitch,
        onStart: () => {
          setIsSpeaking(true);
          setAvatarState('responding');
          setRobotReaction('speaking');
        },
        onDone: () => {
          setIsSpeaking(false);
          setAvatarState('idle');
          setRobotReaction('idle');
        },
        onError: () => {
          setIsSpeaking(false);
          setAvatarState('idle');
          setRobotReaction('idle');
        },
      });
    },
    [preferences]
  );

  const stopSpeaking = useCallback(async () => {
    await SpeechService.stop();
    setIsSpeaking(false);
    setAvatarState('idle');
    setRobotReaction('idle');
  }, []);

  const sendMessage = useCallback(
    async (text: string, imageUri?: string, attachment?: any) => {
      if (!text.trim() && !imageUri && !attachment) return;

      let convoId = activeConversationId;
      if (!convoId) {
        const convo = await supabaseDataService.getOrCreateActiveConversation();
        if (convo) {
          convoId = convo.id;
          setActiveConversationId(convoId);
        }
      }

      if (!convoId) return;

      const userMsg: ChatMessage = {
        id: `msg_${Date.now()}`,
        sender: 'user',
        text: text.trim(),
        imageUri,
        attachment,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };

      setMessages((prev) => [...prev, userMsg]);

      // If hardware network is disconnected, handle cleanly without failing calls
      if (!isOnline) {
        setAvatarState('offline');
        setRobotReaction('attention');
        const offlineReply: ChatMessage = {
          id: `msg_${Date.now() + 1}`,
          sender: 'nex',
          text: 'NEXORA is currently offline. Internet connection is required to communicate with the sovereign AI core and sync your data. Please check your network connection.',
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          robotReaction: 'attention',
        };
        setTimeout(() => {
          setMessages((prev) => [...prev, offlineReply]);
        }, 300);
        return;
      }

      setAvatarState('processing');
      setRobotReaction('thinking');

      // Persist user message to Supabase
      try {
        await supabaseDataService.saveConversationMessage(
          convoId,
          'user',
          text.trim(),
          undefined,
          { imageUri, attachment }
        );
      } catch (e) {
        console.warn('[AppContext] Failed to persist user message:', e);
      }

      // 1. Check if user request triggers an executable tool directly
      const toolIntent = ToolManager.detectToolIntent(text);
      let directToolOutput: { toolName: string; output: string } | undefined;

      if (toolIntent) {
        const result = await ToolManager.execute(toolIntent.toolName, toolIntent.params);
        directToolOutput = {
          toolName: result.toolName,
          output: result.output,
        };
        if (toolIntent.toolName === 'add_planner_task') {
          const updatedTasks = await supabaseDataService.fetchTasks();
          setTasks(updatedTasks);
        } else if (toolIntent.toolName === 'create_reminder') {
          await refreshReminders();
        } else if (toolIntent.toolName === 'toggle_device') {
          const updatedDevices = await StorageService.getDevices();
          setDevices(updatedDevices);
        } else if (toolIntent.toolName === 'save_to_memory_vault') {
          const updatedMems = await supabaseDataService.fetchMemories();
          setMemories(updatedMems);
        }
      }

      // 2. Central AI Brain Cognitive Processing Pipeline
      const historyTurns = messages.slice(-4).map((m) => ({
        role: m.sender === 'user' ? ('user' as const) : ('assistant' as const),
        content: m.text,
      }));

      // Include attachment metadata context in prompt if present and not already mentioned
      const promptForBrain =
        attachment && !text.includes(attachment.name)
          ? `${text}\n[Attached ${attachment.type.toUpperCase()}: ${attachment.name} (${(attachment.size / 1024).toFixed(1)} KB)]`
          : text;

      // Pass real conversationId into AIBrain.process
      let brainResult: any;
      try {
        brainResult = await AIBrain.process(
          promptForBrain,
          historyTurns,
          preferences.soloMode,
          convoId
        );
      } catch (err: any) {
        console.error('[AppContext] AIBrain.process failed:', err);
        setAvatarState('idle');
        setRobotReaction('attention');
        const errorMsg: ChatMessage = {
          id: `msg_${Date.now() + 1}`,
          sender: 'nex',
          text: `NEXORA encountered an issue: ${err?.message || 'Failed to process message'}.`,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          robotReaction: 'attention',
        };
        setMessages((prev) => [...prev, errorMsg]);
        return;
      }

      // Update active environment and robot reactions
      setVisualEnvironment(brainResult.visualEnvironment);
      setRobotReaction(brainResult.robotReaction);
      setAvatarState(brainResult.robotReaction === 'speaking' ? 'responding' : 'idle');

      // Refresh reminders if reminder was created, then verify actual persistence.
      // Uses the shared ReminderService.verifyReminderPersistence so Chat and Voice
      // apply identical persistence rules (no separate reminder business logic).
      let reminderConfirmation: ChatMessage['reminderConfirmation'] | undefined;
      if (brainResult.reminderCreated) {
        const allReminders = await refreshReminders();

        const verification = await ReminderService.verifyReminderPersistence(
          brainResult.reminderCreated,
          allReminders
        );

        if (verification.saved && verification.reminder) {
          const savedReminder = verification.reminder;
          const dueDate = new Date(savedReminder.dueTime);
          const isToday =
            dueDate.toDateString() === new Date().toDateString();
          const section = isToday
            ? 'My Day → Today\'s Reminders'
            : `My Day → ${dueDate.toLocaleDateString(
                [],
                { year: 'numeric', month: 'long', day: 'numeric' }
              )} Reminders`;
          reminderConfirmation = {
            saved: true,
            status: 'saved',
            title: savedReminder.title,
            dueTime: savedReminder.dueTime,
            category: savedReminder.category,
            section,
            message: `Reminder saved ✓\nTitle: ${savedReminder.title}\nDate: ${dueDate.toLocaleDateString([], { year: 'numeric', month: 'long', day: 'numeric' })}\nTime: ${dueDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}\nSaved in: ${section}`,
          };
        } else if (
          verification.status === 'pending_sync' ||
          verification.status === 'local_only'
        ) {
          const reminder = verification.reminder;
          reminderConfirmation = {
            saved: false,
            status: verification.status,
            title: reminder?.title,
            dueTime: reminder?.dueTime,
            section: 'My Day → Today\'s Reminders',
            message:
              verification.status === 'local_only'
                ? 'Reminder is saved locally only — not synced to cloud.'
                : 'Reminder is waiting to sync to the cloud.',
          };
        } else if (verification.status === 'verification_failed') {
          const reminder = verification.reminder;
          reminderConfirmation = {
            saved: false,
            status: 'verification_failed',
            title: reminder?.title,
            dueTime: reminder?.dueTime,
            section: 'Unknown',
            message: 'Reminder was saved but could not be verified in your reminders list.',
          };
        } else {
          reminderConfirmation = {
            saved: false,
            status: 'failed',
            title: verification.reminder?.title,
            message:
              brainResult.reminderCreated.error ||
              'I couldn\'t save your reminder. Please try again.',
          };
        }
      }

      // Build confirmation text for the assistant message.
      // The confirmation is placed at the TOP of the assistant response
      // so the saved-reminder highlight is immediately visible.
      let confirmationText = '';
      if (reminderConfirmation) {
        if (reminderConfirmation.saved) {
          confirmationText = `${reminderConfirmation.message}\n\n`;
        } else if (
          reminderConfirmation.status === 'pending_sync' ||
          reminderConfirmation.status === 'local_only'
        ) {
          confirmationText = `⏳ ${reminderConfirmation.message}\n\n`;
        } else {
          confirmationText = `❌ ${reminderConfirmation.message}\n\n`;
        }
      }

      const finalOutput = directToolOutput
        ? `${confirmationText}${directToolOutput.output}\n\n${brainResult.aiResponseText}`
        : `${confirmationText}${brainResult.aiResponseText}`;

      const botMsg: ChatMessage = {
        id: `msg_${Date.now() + 1}`,
        sender: 'nex',
        text: finalOutput,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        toolResult: directToolOutput || (brainResult.toolResult ? {
          toolName: brainResult.toolResult.toolName,
          output: brainResult.toolResult.output,
        } : undefined),
        reminderConfirmation,
        inferredContext: brainResult.inferredContext,
        selectedAgent: brainResult.selectedAgent,
        detectedLanguage: brainResult.detectedLanguage,
        followUpSuggestions: brainResult.followUpSuggestions,
        robotReaction: brainResult.robotReaction,
      };

      // Persist assistant message to Supabase
      try {
        await supabaseDataService.saveConversationMessage(
          convoId,
          'assistant',
          finalOutput,
          botMsg.toolResult,
          {
            inferredContext: brainResult.inferredContext,
            selectedAgent: brainResult.selectedAgent,
            detectedLanguage: brainResult.detectedLanguage,
            followUpSuggestions: brainResult.followUpSuggestions,
            robotReaction: brainResult.robotReaction,
          }
        );
      } catch (e) {
        console.warn('[AppContext] Failed to persist bot message:', e);
      }

      setMessages((prev) => [...prev, botMsg]);

      // Auto-speak response if enabled (default true)
      if (preferences.autoSpeak !== false) {
        speakText(finalOutput);
      } else {
        setTimeout(() => {
          setRobotReaction('idle');
          setAvatarState('idle');
        }, 3000);
      }
    },
    [activeConversationId, isOnline, messages, preferences.autoSpeak, preferences.soloMode, refreshReminders, speakText]
  );

  const clearChat = useCallback(async () => {
    try {
      await startNewConversation();
    } catch {
      setMessages([]);
    }
  }, [startNewConversation]);

  const addMemory = useCallback(
  async (category: StoredMemory['category'], content: string, securityTier: StoredMemory['securityTier']) => {
    const now = new Date().toISOString();
    const newMem = await supabaseDataService.createMemory({
      category,
      content,
      securityTier,
      confidence: 0.99,
      timestamp: now,
      updatedAt: now,
    });
    if (!newMem) return;
    // If memory is critical, store content securely and remove from cache
    if (newMem.securityTier === 'critical') {
      await SecureStore.setItemAsync(`critical_mem_${newMem.id}`, newMem.content);
      // Optionally omit content from in-memory cache for extra safety
      newMem.content = '[PROTECTED]';
    }
    setMemories((prev) => [newMem, ...prev]);
  },
  []
);

  const updateMemory = useCallback(async (id: string, content: string) => {
    await supabaseDataService.updateMemory(id, content);
    setMemories((prev) =>
      prev.map((m) => (m.id === id ? { ...m, content, updatedAt: new Date().toISOString() } : m))
    );
  }, []);

  const deleteMemory = useCallback(async (id: string) => {
    // Remove from SecureStore if critical tier
    const mem = memories.find((m) => m.id === id);
    if (mem?.securityTier === 'critical') {
      await SecureStore.deleteItemAsync(`critical_mem_${id}`);
    }
    await supabaseDataService.deleteMemory(id);
    setMemories((prev) => prev.filter((m) => m.id !== id));
  }, [memories]);

  const clearAllMemories = useCallback(async () => {
    // Remove critical memory entries from SecureStore
    for (const mem of memories) {
      if (mem.securityTier === 'critical') {
        await SecureStore.deleteItemAsync(`critical_mem_${mem.id}`);
      }
    }
    await supabaseDataService.clearAllMemories();
    setMemories([]);
    setTasks([]);
  }, [memories]);

  const refreshTasks = useCallback(async () => {
    try {
      const all = await supabaseDataService.fetchTasks();
      setTasks(all);
    } catch (e) {
      console.warn('[AppContext] Failed to refresh tasks:', e);
    }
  }, []);

  const addTask = useCallback(
    async (
      title: string,
      category: TaskItem['category'],
      priority: TaskItem['priority'],
      dueDate: string = 'Today'
    ) => {
      const newTask = await supabaseDataService.createTask({
        title,
        category,
        priority,
        dueDate,
        completed: false,
      });
      const savedTask = await StorageService.saveTask({
        title,
        category,
        priority,
        dueDate,
      }).catch(() => null);

      const resolved = newTask || savedTask;
      if (resolved) {
        setTasks((prev) => [resolved, ...prev.filter((t) => t.id !== resolved.id)]);
      }
    },
    []
  );

  const toggleTask = useCallback(async (id: string) => {
    setTasks((prev) =>
      prev.map((t) => (t.id === id ? { ...t, completed: !t.completed } : t))
    );
    try {
      const updated = await supabaseDataService.toggleTask(id);
      await StorageService.toggleTask(id).catch(() => null);
      setTasks(updated);
    } catch {
      setTasks((prev) =>
        prev.map((t) => (t.id === id ? { ...t, completed: !t.completed } : t))
      );
    }
  }, []);

  const deleteTask = useCallback(async (id: string) => {
    let rollbackList: TaskItem[] = [];
    setTasks((prev) => {
      rollbackList = prev;
      return prev.filter((t) => t.id !== id);
    });
    try {
      await supabaseDataService.deleteTask(id);
      await StorageService.deleteTask(id).catch(() => null);
    } catch {
      setTasks(rollbackList);
    }
  }, []);

  const createReminder = useCallback(
    async (
      title: string,
      dueTime: string,
      category?: ReminderItem['category'],
      priority?: ReminderItem['priority']
    ): Promise<CreateReminderResult> => {
      const result = await ReminderService.createReminder(title, dueTime, category, priority);
      await refreshReminders();
      return result;
    },
    [refreshReminders]
  );

  const completeReminder = useCallback(
    async (id: string) => {
      await ReminderService.completeReminder(id);
      await refreshReminders();
    },
    [refreshReminders]
  );

  const rescheduleReminder = useCallback(
    async (id: string, newDueTime: string) => {
      await ReminderService.rescheduleReminder(id, newDueTime);
      await refreshReminders();
    },
    [refreshReminders]
  );

  const cancelReminder = useCallback(
    async (id: string) => {
      await ReminderService.cancelReminder(id);
      await refreshReminders();
    },
    [refreshReminders]
  );

  const toggleDevice = useCallback(async (id: string) => {
    const updated = await StorageService.toggleDevice(id);
    setDevices(updated);
  }, []);

  const setAppLanguage = useCallback(async (lang: AppLanguage) => {
    setAppLanguageState(lang);
    await StorageService.setAppLanguage(lang);
    if (user) {
      const langName = lang === 'ta-IN' ? 'Tamil' : 'English (US)';
      const updatedProfile = { ...user, language: langName };
      setUser(updatedProfile);
      await StorageService.saveUserProfile(updatedProfile);
    }
  }, [user]);

  const setAiLanguage = useCallback(async (lang: string) => {
    setAiLanguageState(lang);
    await StorageService.setAiLanguage(lang);
  }, []);

  const completeOnboarding = useCallback(async () => {
    setHasCompletedOnboarding(true);
    await StorageService.setOnboardingCompleted(true);
    // Only establish a local fallback user if there is NO authenticated user in memory or remote session
    if (!userRef.current) {
      const { data } = await supabase.auth.getSession().catch(() => ({ data: { session: null } }));
      if (data?.session?.user) {
        return;
      }
      let localProfile = await StorageService.getUserProfile();
      if (!localProfile || localProfile.id !== 'local_user') {
        localProfile = {
          id: 'local_user',
          name: 'User',
          email: '',
          language: 'English',
          region: 'India',
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          createdDate: new Date().toISOString(),
        };
        await StorageService.saveUserProfile(localProfile);
      }
      StorageService.setActiveUser(localProfile.id);
      userRef.current = localProfile;
      setUser(localProfile);
      setIsAuthenticated(true);
      loadUserDataRef.current(localProfile.id).catch(() => {});
    }
  }, []);

  const resetOnboarding = useCallback(async () => {
    setHasCompletedOnboarding(false);
    await StorageService.setOnboardingCompleted(false);
  }, []);

  const completeIntro = useCallback(async () => {
    setHasCompletedIntro(true);
    await StorageService.setIntroCompleted(true);
  }, []);

  const resetIntro = useCallback(async () => {
    setHasCompletedIntro(false);
    await StorageService.setIntroCompleted(false);
  }, []);

  const completeLanguageSelection = useCallback(async () => {
    setHasSelectedLanguage(true);
    await StorageService.setLanguageSelected(true);
  }, []);

  const resetLanguageSelection = useCallback(async () => {
    setHasSelectedLanguage(false);
    await StorageService.setLanguageSelected(false);
  }, []);

  const t = useCallback(
    (key: TranslationKey, params?: Record<string, string | number>) => {
      return translate(key, appLanguage, params);
    },
    [appLanguage]
  );

  const updateUserProfile = useCallback(
    async (updates: Partial<UserProfile>): Promise<UserProfile> => {
      const current = user || {
        id: 'local_user',
        name: 'User',
        email: '',
        language: 'English',
        region: 'India',
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        createdDate: new Date().toISOString(),
      };
      const updated: UserProfile = { ...current, ...updates };
      setUser(updated);
      await StorageService.saveUserProfile(updated);
      try {
        await SecureStore.setItemAsync('user_profile', JSON.stringify(updated)).catch(() => {});
      } catch {}

      // If connected and authenticated with Supabase, sync user_metadata to backend
      try {
        const { data: sessionData } = await supabase.auth.getSession();
        if (sessionData?.session?.user) {
          await supabase.auth.updateUser({
            data: {
              full_name: updated.name,
              avatar_url: updated.avatarUrl,
              birthday: updated.birthday,
            },
          });
        }
      } catch (err) {
        console.warn('[AppContext] Non-blocking backend profile update:', err);
      }
      return updated;
    },
    [user]
  );

  const updatePreferences = useCallback(async (newPrefs: Partial<UserPreferences>) => {
    if (newPrefs.appLanguage) {
      setAppLanguageState(newPrefs.appLanguage);
      await StorageService.setAppLanguage(newPrefs.appLanguage);
    }
    if (newPrefs.aiLanguage) {
      setAiLanguageState(newPrefs.aiLanguage);
      await StorageService.setAiLanguage(newPrefs.aiLanguage);
    }
    const updated = await supabaseDataService.upsertPreferences(newPrefs);
    setPreferences(updated);
  }, []);

  return (
    <AppContext.Provider
      value={{
        isAuthenticated,
        user,
        signIn,
        signUp,
        resetPassword,
        signOut,
        updateUserProfile,
        avatarState,
        robotReaction,
        setRobotReaction,
        visualEnvironment,
        activeMode,
        setActiveMode,
        setAvatarState,
        activeTab,
        setActiveTab,
        activeConversationId,
        setActiveConversationId,
        startNewConversation,
        switchConversation,
        messages,
        sendMessage,
        clearChat,
        isSpeaking,
        speakText,
        stopSpeaking,
        memories,
        addMemory,
        updateMemory,
        deleteMemory,
        clearAllMemories,
        tasks,
        addTask,
        refreshTasks,
        toggleTask,
        deleteTask,
        reminders,
        missedReminders,
        refreshReminders,
        createReminder,
        completeReminder,
        rescheduleReminder,
        cancelReminder,
        devices,
        toggleDevice,
        preferences,
        updatePreferences,
        appLanguage,
        setAppLanguage,
        aiLanguage,
        setAiLanguage,
        hasCompletedOnboarding,
        completeOnboarding,
        resetOnboarding,
        hasCompletedIntro,
        completeIntro,
        resetIntro,
        hasSelectedLanguage,
        completeLanguageSelection,
        resetLanguageSelection,
        t,
        isOnline,
        isAuthReady,
        restoreStatus,
        restoreError,
        retryRestoreSession,
      }}
    >
      {children}
    </AppContext.Provider>
  );
};

export const useApp = (): AppContextType => {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return context;
};
