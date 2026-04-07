@echo off
setlocal enabledelayedexpansion

:: ─────────────────────────────────────────────────────────────────────────────
:: start.bat  —  Claude Usage Helper  (Windows CMD)
::
:: Run this ONCE before launching Claude Code.
:: It starts the proxy in a new window and prints the env-var to set.
:: ─────────────────────────────────────────────────────────────────────────────

set PORT=3099
if not "%1"=="" set PORT=%1

:: Navigate to project root (one level up from /scripts)
cd /d "%~dp0.."

:: Verify Node.js is installed
where node >nul 2>nul
if errorlevel 1 (
    echo.
    echo  ERROR: Node.js is not installed.
    echo  Download it from: https://nodejs.org  ^(LTS version recommended^)
    echo.
    pause
    exit /b 1
)

:: Install dependencies if node_modules is missing
if not exist "node_modules" (
    echo  Installing dependencies...
    npm install
    if errorlevel 1 (
        echo  ERROR: npm install failed. Check your Node.js installation.
        pause
        exit /b 1
    )
)

:: Kill any existing proxy on this port
for /f "tokens=5" %%a in ('netstat -aon 2^>nul ^| findstr ":%PORT% "') do (
    taskkill /F /PID %%a >nul 2>nul
)

echo.
echo  Starting Claude Usage Helper on port %PORT%...
echo.

:: Start proxy in a new titled console window
start "Claude Usage Helper (port %PORT%)" cmd /k "node src/proxy.js"

:: Wait a moment for it to bind
timeout /t 2 /nobreak >nul

echo  ╔══════════════════════════════════════════════════════╗
echo  ║         Claude Usage Helper — ACTIVE                ║
echo  ╠══════════════════════════════════════════════════════╣
echo  ║  Proxy running on port %PORT%                           ║
echo  ╠══════════════════════════════════════════════════════╣
echo  ║  In your Claude Code terminal, run:                 ║
echo  ║                                                      ║
echo  ║    set ANTHROPIC_BASE_URL=http://localhost:%PORT%      ║
echo  ║    claude                                            ║
echo  ║                                                      ║
echo  ║  To stop: close the "Claude Usage Helper" window    ║
echo  ╚══════════════════════════════════════════════════════╝
echo.

endlocal
