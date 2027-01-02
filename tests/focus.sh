#!/bin/sh
set -eu

# Require a concrete suite before building. Pass any subsequent Playwright filters through.
case "${1:-}" in
  tests/*.spec.ts) if [ -f "$1" ]; then exec pnpm e2e "$@"; fi ;;
esac
echo "请先指定测试文件，例如 pnpm e2e:focus tests/page-turn.spec.ts" >&2
exit 2
