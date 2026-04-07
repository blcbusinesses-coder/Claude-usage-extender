'use strict';

/**
 * Stats — Phase 5
 *
 * Tracks session-level counters and periodically logs a human-readable summary.
 * Writes machine-readable JSONL events to logs/stats.jsonl when configured.
 *
 * Tracked metrics:
 *   - Total requests forwarded
 *   - Total bytes before / after squeezing (and % saved)
 *   - Cache breakpoints injected (cumulative)
 *   - Upstream error count
 *   - Heartbeat pings sent (via external call from Heartbeat module)
 */

const fs   = require('fs');
const path = require('path');
const log  = require('./logger');

class Stats {
  constructor(cfg = {}) {
    this.enabled          = cfg.enabled !== false;
    this.summaryIntervalMs = cfg.summaryIntervalMs ?? 300_000; // 5 minutes

    this._session = {
      requests:          0,
      responses:         0,
      totalBytesBefore:  0,
      totalBytesAfter:   0,
      totalBytesSaved:   0,
      cacheBreakpoints:  0,
      heartbeatsSent:    0,
      upstreamErrors:    0,
      startedAt:         new Date().toISOString(),
    };

    this._logStream = null;
    this._initLogStream(cfg.logFile);

    if (this.enabled) {
      const t = setInterval(() => this._printSummary(), this.summaryIntervalMs);
      if (t.unref) t.unref();
    }
  }

  // ── Public API ────────────────────────────────────────────────────────────

  record({ type, model, bytesBefore, bytesAfter, status, bytes, cacheBreakpoints } = {}) {
    if (!this.enabled) return;

    if (type === 'request') {
      this._session.requests++;
      this._session.totalBytesBefore += bytesBefore ?? 0;
      this._session.totalBytesAfter  += bytesAfter  ?? 0;
      this._session.totalBytesSaved  += Math.max(0, (bytesBefore ?? 0) - (bytesAfter ?? 0));
      if (cacheBreakpoints) this._session.cacheBreakpoints += cacheBreakpoints;
      this._writeJsonl({ ts: new Date().toISOString(), type, model, bytesBefore, bytesAfter });
    } else if (type === 'response') {
      this._session.responses++;
      if (status >= 400) this._session.upstreamErrors++;
      this._writeJsonl({ ts: new Date().toISOString(), type, status, bytes });
    } else if (type === 'heartbeat') {
      this._session.heartbeatsSent++;
    }
  }

  flush() {
    this._printSummary();
    if (this._logStream) this._logStream.end();
  }

  // ── Private ───────────────────────────────────────────────────────────────

  _initLogStream(logFile) {
    if (!logFile || !this.enabled) return;
    try {
      const dir = path.dirname(logFile);
      fs.mkdirSync(dir, { recursive: true });
      this._logStream = fs.createWriteStream(logFile, { flags: 'a' });
    } catch (err) {
      log.warn('stats', `Could not open log file: ${err.message}`);
    }
  }

  _writeJsonl(event) {
    if (this._logStream?.writable) {
      this._logStream.write(JSON.stringify(event) + '\n');
    }
  }

  _printSummary() {
    const s = this._session;
    if (s.requests === 0) return; // nothing to report yet

    const savePct = s.totalBytesBefore > 0
      ? ((s.totalBytesSaved / s.totalBytesBefore) * 100).toFixed(1)
      : '0.0';

    const kb = (n) => `${(n / 1024).toFixed(1)} KB`;

    log.info('stats', '─── Session Summary ─────────────────────────────');
    log.info('stats', `  Requests forwarded  : ${s.requests}`);
    log.info('stats', `  Upstream errors     : ${s.upstreamErrors}`);
    log.info('stats', `  Bytes in (before)   : ${kb(s.totalBytesBefore)}`);
    log.info('stats', `  Bytes in (after)    : ${kb(s.totalBytesAfter)}`);
    log.info('stats', `  Context pruned      : ${kb(s.totalBytesSaved)} (${savePct}%)`);
    log.info('stats', `  Heartbeat pings     : ${s.heartbeatsSent}`);
    log.info('stats', '─────────────────────────────────────────────────');
  }
}

module.exports = Stats;
