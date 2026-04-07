'use strict';

/**
 * Cache Injector — Phase 2
 *
 * Injects  cache_control: { type: "ephemeral" }  into the largest static
 * blocks so Anthropic's prompt-cache stores them at a ~90% read discount.
 *
 * Anthropic cache rules (as of 2024):
 *  - Minimum cacheable block: 1024 tokens for Claude 3 / 3.7 models,
 *                              2048 tokens for Claude 3.5 models.
 *  - Maximum 4 cache breakpoints per request.
 *  - Cache TTL: 5 minutes (ephemeral). Heartbeat module keeps it alive.
 *
 * Injection order (most stable → least stable):
 *   1. System prompt  — never changes within a session
 *   2. Tool definitions — rarely change
 *   3. Early static user messages — CLAUDE.md context, project summaries
 */

const log = require('./logger');

const EPHEMERAL       = Object.freeze({ type: 'ephemeral' });
const MAX_BREAKPOINTS = 4;

// Token estimation: 1 token ≈ 4 UTF-8 characters (conservative for English/code mix)
const charsToTokens = (s) => Math.ceil((s?.length ?? 0) / 4);

// Minimum tokens per model family.
// If model string is unknown we use the higher threshold to be safe.
function minCacheTokens(model = '') {
  // Claude 3.5 family requires 2048 minimum; all others 1024.
  if (/3[-_.]?5/.test(model)) return 2048;
  return 1024;
}

class CacheInjector {
  constructor(cfg = {}) {
    this.enabled = cfg.enabled !== false;
    this.targets = new Set(cfg.targets ?? ['system', 'tools', 'messages']);
  }

  /**
   * @param {object} payload  - The full request JSON (mutated copy returned)
   * @param {string} model    - Model name from payload (used for threshold calc)
   */
  inject(payload, model) {
    if (!this.enabled || !payload) return payload;

    const minTokens = minCacheTokens(model ?? payload.model ?? '');
    const minChars  = minTokens * 4; // chars threshold

    // Claude Code CLI injects its own cache_control blocks before the request
    // reaches us. Count them first so we never exceed Anthropic's hard limit of 4.
    const alreadyTagged = this._countExisting(payload);
    const budget        = MAX_BREAKPOINTS - alreadyTagged;

    if (budget <= 0) {
      log.debug('cache', `Skipping — payload already has ${alreadyTagged} cache breakpoint(s)`);
      return payload;
    }

    const p  = { ...payload };
    let bp   = 0; // breakpoints WE add

    // 1. System prompt
    if (this.targets.has('system') && p.system && bp < budget) {
      const [injected, used] = this._injectSystem(p.system, minChars);
      p.system = injected;
      bp += used;
      if (used) log.debug('cache', 'Cached system prompt');
    }

    // 2. Tool definitions
    if (this.targets.has('tools') && Array.isArray(p.tools) && p.tools.length > 0 && bp < budget) {
      const [injected, used] = this._injectTools(p.tools, minChars);
      p.tools = injected;
      bp += used;
      if (used) log.debug('cache', `Cached ${p.tools.length} tool definitions`);
    }

    // 3. Early static user messages (CLAUDE.md / project context injected by CLI)
    if (this.targets.has('messages') && Array.isArray(p.messages) && bp < budget) {
      const [injected, used] = this._injectMessages(p.messages, budget - bp, minChars);
      p.messages = injected;
      bp += used;
      if (used) log.debug('cache', `Cached ${used} early message block(s)`);
    }

    if (bp > 0) {
      log.info('cache', `Applied ${bp} cache breakpoint(s) (min ${minTokens} tokens/block, ${alreadyTagged} already present)`);
    }

    return p;
  }

  /**
   * Count cache_control blocks already present in the payload
   * (injected by the Claude Code CLI before it reaches us).
   */
  _countExisting(payload) {
    let count = 0;

    // System blocks
    if (Array.isArray(payload.system)) {
      for (const b of payload.system) {
        if (b?.cache_control) count++;
      }
    }

    // Tool definitions
    if (Array.isArray(payload.tools)) {
      for (const t of payload.tools) {
        if (t?.cache_control) count++;
      }
    }

    // Message content blocks
    if (Array.isArray(payload.messages)) {
      for (const msg of payload.messages) {
        if (Array.isArray(msg.content)) {
          for (const b of msg.content) {
            if (b?.cache_control) count++;
          }
        }
      }
    }

    return count;
  }

  // ── Private ──────────────────────────────────────────────────────────────

  /**
   * Inject into system prompt.
   * system can be:
   *   - string  → wrap in [{type:'text', text, cache_control}]
   *   - array   → tag last text block that meets threshold
   *
   * Returns [mutated_system, breakpoints_used]
   */
  _injectSystem(system, minChars) {
    if (typeof system === 'string') {
      if (system.length < minChars) return [system, 0];
      return [[{ type: 'text', text: system, cache_control: EPHEMERAL }], 1];
    }

    if (!Array.isArray(system) || system.length === 0) return [system, 0];

    // Find the last text block large enough to cache
    // (work backwards so the breakpoint covers the whole system block)
    for (let i = system.length - 1; i >= 0; i--) {
      const block = system[i];
      if (block.type !== 'text') continue;
      if ((block.text?.length ?? 0) < minChars) continue;
      if (block.cache_control) return [system, 0]; // already tagged

      const copy = [...system];
      copy[i] = { ...block, cache_control: EPHEMERAL };
      return [copy, 1];
    }

    return [system, 0];
  }

  /**
   * Inject into the last tool definition.
   * The cache breakpoint after the last tool means all tool schemas are cached.
   *
   * Returns [mutated_tools, breakpoints_used]
   */
  _injectTools(tools, minChars) {
    if (!tools?.length) return [tools, 0];

    const last = tools[tools.length - 1];
    if (last.cache_control) return [tools, 0]; // already tagged

    // Check total tool payload size (tools are usually large enough together)
    const totalChars = tools.reduce((sum, t) => {
      const descLen = (t.description?.length ?? 0);
      const schemaLen = t.input_schema ? JSON.stringify(t.input_schema).length : 0;
      return sum + descLen + schemaLen;
    }, 0);

    if (totalChars < minChars) return [tools, 0];

    const copy = [...tools];
    copy[copy.length - 1] = { ...last, cache_control: EPHEMERAL };
    return [copy, 1];
  }

  /**
   * Inject into early large user-message text blocks.
   * These are typically CLAUDE.md content or project-context summaries
   * that the CLI prepends to the conversation on every turn.
   *
   * Only looks at the first third of the conversation (static context lives there).
   *
   * Returns [mutated_messages, breakpoints_used]
   *
   * Bug fix: the previous version referenced a stale `blocks` variable from the
   * outer loop iteration when applying the second injection — now we always
   * read from `copy[i].content` so mutations from earlier inner iterations are seen.
   */
  _injectMessages(messages, bpBudget, minChars) {
    if (bpBudget <= 0) return [messages, 0];

    const horizon = Math.ceil(messages.length / 3);
    const copy    = [...messages];
    let injected  = 0;

    for (let i = 0; i < horizon && injected < bpBudget; i++) {
      const msg = copy[i];
      if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;

      let msgMutated = false;
      // Always read content from copy[i] to see changes from previous inner iterations
      for (let j = 0; j < copy[i].content.length && injected < bpBudget; j++) {
        const block = copy[i].content[j];

        if (block.type !== 'text') continue;
        // Use 2× the block threshold for message context — we only want large blobs
        if ((block.text?.length ?? 0) < minChars * 2) continue;
        if (block.cache_control) continue;

        // Shallow-copy the message and content array before mutating
        if (!msgMutated) {
          copy[i]  = { ...copy[i], content: [...copy[i].content] };
          msgMutated = true;
        }
        copy[i].content[j] = { ...block, cache_control: EPHEMERAL };
        injected++;
        log.debug('cache', `Tagged message[${i}].content[${j}] for caching`);
      }
    }

    return [copy, injected];
  }
}

module.exports = CacheInjector;
