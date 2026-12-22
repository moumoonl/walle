#!/bin/bash
# Run as walle, from a staged release. Only patch the original one-click layout.
set -euo pipefail
umask 077
release=$PWD
cd "$HOME/team"
[[ ! -e .walle/rescue/active ]] || { echo '检测到自主发布版本。请先人工合并通信改动。' >&2; exit 1; }
old=()
while read -r _ name; do old+=("$name"); done < "$release/deploy/channel-base.sha256"
new=(src/communication.ts test/communication.test.ts communication deploy/downloads.sh)
for name in "${new[@]}"; do
  [[ ! -e $name && ! -L $name ]] || { echo "已有 $name，停止升级以保留本地内容。" >&2; exit 1; }
done
sha256sum -c "$release/deploy/channel-base.sha256" ||
  { echo '原项目文件有改动，未覆盖，请手动合并。' >&2; exit 1; }
backup=$(mktemp -d "$HOME/channel-backup.XXXXXX")
tar -cf "$backup/code.tar" "${old[@]}"
echo "已备份即将替换的文件到 $backup/code.tar"
rollback() {
  echo '检查未通过，恢复先前代码。' >&2
  tar -xf "$backup/code.tar"
  for name in "${new[@]}"; do
    if [[ -e $name ]]; then mv "$name" "$backup/$(basename "$name").failed"; fi
  done
}
mkdir -p deploy
trap rollback EXIT
for name in "${old[@]}" "${new[@]}"; do cp -R "$release/$name" "$name"; done
node --input-type=module -e 'await import("./communication/main.ts")'
node guard.mjs checkpoint
trap - EXIT
