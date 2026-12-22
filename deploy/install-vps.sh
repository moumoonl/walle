#!/bin/bash
# Only this file, the systemd unit and the operator command need administrator privileges.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
[[ $EUID == 0 ]] || { echo '需要管理员权限。' >&2; exit 1; }
cd "$(dirname "$0")/.."
# shellcheck source=deploy/downloads.sh
source ./deploy/downloads.sh
base=/home/walle
state=/var/lib/walle-install
manager=/usr/local/bin/walle
unit=/etc/systemd/system/walle.service
exec 9>/run/walle-install.lock
flock -n 9 || { echo '已有安装或配置正在进行。' >&2; exit 1; }

if [[ ${1:-} == channel && ! -f $state/ready ]]; then echo '未找到一键部署。'; exit 1; fi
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
if [[ -f $state/ready && ${1:-} != channel ]]; then
  exec 9>&-
  exec "$manager" finish
fi
if [[ ${1:-} != channel ]]; then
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
restart=0
if [[ ${1:-} == channel ]]; then
  if [[ ! -f $state/channel ]]; then
    read -r -p '升级需要短暂停止工作服务并备份原版代码。请先确认没有在途任务，继续？[y/N] > ' confirm
    [[ $confirm == y || $confirm == Y || $confirm == 确认 ]] || exit 0
    if systemctl is-active --quiet walle.service; then
      restart=1
      systemctl stop walle.service
      trap 'systemctl start walle.service' EXIT
    fi
    # shellcheck disable=SC2016
    tar --exclude='node_modules' -cf - deploy/channel-base.sha256 deploy/upgrade-channel.sh deploy/downloads.sh AGENTS.md roles/partner.md src walle.ts test/communication.test.ts communication |
      as_team bash -c '
        set -eu
        stage=$(mktemp -d)
        trap "rm -rf -- $stage" EXIT
        cd "$stage"
        tar -xf -
        bash deploy/upgrade-channel.sh'
  fi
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
install -D -m 755 deploy/walle "$manager"
install -m 644 deploy/walle.service "$unit"
install -m 644 deploy/walle-channel.service /etc/systemd/system/walle-channel.service
systemctl daemon-reload
touch "$state/channel" "$state/ready"
if (( restart )); then systemctl start walle.service; trap - EXIT; fi
exec 9>&-
if [[ ${1:-} == channel ]]; then exec "$manager" channel setup; fi
walle_stage 7 '程序安装完成 · 接下来配置模型和长期目标'
exec "$manager" finish
