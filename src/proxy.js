#!/usr/bin/env node
'use strict';

/**
 * Claude Usage Helper — proxy entry point
 *
 * Starts a local HTTP server. Point Claude Code at it by setting:
 *
 *   Windows CMD:        set ANTHROPIC_BASE_URL=http://localhost:3099
 *   PowerShell:         $env:ANTHROPIC_BASE_URL="http://localhost:3099"
 *   macOS / Linux:      export ANTHROPIC_BASE_URL=http://localhost:3099
 *
 * Then launch `claude` in the same terminal session.
 *
 * Environment overrides:
 *   PORT=3099        Override the listening port
 *   LOG_LEVEL=debug  Set log verbosity (debug | info | warn | error)
 */

const http        = require('http');
const path        = require('path');
const log         = require('./logger');
const Interceptor = require('./interceptor');
const Heartbeat   = require('./heartbeat');
const Stats       = require('./stats');

// ── Config ────────────────────────────────────────────────────────────────

const configPath = path.join(__dirname, '../config/default.json');
let config;
try {
  config = require(configPath);
} catch (err) {
  console.error(`[proxy] FATAL: Cannot load config from ${configPath}: ${err.message}`);
  process.exit(1);
}

// Port can be overridden by environment variable
const PORT = parseInt(process.env.PORT ?? config.proxy.port, 10);

if (isNaN(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`[proxy] FATAL: Invalid port "${process.env.PORT ?? config.proxy.port}"`);
  process.exit(1);
}

// Wire log file through env so logger can pick it up without a circular dependency
if (config.stats?.logFile) {
  process.env.STATS_LOG_FILE = path.resolve(__dirname, '..', config.stats.logFile);
}

// ── Bootstrap ─────────────────────────────────────────────────────────────

const stats = new Stats({
  ...config.stats,
  logFile: process.env.STATS_LOG_FILE,
});

const heartbeat = new Heartbeat(config.heartbeat);

const interceptor = new Interceptor({ config, heartbeat, stats });

// ── HTTP server ───────────────────────────────────────────────────────────

const server = http.createServer((req, res) => {
  // Built-in health-check endpoint — useful for verifying the proxy is up
  if (req.url === '/__health' || req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      status:  'ok',
      port:    PORT,
      uptime:  Math.round(process.uptime()),
      version: require('../package.json').version,
    }));
    return;
  }

  interceptor.handle(req, res);
});

// Increase the keep-alive timeout to accommodate Anthropic's long-running
// streaming responses (default Node.js timeout is 5 s which is too short).
server.keepAliveTimeout = 120_000;
server.headersTimeout   = 125_000;

server.listen(PORT, '127.0.0.1', () => {
  const divider = '═'.repeat(51);
  log.info('proxy', divider);
  log.info('proxy', '  Claude Usage Helper — Proxy Active');
  log.info('proxy', divider);
  log.info('proxy', `  Listening   : http://127.0.0.1:${PORT}`);
  log.info('proxy', `  Upstream    : ${config.proxy.targetHost}`);
  log.info('proxy', `  Heartbeat   : every ${config.heartbeat.intervalMs / 1000}s (idle-stop: ${config.heartbeat.maxIdleMs / 1000}s)`);
  log.info('proxy', `  Cache inject: ${config.cacheInjector.enabled ? 'ON' : 'OFF'}`);
  log.info('proxy', `  Token prune : ${config.tokenSqueezer.enabled ? 'ON' : 'OFF'}`);
  log.info('proxy', '─'.repeat(51));
  log.info('proxy', '  To use, run in your Claude Code terminal:');
  log.info('proxy', '');
  log.info('proxy', '  Windows CMD:');
  log.info('proxy', `    set ANTHROPIC_BASE_URL=http://localhost:${PORT}`);
  log.info('proxy', '');
  log.info('proxy', '  PowerShell:');
  log.info('proxy', `    $env:ANTHROPIC_BASE_URL="http://localhost:${PORT}"`);
  log.info('proxy', '');
  log.info('proxy', '  macOS / Linux:');
  log.info('proxy', `    export ANTHROPIC_BASE_URL=http://localhost:${PORT}`);
  log.info('proxy', '');
  log.info('proxy', '  Then: claude');
  log.info('proxy', divider);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    log.error('proxy', `Port ${PORT} is already in use.`);
    log.error('proxy', `Try: PORT=${PORT + 1} node src/proxy.js`);
  } else {
    log.error('proxy', `Server error: ${err.message}`);
  }
  process.exit(1);
});

// ── Graceful shutdown ─────────────────────────────────────────────────────

function shutdown(signal) {
  log.info('proxy', `${signal} received — shutting down gracefully…`);
  heartbeat.stop();
  server.close(() => {
    stats.flush();
    log.info('proxy', 'Goodbye.');
    process.exit(0);
  });
  // Force-exit if open connections stall shutdown for > 5 s
  setTimeout(() => {
    stats.flush();
    process.exit(0);
  }, 5_000).unref();
}

process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Surface uncaught errors rather than crashing silently
process.on('uncaughtException', (err) => {
  log.error('proxy', `Uncaught exception: ${err.message}`, { stack: err.stack });
});
process.on('unhandledRejection', (reason) => {
  log.error('proxy', `Unhandled rejection: ${reason}`);
});
