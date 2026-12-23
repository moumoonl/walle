#!/usr/bin/env bash
# Everything up to the last line is parsed before installation starts.
set -euo pipefail

fetch_walle() {
  local out=$1 url=https://codeload.github.com/moumoonl/walle/tar.gz/refs/heads/main
  echo '正在下载 Walle 源码 · GitHub 压缩包'
  mkdir "$out/repo"
  if curl -4 --http1.1 --proto '=https' -fL --progress-bar --connect-timeout 8 --max-time 60 \
      --retry 1 --retry-delay 2 --output "$out/source.tgz" "$url" &&
      tar -xzf "$out/source.tgz" --strip-components=1 -C "$out/repo" &&
      [[ -s $out/repo/deploy/install-vps.sh && -s $out/repo/deploy/downloads.sh ]]; then
    return 0
  fi

  echo '压缩包不可用，切换到 GitHub Git 拉取，最长等待 90 秒。' >&2
  if command -v git >/dev/null &&
      GIT_TERMINAL_PROMPT=0 timeout 90 git -c http.version=HTTP/1.1 clone --progress --depth 1 \
        --branch main https://github.com/moumoonl/walle.git "$out/git" &&
      [[ -s $out/git/deploy/downloads.sh ]]; then
    echo "部署版本 $(git -C "$out/git" rev-parse --short HEAD)"
    mv "$out/repo" "$out/incomplete"
    mv "$out/git" "$out/repo"
    return 0
  fi
  echo '未取得源码。可以从本机通过 Tabby 上传 Walle 单文件安装包后运行，见 README。' >&2
  return 1
}

install_walle() {
  printf '\n  WALLE  /  正在检查 VPS 和已有安装\n  ────────────────────────────────────────\n\n'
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
  local mode=${1:-install} archive=${2:-}
  [[ $mode == install || $mode == upgrade || $mode == channel ]] || { echo '仅支持 install、upgrade 或 channel。'; return 1; }
  if [[ -x /usr/local/bin/walle && -f /var/lib/walle-install/ready ]]; then
    if [[ $mode == install && -f /var/lib/walle-install/chat-onboarding ]]; then
      echo '环境已就绪。用 walle config 配置模型，walle chat 开始对话。'
      return
    fi
    if [[ $mode == channel && -f /var/lib/walle-install/channel ]]; then
      "${admin[@]}" /usr/local/bin/walle channel setup
      return
    fi
    if [[ $mode == install ]]; then mode=upgrade; fi
    echo '将升级已托管的 Walle，保留已有目标、看板、记忆和资源。'
  elif [[ $mode != install ]]; then
    echo '未检测到已完成的一键部署。请参考 README 手动接入。' >&2
    return 1
  fi
  checkout=$(mktemp -d)
  trap 'rm -rf -- "$checkout"' EXIT
  if [[ -n $archive ]]; then
    echo '使用安装包自带源码，跳过 GitHub 下载。'
    mkdir "$checkout/repo"
    tar -xzf "$archive" --strip-components=1 -C "$checkout/repo"
  else
    fetch_walle "$checkout"
  fi
  if [[ $mode == upgrade && ! -s $checkout/repo/deploy/upgrade.mjs ]]; then
    echo '下载到旧版源码。请稍后重试或上传新版单文件安装包。' >&2
    return 1
  fi
  "${admin[@]}" /bin/bash "$checkout/repo/deploy/install-vps.sh" "$mode"
}

if [[ -z ${BASH_SOURCE[0]:-} || ${BASH_SOURCE[0]:-} == "$0" ]]; then
  install_walle "$@" </dev/tty
fi
