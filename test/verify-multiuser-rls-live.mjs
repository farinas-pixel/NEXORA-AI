/**
 * NEXORA AI — Live Two-Account Supabase RLS & Auth Isolation Test Suite
 *
 * Tests against live Supabase project (uofgekiydqcbigexeybz):
 * 1. Anonymous (anon) SELECT and INSERT denial across all 8 public tables.
 * 2. Login, genuine session persistence across client restarts, and logout.
 * 3. Cross-user SELECT, INSERT, UPDATE, DELETE isolation across all 8 tables.
 * 4. conversation_messages INSERT ownership protection (parent conversation_id).
 * 5. Guaranteed cleanup in finally (re-authenticating User A if needed).
 *
 * Prerequisites (via env or .env):
 *   EXPO_PUBLIC_SUPABASE_URL
 *   EXPO_PUBLIC_SUPABASE_ANON_KEY
 *   Either:
 *     - SUPABASE_SERVICE_ROLE_KEY (creates & auto-deletes 2 temporary confirmed users), OR
 *     - NEXORA_TEST_USER_A_EMAIL, NEXORA_TEST_USER_A_PASSWORD,
 *       NEXORA_TEST_USER_B_EMAIL, NEXORA_TEST_USER_B_PASSWORD
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx === -1) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    if (!process.env[key]) process.env[key] = val;
  }
}

loadEnvFile(path.resolve(process.cwd(), '.env'));
loadEnvFile(path.resolve(process.cwd(), 'server/.env'));

const SUPABASE_URL = process.env.EXPO_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error('Missing EXPO_PUBLIC_SUPABASE_URL or EXPO_PUBLIC_SUPABASE_ANON_KEY.');
  process.exit(1);
}

const TABLES = [
  'preferences',
  'memories',
  'tasks',
  'goals',
  'tool_execution_history',
  'conversations',
  'conversation_messages',
  'reminders',
];

const runTag = `rls_test_${Date.now()}`;
const createdUserIds = [];
const userARecordIds = {};

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}\n    ${err.message}`);
    failed++;
  }
}

function makeMemoryStorage() {
  const store = new Map();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => { store.set(key, value); },
    removeItem: (key) => { store.delete(key); },
  };
}

function makeClient(storage = null) {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: storage
      ? { storage, persistSession: true, autoRefreshToken: false, detectSessionInUrl: false }
      : { persistSession: false, autoRefreshToken: false },
  });
}

function buildRowPayload(table, userId, conversationId = null) {
  switch (table) {
    case 'preferences':
      return { user_id: userId, voice_model: `${runTag}_voice` };
    case 'memories':
      return { user_id: userId, category: 'test', content: runTag, security_tier: 'tier1' };
    case 'tasks':
      return { user_id: userId, title: runTag, category: 'daily', priority: 'low' };
    case 'goals':
      return { user_id: userId, title: runTag, category: 'personal', priority: 'low' };
    case 'tool_execution_history':
      return { user_id: userId, tool_name: runTag, success: true };
    case 'conversations':
      return { user_id: userId, title: runTag };
    case 'conversation_messages':
      return {
        user_id: userId,
        conversation_id: conversationId || '00000000-0000-0000-0000-000000000000',
        role: 'user',
        content: runTag,
      };
    case 'reminders':
      return { user_id: userId, title: runTag, due_time: new Date(Date.now() + 60000).toISOString() };
  }
}

async function main() {
  console.log('\n====================================================');
  console.log('   NEXORA AI — LIVE TWO-ACCOUNT RLS SECURITY SUITE  ');
  console.log('====================================================\n');

  const adminClient = SERVICE_ROLE_KEY
    ? createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
    : null;

  let emailA = process.env.NEXORA_TEST_USER_A_EMAIL;
  let passA = process.env.NEXORA_TEST_USER_A_PASSWORD;
  let emailB = process.env.NEXORA_TEST_USER_B_EMAIL;
  let passB = process.env.NEXORA_TEST_USER_B_PASSWORD;

  if ((!emailA || !passA || !emailB || !passB) && !adminClient) {
    console.error(
      'Provide either SUPABASE_SERVICE_ROLE_KEY or NEXORA_TEST_USER_A/B_EMAIL & PASSWORD.'
    );
    process.exit(1);
  }

  const storageA = makeMemoryStorage();
  const clientA = makeClient(storageA);
  const clientB = makeClient();
  const anonClient = makeClient();

  let userAId = '';
  let userBId = '';

  try {
    if (adminClient && (!emailA || !emailB)) {
      emailA = `${runTag}_a@nexora.test`;
      passA = `NexoraTest!${Date.now()}A`;
      emailB = `${runTag}_b@nexora.test`;
      passB = `NexoraTest!${Date.now()}B`;

      const resA = await adminClient.auth.admin.createUser({
        email: emailA,
        password: passA,
        email_confirm: true,
      });
      if (resA.error) throw resA.error;
      createdUserIds.push(resA.data.user.id);

      const resB = await adminClient.auth.admin.createUser({
        email: emailB,
        password: passB,
        email_confirm: true,
      });
      if (resB.error) throw resB.error;
      createdUserIds.push(resB.data.user.id);
    }

    // 1. Anonymous SELECT & INSERT denial across all 8 tables
    for (const table of TABLES) {
      await test(`Anon SELECT denied on ${table}`, async () => {
        const { data, error } = await anonClient.from(table).select('*').limit(1);
        assert.ok(error !== null, `Expected error for anon SELECT on ${table}`);
        assert.equal(data, null);
      });

      await test(`Anon INSERT denied on ${table}`, async () => {
        const payload = buildRowPayload(table, '00000000-0000-0000-0000-000000000000');
        const { error } = await anonClient.from(table).insert(payload);
        assert.ok(error !== null, `Expected error for anon INSERT on ${table}`);
      });
    }

    // 2. Login & genuine session persistence across client restart
    await test('User A login & session persistence across client restart', async () => {
      const { data, error } = await clientA.auth.signInWithPassword({ email: emailA, password: passA });
      assert.equal(error, null);
      assert.ok(data.session?.user?.id);
      userAId = data.session.user.id;

      // Simulate app restart with a fresh client sharing persisted storage
      const restartedClientA = makeClient(storageA);
      const { data: restored } = await restartedClientA.auth.getSession();
      assert.equal(restored.session?.user?.id, userAId);
    });

    await test('User B login', async () => {
      const { data, error } = await clientB.auth.signInWithPassword({ email: emailB, password: passB });
      assert.equal(error, null);
      assert.ok(data.session?.user?.id);
      userBId = data.session.user.id;
      assert.notEqual(userAId, userBId);
    });

    // 3. User A inserts own records across all 8 tables
    await test('User A inserts own records across all 8 tables', async () => {
      const { error: prefErr } = await clientA
        .from('preferences')
        .upsert(buildRowPayload('preferences', userAId));
      assert.equal(prefErr, null);
      userARecordIds.preferences = userAId;

      for (const table of ['memories', 'tasks', 'goals', 'tool_execution_history', 'conversations', 'reminders']) {
        const { data, error } = await clientA
          .from(table)
          .insert(buildRowPayload(table, userAId))
          .select('id')
          .single();
        assert.equal(error, null, `Insert failed on ${table}: ${error?.message}`);
        userARecordIds[table] = data.id;
      }

      const { data: msg, error: msgErr } = await clientA
        .from('conversation_messages')
        .insert(buildRowPayload('conversation_messages', userAId, userARecordIds.conversations))
        .select('id')
        .single();
      assert.equal(msgErr, null);
      userARecordIds.conversation_messages = msg.id;
    });

    // 4. Cross-user SELECT, INSERT, UPDATE, DELETE isolation across all 8 tables
    for (const table of TABLES) {
      await test(`User B cannot SELECT User A's row in ${table}`, async () => {
        const filterCol = table === 'preferences' ? 'user_id' : 'id';
        const { data, error } = await clientB.from(table).select('*').eq(filterCol, userARecordIds[table]);
        assert.equal(error, null);
        assert.equal(data.length, 0);
      });

      await test(`User B cannot INSERT with User A's user_id in ${table}`, async () => {
        const payload = buildRowPayload(table, userAId, userARecordIds.conversations);
        const { error } = await clientB.from(table).insert(payload);
        assert.ok(error !== null, `Expected RLS error for cross-user INSERT on ${table}`);
      });

      await test(`User B cannot UPDATE User A's row in ${table}`, async () => {
        const filterCol = table === 'preferences' ? 'user_id' : 'id';
        const updatePayload =
          table === 'preferences'
            ? { voice_model: 'hacked' }
            : table === 'memories' || table === 'conversation_messages'
            ? { content: 'hacked' }
            : table === 'tool_execution_history'
            ? { tool_name: 'hacked' }
            : { title: 'hacked' };
        const { data, error } = await clientB
          .from(table)
          .update(updatePayload)
          .eq(filterCol, userARecordIds[table])
          .select();
        assert.equal(error, null);
        assert.equal(data.length, 0);
      });

      await test(`User B cannot DELETE User A's row in ${table}`, async () => {
        const filterCol = table === 'preferences' ? 'user_id' : 'id';
        const { data, error } = await clientB
          .from(table)
          .delete()
          .eq(filterCol, userARecordIds[table])
          .select();
        assert.equal(error, null);
        assert.equal(data.length, 0);
      });
    }

    // 5. conversation_messages INSERT ownership protection (User B's user_id + User A's conversation_id)
    await test('User B cannot INSERT message into User A conversation', async () => {
      const { error } = await clientB
        .from('conversation_messages')
        .insert(buildRowPayload('conversation_messages', userBId, userARecordIds.conversations));
      assert.ok(error !== null, 'Expected RLS error when inserting into another user conversation');
    });

    // 6. Logout clears session
    await test('User A logout clears session', async () => {
      const { error } = await clientA.auth.signOut();
      assert.equal(error, null);
      const { data } = await clientA.auth.getSession();
      assert.equal(data.session, null);
    });
  } finally {
    // Re-authenticate User A for cleanup since Test 6 signed User A out
    if (userAId && emailA && passA) {
      await clientA.auth.signInWithPassword({ email: emailA, password: passA }).catch(() => {});
      if (userARecordIds.conversation_messages) {
        await clientA.from('conversation_messages').delete().eq('id', userARecordIds.conversation_messages).catch(() => {});
      }
      for (const table of ['conversations', 'memories', 'tasks', 'goals', 'tool_execution_history', 'reminders']) {
        if (userARecordIds[table]) {
          await clientA.from(table).delete().eq('id', userARecordIds[table]).catch(() => {});
        }
      }
      if (userARecordIds.preferences) {
        await clientA.from('preferences').delete().eq('user_id', userARecordIds.preferences).catch(() => {});
      }
    }
    if (adminClient) {
      for (const uid of createdUserIds) {
        await adminClient.auth.admin.deleteUser(uid).catch(() => {});
      }
    }
  }

  console.log(`\nSummary: Passed ${passed}, Failed ${failed}, Total ${passed + failed}\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal test error:', err.message);
  process.exit(1);
});
