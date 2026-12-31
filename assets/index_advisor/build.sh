#!/bin/bash
# Builds Supabase's index_advisor and the hypopg it needs for the PostgreSQL that the native engine downloads:
# assets/index_advisor/<target>.tar.gz, one per target. Needs zig (0.17), which compiles for every target from any computer.
# To renew: change the versions here and in src/node/native/added-extensions.ts, run this, then test/index-advisor.test.ts
# with BUNBASE_TEST_ENGINE=native on a Mac and on Linux.
set -euo pipefail
ADVISOR=0.2.1 # what Supabase has for PostgreSQL 17
ADVISOR_SHA256=6c133823a080af302f6f98627442b1b0af70cf8843241abcd991ba22cea516f9
HYPOPG=1.4.6 # Supabase has 1.4.1: the same functions, without the later fixes of a crash and of a leak of protected data
HYPOPG_SHA256=29501c5815c6adfd6f63a08c00ecb61ae04d9355053e72b51b1acae5a9513a3e
PG=17.7.0
here=$(cd "$(dirname "$0")" && pwd)
work=${WORK:-$(mktemp -d)}
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }

fetch() { # <name> <version> <address> <checksum>
  curl -sfL -o "$work/$1.tgz" "$3"
  [ "$(sha "$work/$1.tgz")" = "$4" ] || { echo "the source of $1 is not what it was"; exit 1; }
  tar xzf "$work/$1.tgz" -C "$work"
}
fetch hypopg $HYPOPG "https://github.com/HypoPG/hypopg/archive/refs/tags/$HYPOPG.tar.gz" $HYPOPG_SHA256
fetch index_advisor $ADVISOR "https://github.com/supabase/index_advisor/archive/refs/tags/v$ADVISOR.tar.gz" $ADVISOR_SHA256
hypopg=$work/hypopg-$HYPOPG advisor=$work/index_advisor-$ADVISOR

build() { # <target> <zig target> <extension of a library> <linker flags>
  local name=postgresql-$PG-$1 out=$work/out-$1
  if [ ! -d "$work/$name/include/server" ]; then
    local url=https://github.com/theseus-rs/postgresql-binaries/releases/download/$PG/$name.tar.gz
    curl -sfL -o "$work/$name.tar.gz" "$url"
    # (the same digests as in src/node/native/engine.ts)
    grep -q "'$name': '$(sha "$work/$name.tar.gz")'" "$here/../../src/node/native/engine.ts" || { echo "$name: wrong checksum"; exit 1; }
    tar xzf "$work/$name.tar.gz" -C "$work" "$name/include"
  fi
  rm -rf "$out" && mkdir -p "$out/lib" "$out/share/extension" "$out/share/doc/hypopg" "$out/share/doc/index_advisor"
  zig cc -target "$2" -shared -fPIC -s -O2 -fno-strict-aliasing -fwrapv -fno-sanitize=undefined -fvisibility=hidden -w \
    -I "$hypopg" -I "$work/$name/include/server" -I "$work/$name/include/internal" \
    "$hypopg"/*.c "$hypopg"/import/*.c $4 -o "$out/lib/hypopg.$3"
  cp "$hypopg/hypopg--$HYPOPG.sql" "$hypopg/hypopg.control" "$advisor"/index_advisor--*.sql "$advisor/index_advisor.control" "$out/share/extension/"
  cp "$hypopg/LICENSE" "$out/share/doc/hypopg/"
  cp "$advisor/LICENSE" "$out/share/doc/index_advisor/"
  COPYFILE_DISABLE=1 tar -c --uid 0 --gid 0 --uname '' --gname '' -f - -C "$out" lib share | gzip -9n > "$here/$1.tar.gz"
  echo "$1: $(wc -c < "$here/$1.tar.gz") bytes $(sha "$here/$1.tar.gz")"
}
mac='-Wl,-undefined,dynamic_lookup'
build x86_64-apple-darwin x86_64-macos.11.0 dylib "$mac" &
build aarch64-apple-darwin aarch64-macos.11.0 dylib "$mac" &
build x86_64-unknown-linux-gnu x86_64-linux-gnu.2.28 so "-lm" &
build aarch64-unknown-linux-gnu aarch64-linux-gnu.2.28 so "-lm" &
for job in $(jobs -p); do wait "$job"; done
