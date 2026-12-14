@echo off
setlocal
echo Removing Crave Clipper (your clips are kept)...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -like '*CraveClipper.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1
reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v CraveClipper /f >nul 2>&1
del /q "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Crave Clipper.lnk" >nul 2>&1
rmdir /s /q "%APPDATA%\CraveClipper" >nul 2>&1
cd /d "%TEMP%"
start "" cmd /c "timeout /t 2 >nul & rmdir /s /q "%LOCALAPPDATA%\CraveClipper""
echo Done. Your clips in Videos\Sitcom Crave Clips are still there.
pause
