@echo off
rem Registers the RedditGrab save-location helper with Firefox for this
rem Windows user only. No admin rights needed. Run it again if you move the
rem extension folder. uninstall.bat removes it.
setlocal
set "HERE=%~dp0"
where py >nul 2>nul || where python >nul 2>nul || (
  echo Python 3 was not found. Install it from https://www.python.org/downloads/windows/ and run this again.
  pause
  exit /b 1
)
reg add "HKCU\Software\Mozilla\NativeMessagingHosts\redditgrab_mover" /ve /t REG_SZ /d "%HERE%redditgrab_mover.json" /f >nul
if errorlevel 1 (
  echo Could not write the registry key.
  pause
  exit /b 1
)
echo Installed. Firefox will find the helper at:
echo   %HERE%redditgrab_mover.json
echo Reload the extension, then press "Test" next to "Save to folder".
pause
