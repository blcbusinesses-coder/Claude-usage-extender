#!/usr/bin/env node
'use strict';

/**
 * smoke.js — offline unit tests for each transform module
 *
 * Runs without a network connection and without an API key.
 * Tests the core logic: cache injection, token squeezing, header handling.
 *
 * Usage:  node test/smoke.js
 *         npm test
 */

let passed = 0;
let failed = 0;

function assert(condition, label) {
  if (condition) {
    console.log(`  ✓  ${label}`);
    passed++;
  } else {
    console.error(`  ✗  ${label}`);
    failed++;
  }
}

// ── Token Squeezer ────────────────────────────────────────────────────────────

console.log('\nTokenSqueezer');

const TokenSqueezer = require('../src/token-squeezer');
const sq = new TokenSqueezer({
  enabled: true,
  maxLogLines: 10,
  truncationMarker: '[TRUNCATED: {n} lines]',
  patterns: [
    { name: 'passing', regex: 'PASS[^\n]*\n', maxKeep: 2 },
  ],
});

// Short text → untouched
{
  const msgs = [{ role: 'user', content: 'hi' }];
  const out  = sq.squeeze(msgs);
  assert(out[0].content === 'hi', 'Short content is not touched');
}

// String tool_result → truncated
{
  const bigOutput = Array.from({ length: 100 }, (_, i) => `PASS test_${i}`).join('\n') + '\n';
  const msgs = [
    { role: 'user', content: [{ type: 'tool_result', content: bigOutput }] },
    { role: 'user', content: 'next' }, // tail — preserved
    { role: 'user', content: 'next' },
    { role: 'user', content: 'next' },
    { role: 'user', content: 'next' },
  ];
  const out   = sq.squeeze(msgs);
  const block = out[0].content[0];
  assert(block.content.includes('[TRUNCATED:'), 'String tool_result is truncated');
  assert(!out[4].content.includes('[TRUNCATED:'), 'Tail message is preserved verbatim');
}

// Array tool_result → inner text block truncated
{
  const bigText = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
  const msgs = [
    {
      role: 'user',
      content: [{
        type: 'tool_result',
        content: [{ type: 'text', text: bigText }],
      }],
    },
    { role: 'user', content: 'a' },
    { role: 'user', content: 'b' },
    { role: 'user', content: 'c' },
    { role: 'user', content: 'd' },
  ];
  const out        = sq.squeeze(msgs);
  const innerBlock = out[0].content[0].content[0];
  assert(innerBlock.text.includes('[TRUNCATED:'), 'Array-form tool_result inner block is truncated');
}

// Tail is always preserved
{
  const bigText = Array.from({ length: 200 }, (_, i) => `x${i}`).join('\n');
  const tail    = { role: 'user', content: bigText };
  const msgs    = [
    { role: 'user', content: bigText }, // will be squeezed
    tail, tail, tail, tail,             // last 4 — preserved
  ];
  const out = sq.squeeze(msgs);
  assert(out[1].content === bigText, 'First tail message untouched');
  assert(out[4].content === bigText, 'Last tail message untouched');
}

// ── Cache Injector ────────────────────────────────────────────────────────────

console.log('\nCacheInjector');

const CacheInjector = require('../src/cache-injector');
const ci = new CacheInjector({ enabled: true, targets: ['system', 'tools', 'messages'] });

// System string → wrapped in array block with cache_control
{
  const sysText = 'x'.repeat(10000); // well above 4096-char threshold
  const payload = { model: 'claude-opus-4-6', system: sysText, messages: [], tools: [] };
  const out     = ci.inject(payload, 'claude-opus-4-6');
  assert(Array.isArray(out.system), 'String system is converted to block array');
  assert(out.system[0].cache_control?.type === 'ephemeral', 'System block has cache_control');
}

// System already array → last block tagged
{
  const block   = { type: 'text', text: 'z'.repeat(10000) };
  const payload = { model: 'claude-opus-4-6', system: [block], messages: [], tools: [] };
  const out     = ci.inject(payload, 'claude-opus-4-6');
  assert(out.system[0].cache_control?.type === 'ephemeral', 'Array system last block tagged');
}

// Already tagged → not double-tagged
{
  const block   = { type: 'text', text: 'z'.repeat(10000), cache_control: { type: 'ephemeral' } };
  const payload = { model: 'claude-sonnet-4-6', system: [block], messages: [], tools: [] };
  const out     = ci.inject(payload, 'claude-sonnet-4-6');
  assert(out.system.length === 1 && out.system[0].cache_control?.type === 'ephemeral',
    'Already-tagged system block is not double-tagged');
}

// Tools → last tool tagged
{
  const tools   = [{ name: 'bash', description: 'd'.repeat(5000) }];
  const payload = { model: 'claude-opus-4-6', system: 's', messages: [], tools };
  const out     = ci.inject(payload, 'claude-opus-4-6');
  assert(out.tools[out.tools.length - 1].cache_control?.type === 'ephemeral',
    'Last tool definition gets cache_control');
}

// Small block → not tagged (below min threshold)
{
  const payload = { model: 'claude-opus-4-6', system: 'tiny', messages: [], tools: [] };
  const out     = ci.inject(payload, 'claude-opus-4-6');
  assert(typeof out.system === 'string', 'Small system string left as string (not tagged)');
}

// _injectMessages bug: second injection should see first injection's changes
{
  const bigText = 'A'.repeat(12000); // 12000 chars >> 2× 4096
  const msgs    = [
    { role: 'user', content: [{ type: 'text', text: bigText }, { type: 'text', text: bigText }] },
  ];
  const payload = { model: 'claude-opus-4-6', system: 's', messages: msgs, tools: [] };
  const out     = ci.inject(payload, 'claude-opus-4-6');
  const blocks  = out.messages[0].content;
  // At least one block should be tagged (two might be if bp budget allows)
  assert(blocks.some(b => b.cache_control?.type === 'ephemeral'),
    '_injectMessages correctly tags large message blocks');
}

// ── Report ────────────────────────────────────────────────────────────────────

console.log(`\n${'─'.repeat(50)}`);
console.log(`  ${passed} passed, ${failed} failed`);
console.log('─'.repeat(50));

if (failed > 0) process.exit(1);
