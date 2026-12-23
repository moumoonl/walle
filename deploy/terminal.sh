#!/bin/bash
# 管理命令只加载由 root 安装的这份副本，不从组织的可写目录加载代码。
cyan='' reset='' yellow='' green=''
if [[ -t 1 && ${TERM:-dumb} != dumb && -z ${NO_COLOR:-} ]]; then
  cyan=$'\033[1;36m'; yellow=$'\033[33m'; green=$'\033[1;32m'; reset=$'\033[0m'
fi

ui_heading() {
  printf '\n  %sWALLE%s  /  %s\n  ────────────────────────────────────────\n\n' "$cyan" "$reset" "$1"
}
ui_ok() { printf '  %s✓%s  %s\n' "$green" "$reset" "$1"; }
ui_error() {
  if [[ ${json:-no} == yes ]]; then
    # 仅传入本地固定提示。
    printf '{"error":"%s"}\n' "$1" >&2
  else
    printf '\n  %s! 操作未完成%s\n  │  %s\n' "$yellow" "$reset" "$1" >&2
  fi
  return 1
}

# Enter 默认拒绝。只有空输入框接受方向键；管道保持逐行读取。
ui_choice() {
  local yes=$1 no=$2 char arrow selected=n typed=''
  printf '\n  %s[Y]%s %s    %s[N / 回车]%s %s\n' "$cyan" "$reset" "$yes" "$cyan" "$reset" "$no"
  if [[ ! -t 0 || ! -t 1 || ${TERM:-dumb} == dumb ]]; then
    IFS= read -r -p '  › 请选择  ' REPLY || return 1
    return 0
  fi
  printf '  › ← → 选择或输入选项  '
  while IFS= read -rsn1 char; do
    case $char in
      '') REPLY=${typed:-$selected}; printf '\n'; return 0 ;;
      $'\033')
        IFS= read -rsn2 -t 1 arrow || continue
        if [[ -z $typed && $arrow =~ ^(\[|O)[ABCD]$ ]]; then
          if [[ $selected == n ]]; then selected=y; printf '\r\033[K  › ← →  ‹ %s ›' "$yes"
          else selected=n; printf '\r\033[K  › ← →  ‹ %s ›' "$no"; fi
        fi
        ;;
      $'\177'|$'\b') typed=${typed%?}; selected=n; printf '\r\033[K  › 请选择  %s' "$typed" ;;
      [[:print:]]) selected=n; typed+=$char; printf '\r\033[K  › 请选择  %s' "$typed" ;;
    esac
  done
  return 1
}

ui_confirm() {
  ui_choice "$1" "$2" || return 1
  [[ $REPLY == y || $REPLY == Y || $REPLY == 确认 ]]
}
