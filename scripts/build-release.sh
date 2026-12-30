#!/usr/bin/env bash
# What a release offers, in dist-bin, for a Linux server:
#   bunbase-linux-x64.tar.gz  one program, compiled ahead of time (AOT), that needs nothing installed
#   bunbase.tgz               the same as a package, not compiled, for a server that has Bun
# and their checksums. Both are tried before they count as built. TARGET=darwin-x64 makes and tries the program of a Mac instead.
set -euo pipefail
cd "$(dirname "$0")/.."
target=${TARGET:-linux-x64}
rm -rf dist-bin && mkdir -p dist-bin
bun run build
bun run build:binary --target="bun-$target" --outfile "dist-bin/bunbase-$target"
bun pm pack --ignore-scripts --filename dist-bin/bunbase.tgz > /dev/null

version=$(bun -p 'require("./package.json").version')
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
try() { # <name> <port> <command>
  local dir=$work/$1 port=$2 bin=$3 first live engine server
  mkdir -p "$dir"
  # it says its version, and its keys stay the same unless NODE_ENV=production
  [ "$("$bin" --version)" = "$version" ]
  keys() { "$bin" keys --dir "$dir"; }
  first=$(keys); live=$(NODE_ENV=production keys); sleep 2
  [ -n "$first" ]
  [ "$first" = "$(keys)" ]
  [ "$live" != "$(NODE_ENV=production keys)" ]
  # every engine can be installed by it, and starts
  for engine in native wasm memory; do
    "$bin" engine install $engine --dir "$dir"
    "$bin" start --dir "$dir" --port "$port" > "$dir/log" 2>&1 & server=$!
    curl -sf --retry 60 --retry-delay 1 --retry-all-errors "http://127.0.0.1:$port/health" || { cat "$dir/log"; exit 1; }
    kill $server; wait $server || true
  done
  echo "$1 works"
}

# the program really runs the code that was compiled ahead of time: without it, Bun reports no hit
aot=$(BUN_JSC_verboseDiskCache=1 "dist-bin/bunbase-$target" --version 2>&1)
[[ $aot == *'Cache hit for sourceCode'* ]] || { echo "not compiled ahead of time: $aot"; exit 1; }
try program 54999 "$PWD/dist-bin/bunbase-$target"

BUN_INSTALL=$work/bun bun install -g "$PWD/dist-bin/bunbase.tgz"
try package 54989 "$work/bun/bin/bunbase"

cd dist-bin
cp ../LICENSE ../THIRD_PARTY_NOTICES.md .
tar czf "bunbase-$target.tar.gz" "bunbase-$target" LICENSE THIRD_PARTY_NOTICES.md
shasum -a 256 "bunbase-$target.tar.gz" bunbase.tgz > checksums.txt
