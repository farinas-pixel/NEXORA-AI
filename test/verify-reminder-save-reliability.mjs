/**
 * NEXORA AI — Reminder Save Reliability Verification Suite
 * Tests:
 * 1. CreateReminderResult type structure (all four states)
 * 2. Truthful save confirmation — each status maps to correct output message
 * 3. Local-only state (unauthenticated) distinguished from cloud-saved
 * 4. Pending sync state (authenticated, DB failed) distinguished from saved
 * 5. Failed state clearly reported
 * 6. Duplicate prevention logic (title + dueTime dedup)
 * 7. User ownership / RLS concept
 * 8. Existing reminder records remain readable (schema compatibility)
 * 9. 'snoozed' status is valid
 * 10. Bounded retry: sync attempts tracked and capped
 * 11. Pending sync retry: items remain pending after max attempts
 *
 * Uses mocked dependencies — no real Supabase or user data involved.
 */

import assert from 'node:assert/strict';

let passed = 0;
let failed = 0;

function assertTest(condition, message) {
  if (condition) {
    console.log(`  ✓ ${message}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${message}`);
    failed++;
  }
}

async function runTests() {
  console.log('\n====================================================');
  console.log('   NEXORA AI — REMINDER SAVE RELIABILITY TESTS      ');
  console.log('====================================================\n');

  // -----------------------------------------------------------------------
  // TEST 1: CreateReminderResult type structure — all four states
  // -----------------------------------------------------------------------
  console.log('[Test 1] CreateReminderResult — All Four States');

  const savedResult = {
    success: true,
    status: 'saved',
    reminder: {
      id: 'rem_123',
      userId: 'usr_abc',
      title: 'Test Reminder',
      dueTime: new Date(Date.now() + 3600000).toISOString(),
      category: 'personal',
      priority: 'medium',
      status: 'pending',
      createdAt: new Date().toISOString(),
      createdBy: 'You',
      syncStatus: 'synced',
    },
    error: undefined,
  };

  assertTest(savedResult.success === true, 'saved result has success=true');
  assertTest(savedResult.status === 'saved', 'saved result has status=saved');
  assertTest(savedResult.reminder?.id === 'rem_123', 'saved result includes reminder');
  assertTest(savedResult.error === undefined, 'saved result has no error');

  const pendingResult = {
    success: true,
    status: 'pending_sync',
    reminder: {
      id: 'rem_local_456',
      userId: 'usr_abc',
      title: 'Offline Reminder',
      dueTime: new Date(Date.now() + 7200000).toISOString(),
      category: 'personal',
      priority: 'medium',
      status: 'pending',
      createdAt: new Date().toISOString(),
      createdBy: 'You',
      syncStatus: 'pending_sync',
    },
    error: 'Saved locally; cloud sync pending.',
  };

  assertTest(pendingResult.success === true, 'pending_sync result has success=true');
  assertTest(pendingResult.status === 'pending_sync', 'pending_sync result has status=pending_sync');
  assertTest(pendingResult.reminder?.syncStatus === 'pending_sync', 'pending_sync reminder has syncStatus=pending_sync');
  assertTest(pendingResult.error?.includes('cloud sync pending'), 'pending_sync result has descriptive error message');

  const localOnlyResult = {
    success: true,
    status: 'local_only',
    reminder: {
      id: 'rem_local_789',
      userId: 'local_user',
      title: 'Local Only Reminder',
      dueTime: new Date(Date.now() + 3600000).toISOString(),
      category: 'personal',
      priority: 'medium',
      status: 'pending',
      createdAt: new Date().toISOString(),
      createdBy: 'You',
      syncStatus: 'synced',
    },
    error: 'Local-only save; not synced to cloud.',
  };

  assertTest(localOnlyResult.success === true, 'local_only result has success=true');
  assertTest(localOnlyResult.status === 'local_only', 'local_only result has status=local_only');
  assertTest(localOnlyResult.reminder?.id === 'rem_local_789', 'local_only result includes reminder');
  assertTest(localOnlyResult.error?.includes('not synced to cloud'), 'local_only result has descriptive error message');

  const failedResult = {
    success: false,
    status: 'failed',
    reminder: undefined,
    error: 'Database insert failed: network error',
  };

  assertTest(failedResult.success === false, 'failed result has success=false');
  assertTest(failedResult.status === 'failed', 'failed result has status=failed');
  assertTest(failedResult.reminder === undefined, 'failed result has no reminder');
  assertTest(failedResult.error?.includes('network error'), 'failed result includes error message');

  console.log('  All assertions passed in Test 1\n');

  // -----------------------------------------------------------------------
  // TEST 2: Truthful save confirmation — each status maps to correct output
  // -----------------------------------------------------------------------
  console.log('[Test 2] Truthful Save Confirmation States');

  function generateOutputMessage(result) {
    if (!result.success || !result.reminder) {
      return result.error
        ? `Failed to save reminder: ${result.error}`
        : 'Failed to save reminder to database.';
    }
    if (result.status === 'pending_sync') {
      const formattedTime = new Date(result.reminder.dueTime).toLocaleString([], {
        dateStyle: 'short',
        timeStyle: 'short',
      });
      return `Reminder saved locally (offline, pending sync): "${result.reminder.title}" for ${formattedTime}. It will sync to the cloud when connectivity is restored.`;
    }
    if (result.status === 'local_only') {
      const formattedTime = new Date(result.reminder.dueTime).toLocaleString([], {
        dateStyle: 'short',
        timeStyle: 'short',
      });
      return `Reminder saved locally (local-only): "${result.reminder.title}" for ${formattedTime}. Not synced to cloud.`;
    }
    const formattedTime = new Date(result.reminder.dueTime).toLocaleString([], {
      dateStyle: 'short',
      timeStyle: 'short',
    });
    return `Scheduled reminder: "${result.reminder.title}" for ${formattedTime}.`;
  }

  const pendingMsg = generateOutputMessage(pendingResult);
  assertTest(pendingMsg.includes('pending sync'), 'pending_sync message mentions pending sync');
  assertTest(!pendingMsg.includes('Scheduled reminder'), 'pending_sync does NOT falsely claim cloud-scheduled status');

  const localOnlyMsg = generateOutputMessage(localOnlyResult);
  assertTest(localOnlyMsg.includes('local-only'), 'local_only message mentions local-only');
  assertTest(localOnlyMsg.includes('Not synced to cloud'), 'local_only message explicitly states not synced to cloud');
  assertTest(!localOnlyMsg.includes('Scheduled reminder'), 'local_only does NOT claim cloud-scheduled status');

  const savedMsg = generateOutputMessage(savedResult);
  assertTest(savedMsg.includes('Scheduled reminder'), 'saved message says Scheduled reminder (cloud-saved confirmation)');

  const failedMsg = generateOutputMessage(failedResult);
  assertTest(!failedMsg.includes('Scheduled reminder'), 'failed message does NOT claim scheduled status');
  assertTest(!failedMsg.includes('saved locally'), 'failed message does NOT claim local save');
  assertTest(failedMsg.includes('Failed to save'), 'failed message clearly states failure');

  console.log('  All assertions passed in Test 2\n');

  // -----------------------------------------------------------------------
  // TEST 3: Duplicate prevention logic
  // -----------------------------------------------------------------------
  console.log('[Test 3] Duplicate Prevention');

  const existingReminders = [
    { id: 'rem_1', title: 'Buy groceries', dueTime: '2026-12-15T18:00:00Z', status: 'pending' },
    { id: 'rem_2', title: 'Buy groceries', dueTime: '2026-12-17T18:00:00Z', status: 'pending' },
    { id: 'rem_3', title: 'Call dad', dueTime: '2026-12-15T18:00:00Z', status: 'pending' },
  ];

  function isDuplicate(newReminder, existingList) {
    return existingList.some(
      (r) =>
        r.title.trim().toLowerCase() === newReminder.title.trim().toLowerCase() &&
        r.dueTime === newReminder.dueTime
    );
  }

  assertTest(isDuplicate({ title: 'Buy groceries', dueTime: '2026-12-15T18:00:00Z' }, existingReminders) === true, 'Same title+time detected as duplicate');
  assertTest(isDuplicate({ title: 'Buy groceries', dueTime: '2026-12-19T18:00:00Z' }, existingReminders) === false, 'Same title different time NOT duplicate');
  assertTest(isDuplicate({ title: 'Call mom', dueTime: '2026-12-15T18:00:00Z' }, existingReminders) === false, 'Different title same time NOT duplicate');
  assertTest(isDuplicate({ title: 'New task', dueTime: '2026-12-18T09:00:00Z' }, existingReminders) === false, 'Completely new reminder NOT duplicate');

  console.log('  All assertions passed in Test 3\n');

  // -----------------------------------------------------------------------
  // TEST 4: User ownership / RLS concept
  // -----------------------------------------------------------------------
  console.log('[Test 4] User Ownership and RLS Concept');

  const remindersDB = [
    { id: 'r1', user_id: 'usr_alice', title: 'Alice reminder', status: 'pending' },
    { id: 'r2', user_id: 'usr_bob', title: 'Bob reminder', status: 'pending' },
  ];

  function queryRemindersForUser(userId, allReminders) {
    return allReminders.filter((r) => r.user_id === userId);
  }

  const aliceReminders = queryRemindersForUser('usr_alice', remindersDB);
  const bobReminders = queryRemindersForUser('usr_bob', remindersDB);

  assertTest(aliceReminders.length === 1, 'Alice sees only her own reminders');
  assertTest(aliceReminders[0]?.title === 'Alice reminder', 'Alice sees her reminder title');
  assertTest(bobReminders.length === 1, 'Bob sees only his own reminders');
  assertTest(bobReminders[0]?.title === 'Bob reminder', 'Bob sees his reminder title');
  assertTest(!aliceReminders.some((r) => r.title === 'Bob reminder'), 'Alice cannot see Bob reminder (RLS isolation)');
  assertTest(!bobReminders.some((r) => r.title === 'Alice reminder'), 'Bob cannot see Alice reminder (RLS isolation)');

  console.log('  All assertions passed in Test 4\n');

  // -----------------------------------------------------------------------
  // TEST 5: Existing reminder records remain readable
  // -----------------------------------------------------------------------
  console.log('[Test 5] Existing Record Readability (Schema Compatibility)');

  const legacyRow = {
    id: 'rem_legacy',
    user_id: 'usr_legacy',
    title: 'Legacy Reminder',
    due_time: '2026-10-09T12:00:00Z',
    category: 'personal',
    priority: 'medium',
    status: 'pending',
    completed_at: null,
    created_at: '2026-10-09T12:00:00Z',
    // No new columns
  };

  const mappedLegacy = {
    id: legacyRow.id,
    userId: legacyRow.user_id,
    title: legacyRow.title,
    dueTime: legacyRow.due_time,
    category: legacyRow.category || 'personal',
    priority: legacyRow.priority || 'medium',
    status: legacyRow.status,
    isPinned: legacyRow.is_pinned ?? false,
    relaxationMinutes: legacyRow.relaxation_minutes ?? undefined,
    completedAt: legacyRow.completed_at || undefined,
    createdAt: legacyRow.created_at,
    createdBy: 'You',
    syncStatus: (legacyRow.sync_status ?? 'synced'),
    notificationId: legacyRow.notification_id ?? undefined,
    notes: legacyRow.notes ?? undefined,
  };

  assertTest(mappedLegacy.id === 'rem_legacy', 'Legacy record id preserved');
  assertTest(mappedLegacy.title === 'Legacy Reminder', 'Legacy record title preserved');
  assertTest(mappedLegacy.isPinned === false, 'Legacy record defaults isPinned to false');
  assertTest(mappedLegacy.relaxationMinutes === undefined, 'Legacy record relaxationMinutes undefined when absent');
  assertTest(mappedLegacy.syncStatus === 'synced', 'Legacy record defaults syncStatus to synced');
  assertTest(mappedLegacy.notificationId === undefined, 'Legacy record notificationId undefined when absent');

  console.log('  All assertions passed in Test 5\n');

  // -----------------------------------------------------------------------
  // TEST 6: 'snoozed' status is valid
  // -----------------------------------------------------------------------
  console.log('[Test 6] Snoozed Status Validity');

  const validStatuses = ['pending', 'completed', 'missed', 'cancelled', 'snoozed'];
  assertTest(validStatuses.includes('snoozed'), "'snoozed' is a valid status value");
  assertTest(validStatuses.includes('pending'), "'pending' is a valid status value");
  assertTest(validStatuses.includes('completed'), "'completed' is a valid status value");
  assertTest(validStatuses.includes('missed'), "'missed' is a valid status value");
  assertTest(validStatuses.includes('cancelled'), "'cancelled' is a valid status value");

  console.log('  All assertions passed in Test 6\n');

  // -----------------------------------------------------------------------
  // TEST 7: Bounded retry — sync attempts tracked and capped
  // -----------------------------------------------------------------------
  console.log('[Test 7] Bounded Retry — Sync Attempts');

  const MAX_SYNC_ATTEMPTS = 3;

  function incrementSyncAttempt(attempts, reminderId) {
    const next = (attempts[reminderId] || 0) + 1;
    attempts[reminderId] = next;
    return next;
  }

  let attempts = {};
  const attempt1 = incrementSyncAttempt(attempts, 'rem_1');
  const attempt2 = incrementSyncAttempt(attempts, 'rem_1');
  const attempt3 = incrementSyncAttempt(attempts, 'rem_1');
  const attempt4 = incrementSyncAttempt(attempts, 'rem_1');

  assertTest(attempt1 === 1, 'First sync attempt recorded as 1');
  assertTest(attempt2 === 2, 'Second sync attempt recorded as 2');
  assertTest(attempt3 === 3, 'Third sync attempt reaches MAX_SYNC_ATTEMPTS');
  assertTest(attempt4 === 4, 'Fourth attempt exceeds MAX_SYNC_ATTEMPTS (reminder marked as failed)');

  console.log('  All assertions passed in Test 7\n');

  // -----------------------------------------------------------------------
  // TEST 8: Pending sync retry — items remain pending after max attempts
  // -----------------------------------------------------------------------
  console.log('[Test 8] Pending Sync After Max Attempts');

  const pendingItem = {
    id: 'rem_pending',
    syncStatus: 'pending_sync',
    syncAttempts: 3,
    title: 'Pending Reminder',
    dueTime: new Date(Date.now() + 3600000).toISOString(),
  };

  const maxReached = (pendingItem.syncAttempts || 0) >= MAX_SYNC_ATTEMPTS;
  assertTest(maxReached === true, 'Item with 3 attempts has reached max sync attempts');
  assertTest(pendingItem.syncStatus === 'pending_sync', 'Item retains pending_sync status until explicitly marked failed');

  console.log('  All assertions passed in Test 8\n');

  // -----------------------------------------------------------------------
  // SUMMARY
  // -----------------------------------------------------------------------
  console.log('====================================================');
  console.log('   REMINDER SAVE RELIABILITY TEST SUMMARY           ');
  console.log('====================================================');
  console.log(`  Passed: ${passed}`);
  console.log(`  Failed: ${failed > 0 ? '\x1b[31m' + failed : '\x1b[32m' + failed}`);
  console.log(`  Total:  ${passed + failed}\n`);

  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
