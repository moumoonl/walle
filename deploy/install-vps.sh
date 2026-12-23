#!/bin/bash
# Only this file, the systemd unit and the operator command need administrator privileges.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
[[ $EUID == 0 ]] || { echo '需要管理员权限。' >&2; exit 1; }
cd "$(dirname "$0")/.."
# shellcheck source=deploy/downloads.sh
source ./deploy/downloads.sh
# shellcheck source=deploy/terminal.sh
source ./deploy/terminal.sh
base=/home/walle
state=/var/lib/walle-install
manager=/usr/local/bin/walle
unit=/etc/systemd/system/walle.service
exec 9>/run/walle-install.lock
flock -n 9 || { echo '已有安装或配置正在进行。' >&2; exit 1; }

mode=${1:-install}
if [[ $mode != install && ! -f $state/ready ]]; then echo '未找到一键部署。'; exit 1; fi
if [[ ! -f $state/channel ]] && { [[ -e /etc/systemd/system/walle-channel.service ]] || systemctl cat walle-channel.service >/dev/null 2>&1; }; then
  echo '通信服务名已被占用，未覆盖。' >&2; exit 1
fi
if [[ ! -f $state/managed ]]; then
  if id walle >/dev/null 2>&1 || getent group walle >/dev/null || [[ -e $base || -L $base || -e $manager || -L $manager || -e $unit || -L $unit ]] ||
     systemctl cat walle.service >/dev/null 2>&1; then
    echo '发现已有用户、目录、命令或服务。为保留原部署，未接管。请按 README 的手动方式维护。' >&2
    exit 1
  fi
  install -d -m 755 "$state"
  touch "$state/managed"
fi
if [[ $mode == install && -f $state/ready ]]; then
  echo '已有一键部署。用 walle config 配置模型，walle chat 开始对话。'
  exit 0
fi
trap 'echo "安装未完成，出错位置 deploy/install-vps.sh 第 $LINENO 行。请检查上面的错误，解决后重试。" >&2' ERR
if [[ $mode == install ]]; then
  walle_stage 0 '安装系统依赖 · 使用 VPS 自带的 apt 源'
  apt_flags=(-o Acquire::Retries=2 -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20)
  apt-get "${apt_flags[@]}" update
  DEBIAN_FRONTEND=noninteractive apt-get "${apt_flags[@]}" install -y --no-install-recommends \
    ca-certificates curl git xz-utils util-linux tar passwd
  walle_stage 1 '准备独立用户和项目模板'
fi
if ! id walle >/dev/null 2>&1; then
  useradd --create-home --user-group --shell /bin/bash walle
fi
[[ $(id -u walle) != 0 && $(id -gn walle) == walle && $(getent passwd walle | cut -d: -f6) == "$base" && ! -L $base ]] ||
  { echo '运行用户或主目录与首次安装不符。' >&2; exit 1; }

# No application, package installer or configuration wizard runs as root.
as_team() {
  runuser -u walle -- env -i HOME="$base" PATH="$base/.local/bin:/usr/bin:/bin" LANG=C.UTF-8 "$@" 9>&-
}
restart=()
restore_services() {
  if (( ${#restart[@]} )); then systemctl start "${restart[@]}"; fi
}
if [[ $mode != install ]]; then
  for service in walle.service walle-channel.service; do
    if systemctl is-active --quiet "$service"; then restart+=("$service"); fi
  done
  if (( ${#restart[@]} )); then
    ui_heading '升级确认'
    echo '  升级会短暂重启正在运行的服务。请确认没有在途任务。'
    ui_confirm '继续升级' '暂不升级' || exit 0
    trap restore_services EXIT
    systemctl stop "${restart[@]}"
  fi
  # shellcheck disable=SC2016
  tar --exclude=node_modules --exclude=.git -cf - deploy install.sh docs AGENTS.md roles src adapters/llm watchdog.ts guard.mjs demo-*.ts walle.ts test communication README.md RESOURCES.md ARCHITECTURE.md |
    as_team bash -c '
      set -eu
      umask 077
      stage=$(mktemp -d)
      trap "rm -rf -- $stage" EXIT
      cd "$stage"
      tar -xf -
      node deploy/upgrade.mjs'
else
  if ! as_team test -e "$base/walle"; then
    # Expand HOME and stage in the unprivileged shell.
    # shellcheck disable=SC2016
    tar -cf - . | as_team bash -c '
      set -eu
      cd "$HOME"
      stage=$(mktemp -d "$HOME/.walle-install.XXXXXX")
      tar -xf - -C "$stage"
      mv -T "$stage" walle'
  fi
  # A previous interrupted release may contain an older prepare.sh. Run this
  # release's preparation code as walle without replacing the existing template.
  # shellcheck disable=SC2016
  tar -cf - deploy/prepare.sh deploy/downloads.sh | as_team bash -c '
    set -eu
    stage=$(mktemp -d)
    trap "rm -rf -- $stage" EXIT
    cd "$stage"
    tar -xf -
    bash deploy/prepare.sh'
  walle_stage 6 '注册管理命令和 systemd 服务'
fi
install -D -m 644 deploy/terminal.sh /usr/local/lib/walle/terminal.sh
install -D -m 755 deploy/walle "$manager"
install -m 644 deploy/walle.service "$unit"
install -m 644 deploy/walle-channel.service /etc/systemd/system/walle-channel.service
systemctl daemon-reload
touch "$state/channel" "$state/ready" "$state/chat-onboarding"
trap - EXIT
restore_services
exec 9>&-
if [[ $mode == channel ]]; then exec "$manager" channel setup; fi
if [[ $mode == install ]]; then
  walle_stage 7 '环境安装完成 · 未启动后台，未调用模型'
else
  ui_ok '环境升级完成，保留原配置和工作数据。'
fi
ui_heading '下一步'
if [[ ! -f $base/walle.env ]]; then echo '  walle config    配置 DeepSeek 密钥'
else echo '  walle status    查看运行状态和用量'; fi
echo '  walle chat      首次约定目标、并发和汇报方式，确认后启动'
echo '  walle help      查看常用命令'
