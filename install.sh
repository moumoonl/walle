#!/usr/bin/env bash
# Bootstrap from an SSH terminal. Read the entire function before making changes.
set -euo pipefail

install_walle() {
  if [[ $(uname -s) != Linux || ! -d /run/systemd/system ]] || ! command -v apt-get >/dev/null; then
    echo '需要使用 systemd 的 Ubuntu 或 Debian VPS。' >&2
    return 1
  fi
  case "$(dpkg --print-architecture)" in
    amd64|arm64) ;;
    *) echo '仅支持 x86-64 和 ARM64。' >&2; return 1 ;;
  esac
  if [[ ! -t 1 || ! -t 0 ]]; then
    echo '请登录 SSH 交互终端后执行。' >&2
    return 1
  fi
  local -a admin=()
  if (( EUID != 0 )); then
    command -v sudo >/dev/null || { echo '请使用 root 或有 sudo 权限的管理员账号。' >&2; return 1; }
    admin=(sudo)
  fi
  local mode=${1:-install}
  [[ $mode == install || $mode == channel ]] || { echo '仅支持 install 或 channel。'; return 1; }
  if [[ -x /usr/local/bin/walle && -f /var/lib/walle-install/ready ]]; then
    if [[ $mode == install ]]; then
      "${admin[@]}" /usr/local/bin/walle finish
      return
    fi
    if [[ -f /var/lib/walle-install/channel ]]; then
      "${admin[@]}" /usr/local/bin/walle channel setup
      return
    fi
    echo '将升级已托管的 Walle，保留已有目标、看板、记忆和资源。'
  elif [[ $mode == channel ]]; then
    echo '未检测到已完成的一键部署。请参考 README 手动接入。' >&2
    return 1
  else
    echo '将准备 Node.js 24、独立 walle 用户和工作目录，再引导配置 DeepSeek 与 systemd 服务。'
    echo '只支持新安装，遇到已有的手工部署会停止。请勿把密钥写进命令行。'
    "${admin[@]}" apt-get update
    "${admin[@]}" env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates curl git xz-utils util-linux tar passwd
  fi
  checkout=$(mktemp -d)
  trap 'rm -rf -- "$checkout"' EXIT
  git clone --quiet --depth 1 --branch main https://github.com/moumoonl/walle.git "$checkout/repo"
  echo "部署版本 $(git -C "$checkout/repo" rev-parse --short HEAD)"
  "${admin[@]}" /bin/bash "$checkout/repo/deploy/install-vps.sh" "$mode"
}

install_walle "$@" </dev/tty
