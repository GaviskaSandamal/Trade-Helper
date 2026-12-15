@echo off
title HL Open Pro v2 - 6-Coin Signal Scanner
cd /d "%~dp0signal-app-v2"
start "" http://localhost:3051
node server.js
pause
