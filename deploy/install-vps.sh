#!/bin/bash
# Only this file, the systemd unit and the operator command need administrator privileges.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
[[ $EUID == 0 ]] || { echo '需要管理员权限。' >&2; exit 1; }
cd "$(dirname "$0")/.."
base=/home/walle
state=/var/lib/walle-install
manager=/usr/local/bin/walle
unit=/etc/systemd/system/walle.service
exec 9>/run/walle-install.lock
flock -n 9 || { echo '已有安装或配置正在进行。' >&2; exit 1; }

if [[ ! -f $state/managed ]]; then
  if id walle >/dev/null 2>&1 || getent group walle >/dev/null || [[ -e $base || -L $base || -e $manager || -L $manager || -e $unit || -L $unit ]] ||
     systemctl cat walle.service >/dev/null 2>&1; then
    echo '发现已有用户、目录、命令或服务。为保留原部署，未接管。请按 README 的手动方式维护。' >&2
    exit 1
  fi
  install -d -m 755 "$state"
  touch "$state/managed"
fi
if [[ -f $state/ready ]]; then
  exec 9>&-
  exec "$manager" finish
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
if ! as_team test -e "$base/walle"; then
  # Expand HOME and stage in the unprivileged shell.
  # shellcheck disable=SC2016
  tar -cf - . | as_team bash -c '
    set -eu
    cd "$HOME"
    stage=$(mktemp -d)
    tar -xf - -C "$stage"
    mv -T "$stage" walle'
fi
as_team /bin/bash "$base/walle/deploy/prepare.sh"
install -D -m 755 deploy/walle "$manager"
install -m 644 deploy/walle.service "$unit"
systemctl daemon-reload
touch "$state/ready"
exec 9>&-
exec "$manager" finish
