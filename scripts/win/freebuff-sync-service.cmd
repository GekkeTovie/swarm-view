@echo off
rem freebuff-sync live swarm bridge: hidden launcher with watchdog, portable per repo location.
setlocal
set "ROOT=%~dp0..\.."
for %%I in ("%ROOT%") do set "ROOT=%%~fI"
set "AGENTSDIR=%USERPROFILE%\.agents"
if not exist "%AGENTSDIR%" mkdir "%AGENTSDIR%"
set "LOG=%AGENTSDIR%\swarm-view-bridge.log"
set "STOP=%AGENTSDIR%\swarm-view-bridge.stop"
if exist "%STOP%" del /q "%STOP%" >nul 2>&1
cd /d "%ROOT%"
set "PYEXE=python"
if exist "%AGENTSDIR%\swarm-view-python.txt" set /p PYEXE=<"%AGENTSDIR%\swarm-view-python.txt"
if not defined PYEXE set "PYEXE=python"
if /I not "%PYEXE%"=="python" if not exist "%PYEXE%" (
  echo [%DATE% %TIME%] Python-pad niet gevonden: %PYEXE%. >>"%LOG%"
  exit /b 1
)
"%PYEXE%" "%ROOT%\scripts\freebuff-sync.py" --watchdog >>"%LOG%" 2>&1
