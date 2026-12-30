#!/bin/sh
set -eu
umask 077
if [ "$(uname -s)" != Darwin ] || [ ! -t 0 ]; then
  echo '请本人在 Mac 的交互式终端中执行，不要传入密钥参数。' >&2
  exit 2
fi
dir="$HOME/Library/Application Support/RemnaLiveQA"
helper="$dir/remna-live"
case "$*" in
  clear) exec "$helper" clear ;;
  '') ;;
  *) echo '不接受命令行参数。' >&2; exit 2 ;;
esac
mkdir -p "$dir"
chmod 700 "$dir"
build=$(mktemp -d "$dir/build.XXXXXX")
trap 'rm -f "$build/remna-live"; rmdir "$build"' EXIT
/usr/bin/clang -fobjc-arc -O2 -Wall -Werror -framework Foundation -framework Security -lcurl \
  "$(dirname "$0")/request.m" -o "$build/remna-live"
/usr/bin/codesign -f -s - --options runtime --identifier app.remna.live "$build/remna-live"
mv -f "$build/remna-live" "$helper"
"$helper" setup
if ! "$helper" check; then
  echo '钥匙串暂不允许后台读取。请解锁登录钥匙串，检查 remna-live 的访问权限。' >&2
  exit 2
fi
echo '已保存到本机钥匙串，后台读取检查通过。运行 pnpm test:live 开始测试。'
