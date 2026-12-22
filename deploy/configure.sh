#!/bin/bash
# Executed as the service account. Never source an env file or pass a key as an argument.
set +x
set -euo pipefail
umask 077
cd "$HOME/team"
file="$HOME/walle.env"
key=''
calls=8
workers=2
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
echo '所有岗位共享每日请求数，按 UTC+8 计日。一次任务可用多次请求，实际支出请在服务商侧限制。'
number() {
  local answer
  while :; do
    IFS= read -r -p "$1 [$2] > " answer || return 2
    [[ $answer != /quit ]] || return 2
    answer=${answer:-$2}
    if [[ $answer =~ ^(0|[1-9][0-9]{0,15})$ ]] && (( answer >= $3 && answer <= 9007199254740991 )); then
      printf '%s' "$answer"
      return
    fi
    echo "请填不小于 $3 的整数。" >&2
  done
}
calls=$(number '每日最多请求次数' "$calls" 1)
workers=$(number '动态岗位并发上限（0 暂停动态岗位调度）' "$workers" 0)
tmp=$(mktemp "$HOME/.walle-env.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
if [[ -f $file ]]; then
  # Keep extra limits and operator-defined variables intact.
  awk '!/^[[:space:]]*(export[[:space:]]+)?(WALLE_CHAT_KEY|WALLE_CHAT_DAILY_LIMIT|WALLE_MAX_WORKERS)[[:space:]]*=/' "$file" > "$tmp"
else
  printf '%s\n' 'WALLE_CHAT_URL=https://api.deepseek.com/chat/completions' 'WALLE_CHAT_MODEL=deepseek-flash' 'WALLE_SELF_EDIT=0' > "$tmp"
fi
printf 'WALLE_CHAT_DAILY_LIMIT=%s\nWALLE_MAX_WORKERS=%s\nWALLE_CHAT_KEY=%s\n' "$calls" "$workers" "$key" >> "$tmp"
unset key candidate answer
node --env-file="$tmp" walle.ts setup --check >/dev/null
if [[ -f $file ]] && cmp -s "$file" "$tmp"; then
  echo '配置未变化。'
  exit 3
fi
if [[ -f $file ]]; then
  read -r -p "保存每日 $calls 次、并发 $workers 和密钥设置？运行中的服务将重启 [y/N] > " confirm || exit 2
  [[ $confirm == y || $confirm == Y || $confirm == 确认 ]] || exit 2
fi
mv -f "$tmp" "$file"
echo '配置已保存。'
