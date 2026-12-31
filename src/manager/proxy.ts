/**
 * The web server in front (Caddy or nginx), told about every project so that nobody has to.
 *
 * Caddy takes changes while it runs, through its admin address on this computer: our routes are added to whatever it
 * serves, its files stay as they are, and it gets the certificates itself. nginx reads files: one file of ours goes into
 * the folder it includes. Where that is not allowed, the visitor gets the command that allows it.
 */
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isLocalName, ManagerError, stopProcess } from './projects.js'

/** A name, and the port on this computer that answers for it. */
export interface Site {
  host: string
  port: number
  /** a .localhost name that answers with HTTPS too; Caddy makes the certificate itself */
  localHttps?: boolean
}

export interface ProxyStatus {
  kind: 'caddy' | 'nginx' | null
  /** Caddy is on this computer, but does not run */
  canStart: boolean
  /** new names reach the proxy by themselves */
  automatic: boolean
  /** what went wrong the last time */
  error?: string
  /** a command that lets Bunbase do the rest */
  setup?: string
  /** names that are served by something else in the proxy already */
  taken: string[]
}

type Json = any

const LOOPBACK = ['127.0.0.0/8', '::1/128']
const ID = 'bunbase:'
const isOurs = (route: Json): boolean => typeof route?.['@id'] === 'string' && route['@id'].startsWith(ID)

/** Every host name a Caddy setup matches on, ours left out. */
function* otherHosts(node: Json): Generator<string> {
  if (Array.isArray(node)) for (const n of node) yield* otherHosts(n)
  else if (node && typeof node === 'object') {
    if (isOurs(node)) return
    if (Array.isArray(node.match)) for (const m of node.match) if (Array.isArray(m?.host)) yield* m.host
    for (const n of Object.values(node)) yield* otherHosts(n)
  }
}

/** Caddy's setup with exactly these sites of ours in it; everything else stays as it is. */
export function caddyConfig(current: Json, sites: Site[]): { config: Json; taken: string[] } {
  const config = structuredClone(current ?? {})
  const http = ((config.apps ??= {}).http ??= {})
  const servers: Record<string, Json> = (http.servers ??= {})
  const others = new Set(otherHosts(servers))
  const taken = sites.filter((s) => others.has(s.host)).map((s) => s.host)
  for (const s of Object.values(servers)) if (s.routes) s.routes = s.routes.filter((r: Json) => !isOurs(r))
  for (const secure of [true, false]) {
    const own = secure ? 'bunbase' : 'bunbase_http'
    const port = secure ? (http.https_port ?? 443) : (http.http_port ?? 80)
    const mine = sites.filter((s) => (secure ? !isLocalName(s.host) || s.localHttps : isLocalName(s.host)) && !others.has(s.host))
    if (servers[own] && !mine.length && !servers[own].routes?.length) delete servers[own]
    if (!mine.length) continue
    const listening = Object.values(servers).find((s) => s.listen?.some((l: string) => l === `:${port}` || l.endsWith(`:${port}`)))
    const server = listening ?? (servers[own] = { listen: [`:${port}`] })
    server.routes = [
      ...mine.map(({ host, port }) => ({
        // (a local name can be in both servers, and Caddy takes an id only once)
        '@id': `${ID}${secure && isLocalName(host) ? 'https:' : ''}${host}`,
        // a .localhost name means this computer, so nobody else may use it by sending it as the Host
        match: [{ host: [host], ...(isLocalName(host) ? { remote_ip: { ranges: LOOPBACK } } : {}) }],
        // (a change of the setup would end every open WebSocket at once)
        handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: `127.0.0.1:${port}` }], stream_close_delay: '5m' }],
        terminal: true,
      })),
      ...(server.routes ?? []),
    ]
    if (!secure) {
      const https = (server.automatic_https ??= {})
      https.skip = [...new Set([...(https.skip ?? []), ...mine.map((s) => s.host)])]
    }
  }
  return { config, taken }
}

type Ports = { http: number; https: number }
const NGINX_HEAD = `# Written by Bunbase, which overwrites it when a project changes.
map $http_upgrade $bunbase_connection { default upgrade; '' ''; }`
const nginxUpstream = (port: number | string) => `upstream bunbase_${port} { server 127.0.0.1:${port}; keepalive 16; }`

function nginxBlock(host: string, port: number | string, kind: 'plain' | 'local' | 'secure', ports: Ports): string {
  const proxy = `
    client_max_body_size 0;
    location / {
        proxy_pass http://bunbase_${port};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $bunbase_connection;
        proxy_request_buffering off;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }`
  const only = kind === 'local' ? `\n    ${LOOPBACK.map((r) => `allow ${r}; `).join('')}deny all;` : ''
  const plain = `server {
    listen ${ports.http};
    server_name ${host};${only}${kind === 'secure' ? `\n    location / { return 301 https://$host$request_uri; }` : proxy}
}`
  if (kind !== 'secure') return plain
  return `${plain}
server {
    listen ${ports.https} ssl;
    server_name ${host};
    ssl_certificate /etc/letsencrypt/live/${host}/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/${host}/privkey.pem;${proxy}
}`
}

const kindOf = (host: string, certs: string[]) => (isLocalName(host) ? 'local' : certs.includes(host) ? 'secure' : 'plain')

/** nginx's file with these sites. `certs`: the names that have a certificate. */
export function nginxConfig(sites: Site[], certs: string[] = [], ports: Ports = { http: 80, https: 443 }): string {
  const upstreams = [...new Set(sites.map((s) => s.port))].map(nginxUpstream)
  return `${[NGINX_HEAD, ...upstreams, ...sites.map(({ host, port }) => nginxBlock(host, port, kindOf(host, certs), ports))].join('\n')}\n`
}

const HELPER = '/usr/local/sbin/bunbase-nginx'

/**
 * The program that changes root's nginx for the manager. It belongs to root, and takes only lines of "name port kind":
 * a file of nginx's setup that this user could write would make them root. So it also refuses, each time, when anybody
 * but root can change nginx, a file or module its setup reads, or a folder above one. `check` as argument does only that.
 */
export function nginxHelper(nginx: { program: string; main: string; prefix: string }, file: string, ports: Ports = { http: 80, https: 443 }): string {
  const part = (name: string, text: string) => `${name}() { sed -e "s/@HOST@/$1/g" -e "s/@PORT@/$2/g" <<'END'\n${text}\nEND\n}`
  const block = (kind: 'plain' | 'local' | 'secure') => part(`${kind}_`, nginxBlock('@HOST@', '@PORT@', kind, ports))
  return `#!/bin/sh
# Bunbase: writes ${file} from lines of "name port kind", and reloads nginx.
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin; LC_ALL=C; export PATH LC_ALL
umask 022
cd / # modules may look for code where they are started
FILE='${file}'
NGINX='${nginx.program}'
MAIN='${nginx.main}'
PREFIX='${nginx.prefix}'
SELF='${HELPER}'
OWNER=0
TOP=/
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
# "conf <path>" is read for what it includes, "path <path>" is only looked at
printf '%s\\n' "path $SELF" "path $NGINX" "path $FILE" "conf $MAIN" > "$work/todo"; : > "$work/seen"
add() { grep -Fqx -- "$1" "$work/seen" || { printf '%s\\n' "$1" >> "$work/seen"; printf '%s\\n' "$1" >> "$work/next"; }; }
# What follows a directive, wherever it stands: read with and without comments, as rather a path too many than one missed.
# "!" stands for a path that is not plain (spaces, escapes), and for directives that make root's nginx load other code.
named() { { cat "$2"; echo; sed -E 's/(^|[[:space:];{}])#.*/\\1/' "$2"; } | tr -s '[:space:];{}' '\\n' | awk -v name="$1" -v q="'" '
  before && !/^#/ { a = substr($0, 1, 1); if (a == q || a == "\\"") { n = length($0); $0 = n > 1 && substr($0, n) == a ? substr($0, 2, n - 2) : "!" }; print /^[A-Za-z0-9_.\\/*?@:+,~-]+$/ ? $0 : "!" }
  { gsub("[\\"" q "]", ""); before = $0 == name }
  /^(perl_|lua_|js_|mruby_|passenger_|modsecurity_)|_by_lua/ { print "!" }'; }
unclear() { echo "$1 loads code or files in a way that cannot be checked, so nginx cannot be run as root for Bunbase" >&2; exit 3; }
while [ -s "$work/todo" ]; do
  : > "$work/next"
  while read -r what path; do
    at=$path
    while :; do
      if [ -L "$at" ] || [ -e "$at" ]; then
        [ -n "$(find "$at" -prune -user "$OWNER" \\( -type l -o ! -perm -020 ! -perm -002 \\))" ] || { echo "$at can be changed by others than root, so nginx cannot be run as root for Bunbase" >&2; exit 3; }
        if [ -L "$at" ]; then to=$(readlink "$at"); case "$to" in /*) ;; *) to="$(dirname "$at")/$to" ;; esac; add "path $to"; fi
      fi
      [ "$at" != "$TOP" ] && [ "$at" != / ] || break
      at=$(dirname "$at")
    done
    if [ "$what" = conf ] && [ -f "$path" ] && [ -r "$path" ]; then
      named include "$path" > "$work/names"
      while read -r name; do
        case "$name" in !) unclear "$path" ;; /*) ;; *) name="$(dirname "$MAIN")/$name" ;; esac
        for found in $name; do add "conf $found"; done
      done < "$work/names"
      named load_module "$path" > "$work/names"
      while read -r name; do
        # only modules that are known to run no other code
        printf '%s\\n' "\${name##*/}" | grep -Eqx 'ngx_((mail|stream)|(http|stream)_(geoip2?|image_filter|xslt_filter|brotli_(filter|static)|zstd_(filter|static)|headers_more_filter|cache_purge|echo|fancyindex|auth_pam|dav_ext|subs_filter|upstream_fair|uploadprogress))_module\\.so' || unclear "$path"
        case "$name" in /*) ;; *) name="$PREFIX/$name" ;; esac
        add "path $name"
      done < "$work/names"
    fi
  done < "$work/todo"
  mv "$work/next" "$work/todo"
done
[ "\${1-}" != check ] || exit 0
${part('head_', NGINX_HEAD)}
${part('upstream_', nginxUpstream('@PORT@'))}
${block('plain')}
${block('local')}
${block('secure')}
head_ x 0 > "$work/new"; : > "$work/blocks"; : > "$work/ports"
while read -r host port kind rest; do
  printf '%s\\n' "$host" | grep -Eqx '([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?' && [ "\${#host}" -le 253 ] || { echo "not a name: $host" >&2; exit 2; }
  printf '%s\\n' "$port" | grep -Eqx '[1-9][0-9]{3,4}' && [ "$port" -ge 1024 ] && [ "$port" -le 65535 ] || { echo "not a port: $port" >&2; exit 2; }
  [ -z "$rest" ] || { echo "too much on a line" >&2; exit 2; }
  case "$kind" in plain|local|secure) "\${kind}_" "$host" "$port" >> "$work/blocks" ;; *) echo "not a kind: $kind" >&2; exit 2 ;; esac
  echo "$port" >> "$work/ports"
done
sort -u "$work/ports" | while read -r port; do upstream_ x "$port" >> "$work/new"; done
cat "$work/blocks" >> "$work/new"
if [ -f "$FILE" ]; then cp "$FILE" "$work/old"; fi
cp "$work/new" "$FILE"
if "$NGINX" -t 2> "$work/said" && "$NGINX" -s reload 2>> "$work/said"; then exit 0; fi
if [ -f "$work/old" ]; then cp "$work/old" "$FILE"; else rm -f "$FILE"; fi
cat "$work/said" >&2
exit 1
`
}

/** Run once with sudo: puts the helper in place, and lets this user run it and nothing else. */
function nginxSetup(helper: string, user: string): string {
  return `#!/bin/sh
set -eu
[ "$(id -u)" = 0 ] || { echo 'Run this with sudo.' >&2; exit 1; }
umask 022
mkdir -p /usr/local/sbin
rm -f ${HELPER}
cat > ${HELPER} <<'BUNBASE_HELPER'
${helper}BUNBASE_HELPER
chown 0:0 ${HELPER}; chmod 755 ${HELPER}
${HELPER} check || { rm -f ${HELPER} /etc/sudoers.d/bunbase; exit 1; }
echo '${user} ALL=(root) NOPASSWD: ${HELPER} ""' > /etc/sudoers.d/bunbase
chmod 440 /etc/sudoers.d/bunbase
echo 'Done. Go back to Bunbase and press "Look again".'
`
}

const run = (cmd: string[], input = '') => {
  const p = Bun.spawnSync(cmd, { stdin: Buffer.from(input), stdout: 'pipe', stderr: 'pipe', timeout: 10_000 })
  return { ok: p.success, text: `${p.stdout}${p.stderr}`.trim() }
}

export interface ProxyOptions {
  /** for what the manager writes itself */
  home: string
  caddyAdmin?: string
  nginx?: string
  ports?: { http: number; https: number }
  log?: (m: string) => void
}

export class Proxy {
  status: ProxyStatus = { kind: null, canStart: false, automatic: false, taken: [] }
  private sites: Site[] = []
  private certs: string[] = []
  private admin: string
  private own?: Bun.Subprocess
  /** what the helper was given last */
  private sent?: string
  private timer?: ReturnType<typeof setInterval>
  private turn: Promise<unknown> = Promise.resolve()

  constructor(private opts: ProxyOptions) {
    if (opts.ports && opts.ports.http !== 80) this.httpPort = opts.ports.http
    this.admin = opts.caddyAdmin ?? process.env.BUNBASE_CADDY_ADMIN ?? 'http://127.0.0.1:2019'
  }

  /** Caddy forgets our routes when it is restarted or reads its file again, so this looks now and then. */
  watch(): void {
    this.timer = setInterval(() => void this.sync(), 15_000)
    this.timer.unref()
  }

  /** Make the proxy serve these names, and no others of ours. */
  sync(sites = this.sites, certs = this.certs): Promise<ProxyStatus> {
    this.sites = sites
    this.certs = certs
    const next = this.turn.then(async () => (this.status = await this.apply(this.sites, this.certs)))
    this.turn = next.catch(() => {})
    return next
  }

  private async apply(sites: Site[], certs: string[]): Promise<ProxyStatus> {
    const none: ProxyStatus = { kind: null, canStart: false, automatic: false, taken: [] }
    const failed = (kind: ProxyStatus['kind'], e: unknown): ProxyStatus => ({ ...none, kind, error: (e as Error).message })
    const answer = await this.ask('GET').catch(() => null)
    if (answer?.ok) return this.toCaddy(answer, sites).catch((e) => failed('caddy', e))
    const nginx = this.opts.nginx ?? process.env.BUNBASE_NGINX ?? Bun.which('nginx') ?? (existsSync('/usr/sbin/nginx') ? '/usr/sbin/nginx' : null)
    if (nginx) {
      try {
        const status = this.toNginx(nginx, sites, certs)
        if (status) return status
      } catch (e) {
        return failed('nginx', e)
      }
    }
    return { ...none, canStart: Bun.which('caddy') !== null }
  }

  // ── Caddy ────────────────────────────────────────────────────────────

  private ask(method: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(`${this.admin}/config/`, {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(method === 'GET' ? 2000 : 30_000),
    })
  }

  private async toCaddy(answer: Response, sites: Site[]): Promise<ProxyStatus> {
    for (let tries = 0; ; tries++) {
      const current = await answer.json()
      const { config, taken } = caddyConfig(current, sites)
      const done: ProxyStatus = { kind: 'caddy', canStart: false, automatic: true, taken }
      if (Bun.deepEquals(current ?? { apps: { http: { servers: {} } } }, config)) return done
      const tag = answer.headers.get('etag')
      const res = await this.ask('POST', config, tag ? { 'if-match': tag } : {})
      if (res.ok) return done
      // somebody else changed it in between
      if (res.status !== 412 || tries > 2) throw new Error(`Caddy did not take the change: ${(await res.text()).slice(0, 500)}`)
      answer = await this.ask('GET')
    }
  }

  /** Run Caddy from here, for a computer where nothing else does. It stops with the manager. */
  async startCaddy(): Promise<void> {
    const caddy = Bun.which('caddy')
    if (!caddy) throw new ManagerError('Caddy is not installed on this computer.')
    if (this.own) return
    const file = join(this.opts.home, 'caddy.json')
    const pidFile = join(this.opts.home, 'caddy.pid')
    if (existsSync(pidFile)) await stopProcess(Number(readFileSync(pidFile, 'utf8')) || 0, `--config ${file} `, 'SIGTERM')
    if ((await this.ask('GET').catch(() => null))?.ok) return // somebody runs one already
    const { http, https } = this.opts.ports ?? { http: 80, https: 443 }
    writeFileSync(
      file,
      JSON.stringify({
        // not saved: that would replace what this user's own Caddy remembers
        admin: { listen: new URL(this.admin).host, config: { persist: false } },
        apps: { http: { http_port: http, https_port: https, servers: {} }, pki: { certificate_authorities: { local: { install_trust: false } } } },
      })
    )
    const child = Bun.spawn([caddy, 'run', '--config', file], { stdin: 'ignore', stdout: 'ignore', stderr: Bun.file(join(this.opts.home, 'caddy.log')) })
    this.own = child
    writeFileSync(pidFile, String(child.pid))
    void child.exited.then(() => this.own === child && (this.own = undefined))
    for (let i = 0; i < 100; i++) {
      if (!this.own) break
      if ((await this.ask('GET').catch(() => null))?.ok) return
      await Bun.sleep(100)
    }
    const why = readFileSync(join(this.opts.home, 'caddy.log'), 'utf8').trim().split('\n').at(-1)?.slice(0, 400)
    await this.stopCaddy()
    throw new ManagerError(`Caddy did not start. ${why ?? ''}`)
  }

  /** Where plain HTTP is answered; undefined when it is the usual port. */
  httpPort?: number

  async stopCaddy(): Promise<void> {
    const child = this.own
    this.own = undefined
    child?.kill('SIGTERM')
    await child?.exited
  }

  // ── nginx ────────────────────────────────────────────────────────────

  private toNginx(nginx: string, sites: Site[], certs: string[]): ProxyStatus | null {
    const built = run([nginx, '-V']).text
    const prefix = /--prefix=(\S+)/.exec(built)?.[1] ?? '/usr/local/nginx'
    const main = resolve(prefix, /--conf-path=(\S+)/.exec(built)?.[1] ?? 'conf/nginx.conf')
    const text = readFileSync(main, 'utf8').replace(/#.*$/gm, '')
    const owner = this.nginxOwner(resolve(prefix, /^\s*pid\s+([^;]+);/m.exec(text)?.[1] ?? /--pid-path=(\S+)/.exec(built)?.[1] ?? 'logs/nginx.pid'))
    if (!owner) return null
    const folder = [...text.matchAll(/\binclude\s+["']?([^;"']+)\/\*(\.conf)?["']?\s*;/g)].map((m) => resolve(dirname(main), m[1])).find((d) => /conf\.d|sites-enabled|servers/.test(d))
    if (!folder) throw new Error(`${main} includes no folder like conf.d. Add this line inside its http { } block: include ${join(dirname(main), 'conf.d')}/*.conf;`)
    const file = join(folder, 'bunbase.conf')
    const status: ProxyStatus = { kind: 'nginx', canStart: false, automatic: true, taken: [] }
    if (owner === 'other') return this.throughHelper({ program: realpathSync(nginx), main, prefix }, file, sites, certs, status)
    const content = nginxConfig(sites, certs, this.opts.ports)
    const before = existsSync(file) ? readFileSync(file, 'utf8') : undefined
    if (before === content || (before === undefined && !sites.length)) return status

    writeFileSync(file, content)
    const test = run([nginx, '-t'])
    const reload = test.ok ? run([nginx, '-s', 'reload']) : test
    if (!reload.ok) {
      // nginx goes on with what it had, and so must the file, or its next start would fail
      if (before === undefined) rmSync(file, { force: true })
      else writeFileSync(file, before)
      throw new Error(`nginx did not take the change: ${reload.text.slice(-600)}`)
    }
    return status
  }

  /** root's nginx, changed by {@link nginxHelper}. */
  private throughHelper(nginx: Parameters<typeof nginxHelper>[0], file: string, sites: Site[], certs: string[], status: ProxyStatus): ProxyStatus {
    const user = userInfo().username
    if (![...Object.values(nginx), file].every((p) => /^[\w./+-]+$/.test(p)) || !/^[\w][\w.-]*$/.test(user)) throw new Error(`cannot be set up for the user ${user} with ${file}`)
    const helper = nginxHelper(nginx, file, this.opts.ports)
    if (!existsSync(HELPER) || readFileSync(HELPER, 'utf8') !== helper) {
      const safe = run(['sh', '-c', helper, 'sh', 'check'])
      if (!safe.ok) throw new Error(`${safe.text.slice(-600)}${existsSync(HELPER) ? `. An earlier setup is still there; remove it with: sudo rm -f ${HELPER} /etc/sudoers.d/bunbase` : ''}`)
      const script = join(this.opts.home, 'nginx-setup.sh')
      writeFileSync(script, nginxSetup(helper, user), { mode: 0o600 })
      return { ...status, automatic: false, setup: `sudo sh '${script}'` }
    }
    const lines = sites.map((s) => `${s.host} ${s.port} ${kindOf(s.host, certs)}\n`).join('')
    if (lines === this.sent || (this.sent === undefined && !lines && !existsSync(file))) return status
    const done = run(['sudo', '-n', HELPER], lines)
    if (!done.ok) throw new Error(`nginx did not take the change: ${done.text.slice(-600)}`)
    this.sent = lines
    return status
  }

  /** Whose the running nginx is; null when none runs. */
  private nginxOwner(pidFile: string): 'us' | 'other' | null {
    try {
      process.kill(Number(readFileSync(pidFile, 'utf8')), 0)
      return 'us'
    } catch (e) {
      return (e as { code?: string }).code === 'EPERM' ? 'other' : null
    }
  }

  async close(): Promise<void> {
    clearInterval(this.timer)
    await this.turn
    await this.stopCaddy()
  }
}

export interface AddressCheck {
  ok: boolean
  message: string
}

/** Open the address as a visitor would, and say what is missing. */
export async function checkAddress(host: string, kind: ProxyStatus['kind'], port?: number): Promise<AddressCheck> {
  const local = isLocalName(host)
  if (!local && !(await lookup(host).catch(() => null))) {
    return { ok: false, message: `${host} does not lead anywhere yet. Where you bought the domain, add an A record for it with this server's IP address. It can take a few minutes to be seen.` }
  }
  const scheme = local ? 'http' : 'https'
  const at = port ? `:${port}` : ''
  try {
    // (.localhost is always this computer, though not every system knows it)
    const url = local ? `http://127.0.0.1${at}/health` : `https://${host}${at}/health`
    const res = await fetch(url, { headers: local ? { host } : {}, redirect: 'manual', signal: AbortSignal.timeout(8000) })
    const body = (await res.json().catch(() => null)) as { name?: string } | null
    if (body?.name === 'bunbase') return { ok: true, message: `${scheme}://${host} works${local ? '.' : ', with HTTPS.'}` }
    return { ok: false, message: `${host} answers, but not from this project (status ${res.status}). Does the domain lead to this server?` }
  } catch (e) {
    const why = (e as Error).message
    if (local) return { ok: false, message: `${host} does not answer: ${why}` }
    const next =
      kind === 'nginx'
        ? `Get a certificate on the server, then press the button again: sudo certbot certonly --nginx -d ${host}`
        : 'Caddy gets the certificate by itself, usually within a minute of the domain leading to this server. Ports 80 and 443 have to be open.'
    return { ok: false, message: `HTTPS does not work yet (${why}). ${next}` }
  }
}

