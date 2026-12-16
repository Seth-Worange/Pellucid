#!/usr/bin/env bash
set -euo pipefail

# Pellucid macOS 一键打包脚本（生成原生 Pellucid.app、.dmg 安装镜像与 Chrome 扩展）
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

echo "=== Pellucid · macOS 应用打包（.app + .dmg + Chrome 扩展） ==="

if ! command -v node >/dev/null 2>&1; then
  echo "未检测到 Node.js，请先安装 Node 24：brew install node@24"
  read -r -p "按回车键退出..."
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -ne 24 ]; then
  echo "当前 Node.js 版本为 $(node -v)，需要 Node 24（brew install node@24）。"
  read -r -p "按回车键退出..."
  exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
  corepack enable >/dev/null 2>&1 || true
  corepack prepare pnpm@11.25.0 --activate
fi

echo "1/3 安装依赖..."
pnpm install

echo "2/3 打包 macOS 桌面应用（Pellucid.app 与 .dmg）..."
pnpm package:mac

echo "3/3 构建浏览器扩展..."
pnpm --filter @pellucid/extension build
pnpm --filter @pellucid/extension zip
rm -rf release/Pellucid-extension-chrome
cp -R apps/extension/.output/chrome-mv3 release/Pellucid-extension-chrome
EXT_ZIP="$(ls -t apps/extension/.output/*-chrome.zip | head -n 1)"
cp "$EXT_ZIP" release/Pellucid-extension-chrome.zip

echo ""
echo "打包完成！产物位于 release/ 目录："
ls -lh release/
open release/
read -r -p "按回车键关闭窗口..."
