# ─────────────────────────────────────────────────────────────────────────────
# start.ps1  —  Claude Usage Helper  (PowerShell)
#
# Run this ONCE before launching Claude Code.
# It starts the proxy in a new window and exports ANTHROPIC_BASE_URL.
#
# Usage:
#   .\scripts\start.ps1               # default port 3099
#   .\scripts\start.ps1 -Port 3100    # custom port
#
# To also set the env-var in the current shell automatically:
#   . .\scripts\start.ps1             # note the leading dot (dot-source)
# ─────────────────────────────────────────────────────────────────────────────

param(
    [int]$Port = 3099
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Resolve project root (parent of /scripts)
$Root = Split-Path -Parent $PSScriptRoot

# ── Verify Node.js ────────────────────────────────────────────────────────────

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host ""
    Write-Host " ERROR: Node.js is not installed." -ForegroundColor Red
    Write-Host " Download it from: https://nodejs.org  (LTS version recommended)"
    Write-Host ""
    exit 1
}

$nodeVersion = & node --version 2>&1
$major = [int]($nodeVersion -replace 'v(\d+).*', '$1')
if ($major -lt 18) {
    Write-Host ""
    Write-Host " ERROR: Node.js $nodeVersion detected. Version 18+ is required." -ForegroundColor Red
    Write-Host " Download the latest LTS from: https://nodejs.org"
    Write-Host ""
    exit 1
}

# ── Install dependencies if needed ───────────────────────────────────────────

Push-Location $Root
try {
    if (-not (Test-Path "node_modules")) {
        Write-Host " Installing dependencies..." -ForegroundColor Cyan
        & npm install
        if ($LASTEXITCODE -ne 0) {
            Write-Host " ERROR: npm install failed." -ForegroundColor Red
            exit 1
        }
    }

    # ── Kill any existing proxy on the port ──────────────────────────────────

    $existing = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if ($existing) {
        $pid = $existing.OwningProcess
        Write-Host " Stopping previous proxy (PID $pid)..." -ForegroundColor Yellow
        Stop-Process -Id $pid -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 500
    }

    # ── Start proxy in new window ─────────────────────────────────────────────

    Write-Host ""
    Write-Host " Starting Claude Usage Helper on port $Port..." -ForegroundColor Cyan

    $env:PORT = $Port
    $proc = Start-Process `
        -FilePath "node" `
        -ArgumentList "src/proxy.js" `
        -WorkingDirectory $Root `
        -PassThru

    # Wait for the server to bind (up to 5 seconds)
    $ready = $false
    for ($i = 0; $i -lt 10; $i++) {
        Start-Sleep -Milliseconds 500
        try {
            $null = Invoke-WebRequest "http://localhost:$Port/__health" -TimeoutSec 1 -ErrorAction Stop
            $ready = $true
            break
        } catch { }
    }

    if (-not $ready) {
        Write-Host " WARNING: Proxy may still be starting. Check the process window." -ForegroundColor Yellow
    }

    # Export env-var so the current PowerShell session can use it right away
    $env:ANTHROPIC_BASE_URL = "http://localhost:$Port"

    Write-Host ""
    Write-Host " ╔══════════════════════════════════════════════════════╗" -ForegroundColor Green
    Write-Host " ║         Claude Usage Helper — ACTIVE                ║" -ForegroundColor Green
    Write-Host " ╠══════════════════════════════════════════════════════╣" -ForegroundColor Green
    Write-Host " ║  Proxy PID   : $($proc.Id)" -ForegroundColor Green
    Write-Host " ║  Base URL    : http://localhost:$Port" -ForegroundColor Green
    Write-Host " ╠══════════════════════════════════════════════════════╣" -ForegroundColor Green
    Write-Host " ║  ANTHROPIC_BASE_URL is now set in this session.     ║" -ForegroundColor Green
    Write-Host " ║  Run: claude                                         ║" -ForegroundColor Green
    Write-Host " ║                                                      ║" -ForegroundColor Green
    Write-Host " ║  To stop: Stop-Process -Id $($proc.Id)" -ForegroundColor Green
    Write-Host " ╚══════════════════════════════════════════════════════╝" -ForegroundColor Green
    Write-Host ""

    # If the script is dot-sourced, ANTHROPIC_BASE_URL persists in caller's scope.
    # If run normally (not dot-sourced), print the manual export line.
    if ($MyInvocation.InvocationName -ne '.') {
        Write-Host " NOTE: If ANTHROPIC_BASE_URL is not set in your Claude terminal, run:" -ForegroundColor Yellow
        Write-Host "   `$env:ANTHROPIC_BASE_URL = `"http://localhost:$Port`"" -ForegroundColor Yellow
        Write-Host ""
    }

} finally {
    Pop-Location
}
