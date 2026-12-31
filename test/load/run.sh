#!/usr/bin/env bash
# Load test of one Bunbase build on a throwaway project. See README.md.
#   test/load/run.sh [plan]        plans are in traffic.js; default: quick
# BUNBASE       command to test (default: this source tree)
# F             scales the time of every phase, e.g. 0.2
# IDLE          seconds to go on recording after the load (default 10)
# SERVER_CORES, LOAD_CORES   keep server and k6 on their own cores (Linux), e.g. 0-2 and 3
# OUT           where the results go (default: load-results/<plan>-<time>)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); root=$(cd "$here/../.." && pwd)
plan=${1:-quick}; port=${PORT:-54581}; url=http://127.0.0.1:$port
bunbase=${BUNBASE:-bun $root/src/cli.ts}
command -v k6 > /dev/null || { echo "k6 is needed: https://grafana.com/docs/k6/latest/set-up/install-k6/" >&2; exit 1; }
if curl -s -o /dev/null "$url"; then echo "port $port is in use: set PORT" >&2; exit 1; fi
out=${OUT:-$PWD/load-results/${plan//[^a-zA-Z0-9-]/_}-$(date +%Y%m%d-%H%M%S)}; mkdir -p "$out"; out=$(cd "$out" && pwd)
work=$(mktemp -d); server=; recorder=; load=
cleanup() {
  for p in $load $recorder; do kill "$p" 2> /dev/null || true; done
  if [ -n "$server" ]; then
    kill -INT "$server" 2> /dev/null || true
    for _ in $(seq 60); do kill -0 "$server" 2> /dev/null || break; sleep 0.5; done
    if kill -0 "$server" 2> /dev/null; then echo "the server (process $server) did not stop; its files are in $work" >&2; return; fi
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

mkdir -p "$work/p/supabase"; cp -R "$here/project/." "$work/p/supabase/"
pin() { local cores=$1; shift; if [ -n "$cores" ]; then exec taskset -c "$cores" "$@"; else exec "$@"; fi; }
# shellcheck disable=SC2086 # the command may have arguments
(cd "$work/p" && export BUNBASE_FOREGROUND=1 && pin "${SERVER_CORES:-}" $bunbase start --port "$port") > "$work/server.log" 2>&1 < /dev/null &
server=$!
for _ in $(seq 200); do curl -sf -o /dev/null "$url/auth/v1/health" && break; kill -0 "$server" 2> /dev/null || break; sleep 0.3; done
curl -sf -o /dev/null "$url/auth/v1/health" || { echo "the server did not start:" >&2; tail -20 "$work/server.log" >&2; exit 1; }
keys=($(grep -oE 'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+' "$work/server.log"))
[ "${#keys[@]}" -ge 2 ] || { echo "no API keys in the server's output" >&2; exit 1; }

pgdata=$work/p/.bunbase/pgdata
if [ -r /proc/stat ] && [ -f "$pgdata/postmaster.pid" ]; then python3 "$here/record.py" "$server" "$pgdata" "$work/k6.pid" "$out/usage.tsv" & recorder=$!
else echo "memory and CPU are recorded only on Linux with the native engine"; fi

(export BASE=$url ANON=${keys[0]} SVC=${keys[1]} PLAN=$plan F=${F:-1} SUMMARY=$out/summary.json; pin "${LOAD_CORES:-}" k6 run --quiet "$here/traffic.js") > "$out/report.txt" 2>&1 &
load=$!; echo "$load" > "$work/k6.pid"
status=0; wait "$load" || status=$?
load=; : > "$work/k6.pid"; cat "$out/report.txt"
if [ -n "$recorder" ]; then sleep "${IDLE:-10}"; echo; head -1 "$out/usage.tsv"; tail -n +2 "$out/usage.tsv" | sort -t"$(printf '\t')" -k2 -n | tail -1; tail -1 "$out/usage.tsv"; echo "(the row with the most memory, then the last one)"; fi
if grep -qiE 'too many|out of memory|panic' "$work/server.log"; then echo "server log:"; grep -iE 'too many|out of memory|panic' "$work/server.log" | tail -5; fi
echo "results: $out"; exit "$status"
