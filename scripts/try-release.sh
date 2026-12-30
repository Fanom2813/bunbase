#!/usr/bin/env bash
# Tries what build-release.sh made: both downloads have to start with every engine. TARGET as there.
# On GitHub this is a job of its own that cannot publish: installing the package brings in others that bun.lock does not hold.
set -euo pipefail
cd "$(dirname "$0")/.."
target=${TARGET:-linux-x64}
(cd dist-bin && shasum -a 256 -c checksums.txt)

version=$(bun -p 'require("./package.json").version')
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
tar xzf "dist-bin/bunbase-$target.tar.gz" -C "$work"
program=$work/bunbase-$target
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
aot=$(BUN_JSC_verboseDiskCache=1 "$program" --version 2>&1)
[[ $aot == *'Cache hit for sourceCode'* ]] || { echo "not compiled ahead of time: $aot"; exit 1; }
try program 54999 "$program"

BUN_INSTALL=$work/bun bun install -g "$PWD/dist-bin/bunbase.tgz"
try package 54989 "$work/bun/bin/bunbase"
