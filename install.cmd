@echo off
rem Double-click this file to install. It checks what is needed, then runs the setup wizard.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 24 or newer is needed: https://nodejs.org & pause & exit /b 1)
where docker >nul 2>nul || (echo Docker Desktop is needed: https://docs.docker.com/desktop/setup/install/windows-install/ & pause & exit /b 1)
call npm install --no-fund --no-audit || (echo npm install failed & pause & exit /b 1)
call npm run go
set "CODE=%errorlevel%"
pause
exit /b %CODE%
