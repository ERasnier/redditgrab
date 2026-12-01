@echo off
rem Started by Firefox. Runs the helper with whichever Python is installed.
where py >nul 2>nul
if %errorlevel%==0 (
  py -3 -u "%~dp0redditgrab_mover.py"
) else (
  python -u "%~dp0redditgrab_mover.py"
)
