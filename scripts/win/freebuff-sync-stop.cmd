@echo off
rem Stop the freebuff-sync bridge and its watchdog.
setlocal
set "AGENTSDIR=%USERPROFILE%\.agents"
if not exist "%AGENTSDIR%" mkdir "%AGENTSDIR%"
set "STOP=%AGENTSDIR%\swarm-view-bridge.stop"
echo stop>"%STOP%"
powershell.exe -NoProfile -Command "$ErrorActionPreference='SilentlyContinue'; for ($i=0; $i -lt 3; $i++) { Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'python*' -and $_.CommandLine -like '*freebuff-sync.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; Start-Sleep -Milliseconds 300 }"
del /q "%STOP%" >nul 2>&1
echo freebuff-sync is gestopt.
