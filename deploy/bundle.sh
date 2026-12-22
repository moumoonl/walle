#!/usr/bin/env bash
# Run from a trusted checkout. Only committed files enter the upload, never live team data.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -t 1 ]]; then
  echo '请重定向输出，例如 bash deploy/bundle.sh > ../walle-vps.run' >&2
  exit 1
fi
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
commit=$(git rev-parse --verify HEAD)
git archive --format=tar.gz --prefix=walle/ "$commit" > "$tmp/walle.tgz"
if command -v sha256sum >/dev/null; then
  sum=$(sha256sum "$tmp/walle.tgz")
else
  sum=$(shasum -a 256 "$tmp/walle.tgz")
fi
cat <<'HEADER'
#!/bin/bash
set -euo pipefail
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
HEADER
printf "echo 'Walle · 校验内置源码 %s'\\n" "${commit:0:12}"
echo "base64 -d > \"\$dir/walle.tgz\" <<'WALLE_ARCHIVE'"
base64 < "$tmp/walle.tgz"
printf '\nWALLE_ARCHIVE\n'
printf "digest=%s\\n" "${sum%% *}"
cat <<'RUN'
printf '%s  %s\n' "$digest" "$dir/walle.tgz" | sha256sum -c -
tar -xOzf "$dir/walle.tgz" walle/install.sh > "$dir/install.sh"
bash "$dir/install.sh" "${1:-install}" "$dir/walle.tgz"
RUN
