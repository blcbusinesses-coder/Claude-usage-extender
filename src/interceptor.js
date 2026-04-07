'use strict';

/**
 * Interceptor — Phase 1
 *
 * Transform pipeline for every /v1/messages request:
 *   1. Buffer request body
 *   2. Parse JSON
 *   3. TokenSqueezer  → prune verbose tool-result / log output
 *   4. CacheInjector  → add cache_control breakpoints
 *   5. Inject anthropic-beta header so cache_control is honoured
 *   6. Forward mutated payload upstream, stream response back
 *   7. Feed session metadata to Heartbeat
 *   8. Feed byte-savings to Stats
 *
 * All other paths (e.g. /v1/models) are transparently proxied.
 */

const https         = require('https');
const http          = require('http');
const log           = require('./logger');
const TokenSqueezer = require('./token-squeezer');
const CacheInjector = require('./cache-injector');

// Headers that must NOT be forwarded to the upstream server.
// Hop-by-hop headers are connection-specific and are illegal to forward.
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

// Maximum request body size we will buffer (10 MB).
// Requests above this are passed through unmodified to avoid OOM.
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

// Anthropic requires this beta flag for prompt caching to be active.
const CACHE_BETA_HEADER = 'prompt-caching-2024-07-31';

class Interceptor {
  constructor({ config, heartbeat, stats }) {
    this.squeezer  = new TokenSqueezer(config.tokenSqueezer);
    this.injector  = new CacheInjector(config.cacheInjector);
    this.heartbeat = heartbeat;
    this.stats     = stats;
    this.target    = config.proxy.targetHost; // https://api.anthropic.com
    this._targetUrl = new URL(config.proxy.targetHost);
  }

  // ── Public handler (used by http.createServer) ───────────────────────────

  handle(req, res) {
    if (!req.url.startsWith('/v1/messages')) {
      return this._passthrough(req, res);
    }

    // Guard: if content-length exceeds limit, pass through unmodified
    const contentLength = parseInt(req.headers['content-length'] ?? '0', 10);
    if (contentLength > MAX_BUFFER_BYTES) {
      log.warn('interceptor', `Request body too large (${contentLength} bytes) — passing through`);
      return this._passthrough(req, res);
    }

    const chunks = [];
    let bytesReceived = 0;

    req.on('data', chunk => {
      bytesReceived += chunk.length;
      if (bytesReceived > MAX_BUFFER_BYTES) {
        // Body exceeded limit mid-stream — abort and passthrough isn't possible
        // at this point; send an error.
        log.error('interceptor', 'Request body exceeded buffer limit mid-stream');
        res.writeHead(413);
        res.end('Request body too large for proxy to transform');
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      this._processRequest(req, res, Buffer.concat(chunks));
    });

    req.on('error', err => {
      log.error('interceptor', 'Request read error', { err: err.message });
      if (!res.headersSent) {
        res.writeHead(502);
        res.end('Proxy read error');
      }
    });
  }

  // ── Private ──────────────────────────────────────────────────────────────

  _processRequest(req, res, rawBody) {
    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      log.warn('interceptor', 'Non-JSON body — forwarding unmodified');
      return this._forward(req, res, rawBody);
    }

    const bytesBefore = rawBody.length;

    // Transform pipeline
    payload.messages = this.squeezer.squeeze(payload.messages);
    payload          = this.injector.inject(payload, payload.model);

    const mutatedBody = Buffer.from(JSON.stringify(payload), 'utf8');
    const bytesAfter  = mutatedBody.length;
    const saved       = bytesBefore - bytesAfter;

    log.info('interceptor', 'Forwarding request', {
      model:    payload.model,
      messages: payload.messages?.length,
      before:   `${(bytesBefore / 1024).toFixed(1)}KB`,
      after:    `${(bytesAfter  / 1024).toFixed(1)}KB`,
      saved:    `${(saved / 1024).toFixed(1)}KB`,
    });

    // Feed heartbeat so it knows the current session's system blocks
    const apiKey = this._extractApiKey(req);
    if (apiKey && payload.system) {
      this.heartbeat.update({ apiKey, systemBlocks: payload.system, model: payload.model });
    }

    this.stats.record({ type: 'request', model: payload.model, bytesBefore, bytesAfter });

    this._forward(req, res, mutatedBody);
  }

  _forward(req, res, body) {
    const { hostname, protocol } = this._targetUrl;
    const isHttps = protocol === 'https:';
    const lib     = isHttps ? https : http;
    const port    = this._targetUrl.port || (isHttps ? 443 : 80);

    // Build clean headers: strip hop-by-hop, set correct host + content-length,
    // and inject the prompt-caching beta flag if not already present.
    const headers = this._buildForwardHeaders(req.headers, body.length);

    const proxyReq = lib.request(
      { hostname, port, path: req.url, method: req.method, headers },
      (proxyRes) => {
        // If client disconnected while waiting, abort upstream
        if (res.destroyed) {
          proxyRes.destroy();
          return;
        }

        res.writeHead(proxyRes.statusCode, proxyRes.headers);

        let responseBytes = 0;
        proxyRes.on('data', chunk => {
          responseBytes += chunk.length;
          // res.write() can return false when the write buffer is full (backpressure).
          // For SSE streams this is rarely an issue, but handle it correctly.
          if (!res.write(chunk)) {
            proxyRes.pause();
            res.once('drain', () => proxyRes.resume());
          }
        });

        proxyRes.on('end', () => {
          res.end();
          log.debug('interceptor', 'Response complete', {
            status: proxyRes.statusCode,
            bytes: responseBytes,
          });
          this.stats.record({ type: 'response', status: proxyRes.statusCode, bytes: responseBytes });
        });

        proxyRes.on('error', err => {
          log.error('interceptor', 'Upstream response error', { err: err.message });
          res.destroy();
        });
      }
    );

    proxyReq.on('error', err => {
      log.error('interceptor', 'Upstream request failed', { err: err.message });
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end(`Proxy upstream error: ${err.message}`);
      } else {
        res.destroy();
      }
    });

    // Handle client disconnect — abort upstream request to avoid orphaned connections
    res.on('close', () => {
      if (!res.writableEnded) {
        log.debug('interceptor', 'Client disconnected — aborting upstream request');
        proxyReq.destroy();
      }
    });

    proxyReq.write(body);
    proxyReq.end();
  }

  // Transparent passthrough for routes we don't intercept
  _passthrough(req, res) {
    const { hostname, protocol } = this._targetUrl;
    const isHttps = protocol === 'https:';
    const lib     = isHttps ? https : http;
    const port    = this._targetUrl.port || (isHttps ? 443 : 80);

    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
    }
    headers['host'] = hostname;

    const proxyReq = lib.request(
      { hostname, port, path: req.url, method: req.method, headers },
      proxyRes => {
        res.writeHead(proxyRes.statusCode, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );

    proxyReq.on('error', err => {
      log.error('interceptor', 'Passthrough error', { err: err.message });
      if (!res.headersSent) { res.writeHead(502); }
      res.end();
    });

    res.on('close', () => { if (!res.writableEnded) proxyReq.destroy(); });
    req.pipe(proxyReq);
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  _buildForwardHeaders(incoming, bodyLength) {
    const out = {};

    for (const [k, v] of Object.entries(incoming)) {
      if (!HOP_BY_HOP.has(k.toLowerCase())) {
        out[k] = v;
      }
    }

    // Correct host and content-length for the new body
    out['host']           = this._targetUrl.hostname;
    out['content-length'] = bodyLength;

    // Inject prompt-caching beta header.
    // The CLI may already include it; if so, merge rather than duplicate.
    const existing = out['anthropic-beta'] ?? '';
    if (!existing.includes(CACHE_BETA_HEADER)) {
      out['anthropic-beta'] = existing
        ? `${existing},${CACHE_BETA_HEADER}`
        : CACHE_BETA_HEADER;
    }

    return out;
  }

  _extractApiKey(req) {
    return (
      req.headers['x-api-key'] ??
      req.headers['authorization']?.replace(/^Bearer\s+/i, '') ??
      null
    );
  }
}

module.exports = Interceptor;
