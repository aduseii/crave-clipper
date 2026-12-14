@echo off
setlocal
set "DEST=%LOCALAPPDATA%\CraveClipper"
echo Installing Crave Clipper...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -like '*CraveClipper.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1
if not exist "%DEST%" mkdir "%DEST%"
copy /y "%~dp0CraveClipper.ps1" "%DEST%\CraveClipper.ps1" >nul
copy /y "%~dp0Uninstall.bat" "%DEST%\Uninstall.bat" >nul
powershell -NoProfile -ExecutionPolicy Bypass -Command "Unblock-File -LiteralPath '%DEST%\CraveClipper.ps1'"
start "" powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "%DEST%\CraveClipper.ps1"
echo.
echo Done. Crave Clipper is starting (look in the tray, bottom-right) and will open in your browser.
echo The first time, it downloads yt-dlp, FFmpeg and Deno (about 200 MB). Give it a few minutes.
echo It's also in the Start menu as Crave Clipper, and at http://localhost:8765
pause
