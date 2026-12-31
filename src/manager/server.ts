/** The manager's web server: login, its pages, and one Studio for all projects. */
import { createHmac } from 'node:crypto'
import { join } from 'node:path'
import { randomBytes, safeEqualBytes } from '../crypto.js'
import { LOGO_SVG } from '../studio/logo.js'
import { STYLESHEET } from '../studio/ui.js'
import { ORG, PROJECT } from '../studio/api.js'
import { openStudio } from '../studio/release.js'
import type { StudioPack } from '../studio/pack.js'
import { isCrossOrigin, isLoopback, SECURITY, studioPages } from '../studio/server.js'
import { enterPage, newPage, projectPage, projectsPage, restartPage, serverPage, settingsPath, type Notice, type ProjectView } from './pages.js'
import { ConfigError } from '../node/config-toml.js'
import { hostName, isLocalName, ManagerError, type Folder, type Project, type Projects } from './projects.js'
import { checkAddress, type Proxy, type Site } from './proxy.js'

const COOKIE = 'bunbase_session'
const SESSION_DAYS = 30
/** Wrong passwords an address may give in {@link WINDOW}. */
const TRIES = 10
const WINDOW = 10 * 60_000

/**
 * Runs before Studio's own code. Its pages for organizations are made for Supabase's hosted service:
 * their addresses open the manager's pages instead. (`default` is what Studio's logo leads to.) An ended login leads to the login page.
 */
const INJECT = `<script>window.bunbaseManager=1;(()=>{const own=p=>p==='/'||/^\\/(org|organizations|projects|project\\/default)(\\/|$)/.test(p)?'/':/^\\/new(\\/|$)/.test(p)?'/new':'';
for(const k of ['pushState','replaceState']){const f=history[k];history[k]=function(s,t,u){const to=u==null?'':own(new URL(u,location.href).pathname);if(to)return location.assign(to);return f.apply(this,arguments)}}
const get=window.fetch;window.fetch=async(...a)=>{const r=await get(...a);if(r.status===401&&r.headers.get('x-bunbase-login'))location.assign('/login?next='+encodeURIComponent(location.pathname));return r}})()</script>`

export interface ManagerOptions {
  port: number
  host?: string
  projects: Projects
  proxy: Proxy
  log?: (m: string) => void
  pages?: () => Promise<StudioPack>
  /** The program this runs in, if it can start itself again. */
  program?: Program
}

export interface Program {
  version: string
  /** the version a restart leads to, which an update may have changed; undefined when it does not start */
  installed(): Promise<string | undefined>
  /** closes everything, and starts again at the same port */
  restart(): void
  /** closes everything */
  quit(): void
}

export interface RunningManager {
  url: string
  port: number
  /** where the first password is set, with the token that allows it */
  setupUrl: string
  close(): Promise<void>
}

const redirect = (to: string, headers: Record<string, string> = {}): Response => new Response(null, { status: 303, headers: { location: to, ...headers } })
/** Only a path of ours: a link must not lead away after the login. */
const ownPath = (p: string | null): string => (p && /^\/(?![/\\])[\w\-./]*$/.test(p) ? p : '/')

/** What a manager answers to a random question, to show that it is this user's before anything secret is sent to it. With the
 * port, so that a program at another one cannot pass the question on. */
export const managerProof = (secret: string, port: number, nonce: string): string => createHmac('sha256', secret).update(`manager:${port}:${nonce}`).digest('hex')

/** What the command line shows instead of a password. */
export const cliToken = (secret: string): string => createHmac('sha256', secret).update('command line').digest('hex')

export function startManager(opts: ManagerOptions): RunningManager {
  const { projects, proxy } = opts
  const { settings } = projects
  const log = opts.log ?? (() => {})
  const host = opts.host ?? '127.0.0.1'
  const setupToken = randomBytes(16).toHex()
  const failures = new Map<string, { count: number; since: number }>()
  /** shown once, on the next page of this browser */
  const notices = new Map<string, Notice>()

  let pack: Promise<StudioPack> | undefined
  const open = () => (pack ??= (opts.pages ?? (() => openStudio(log)))().catch((e) => ((pack = undefined), Promise.reject(e))))
  const studio = studioPages(open, log, INJECT)
  /** Studio's stylesheet, which our pages use too */
  let css: string | undefined
  void open().then(
    (p) => (css = p.find(STYLESHEET)),
    (e: Error) => log(`Studio's pages are not available: ${e.message}`)
  )

  // ── login ────────────────────────────────────────────────────────────

  const sign = (until: number) => createHmac('sha256', settings.secret).update(`session:${until}`).digest('hex')
  const session = (req: Request): Record<string, string> => {
    const until = Date.now() + SESSION_DAYS * 86_400_000
    // (a .localhost name answers without HTTPS too, where a browser would neither send nor replace a Secure cookie)
    const secure = req.headers.get('x-forwarded-proto') === 'https' && !isLocalName(new URL(req.url).hostname) ? '; Secure' : ''
    return { 'set-cookie': `${COOKIE}=${until}.${sign(until)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86_400}${secure}` }
  }
  const cookie = (req: Request) => req.headers.get('cookie')?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`))?.[1]
  const isSignedIn = (req: Request): boolean => {
    const [until, given = ''] = cookie(req)?.split('.') ?? []
    return Number(until) > Date.now() && safeEqualBytes(Buffer.from(given), Buffer.from(sign(Number(until))))
  }
  /** Behind a proxy on this computer the visitor's address is the last one it wrote down. */
  const visitor = (req: Request, address = ''): string => (isLoopback(address.replace(/^::ffff:/, '')) && req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim()) || address

  async function isPassword(given: string, from: string): Promise<boolean> {
    const now = Date.now()
    for (const [k, f] of failures) if (now - f.since > WINDOW) failures.delete(k)
    const f = failures.get(from) ?? { count: 0, since: now }
    if (f.count >= TRIES) throw new ManagerError('Too many wrong passwords. Try again in 10 minutes.')
    // counted before the slow check, so that many at once do not get past the limit
    f.count++
    failures.set(from, f)
    const ok = await Bun.password.verify(given.slice(0, 1000), settings.password!)
    if (ok) failures.delete(from)
    return ok
  }

  async function setPassword(given: string): Promise<void> {
    if (given.length < 8) throw new ManagerError('The password needs at least 8 characters.')
    settings.password = await Bun.password.hash(given.slice(0, 1000))
    settings.secret = randomBytes(32).toHex()
    projects.save()
  }

  // ── addresses ────────────────────────────────────────────────────────

  let port = opts.port
  /** (a paused project keeps its names: they answer 502, where another site of the proxy could answer instead) */
  const sites = (): Site[] => {
    const own = projects.managerHost()
    const all = [...(own ? [{ host: own, port }] : []), ...projects.list().flatMap((p) => projects.hosts(p).map((h) => ({ host: h, port: p.port })))]
    return settings.localHttps ? all.map((s) => (isLocalName(s.host) ? { ...s, localHttps: true } : s)) : all
  }
  /** A name as the browser opens it. */
  const link = (name: string): string => `${isLocalName(name) && !(settings.localHttps && proxy.status.kind === 'caddy') ? 'http' : 'https'}://${name}`
  const links = (p: Project) => projects.hosts(p).map((name) => ({ host: name, url: link(name) }))
  const connect = async () => {
    const before = proxy.status.error
    const status = await proxy.sync(sites(), settings.nginxCerts ?? [])
    if (status.error && status.error !== before) log(`${status.kind}: ${status.error}`)
  }
  projects.onChange = () => void connect()

  /** Try the address; with nginx, use a certificate that has come since. */
  async function check(name: string): Promise<Notice> {
    await connect()
    if (proxy.status.kind === 'nginx' && !isLocalName(name) && !settings.nginxCerts?.includes(name)) {
      settings.nginxCerts = [...(settings.nginxCerts ?? []), name]
      await connect()
      if (proxy.status.error) {
        // nginx refuses a certificate that is not there
        settings.nginxCerts = settings.nginxCerts.filter((h) => h !== name)
        await connect()
      }
      projects.save()
    }
    const { ok, message } = await checkAddress(name, proxy.status.kind, isLocalName(name) ? proxy.httpPort : undefined)
    return { ok, text: message }
  }

  // ── pages ────────────────────────────────────────────────────────────

  const view = (p: Project): ProjectView => ({ ...p, ...projects.state(p.ref), url: projects.apiUrl(p), hosts: links(p) })
  const states = () => JSON.stringify(projects.list().map((p) => [p.ref, projects.state(p.ref).state]))
  const html = (body: string, status = 200): Response => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })

  async function page(req: Request, url: URL): Promise<Response | undefined> {
    const key = cookie(req) ?? ''
    const notice = () => {
      const n = notices.get(key)
      notices.delete(key)
      return n
    }
    if (url.pathname === '/') return html(projectsPage(projects.list().map(view), states(), css, notice(), proxy.status))
    if (url.pathname === '/new') return html(newPage(css, '', undefined, projects.engines()))
    if (url.pathname === '/server') {
      await connect()
      const own = projects.managerHost()
      return html(serverPage(settings, own && !proxy.status.taken.includes(own) ? link(own) : undefined, proxy.status, css, notice(), opts.program && { version: opts.program.version, installed: await opts.program.installed() }))
    }
    if (url.pathname === '/manager/states') return new Response(states(), { headers: { 'cache-control': 'no-store' } })
    const p = projects.get(/^\/projects\/([^/]+)$/.exec(url.pathname)?.[1] ?? '')
    if (!p) return
    const at = settingsPath(view(p))
    return at === url.pathname ? html(projectPage(view(p), proxy.status, states(), css, notice())) : redirect(at)
  }

  /** Changes what is given, and says how that went. New addresses start the project again; a name alone does not cut off its apps. */
  async function change(p: Project, to: { name?: string; domain?: string; siteUrl?: string }): Promise<Notice> {
    const next: Partial<Project> = {}
    if (to.name !== undefined) {
      next.name = to.name.trim()
      if (!next.name || next.name.length > 60) throw new ManagerError('The name needs 1 to 60 characters.')
    }
    if (to.domain !== undefined) {
      next.domain = to.domain.trim() ? hostName(to.domain.trim()) : undefined
      if (next.domain) projects.refuseTaken(next.domain, p.ref)
    }
    if (to.siteUrl !== undefined) {
      const site = to.siteUrl.trim() ? URL.parse(to.siteUrl.trim()) : null
      if (to.siteUrl.trim() && !(site && /^https?:$/.test(site.protocol))) throw new ManagerError("Your app's address must start with https:// or http://.")
      next.siteUrl = site?.href.replace(/\/$/, '')
    }
    const checks = next.domain && next.domain !== p.domain
    const moves = ('domain' in next && next.domain !== p.domain) || ('siteUrl' in next && next.siteUrl !== p.siteUrl)
    Object.assign(p, next)
    projects.save()
    if (!moves) return { ok: true, text: 'Saved.' }
    await projects.restart(p.ref)
    await connect()
    return checks && !p.paused ? await check(next.domain!) : { ok: true, text: 'Saved.' }
  }
  async function checkProject(p: Project, name: string): Promise<Notice> {
    if (!projects.hosts(p).includes(name)) throw new ManagerError('That is not an address of this project.')
    if (p.paused) throw new ManagerError('The project is paused. Resume it first.')
    return check(name)
  }

  /** What a form asks for. Returns where to go next, and what to say there. */
  async function act(path: string, form: Map<string, string>, from: string): Promise<{ to: string; say?: Notice; headers?: (req: Request) => Record<string, string> }> {
    const field = (name: string) => (form.get(name) ?? '').trim()
    if (path === '/new') {
      projects.create(field('name'), field('engine'))
      await connect()
      return { to: '/' }
    }
    if (path === '/server/proxy') {
      await connect()
      return { to: '/server' }
    }
    if (path === '/server/check') {
      if (!settings.managerDomain) throw new ManagerError('The manager has no address of its own yet.')
      return { to: '/server', say: await check(settings.managerDomain) }
    }
    if (path === '/server/caddy') {
      await proxy.startCaddy()
      settings.ownCaddy = true
      projects.save()
      await connect()
      return { to: '/server' }
    }
    if (path === '/server/https') {
      settings.localHttps = field('on') === '1' || undefined
      projects.save()
      await connect()
      return { to: '/server' }
    }
    if (path === '/server/save') {
      const base = field('baseDomain').toLowerCase()
      const baseDomain = base === 'localhost' ? base : hostName(base)
      const managerDomain = field('managerDomain') ? hostName(field('managerDomain')) : undefined
      const all = projects.list()
      for (const p of all) {
        const name = `${p.ref}.${baseDomain}`
        if (name === managerDomain || all.some((o) => o.ref !== p.ref && o.domain === name)) throw new ManagerError(`${name} would belong to two at once.`)
        if (p.domain && p.domain === managerDomain) throw new ManagerError(`${managerDomain} already belongs to the project ${p.name}.`)
      }
      const before = new Map(all.map((p) => [p.ref, projects.apiUrl(p)]))
      const managerBefore = settings.managerDomain
      Object.assign(settings, { baseDomain, managerDomain })
      projects.save()
      for (const p of all) if (projects.apiUrl(p) !== before.get(p.ref)) void projects.restart(p.ref)
      const changed = managerDomain !== managerBefore
      await connect()
      return { to: '/server', say: managerDomain && changed ? await check(managerDomain) : { ok: true, text: 'Saved.' } }
    }
    if (path === '/server/password') {
      if (!(await isPassword(form.get('current') ?? '', from))) throw new ManagerError('The current password is not right.')
      await setPassword(form.get('password') ?? '')
      return { to: '/server', say: { ok: true, text: 'The password is changed.' }, headers: session }
    }
    const [, ref, what] = /^\/projects\/([^/]+)\/(\w+)$/.exec(path) ?? []
    const p = projects.get(ref ?? '')
    if (!p) throw new ManagerError('There is no such project.')
    const here = `/projects/${ref}`
    switch (what) {
      case 'pause':
        await projects.pause(ref)
        return { to: '/' }
      case 'resume':
        void projects.resume(ref)
        return { to: '/' }
      case 'restart':
        void projects.restart(ref)
        return { to: '/' }
      case 'check':
        return { to: here, say: await checkProject(p, field('host')) }
      case 'save':
        return { to: here, say: await change(p, { name: field('name'), domain: field('domain'), siteUrl: field('siteUrl') }) }
      case 'delete':
        if (field('confirm') !== ref) throw new ManagerError(`Nothing was deleted: type ${ref} to confirm.`)
        await projects.remove(ref)
        await connect()
        return { to: '/', say: { ok: true, text: `${p.name} is deleted.` } }
    }
    throw new ManagerError('There is no such action.')
  }

  // ── Studio ───────────────────────────────────────────────────────────

  const addresses = (p: Project) => {
    const { kind, automatic, taken } = proxy.status
    const inUse = projects.hosts(p).filter((h) => taken.includes(h))
    return {
      url: projects.apiUrl(p),
      domain: p.domain ?? '',
      siteUrl: p.siteUrl ?? '',
      hosts: automatic || p.domain ? links(p) : [],
      hint: !automatic
        ? 'For a name of its own it needs Caddy or nginx in front, which is not connected yet.'
        : inUse.length
          ? `${inUse.join(', ')} is already served by something else in your ${kind} setup, so it was left as it is.`
          : '',
    }
  }

  async function toProject(req: Request, p: Project, path: string, encoded = true): Promise<Response> {
    const headers = new Headers({ authorization: `Bearer ${await projects.serviceKey(p.ref)}` })
    for (const name of ['accept', 'accept-encoding', 'content-type', 'mcp-session-id', 'mcp-protocol-version']) {
      const value = req.headers.get(name)
      if (value && (encoded || name !== 'accept-encoding')) headers.set(name, value)
    }
    return fetch(`http://127.0.0.1:${p.port + 2}${path}`, {
      method: req.method,
      headers,
      body: req.body,
      redirect: 'manual',
      signal: req.signal,
      decompress: false,
    } as RequestInit).then((r) => new Response(r.body, r))
  }

  /** What Studio's page Project Settings > General asks of a project, where only the manager can do it. */
  async function projectApi(req: Request, p: Project, path: string): Promise<Response | undefined> {
    const call = `${req.method} ${path}`
    const body = async (): Promise<Record<string, unknown>> => {
      const given: unknown = await req.json().catch(() => null)
      return given && typeof given === 'object' ? (given as Record<string, unknown>) : {}
    }
    const text = (v: unknown) => (typeof v === 'string' ? v : undefined)
    try {
      switch (call) {
        case 'GET ': {
          if (projects.state(p.ref).state !== 'running') return
          // (it learns a new name at its next start)
          const res = await toProject(req, p, `/api/platform/projects/${p.ref}`, false)
          return res.ok ? Response.json({ ...((await res.json()) as object), name: p.name }) : res
        }
        case 'PATCH ':
          await change(p, { name: text((await body()).name) ?? '' })
          return Response.json({ id: 1, ref: p.ref, name: p.name })
        case 'DELETE ':
          await projects.remove(p.ref)
          await connect()
          return Response.json({ id: 1, ref: p.ref, name: p.name })
        case 'POST /restart': {
          await projects.restart(p.ref)
          const { state, error } = projects.state(p.ref)
          return state === 'running' ? new Response(null, { status: 201 }) : Response.json({ message: error ?? 'It does not start.' }, { status: 500 })
        }
        case 'POST /pause':
          await projects.pause(p.ref)
          return new Response(null, { status: 201 })
        case 'GET /addresses':
          await connect()
          return Response.json(addresses(p))
        case 'PATCH /addresses': {
          const { domain, siteUrl } = await body()
          const notice = await change(p, { domain: text(domain), siteUrl: text(siteUrl) })
          return Response.json({ ...addresses(p), notice })
        }
        case 'POST /addresses/check':
          return Response.json(await checkProject(p, text((await body()).host) ?? ''))
      }
    } catch (e) {
      if (!(e instanceof ManagerError)) throw e
      return Response.json({ message: e.message }, { status: 400 })
    }
  }

  /** Studio's API of one project is answered by that project. Calls that name none come from one of its pages. */
  async function studioApi(req: Request, url: URL): Promise<Response> {
    const path = url.pathname.slice('/api'.length)
    const all = () => projects.list().map((p, i) => ({ ...PROJECT, id: i + 1, ref: p.ref, name: p.name, inserted_at: p.createdAt }))
    if (req.method === 'GET' && path === '/platform/projects') return Response.json(all())
    const inPath = /^\/(?:platform\/(?:projects|pg-meta|storage|auth)|v1\/projects)\/([^/]+)/.exec(path)?.[1]
    const from = URL.parse(req.headers.get('referer') ?? '')?.pathname ?? ''
    const ref = inPath ?? /^\/project\/([^/]+)/.exec(from)?.[1] ?? url.searchParams.get('project') ?? ''
    const p = projects.get(ref)
    if (!p) return Response.json({ message: 'There is no such project' }, { status: 404 })
    const mine = inPath && path.startsWith(`/platform/projects/${ref}`) ? await projectApi(req, p, path.slice(`/platform/projects/${ref}`.length)) : undefined
    if (mine) return mine
    if (projects.state(ref).state !== 'running') return Response.json({ message: `${p.name} is not running` }, { status: 503 })
    return toProject(req, p, url.pathname + url.search)
  }

  // ── requests ─────────────────────────────────────────────────────────

  async function respond(req: Request, address: string | undefined): Promise<Response> {
    const url = new URL(req.url)
    const { pathname: path } = url
    if (isCrossOrigin(req)) return Response.json({ message: 'Cross-origin request refused' }, { status: 403 })
    if (path === '/health') return Response.json({ name: 'bunbase', status: 'healthy' })
    // On a public name the password and the login would be readable on the way. A proxy may also send names here that it does not know.
    const proto = req.headers.get('x-forwarded-proto')
    const local = isLocalName(url.hostname) || isLoopback(url.hostname)
    if (!local && proto !== 'https' && (proto !== null || url.hostname === settings.managerDomain)) {
      return new Response("HTTPS does not work here yet. Open Bunbase on the server itself, or through SSH, and press Check HTTPS in Server settings.", { status: 403 })
    }
    if (path === '/manager/logo.svg') return new Response(LOGO_SVG, { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=86400' } })
    // (Studio's files are public, and the login page uses its stylesheet and fonts)
    if (req.method === 'GET' && /^\/assets\/(?:\w+\/)*[\w.-]+\.(woff2|css)$/.test(path)) return studio(req, url)

    if (path.startsWith('/cli/')) return commandLine(req, path.slice('/cli/'.length))

    const post = req.method === 'POST' && !path.startsWith('/api/')
    const form = new Map<string, string>()
    if (post) {
      if (Number(req.headers.get('content-length') ?? Infinity) > 20_000) return new Response('Too large', { status: 413 })
      for (const [k, v] of new URLSearchParams(await req.text())) form.set(k, v)
    }
    const from = visitor(req, address)

    if (!settings.password) {
      if (path.startsWith('/api/')) return Response.json({ message: 'Set a password first' }, { status: 401 })
      if (path !== '/setup') return redirect('/setup')
      // The first one here owns the server, so it takes the link that was printed there. An address of this computer
      // proves nothing: behind nginx with its usual settings, every visitor seems to come from here.
      const token = form.get('token') || url.searchParams.get('token') || ''
      if (!safeEqualBytes(Buffer.from(token), Buffer.from(setupToken))) {
        return new Response('Open the link that Bunbase printed when it started: it lets you set the first password. To see it again, run bunbase once more.', { status: 403 })
      }
      if (!post) return html(enterPage(true, css, '/', token))
      try {
        if (form.get('password') !== form.get('again')) throw new ManagerError('The two passwords are not the same.')
        await setPassword(form.get('password') ?? '')
      } catch (e) {
        if (!(e instanceof ManagerError)) throw e
        return html(enterPage(true, css, '/', token, e.message), 400)
      }
      return redirect('/', session(req))
    }

    if (path === '/login') {
      const next = ownPath(form.get('next') ?? url.searchParams.get('next'))
      if (!post) return isSignedIn(req) ? redirect(next) : html(enterPage(false, css, next))
      try {
        if (await isPassword(form.get('password') ?? '', from)) return redirect(next, session(req))
        return html(enterPage(false, css, next, '', 'That password is not right.'), 401)
      } catch (e) {
        if (!(e instanceof ManagerError)) throw e
        return html(enterPage(false, css, next, '', e.message), 429)
      }
    }
    if (!isSignedIn(req)) {
      if (path.startsWith('/api/') || path.startsWith('/manager/')) return Response.json({ message: 'Sign in first' }, { status: 401, headers: { 'x-bunbase-login': '1' } })
      return post ? redirect('/login') : redirect(path === '/' ? '/login' : `/login?next=${encodeURIComponent(path)}`)
    }
    if (path === '/setup') return redirect('/')
    if (path === '/logout' && post) return redirect('/login', { 'set-cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` })
    if (path.startsWith('/api/')) {
      const res = await studioApi(req, url)
      if (!res.headers.has('cache-control')) res.headers.set('cache-control', 'no-store')
      return res
    }
    if (post) {
      try {
        if (path === '/server/restart' && opts.program) {
          if (!(await opts.program.installed())) throw new ManagerError('The installed Bunbase does not start, so this one keeps running. Install it again.')
          // after this answer has left
          setTimeout(opts.program.restart, 300)
          return html(restartPage(css))
        }
        const { to, say, headers } = await act(path, form, from)
        const extra = headers?.(req) ?? {}
        const key = /=([^;]+)/.exec(extra['set-cookie'] ?? '')?.[1] ?? cookie(req) ?? ''
        if (say) notices.set(key, say)
        return redirect(to, extra)
      } catch (e) {
        if (!(e instanceof ManagerError)) throw e
        if (path === '/new') return html(newPage(css, form.get('name'), e.message, projects.engines(), form.get('engine')), 400)
        notices.set(cookie(req) ?? '', { ok: false, text: e.message })
        const ref = /^\/projects\/([^/]+)\//.exec(path)?.[1]
        return redirect(path.startsWith('/server/') ? '/server' : ref && projects.get(ref) ? `/projects/${ref}` : '/')
      }
    }
    const mine = await page(req, url)
    if (mine) return mine
    if (/^\/(org|organizations|projects)(\/|$)/.test(path)) return redirect('/')
    if (path.startsWith('/new/')) return redirect('/new')
    const ref = /^\/project\/([^/]+)/.exec(path)?.[1]
    if (ref && projects.state(ref).state !== 'running') return redirect(projects.get(ref) ? `/projects/${ref}` : '/')
    return studio(req, url)
  }

  /** `bunbase start` and `stop` in a folder. They prove with the manager's secret that they are this user's. */
  const busy = new Map<string, Promise<void>>()
  async function commandLine(req: Request, what: string): Promise<Response> {
    if (req.method === 'GET' && what === 'proof') {
      const nonce = new URL(req.url).searchParams.get('nonce') ?? ''
      return /^[0-9a-f]{64}$/.test(nonce) ? Response.json({ proof: managerProof(settings.secret, port, nonce) }) : Response.json({ message: 'Not allowed' }, { status: 400 })
    }
    const given = req.headers.get('authorization')?.slice('Bearer '.length) ?? ''
    if (req.method !== 'POST' || !safeEqualBytes(Buffer.from(given), Buffer.from(cliToken(settings.secret)))) return Response.json({ message: 'Not allowed' }, { status: 403 })
    const body = (await req.json()) as { ref?: string; start?: boolean } & Folder
    const say = (p: Project, more = {}) => Response.json({ ref: p.ref, name: p.name, port: p.port, ...projects.state(p.ref), busy: busy.has(p.ref), log: join(projects.dir(p.ref), '.bunbase', 'server.log'), url: projects.apiUrl(p), ...more })
    try {
      if (what === 'adopt') {
        const { project: p, isNew, changed, moved } = projects.adopt(body)
        const was = projects.state(p.ref).state
        if (body.start) {
          const turn = changed && was === 'running' ? projects.restart(p.ref) : was !== 'running' ? projects.resume(p.ref) : undefined
          if (turn) {
            busy.set(p.ref, turn)
            void turn.finally(() => busy.get(p.ref) === turn && busy.delete(p.ref))
          }
        }
        await connect()
        return say(p, { isNew, moved, was, changed })
      }
      if (what === 'quit' && opts.program) {
        setTimeout(opts.program.quit, 100)
        return Response.json({})
      }
      const p = projects.get(body.ref ?? '')
      if (!p) throw new ManagerError('There is no such project.')
      if (what === 'stop') await projects.pause(p.ref)
      return say(p)
    } catch (e) {
      if (!(e instanceof ManagerError || e instanceof ConfigError)) throw e
      return Response.json({ message: e.message }, { status: 400 })
    }
  }

  const server = Bun.serve({
    port: opts.port,
    hostname: host,
    idleTimeout: 255,
    async fetch(req, server) {
      const res = await respond(req, server.requestIP(req)?.address)
      for (const [name, value] of Object.entries(SECURITY)) res.headers.set(name, value)
      return res
    },
    error(e) {
      log(`manager: ${e.message}`)
      return new Response('Something went wrong. The details are in the terminal where Bunbase runs.', { status: 500 })
    },
  })
  port = server.port!
  const url = `http://${host === '0.0.0.0' || host === '::' ? 'localhost' : host}:${port}`
  return {
    url,
    port,
    setupUrl: `${url}/setup?token=${setupToken}`,
    async close() {
      await server.stop(true)
      await projects.close()
      await proxy.close()
    },
  }
}
