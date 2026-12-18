#!/bin/bash
# Builds the macOS installer, on a Mac, from both of installer/archive.ts's macOS archives in dist/:
#   bash installer/macos/build.sh 1.2.3
# One download for every Mac: the script inside picks the archive for its chip.
set -euo pipefail
version=${1:?give the version}
here=$(cd "$(dirname "$0")" && pwd)
dist="$here/../../dist"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

mkdir "$work/scripts"
cp "$here/postinstall" "$work/scripts/"
chmod 755 "$work/scripts/postinstall"
cp "$dist"/model-switchboard-darwin-{arm64,x64}.tar.gz "$work/scripts/"

pkgbuild --nopayload --scripts "$work/scripts" \
  --identifier io.github.grffn9.model-switchboard --version "$version" "$work/app.pkg"
sed "s/@VERSION@/$version/" "$here/distribution.xml" > "$work/distribution.xml"
productbuild --distribution "$work/distribution.xml" --package-path "$work" \
  "$dist/ModelSwitchboard.pkg"
