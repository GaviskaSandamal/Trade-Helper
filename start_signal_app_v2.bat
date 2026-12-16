@echo off
title HL Open Pro v2 - 6-Coin Signal Scanner
cd /d "%~dp0signal-app-v2"
for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":3051 " ^| findstr "LISTENING"') do (
  taskkill /F /PID %%a >nul 2>&1
)
start "" http://localhost:3051
node server.js
pause
