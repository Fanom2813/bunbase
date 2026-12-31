"""Every 5 seconds: memory, CPU and open files of Bunbase and its PostgreSQL. Linux only (/proc). Started by run.sh.
Usage: record.py <pid of Bunbase> <pgdata> <file with k6's pid> <output.tsv>"""
import os, sys, time

server, pgdata, k6_file, path = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
hz, low_disk = os.sysconf('SC_CLK_TCK'), 150 << 20


def read(name):
    try:
        with open(name) as f:
            return f.read()
    except OSError:
        return ''


def pss(pid):
    """Real memory in MB: shared pages are counted once over all processes."""
    return sum(int(l.split()[1]) for l in read(f'/proc/{pid}/smaps_rollup').splitlines() if l.startswith(('Pss:', 'SwapPss:'))) / 1024


def stat(pid):
    text = read(f'/proc/{pid}/stat')
    return text.rsplit(')', 1)[1].split() if text else None


def cpu(pid):
    s = stat(pid)
    return sum(int(x) for x in s[11:15]) if s else 0


def children(pid):
    return [p for p in os.listdir('/proc') if p.isdigit() and (s := stat(p)) and s[1] == str(pid)]


last = None
with open(path, 'w', buffering=1) as out:
    print('time', 'bunbase_mb', 'bunbase_peak_mb', 'postgres_mb', 'postgres_processes', 'bunbase_cpu', 'postgres_cpu', 'k6_cpu', 'box_busy', 'box_steal', 'open_files', 'free_disk_mb', sep='\t', file=out)
    while os.path.exists(f'/proc/{server}'):
        now = time.time()
        postgres = int((read(f'{pgdata}/postmaster.pid') or '0').splitlines()[0])
        kids = children(postgres) if postgres else []
        load = read(k6_file).strip()
        box = [int(x) for x in read('/proc/stat').splitlines()[0].split()[1:9]]
        used = [cpu(server), cpu(postgres) + sum(map(cpu, kids)), cpu(load) if load else 0, sum(box), box[3] + box[4], box[7]]
        disk = os.statvfs(pgdata)
        free = disk.f_bavail * disk.f_frsize
        if last:
            secs, d = now - last[0], [max(0, a - b) for a, b in zip(used, last[1])]
            peak = next((int(l.split()[1]) / 1024 for l in read(f'/proc/{server}/status').splitlines() if l.startswith('VmHWM')), 0)
            try:
                files = len(os.listdir(f'/proc/{server}/fd'))
            except OSError:
                break
            total = max(1, d[3])
            row = [now, pss(server), peak, pss(postgres) + sum(map(pss, kids)), len(kids), *(x / hz / secs * 100 for x in d[:3]), (1 - d[4] / total) * 100, d[5] / total * 100, files, free >> 20]
            print(*(f'{x:.0f}' for x in row), sep='\t', file=out)
        if free < low_disk and load:
            print('# low disk: load stopped', file=out)
            try:
                os.kill(int(load), 15)
            except OSError:
                pass
        last = (now, used)
        time.sleep(5)
