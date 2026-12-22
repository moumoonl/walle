#!/bin/bash
set -euo pipefail
umask 077
cd "$HOME"
if [[ ! -x .local/bin/node ]] || ! .local/bin/node -e 'process.exit(Number(process.versions.node.split(".")[0]) === 24 ? 0 : 1)'; then
  case "$(dpkg --print-architecture)" in
    amd64) arch=x64 ;;
    arm64) arch=arm64 ;;
    *) exit 1 ;;
  esac
  echo '正在安装 Node.js 24 并核对发行包校验值…'
  (
    tmp=$(mktemp -d)
    trap 'rm -rf -- "$tmp"' EXIT
    cd "$tmp"
    base=https://nodejs.org/dist/latest-v24.x
    curl --retry 3 -fsSLO "$base/SHASUMS256.txt"
    archive=$(grep -Eo "node-v24[.][0-9]+[.][0-9]+-linux-${arch}[.]tar[.]xz$" SHASUMS256.txt)
    curl --retry 3 -fsSLO "$base/$archive"
    sha256sum --check --ignore-missing SHASUMS256.txt
    mkdir -p "$HOME/.local"
    tar -xJf "$archive" -C "$HOME/.local" --strip-components=1
  )
fi
if [[ ! -e team ]]; then
  staging=$(mktemp -d "$HOME/.team-init.XXXXXX")
  trap 'rm -rf -- "$staging"' EXIT
  node walle/walle.ts new "$staging/team" --no-setup >/dev/null
  mv -T "$staging/team" team
fi
cd team
node walle.ts check local
echo '正在安装工作目录依赖并检查恢复入口…'
npm ci --ignore-scripts --no-audit --no-fund
node guard.mjs checkpoint
