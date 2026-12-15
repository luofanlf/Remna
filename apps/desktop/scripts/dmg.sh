#!/bin/sh
set -eu

app=release/mac-arm64/Remna.app
codesign --verify --deep --strict "$app"
stage=$(mktemp -d "${TMPDIR:-/tmp}/remna-dmg.XXXXXX")
trap 'rm -rf "$stage"' EXIT
ditto "$app" "$stage/Remna.app"
ln -s /Applications "$stage/Applications"
image="release/Remna-${npm_package_version}-arm64.dmg"
hdiutil create -ov -format UDZO -volname Remna -srcfolder "$stage" "$image"
hdiutil verify "$image"
