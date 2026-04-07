'use strict';

/**
 * Heartbeat — Phase 3
 *
 * Sends a minimal no-op request to Anthropic every N minutes to keep
 * the prompt-cache TTL alive between user turns.
 *
 * Anthropic's ephemeral cache expires 5 minutes after last use. During a
 * research gap (user reading docs, running tests) the cache would expire and
 * the next turn would re-pay full input cost. The heartbeat prevents that.
 *
 * Smart idle detection:
 *   - Tracks the timestamp of the last real user request.
 *   - If there has been no activity for > maxIdleMs (default 10 min),
 *     heartbeats are suspended — no point keeping a cache warm the user
 *     isn't coming back to soon.
 *   - Heartbeats resume automatically on the next real request.
 *
 * The heartbeat uses the cheapest available model (Haiku) and requests
 * max_tokens: 1 to minimise cost. The response is discarded.
 */

const https = require('https');
const log   = require('./logger');

const NOOP_PROMPT = 'reply: ok';

class Heartbeat {
  constructor(cfg = {}) {
    this.enabled      = cfg.enabled !== false;
    this.intervalMs   = cfg.intervalMs   ?? 240_000;  // 4 minutes
    this.maxIdleMs    = cfg.maxIdleMs    ?? 600_000;  // 10 minutes
    this.model        = cfg.model        ?? 'claude-haiku-4-5-20251001';

    this._apiKey        = null;
    this._systemBlocks  = null;  // most-recent cached system blocks (with cache_control)
    this._lastActivityAt = null; // timestamp of last real request
    this._timer         = null;
  }

  /**
   * Called by Interceptor after each real /v1/messages request.
   * Provides the API key and the (already cache-tagged) system blocks so the
   * heartbeat can re-send them with identical cache_control annotations.
   */
  update({ apiKey, systemBlocks, model }) {
    this._apiKey        = apiKey;
    this._systemBlocks  = systemBlocks;
    this._lastActivityAt = Date.now();

    // Optionally switch to the same model family for the heartbeat
    // (keeps the cache key consistent — same model = same cache)
    // Always prefer haiku to keep cost near zero.
    if (model && !this.model) this.model = model;

    if (!this._timer && this.enabled) {
      this._startTimer();
    }
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
      log.info('heartbeat', 'Stopped');
    }
  }

  // ── Private ──────────────────────────────────────────────────────────────

  _startTimer() {
    log.info('heartbeat', `Started — interval ${this.intervalMs / 1000}s, idle-stop after ${this.maxIdleMs / 1000}s`);
    this._timer = setInterval(() => this._beat(), this.intervalMs);
    // Unref: the heartbeat timer should not keep the process alive on its own.
    if (this._timer.unref) this._timer.unref();
  }

  async _beat() {
    if (!this._apiKey || !this._systemBlocks) return;

    // Skip if user has been idle too long — cache is already expired or nearly so
    const idleMs = Date.now() - (this._lastActivityAt ?? 0);
    if (idleMs > this.maxIdleMs) {
      log.debug('heartbeat', `Skipping beat — idle for ${Math.round(idleMs / 1000)}s`);
      return;
    }

    const body = JSON.stringify({
      model:      this.model,
      max_tokens: 1,
      system:     this._systemBlocks, // same blocks with cache_control → cache HIT
      messages:   [{ role: 'user', content: NOOP_PROMPT }],
    });

    log.debug('heartbeat', `Sending keep-alive ping (idle: ${Math.round(idleMs / 1000)}s)`);

    try {
      const { status, cacheStatus } = await this._post(body);
      if (status >= 400) {
        log.warn('heartbeat', `Ping returned HTTP ${status}`);
      } else {
        log.info('heartbeat', `Cache TTL refreshed`, { cache: cacheStatus });
      }
    } catch (err) {
      log.warn('heartbeat', 'Ping failed', { err: err.message });
    }
  }

  _post(body) {
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: 'api.anthropic.com',
          path:     '/v1/messages',
          method:   'POST',
          headers:  {
            'content-type':      'application/json',
            'anthropic-version': '2023-06-01',
            'anthropic-beta':    'prompt-caching-2024-07-31',
            'x-api-key':         this._apiKey,
            'content-length':    Buffer.byteLength(body),
          },
        },
        (res) => {
          let data = '';
          res.on('data', d => (data += d));
          res.on('end', () => {
            // Try to extract cache_read_input_tokens from response for logging
            let cacheStatus = 'unknown';
            try {
              const json = JSON.parse(data);
              const usage = json.usage ?? {};
              const hit   = usage.cache_read_input_tokens ?? 0;
              const write = usage.cache_creation_input_tokens ?? 0;
              cacheStatus = hit > 0 ? `hit(${hit}tok)` : write > 0 ? `write(${write}tok)` : 'miss';
            } catch { /* ignore parse errors on heartbeat responses */ }
            resolve({ status: res.statusCode, cacheStatus });
          });
        }
      );

      req.setTimeout(15_000, () => {
        req.destroy(new Error('Heartbeat request timed out'));
      });

      req.on('error', reject);
      req.write(body);
      req.end();
    });
  }
}

module.exports = Heartbeat;
