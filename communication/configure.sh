#!/bin/bash
set +x
set -euo pipefail
umask 077
cd "$HOME/team/communication"
file="$HOME/feishu.env"
[[ ! -L $file ]] || exit 1
echo '飞书企业自建应用须开启机器人，申请单聊接收和以机器人身份发消息权限。输入 /quit 取消。'
echo '私聊将进入共享看板，伙伴报告和系统告警会发至绑定的飞书用户。'
IFS= read -r -p 'App ID > ' app || exit 2
[[ $app != /quit ]] || exit 2
[[ $app =~ ^cli_[a-fA-F0-9]{16}$ ]] || { echo '请核对飞书 App ID。' >&2; exit 1; }
IFS= read -r -s -p 'App Secret（隐藏输入）> ' secret || exit 2
printf '\n'
[[ $secret != /quit ]] || exit 2
[[ $secret =~ ^[a-zA-Z0-9._-]+$ ]] || { echo '请核对 App Secret。' >&2; exit 1; }
tmp=$(mktemp "$HOME/.feishu.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
printf 'FEISHU_APP_ID=%s\nFEISHU_APP_SECRET=%s\n' "$app" "$secret" > "$tmp"
unset secret
node --env-file="$tmp" main.ts check
if [[ ! -d node_modules/@larksuiteoapi/node-sdk ]] || ! cmp -s package-lock.json node_modules/.walle-lock; then
  # shellcheck source=deploy/downloads.sh
  source ../deploy/downloads.sh
  echo '正在安装飞书通信依赖。'
  walle_npm_ci
  cp package-lock.json node_modules/.walle-lock
fi
node --input-type=module -e 'await import("@larksuiteoapi/node-sdk")'
mv -f "$tmp" "$file"
