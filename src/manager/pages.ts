/**
 * The manager's own pages: login, projects, new project and settings. Plain HTML forms, made of Studio's parts (src/studio/ui.ts)
 * and laid out like the page of Studio that does the same.
 */
import { button, badge, card, code, command, container, copyInput, document, empty, esc, formCard, heading, icon, input, itemButton, itemLink, itemPost, line, link, logo, message, moreMenu, passwordInput, row, section, select, separator, shell, stacked, type Icon } from '../studio/ui.js'
import type { ProxyStatus } from './proxy.js'
import { isLocalName, type Project, type State } from './projects.js'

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

const note = (n?: Notice): string => (n ? message(n.ok ? 'success' : 'destructive', esc(n.text)) : '')

/** The page is loaded again when a project changes its state, unless somebody types. */
const LIVE = `const live=document.querySelector('[data-states]');
if(live){let at=live.dataset.states;const look=async()=>{try{const r=await fetch('/manager/states');if(r.status===401)return location.assign('/login');if(await r.text()!==at&&!document.querySelector('input:focus,[data-menu][open]'))return location.replace(location.pathname)}catch{}setTimeout(look,document.hidden?5000:1000)};setTimeout(look,1000)}
`

const frame = (title: string, at: 'projects' | 'server' | '', body: string, css?: string, script = '', crumb = ''): string =>
  document(
    title,
    shell(body, {
      crumb,
      menu: itemLink('settings', 'Server settings', '/server'),
      menuEnd: itemPost('out', 'Sign out', '/logout'),
      nav: [
        { icon: 'boxes', text: 'Projects', href: '/', active: at === 'projects' },
        { icon: 'settings', text: 'Server settings', href: '/server', active: at === 'server' },
      ],
    }),
    { css, script: LIVE + script }
  )

/** Login, or the choice of a password at the first visit. */
export function enterPage(first: boolean, css?: string, next = '/', token = '', error?: string): string {
  const wrong = error ? message('destructive', esc(error)) : ''
  const go = (label: string, busy: string) => button(label, { variant: 'primary', size: 'large', busy })
  const form = first
    ? `<form method="post" action="/setup" class="flex flex-col gap-4">${wrong}<input type="hidden" name="token" value="${esc(token)}">${stacked('password', 'Password', passwordInput('password', 'new-password'), 'At least 8 characters.')}${stacked('again', 'Password again', passwordInput('again', 'new-password'))}${go('Set password', 'Saving…')}</form>`
    : `<form method="post" action="/login" class="flex flex-col gap-4">${wrong}<input type="hidden" name="next" value="${esc(next)}">${stacked('password', 'Password', passwordInput('password', 'current-password'))}${go('Sign in', 'Signing in…')}</form>`
  const [title, text] = first ? ['Set your password', 'It protects every project on this server'] : ['Welcome back', 'Sign in to your server']
  const big = logo(280).replaceAll('id="bun', 'id="big').replaceAll('url(#bun', 'url(#big')
  return document(
    first ? 'Set your password' : 'Sign in',
    `<div class="relative flex flex-col bg-alternative min-h-screen"><div class="absolute top-0 w-full px-8 mx-auto sm:px-6 lg:px-8 mt-6"><span class="flex items-center gap-2 text-xl font-medium text-foreground">${logo(24)}Bunbase</span></div><div class="flex flex-1 h-full"><main class="flex flex-col items-center flex-1 shrink-0 px-5 pt-16 pb-8 border-r shadow-lg bg-studio border-default"><div class="flex-1 flex flex-col justify-center w-[330px] sm:w-[384px]"><div class="mb-10"><h1 class="mt-8 mb-2 lg:text-3xl">${title}</h1><h2 class="text-sm text-foreground-light">${text}</h2></div>${form}</div></main><aside class="flex-col items-center justify-center flex-1 shrink hidden basis-1/4 xl:flex" aria-hidden="true">${big}</aside></div></div>`,
    { css }
  )
}

/** A project's settings: in Studio, which only opens while the project runs. */
export const settingsPath = (p: { ref: string; state: State }): string => (p.state === 'running' ? `/project/${p.ref}/settings/general` : `/projects/${p.ref}`)

/** Its end says which one it is. */
const short = (path: string): string => (path.length > 42 ? `…/${path.split('/').slice(-2).join('/')}` : path)

const act = (p: { ref: string }, what: string): string => `/projects/${p.ref}/${what}`
const post = (action: string, control: string): string => `<form method="post" action="${action}">${control}</form>`

/** What can be done with a project in its state. While it starts, it can only be paused. */
const actions = (p: ProjectView): string => {
  const pause = itemPost('pause', 'Pause', act(p, 'pause'), `Stops ${p.name} and frees its memory. Its data stays.`)
  const restart = (label: string) => itemPost('refresh', label, act(p, 'restart'), `Starts ${p.name} again.`)
  const shown: Record<State, string> = {
    running: restart('Restart') + pause,
    failed: restart('Try again') + pause,
    starting: pause,
    stopping: '',
    paused: itemPost('play', 'Resume', act(p, 'resume'), `Starts ${p.name}.`),
  }
  return shown[p.state] && separator + shown[p.state]
}

/** What Studio says at the bottom of a project's card; nothing while all is well. */
const STATUS: Record<State, [icon: Icon, text: string, look: string] | undefined> = {
  running: undefined,
  starting: ['refresh', 'Project is coming up', 'border-warning-400 [&>svg]:text-warning-600'],
  stopping: ['pause', 'Project is pausing', 'border-strong [&>svg]:text-foreground'],
  paused: ['pause', 'Project is paused', 'border-strong [&>svg]:text-foreground'],
  failed: ['warning', 'Project is not running', 'border-destructive-400 [&>svg]:text-destructive-600'],
}

export function projectsPage(projects: ProjectView[], states: string, css?: string, notice?: Notice, proxy?: ProxyStatus): string {
  // its name, once something in front answers to it
  const address = (p: ProjectView) => (proxy?.automatic && p.hosts.find((h) => !proxy.taken.includes(h.host))?.url) || p.url
  const item = (p: ProjectView): string => {
    const status = STATUS[p.state]
    return `<li class="list-none h-min" data-name="${esc(`${p.name} ${p.ref}`.toLowerCase())}"><div class="group relative text-left bg-surface-100 border rounded-md flex flex-row transition ease-in-out duration-150 cursor-pointer hover:bg-surface-200 hover:border-control h-44 pt-5 pb-0">
<div class="flex h-full w-full flex-col space-y-2"><div class="w-full flex flex-col gap-y-0.5 px-5"><div class="flex items-center justify-between"><h2 class="text-sm shrink truncate pr-5"><a class="cover" href="${p.state === 'running' ? `/project/${p.ref}` : settingsPath(p)}">${esc(p.name)}</a></h2><div class="relative z-10">${moreMenu(`Project ${p.name} actions`, itemButton('copy', 'Copy project ID', `data-copy="${esc(p.ref)}"`) + itemLink('settings', 'Settings', settingsPath(p)) + actions(p))}</div></div><p class="text-sm text-foreground-lighter truncate">${esc(address(p))}</p>${p.folder ? `<p class="text-sm text-foreground-lighter truncate" title="${esc(p.folder)}">${esc(short(p.folder))}</p>` : ''}</div>
${status ? `<div role="status" class="w-full mt-auto! p-5 flex flex-row gap-x-2 items-center"><div class="shrink-0 w-6 h-6 border rounded-md flex items-center justify-center ${status[2]}">${icon(status[0])}</div><p class="text-xs">${status[1]}</p></div>` : ''}</div></div></li>`
  }
  const create = button('New project', { variant: 'primary', icon: 'plus', href: '/new' })
  const list = projects.length
    ? `<div class="flex flex-wrap items-center justify-between gap-2 w-full"><div class="relative w-full sm:w-auto"><span class="absolute left-2 top-0 h-full flex items-center text-foreground-light pointer-events-none">${icon('search', 16, '', 2)}</span><input type="search" id="search" aria-label="Search for a project" placeholder="Search for a project" class="flex w-full md:w-64 rounded-md border border-control hover:border-control-hover bg-field placeholder:text-foreground-muted focus:border-control-hover focus-ring transition-colors duration-200 text-xs pl-8 px-2.5 py-1 h-[26px]"></div>${create}</div>
<ul class="w-full mx-auto grid grid-cols-1 gap-4 sm:grid-cols-1 md:grid-cols-1 lg:grid-cols-2 xl:grid-cols-3">${projects.map(item).join('')}</ul><p id="none" hidden class="text-sm text-foreground-light">No project has that name.</p>`
    : empty('boxes', 'Create a project', 'Launch a complete backend built on Postgres.', create)
  return frame(
    'Projects',
    'projects',
    container(`${heading('Projects')}<div class="pt-12 pb-12 gap-5 flex flex-col" data-states="${esc(states)}">${note(notice)}${list}</div>`, true),
    css,
    `const find=document.getElementById('search');find?.addEventListener('input',()=>{let n=0;document.querySelectorAll('[data-name]').forEach(p=>{p.hidden=!p.dataset.name.includes(find.value.trim().toLowerCase());n+=!p.hidden});document.getElementById('none').hidden=n>0});`
  )
}

const ENGINES: Record<string, [string, string]> = {
  native: ['Native PostgreSQL', 'A real PostgreSQL server of its own. Fastest, all extensions, works with any Postgres tool.'],
  wasm: ['WebAssembly (PGlite)', 'PostgreSQL inside the project process: nothing to install, but slower, one connection and fewer extensions.'],
}

export function newPage(css?: string, name = '', error?: string, engines: string[] = ['native', 'wasm'], engine = ''): string {
  const chosen = engine || engines[0]
  const about = engines.map((e) => `<p class="text-sm text-foreground-lighter mt-2" data-engine="${e}"${e === chosen ? '' : ' hidden'}>${esc(ENGINES[e]?.[1] ?? '')}</p>`).join('')
  const options = engines.map((e, i): [string, string] => [e, `${ENGINES[e]?.[0] ?? e}${i ? '' : ' (recommended)'}`])
  const content = (body: string) => `<div class="px-card py-4">${body}</div>`
  return frame(
    'New project',
    '',
    `<section class="relative mx-auto my-10 max-w-2xl px-5">${error ? `<div class="mb-4">${note({ ok: false, text: error })}</div>` : ''}<form method="post" action="/new"><div class="bg-surface-100 rounded-md border shadow-xs overflow-hidden mb-4 md:mb-8"><div class="bg-surface-100 border-b border-default flex items-center px-card py-4"><div><h1 class="text-base font-semibold">Create a new project</h1><p class="text-sm text-foreground-lighter text-balance">Your project will have its own full Postgres database, users, files and API keys.</p></div></div><div class="divide-y">${content(row('name', 'Project name', input('name', name, 'placeholder="Project name" maxlength="60" required autofocus autocomplete="off"')))}${content(row('engine', 'Database engine', `<div>${select('engine', options, chosen)}${about}</div>`))}</div><div class="bg-surface-100 border-t border-default"><div class="flex flex-row-reverse min-h-12 items-center gap-2 px-card">${button('Create new project', { variant: 'primary', busy: 'Creating…' })}${button('Cancel', { href: '/' })}</div></div></div></form></section>`,
    css,
    `const pick=document.getElementById('engine');pick.addEventListener('change',()=>document.querySelectorAll('[data-engine]').forEach(p=>{p.hidden=p.dataset.engine!==pick.value}));`
  )
}

/** For a project that does not run. While it does, its settings are in Studio. */
export function projectPage(p: ProjectView, proxy: ProxyStatus, states: string, css?: string, notice?: Notice): string {
  const taken = p.hosts.map((h) => h.host).filter((h) => proxy.taken.includes(h))
  const addresses = p.hosts.map(({ host, url }) =>
    line(link(`${url}/health`, esc(url), 'target="_blank" rel="noreferrer"'), post(act(p, 'check'), `<input type="hidden" name="host" value="${esc(host)}">${button(url.startsWith('https') ? 'Check HTTPS' : 'Check', { busy: 'Checking…' })}`))
  )
  const front = proxy.automatic
    ? taken.length
      ? line(`${esc(taken.join(', '))} is already served by something else in your ${proxy.kind} setup, so it was left as it is.`)
      : ''
    : line(`For a name of its own it needs Caddy or nginx in front, which is not connected yet. ${link('/server', 'Server settings')}`)
  const plain = 'autocomplete="off" autocapitalize="none" spellcheck="false"'
  const now: Record<State, string> = {
    running: '',
    starting: message('default', 'Project is coming up. This page goes on by itself.'),
    stopping: message('default', 'Project is pausing.'),
    paused: message('default', 'Project is paused. Its data is safe, but apps cannot reach it.', post(act(p, 'resume'), button('Resume project', { variant: 'primary', icon: 'play', busy: 'Starting…' }))),
    failed: message('destructive', `Project is not running.${p.error ? `\n${esc(p.error)}` : ''}`, post(act(p, 'restart'), button('Try again', { icon: 'refresh', busy: 'Starting…' }))),
  }
  const STATE: Record<State, string> = { running: badge('Running', 'success'), starting: badge('Starting', 'warning'), stopping: badge('Stopping'), paused: badge('Paused'), failed: badge('Not running', 'destructive') }
  return frame(
    p.name,
    '',
    container(`${heading('Project Settings', 'General configuration, domains, and lifecycle')}<div class="pt-12 flex flex-col gap-4" data-states="${esc(states)}">${note(notice)}${now[p.state]}</div>
${section('General settings', 'Saving restarts the project, which takes about a second.', formCard(
      act(p, 'save'),
      [
        row('name', 'Project name', input('name', p.name, 'maxlength="60" required')),
        row('ref', 'Project ID', copyInput('ref', p.ref), 'Reference used in APIs and URLs.'),
        ...(p.folder ? [row('folder', 'Folder', copyInput('folder', p.folder), 'Its settings, migrations and functions are read from here. Its data is with the other projects.')] : []),
        row('domain', 'Custom domain', input('domain', p.domain, `placeholder="api.example.com" ${plain}`), 'Point it at this server first, with an A record. Leave it empty to use the address below.'),
        row('siteUrl', "Your app's address", input('siteUrl', p.siteUrl, `type="url" placeholder="https://www.example.com" ${plain}`), 'Where links in emails, and sign-ins with Google and others, lead back to.'),
      ],
      button('Save changes', { variant: 'primary', busy: 'Saving…' })
    ))}
${section('Addresses', '', card(row('url', 'API URL', copyInput('url', p.url), 'What your app uses as the Supabase URL.'), front, ...(proxy.automatic || p.domain ? addresses : [])))}
${p.state === 'paused' || p.state === 'stopping' ? '' : section('Project availability', '', card(line('<p class="text-foreground">Pause project</p><p class="text-foreground-lighter">Frees all memory it uses. Its data stays, but apps cannot reach it and its scheduled jobs do not run.</p>', post(act(p, 'pause'), button('Pause project', { icon: 'pause', busy: 'Stopping…' })))))}
${section('Delete project', 'Deletes the database, users and files for good. There is no backup.', formCard(act(p, 'delete'), [row('confirm', `Type ${code(esc(p.ref))} to confirm`, input('confirm', '', `${plain} required`))], button('Delete project', { variant: 'danger', busy: 'Deleting…' })))}`),
    css,
    '',
    `<span class="inline-flex items-center gap-2">${esc(p.name)}${STATE[p.state]}</span>`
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
    'server',
    container(`<div class="pt-12">${empty('refresh', 'Restarting Bunbase…', '<span id="wait" role="status">This page goes on by itself in a few seconds.</span>')}</div>`),
    css,
    `let n=0;const again=async()=>{try{if((await fetch('/health',{cache:'no-store',signal:AbortSignal.timeout(3000)})).ok)return location.replace('/')}catch{}if(++n===60)document.getElementById('wait').textContent='It takes longer than usual. The terminal where Bunbase runs says why.';setTimeout(again,500)};setTimeout(again,1000);`
  )
}

/** @param own the manager's own name in front, as the browser opens it */
export function serverPage(s: { baseDomain: string; managerDomain?: string; localHttps?: boolean }, own: string | undefined, proxy: ProxyStatus, css?: string, notice?: Notice, program?: { version: string; installed?: string }): string {
  const name = proxy.kind === 'caddy' ? 'Caddy' : 'nginx'
  const look = post('/server/proxy', button('Look again', { busy: 'Looking…' }))
  const local = isLocalName(s.baseDomain)
  const state = (label: string, variant: Parameters<typeof badge>[1], text: string) => line(`<span class="flex items-center gap-2">${badge(label, variant)}<span class="text-foreground">${text}</span></span>`, look)
  const status = proxy.error
    ? [state('Error', 'destructive', `${name} is not connected`), line(`<span class="whitespace-pre-wrap">${esc(proxy.error)}</span>`)]
    : proxy.automatic
      ? [state('Connected', 'success', `${name} gets new projects and domains by itself.`)]
      : proxy.setup
        ? [
            state('One step left', 'warning', 'nginx is running, and needs one command'),
            `<p class="text-sm text-foreground-light">To let Bunbase add projects to it, run this once on the server. It installs a small program, owned by root, that can only write Bunbase's own nginx file and reload nginx.</p>${command(proxy.setup)}`,
          ]
        : proxy.canStart
          ? [
              state('Off', 'default', 'Caddy is installed, but not running'),
              line(`Bunbase can run it for you. It stops when Bunbase stops.${local ? ` Projects then have names without a port, like ${code('http://shop.localhost')}.` : ''}`, post('/server/caddy', button('Start Caddy', { variant: 'primary', busy: 'Starting…' }))),
            ]
          : [state('Off', 'default', 'No Caddy or nginx is running here'), line('Projects work at their ports. For domains and HTTPS, install Caddy: Bunbase finds it by itself.')]
  const https = s.localHttps && proxy.kind === 'caddy'
  const names = [
    own ? line(`This page: ${link(own, esc(own))}<br>Each project: ${code(`${https ? 'https' : 'http'}://&lt;project&gt;.${esc(s.baseDomain)}`)}`) : '',
    proxy.kind !== 'caddy'
      ? line('HTTPS on these names needs Caddy.')
      : line(
          `<p class="text-foreground">HTTPS</p><p class="text-foreground-lighter">${https ? 'It is on. http:// goes on working too.' : 'It is off. Most apps do not need it on this computer.'}</p>`,
          post('/server/https', `<input type="hidden" name="on" value="${https ? '' : '1'}">${button(`Turn ${https ? 'off' : 'on'} HTTPS`, { busy: 'Saving…' })}`)
        ),
    https ? `<p class="text-sm text-foreground-light">The browser warns until this computer trusts Caddy's certificates. Run this once in a terminal; it asks for your password.</p>${command('caddy trust')}` : '',
  ]
  const plain = 'autocapitalize="none" spellcheck="false"'
  return frame(
    'Server settings',
    'server',
    container(`${heading('Server Settings', 'Domains, password and version of this Bunbase')}${notice ? `<div class="pt-12">${note(notice)}</div>` : ''}
${section('Web server in front', 'Gives projects their domains and HTTPS.', card(...status))}
${proxy.automatic && !proxy.error && local ? section('Names on this computer', 'They work in browsers on this computer only. Other programs may not know them: the address with the port always works.', card(...names)) : ''}
${section('Domains', 'Saving restarts the projects whose address changes.', formCard(
      '/server/save',
      [
        row('baseDomain', 'Projects get an address under', input('baseDomain', s.baseDomain, `required ${plain}`), 'With example.com, the project shop gets shop.example.com. Point *.example.com at this server. localhost is for trying it on your own computer.'),
        row('managerDomain', 'Address of this manager', input('managerDomain', s.managerDomain, `placeholder="bunbase.example.com" ${plain}`)),
      ],
      button('Save changes', { variant: 'primary', busy: 'Saving…' }),
      s.managerDomain ? button('Check HTTPS', { busy: 'Checking…', more: 'formaction="/server/check" formnovalidate' }) : ''
    ))}
${section('Password', 'A new password signs out every other browser.', formCard('/server/password', [row('current', 'Current password', passwordInput('current', 'current-password')), row('password', 'New password', passwordInput('password', 'new-password'), 'At least 8 characters.')], button('Change password', { variant: 'primary', busy: 'Saving…' })))}
${program ? section('Restart', 'Projects are offline for a few seconds. Paused ones stay paused.', card(line(newer(program), post('/server/restart', button('Restart Bunbase', { variant: program.installed && program.installed !== program.version ? 'primary' : 'default', icon: 'refresh', busy: 'Restarting…' }))))) : ''}`),
    css
  )
}
