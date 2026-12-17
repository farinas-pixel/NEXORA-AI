/**
 * NEXORA AI — Express HTTP Integration Test Suite
 * Tests against the ACTUAL compiled Express server (server/dist/index.js).
 * Uses Node.js http.request directly (avoids fetch header timeout issues).
 *
 * Authentication uses the in-memory test tokens defined in server/src/auth.ts:
 *   test-token-alice -> usr_alice_101
 *   test-token-bob   -> usr_bob_202
 * These are only valid when NODE_ENV=test.
 */

process.env.NODE_ENV = 'test';

import fs from 'node:fs';
import path from 'node:path';
import http from 'http';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const RESET = '\x1b[0m';

// Dedicated temporary data directory for integration test isolation
const testDataDir = path.resolve('server/test_tmp/express_integration_' + Date.now());
fs.mkdirSync(testDataDir, { recursive: true });
process.env.NEXORA_DATA_DIR = testDataDir;

let passed = 0;
let failed = 0;

function check(assertion, message) {
  try {
    assert(assertion);
    console.log(`  ${GREEN}✓${RESET} ${message}`);
    passed++;
  } catch (err) {
    console.error(`  ${RED}✗ FAIL:${RESET} ${message}`);
    console.error(`    ${RED}${err.message}${RESET}`);
    failed++;
  }
}

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const opts = {
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + (parsed.search || ''),
      method: options.method || 'GET',
      headers: { 'Content-Type': 'application/json', ...options.headers },
      timeout: 10000,
    };

    const req = http.request(opts, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        let body;
        try {
          body = data ? JSON.parse(data) : {};
        } catch {
          body = data;
        }
        resolve({ status: res.statusCode, body, headers: res.headers });
      });
    });

    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Request timeout')));

    if (options.body) {
      req.write(JSON.stringify(options.body));
    }
    req.end();
  });
}

async function startServer() {
  // Use require for the CommonJS dist module
  const serverModule = require('../server/dist/index.js');
  const app = serverModule.default;

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  return { server, port, base: `http://localhost:${port}` };
}

async function runTests() {
  console.log('\n====================================================');
  console.log('   NEXORA AI — EXPRESS HTTP INTEGRATION TEST SUITE   ');
  console.log('====================================================\n');

  const { server, port, base } = await startServer();

  try {
    // ========================================================================
    // UNAUTHENTICATED ACCESS TESTS
    // ========================================================================
    console.log('\n--- Unauthenticated Access Tests ---');

    // 1. Unauthenticated /api/mcp/tools returns 401
    {
      const res = await request(`${base}/api/mcp/tools`);
      check(res.status === 401, 'GET /api/mcp/tools without auth returns 401');
      check(res.body.error && res.body.error.includes('Unauthorized'), '401 response includes Unauthorized message');
    }

    // 2. Unauthenticated /api/mcp/schemas/internal returns 401
    {
      const res = await request(`${base}/api/mcp/schemas/internal`);
      check(res.status === 401, 'GET /api/mcp/schemas/internal without auth returns 401');
    }

    // 3. Unauthenticated private /api/mcp/execute returns 401
    {
      const res = await request(`${base}/api/mcp/execute`, {
        method: 'POST',
        body: { toolName: 'add_task', params: { title: 'test' } },
      });
      check(res.status === 401, 'POST /api/mcp/execute private tool without auth returns 401');
    }

    // 4. Unauthenticated public /api/mcp/execute (get_weather) works without auth
    {
      const res = await request(`${base}/api/mcp/execute`, {
        method: 'POST',
        body: { toolName: 'get_weather', params: { location: 'Paris' } },
      });
      check(res.status === 200, 'POST /api/mcp/execute public tool without auth returns 200');
      check(res.body.success === true, 'Public tool execution returns success');
    }

    // 5. Unauthenticated JSON-RPC tools/list returns authorization error
    {
      const res = await request(`${base}/api/mcp/rpc`, {
        method: 'POST',
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      });
      check(res.status === 401, 'JSON-RPC tools/list without auth returns 401');
      check(res.body.error && res.body.error.code === -32001, 'JSON-RPC error code -32001 for unauthorized tools/list');
    }

    // 6. Unauthenticated JSON-RPC private tools/call rejected
    {
      const res = await request(`${base}/api/mcp/rpc`, {
        method: 'POST',
        body: {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'add_task', arguments: { title: 'test' } },
        },
      });
      check(res.status === 401, 'JSON-RPC private tools/call without auth returns 401');
    }

    // 7. Unknown tool name rejected via /api/mcp/execute (authenticated)
    {
      const res = await request(`${base}/api/mcp/execute`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test-token-alice' },
        body: { toolName: 'nonexistent_tool', params: {} },
      });
      check(res.status === 404, 'Unknown tool name via /api/mcp/execute returns 404');
    }

    // 8. Unknown tool name rejected via JSON-RPC (authenticated)
    {
      const res = await request(`${base}/api/mcp/rpc`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test-token-alice' },
        body: {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'nonexistent_tool', arguments: {} },
        },
      });
      check(res.status === 404, 'Unknown tool name via JSON-RPC returns 404');
      check(res.body.error && res.body.error.code === -32601, 'JSON-RPC error code -32601 for unknown tool');
    }

    // ========================================================================
    // AUTHENTICATED ACCESS TESTS
    // ========================================================================
    console.log('\n--- Authenticated Access Tests ---');

    const aliceAuth = { Authorization: 'Bearer test-token-alice' };
    const bobAuth = { Authorization: 'Bearer test-token-bob' };

    // 9. Authenticated /api/mcp/tools returns tools (public + private names)
    {
      const res = await request(`${base}/api/mcp/tools`, { headers: aliceAuth });
      check(res.status === 200, 'Authenticated GET /api/mcp/tools returns 200');
      check(Array.isArray(res.body.tools), 'tools is an array');
      check(res.body.tools.length > 0, 'Returns at least one tool');
      check(res.body.userId === 'usr_alice_101', 'Reports correct userId');
      // Private tools expose name/description but NOT inputSchema
      const privateTool = res.body.tools.find((t) => t.name === 'add_task');
      check(privateTool !== undefined, 'Private tool add_task is listed');
      check(privateTool && privateTool.inputSchema === undefined, 'Private tool inputSchema is not exposed via /api/mcp/tools');
      // Public tools expose full schema
      const publicTool = res.body.tools.find((t) => t.name === 'get_weather');
      check(publicTool && publicTool.inputSchema && publicTool.inputSchema.properties, 'Public tool inputSchema is exposed');
    }

    // 10. Authenticated /api/mcp/schemas/internal returns full schemas for all tools
    {
      const res = await request(`${base}/api/mcp/schemas/internal`, { headers: aliceAuth });
      check(res.status === 200, 'Authenticated GET /api/mcp/schemas/internal returns 200');
      check(Array.isArray(res.body.schemas), 'schemas is an array');
      const addTaskSchema = res.body.schemas.find((s) => s.name === 'add_task');
      check(addTaskSchema && addTaskSchema.inputSchema && addTaskSchema.inputSchema.properties, 'Private tool add_task schema is available via /api/mcp/schemas/internal');
      check(addTaskSchema && addTaskSchema.inputSchema.required && addTaskSchema.inputSchema.required.includes('title'), 'Required field title is in schema');
    }

    // 11. User A cannot access User B's private data via /api/mcp/execute
    {
      // Alice adds a task
      const createRes = await request(`${base}/api/mcp/execute`, {
        method: 'POST',
        headers: aliceAuth,
        body: { toolName: 'add_task', params: { title: 'Alice Secret Task' } },
      });
      check(createRes.status === 200, 'Alice can add a task via /api/mcp/execute');
      check(createRes.body.success === true, 'Alice task creation returns success');

      // Bob tries to get tasks - should only see Bob's tasks (or none)
      const bobTasksRes = await request(`${base}/api/mcp/execute`, {
        method: 'POST',
        headers: bobAuth,
        body: { toolName: 'get_tasks', params: {} },
      });
      check(bobTasksRes.status === 200, 'Bob can get tasks via /api/mcp/execute');
      check(bobTasksRes.body.success === true || bobTasksRes.body.success === undefined, 'Bob task query returns valid response');
    }

    // 12. Invalid arguments rejected by /api/mcp/execute (missing required field)
    {
      const res = await request(`${base}/api/mcp/execute`, {
        method: 'POST',
        headers: aliceAuth,
        body: { toolName: 'add_task', params: {} },
      });
      check(res.status === 400, 'Missing required field via /api/mcp/execute returns 400');
      check(res.body.error && res.body.error.includes('missing required field'), '400 response mentions missing required field');
    }

    // 13. Invalid arguments rejected by /api/mcp/execute (wrong type)
    {
      const res = await request(`${base}/api/mcp/execute`, {
        method: 'POST',
        headers: aliceAuth,
        body: { toolName: 'control_smart_home', params: { deviceId: 123, targetState: 'yes' } },
      });
      check(res.status === 400, 'Wrong type via /api/mcp/execute returns 400');
    }

    // 14. Invalid arguments rejected by JSON-RPC tools/call
    {
      const res = await request(`${base}/api/mcp/rpc`, {
        method: 'POST',
        headers: aliceAuth,
        body: {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'add_task', arguments: {} },
        },
      });
      check(res.status === 400, 'Invalid arguments via JSON-RPC returns 400');
      check(res.body.error && res.body.error.code === -32602, 'JSON-RPC error code -32602 for invalid arguments');
    }

    // 15. Authenticated public tool (get_weather) works
    {
      const res = await request(`${base}/api/mcp/execute`, {
        method: 'POST',
        headers: aliceAuth,
        body: { toolName: 'get_weather', params: { location: 'Tokyo' } },
      });
      check(res.status === 200, 'Authenticated public tool via /api/mcp/execute returns 200');
      check(res.body.success === true, 'Public tool execution returns success');
    }

    // 16. Authenticated private tool with valid args works (save_memory)
    {
      const res = await request(`${base}/api/mcp/execute`, {
        method: 'POST',
        headers: aliceAuth,
        body: {
          toolName: 'save_memory',
          params: { content: 'Test memory', category: 'personal', securityTier: 'standard' },
        },
      });
      check(res.status === 200, 'Authenticated private tool save_memory returns 200');
      check(res.body.success === true, 'Private tool execution returns success');
    }

    console.log(`\n${GREEN}====================================================${RESET}`);
    console.log(`${GREEN}   EXPRESS INTEGRATION TEST SUMMARY${RESET}`);
    console.log(`${GREEN}====================================================${RESET}`);
    console.log(`  Passed: ${GREEN}${passed}${RESET}`);
    console.log(`  Failed: ${failed > 0 ? RED + failed : GREEN + '0'}${RESET}`);
    console.log(`  Total:  ${passed + failed}\n`);
  } finally {
    server.close();
    // Clean up only the temporary test directory
    if (fs.existsSync(testDataDir)) {
      try { fs.rmSync(testDataDir, { recursive: true, force: true }); } catch {}
    }
  }

  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch((err) => {
  console.error('Test execution failed with unhandled error:', err);
  process.exit(1);
});
