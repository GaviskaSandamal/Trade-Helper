@echo off
setlocal
cd /d "%~dp0"

if not exist "backups" mkdir "backups"

for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyy-MM-dd_HH-mm-ss"') do set "TS=%%i"
set "OUT=backups\signal-app-v2-backup-%TS%.zip"

echo Creating backup: %OUT%
powershell -NoProfile -Command "Compress-Archive -Path 'signal-app-v2\logs','signal-app-v2\js','signal-app-v2\mt5','signal-app-v2\server.js','signal-app-v2\index.html' -DestinationPath '%OUT%' -Force"

if %errorlevel% equ 0 (
  echo Backup complete: %OUT%
) else (
  echo Backup failed!
  exit /b 1
)
pause
