# Load test

Mixed traffic of 50 signed-in users against one Bunbase build: lists, single rows, `getUser`, inserts, updates, deletes, public downloads,
uploads, a database function and password sign-ins, on a table with row level security, while 50 sockets listen for live updates.

It is not part of `bun test`: it needs [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/), and takes a computer's full attention.

```sh
test/load/run.sh                                         # this source tree, half a minute
BUNBASE=/path/to/bunbase test/load/run.sh steps          # a built binary
SERVER_CORES=0-2 LOAD_CORES=3 test/load/run.sh changing  # server and k6 on their own cores (Linux)
test/load/run.sh burst:2000:30:write,calm:200:30:read    # your own phases
```

| Plan | Takes | Answers |
|---|---|---|
| `quick` | 28 s | does the test itself work? |
| `steps` | 12.5 min | where does it get slow? 250 to 3,000 requests per second |
| `limit` | 4 min | past the limit (3,500 to 6,000), then back to 500: does it fail, does it recover? |
| `changing` | 23.5 min | quiet, busy, slopes and sudden bursts, while the mix of reads and writes changes |
| `live` | 47 s | how late do live updates come, and do all arrive? |
| `live-deletes` | 47 s | the same with rows deleted soon after |

The server runs on a new project in a temporary folder, which is removed at the end. `load-results/` gets `report.txt` (speed per phase and per
kind of request), `summary.json` (all of k6's numbers) and, on Linux, `usage.tsv` (memory, CPU and open files every 5 seconds). `F=0.2` makes
every phase shorter, `IDLE=300` records for 5 minutes after the load to see memory come back; the rest is at the top of `run.sh`.

## Reading the results

- `dropped` are requests k6 did not send, because 800 were already waiting or it was short of CPU itself. Many of them mean the asked rate was not reached.
- k6 on the same computer takes CPU from the server. Give each its own cores.
- On a rented server look at `box_steal`: CPU the host gave to others. Above a few percent, the numbers are about the host.
- Only in the `live` plan must `heard` equal `inserted`. Elsewhere it is a little lower: rows added before a socket has subscribed are not told, nor, as in
  Supabase, rows deleted before their permission check.

## Results

v0.2.1, Linux x64 binary, 2026-12-31, on a rented server with 4 shared CPU cores and 8 GB: server on three cores, k6 on the fourth.
**No request failed** in about 3.1 million.

| Asked per second | Handled | Average | 95% within | Most memory so far |
|---|---|---|---|---|
| 1,000 | 954 | 6 ms | 32 ms | 113 MB |
| 2,000 | 1,969 | 11 ms | 44 ms | 117 MB |
| 2,500 | 2,405 | 54 ms | 184 ms | 122 MB |
| 3,000 | 2,788 | 47 ms | 160 ms | 138 MB |
| 3,500 | 3,367 | 26 ms | 88 ms | 138 MB |
| 4,000 | 2,895 | 162 ms | 416 ms | 154 MB |
| 5,000 | 3,001 | 218 ms | 472 ms | 224 MB |
| 6,000 | 3,011 | 229 ms | 520 ms | 291 MB |
| back to 500 | 485 | 8 ms | 20 ms | |

- The limit there is about 3,000 to 3,400 requests per second. Bunbase's main thread is full first; PostgreSQL has room left.
- `changing`: bursts and quiet spells were handled well for 11 minutes (3,248 per second in a burst, 57 ms on average). Then the host took 50 to 60%
  of the CPU: 800 to 1,150 per second, 400 to 800 ms on average, the slowest upload 15.8 s.
- Memory: 50 MB at the start, 90 to 110 MB in normal traffic, 325 MB at most, 75 MB three minutes after the end. PostgreSQL: 45 to 55 MB.
- Live updates on a table with row level security fell behind at about 300 new rows per second, as each change was checked in a trip of its own. In the `live`
  plan, on the same server: 3 to 7.5 seconds late in the middle and 11 at most up to v0.2.3, 0.1 to 0.5 seconds and 1.2 at most since v0.2.4, which checks
  the waiting changes together. All arrived in every run.
