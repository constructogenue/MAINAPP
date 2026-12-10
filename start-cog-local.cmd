@echo off
cd /d "%~dp0"
set "COG_LOCAL_REVIEW=1"
set "API_URL=http://127.0.0.1:4100"
set "NEXT_PUBLIC_API_URL=%API_URL%"
set "WEB_SERVER_KEY=web_server_local_dev"
curl.exe -fsS --max-time 10 "%API_URL%/readyz" >nul 2>&1
if errorlevel 1 powershell.exe -NoProfile -Command "Start-Process node.exe -WindowStyle Hidden -ArgumentList '--env-file=../cog-seed.env','services/host/dist/index.js'"
set "COG_WEB_LOG=%~dp0cog-local-web.log"
set "COG_ATTEMPTS=0"
echo COG sign-in: http://127.0.0.1:3000/sign-in
echo Startup log: "%COG_WEB_LOG%"
echo Keep this window open while using COG.

:start_web
set /a COG_ATTEMPTS+=1 >nul
echo Starting COG ^(attempt %COG_ATTEMPTS% of 3^)...
>>"%COG_WEB_LOG%" echo [%DATE% %TIME%] Starting COG web, attempt %COG_ATTEMPTS%.
node.exe "apps/web/node_modules/next/dist/bin/next" dev "apps/web" --turbo --hostname 127.0.0.1 --port 3000 >>"%COG_WEB_LOG%" 2>&1
set "COG_EXIT_CODE=%ERRORLEVEL%"
>>"%COG_WEB_LOG%" echo [%DATE% %TIME%] COG web exited with code %COG_EXIT_CODE%.
curl.exe -fsS --max-time 5 "http://127.0.0.1:3000/sign-in" >nul 2>&1
if not errorlevel 1 (
  echo A web server is already responding on port 3000.
  exit /b 0
)
if %COG_ATTEMPTS% GEQ 3 goto failed
echo COG stopped with exit code %COG_EXIT_CODE%. Retrying in 4 seconds.
timeout /t 4 /nobreak >nul
goto start_web

:failed
powershell.exe -NoProfile -Command "Get-Content -LiteralPath $env:COG_WEB_LOG -Tail 30"
echo COG stopped after three attempts. See the log path above.
pause
exit /b 1
