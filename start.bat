@echo off
chcp 65001 >nul
cd /d "%~dp0"

set "NODE_BIN="
if exist "D:\dev-env\node\node.exe" set "NODE_BIN=D:\dev-env\node\node.exe"
if "%NODE_BIN%"=="" (
  where node >nul 2>nul && set "NODE_BIN=node"
)

if "%NODE_BIN%"=="" (
  echo 未找到 Node.js，请确认 D:\dev-env\node\node.exe 存在或已安装 Node.js 18+
  pause
  exit /b 1
)

echo 正在启动「产品批量换场景工作台」...
start "" http://127.0.0.1:3788
"%NODE_BIN%" server\index.mjs
pause
