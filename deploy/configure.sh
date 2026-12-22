#!/bin/bash
# Executed as the service account. Never source an env file or pass a key as an argument.
set +x
set -euo pipefail
umask 077
cd "$HOME/team"
file="$HOME/walle.env"
key=''
calls=
workers=
if [[ -e $file ]]; then
  [[ -f $file && ! -L $file ]] || { echo '配置路径异常。' >&2; exit 1; }
  while IFS='=' read -r name value || [[ -n $name ]]; do
    case "$name" in
      WALLE_CHAT_KEY) key=$value ;;
      WALLE_CHAT_DAILY_LIMIT) calls=$value ;;
      WALLE_MAX_WORKERS) workers=$value ;;
      WALLE_CHAT_URL) [[ $value == https://api.deepseek.com/chat/completions ]] ||
        { echo '自定义服务商请手动维护 walle.env。' >&2; exit 1; } ;;
    esac
  done <"$file"
fi
echo 'DeepSeek · 输入 /quit 取消。新密钥会向官方接口查询模型列表，不发送目标或发起推理。'
while :; do
  hint=''
  [[ -z $key ]] || hint='（回车沿用）'
  IFS= read -r -s -p "DeepSeek API Key$hint > " answer || exit 2
  printf '\n'
  [[ $answer != /quit ]] || exit 2
  candidate=${answer:-$key}
  if [[ ! $candidate =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo '请填写有效的 Key，检查是否包含空格或引号。'
    continue
  fi
  if [[ $candidate == "$key" ]] || printf '%s' "$candidate" | node "$(dirname "$0")/check-key.mjs"; then
    key=$candidate
    break
  fi
done
drop_limits=no
if [[ -n $calls || -n $workers ]]; then
  echo "检测到旧配置中的硬限制。每日请求次数 ${calls:-未设}，动态岗位并发 ${workers:-未设}。"
  echo '移除后如未另设预算，后台可持续产生费用。建议先用 walle limits 约定预算。'
  read -r -p '移除这两项旧限制，改由对话管理 Token 预算和并发？默认保留 [y/N] > ' confirm || exit 2
  [[ $confirm != /quit ]] || exit 2
  if [[ $confirm == y || $confirm == Y || $confirm == 确认 ]]; then drop_limits=yes; fi
fi
tmp=$(mktemp "$HOME/.walle-env.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
if [[ -f $file ]]; then
  # Keep extra limits and operator-defined variables intact.
  awk -v drop="$drop_limits" '
    /^[[:space:]]*(export[[:space:]]+)?WALLE_CHAT_KEY[[:space:]]*=/ {next}
    drop=="yes" && /^[[:space:]]*(export[[:space:]]+)?(WALLE_CHAT_DAILY_LIMIT|WALLE_MAX_WORKERS)[[:space:]]*=/ {next}
    {print}' "$file" > "$tmp"
else
  printf '%s\n' 'WALLE_CHAT_URL=https://api.deepseek.com/chat/completions' 'WALLE_CHAT_MODEL=deepseek-flash' 'WALLE_SELF_EDIT=0' > "$tmp"
fi
printf 'WALLE_CHAT_KEY=%s\n' "$key" >> "$tmp"
unset key candidate answer
node --env-file="$tmp" walle.ts setup --check >/dev/null
if [[ -f $file ]] && cmp -s "$file" "$tmp"; then
  echo '配置未变化。'
  exit 3
fi
if [[ -f $file ]]; then
  read -r -p '确认保存以上配置？已运行的服务将重启 [y/N] > ' confirm || exit 2
  [[ $confirm == y || $confirm == Y || $confirm == 确认 ]] || exit 2
fi
mv -f "$tmp" "$file"
echo '配置已保存。'
