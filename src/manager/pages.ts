/**
 * The manager's own pages: login, projects, new project and settings. Plain HTML forms that load Studio's stylesheet:
 * every color, font and size here is one of its variables, so the pages look like Studio, also when that changes.
 */
import { LOGO_SVG } from '../studio/logo.js'
import { THEME_SCRIPT } from '../studio/theme.js'
import type { ProxyStatus } from './proxy.js'
import { isLocalName, type Project, type State } from './projects.js'

/** Text made safe for HTML. */
const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

export interface ProjectView extends Project {
  state: State
  error?: string
  url: string
  /** its names, and each as the browser opens it */
  hosts: { host: string; url: string }[]
}

/** What the page says at the top after a form was sent. */
export interface Notice {
  ok: boolean
  text: string
}

const CSS = `
body{margin:0;min-height:100vh;font-size:var(--text-sm);line-height:1.5}
h1,h2,.brand{font-family:var(--font-heading);font-weight:600;color:var(--foreground)}h1{font-size:var(--text-2xl);line-height:1.3333;letter-spacing:var(--tracking-tight)}h2{font-size:var(--text-xl);line-height:1.4}
p,h1,h2,ul{margin:0}.hint,.lead{color:var(--muted-foreground)}.lead{font-size:var(--text-base);margin-top:4px}.panel a:not(.btn),.link{color:var(--foreground);text-decoration:underline;text-decoration-color:var(--border-stronger);text-underline-offset:3px}.panel a:not(.btn):hover{text-decoration-color:currentColor}
label{display:block;color:var(--foreground)}
input,select{width:100%;height:34px;padding:0 12px;font:inherit;color:var(--foreground);background:var(--field);border:1px solid var(--input);border-radius:var(--radius-md)}input:hover,select:hover{border-color:var(--border-control-hover)}input::placeholder{color:var(--tertiary-foreground);opacity:1}input[readonly]{color:var(--muted-foreground);border-color:var(--border)}
input:focus-visible,select:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
.btn{display:inline-flex;align-items:center;justify-content:center;height:26px;padding:0 10px;font-size:var(--text-xs);font-weight:500;line-height:1;white-space:nowrap;cursor:pointer;color:var(--foreground);background:var(--secondary);border:0;border-radius:var(--radius-md);box-shadow:var(--button-shadow-default);transition:background-color .2s}
[data-theme=light] .btn{background:var(--card)}.btn:hover,[data-theme=light] .btn:hover{background:color-mix(in oklab,var(--foreground) 6%,var(--card))}
.btn.go,[data-theme=light] .btn.go{color:var(--primary-solid-foreground);background:var(--primary-solid);box-shadow:var(--button-shadow-raised)}.btn.go:hover,[data-theme=light] .btn.go:hover{background:var(--primary-solid-hover)}
.btn.bad,[data-theme=light] .btn.bad{color:var(--destructive-foreground);background:var(--destructive);box-shadow:var(--button-shadow-raised)}.btn.bad:hover,[data-theme=light] .btn.bad:hover{background:var(--destructive-hover)}.btn:disabled{opacity:.5;cursor:default}
.notice{padding:12px 16px;margin-bottom:24px;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--foreground);background:color-mix(in oklab,var(--color-green-900) 8%,var(--card));border:1px solid color-mix(in oklab,var(--color-green-900) 30%,transparent);border-radius:var(--radius-lg)}.notice.bad{background:color-mix(in oklab,var(--destructive) 8%,var(--card));border-color:var(--border-destructive)}
.enter{display:grid;grid-template-columns:minmax(0,560px) 1fr;min-height:100vh}.enter main{padding:32px;border-right:1px solid var(--border);display:flex;flex-direction:column}
.brand{display:flex;align-items:center;gap:8px;font-size:var(--text-xl)}.brand svg{width:28px;height:28px}
.enter form{width:100%;max-width:384px;margin:88px auto auto}.enter h1{font-size:var(--text-3xl);line-height:1.2}.enter .lead{margin:8px 0 32px}.enter .field{display:block;margin-bottom:24px}.enter label{margin-bottom:8px}.enter .field .hint{margin-top:8px}.enter input{height:42px}.enter .btn.go{width:100%;height:42px;font-size:var(--text-base)}
.enter aside{background:var(--card);display:grid;place-items:center}.enter aside svg{width:min(46%,340px);height:auto}
.pass{position:relative}.pass input{padding-right:60px}.pass button{position:absolute;right:4px;top:0;bottom:0;margin:auto;height:26px;padding:0 8px;font-size:var(--text-xs);font-weight:500;color:var(--muted-foreground);cursor:pointer;border-radius:var(--radius-sm)}.pass button:hover{color:var(--foreground)}
header.top{height:48px;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:4px;padding:0 12px 0 16px}header.top .brand{font-size:var(--text-base);margin-right:auto}header.top .brand svg{width:22px;height:22px}
.quiet{display:inline-flex;align-items:center;height:26px;padding:0 10px;font-size:var(--text-xs);font-weight:500;color:var(--muted-foreground);cursor:pointer;border-radius:var(--radius-md)}.quiet:hover{color:var(--foreground);background:var(--accent)}
.page{max-width:1200px;margin:0 auto;padding:48px 24px 80px}.page.narrow{max-width:900px}.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.head{justify-content:space-between;align-items:flex-start;gap:16px;margin-bottom:32px}
.projects{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:16px;list-style:none;padding:0}
.project,.panel{background:var(--card);border:1px solid var(--border);border-radius:var(--radius-lg);box-shadow:0 1px 2px hsl(var(--colors-black)/.04)}
.project{position:relative;padding:20px;min-height:160px;display:flex;flex-direction:column;gap:2px}.project:hover{border-color:var(--border-stronger)}
.project h2{font:500 var(--text-sm)/1.5 var(--font-sans);overflow-wrap:anywhere;padding-right:76px}.project h2 a::after{content:"";position:absolute;inset:0;border-radius:inherit}.project .foot{margin-top:auto;display:flex;justify-content:space-between;align-items:center;min-height:26px}.project .foot form{position:relative;z-index:1}.project .quiet{position:absolute;z-index:1;right:12px;top:16px}.address{color:var(--muted-foreground);overflow-wrap:anywhere}
.state{display:inline-flex;align-items:center;gap:8px;color:var(--muted-foreground)}.state::before{content:"";flex:none;width:8px;height:8px;border-radius:50%;background:var(--tertiary-foreground)}.state.running::before{background:var(--color-green-900)}.state.failed::before{background:var(--destructive)}.state.starting::before,.state.stopping::before{background:var(--warning)}
.empty{border:1px dashed var(--input);border-radius:var(--radius-lg);padding:64px 24px;text-align:center}.empty svg{width:56px;height:56px;margin:0 auto 16px}.empty p{color:var(--muted-foreground);margin:4px 0 24px}
section{margin-top:40px}section>h2+.hint{margin-top:2px}.panel{margin-top:16px}.part{padding:16px 20px}.part+.part{border-top:1px solid var(--border)}.part.end{display:flex;flex-direction:row-reverse;gap:8px;padding:12px 20px}.between{display:flex;justify-content:space-between;align-items:center;gap:16px}.between>:first-child{min-width:0;overflow-wrap:anywhere}
.field{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);gap:8px 32px;align-items:start}.field .hint{margin-top:2px}
code,pre,input.code{font-family:var(--default-mono-font-family);font-size:var(--text-xs)}code{padding:1px 4px;background:var(--muted);border:1px solid var(--border);border-radius:var(--radius-sm)}pre{margin:12px 0 0;padding:12px;background:var(--field);border:1px solid var(--border);border-radius:var(--radius-md);white-space:pre-wrap;overflow-wrap:anywhere}
.copy{display:flex;align-items:center;gap:8px}
@media(max-width:860px){.enter{grid-template-columns:1fr}.enter main{border:0}.enter aside{display:none}.enter form{margin-top:64px}.page{padding-top:32px}}
@media(max-width:640px){.field{grid-template-columns:1fr}}
`

/** Small helps; every form also works without them. */
const JS = `
addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;
if(b.dataset.show){const i=document.getElementById(b.dataset.show);const on=i.type==='password';i.type=on?'text':'password';b.textContent=on?'Hide':'Show'}
if(b.dataset.copy){navigator.clipboard?.writeText(b.dataset.copy).then(()=>{b.textContent='Copied';setTimeout(()=>b.textContent='Copy',1500)})}});
addEventListener('submit',e=>{const b=e.submitter;if(b)setTimeout(()=>{b.disabled=true;if(b.dataset.busy)b.textContent=b.dataset.busy})});
addEventListener('pageshow',e=>{if(e.persisted)location.reload()});
const pick=document.getElementById('engine');
if(pick)pick.addEventListener('change',()=>document.querySelectorAll('[data-engine]').forEach(p=>{p.hidden=p.dataset.engine!==pick.value}));
const live=document.querySelector('[data-states]');
if(live){let at=live.dataset.states;const look=async()=>{try{const r=await fetch('/manager/states');if(r.status===401)return location.assign('/login');if(await r.text()!==at&&!document.querySelector('input:focus'))return location.replace(location.pathname)}catch{}setTimeout(look,document.hidden?5000:1000)};setTimeout(look,1000)}
`

/** @param css Studio's stylesheet */
function document(title: string, body: string, css?: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} | Bunbase</title><link rel="icon" href="/manager/logo.svg"><script>${THEME_SCRIPT}</script>${css ? `<link rel="stylesheet" href="/${esc(css)}">` : ''}<style>${CSS}</style></head><body class="control-surface-shadows">${body}<script>${JS}</script></body></html>`
}

const note = (n?: Notice): string => (n ? `<p class="notice${n.ok ? '' : ' bad'}" role="${n.ok ? 'status' : 'alert'}">${esc(n.text)}</p>` : '')

const field = (id: string, label: string, control: string, hint = ''): string =>
  `<div class="field"><div><label for="${id}">${label}</label>${hint && `<p class="hint">${hint}</p>`}</div>${control}</div>`

const password = (id: string, label: string, autocomplete: string, hint = ''): string =>
  field(id, label, `<div class="pass"><input id="${id}" name="${id}" type="password" autocomplete="${autocomplete}" required${autocomplete === 'new-password' ? ' minlength="8"' : ''}><button type="button" data-show="${id}">Show</button></div>`, hint)

/** A card as Studio's settings have them: rows, and the buttons below. The main one comes first: it is what Enter presses. */
const parts = (...rows: string[]): string => rows.filter(Boolean).map((r) => `<div class="part">${r}</div>`).join('')
const formCard = (action: string, rows: string[], button: string): string =>
  `<form class="panel" method="post" action="${action}">${parts(...rows)}<div class="part end">${button}</div></form>`
const section = (title: string, hint: string, body: string): string => `<section><h2>${title}</h2><p class="hint">${hint}</p>${body}</section>`

/** Login, or the choice of a password at the first visit. */
export function enterPage(first: boolean, css?: string, next = '/', token = '', error?: string): string {
  const form = first
    ? `<form method="post" action="/setup"><h1>Set your password</h1><p class="lead">It protects every project on this server.</p>${note(error ? { ok: false, text: error } : undefined)}<input type="hidden" name="token" value="${esc(token)}">${password('password', 'Password', 'new-password', 'At least 8 characters.')}${password('again', 'Password again', 'new-password')}<button class="btn go" data-busy="Saving…">Set password</button></form>`
    : `<form method="post" action="/login"><h1>Welcome back</h1><p class="lead">Sign in to your server</p>${note(error ? { ok: false, text: error } : undefined)}<input type="hidden" name="next" value="${esc(next)}">${password('password', 'Password', 'current-password')}<button class="btn go" data-busy="Signing in…">Sign in</button></form>`
  return document(first ? 'Set your password' : 'Sign in', `<div class="enter"><main><span class="brand">${LOGO_SVG}Bunbase</span>${form}</main><aside aria-hidden="true">${LOGO_SVG.replaceAll('id="bun', 'id="big').replaceAll('url(#bun', 'url(#big')}</aside></div>`, css)
}

const frame = (title: string, body: string, css?: string, narrow = false): string =>
  document(
    title,
    `<header class="top"><a class="brand" href="/">${LOGO_SVG}Bunbase</a><a class="quiet" href="/server">Server settings</a><form method="post" action="/logout"><button class="quiet">Sign out</button></form></header><main class="page${narrow ? ' narrow' : ''}">${body}</main>`,
    css
  )

/** A project's settings: in Studio, which only opens while the project runs. */
export const settingsPath = (p: { ref: string; state: State }): string => (p.state === 'running' ? `/project/${p.ref}/settings/general` : `/projects/${p.ref}`)

const STATES: Record<State, string> = { running: 'Running', starting: 'Starting…', stopping: 'Stopping…', paused: 'Paused', failed: 'Not running' }

const action = (ref: string, what: string, label: string, busy: string, about = ''): string =>
  `<form method="post" action="/projects/${ref}/${what}"><button class="btn" data-busy="${busy}"${about && ` title="${esc(about)}" aria-label="${esc(`${label}: ${about}`)}"`}>${label}</button></form>`

/** What can be done with a project in its state. While it starts, it can only be paused. */
const actions = (p: ProjectView): string => {
  const pause = action(p.ref, 'pause', 'Pause', 'Stopping…', `Stops ${p.name} and frees its memory. Its data stays.`)
  const restart = (label: string) => action(p.ref, 'restart', label, 'Starting…', `Starts ${p.name} again.`)
  const shown: Record<State, string> = {
    running: restart('Restart') + pause,
    failed: restart('Try again') + pause,
    starting: pause,
    stopping: '',
    paused: action(p.ref, 'resume', 'Resume', 'Starting…', `Starts ${p.name}.`),
  }
  return `<div class="row">${shown[p.state]}</div>`
}

export function projectsPage(projects: ProjectView[], states: string, css?: string, notice?: Notice, proxy?: ProxyStatus): string {
  // its name, once something in front answers to it
  const address = (p: ProjectView) => (proxy?.automatic && p.hosts.find((h) => !proxy.taken.includes(h.host))?.url) || p.url
  const card = (p: ProjectView) => `<li class="project">
<h2>${p.state === 'running' ? `<a href="/project/${p.ref}">${esc(p.name)}</a>` : esc(p.name)}</h2><a class="quiet" href="${settingsPath(p)}" aria-label="Settings of ${esc(p.name)}">Settings</a>
<p class="address">${esc(address(p))}</p><div class="foot"><span class="state ${p.state}">${STATES[p.state]}</span>${actions(p)}</div></li>`
  const list = projects.length
    ? `<ul class="projects">${projects.map(card).join('')}</ul>`
    : `<div class="empty">${LOGO_SVG}<h2>Create your first project</h2><p>Each project gets its own PostgreSQL database, users, files and API keys.</p><a class="btn go" href="/new">New project</a></div>`
  return frame('Projects', `<div class="row head"><h1>Projects</h1>${projects.length ? '<a class="btn go" href="/new">New project</a>' : ''}</div>${note(notice)}<div data-states="${esc(states)}">${list}</div>`, css)
}

const ENGINES: Record<string, [string, string]> = {
  native: ['Native PostgreSQL', 'A real PostgreSQL server of its own. Fastest, all extensions, works with any Postgres tool. Recommended.'],
  wasm: ['WebAssembly (PGlite)', 'PostgreSQL inside the project process: nothing to install, but slower, one connection and fewer extensions.'],
}

export function newPage(css?: string, name = '', error?: string, engines: string[] = ['native', 'wasm'], engine = ''): string {
  const options = engines.map((e) => `<option value="${e}"${e === (engine || engines[0]) ? ' selected' : ''}>${esc(ENGINES[e]?.[0] ?? e)}${e === engines[0] ? ' (recommended)' : ''}</option>`).join('')
  const about = engines.map((e) => `<p class="hint engine" data-engine="${e}"${e === (engine || engines[0]) ? '' : ' hidden'}>${esc(ENGINES[e]?.[1] ?? '')}</p>`).join('')
  return frame(
    'New project',
    `<h1>New project</h1><p class="lead">It gets its own PostgreSQL database, users, files and API keys.</p><div style="margin-top:24px">${note(error ? { ok: false, text: error } : undefined)}${formCard('/new', [field('name', 'Project name', `<input id="name" name="name" value="${esc(name)}" maxlength="60" required autofocus autocomplete="off">`), field('engine', 'Database engine', `<div><select id="engine" name="engine">${options}</select>${about}</div>`)], '<button class="btn go" data-busy="Creating…">Create project</button><a class="btn" href="/">Cancel</a>')}</div>`,
    css,
    true
  )
}

const between = (what: string, control: string): string => `<div class="between"><div>${what}</div>${control}</div>`

/** For a project that does not run. While it does, its settings are in Studio. */
export function projectPage(p: ProjectView, proxy: ProxyStatus, states: string, css?: string, notice?: Notice): string {
  const at = `/projects/${p.ref}`
  const taken = p.hosts.map((h) => h.host).filter((h) => proxy.taken.includes(h))
  const addresses = p.hosts.map(({ host: h, url }) => {
    return between(
      `<a href="${esc(url)}/health" target="_blank" rel="noreferrer">${esc(url)}</a>`,
      `<form method="post" action="${at}/check"><input type="hidden" name="host" value="${esc(h)}"><button class="btn" data-busy="Checking…">${h.endsWith('.localhost') ? 'Check' : 'Check HTTPS'}</button></form>`
    )
  })
  const front = proxy.automatic
    ? taken.length
      ? `<p>${esc(taken.join(', '))} is already served by something else in your ${proxy.kind} setup, so it was left as it is.</p>`
      : ''
    : `<p class="hint">For a name of its own it needs Caddy or nginx in front, which is not connected yet. <a href="/server">Connect it</a></p>`
  const input = (id: string, value: unknown, more: string) => `<input id="${id}" name="${id}" value="${esc(value)}" ${more}>`
  return frame(
    p.name,
    `<div data-states="${esc(states)}"><div class="row head"><div><h1>${esc(p.name)}</h1><p class="state ${p.state}" style="margin-top:4px">${STATES[p.state]}</p></div><div class="row">${p.state === 'paused' ? action(p.ref, 'resume', 'Resume', 'Starting…') : p.state === 'failed' ? action(p.ref, 'restart', 'Try again', 'Starting…') : ''}</div></div>${note(notice)}
${p.error && p.state === 'failed' ? `<p class="notice bad">${esc(p.error)}</p>` : ''}</div>
${section('Address', 'What your app uses as the Supabase URL.', `<div class="panel">${parts(field('url', 'API URL', `<div class="copy"><input id="url" class="code" readonly value="${esc(p.url)}"><button type="button" class="btn" data-copy="${esc(p.url)}">Copy</button></div>`), front, ...(proxy.automatic || p.domain ? addresses : []))}</div>`)}
${section(
  'Settings',
  'Saving restarts the project, which takes about a second.',
  formCard(
    `${at}/save`,
    [
      field('name', 'Name', input('name', p.name, 'maxlength="60" required')),
      field('domain', 'Your own domain', input('domain', p.domain, 'placeholder="api.example.com" autocapitalize="none" spellcheck="false"'), 'Point it at this server first, with an A record. Leave it empty to use the address above.'),
      field('siteUrl', "Your app's address", input('siteUrl', p.siteUrl, 'type="url" placeholder="https://www.example.com"'), 'Where links in emails, and sign-ins with Google and others, lead back to.'),
    ],
    '<button class="btn go" data-busy="Saving…">Save</button>'
  )
)}
${p.state === 'paused' ? '' : section('Pause', 'Frees all memory it uses.', `<div class="panel">${parts(between('Its data stays, but apps cannot reach it and its scheduled jobs do not run.', action(p.ref, 'pause', 'Pause project', 'Stopping…')))}</div>`)}
${section('Delete', 'Deletes the database, users and files for good. There is no backup.', formCard(`${at}/delete`, [field('confirm', `Type <code>${p.ref}</code> to confirm`, input('confirm', '', 'autocomplete="off" autocapitalize="none" spellcheck="false" required'))], '<button class="btn bad" data-busy="Deleting…">Delete project</button>'))}`,
    css,
    true
  )
}

const newer = ({ version, installed }: { version: string; installed?: string }): string =>
  !installed
    ? `This is version ${esc(version)}. The one installed since does not start.`
    : installed === version
      ? `This is version ${esc(version)}.`
      : `Version ${esc(installed)} is installed. Restart to use it: this is still ${esc(version)}.`

/** Shown while Bunbase restarts. It leads back once that answers. */
export function restartPage(css?: string): string {
  return frame(
    'Restarting',
    `<h1>Restarting Bunbase…</h1><p class="lead" id="wait" role="status">This page goes on by itself in a few seconds.</p>
<script>{let n=0;const look=async()=>{try{if((await fetch('/health',{cache:'no-store',signal:AbortSignal.timeout(3000)})).ok)return location.replace('/')}catch{}if(++n===60)document.getElementById('wait').textContent='It takes longer than usual. The terminal where Bunbase runs says why.';setTimeout(look,500)};setTimeout(look,1000)}</script>`,
    css,
    true
  )
}

/** @param own the manager's own name in front, as the browser opens it */
export function serverPage(s: { baseDomain: string; managerDomain?: string; localHttps?: boolean }, own: string | undefined, proxy: ProxyStatus, css?: string, notice?: Notice, program?: { version: string; installed?: string }): string {
  const name = proxy.kind === 'caddy' ? 'Caddy' : 'nginx'
  const look = `<form method="post" action="/server/proxy"><button class="btn" data-busy="Looking…">Look again</button></form>`
  const local = isLocalName(s.baseDomain)
  const status = proxy.error
    ? [between(`<span class="state failed">${name} is not connected</span>`, look), `<p style="white-space:pre-wrap">${esc(proxy.error)}</p>`]
    : proxy.automatic
      ? [between(`<span class="state running">Connected to ${name}. New projects and domains are added by themselves.</span>`, look)]
      : proxy.setup
        ? [
            between('<span class="state starting">nginx is running, and needs one command</span>', look),
            `<p>To let Bunbase add projects to it, run this once on the server. It installs a small program, owned by root, that can only write Bunbase's own nginx file and reload nginx.</p><pre>${esc(proxy.setup)}</pre>`,
          ]
        : proxy.canStart
          ? [between('<span class="state">Caddy is installed, but not running</span>', look), between(`Bunbase can run it for you. It stops when Bunbase stops.${local ? ' Projects then have names without a port, like <code>http://shop.localhost</code>.' : ''}`, '<form method="post" action="/server/caddy"><button class="btn go" data-busy="Starting…">Start Caddy</button></form>')]
          : [between('<span class="state">No Caddy or nginx is running here</span>', look), '<p>Projects work at their ports. For domains and HTTPS, install Caddy: Bunbase finds it by itself.</p>']
  const names = [
    own ? `<p>This page: <a href="${esc(own)}">${esc(own)}</a>. Each project: <code>${s.localHttps && proxy.kind === 'caddy' ? 'https' : 'http'}://&lt;project&gt;.${esc(s.baseDomain)}</code></p>` : '',
    proxy.kind !== 'caddy'
      ? '<p class="hint">HTTPS on these names needs Caddy.</p>'
      : between(
          s.localHttps ? '<span class="state running">HTTPS is on. http:// goes on working too.</span>' : '<span class="state">HTTPS is off. Most apps do not need it on this computer.</span>',
          `<form method="post" action="/server/https"><input type="hidden" name="on" value="${s.localHttps ? '' : '1'}"><button class="btn" data-busy="Saving…">Turn ${s.localHttps ? 'off' : 'on'} HTTPS</button></form>`
        ),
    s.localHttps && proxy.kind === 'caddy' ? '<p>The browser warns until this computer trusts Caddy\'s certificates. Run this once in a terminal; it asks for your password.</p><pre>caddy trust</pre>' : '',
  ]
  const input = (id: string, value: unknown, more: string) => `<input id="${id}" name="${id}" value="${esc(value)}" ${more} autocapitalize="none" spellcheck="false">`
  return frame(
    'Server settings',
    `<h1 style="margin-bottom:32px">Server settings</h1>${note(notice)}
${section('Web server in front', 'Gives projects their domains and HTTPS.', `<div class="panel">${parts(...status)}</div>`)}
${proxy.automatic && !proxy.error && local ? section('Names on this computer', 'They work in browsers on this computer only. Other programs may not know them: the address with the port always works.', `<div class="panel">${parts(...names)}</div>`) : ''}
${section(
  'Domains',
  'Saving restarts the projects whose address changes.',
  formCard(
    '/server/save',
    [
      field('baseDomain', 'Projects get an address under', input('baseDomain', s.baseDomain, 'required'), 'With example.com, the project shop gets shop.example.com. Point *.example.com at this server. localhost is for trying it on your own computer.'),
      field('managerDomain', 'Address of this manager', input('managerDomain', s.managerDomain, 'placeholder="bunbase.example.com"')),
    ],
    `<button class="btn go" data-busy="Saving…">Save</button>${s.managerDomain ? '<button class="btn" formaction="/server/check" formnovalidate data-busy="Checking…">Check HTTPS</button>' : ''}`
  )
)}
${section('Password', 'A new password signs out every other browser.', formCard('/server/password', [password('current', 'Current password', 'current-password'), password('password', 'New password', 'new-password', 'At least 8 characters.')], '<button class="btn go" data-busy="Saving…">Change password</button>'))}
${program ? section('Restart', 'Projects are offline for a few seconds. Paused ones stay paused.', `<div class="panel">${parts(between(newer(program), `<form method="post" action="/server/restart"><button class="btn${program.installed && program.installed !== program.version ? ' go' : ''}" data-busy="Restarting…">Restart Bunbase</button></form>`))}</div>`) : ''}`,
    css,
    true
  )
}
