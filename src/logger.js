'use strict';

const fs   = require('fs');
const path = require('path');

const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const MIN_LEVEL = LEVELS[process.env.LOG_LEVEL] ?? LEVELS.info;

const COLORS = {
  debug: '\x1b[36m', // cyan
  info:  '\x1b[32m', // green
  warn:  '\x1b[33m', // yellow
  error: '\x1b[31m', // red
  reset: '\x1b[0m',
};

// Ensure log directory exists lazily
let logStream = null;
function getLogStream(logFile) {
  if (!logStream && logFile) {
    const dir = path.dirname(logFile);
    fs.mkdirSync(dir, { recursive: true });
    logStream = fs.createWriteStream(logFile, { flags: 'a' });
  }
  return logStream;
}

function log(level, module, msg, meta = {}) {
  if (LEVELS[level] < MIN_LEVEL) return;

  const ts    = new Date().toISOString();
  const color = COLORS[level] ?? '';
  const badge = `[${level.toUpperCase().padEnd(5)}]`;
  const tag   = `[${module}]`;

  // Console — human-readable
  const metaStr = Object.keys(meta).length ? '  ' + JSON.stringify(meta) : '';
  console.log(`${color}${badge}${COLORS.reset} ${ts} ${tag} ${msg}${metaStr}`);

  // File — machine-readable JSONL
  const stream = getLogStream(process.env.STATS_LOG_FILE);
  if (stream) {
    stream.write(JSON.stringify({ ts, level, module, msg, ...meta }) + '\n');
  }
}

module.exports = {
  debug: (m, msg, meta) => log('debug', m, msg, meta),
  info:  (m, msg, meta) => log('info',  m, msg, meta),
  warn:  (m, msg, meta) => log('warn',  m, msg, meta),
  error: (m, msg, meta) => log('error', m, msg, meta),
};
