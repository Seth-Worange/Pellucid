@echo off
setlocal
cd /d "%~dp0"
if not exist "apps\desktop\node_modules\electron\cli.js" (
  echo Run corepack pnpm install --frozen-lockfile first.
  pause
  exit /b 1
)
if exist "apps\desktop\node_modules\electron\dist\electron.exe" (
  start "" "apps\desktop\node_modules\electron\dist\electron.exe" "apps\desktop" --pellucid-preview
) else (
  node "apps\desktop\node_modules\electron\cli.js" "apps\desktop" --pellucid-preview
  if errorlevel 1 pause
)
