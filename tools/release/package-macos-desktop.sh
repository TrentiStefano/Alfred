#!/usr/bin/env bash
set -euo pipefail

version=${1:?usage: package-macos-desktop.sh VERSION ARCH BUNDLE OUTPUT}
architecture=${2:?usage: package-macos-desktop.sh VERSION ARCH BUNDLE OUTPUT}
bundle=${3:?usage: package-macos-desktop.sh VERSION ARCH BUNDLE OUTPUT}
output=${4:?usage: package-macos-desktop.sh VERSION ARCH BUNDLE OUTPUT}
[[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]
[[ "$architecture" == arm64 || "$architecture" == x64 ]]
app_bundle=$(find "$bundle" -maxdepth 1 -type d -name '*.app' -print -quit)
test -n "$app_bundle"
test -x "$app_bundle/Contents/MacOS/alfred_client"
mkdir -p "$output"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
ditto "$app_bundle" "$stage/Alfred.app"
codesign --force --deep --preserve-metadata=entitlements,flags,runtime \
  --sign "${ALFRED_MACOS_SIGNING_IDENTITY:--}" "$stage/Alfred.app"
codesign --verify --deep --strict "$stage/Alfred.app"
ln -s /Applications "$stage/Applications"
hdiutil create -quiet -volname Alfred -srcfolder "$stage" -ov -format UDZO \
  "$output/Alfred-$version-macos-$architecture.dmg"
hdiutil verify "$output/Alfred-$version-macos-$architecture.dmg"
