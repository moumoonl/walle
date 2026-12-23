#!/bin/bash
# Shared by the privileged installer, the unprivileged worker and optional Feishu setup.
# This file only defines functions. No network settings persist past the current command.

walle_stage() {
  local done=$1 bar='##############' blank='--------------' label
  if (( done < 7 )); then label="$((done+1))/7"; else label='完成'; fi
  if [[ -t 2 && ${TERM:-dumb} != dumb && -z ${NO_COLOR:-} ]]; then
    printf '\n  \033[1;36mWALLE  /  %s\033[0m  %s\n  \033[36m%s\033[90m%s\033[0m  %3d%%\n' \
      "$label" "$2" "${bar:0:done*2}" "${blank:done*2}" "$((done*100/7))" >&2
    return
  fi
  printf '\n[%s%s] %3d%%  %s  %s\n' "${bar:0:done*2}" "${blank:done*2}" "$((done*100/7))" "$label" "$2" >&2
}

# Only count elapsed time for tasks that cannot report the amount of work remaining.
walle_wait() (
  local label=$1 start=$SECONDS code=0
  shift
  printf '  %s ...\n' "$label" >&2
  (
    local ticks="|/-\\" elapsed
    while sleep 1; do
      elapsed=$((SECONDS-start))
      if [[ -t 2 ]]; then
        printf '\r  %s  %s · 已等待 %ds' "${ticks:elapsed%4:1}" "$label" "$elapsed" >&2
      elif (( elapsed % 10 == 0 )); then
        printf '  %s · 已等待 %ds\n' "$label" "$elapsed" >&2
      fi
    done
  ) &
  ticker=$!
  trap 'kill "$ticker" 2>/dev/null || true; wait "$ticker" 2>/dev/null || true' EXIT
  "$@" || code=$?
  if (( code )); then
    printf '\n  %s 未完成（退出码 %d）。\n' "$label" "$code" >&2
  else
    printf '\r  %s 完成，用时 %ds。             \n' "$label" "$((SECONDS-start))" >&2
  fi
  exit "$code"
)

# Compare real GETs concurrently. A failed sample never rules out a full attempt.
walle_sources() (
  local sample=$1 base elapsed i=0
  shift
  dir=$(mktemp -d)
  trap 'rm -rf -- "$dir"' EXIT
  echo '  比较官方源与国内镜像的实际下载时间，最多等待 6 秒。' >&2
  for base in "$@"; do
    i=$((i+1))
    (
      if ! elapsed=$(curl -fsSL --http1.1 --proto '=https' --connect-timeout 4 --max-time 6 \
          -o /dev/null -w '%{time_total}' "$base/$sample" 2>/dev/null); then
        elapsed=99
      fi
      printf '%s %s\n' "$elapsed" "$base" > "$dir/$i"
    ) &
  done
  wait
  LC_ALL=C sort -n "$dir"/* | cut -d ' ' -f2
)

walle_node() (
  local arch digest archive base version=v24.24.0
  # Linux tarball hashes from https://nodejs.org/dist/v24.24.0/SHASUMS256.txt
  case "$(dpkg --print-architecture)" in
    amd64) arch=x64; digest=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17 ;;
    arm64) arch=arm64; digest=1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31 ;;
    *) echo '不支持此 CPU 架构。' >&2; exit 1 ;;
  esac
  download_dir=$(mktemp -d)
  trap 'rm -rf -- "$download_dir"' EXIT
  cd "$download_dir" || exit 1
  archive="node-$version-linux-$arch.tar.xz"
  walle_sources "$version/SHASUMS256.txt" https://nodejs.org/dist \
    https://npmmirror.com/mirrors/node https://mirrors.tuna.tsinghua.edu.cn/nodejs-release > sources
  while read -r base; do
    echo "  正在下载 $archive · $base"
    if curl --http1.1 --proto '=https' -fL --progress-bar --connect-timeout 8 --max-time 300 \
        --speed-limit 1024 --speed-time 20 --retry 1 --retry-delay 2 \
        --output "$archive" -w '  收到 %{size_download} 字节，平均 %{speed_download} 字节/秒\n' "$base/$version/$archive" &&
        printf '%s  %s\n' "$digest" "$archive" | sha256sum -c -; then
      mkdir -p "$HOME/.local"
      tar -xJf "$archive" -C "$HOME/.local" --strip-components=1
      exit 0
    fi
    echo '  下载或校验失败，将尝试其他可用来源。' >&2
  done < sources
  echo 'Node.js 所有下载源均失败。请检查网络后重新运行安装命令。' >&2
  exit 1
)

walle_npm_ci() (
  local base sample
  local -a runner=(npm ci) flags=(--fetch-retries=1 --fetch-retry-mintimeout=1000 --fetch-timeout=30000
    --prefer-offline --ignore-scripts --no-audit --no-fund --no-progress --no-update-notifier)
  if command -v timeout >/dev/null; then runner=(timeout 300 npm ci); fi
  # Keep lockfile integrity checks in force. Probe a small, genuine package from this lock.
  sample=$(node -e '
    const packages = Object.values(require("./package-lock.json").packages).filter(p => p.resolved)
    if (packages.length && packages.every(p => p.integrity && p.resolved.startsWith("https://registry.npmjs.org/")))
      console.log(new URL(packages[0].resolved).pathname.slice(1))
  ')
  if [[ -z $sample ]]; then
    # Never send non-standard registry paths to public mirrors.
    walle_wait 'npm ci · 保留项目配置的来源' "${runner[@]}" "${flags[@]}"
    exit $?
  fi
  download_dir=$(mktemp -d)
  trap 'rm -rf -- "$download_dir"' EXIT
  walle_sources "$sample" https://registry.npmjs.org https://registry.npmmirror.com > "$download_dir/sources"
  while read -r base; do
    if walle_wait "npm ci · $base" "${runner[@]}" --registry="$base" "${flags[@]}" </dev/null; then
      exit 0
    fi
    echo '  当前 npm 源安装失败，将尝试其他可用来源。' >&2
  done < "$download_dir/sources"
  echo '依赖安装失败，已保留工作目录和 npm 缓存。检查网络后可重新运行。' >&2
  exit 1
)
