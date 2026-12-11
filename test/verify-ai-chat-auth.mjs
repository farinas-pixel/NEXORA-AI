/**
 * NEXORA AI — Strict AI Chat Authentication Test Suite
 * Tests supabase/functions/ai-chat/index.ts directly with mocked Supabase & Gemini deps.
 * Never calls production Gemini or Supabase endpoints.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const edgeFnPath = path.resolve(process.cwd(), 'supabase/functions/ai-chat/index.ts');
const sourceTs = fs.readFileSync(edgeFnPath, 'utf8');

// Strip Deno-specific URL import so we can transpile & run handleAiChatRequest in Node
const strippedTs = sourceTs.replace(
  /import\s+\{\s*createClient\s*\}\s+from\s+"https:\/\/esm\.sh\/@supabase\/supabase-js@[^"]+";/,
  'const createClient = () => { throw new Error("Unmocked createClient"); };'
);

const { outputText } = ts.transpileModule(strippedTs, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});

const mod = { exports: {} };
const fn = new Function('exports', 'require', 'module', 'Deno', outputText);
fn(mod.exports, () => ({}), mod, undefined);
const { handleAiChatRequest } = mod.exports;

let passed = 0;
let failed = 0;

async function runTest(name, testFn) {
  try {
    await testFn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}\n    ${err.message}`);
    failed++;
  }
}

function makeReq(headers = {}, body = { userId: 'usr_123', conversationId: 'conv_1', message: 'Hello' }) {
  return new Request('https://example.supabase.co/functions/v1/ai-chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function makeEnv(overrides = {}) {
  const env = {
    SUPABASE_URL: 'https://test.supabase.co',
    SUPABASE_ANON_KEY: 'test-anon-key',
    GEMINI_API_KEY: 'test-gemini-key',
    ...overrides,
  };
  return (k) => env[k];
}

console.log('\n====================================================');
console.log('   NEXORA AI — AI-CHAT STRICT AUTH TEST SUITE       ');
console.log('====================================================\n');

await runTest('1. Missing Authorization header returns 401 and never calls Gemini', async () => {
  let geminiCalled = false;
  const res = await handleAiChatRequest(makeReq(), {
    getEnv: makeEnv(),
    createSupabaseClient: () => { throw new Error('Should not be called'); },
    fetchFn: async () => { geminiCalled = true; throw new Error('Gemini called'); },
  });
  assert.equal(res.status, 401);
  assert.equal(geminiCalled, false);
});

await runTest('2. Invalid JWT returns 401 and never calls Gemini', async () => {
  let geminiCalled = false;
  const res = await handleAiChatRequest(makeReq({ Authorization: 'Bearer invalid.jwt.token' }), {
    getEnv: makeEnv(),
    createSupabaseClient: () => ({
      auth: { getUser: async () => ({ data: { user: null }, error: { message: 'Invalid JWT' } }) },
    }),
    fetchFn: async () => { geminiCalled = true; throw new Error('Gemini called'); },
  });
  assert.equal(res.status, 401);
  assert.equal(geminiCalled, false);
});

await runTest('3. Expired JWT returns 401 and never calls Gemini', async () => {
  let geminiCalled = false;
  const res = await handleAiChatRequest(makeReq({ Authorization: 'Bearer expired.jwt.token' }), {
    getEnv: makeEnv(),
    createSupabaseClient: () => ({
      auth: { getUser: async () => ({ data: { user: null }, error: { message: 'JWT expired' } }) },
    }),
    fetchFn: async () => { geminiCalled = true; throw new Error('Gemini called'); },
  });
  assert.equal(res.status, 401);
  assert.equal(geminiCalled, false);
});

await runTest('4. Auth lookup returning error without user returns 401 and never calls Gemini', async () => {
  let geminiCalled = false;
  const res = await handleAiChatRequest(makeReq({ Authorization: 'Bearer some-token' }), {
    getEnv: makeEnv(),
    createSupabaseClient: () => ({
      auth: { getUser: async () => ({ data: { user: null }, error: new Error('Auth error') }) },
    }),
    fetchFn: async () => { geminiCalled = true; throw new Error('Gemini called'); },
  });
  assert.equal(res.status, 401);
  assert.equal(geminiCalled, false);
});

await runTest('5. Auth lookup throwing an exception fails closed (500) and never calls Gemini', async () => {
  let geminiCalled = false;
  const res = await handleAiChatRequest(makeReq({ Authorization: 'Bearer some-token' }), {
    getEnv: makeEnv(),
    createSupabaseClient: () => ({
      auth: { getUser: async () => { throw new Error('Network failure'); } },
    }),
    fetchFn: async () => { geminiCalled = true; throw new Error('Gemini called'); },
  });
  assert.equal(res.status, 500);
  assert.equal(geminiCalled, false);
});

await runTest('6. Missing SUPABASE_URL or SUPABASE_ANON_KEY fails closed (500) and never calls Gemini', async () => {
  let geminiCalled = false;
  const res = await handleAiChatRequest(makeReq({ Authorization: 'Bearer valid-token' }), {
    getEnv: makeEnv({ SUPABASE_URL: undefined }),
    createSupabaseClient: () => { throw new Error('Should not be called'); },
    fetchFn: async () => { geminiCalled = true; throw new Error('Gemini called'); },
  });
  assert.equal(res.status, 500);
  assert.equal(geminiCalled, false);
});

await runTest('7. Valid authenticated user succeeds and calls Gemini', async () => {
  let geminiCalled = false;
  const res = await handleAiChatRequest(
    makeReq({ Authorization: 'Bearer valid-token' }, { userId: 'usr_123', conversationId: 'conv_1', message: 'Hi' }),
    {
      getEnv: makeEnv(),
      createSupabaseClient: () => ({
        auth: { getUser: async () => ({ data: { user: { id: 'usr_123' } }, error: null }) },
      }),
      fetchFn: async () => {
        geminiCalled = true;
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Hello from Gemini' }] } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    }
  );
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.success, true);
  assert.equal(json.text, 'Hello from Gemini');
  assert.equal(geminiCalled, true);
});

await runTest('8. Spoofed body.userId is rejected with 403 and never calls Gemini', async () => {
  let geminiCalled = false;
  const res = await handleAiChatRequest(
    makeReq({ Authorization: 'Bearer valid-token' }, { userId: 'usr_victim', conversationId: 'conv_1', message: 'Hi' }),
    {
      getEnv: makeEnv(),
      createSupabaseClient: () => ({
        auth: { getUser: async () => ({ data: { user: { id: 'usr_attacker' } }, error: null }) },
      }),
      fetchFn: async () => { geminiCalled = true; throw new Error('Gemini called'); },
    }
  );
  assert.equal(res.status, 403);
  assert.equal(geminiCalled, false);
});

await runTest('9. Valid user omitting body.userId still succeeds using verified user.id', async () => {
  let geminiCalled = false;
  const res = await handleAiChatRequest(
    makeReq({ Authorization: 'Bearer valid-token' }, { conversationId: 'conv_1', message: 'Hi' }),
    {
      getEnv: makeEnv(),
      createSupabaseClient: () => ({
        auth: { getUser: async () => ({ data: { user: { id: 'usr_123' } }, error: null }) },
      }),
      fetchFn: async () => {
        geminiCalled = true;
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Verified reply' }] } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    }
  );
  assert.equal(res.status, 200);
  assert.equal(geminiCalled, true);
});

console.log(`\nSummary: Passed ${passed}, Failed ${failed}, Total ${passed + failed}\n`);
if (failed > 0) process.exit(1);
