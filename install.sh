#!/bin/sh
# Installs Bunbase from its latest GitHub release:
#   curl -fsSL https://raw.githubusercontent.com/Fanom2813/bunbase/main/install.sh | sh
# Options (environment): BUNBASE_VERSION=v0.1.2  BUNBASE_BIN_DIR=/some/folder
set -eu

REPO="Fanom2813/bunbase"
say() { printf '  %s\n' "$*"; }
die() { printf '\n  error: %s\n\n' "$*" >&2; exit 1; }

command -v curl >/dev/null 2>&1 || die "curl is needed"
os=$(uname -s); arch=$(uname -m)
if [ -n "${BUNBASE_VERSION:-}" ]; then base="https://github.com/$REPO/releases/download/$BUNBASE_VERSION"; else base="https://github.com/$REPO/releases/latest/download"; fi

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT INT TERM

if [ "$os" = Linux ] && { [ "$arch" = x86_64 ] || [ "$arch" = amd64 ]; }; then
  say "downloading bunbase for Linux x64"
  curl -fsSL "$base/bunbase-linux-x64.tar.gz" -o "$tmp/b.tar.gz" || die "download failed ($base/bunbase-linux-x64.tar.gz)"
  if curl -fsSL "$base/checksums.txt" -o "$tmp/sums" 2>/dev/null; then
    want=$(grep ' bunbase-linux-x64.tar.gz$' "$tmp/sums" | cut -d' ' -f1 || true)
    if [ -n "$want" ]; then
      have=$( (sha256sum "$tmp/b.tar.gz" 2>/dev/null || shasum -a 256 "$tmp/b.tar.gz") | cut -d' ' -f1)
      [ "$want" = "$have" ] || die "the download does not match its checksum"
    fi
  fi
  tar -xzf "$tmp/b.tar.gz" -C "$tmp" bunbase-linux-x64
  dir=${BUNBASE_BIN_DIR:-}
  if [ -z "$dir" ]; then
    if [ -w /usr/local/bin ]; then dir=/usr/local/bin
    elif [ "$(id -u)" != 0 ] && command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then dir=/usr/local/bin; use_sudo=1
    else dir="$HOME/.local/bin"; fi
  fi
  if [ "${use_sudo:-}" = 1 ]; then sudo install -m 755 "$tmp/bunbase-linux-x64" "$dir/bunbase"
  else mkdir -p "$dir" && install -m 755 "$tmp/bunbase-linux-x64" "$dir/bunbase"; fi
elif command -v bun >/dev/null 2>&1; then
  say "downloading the package for Bun ($os $arch)"
  bun install -g "$base/bunbase.tgz" || die "bun install failed"
  dir=$(dirname "$(command -v bunbase 2>/dev/null || echo "$HOME/.bun/bin/bunbase")")
else
  die "there is no ready program for $os $arch. Install Bun (https://bun.sh) and run this again, or build it: https://github.com/$REPO"
fi

say "installed: $dir/bunbase"
case ":$PATH:" in *":$dir:"*) ;; *) say "add it to your PATH:  export PATH=\"$dir:\$PATH\"" ;; esac
printf '\n  Next:\n    bunbase                     the manager, in the browser\n    bunbase service install     keep it running, and start it at boot\n\n  (Not as root: PostgreSQL refuses that. Use an ordinary user.)\n\n'
