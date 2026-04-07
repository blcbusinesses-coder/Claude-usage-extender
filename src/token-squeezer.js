'use strict';

/**
 * Token Squeezer — Phase 4
 *
 * Prunes verbose, redundant content from the messages array before it
 * is forwarded to Anthropic, reducing billable input tokens.
 *
 * What gets pruned:
 *   - Tool result blocks containing long terminal/build/test output
 *   - Named regex patterns: passing tests, npm install, webpack builds, stack traces
 *   - Any single text blob exceeding `maxBlockLines` lines
 *   - Runs of 3+ blank lines collapsed to 2
 *
 * What is NEVER pruned:
 *   - The last `preserveTail` messages (model needs recent context verbatim)
 *   - Blocks shorter than 500 characters (not worth touching)
 *   - Non-text content blocks (images, documents)
 *
 * tool_result.content can be either a string OR an array of content blocks.
 * Both forms are handled correctly.
 */

const log = require('./logger');

const PRESERVE_TAIL  = 4;    // always keep the last N messages untouched
const MIN_PROC_CHARS = 500;  // don't bother processing short blocks

class TokenSqueezer {
  constructor(cfg = {}) {
    this.enabled       = cfg.enabled !== false;
    this.maxBlockLines = cfg.maxLogLines ?? 50;
    this.marker        = cfg.truncationMarker ?? '[TRUNCATED: {n} lines of output]';

    // Compile regex patterns once at construction time
    this.patterns = (cfg.patterns ?? []).map(p => {
      try {
        return { ...p, re: new RegExp(p.regex, 'gm') };
      } catch (e) {
        log.warn('squeezer', `Invalid pattern regex "${p.regex}" — skipping`, { err: e.message });
        return null;
      }
    }).filter(Boolean);
  }

  // ── Public API ────────────────────────────────────────────────────────────

  squeeze(messages) {
    if (!this.enabled || !Array.isArray(messages) || messages.length === 0) {
      return messages;
    }

    const cutoff     = Math.max(0, messages.length - PRESERVE_TAIL);
    let   totalSaved = 0;

    const result = messages.map((msg, i) => {
      if (i >= cutoff) return msg; // preserve tail verbatim
      const [newMsg, saved] = this._squeezeMessage(msg);
      totalSaved += saved;
      return newMsg;
    });

    if (totalSaved > 0) {
      log.info('squeezer', `Pruned ~${(totalSaved / 1024).toFixed(1)} KB from context history`, {
        messages: messages.length,
        squeezing: cutoff,
      });
    }

    return result;
  }

  // ── Private ───────────────────────────────────────────────────────────────

  _squeezeMessage(msg) {
    if (!msg || typeof msg !== 'object') return [msg, 0];

    // Messages with array content (most Claude Code messages)
    if (Array.isArray(msg.content)) {
      let totalSaved  = 0;
      const newContent = msg.content.map(block => {
        const [squeezed, saved] = this._squeezeBlock(block);
        totalSaved += saved;
        return squeezed;
      });
      return [{ ...msg, content: newContent }, totalSaved];
    }

    // Messages with plain string content
    if (typeof msg.content === 'string') {
      const [squeezed, saved] = this._squeezeText(msg.content);
      return [{ ...msg, content: squeezed }, saved];
    }

    return [msg, 0];
  }

  /**
   * Dispatch to the right handler based on block type.
   * Handles all content block shapes Anthropic uses:
   *   text, tool_use, tool_result (string OR array content)
   */
  _squeezeBlock(block) {
    if (!block || typeof block !== 'object') return [block, 0];

    switch (block.type) {
      case 'text': {
        if (typeof block.text !== 'string') return [block, 0];
        const [squeezed, saved] = this._squeezeText(block.text);
        return saved > 0 ? [{ ...block, text: squeezed }, saved] : [block, 0];
      }

      case 'tool_result': {
        return this._squeezeToolResult(block);
      }

      // tool_use (assistant-side) and all others: leave untouched
      default:
        return [block, 0];
    }
  }

  /**
   * tool_result.content can be:
   *   (a) a plain string  — e.g. short bash output
   *   (b) an array of content blocks  — e.g. [{type:'text', text:'...'}, ...]
   */
  _squeezeToolResult(block) {
    // Form (a): string content
    if (typeof block.content === 'string') {
      const [squeezed, saved] = this._squeezeText(block.content);
      return saved > 0 ? [{ ...block, content: squeezed }, saved] : [block, 0];
    }

    // Form (b): array of content blocks
    if (Array.isArray(block.content)) {
      let totalSaved  = 0;
      const newContent = block.content.map(inner => {
        const [squeezed, saved] = this._squeezeBlock(inner);
        totalSaved += saved;
        return squeezed;
      });
      return totalSaved > 0
        ? [{ ...block, content: newContent }, totalSaved]
        : [block, 0];
    }

    return [block, 0];
  }

  /**
   * Core text pruning logic.
   * Returns [prunedText, charsSaved]
   */
  _squeezeText(text) {
    if (!text || text.length < MIN_PROC_CHARS) return [text, 0];

    const originalLength = text.length;
    let   result         = text;

    // 1. Named pattern truncation
    //    Each pattern targets a specific kind of noisy output.
    //    We reset lastIndex before each use since the regex has the 'g' flag.
    for (const { re, maxKeep = 5 } of this.patterns) {
      re.lastIndex = 0; // reset state for global regex
      result = result.replace(re, (match) => {
        const lines = match.split('\n').filter(l => l.length > 0);
        if (lines.length <= maxKeep) return match; // small enough — keep as-is
        const kept    = lines.slice(0, maxKeep).join('\n');
        const dropped = lines.length - maxKeep;
        return kept + '\n' + this._marker(dropped) + '\n';
      });
    }

    // 2. Hard cap on any single block that is still very long
    const lines = result.split('\n');
    if (lines.length > this.maxBlockLines * 2) {
      const kept    = lines.slice(0, this.maxBlockLines);
      const dropped = lines.length - this.maxBlockLines;
      result        = kept.join('\n') + '\n' + this._marker(dropped);
    }

    // 3. Collapse 3+ consecutive blank lines → 2
    result = result.replace(/\n{3,}/g, '\n\n');

    const saved = originalLength - result.length;
    return [result, Math.max(0, saved)];
  }

  _marker(n) {
    return this.marker.replace('{n}', n);
  }
}

module.exports = TokenSqueezer;
