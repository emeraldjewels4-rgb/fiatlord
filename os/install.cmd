@echo off
setlocal
set "SCRIPT=%~dp0install.py"

where py >nul 2>nul
if errorlevel 1 goto try_python
py -3 "%SCRIPT%" %*
exit /b %ERRORLEVEL%

:try_python
where python >nul 2>nul
if errorlevel 1 goto try_python3
python "%SCRIPT%" %*
exit /b %ERRORLEVEL%

:try_python3
where python3 >nul 2>nul
if errorlevel 1 goto missing
python3 "%SCRIPT%" %*
exit /b %ERRORLEVEL%

:missing
echo ByteOS installer needs Python 3.10 or newer.
echo Install Python from https://www.python.org/downloads/ and run this file again. 1>&2
exit /b 1
