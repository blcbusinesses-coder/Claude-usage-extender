#!/usr/bin/env node
'use strict';

/**
 * manual.js — sends a real HTTP request to the running proxy and
 * inspects what the proxy logs say about each transform phase.
 *
 * Does NOT require an Anthropic API key.
 * The proxy will forward the request and get a 401 back — that's expected.
 * What matters is what the proxy logs show BEFORE forwarding.
 *
 * Usage:
 *   node test/manual.js              # proxy on default port 3099
 *   node test/manual.js 3100         # custom port
 */

const http = require('http');

const PORT = parseInt(process.argv[2] ?? '3099', 10);

// ── Build a realistic payload ────────────────────────────────────────────────

// Large system prompt — should trigger cache injection (>4096 chars)
const systemPrompt = `You are a helpful coding assistant.

RULES:
${'- Follow best practices for the language in use.\n'.repeat(200)}
`.trim();

// Tool definitions — should also get cache_control
const tools = [
  {
    name: 'bash',
    description: 'Run a shell command. ' + 'This tool executes commands in a bash shell. '.repeat(40),
    input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  },
  {
    name: 'read_file',
    description: 'Read a file from disk. ' + 'Returns the full file contents as a string. '.repeat(40),
    input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
];

// Old tool result with verbose passing test output — 150 lines triggers hard cap (>100)
// Pattern prefix "PASS " (with space) also matches the named pattern
const verboseTestOutput = [
  ...Array.from({ length: 150 }, (_, i) => `PASS  src/components/Component${i}.test.tsx (${i + 1}ms)`),
  '',
  'Test Suites: 1 passed, 1 total',
  'Tests:       150 passed, 150 total',
].join('\n');

const messages = [
  // Turn 1 — old, should be squeezed
  {
    role: 'user',
    content: [
      { type: 'text', text: 'Run the tests' },
    ],
  },
  {
    role: 'assistant',
    content: [
      { type: 'tool_use', id: 'tu_1', name: 'bash', input: { command: 'npm test' } },
    ],
  },
  {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 'tu_1', content: verboseTestOutput },
    ],
  },
    // Turns 2–5 — filler to push the verbose tool_result out of the preserved tail
  { role: 'assistant', content: 'Tests are passing. Moving on.' },
  { role: 'user',      content: 'Now run the linter.' },
  {
    role: 'assistant',
    content: [
      { type: 'tool_use', id: 'tu_2', name: 'bash', input: { command: 'npm run lint' } },
    ],
  },
  {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'tu_2',
        // Array-form tool_result (tests the array-branch of the squeezer)
        content: [
          {
            type: 'text',
            text: Array.from({ length: 60 }, (_, i) =>
              `warning  ${i + 1}:1  'var' is not allowed  no-var`
            ).join('\n'),
          },
        ],
      },
    ],
  },
  // Last 4 — these are the preserved tail, never squeezed
  { role: 'assistant', content: 'I see several lint warnings to fix.' },
  { role: 'user',      content: 'Fix the first one.' },
  { role: 'assistant', content: 'Fixed. Checking the next.' },
  { role: 'user',      content: 'Great. Continue.' },
];

const payload = {
  model:      'claude-sonnet-4-6',
  max_tokens: 1024,
  system:     systemPrompt,
  tools,
  messages,
};

// ── Fire the request ─────────────────────────────────────────────────────────

const body = JSON.stringify(payload);

console.log('\n═══════════════════════════════════════════════');
console.log('  Claude Usage Helper — Manual Test');
console.log('═══════════════════════════════════════════════');
console.log(`  Target    : http://localhost:${PORT}/v1/messages`);
console.log(`  System    : ${systemPrompt.length} chars (expect cache injection)`);
console.log(`  Tools     : ${tools.length} definitions (expect cache injection)`);
console.log(`  Test output: ${verboseTestOutput.split('\n').length} lines (expect truncation)`);
console.log(`  Messages  : ${messages.length} total (last 4 preserved)`);
console.log('───────────────────────────────────────────────');
console.log('  Watch the PROXY terminal for transform logs.');
console.log('  A 401 response here is expected (no real API key).');
console.log('═══════════════════════════════════════════════\n');

const req = http.request(
  {
    hostname: '127.0.0.1',
    port:     PORT,
    path:     '/v1/messages',
    method:   'POST',
    headers:  {
      'content-type':      'application/json',
      'anthropic-version': '2023-06-01',
      'x-api-key':         'test-key-not-real',
      'content-length':    Buffer.byteLength(body),
    },
  },
  (res) => {
    let data = '';
    res.on('data', d => (data += d));
    res.on('end', () => {
      console.log(`HTTP ${res.statusCode} from proxy/upstream`);

      if (res.statusCode === 401) {
        console.log('\n  Expected 401 — proxy forwarded successfully.');
        console.log('  Check the proxy terminal for:');
        console.log('    [interceptor] Forwarding request  ...saved=...');
        console.log('    [cache]        Applied N cache breakpoint(s)');
        console.log('    [squeezer]     Pruned ~X KB from context history');
      } else if (res.statusCode === 200) {
        console.log('\n  200 OK — real API key was accepted!');
        try {
          const json = JSON.parse(data);
          const usage = json.usage ?? {};
          console.log('  Token usage:', JSON.stringify(usage, null, 2));
          if (usage.cache_read_input_tokens > 0) {
            console.log('\n  Cache HIT confirmed:', usage.cache_read_input_tokens, 'tokens read from cache');
          } else if (usage.cache_creation_input_tokens > 0) {
            console.log('\n  Cache WRITE — tokens stored:', usage.cache_creation_input_tokens);
            console.log('  Send another request within 5 min to see a cache hit.');
          }
        } catch { console.log('  (Could not parse response body)'); }
      } else {
        console.log('  Response body:', data.slice(0, 300));
      }
    });
  }
);

req.on('error', (err) => {
  if (err.code === 'ECONNREFUSED') {
    console.error(`\n  ERROR: Nothing is listening on port ${PORT}.`);
    console.error('  Start the proxy first:  npm start\n');
  } else {
    console.error('  Request error:', err.message);
  }
});

req.write(body);
req.end();
