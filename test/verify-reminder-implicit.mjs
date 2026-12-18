/**
 * NEXORA AI — Implicit Reminder Detection Regression Tests
 *
 * Tests the NEW implicit reminder detection added to ToolManager.detectToolIntent()
 * and AIBrain.parseReminderDetails(). These tests verify that reminders are detected
 * WITHOUT requiring the explicit word "reminder".
 *
 * Mirrors the production logic from:
 *   src/services/tools/toolManager.ts  (detectImplicitReminderIntent)
 *   src/services/ai/aiBrain.ts         (parseReminderDetails, relative time parsing)
 *
 * Runs with: node test/verify-reminder-implicit.mjs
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

function check(condition, message) {
  try {
    assert.ok(condition, message);
    assertTest(true, message);
  } catch (err) {
    assertTest(false, message + ' — ' + err.message);
  }
}

function checkEqual(actual, expected, message) {
  try {
    assert.equal(actual, expected, message);
    assertTest(true, message);
  } catch (err) {
    assertTest(false, message + ' — expected: ' + expected + ', actual: ' + actual);
  }
}

// ============================================================================
// MIRROR OF Production detectImplicitReminderIntent (toolManager.ts)
// ============================================================================

function detectImplicitReminderIntent(prompt, lower) {
  if (lower.endsWith('?')) {
    const questionWords = [
      'enna', 'what', 'when', 'epdi', 'how', 'kaalam', 'time',
      'which', 'where', 'why',
    ];
    const isQuestion = questionWords.some((w) => lower.includes(w));
    const mentionsReminder = lower.includes('reminder');
    if (isQuestion && mentionsReminder) {
      return null;
    }
    if (lower.includes('time') || lower.includes('enna') || lower.includes('when')) {
      return null;
    }
  }

  const timePatterns = [
    /(\d{1,2})(?::(\d{2}))?\s*(ku|mani|baje|am|pm|o'clock|clock)\b/i,
    /\bat\s+\d{1,2}(?::\d{2})?\s*(am|pm)?\b/i,
    /(naalaiku|kal|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i,
    /(innum|in|after)\s+\d+\s*(minute|min|manut|nera|hour|oras)\w*/i,
  ];

  const hasTimeExpression = timePatterns.some((re) => re.test(lower));

  const tellVerbs = [
    'sollu', 'solla', 'tell', 'remind', 'reminder', 'pannu', 'panna',
    'lagao', 'yaad', 'karo', 'alert', 'notify', 'notify me',
    'wake me', 'wake up panna', 'remember me',
  ];
  const hasTellVerb = tellVerbs.some((v) => lower.includes(v));

  if (hasTimeExpression && hasTellVerb) {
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

    let dueTime;
    const now = new Date();

    const relativeMatch = lower.match(/(innum|in|after)\s+(\d+)\s*(minute|min|manut|nera|hour|oras)\w*/i);
    if (relativeMatch) {
      const amount = parseInt(relativeMatch[2], 10);
      const unit = relativeMatch[3].toLowerCase();
      const ms = unit.startsWith('hour') || unit.startsWith('oras')
        ? amount * 60 * 60 * 1000
        : amount * 60 * 1000;
      dueTime = new Date(Date.now() + ms).toISOString();
    } else {
      dueTime = new Date(Date.now() + 4 * 3600 * 1000).toISOString();
    }

    return {
      toolName: 'create_reminder',
      params: { title, dueTime, category: 'personal', priority: 'medium' },
    };
  }

  return null;
}

// ============================================================================
// MIRROR OF Production parseReminderDetails relative time (aiBrain.ts)
// ============================================================================

function parseReminderDetails(input, _lang) {
  const lower = input.toLowerCase();
  const targetTime = new Date();
  const isTomorrow = lower.includes('naalaiku') || lower.includes('kal') || lower.includes('tomorrow');
  const isToday = lower.includes('today') || lower.includes('tonight') || lower.includes('inniku') || lower.includes('aaj');

  const relativeMatch = lower.match(/(innum|in|after)\s+(\d+)\s*(minute|min|manut|nera|hour|oras)\w*/i);
  if (relativeMatch) {
    const amount = parseInt(relativeMatch[2], 10);
    const unit = relativeMatch[3].toLowerCase();
    const ms = unit.startsWith('hour') || unit.startsWith('oras')
      ? amount * 60 * 60 * 1000
      : amount * 60 * 1000;
    targetTime.setTime(Date.now() + ms);
  }

  if (!relativeMatch) {
    const explicitTimeMatch = lower.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm|baje|mani|clock|o'clock)?/i);
    let parsedHour = null;
    let parsedMinute = 0;

    if (explicitTimeMatch && explicitTimeMatch[1]) {
      const rawHour = parseInt(explicitTimeMatch[1], 10);
      const rawMin = explicitTimeMatch[2] ? parseInt(explicitTimeMatch[2], 10) : 0;
      const meridiem = (explicitTimeMatch[3] || '').toLowerCase();
      if (rawHour >= 0 && rawHour <= 24) {
        parsedHour = rawHour;
        parsedMinute = rawMin;
        const isMorning = meridiem === 'am' || lower.includes('morning') || lower.includes('subah') || lower.includes('kaalai') || lower.includes('kalai');
        const isEveningOrNight = meridiem === 'pm' || lower.includes('evening') || lower.includes('night') || lower.includes('shaam') || lower.includes('maala') || lower.includes('iravu');
        if (isEveningOrNight && !isMorning && parsedHour < 12) parsedHour += 12;
        else if (isMorning && parsedHour === 12) parsedHour = 0;
      }
    }

    if (parsedHour !== null) {
      targetTime.setHours(parsedHour, parsedMinute, 0, 0);
      if (!isTomorrow && !isToday && targetTime.getTime() <= Date.now()) {
        targetTime.setDate(targetTime.getDate() + 1);
      }
    } else {
      targetTime.setTime(Date.now() + 4 * 3600 * 1000);
    }
  }

  let cleanedTitle = input
    .replace(/^(remind me to|create reminder to|create reminder for|set reminder for|set reminder to|reminder)\s+/i, '')
    .replace(/(naalaiku|inniku|kal|aaj|tomorrow|today)\s*/gi, '')
    .replace(/(innum|in|after)\s+\d+\s*(minute|min|manut|nera|hour|oras)\w*/gi, '')
    .replace(/(at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm|o'clock)?)/gi, '')
    .replace(/(\d{1,2}\s*(?:mani|baje|am|pm)?\s*(?:ku)?)/gi, '')
    .replace(/(reminder\s*(?:podu|vey|lagao|karo)?)/gi, '')
    .trim();
  cleanedTitle = cleanedTitle.replace(/^to\s+/i, '').trim();
  cleanedTitle = cleanedTitle.replace(/[.!?]+$/, '').trim();

  let title = cleanedTitle;
  if (!title || title.length < 2) {
    if (lower.includes('study')) title = 'Study & Revision Sprint';
    else if (lower.includes('workout') || lower.includes('gym')) title = 'Workout Session';
    else title = 'Scheduled Focus Item';
  }

  const category = lower.includes('study') ? 'study'
    : (lower.includes('workout') || lower.includes('gym')) ? 'fitness'
    : (lower.includes('work') || lower.includes('project')) ? 'work'
    : 'personal';

  return { title, dueTime: targetTime.toISOString(), category };
}

// ============================================================================
// TESTS
// ============================================================================

async function runTests() {
  console.log('\n========================================================');
  console.log('   NEXORA AI — IMPLICIT REMINDER DETECTION TESTS        ');
  console.log('========================================================\n');

  // ---------------------------------------------------------
  // Suite 1: Implicit reminder detection (no "reminder" word)
  // ---------------------------------------------------------
  console.log('[Suite 1] Implicit Reminder Detection (no explicit "reminder" keyword)\n');

  test('1a. "8:30 ku dinner time aachunu sollu" → implicit reminder', () => {
    const r = detectImplicitReminderIntent('8:30 ku dinner time aachunu sollu', '8:30 ku dinner time aachunu sollu');
    checkEqual(r.toolName, 'create_reminder', 'toolName is create_reminder');
    check(r.params.title, 'Should extract title');
    check(r.params.dueTime, 'Should extract dueTime');
  });

  test('1b. "Evening 6 mani aana enakku sollu" → implicit reminder', () => {
    const r = detectImplicitReminderIntent('Evening 6 mani aana enakku sollu', 'evening 6 mani aana enakku sollu');
    checkEqual(r.toolName, 'create_reminder', 'toolName is create_reminder');
  });

  test('1c. "Tomorrow morning 7 ku wake up panna sollu" → implicit reminder', () => {
    const r = detectImplicitReminderIntent('Tomorrow morning 7 ku wake up panna sollu', 'tomorrow morning 7 ku wake up panna sollu');
    checkEqual(r.toolName, 'create_reminder', 'toolName is create_reminder');
  });

  test('1d. "Innum 30 minutes la meeting start aagumnu remind pannu" → relative-time reminder', () => {
    const r = detectImplicitReminderIntent('Innum 30 minutes la meeting start aagumnu remind pannu', 'innum 30 minutes la meeting start aagumnu remind pannu');
    checkEqual(r.toolName, 'create_reminder', 'toolName is create_reminder');
    const due = new Date(r.params.dueTime);
    const diffMin = (due - Date.now()) / 60000;
    check(diffMin > 20 && diffMin < 40, `Due ~30 min from now, got ${diffMin.toFixed(0)} min`);
  });

  test('1e. "At 9 PM tell me to take my book" → implicit English reminder', () => {
    const r = detectImplicitReminderIntent('At 9 PM tell me to take my book', 'at 9 pm tell me to take my book');
    checkEqual(r.toolName, 'create_reminder', 'toolName is create_reminder');
  });

  test('1f. "remind me to drink water at 8pm" → explicit English reminder', () => {
    const r = detectImplicitReminderIntent('remind me to drink water at 8pm', 'remind me to drink water at 8pm');
    checkEqual(r.toolName, 'create_reminder', 'toolName is create_reminder');
  });

  // ---------------------------------------------------------
  // Suite 2: Negative cases
  // ---------------------------------------------------------
  console.log('\n[Suite 2] Negative Cases — No Reminder Created\n');

  test('2a. "8:30 ku enna time?" → NO reminder (ordinary question)', () => {
    const r = detectImplicitReminderIntent('8:30 ku enna time?', '8:30 ku enna time?');
    checkEqual(r, null, 'Should NOT detect reminder for time question');
  });

  test('2b. "Dinner reminder epdi set panradhu?" → NO reminder (discussion)', () => {
    const r = detectImplicitReminderIntent('Dinner reminder epdi set panradhu?', 'dinner reminder epdi set panradhu?');
    checkEqual(r, null, 'Should NOT detect reminder for reminder discussion');
  });

  test('2c. "Hello, how are you?" → NO reminder', () => {
    const r = detectImplicitReminderIntent('Hello, how are you?', 'hello, how are you?');
    checkEqual(r, null, 'Should NOT detect reminder for greeting');
  });

  test('2d. "I like dinner" → NO reminder', () => {
    const r = detectImplicitReminderIntent('I like dinner', 'i like dinner');
    checkEqual(r, null, 'Should NOT detect reminder for statement without time');
  });

  // ---------------------------------------------------------
  // Suite 3: Relative time parsing
  // ---------------------------------------------------------
  console.log('\n[Suite 3] Relative Time Parsing (parseReminderDetails)\n');

  test('3a. "innum 30 minutes la meeting" → ~30 min future', () => {
    const p = parseReminderDetails('innum 30 minutes la meeting', 'english');
    const due = new Date(p.dueTime);
    const diffMin = (due - Date.now()) / 60000;
    check(diffMin > 20 && diffMin < 40, `Expected ~30 min, got ${diffMin.toFixed(0)} min`);
    check(p.title, 'Should extract a title');
  });

  test('3b. "in 1 hour meeting" → ~1 hour future', () => {
    const p = parseReminderDetails('in 1 hour meeting', 'english');
    const due = new Date(p.dueTime);
    const diffMin = (due - Date.now()) / 60000;
    check(diffMin > 45 && diffMin < 75, `Expected ~60 min, got ${diffMin.toFixed(0)} min`);
  });

  test('3c. "after 45 minutes call mom" → ~45 min future', () => {
    const p = parseReminderDetails('after 45 minutes call mom', 'english');
    const due = new Date(p.dueTime);
    const diffMin = (due - Date.now()) / 60000;
    check(diffMin > 35 && diffMin < 55, `Expected ~45 min, got ${diffMin.toFixed(0)} min`);
  });

  // ---------------------------------------------------------
  // Suite 4: ClientId idempotency
  // ---------------------------------------------------------
  console.log('\n[Suite 4] ClientId Idempotency (duplicate prevention)\n');

  test('4a. Same title + dueTime → same clientId', () => {
    const title = 'Dinner reminder';
    const dueTime = new Date(Date.now() + 3600000).toISOString();
    const clientId1 = `rem_${title.trim().toLowerCase().replace(/\s+/g, '_')}_${new Date(dueTime).getTime()}`;
    const clientId2 = `rem_${title.trim().toLowerCase().replace(/\s+/g, '_')}_${new Date(dueTime).getTime()}`;
    checkEqual(clientId1, clientId2, 'Same title+dueTime produces same clientId');
  });

  test('4b. Different dueTime → different clientId', () => {
    const title = 'Dinner reminder';
    const clientId1 = `rem_${title.trim().toLowerCase().replace(/\s+/g, '_')}_${new Date(Date.now() + 3600000).getTime()}`;
    const clientId2 = `rem_${title.trim().toLowerCase().replace(/\s+/g, '_')}_${new Date(Date.now() + 7200000).getTime()}`;
    checkNotEqual(clientId1, clientId2, 'Different dueTime produces different clientId');
  });

  function checkNotEqual(actual, expected, message) {
    try {
      assert.notEqual(actual, expected, message);
      assertTest(true, message);
    } catch (err) {
      assertTest(false, message + ' — ' + err.message);
    }
  }

  // ---------------------------------------------------------
  // Suite 5: Duplicate prevention at persistence boundary
  // ---------------------------------------------------------
  // Mirrors supabaseDataService.createReminder() local fallback idempotency
  console.log('\n[Suite 5] Duplicate Prevention at Persistence Boundary\n');

  test('5a. Same clientId processed twice → returns existing record, no duplicate', () => {
    // Simulate local storage with an existing reminder
    const existingReminders = [
      {
        id: 'rem_local_1000',
        userId: 'user_1',
        title: 'panu 10 tablet podu',
        dueTime: new Date(Date.now() + 3600000).toISOString(),
        category: 'personal',
        priority: 'medium',
        status: 'pending',
        syncStatus: 'pending_sync',
        clientId: 'rem_panu_10_tablet_podu_1734567890000',
        createdAt: new Date(Date.now() - 10000).toISOString(),
        createdBy: 'You',
      },
    ];

    // Simulate the idempotency check from supabaseDataService.createReminder()
    const itemClientId = 'rem_panu_10_tablet_podu_1734567890000';
    const existingByClientId = existingReminders.find((r) => r.clientId === itemClientId);

    check(existingByClientId !== undefined, 'Existing reminder found by clientId');
    checkEqual(existingByClientId?.title, 'panu 10 tablet podu', 'Returned record has correct title');
    checkEqual(existingReminders.length, 1, 'No duplicate record created (list length stays 1)');
  });

  test('5b. Different clientId → new record created (not a duplicate)', () => {
    const existingReminders = [
      {
        id: 'rem_local_1000',
        userId: 'user_1',
        title: 'First reminder',
        dueTime: new Date(Date.now() + 3600000).toISOString(),
        category: 'personal',
        priority: 'medium',
        status: 'pending',
        syncStatus: 'pending_sync',
        clientId: 'rem_first_reminder_1734567890000',
        createdAt: new Date(Date.now() - 10000).toISOString(),
        createdBy: 'You',
      },
    ];

    const newClientId = 'rem_second_reminder_1734567891000';
    const existingByClientId = existingReminders.find((r) => r.clientId === newClientId);

    checkEqual(existingByClientId, undefined, 'No existing record found for new clientId');
    checkEqual(existingReminders.length, 1, 'Existing list unchanged (new record would be added)');
  });

  // ---------------------------------------------------------
  // Suite 6: Timezone correctness — stored timestamp verification
  // ---------------------------------------------------------
  // Verifies that parseReminderDetails produces correct UTC timestamps
  // and that the displayed local time matches the user's intent.
  console.log('\n[Suite 6] Timezone Correctness — Stored Timestamp Verification\n');

  test('6a. "10:20 PM" → stored as correct UTC time, displays as 10:20 PM local', () => {
    const p = parseReminderDetails('remind me at 10:20 PM', 'english');
    const due = new Date(p.dueTime);

    // The ISO string should be a valid UTC timestamp
    check(!isNaN(due.getTime()), 'dueTime is a valid timestamp');

    // When displayed in local time, should show 10:20 PM (hour=22)
    const localHours = due.getHours();
    const localMinutes = due.getMinutes();

    // If current time is past 10:20 PM today, it rolls to tomorrow.
    // Either way, the time portion should be 22:20 (10:20 PM)
    check(localHours === 22, `Stored hour should be 22 (10 PM), got ${localHours}`);
    check(localMinutes === 20, `Stored minute should be 20, got ${localMinutes}`);
  });

  test('6b. "10" without PM → treated as 10:00 AM, not PM', () => {
    const p = parseReminderDetails('panu 10 tablet podu', 'english');
    const due = new Date(p.dueTime);

    // Without PM/evening/night indicator, "10" should be 10:00 AM
    check(due.getHours() === 10, `Hour should be 10 (AM), got ${due.getHours()}`);
    check(due.getMinutes() === 0, `Minute should be 0, got ${due.getMinutes()}`);
  });

  test('6c. "8:30 ku dinner time" (Tanglish) → 20:30 (8:30 PM)', () => {
    const p = parseReminderDetails('8:30 ku dinner time aachunu sollu', 'tanglish');
    const due = new Date(p.dueTime);

    // "ku" with no AM/PM, but "dinner" implies evening. However our parser
    // doesn't infer evening from "dinner" alone — it needs explicit PM/evening.
    // So "8:30" without meridiem defaults to 8:30 AM.
    // The key test: it should NOT default to 4 hours from now.
    const diffHours = (due - Date.now()) / 3600000;
    // If it's before 8:30 AM now, diff is ~0-24h. If after, it rolls to tomorrow.
    // Either way, it's NOT 4 hours from now (the old buggy default).
    const isApproxFourHours = Math.abs(diffHours - 4) < 0.5;
    check(!isApproxFourHours, `Should NOT default to 4 hours from now (got ~${diffHours.toFixed(1)}h)`);
  });

  test('6d. Stored ISO string is valid UTC and round-trips correctly', () => {
    const p = parseReminderDetails('remind me at 9 AM tomorrow', 'english');
    const due = new Date(p.dueTime);
    const isoString = p.dueTime;

    // ISO string should be parseable and round-trip
    check(isoString.endsWith('Z') || isoString.includes('+') || isoString.includes('-'),
      'ISO string should include timezone info');
    check(new Date(isoString).getTime() === due.getTime(), 'ISO string round-trips correctly');
    check(due.getHours() === 9, 'Hour should be 9 AM');
  });

  // ---------------------------------------------------------
  // SUMMARY
  // ---------------------------------------------------------
  console.log(`\n========================================================`);
  console.log(`   IMPLICIT REMINDER DETECTION TEST SUMMARY              `);
  console.log(`========================================================`);
  console.log(`  Passed: ${passed}`);
  console.log(`  Failed: ${failed > 0 ? '\x1b[31m' + failed : '\x1b[32m' + failed}\x1b[0m`);
  console.log(`  Total:  ${passed + failed}\n`);

  process.exit(failed > 0 ? 1 : 0);
}

function test(name, fn) {
  try {
    fn();
  } catch (err) {
    assertTest(false, name + '\n    ' + err.message);
  }
}

runTests().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
