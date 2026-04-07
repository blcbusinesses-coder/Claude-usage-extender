#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# start.sh  —  Claude Usage Helper startup helper
#
# Run this script once per terminal session BEFORE launching Claude Code.
# It starts the proxy in the background, exports ANTHROPIC_BASE_URL, then
# drops you to a shell prompt ready to run `claude`.
#
# Usage:
#   source start.sh          ← exports env vars into current shell
#   bash start.sh            ← starts proxy + prints the export line to copy
# ─────────────────────────────────────────────────────────────────────────────

set -euo pipefail

PORT="${PORT:-3099}"
PROXY_LOG="logs/proxy.log"
PROXY_PID_FILE=".proxy.pid"

mkdir -p logs

# Kill any previous instance
if [ -f "$PROXY_PID_FILE" ]; then
  OLD_PID=$(cat "$PROXY_PID_FILE")
  if kill -0 "$OLD_PID" 2>/dev/null; then
    echo "[helper] Stopping previous proxy (PID $OLD_PID)..."
    kill "$OLD_PID" || true
    sleep 1
  fi
fi

echo "[helper] Starting proxy on port $PORT..."
PORT=$PORT node src/proxy.js >> "$PROXY_LOG" 2>&1 &
PROXY_PID=$!
echo $PROXY_PID > "$PROXY_PID_FILE"

# Wait for it to be ready
for i in {1..10}; do
  if curl -s "http://localhost:$PORT" > /dev/null 2>&1 || \
     nc -z 127.0.0.1 "$PORT" 2>/dev/null; then
    break
  fi
  sleep 0.5
done

export ANTHROPIC_BASE_URL="http://localhost:$PORT"
echo ""
echo "╔══════════════════════════════════════════════════════╗"
echo "║        Claude Usage Helper — ACTIVE                 ║"
echo "╠══════════════════════════════════════════════════════╣"
echo "║  Proxy PID : $PROXY_PID"
echo "║  Base URL  : $ANTHROPIC_BASE_URL"
echo "║  Log file  : $PROXY_LOG"
echo "╠══════════════════════════════════════════════════════╣"
echo "║  Run:  claude                                        ║"
echo "║  Stop: kill \$(cat .proxy.pid)                        ║"
echo "╚══════════════════════════════════════════════════════╝"
echo ""

# If sourced, ANTHROPIC_BASE_URL is already exported.
# If run as a subshell, print the line to copy-paste.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  echo "Copy and run this in your Claude terminal:"
  echo "  export ANTHROPIC_BASE_URL=http://localhost:$PORT"
fi
