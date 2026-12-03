@echo off
rem Runs the bridge and restarts it if it ever stops. Output goes to bridge.log.
cd /d "%~dp0"
:loop
echo %date% %time% Starting bridge >> bridge.log
node server.js >> bridge.log 2>&1
echo %date% %time% Bridge stopped, restarting in 10 seconds >> bridge.log
ping -n 11 127.0.0.1 >nul
goto loop
