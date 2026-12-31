#!/bin/bash
# Builds pgvector for the PostgreSQL that the native engine downloads: assets/pgvector/<target>.tar.gz, one per target.
# Needs zig (0.17), which compiles for every target from any computer. To renew: change the versions here and in
# src/node/native/added-extensions.ts, run this, then test/vector.test.ts with BUNBASE_TEST_ENGINE=native on a Mac and on Linux.
set -euo pipefail
VERSION=0.8.2 # what Supabase has for PostgreSQL 17
SHA256=69f4019389af05dc1c9548deb8628e62878e6e207c03907f2b8af2016472cdaa
PG=17.7.0
here=$(cd "$(dirname "$0")" && pwd)
work=${WORK:-$(mktemp -d)}
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }

[ -f "$work/src.tgz" ] || curl -sfL -o "$work/src.tgz" "https://github.com/pgvector/pgvector/archive/refs/tags/v$VERSION.tar.gz"
[ "$(sha "$work/src.tgz")" = "$SHA256" ] || { echo "pgvector's source is not what it was"; exit 1; }
tar xzf "$work/src.tgz" -C "$work"
src=$work/pgvector-$VERSION

build() { # <target> <zig target> <extension of a library> <linker flags>
  local name=postgresql-$PG-$1 out=$work/out-$1
  if [ ! -d "$work/$name/include/server" ]; then
    local url=https://github.com/theseus-rs/postgresql-binaries/releases/download/$PG/$name.tar.gz
    curl -sfL -o "$work/$name.tar.gz" "$url"
    # (the same digests as in src/node/native/engine.ts)
    grep -q "'$name': '$(sha "$work/$name.tar.gz")'" "$here/../../src/node/native/engine.ts" || { echo "$name: wrong checksum"; exit 1; }
    tar xzf "$work/$name.tar.gz" -C "$work" "$name/include"
  fi
  rm -rf "$out" && mkdir -p "$out/lib" "$out/share/extension"
  # pgvector's own flags, without -march=native: it chooses the fast paths by the processor it runs on
  zig cc -target "$2" -shared -fPIC -s -O2 -fno-strict-aliasing -fwrapv -fno-sanitize=undefined \
    -ftree-vectorize -fassociative-math -fno-signed-zeros -fno-trapping-math -fvisibility=hidden -w \
    -I "$work/$name/include/server" -I "$work/$name/include/internal" "$src"/src/*.c $4 -o "$out/lib/vector.$3"
  cp "$src"/sql/vector--*--*.sql "$src/vector.control" "$out/share/extension/"
  cp "$src/sql/vector.sql" "$out/share/extension/vector--$VERSION.sql"
  mkdir -p "$out/share/doc/pgvector" && cp "$src/LICENSE" "$out/share/doc/pgvector/"
  COPYFILE_DISABLE=1 tar -c --uid 0 --gid 0 --uname '' --gname '' -f - -C "$out" lib share | gzip -9n > "$here/$1.tar.gz"
  echo "$1: $(wc -c < "$here/$1.tar.gz") bytes"
}
mac='-Wl,-undefined,dynamic_lookup'
build x86_64-apple-darwin x86_64-macos.11.0 dylib "$mac" &
build aarch64-apple-darwin aarch64-macos.11.0 dylib "$mac" &
build x86_64-unknown-linux-gnu x86_64-linux-gnu.2.28 so "-lm" &
build aarch64-unknown-linux-gnu aarch64-linux-gnu.2.28 so "-lm" &
for job in $(jobs -p); do wait "$job"; done
