#!/bin/bash
set -euo pipefail
umask 077
# shellcheck source=deploy/downloads.sh
source "$(dirname "$0")/downloads.sh"
cd "$HOME"

walle_stage 2 '准备 Node.js 24'
if [[ -x .local/bin/node && -x .local/bin/npm ]] &&
    .local/bin/node -e 'process.exit(Number(process.versions.node.split(".")[0]) === 24 ? 0 : 1)' &&
    .local/bin/npm --version >/dev/null; then
  echo "  复用已安装的 Node.js $(.local/bin/node -v)"
else
  walle_node
  .local/bin/node -v
  .local/bin/npm --version
fi

walle_stage 3 '初始化组织工作目录'
if [[ ! -e team ]]; then
  staging=$(mktemp -d "$HOME/.team-init.XXXXXX")
  trap 'rm -rf -- "$staging"' EXIT
  node walle/walle.ts new "$staging/team" --no-setup >/dev/null
  mv -T "$staging/team" team
else
  echo '  已有工作目录，保留现有看板、记忆和资源。'
fi
cd team
node walle.ts check local

walle_stage 4 '安装项目依赖'
if [[ -f node_modules/.walle-lock ]] && cmp -s package-lock.json node_modules/.walle-lock &&
    npm ls --depth=0 --offline >/dev/null 2>&1; then
  echo '  依赖与上次安装一致，跳过重复下载。'
else
  walle_npm_ci
fi
walle_stage 5 '检查模型运行环境与故障恢复入口'
if ! node guard.mjs checkpoint; then
  rm -f node_modules/.walle-lock
  echo '  恢复入口检查失败。重新安装时将重建依赖。' >&2
  exit 1
fi
cp package-lock.json node_modules/.walle-lock
