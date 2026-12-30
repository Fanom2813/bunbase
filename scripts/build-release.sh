#!/usr/bin/env bash
# What a release offers, in dist-bin, for a Linux server:
#   bunbase-linux-x64.tar.gz  one program, compiled ahead of time (AOT), that needs nothing installed
#   bunbase.tgz               the same as a package, not compiled, for a server that has Bun
# and their checksums. scripts/try-release.sh tries them. TARGET=darwin-x64 makes the program of a Mac instead.
set -euo pipefail
cd "$(dirname "$0")/.."
target=${TARGET:-linux-x64}
rm -rf dist-bin && mkdir -p dist-bin
bun run build
bun run build:binary --target="bun-$target" --outfile "dist-bin/bunbase-$target"
bun pm pack --ignore-scripts --filename dist-bin/bunbase.tgz > /dev/null

cd dist-bin
cp ../LICENSE ../THIRD_PARTY_NOTICES.md .
tar czf "bunbase-$target.tar.gz" "bunbase-$target" LICENSE THIRD_PARTY_NOTICES.md
shasum -a 256 "bunbase-$target.tar.gz" bunbase.tgz > checksums.txt
