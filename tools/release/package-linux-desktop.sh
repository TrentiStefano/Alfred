#!/usr/bin/env bash
set -euo pipefail

version=${1:?usage: package-linux-desktop.sh VERSION BUNDLE OUTPUT}
bundle=${2:?usage: package-linux-desktop.sh VERSION BUNDLE OUTPUT}
output=${3:?usage: package-linux-desktop.sh VERSION BUNDLE OUTPUT}
[[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]
test -x "$bundle/alfred_client"
test -f "$bundle/data/icudtl.dat"
test -f "$bundle/lib/libflutter_linux_gtk.so"
mkdir -p "$output"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
install -d "$stage/DEBIAN" "$stage/usr/lib/alfred" "$stage/usr/bin" "$stage/usr/share/applications"
cp -a "$bundle/." "$stage/usr/lib/alfred/"
cat > "$stage/usr/bin/alfred" <<'EOF'
#!/bin/sh
exec /usr/lib/alfred/alfred_client "$@"
EOF
chmod 0755 "$stage/usr/bin/alfred"
cat > "$stage/usr/share/applications/alfred.desktop" <<'EOF'
[Desktop Entry]
Name=Alfred
Comment=Alfred personal assistant
Exec=/usr/bin/alfred
Terminal=false
Type=Application
Categories=Office;Utility;
EOF
cat > "$stage/DEBIAN/control" <<EOF
Package: alfred-desktop
Version: $version
Section: utils
Priority: optional
Architecture: amd64
Maintainer: Alfred contributors
Depends: libc6, libstdc++6, libgtk-3-0, libsecret-1-0, libasound2 | libasound2t64
Recommends: ffmpeg, pulseaudio-utils
Description: Alfred Desktop personal assistant
EOF
dpkg-deb --build --root-owner-group "$stage" "$output/Alfred-$version-linux-amd64.deb"
dpkg-deb --info "$output/Alfred-$version-linux-amd64.deb" | grep -F "Package: alfred-desktop"
dpkg-deb --contents "$output/Alfred-$version-linux-amd64.deb" | grep -F "usr/lib/alfred/alfred_client"
