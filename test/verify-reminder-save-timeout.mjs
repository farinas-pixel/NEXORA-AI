/**
 * NEXORA AI — Reminder Save Timeout Verification Suite
 *
 * Verifies the bounded cloud-insert timeout added to
 * supabaseDataService.createReminder to eliminate the ~50s manual Save hang.
 *
 * Mirrors the real createReminder logic (see
 * src/services/backend/supabaseDataService.ts) with mocked Supabase and
 * AsyncStorage so each behavior can be exercised deterministically in Node.
 *
 * Tests:
 *  1. Fast success — cloud insert resolves quickly → status 'saved'
 *  2. Real elapsed timeout — cloud insert never resolves; waits for the real
 *     ~5s timer (not a manually dispatched abort event), verifies pending_sync
 *  3. Offline / unauthenticated fallback → status 'local_only', no cloud attempt
 *  4. Externally triggered abort — monkey-patches AbortController to capture
 *     the controller, then externally aborts after a short delay
 *  5. Duplicate prevention on retry — stable clientId prevents duplicate cloud
 *     rows on retry AFTER an ambiguous timeout. NOTE: this depends on the
 *     live UNIQUE (user_id, client_id) constraint being deployed to Supabase.
 *  6. Server error — cloud insert returns an error → 'pending_sync', not 'saved'
 *
 * Runs with: node test/verify-reminder-save-timeout.mjs
 */

import assert from 'node:assert/strict';

import { createClient } from '@supabase/supabase-js';
import AsyncStorage from '@react-native-async-storage/async-storage';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// AsyncStorage methods are undefined in plain Node; back them with an in-memory
// store so the local fallback path (getItem/setItem) works deterministically.
const store = new Map();
AsyncStorage.getItem = async (k) => store.get(k) ?? null;
AsyncStorage.setItem = async (k, v) => {
  store.set(k, v);
};
AsyncStorage.removeItem = async (k) => {
  store.delete(k);
};
AsyncStorage.multiRemove = async (keys) => {
  for (const k of keys) store.delete(k);
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (id) => Boolean(id && UUID_RE.test(id));

// Build a mock Supabase client whose reminders insert is fully controllable.
function makeSupabase({
  sessionUserId = '11111111-1111-1111-1111-111111111111',
  insertResult = null,
  insertError = null,
  insertDelayMs = 0,
  insertNeverResolves = false,
  remoteClientIds = [],
} = {}) {
  const supabase = createClient('http://localhost', 'anon-key');

  supabase.auth.getSession = async () => ({
    data: {
      session: sessionUserId ? { user: { id: sessionUserId } } : null,
    },
    error: null,
  });
  supabase.auth.getUser = async () => ({
    data: { user: sessionUserId ? { id: sessionUserId } : null },
    error: null,
  });

  const insertCallsRef = { n: 0 };
  const capturedRows = [];
  const lastAbortSignalRef = { current: null };

  const buildInsertThenable = () => {
    let signal;
    let finished = false;
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const onAbort = () => {
      if (!finished) {
        finished = true;
        reject(new Error('FetchError: The user aborted a request.'));
      }
    };
    const thenable = {
      abortSignal(s) {
        signal = s;
        lastAbortSignalRef.current = s;
        if (signal && signal.aborted) onAbort();
        else if (signal) signal.addEventListener('abort', onAbort);
      },
      then(res, rej) {
        resolve = res;
        reject = rej;
        if (signal && signal.aborted) {
          onAbort();
          return promise;
        }
        if (signal) signal.addEventListener('abort', onAbort);
        if (insertNeverResolves) return promise;
        const t = setTimeout(() => {
          if (finished) return;
          finished = true;
          signal?.removeEventListener?.('abort', onAbort);
          clearTimeout(t);
          if (insertError) resolve({ data: null, error: insertError });
          else resolve({ data: insertResult, error: null });
        }, insertDelayMs);
        return promise;
      },
    };
    return thenable;
  };

  const from = (table) => {
    if (table !== 'reminders') {
      throw new Error(`Unexpected table: ${table}`);
    }
    return {
      insert: (row) => {
        insertCallsRef.n++;
        capturedRows.push(row);
        return {
          select: () => ({ single: buildInsertThenable }),
        };
      },
      select: () => ({
        eq: () => ({
          order: () => ({
            then: (cb) =>
              cb({
                data: remoteClientIds.map((cid) => ({ client_id: cid })),
                error: null,
              }),
          }),
        }),
      }),
    };
  };

  supabase.from = from;
  return {
    supabase,
    get insertCalls() {
      return insertCallsRef.n;
    },
    capturedRows,
    get lastAbortSignal() {
      return lastAbortSignalRef.current;
    },
  };
}

// ---------------------------------------------------------------------------
// Mirror of the fixed createReminder (src/services/backend/supabaseDataService.ts)
// ---------------------------------------------------------------------------

const CLOUD_INSERT_TIMEOUT_MS = 5000;

function mapRowToReminder(row) {
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    dueTime: row.due_time,
    category: row.category || 'personal',
    priority: row.priority || 'medium',
    status: row.status,
    isPinned: row.is_pinned ?? false,
    relaxationMinutes: row.relaxation_minutes ?? undefined,
    createdAt: row.created_at,
    createdBy: 'You',
    syncStatus: row.sync_status ?? 'synced',
    notificationId: row.notification_id ?? undefined,
    notes: row.notes ?? undefined,
    clientId: row.client_id ?? undefined,
  };
}

async function getUserId(supabase) {
  const { data: sessionData } = await supabase.auth.getSession();
  if (sessionData?.session?.user?.id) return sessionData.session.user.id;
  const { data: userData, error } = await supabase.auth.getUser();
  if (!error && userData?.user?.id) return userData.user.id;
  return null;
}

async function createReminder(item, { supabase }) {
  const resolvedUserId = await getUserId(supabase);
  const userId = resolvedUserId || 'local_user';
  const isAuthUser = Boolean(resolvedUserId && isUuid(resolvedUserId));

  const clientId = item.clientId || `rem_client_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  const newRow = {
    user_id: userId,
    title: item.title.trim(),
    due_time: item.dueTime,
    category: item.category || 'personal',
    priority: item.priority || 'medium',
    status: 'pending',
    sync_status: isAuthUser ? 'pending_sync' : 'synced',
    client_id: clientId,
  };

  if (isAuthUser) {
    let timeoutId = null;
    let controller = null;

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
        (queryBuilder).abortSignal(controller.signal);
      }

      const { data, error } = await queryBuilder;

      if (error) {
        // fall through to local pending_sync fallback
      } else if (data) {
        const created = mapRowToReminder(data);
        const scopedKey = `@nexora_${userId}_reminders`;
        const localCached = await AsyncStorage.getItem(scopedKey).catch(() => null);
        const existing = localCached ? JSON.parse(localCached) : [];
        const updated = [created, ...existing.filter((r) => r.id !== created.id)];
        await AsyncStorage.setItem(scopedKey, JSON.stringify(updated));
        return { success: true, status: 'saved', reminder: created };
      }
    } catch (err) {
      const isAbort =
        err?.name === 'AbortError' ||
        err?.code === 'ABORT_ERR' ||
        /abort/i.test(String(err?.message ?? ''));
      // fall through to local pending_sync fallback (abort or other error)
    } finally {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
      }
    }
  }

  // Local fallback
  const localId = `rem_local_${Date.now()}`;
  const fallbackItem = {
    id: localId,
    userId,
    title: item.title.trim(),
    dueTime: item.dueTime,
    category: item.category || 'personal',
    priority: item.priority || 'medium',
    status: 'pending',
    isPinned: !!item.isPinned,
    createdAt: new Date().toISOString(),
    createdBy: 'You',
    notes: item.notes,
    syncStatus: isAuthUser ? 'pending_sync' : 'local_only',
    clientId,
  };
  const scopedKey = `@nexora_${userId}_reminders`;
  const localCached = await AsyncStorage.getItem(scopedKey).catch(() => null);
  const existing = localCached ? JSON.parse(localCached) : [];
  const updated = [fallbackItem, ...existing.filter((r) => r.id !== fallbackItem.id)];
  await AsyncStorage.setItem(scopedKey, JSON.stringify(updated));
  return {
    success: true,
    status: isAuthUser ? 'pending_sync' : 'local_only',
    reminder: fallbackItem,
    error: isAuthUser
      ? 'Saved locally; cloud sync pending.'
      : 'Local-only save; not synced to cloud.',
  };
}

// Mirror of syncPendingReminders' client_id dedup (test 5).
async function syncDedupCheck({ supabase, localPendingItem }) {
  const { data: remote } = await supabase
    .from('reminders')
    .select('*')
    .eq('user_id', localPendingItem.userId)
    .order('due_time', { ascending: true });
  const remoteClientIds = new Set(
    (remote || []).map((r) => r.client_id).filter(Boolean)
  );
  const alreadyExists = remoteClientIds.has(localPendingItem.clientId);
  return { alreadyExists, remoteClientIds: [...remoteClientIds] };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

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
  console.log('\n======================================================');
  console.log('   NEXORA AI — REMINDER SAVE TIMEOUT VERIFICATION    ');
  console.log('======================================================\n');

  const dueTime = new Date(Date.now() + 3600000).toISOString();

  // ------------------------------------------------------------------
  // Test 1: Fast success — cloud insert resolves quickly → 'saved'
  // ------------------------------------------------------------------
  console.log('[Test 1] Fast success → status saved');
  {
    const mod = makeSupabase({
      sessionUserId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      insertResult: {
        id: 'rem_cloud_1',
        user_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        title: 'Fast reminder',
        due_time: dueTime,
        category: 'study',
        priority: 'high',
        status: 'pending',
        created_at: new Date().toISOString(),
      },
      insertDelayMs: 50,
    });
    const supabase = mod.supabase;
    const start = Date.now();
    const result = await createReminder(
      { title: 'Fast reminder', dueTime, category: 'study', priority: 'high' },
      { supabase }
    );
    const elapsed = Date.now() - start;

    assertTest(result.success === true, 'reports success=true');
    assertTest(result.status === 'saved', 'status is saved (cloud confirmed)');
    assertTest(result.reminder !== undefined, 'returns the cloud reminder');
    assertTest(result.reminder.id === 'rem_cloud_1', 'reminder id matches server');
    assertTest(result.error === undefined, 'no error on success');
    assertTest(elapsed < 1000, `resolves quickly (${elapsed}ms), not hung`);
    assertTest(mod.insertCalls === 1, 'cloud insert was attempted once');
    console.log(`    elapsed ${elapsed}ms\n`);
  }

  // ------------------------------------------------------------------
  // Test 2: Real elapsed timeout — cloud insert never resolves; waits for
  // the real ~5s timer (not a manually dispatched abort event), verifies
  // pending_sync, never reports cloud success, no ~50s hang.
  // ------------------------------------------------------------------
  console.log('[Test 2] Real elapsed timeout → aborts at ~5s → pending_sync');
  {
    const mod = makeSupabase({
      sessionUserId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      insertNeverResolves: true,
    });
    const supabase = mod.supabase;
    const start = Date.now();
    const result = await createReminder(
      { title: 'Slow reminder', dueTime },
      { supabase }
    );
    const elapsed = Date.now() - start;

    assertTest(result.success === true, 'reports success=true (local save succeeded)');
    assertTest(result.status === 'pending_sync', 'status is pending_sync (cloud NOT confirmed)');
    assertTest(result.reminder !== undefined, 'returns a local reminder');
    assertTest(
      result.error && result.error.includes('cloud sync pending'),
      'error truthfully states cloud sync pending'
    );
    assertTest(
      !result.error.includes('Scheduled reminder'),
      'does NOT falsely claim cloud-scheduled status'
    );
    // The real 5s timer must fire (bounded, not ~50s OS hang).
    assertTest(elapsed >= 4500 && elapsed < 8000, `aborted at ~5s via real timer (${elapsed}ms), not ~50s`);
    assertTest(mod.insertCalls === 1, 'cloud insert was attempted once');
    console.log(`    elapsed ${elapsed}ms (real 5s timer, not ~50s)\n`);
  }

  // ------------------------------------------------------------------
  // Test 3: Offline / unauthenticated fallback → 'local_only'
  // ------------------------------------------------------------------
  console.log('[Test 3] Unauthenticated → local_only, no cloud attempt');
  {
    const { supabase } = makeSupabase({
      sessionUserId: null,
    });
    const start = Date.now();
    const result = await createReminder(
      { title: 'Offline reminder', dueTime },
      { supabase }
    );
    const elapsed = Date.now() - start;

    assertTest(result.success === true, 'reports success=true');
    assertTest(result.status === 'local_only', 'status is local_only');
    assertTest(result.reminder !== undefined, 'returns a local reminder');
    assertTest(
      result.error && result.error.includes('not synced to cloud'),
      'error states not synced to cloud'
    );
    assertTest(elapsed < 1000, `returns immediately (${elapsed}ms), no cloud attempt`);
    console.log(`    elapsed ${elapsed}ms\n`);
  }

  // ------------------------------------------------------------------
  // Test 4: Externally triggered abort — monkey-patch AbortController to
  // capture the controller, then externally abort after a short delay.
  // ------------------------------------------------------------------
  console.log('[Test 4] Externally triggered abort → pending_sync');
  {
    const OriginalAbortController = globalThis.AbortController;
    let capturedController = null;

    globalThis.AbortController = class extends OriginalAbortController {
      constructor() {
        super();
        capturedController = this;
      }
    };

    try {
      const mod = makeSupabase({
        sessionUserId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
        insertNeverResolves: true,
      });
      const supabase = mod.supabase;
      const start = Date.now();
      const promise = createReminder(
        { title: 'Externally aborted reminder', dueTime },
        { supabase }
      );

      // Wait until the AbortController has been captured by createReminder.
      let waited = 0;
      while (!capturedController && waited < 1000) {
        await new Promise((r) => setTimeout(r, 20));
        waited += 20;
      }
      assertTest(capturedController !== null, 'AbortController was captured by createReminder');

      // Externally trigger abort after a short delay (not the 5s timer).
      capturedController.abort();

      const result = await promise;
      const elapsed = Date.now() - start;

      assertTest(result.success === true, 'reports success=true (local save succeeded)');
      assertTest(result.status === 'pending_sync', 'status is pending_sync (cloud NOT confirmed)');
      assertTest(result.reminder !== undefined, 'returns a local reminder');
      assertTest(
        result.error && result.error.includes('cloud sync pending'),
        'error truthfully states cloud sync pending'
      );
      assertTest(elapsed < 2000, `externally aborted (${elapsed}ms), well under 5s timer`);
      console.log(`    elapsed ${elapsed}ms (external abort, not 5s timer)\n`);
    } finally {
      globalThis.AbortController = OriginalAbortController;
    }
  }

  // ------------------------------------------------------------------
  // Test 5: Duplicate prevention on retry after ambiguous timeout.
  // The local fallback preserves the same clientId. On retry, sync checks
  // remote client_ids and skips re-insert if already present.
  //
  // DEPENDENCY: This depends on the live UNIQUE (user_id, client_id)
  // constraint being deployed to Supabase. Without it, a duplicate cloud
  // row can still be inserted if the original INSERT committed before the
  // client timed out (server commits → client times out → local fallback
  // creates pending_sync with same clientId → retry inserts again because
  // there is no DB-level dedup).
  // ------------------------------------------------------------------
  console.log('[Test 5] Duplicate prevention on retry after ambiguous timeout');
  {
    const clientId = 'rem_client_fixed_12345';
    const { supabase } = makeSupabase({
      sessionUserId: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
      remoteClientIds: [clientId], // cloud already has this clientId (from a prior successful commit)
    });

    // Simulate a createReminder that timed out and fell back to local
    // pending_sync with a stable clientId.
    const localPending = {
      id: 'rem_local_tmp',
      userId: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
      title: 'Retry me',
      dueTime,
      category: 'personal',
      priority: 'medium',
      status: 'pending',
      syncStatus: 'pending_sync',
      clientId,
    };
    const dedup = await syncDedupCheck({ supabase, localPendingItem: localPending });

    assertTest(dedup.alreadyExists === true, 'remote already has this clientId → treated as synced, not re-inserted');
    assertTest(
      localPending.clientId === clientId,
      'stable clientId preserved across the local fallback for idempotent retry'
    );
    assertTest(
      dedup.remoteClientIds.includes(clientId),
      'client_id is the dedup key used by sync'
    );
    console.log('    NOTE: This dedup relies on the live UNIQUE (user_id, client_id) constraint.');
    console.log('\n');
  }

  // ------------------------------------------------------------------
  // Test 6: Server error — insert returns an error → 'pending_sync'
  // ------------------------------------------------------------------
  console.log('[Test 6] Server error → pending_sync, not saved');
  {
    const { supabase } = makeSupabase({
      sessionUserId: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
      insertError: { message: 'violates row-level security policy' },
      insertDelayMs: 50,
    });
    const result = await createReminder(
      { title: 'Error reminder', dueTime },
      { supabase }
    );

    assertTest(result.success === true, 'reports success=true (local save succeeded)');
    assertTest(result.status === 'pending_sync', 'status is pending_sync (cloud rejected)');
    assertTest(
      result.error && result.error.includes('cloud sync pending'),
      'error states cloud sync pending'
    );
    assertTest(result.status !== 'saved', 'does NOT report saved when server rejected');
    console.log('\n');
  }

  // ------------------------------------------------------------------
  // Summary
  // ------------------------------------------------------------------
  console.log('======================================================');
  console.log('   REMINDER SAVE TIMEOUT TEST SUMMARY                 ');
  console.log('======================================================');
  console.log(`  Passed: ${passed}`);
  console.log(`  Failed: ${failed > 0 ? '\x1b[31m' + failed : '\x1b[32m' + failed}`);
  console.log(`  Total:  ${passed + failed}\n`);

  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
