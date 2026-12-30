#!/bin/sh
# Builds Bunbase from this project, compiled ahead of time, and puts it in place of the installed one.
# Another folder than /usr/local/bin: BUNBASE_INSTALL_DIR.
set -eu
cd "$(dirname "$0")/.."
to=${BUNBASE_INSTALL_DIR:-/usr/local/bin}
[ -d "$to" ] && [ -w "$to" ] || { echo "$to cannot be written to. Choose another folder with BUNBASE_INSTALL_DIR." >&2; exit 1; }
before=$("$to/bunbase" --version 2>/dev/null || echo none)

bun run build:binary
new=$(dist-bin/bunbase --version) # one that does not start is not installed

# moved in one step, so that a Bunbase that runs keeps the file it started from
trap 'rm -f "$to/bunbase.new"' EXIT
cp dist-bin/bunbase "$to/bunbase.new"
mv "$to/bunbase.new" "$to/bunbase"

echo
echo "Installed in $to/bunbase: $new (before: $before)"
[ -z "$(git status --porcelain -- src package.json 2>/dev/null)" ] || echo 'It has changes that are not committed, which its version does not show.'
if pgrep -f "^$to/bunbase|^bunbase( |\$)" > /dev/null; then echo 'A Bunbase is running from before: it starts the new one by itself within a minute (projects are offline for a few seconds). To do it now, press Restart Bunbase in its Server settings.'; fi
