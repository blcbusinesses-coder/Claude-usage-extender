# Claude Usage Helper

A local Node.js proxy that sits between **Claude Code** and the Anthropic API
and uses three techniques to dramatically reduce how often you hit usage limits:

| Phase | Technique | Effect |
|-------|-----------|--------|
| 1 | **Interception layer** | All Claude Code traffic routes through `localhost` so we can transform every request before it reaches Anthropic |
| 2 | **Prompt-cache injection** | Automatically adds `cache_control: ephemeral` to your system prompt, tool definitions, and large static blocks → 90 % read discount on those tokens |
| 3 | **Heartbeat keep-alive** | Sends a tiny no-op ping every 4 min to refresh the 5-min cache TTL, so your cache survives research gaps |
| 4 | **Token Squeezer** | Truncates verbose terminal output inside `tool_result` blocks (build logs, test runs, npm install output) with a short summary, reducing input tokens per turn |

---

## Requirements

- **Node.js 18 or later** — [nodejs.org](https://nodejs.org) (LTS recommended)
- An Anthropic API key (you're already using Claude Code, so you have one)
- Windows 10/11, macOS, or Linux

---

## Installation

```bash
# 1. Clone (or download and extract) this repository
git clone https://github.com/your-username/claude-usage-helper.git
cd claude-usage-helper

# 2. Install dependencies (zero runtime deps — only Node built-ins)
npm install

# 3. Start the proxy
npm start
```

That's it. Leave the proxy running in its own terminal window.

---

## Quick Start

### Windows — Command Prompt (CMD)

**Option A — automated (opens a new window):**
```cmd
scripts\start.bat
```

**Option B — manual:**
```cmd
:: Terminal 1 — keep this open
npm start

:: Terminal 2 — Claude Code session
set ANTHROPIC_BASE_URL=http://localhost:3099
claude
```

### Windows — PowerShell

**Option A — automated (sets the env-var in current session):**
```powershell
# Allow the script to run (one-time):
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned

# Start proxy and export the env-var automatically:
. .\scripts\start.ps1
claude
```

**Option B — manual:**
```powershell
# Terminal 1
npm start

# Terminal 2
$env:ANTHROPIC_BASE_URL = "http://localhost:3099"
claude
```

### macOS / Linux

```bash
# Terminal 1
npm start

# Terminal 2
export ANTHROPIC_BASE_URL=http://localhost:3099
claude
```

> **Important:** The `ANTHROPIC_BASE_URL` environment variable must be set in the
> **same terminal session** where you run `claude`. A new terminal will not
> inherit it unless you add it to your shell profile.

---

## Verifying it Works

Once the proxy is running and `ANTHROPIC_BASE_URL` is set, you can verify with:

```bash
# Should return {"status":"ok",...}
curl http://localhost:3099/__health
```

In the proxy terminal you'll see log lines like:
```
[INFO ] [interceptor] Forwarding request  model=claude-sonnet-4-6 messages=12 before=48.3KB after=31.1KB saved=17.2KB
[INFO ] [cache]        Applied 3 cache breakpoint(s) (min 1024 tokens/block)
[INFO ] [heartbeat]    Cache TTL refreshed  cache=hit(8432tok)
```

---

## Configuration

All settings are in `config/default.json`. The proxy picks up changes on restart.

### Proxy

| Key | Default | Description |
|-----|---------|-------------|
| `proxy.port` | `3099` | Local listening port |
| `proxy.targetHost` | `https://api.anthropic.com` | Upstream API host |

Override port without editing the file: `PORT=3100 npm start`

### Heartbeat

| Key | Default | Description |
|-----|---------|-------------|
| `heartbeat.enabled` | `true` | Toggle heartbeat on/off |
| `heartbeat.intervalMs` | `240000` | How often to ping (ms). Keep below 300000 (5 min TTL) |
| `heartbeat.maxIdleMs` | `600000` | Stop beating if no real request in this window (ms) |
| `heartbeat.model` | `claude-haiku-4-5-20251001` | Model for heartbeat pings (use cheapest) |

### Cache Injector

| Key | Default | Description |
|-----|---------|-------------|
| `cacheInjector.enabled` | `true` | Toggle cache injection on/off |
| `cacheInjector.targets` | `["system","tools","messages"]` | Which parts of the payload to tag |

The injector automatically uses the correct minimum-token threshold for the
model in each request (1024 tokens for Claude 3/3.7, 2048 for Claude 3.5).

### Token Squeezer

| Key | Default | Description |
|-----|---------|-------------|
| `tokenSqueezer.enabled` | `true` | Toggle pruning on/off |
| `tokenSqueezer.maxLogLines` | `50` | Hard cap on any single text block |
| `tokenSqueezer.truncationMarker` | `[TRUNCATED: {n} lines...]` | Replacement text |
| `tokenSqueezer.patterns` | *(see below)* | Named regex patterns |

#### Default Patterns

| Name | Targets | Lines kept |
|------|---------|------------|
| `passingTests` | Lines starting with PASS / ✓ / ok | 3 |
| `failingTestSuite` | Lines starting with FAIL / ✗ | 10 |
| `verboseBuild` | webpack / vite / tsc output | 5 |
| `npmInstall` | "added N packages" output | 2 |
| `stackTrace` | `at Function (file:line:col)` frames | 8 |
| `eslintWarnings` | ESLint warning lines | 5 |

Add your own patterns in `config/default.json`:
```json
{
  "name": "myPattern",
  "regex": "your regex here",
  "maxKeep": 5
}
```

---

## How Each Phase Works in Detail

### Phase 1 — Interception

Claude Code respects the `ANTHROPIC_BASE_URL` environment variable. Setting it
to `http://localhost:3099` makes the CLI route every request to our proxy.

The proxy:
- Buffers the JSON request body (max 10 MB)
- Runs the transform pipeline (Phases 2–4)
- Strips hop-by-hop headers that must not be forwarded
- Injects the `anthropic-beta: prompt-caching-2024-07-31` header (required for cache to work)
- Streams the response back to the CLI without buffering

### Phase 2 — Cache Injection

Anthropic's [prompt caching](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching)
stores content before a `cache_control` breakpoint for 5 minutes, then serves
subsequent requests at a **~90% token cost reduction**.

The injector places breakpoints in this order (up to 4 total, Anthropic's limit):
1. **System prompt** — always the same within a session
2. **Tool definitions** — 90+ tools in Claude Code, large and static
3. **Early user messages** — large CLAUDE.md / project context blocks

### Phase 3 — Heartbeat

The 5-minute TTL means a cache built in turn 1 expires before turn 2 if you
take a 6-minute research break. The heartbeat prevents this by re-sending the
cached system blocks every 4 minutes.

- Uses `claude-haiku` + `max_tokens: 1` — negligible cost
- Reads `cache_read_input_tokens` from the response to confirm cache hits
- Automatically stops after 10 minutes of user inactivity

### Phase 4 — Token Squeezer

Claude Code includes full tool results (bash output, file reads) in the
conversation history. After a few dozen tool calls, a large chunk of your
context is verbose terminal output. The squeezer:

- Leaves the **last 4 messages untouched** so the model has accurate recent context
- Truncates older verbose blocks with a summary marker
- Handles both string and array-form `tool_result` content

---

## Logs

```
logs/
└── stats.jsonl    # one JSON event per request/response (if enabled)
```

Set `LOG_LEVEL=debug` for verbose per-request tracing:
```
LOG_LEVEL=debug npm start
```

---

## Stopping the Proxy

- **CMD window**: close it or press `Ctrl+C`
- **PowerShell**: `Stop-Process -Id <PID shown at startup>`
- **macOS/Linux**: `Ctrl+C` in the proxy terminal

After stopping, Claude Code will fail until you either restart the proxy or
unset `ANTHROPIC_BASE_URL`:
```
# CMD
set ANTHROPIC_BASE_URL=

# PowerShell
Remove-Item Env:ANTHROPIC_BASE_URL

# bash
unset ANTHROPIC_BASE_URL
```

---

## Troubleshooting

### "Connection refused" when running `claude`

The proxy is not running or the port doesn't match. Check:
1. The proxy terminal shows `Proxy Active`
2. `ANTHROPIC_BASE_URL` matches the port in the proxy output
3. Run `curl http://localhost:3099/__health` — should return `{"status":"ok"}`

### Port already in use

```
PORT=3100 npm start
# and set ANTHROPIC_BASE_URL=http://localhost:3100
```

### PowerShell script blocked

```powershell
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
```

### Cache not hitting (heartbeat shows "miss")

This is normal for the first request of a session — the cache must be written
before it can be read. Subsequent requests should show `hit(NNNN tok)`.

If you consistently see misses, check:
- The model being used supports prompt caching (Claude 3+ does)
- Your system prompt / tool definitions exceed the minimum token threshold
  (1024 tokens for Claude 3/3.7, 2048 for Claude 3.5)

### Node.js version error

```
node --version   # must be v18.0.0 or later
```

Download LTS from [nodejs.org](https://nodejs.org).

---

## FAQ

**Does this send my code or conversations anywhere?**
No. The proxy runs entirely on `127.0.0.1` (localhost) and only forwards
traffic to `api.anthropic.com` — the same destination Claude Code uses without
the proxy. No third-party services are involved.

**Does it work with Claude Code's web UI?**
No. `ANTHROPIC_BASE_URL` only affects the CLI. The web UI at claude.ai routes
directly to Anthropic.

**Will this break anything?**
The proxy is transparent — all requests and responses pass through unchanged
except for the specific transformations documented above. The truncation markers
added by the Token Squeezer are visible to the model but are clearly labelled.

**Can I use this with other Anthropic API clients?**
Yes. Any client that respects `ANTHROPIC_BASE_URL` will benefit.

---

## License

MIT
