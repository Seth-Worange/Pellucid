#!/usr/bin/env bash
set -euo pipefail

# Pellucid macOS 一键启动脚本（可在 Finder 中双击运行）
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.volta/bin:$HOME/.asdf/shims:$PATH"
if [ -d "$HOME/.nvm/versions/node" ]; then
  LATEST_NVM="$(ls -1 "$HOME/.nvm/versions/node" | sort -V | tail -n 1 || true)"
  if [ -n "$LATEST_NVM" ]; then
    export PATH="$HOME/.nvm/versions/node/$LATEST_NVM/bin:$PATH"
  fi
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT_DIR"

echo "=== Pellucid · macOS 一键启动 ==="

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "未检测到 Node.js，请先安装 Node 24："
  echo "  brew install node@24"
  echo "或前往 https://nodejs.org 下载 Node 24 LTS。"
  read -r -p "按回车键退出..."
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -ne 24 ]; then
  echo ""
  echo "当前 Node.js 版本为 $(node -v)，Pellucid 需要 Node 24（依赖内置 node:sqlite）。"
  echo "可执行：brew install node@24"
  read -r -p "按回车键退出..."
  exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
  if command -v corepack >/dev/null 2>&1; then
    corepack enable >/dev/null 2>&1 || true
    corepack prepare pnpm@11.25.0 --activate
  else
    npm install -g pnpm@11.25.0
  fi
fi

if [ ! -d "node_modules" ] || [ ! -d "apps/desktop/node_modules" ]; then
  echo "正在安装依赖（首次运行约 30 秒）..."
  pnpm install
fi

if [ ! -f "apps/desktop/dist/index.html" ] || [ -n "$(find apps/desktop/src shared -type f -newer apps/desktop/dist/index.html -print -quit 2>/dev/null)" ]; then
  echo "正在构建桌面工作台..."
  pnpm --filter @pellucid/desktop build
fi

echo "正在启动 Pellucid..."
exec pnpm --filter @pellucid/desktop start
