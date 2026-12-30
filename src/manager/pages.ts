/** The manager's own pages: login, projects, new project and settings. Plain HTML forms, in the colors and fonts of Studio. */
import { LOGO_SVG } from '../studio/logo.js'
import type { ProxyStatus } from './proxy.js'
import type { Project, State } from './projects.js'

/** Text made safe for HTML. */
const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

export interface ProjectView extends Project {
  state: State
  error?: string
  url: string
  hosts: string[]
}

export interface Fonts {
  text?: string
  heading?: string
}

/** What the page says at the top after a form was sent. */
export interface Notice {
  ok: boolean
  text: string
}

const CSS = `
:root{color-scheme:light dark;--bg:light-dark(#fcfcfc,#171717);--panel:light-dark(#fff,#1f1f1f);--ink:light-dark(#171717,#fafafa);--soft:light-dark(#5f5f5f,#a5a5a5);--line:light-dark(#e2e2e2,#313131);--strong:light-dark(#cfcfcf,#454545);--field:light-dark(#f8f8f8,#232323);--go:light-dark(#0e7a4e,#0f7f52);--go-hover:light-dark(#0b6a43,#13935f);--bad:light-dark(#b42318,#ff9a8f);--bad-bg:light-dark(#fef3f2,#33201e);--good:light-dark(#0b6a43,#5fd39d);--good-bg:light-dark(#eefaf4,#1a2c23);--wait:light-dark(#8a5300,#f3b75f);--bun:light-dark(#fdeed9,#2b2118)}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:450 14px/1.5 Inter,system-ui,sans-serif}
h1,h2{font-family:Manrope,Inter,system-ui,sans-serif;font-weight:600;letter-spacing:-.01em;margin:0}h1{font-size:28px;line-height:1.2}h2{font-size:18px}p{margin:0}a{color:inherit}
label{display:block;font-size:13px;margin-bottom:8px}.hint{color:var(--soft);font-size:13px}label+.hint,.field .hint{margin-top:8px}
input{width:100%;height:38px;padding:0 12px;font:inherit;color:inherit;background:var(--field);border:1px solid var(--strong);border-radius:8px}
input:focus-visible,button:focus-visible,a:focus-visible,summary:focus-visible{outline:2px solid var(--go);outline-offset:2px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:34px;padding:0 14px;font:500 13px/1 Inter,system-ui,sans-serif;color:var(--ink);background:var(--panel);border:1px solid var(--strong);border-radius:8px;text-decoration:none;cursor:pointer;white-space:nowrap}
.btn:hover{border-color:var(--soft)}.btn.go{background:var(--go);border-color:var(--go);color:#fff}.btn.go:hover{background:var(--go-hover)}.btn.bad{color:var(--bad)}.btn:disabled{opacity:.6;cursor:default}
.notice{padding:12px 14px;border-radius:8px;margin-bottom:24px;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--good-bg);color:var(--good)}.notice.bad{background:var(--bad-bg);color:var(--bad)}
.enter{display:grid;grid-template-columns:minmax(0,560px) 1fr;min-height:100vh}.enter main{padding:32px;border-right:1px solid var(--line);display:flex;flex-direction:column}
.brand{display:flex;align-items:center;gap:8px;font:600 20px/1 Manrope,Inter,system-ui,sans-serif;text-decoration:none}.brand svg{width:30px;height:30px}
.enter form{width:100%;max-width:384px;margin:88px auto auto}.enter h1+p{color:var(--soft);margin:8px 0 40px}.enter .field{margin-bottom:24px}.enter .btn{width:100%;min-height:42px;font-size:15px}
.enter aside{background:var(--bun);display:grid;place-items:center}.enter aside svg{width:min(46%,340px);height:auto}
.pass{position:relative}.pass input{padding-right:64px}.pass button{position:absolute;right:4px;top:4px;height:30px;border:0;background:none;color:var(--soft);font:500 12px Inter,system-ui,sans-serif;padding:0 10px;cursor:pointer;border-radius:6px}
header.top{height:48px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:16px;padding:0 20px}header.top .brand{font-size:16px;margin-right:auto}header.top .brand svg{width:24px;height:24px}header.top form{display:flex}
.quiet{border:0;background:none;padding:6px;font:500 13px Inter,system-ui,sans-serif;color:var(--soft);text-decoration:none;cursor:pointer}.quiet:hover{color:var(--ink)}
.page{max-width:1168px;margin:0 auto;padding:56px 24px 80px}.page.narrow{max-width:760px}.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}.head{justify-content:space-between;margin-bottom:32px}
.projects{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:16px;list-style:none;margin:0;padding:0}
.card{position:relative;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:20px;min-height:172px;display:flex;flex-direction:column;gap:4px}.card:hover{border-color:var(--strong)}
.card h2{font:500 15px/1.4 Inter,system-ui,sans-serif;letter-spacing:0;overflow-wrap:anywhere;padding-right:76px}.card h2 a{text-decoration:none}.card h2 a::after{content:"";position:absolute;inset:0;border-radius:10px}
.card .address{color:var(--soft);font-size:13px;overflow-wrap:anywhere}.card .foot{margin-top:auto;display:flex;justify-content:space-between;align-items:center;min-height:34px}.card .foot form,.card .menu{position:relative;z-index:1}.card .menu{position:absolute;right:12px;top:15px}
.state{display:inline-flex;align-items:center;gap:8px;font-size:13px}.state::before{content:"";width:8px;height:8px;border-radius:50%;background:var(--soft)}.state.running::before{background:#22a06b}.state.failed{color:var(--bad)}.state.failed::before{background:var(--bad)}.state.starting::before,.state.stopping::before{background:var(--wait)}
.empty{border:1px dashed var(--strong);border-radius:10px;padding:64px 24px;text-align:center}.empty svg{width:64px;height:64px}.empty p{color:var(--soft);margin:8px 0 24px}
section{border-top:1px solid var(--line);padding:32px 0}section:first-of-type{border-top:0;padding-top:0}section>h2{margin-bottom:6px}section>h2+.hint{margin-bottom:20px}.field{margin-bottom:20px;max-width:480px}
code,pre{font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}pre{background:var(--field);border:1px solid var(--line);border-radius:8px;padding:12px;overflow:auto;margin:12px 0;white-space:pre-wrap;overflow-wrap:anywhere}
.copy{display:flex;gap:8px;max-width:480px}.copy input{font:13px ui-monospace,SFMono-Regular,Menlo,monospace}
@media(max-width:860px){.enter{grid-template-columns:1fr}.enter main{border:0}.enter aside{display:none}.enter form{margin-top:64px}.page{padding-top:32px}}
`

/** Small helps; every form also works without them. */
const JS = `
addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;
if(b.dataset.show){const i=document.getElementById(b.dataset.show);const on=i.type==='password';i.type=on?'text':'password';b.textContent=on?'Hide':'Show'}
if(b.dataset.copy){navigator.clipboard?.writeText(b.dataset.copy).then(()=>{b.textContent='Copied';setTimeout(()=>b.textContent='Copy',1500)})}});
addEventListener('submit',e=>{const b=e.submitter;if(b)setTimeout(()=>{b.disabled=true;if(b.dataset.busy)b.textContent=b.dataset.busy})});
addEventListener('pageshow',e=>{if(e.persisted)location.reload()});
const live=document.querySelector('[data-states]');
if(live){let at=live.dataset.states;const look=async()=>{try{const r=await fetch('/manager/states');if(r.status===401)return location.assign('/login');if(await r.text()!==at&&!document.querySelector('input:focus'))return location.replace(location.pathname)}catch{}setTimeout(look,document.hidden?5000:1000)};setTimeout(look,1000)}
`

function document(title: string, body: string, fonts: Fonts): string {
  const face = (name: string, path?: string) => (path ? `@font-face{font-family:${name};src:url(/${path}) format("woff2");font-weight:100 900;font-display:swap}` : '')
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} | Bunbase</title><link rel="icon" href="/manager/logo.svg"><style>${face('Inter', fonts.text)}${face('Manrope', fonts.heading)}${CSS}</style></head><body>${body}<script>${JS}</script></body></html>`
}

const note = (n?: Notice): string => (n ? `<p class="notice${n.ok ? '' : ' bad'}" role="${n.ok ? 'status' : 'alert'}">${esc(n.text)}</p>` : '')

const password = (id: string, label: string, autocomplete: string, hint = ''): string =>
  `<div class="field"><label for="${id}">${label}</label><div class="pass"><input id="${id}" name="${id}" type="password" autocomplete="${autocomplete}" required${autocomplete === 'new-password' ? ' minlength="8"' : ''}><button type="button" data-show="${id}">Show</button></div>${hint && `<p class="hint">${hint}</p>`}</div>`

/** Login, or the choice of a password at the first visit. */
export function enterPage(first: boolean, fonts: Fonts, next = '/', token = '', error?: string): string {
  const form = first
    ? `<form method="post" action="/setup"><h1>Set your password</h1><p>It protects every project on this server.</p>${note(error ? { ok: false, text: error } : undefined)}<input type="hidden" name="token" value="${esc(token)}">${password('password', 'Password', 'new-password', 'At least 8 characters.')}${password('again', 'Password again', 'new-password')}<button class="btn go" data-busy="Saving…">Set password</button></form>`
    : `<form method="post" action="/login"><h1>Welcome back</h1><p>Sign in to your server</p>${note(error ? { ok: false, text: error } : undefined)}<input type="hidden" name="next" value="${esc(next)}">${password('password', 'Password', 'current-password')}<button class="btn go" data-busy="Signing in…">Sign in</button></form>`
  return document(first ? 'Set your password' : 'Sign in', `<div class="enter"><main><span class="brand">${LOGO_SVG}Bunbase</span>${form}</main><aside aria-hidden="true">${LOGO_SVG.replaceAll('id="bun', 'id="big').replaceAll('url(#bun', 'url(#big')}</aside></div>`, fonts)
}

const frame = (title: string, body: string, fonts: Fonts, narrow = false): string =>
  document(
    title,
    `<header class="top"><a class="brand" href="/">${LOGO_SVG}Bunbase</a><a class="quiet" href="/server">Server settings</a><form method="post" action="/logout"><button class="quiet">Sign out</button></form></header><main class="page${narrow ? ' narrow' : ''}">${body}</main>`,
    fonts
  )

const STATES: Record<State, string> = { running: 'Running', starting: 'Starting…', stopping: 'Stopping…', paused: 'Paused', failed: 'Not running' }

const action = (ref: string, what: string, label: string, busy: string): string =>
  `<form method="post" action="/projects/${ref}/${what}"><button class="btn" data-busy="${busy}">${label}</button></form>`

export function projectsPage(projects: ProjectView[], states: string, fonts: Fonts, notice?: Notice): string {
  const card = (p: ProjectView) => `<li class="card">
<h2>${p.state === 'running' ? `<a href="/project/${p.ref}">${esc(p.name)}</a>` : esc(p.name)}</h2><a class="quiet menu" href="/projects/${p.ref}" aria-label="Settings of ${esc(p.name)}">Settings</a>
<p class="address">${esc(p.url)}</p><div class="foot"><span class="state ${p.state}">${STATES[p.state]}</span>${p.state === 'paused' ? action(p.ref, 'resume', 'Resume', 'Starting…') : p.state === 'failed' ? action(p.ref, 'restart', 'Try again', 'Starting…') : ''}</div></li>`
  const list = projects.length
    ? `<ul class="projects">${projects.map(card).join('')}</ul>`
    : `<div class="empty">${LOGO_SVG}<h2>Create your first project</h2><p>Each project gets its own PostgreSQL database, users, files and API keys.</p><a class="btn go" href="/new">New project</a></div>`
  return frame('Projects', `<div class="row head"><h1>Projects</h1>${projects.length ? '<a class="btn go" href="/new">New project</a>' : ''}</div>${note(notice)}<div data-states="${esc(states)}">${list}</div>`, fonts)
}

export function newPage(fonts: Fonts, name = '', error?: string): string {
  return frame(
    'New project',
    `<h1>New project</h1><p class="hint" style="margin:8px 0 32px">It gets its own PostgreSQL database, users, files and API keys.</p>${note(error ? { ok: false, text: error } : undefined)}<form method="post" action="/new"><div class="field"><label for="name">Project name</label><input id="name" name="name" value="${esc(name)}" maxlength="60" required autofocus autocomplete="off"></div><div class="row"><button class="btn go" data-busy="Creating…">Create project</button><a class="btn" href="/">Cancel</a></div></form>`,
    fonts,
    true
  )
}

const copy = (label: string, value: string): string =>
  `<div class="field"><label>${label}<span class="copy" style="margin-top:8px"><input readonly value="${esc(value)}"><button type="button" class="btn" data-copy="${esc(value)}">Copy</button></span></label></div>`

export function projectPage(p: ProjectView, proxy: ProxyStatus, states: string, fonts: Fonts, notice?: Notice): string {
  const at = `/projects/${p.ref}`
  const taken = p.hosts.filter((h) => proxy.taken.includes(h))
  const addresses = p.hosts
    .map((h) => {
      const url = `${h.endsWith('.localhost') ? 'http' : 'https'}://${h}`
      return `<div class="row" style="margin-bottom:12px"><a href="${esc(url)}/health" target="_blank" rel="noreferrer">${esc(url)}</a><form method="post" action="${at}/check"><input type="hidden" name="host" value="${esc(h)}"><button class="btn" data-busy="Checking…">${h.endsWith('.localhost') ? 'Check' : 'Check HTTPS'}</button></form></div>`
    })
    .join('')
  const front = proxy.automatic
    ? taken.length
      ? `<p class="notice bad">${esc(taken.join(', '))} is already served by something else in your ${proxy.kind} setup, so it was left as it is.</p>`
      : ''
    : `<p class="hint" style="margin-bottom:16px">These names need Caddy or nginx in front, which is not connected yet. <a href="/server">Connect it</a></p>`
  return frame(
    p.name,
    `<div data-states="${esc(states)}"><div class="row head"><div><h1>${esc(p.name)}</h1><p class="state ${p.state}" style="margin-top:8px">${STATES[p.state]}</p></div><div class="row">${p.state === 'running' ? `<a class="btn go" href="/project/${p.ref}">Open in Studio</a>` : p.state === 'paused' ? action(p.ref, 'resume', 'Resume', 'Starting…') : ''}</div></div>${note(notice)}
${p.error && p.state === 'failed' ? `<p class="notice bad">${esc(p.error)}</p>` : ''}</div>
<section><h2>Address</h2><p class="hint">What your app uses as the Supabase URL.</p>${copy('API URL', p.url)}${front}${proxy.automatic || p.domain ? addresses : ''}</section>
<section><h2>Settings</h2><p class="hint">Saving restarts the project, which takes about a second.</p><form method="post" action="${at}/save">
<div class="field"><label for="name">Name</label><input id="name" name="name" value="${esc(p.name)}" maxlength="60" required></div>
<div class="field"><label for="domain">Your own domain</label><input id="domain" name="domain" value="${esc(p.domain)}" placeholder="api.example.com" autocapitalize="none" spellcheck="false"><p class="hint">Point it at this server first, with an A record. Leave it empty to use the address above.</p></div>
<div class="field"><label for="siteUrl">Your app's address</label><input id="siteUrl" name="siteUrl" type="url" value="${esc(p.siteUrl)}" placeholder="https://www.example.com"><p class="hint">Where links in emails, and sign-ins with Google and others, lead back to.</p></div>
<button class="btn go" data-busy="Saving…">Save</button></form></section>
${p.state === 'paused' ? '' : `<section><h2>Pause</h2><p class="hint">Frees all memory it uses. Its data stays, but apps cannot reach it and its scheduled jobs do not run.</p>${action(p.ref, 'pause', 'Pause project', 'Stopping…')}</section>`}
<section><h2>Delete</h2><p class="hint">Deletes the database, users and files for good. There is no backup.</p><form method="post" action="${at}/delete"><div class="field"><label for="confirm">Type <code>${p.ref}</code> to confirm</label><input id="confirm" name="confirm" autocomplete="off" autocapitalize="none" spellcheck="false" required></div><button class="btn bad" data-busy="Deleting…">Delete project</button></form></section>`,
    fonts,
    true
  )
}

export function serverPage(s: { baseDomain: string; managerDomain?: string }, proxy: ProxyStatus, fonts: Fonts, notice?: Notice): string {
  const name = proxy.kind === 'caddy' ? 'Caddy' : 'nginx'
  const status = proxy.error
    ? `<p class="notice bad">${name}: ${esc(proxy.error)}</p>`
    : proxy.automatic
      ? `<p class="state running">Connected to ${name}. New projects and domains are added by themselves.</p>`
      : proxy.setup
        ? `<p>nginx is running. To let Bunbase add projects to it, run this once on the server. It installs a small program, owned by root, that can only write Bunbase's own nginx file and reload nginx.</p><pre>${esc(proxy.setup)}</pre>`
        : proxy.canStart
          ? `<p style="margin-bottom:16px">Caddy is installed, but not running. Bunbase can run it for you; it stops when Bunbase stops.</p><form method="post" action="/server/caddy"><button class="btn go" data-busy="Starting…">Start Caddy</button></form>`
          : '<p>No Caddy or nginx is running here. Projects work at their ports. For domains and HTTPS, install Caddy: Bunbase finds it by itself.</p>'
  return frame(
    'Server settings',
    `<h1 style="margin-bottom:32px">Server settings</h1>${note(notice)}
<section><h2>Web server in front</h2><p class="hint">Gives projects their domains and HTTPS.</p>${status}<form method="post" action="/server/proxy" style="margin-top:16px"><button class="btn" data-busy="Looking…">Look again</button></form></section>
<section><h2>Domains</h2><p class="hint">Saving restarts the projects whose address changes.</p><form method="post" action="/server/save">
<div class="field"><label for="baseDomain">Projects get an address under</label><input id="baseDomain" name="baseDomain" value="${esc(s.baseDomain)}" required autocapitalize="none" spellcheck="false"><p class="hint">With example.com, the project shop gets shop.example.com. Point *.example.com at this server. localhost is for trying it on your own computer.</p></div>
<div class="field"><label for="managerDomain">Address of this manager</label><input id="managerDomain" name="managerDomain" value="${esc(s.managerDomain)}" placeholder="bunbase.example.com" autocapitalize="none" spellcheck="false"></div><button class="btn go" data-busy="Saving…">Save</button></form>${s.managerDomain ? '<form method="post" action="/server/check" style="margin-top:12px"><button class="btn" data-busy="Checking…">Check HTTPS</button></form>' : ''}</section>
<section><h2>Password</h2><p class="hint">A new password signs out every other browser.</p><form method="post" action="/server/password">${password('current', 'Current password', 'current-password')}${password('password', 'New password', 'new-password', 'At least 8 characters.')}<button class="btn" data-busy="Saving…">Change password</button></form></section>`,
    fonts,
    true
  )
}
