@echo off
title HL Open Pro - Live Signal App
cd /d "%~dp0signal-app"
start "" http://localhost:3050
node server.js
pause
