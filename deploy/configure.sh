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
cyan='' reset=''
if [[ -t 1 && ${TERM:-dumb} != dumb && -z ${NO_COLOR:-} ]]; then
  cyan=$'\033[1;36m'; reset=$'\033[0m'
fi
printf '\n  %sWALLE%s  /  模型配置\n  ────────────────────────────────────────\n\n' "$cyan" "$reset"
echo '  │  DeepSeek API Key'
echo '  │  输入时不回显。新密钥只用于核对模型列表，不发起推理。'
if [[ -n $key ]]; then echo '  │  直接回车沿用当前密钥。'; fi
printf '\n  %s[/quit]%s 取消\n\n' "$cyan" "$reset"
while :; do
  IFS= read -r -s -p '  › 密钥  ' answer || exit 2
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
  printf '\n  %s旧版限制%s\n' "$cyan" "$reset"
  printf '  │  每日请求次数  %s\n  │  动态岗位并发  %s\n' "${calls:-未设}" "${workers:-未设}"
  echo '  移除后由指挥官安排投入，可能用完余额。其他上限会保留。'
  printf '\n  %s[Y]%s 移除旧限制    %s[N / 回车]%s 保留\n' "$cyan" "$reset" "$cyan" "$reset"
  read -r -p '  › 请选择  ' confirm || exit 2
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
  printf '\n  保存会重启正在运行的服务。\n  %s[Y]%s 保存    %s[N / 回车]%s 取消\n' "$cyan" "$reset" "$cyan" "$reset"
  read -r -p '  › 请选择  ' confirm || exit 2
  [[ $confirm == y || $confirm == Y || $confirm == 确认 ]] || exit 2
fi
mv -f "$tmp" "$file"
echo '配置已保存。'
