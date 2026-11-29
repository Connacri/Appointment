@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-With-Temp-Fallback.ps1" %*
set "INSTALL_EXIT=%ERRORLEVEL%"
if not "%INSTALL_EXIT%"=="0" (
  echo.
  echo Appointment PMS installation failed with exit code %INSTALL_EXIT%.
  pause
)
exit /b %INSTALL_EXIT%
