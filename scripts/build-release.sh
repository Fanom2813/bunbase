#!/usr/bin/env bash
# The programs of a release, in dist-bin: one archive per system and their checksums. Then tries the one that runs here.
# TARGETS="linux-x64" builds fewer.
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf dist-bin && mkdir -p dist-bin
for target in ${TARGETS:-darwin-arm64 darwin-x64 linux-x64 linux-arm64}; do
  bun run build:binary --target="bun-$target" --outfile "dist-bin/bunbase-$target"
done

os=$(uname -s | tr '[:upper:]' '[:lower:]'); arch=$(uname -m); [ "$arch" = x86_64 ] && arch=x64; [ "$arch" = aarch64 ] && arch=arm64
bin=$PWD/dist-bin/bunbase-$os-$arch
dir=$(mktemp -d)
# it says its version, and its keys stay the same unless NODE_ENV=production
[ "$("$bin" --version)" = "$(bun -p 'require("./package.json").version')" ]
keys() { "$bin" keys --dir "$dir"; }
first=$(keys); live=$(NODE_ENV=production keys); sleep 2
[ -n "$first" ]
[ "$first" = "$(keys)" ]
[ "$live" != "$(NODE_ENV=production keys)" ]
# every engine can be installed by it, and starts
for engine in native wasm memory; do
  "$bin" engine install $engine --dir "$dir"
  "$bin" start --dir "$dir" --port 54999 > "$dir/log" 2>&1 & server=$!
  curl -sf --retry 60 --retry-delay 1 --retry-all-errors http://127.0.0.1:54999/health || { cat "$dir/log"; exit 1; }
  kill $server; wait $server || true
done

cd dist-bin
cp ../LICENSE ../THIRD_PARTY_NOTICES.md .
for f in bunbase-*; do tar czf "$f.tar.gz" "$f" LICENSE THIRD_PARTY_NOTICES.md; done
shasum -a 256 *.tar.gz > checksums.txt
