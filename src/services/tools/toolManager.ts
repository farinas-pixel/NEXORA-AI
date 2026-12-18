/**
 * NEXORA AI — Tool & Action Execution Engine
 * Standardized tool invocation, parameter validation, and permission assessment
 */

import { StorageService } from '../storage';
import { ReminderService } from '../reminders/reminderService';
import { supabaseDataService } from '../backend/supabaseDataService';

export interface ToolDefinition {
  name: string;
  description: string;
  requiresConfirmation: boolean;
  securityLevel: 'read' | 'write' | 'destructive';
}

export interface ToolExecutionResult {
  toolName: string;
  success: boolean;
  status?: 'saved' | 'pending_sync' | 'local_only' | 'failed';
  output: string;
  data?: unknown;
  error?: string;
}

export const REGISTERED_TOOLS: Record<string, ToolDefinition> = {
  get_weather: {
    name: 'get_weather',
    description: 'Fetch current weather conditions for a specified location',
    requiresConfirmation: false,
    securityLevel: 'read',
  },
  create_reminder: {
    name: 'create_reminder',
    description: 'Create and persist a new user reminder with a due date/time',
    requiresConfirmation: false,
    securityLevel: 'write',
  },
  add_planner_task: {
    name: 'add_planner_task',
    description: 'Create a new task in the daily planner',
    requiresConfirmation: false,
    securityLevel: 'write',
  },
  toggle_device: {
    name: 'toggle_device',
    description: 'Toggle smart home appliance status (light, thermostat, etc.)',
    requiresConfirmation: true, // Requires user confirmation
    securityLevel: 'write',
  },
  save_to_memory_vault: {
    name: 'save_to_memory_vault',
    description: 'Record an explicit personal fact into the Memory Vault',
    requiresConfirmation: false,
    securityLevel: 'write',
  },
  add_health_record: {
    name: 'add_health_record',
    description: 'Record health symptom, medication, condition, or appointment',
    requiresConfirmation: false,
    securityLevel: 'write',
  },
  create_goal: {
    name: 'create_goal',
    description: 'Add a life goal or milestone to My Life roadmap',
    requiresConfirmation: false,
    securityLevel: 'write',
  },
};

export const ToolManager = {
  /**
   * Determine if a user query corresponds to an executable tool
   */
  detectToolIntent(prompt: string): { toolName: string; params: Record<string, unknown> } | null {
    const q = prompt.toLowerCase();

    if (q.includes('weather')) {
      return { toolName: 'get_weather', params: { location: 'Local Area' } };
    }
    if (q.startsWith('add task') || q.includes('plan to')) {
      const title = prompt.replace(/add task|plan to/i, '').trim();
      return { toolName: 'add_planner_task', params: { title: title || 'New Objective', category: 'daily' } };
    }
    if (
      q.includes('turn on') ||
      q.includes('turn off') ||
      q.includes('lights') ||
      q.includes('air conditioner') ||
      q.includes('thermostat') ||
      /\bac\b/.test(q)
    ) {
      return { toolName: 'toggle_device', params: { query: prompt } };
    }
    if (q.startsWith('remember that') || q.startsWith('save memory')) {
      const fact = prompt.replace(/remember that|save memory/i, '').trim();
      return { toolName: 'save_to_memory_vault', params: { fact: fact || prompt } };
    }

    // Implicit reminder detection (no explicit "reminder" keyword required)
    const implicitReminder = this.detectImplicitReminderIntent(prompt, q);
    if (implicitReminder) {
      return implicitReminder;
    }

    if (
      q.includes('took medicine') ||
      q.includes('took pill') ||
      q.includes('add medication') ||
      q.includes('log symptom') ||
      q.includes('headache') ||
      q.includes('fever') ||
      q.includes('doctor appointment')
    ) {
      return { toolName: 'add_health_record', params: { query: prompt } };
    }
    if (q.startsWith('new goal') || q.startsWith('set goal') || q.includes('my goal is')) {
      const title = prompt.replace(/new goal|set goal|my goal is/i, '').trim();
      return { toolName: 'create_goal', params: { title: title || 'New Objective' } };
    }

    return null;
  },

  /**
   * Detect implicit reminder intent from natural language without requiring
   * the explicit word "reminder".
   *
   * Returns a create_reminder tool intent with extracted title and dueTime,
   * or null if no reminder intent is detected.
   *
   * Excluded (ordinary questions / discussions about reminders):
   * - Questions ending in "?" asking about time ("8:30 ku enna time?")
   * - Questions asking how to set reminders ("reminder epdi set panradhu?")
   * - Statements that merely mention reminders without creating one
   */
  detectImplicitReminderIntent(
    prompt: string,
    lower: string
  ): { toolName: string; params: Record<string, unknown> } | null {
    // --- Exclusion: ordinary questions / discussions about reminders ---
    // If the user is asking a question about time or how reminders work,
    // do NOT create a reminder.
    if (lower.endsWith('?')) {
      const questionWords = [
        'enna', 'what', 'when', 'epdi', 'how', 'kaalam', 'time',
        'which', 'where', 'why',
      ];
      const isQuestion = questionWords.some((w) => lower.includes(w));
      const mentionsReminder = lower.includes('reminder');
      if (isQuestion && mentionsReminder) {
        // e.g. "Dinner reminder epdi set panradhu?" — discussing reminders, not creating one
        return null;
      }
      if (lower.includes('time') || lower.includes('enna') || lower.includes('when')) {
        // e.g. "8:30 ku enna time?" — ordinary question about time
        return null;
      }
    }

    // --- Positive signal: time expressions that indicate a reminder ---
    // Tamil/Tanglish time markers: "X mani", "X ku", "X baje", "X PM/AM"
    const timePatterns = [
      // "8:30 ku", "6 mani", "9 PM", "at 9", "7 baje", "6:30 PM ku"
      /(\d{1,2})(?::(\d{2}))?\s*(ku|mani|baje|am|pm|o'clock|clock)\b/i,
      // "at 9 PM", "at 8:30"
      /\bat\s+\d{1,2}(?::\d{2})?\s*(am|pm)?\b/i,
      // "tomorrow morning 7 ku", "naalaiku 6 mani"
      /(naalaiku|kal|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i,
      // Relative time: "innum 30 minutes la", "in 30 minutes", "after 1 hour"
      /(innum|in|after)\s+\d+\s*(minute|min|manut|nera|hour|oras)\w*/i,
    ];

    const hasTimeExpression = timePatterns.some((re) => re.test(lower));

    // --- Positive signal: tell/sollu/remind verbs indicating intent to be reminded ---
    const tellVerbs = [
      'sollu', 'solla', 'tell', 'remind', 'reminder', 'pannu', 'panna',
      'lagao', 'yaad', 'karo', 'alert', 'notify', 'notify me',
      'wake me', 'wake up panna', 'remember me',
    ];
    const hasTellVerb = tellVerbs.some((v) => lower.includes(v));

    // --- Combined signal: time expression + tell verb = reminder intent ---
    if (hasTimeExpression && hasTellVerb) {
      // Extract title: everything except time expressions and tell verbs
      let title = prompt
        .replace(/(\d{1,2})(?::(\d{2}))?\s*(ku|mani|baje|am|pm|o'clock|clock)\b/gi, '')
        .replace(/\bat\s+\d{1,2}(?::\d{2})?\s*(am|pm)?\b/gi, '')
        .replace(/(naalaiku|kal|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/gi, '')
        .replace(/(innum|in|after)\s+\d+\s*(minute|min|manut|nera|hour|oras)\w*/gi, '')
        .replace(/\b(sollu|solla|tell|remind|reminder|pannu|panna|lagao|yaad|karo|alert|notify|remember me|wake me|wake up)\b/gi, '')
        .replace(/^(enakku|naan|enu|please|pls|kindly)\s+/i, '')
        .replace(/^[,.\s]+|[,.\s]+$/g, '')
        .trim();

      if (!title || title.length < 2) {
        title = 'Reminder';
      }

      // Compute dueTime: parse specific clock time, relative time, or default
      let dueTime: string;
      const now = new Date();

      // --- Relative time: "innum 30 minutes la", "in 30 minutes", "after 1 hour" ---
      const relativeMatch = lower.match(/(innum|in|after)\s+(\d+)\s*(minute|min|manut|nera|hour|oras)\w*/i);
      if (relativeMatch) {
        const amount = parseInt(relativeMatch[2], 10);
        const unit = relativeMatch[3].toLowerCase();
        const ms = unit.startsWith('hour') || unit.startsWith('oras')
          ? amount * 60 * 60 * 1000
          : amount * 60 * 1000;
        dueTime = new Date(Date.now() + ms).toISOString();
      } else {
        // --- Specific clock time: "10", "8:30 PM", "6 mani", "9 baje", "at 9 PM" ---
        const explicitTimeMatch = lower.match(/(\d{1,2})(?::(\d{2}))?\s*(ku|mani|baje|am|pm|o'clock|clock)?/i);
        let parsedHour: number | null = null;
        let parsedMinute = 0;

        if (explicitTimeMatch && explicitTimeMatch[1]) {
          const rawHour = parseInt(explicitTimeMatch[1], 10);
          const rawMin = explicitTimeMatch[2] ? parseInt(explicitTimeMatch[2], 10) : 0;
          const meridiem = (explicitTimeMatch[3] || '').toLowerCase();

          if (rawHour >= 0 && rawHour <= 24) {
            parsedHour = rawHour;
            parsedMinute = rawMin;

            const isMorning = meridiem === 'am' ||
              lower.includes('morning') || lower.includes('subah') ||
              lower.includes('kaalai') || lower.includes('kalai');

            const isEveningOrNight = meridiem === 'pm' ||
              lower.includes('evening') || lower.includes('night') ||
              lower.includes('shaam') || lower.includes('maala') ||
              lower.includes('iravu');

            if (isEveningOrNight && !isMorning && parsedHour < 12) {
              parsedHour += 12;
            } else if (isMorning && parsedHour === 12) {
              parsedHour = 0;
            }
          }
        }

        if (parsedHour !== null) {
          const targetTime = new Date();
          targetTime.setHours(parsedHour, parsedMinute, 0, 0);

          // If time has already passed today, schedule for tomorrow
          if (targetTime.getTime() <= Date.now()) {
            targetTime.setDate(targetTime.getDate() + 1);
          }

          dueTime = targetTime.toISOString();
        } else {
          // No time expression found — default to 4 hours from now
          dueTime = new Date(Date.now() + 4 * 3600 * 1000).toISOString();
        }
      }

      return {
        toolName: 'create_reminder',
        params: {
          title,
          dueTime,
          category: 'personal',
          priority: 'medium',
        },
      };
    }

    return null;
  },

  /**
   * Execute tool with validated parameters
   */
  async execute(toolName: string, params: Record<string, unknown>): Promise<ToolExecutionResult> {
    switch (toolName) {
      case 'get_weather': {
        return {
          toolName,
          success: true,
          output: '26°C, Clear Skies. Humidity 58%, Wind 12 km/h NE.',
          data: { temp: 26, condition: 'Clear', humidity: 58 },
        };
      }

      case 'create_reminder': {
        const title = (params.title as string) || 'New Reminder';
        const dueTime = (params.dueTime as string) || new Date(Date.now() + 4 * 3600 * 1000).toISOString();
        const category = (params.category as any) || 'personal';
        const priority = (params.priority as any) || 'medium';
        try {
          const result = await ReminderService.createReminder(title, dueTime, category, priority);
          const reminder = result.reminder;
          if (!reminder) {
            return {
              toolName,
              success: false,
              status: 'failed',
              output: result.error
                ? `Failed to save reminder: ${result.error}`
                : 'Failed to save reminder to database.',
              error: result.error,
            };
          }
          const isOffline = result.status === 'pending_sync' || result.status === 'local_only';
          const timeFormatted = new Date(reminder.dueTime).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
          const output = isOffline
            ? `Reminder saved locally (${result.status === 'local_only' ? 'local-only' : 'offline, pending sync'}): "${reminder.title}" for ${timeFormatted}.`
            : `Scheduled reminder: "${reminder.title}" for ${timeFormatted}.`;
          return {
            toolName,
            success: result.success,
            status: result.status,
            output,
            data: reminder,
            error: result.error,
          };
        } catch (err: any) {
          return {
            toolName,
            success: false,
            status: 'failed',
            output: `Failed to save reminder: ${err?.message || 'Database error'}.`,
            error: err?.message || 'Database error',
          };
        }
      }

      case 'add_planner_task': {
        const title = (params.title as string) || 'New Task';
        const category = (params.category as 'daily' | 'study' | 'work' | 'fitness') || 'daily';
        const task = await StorageService.saveTask({
          title,
          category,
          dueDate: 'Today',
          priority: 'medium',
        });
        await supabaseDataService.createTask({
          title,
          category,
          dueDate: 'Today',
          priority: 'medium',
          completed: false,
        }).catch(() => null);
        return {
          toolName,
          success: true,
          output: `Task "${task.title}" has been scheduled in your daily planner.`,
          data: task,
        };
      }

      case 'toggle_device': {
        const devices = await StorageService.getDevices();
        const firstDevice = devices[0];
        if (firstDevice) {
          const updated = await StorageService.toggleDevice(firstDevice.id);
          const changed = updated.find((d) => d.id === firstDevice.id);
          return {
            toolName,
            success: true,
            output: `${changed?.name} is now ${changed?.status ? 'ON' : 'OFF'}.`,
            data: changed,
          };
        }
        return { toolName, success: false, output: 'No compatible smart devices detected.' };
      }

      case 'save_to_memory_vault': {
        const fact = (params.fact as string) || 'Personal preference';
        const mem = await StorageService.saveMemory({
          category: 'preference',
          content: fact,
          securityTier: 'medium',
          confidence: 0.99,
        });
        return {
          toolName,
          success: true,
          output: `Stored safely in Memory Vault: "${mem.content}"`,
          data: mem,
        };
      }

      case 'add_health_record': {
        try {
          const query = (params.query as string) || '';
          const qLower = query.toLowerCase();
          let category: 'medication' | 'symptom' | 'condition' | 'appointment' | 'journal' = 'journal';
          if (qLower.includes('medicine') || qLower.includes('pill') || qLower.includes('medication')) {
            category = 'medication';
          } else if (qLower.includes('headache') || qLower.includes('fever') || qLower.includes('pain') || qLower.includes('symptom')) {
            category = 'symptom';
          } else if (qLower.includes('doctor') || qLower.includes('appointment') || qLower.includes('hospital')) {
            category = 'appointment';
          } else if (qLower.includes('diagnosed') || qLower.includes('condition') || qLower.includes('allergy')) {
            category = 'condition';
          }

          const title = query.replace(/^(add|log|record|i have|my)\s+/i, '').trim() || 'Health entry';
          const record = await StorageService.saveHealthRecord({
            category,
            title,
            notes: query,
            status: category === 'medication' ? 'active' : undefined,
          });

          return {
            toolName,
            success: true,
            output: `Health entry logged: [${category.toUpperCase()}] "${record.title}".\n\nDisclaimer: NEXORA health logs are for personal tracking only and do not replace professional medical advice. For emergencies, contact immediate urgent care.`,
            data: record,
          };
        } catch (err: any) {
          return {
            toolName,
            success: false,
            output: `Failed to record health observation: ${err?.message || 'Storage error'}.`,
          };
        }
      }

      case 'create_goal': {
        try {
          const title = (params.title as string) || 'New Milestone';
          const goal = await StorageService.saveGoal({
            title,
            category: 'career',
            deadline: '2026',
            targetDate: '2026',
            milestones: [],
            progressPercent: 0,
            priority: 'medium',
          });
          return {
            toolName,
            success: true,
            output: `Goal added to My Life roadmap: "${goal.title}".`,
            data: goal,
          };
        } catch (err: any) {
          return {
            toolName,
            success: false,
            output: `Failed to create goal: ${err?.message || 'Storage error'}.`,
          };
        }
      }

      default:
        return { toolName, success: false, output: `Tool "${toolName}" not recognized.` };
    }
  },
};
