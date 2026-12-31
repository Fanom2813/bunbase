/**
 * Studio's own parts (packages/ui of Supabase) as HTML, for the pages that are not Studio's: the manager's and the inbox. They have the same
 * classes and load the same stylesheet, so they look like Studio, also when that changes. No colors or sizes of our own here:
 * a class that Studio does not use is not in its stylesheet (test/manager.test.ts looks).
 */
import { LOGO_SVG } from './logo.js'
import { THEME_SCRIPT } from './theme.js'

/** Studio's stylesheet in the pack. */
export const STYLESHEET = /^assets\/\d+\/index-.*\.css$/

/** Text made safe for HTML. */
export const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** Lucide's drawings, as Studio has them. */
const ICONS = {
  boxes:
    '<path d="M2.97 12.92A2 2 0 0 0 2 14.63v3.24a2 2 0 0 0 .97 1.71l3 1.8a2 2 0 0 0 2.06 0L12 19v-5.5l-5-3-4.03 2.42Z"/><path d="m7 16.5-4.74-2.85"/><path d="m7 16.5 5-3"/><path d="M7 16.5v5.17"/><path d="M12 13.5V19l3.97 2.38a2 2 0 0 0 2.06 0l3-1.8a2 2 0 0 0 .97-1.71v-3.24a2 2 0 0 0-.97-1.71L17 10.5l-5 3Z"/><path d="m17 16.5-5-3"/><path d="m17 16.5 4.74-2.85"/><path d="M17 16.5v5.17"/><path d="M7.97 4.42A2 2 0 0 0 7 6.13v4.37l5 3 5-3V6.13a2 2 0 0 0-.97-1.71l-3-1.8a2 2 0 0 0-2.06 0l-3 1.8Z"/><path d="M12 8 7.26 5.15"/><path d="m12 8 4.74-2.85"/><path d="M12 13.5V8"/>',
  settings:
    '<path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"/><circle cx="12" cy="12" r="3"/>',
  user: '<path d="M7.06473 19.6328C4.61648 18.0244 3 15.2537 3 12.1055C3 7.13491 7.02944 3.10547 12 3.10547C16.9706 3.10547 21 7.13491 21 12.1055C21 15.2537 19.4273 18.0094 16.979 19.6178M16.9799 22.2844V19.7136C16.9799 17.0258 14.8011 14.8469 12.1133 14.8469C9.42547 14.8469 7.24658 17.0258 7.24658 19.7136V22.2844M15 11.8469C15 13.5038 13.6569 14.8469 12 14.8469C10.3431 14.8469 9 13.5038 9 11.8469C9 10.1901 10.3431 8.84692 12 8.84692C13.6569 8.84692 15 10.1901 15 11.8469Z"/>',
  search: '<path d="m21 21-4.34-4.34"/><circle cx="11" cy="11" r="8"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="12" cy="5" r="1"/><circle cx="12" cy="19" r="1"/>',
  pause: '<circle cx="12" cy="12" r="10"/><line x1="10" x2="10" y1="15" y2="9"/><line x1="14" x2="14" y1="15" y2="9"/>',
  play: '<path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"/>',
  refresh: '<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>',
  warning: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  eye: '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
  trash: '<path d="M10 11v6"/><path d="M14 11v6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  mail: '<path d="m22 7-8.991 5.727a2 2 0 0 1-2.009 0L2 7"/><rect x="2" y="4" width="20" height="16" rx="2"/>',
  out: '<path d="m16 17 5-5-5-5"/><path d="M21 12H9"/><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>',
}
export type Icon = keyof typeof ICONS
export const icon = (name: Icon, size = 14, cls = '', stroke = 1.5): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" class="shrink-0 ${cls}" aria-hidden="true">${ICONS[name]}</svg>`

// ── buttons ────────────────────────────────────────────────────────────

const BUTTON =
  'relative inline-flex items-center justify-center cursor-pointer space-x-2 text-center font-medium ease-[cubic-bezier(0.22,1,0.36,1)] duration-200 transition-[background-color,border-color,color,scale] focus-ring control-surface-shadows disabled:opacity-50 disabled:pointer-events-none'
const VARIANT = {
  primary:
    'border-0 bg-primary-solid bg-[linear-gradient(to_bottom,hsl(var(--colors-white)/0.015),hsl(var(--colors-black)/0.01))] text-primary-solid-foreground shadow-[var(--button-shadow-raised)] hover:bg-[var(--primary-solid-hover)]',
  default: 'border-0 raised-control-surface',
  danger:
    'border-0 bg-destructive bg-[linear-gradient(to_bottom,hsl(var(--colors-white)/0.015),hsl(var(--colors-black)/0.01))] text-destructive-foreground shadow-[var(--button-shadow-raised)] hover:bg-[var(--destructive-hover)]',
  text: 'border text-foreground hover:bg-accent shadow-none border-transparent',
}
const ICON_COLOR = { primary: 'text-primary-solid-foreground/50', default: 'text-foreground-lighter', danger: 'text-destructive-foreground/50', text: 'text-foreground-lighter' }
const SIZE = {
  tiny: 'text-xs px-2.5 py-1 h-[26px] rounded-md',
  icon: 'text-xs w-6 h-6 px-0 rounded-md',
  large: 'w-full text-base px-4 py-2 h-[42px] rounded-[calc(var(--radius-md)*(1+(42/26-1)*0.35))]',
}

export interface ButtonOptions {
  variant?: keyof typeof VARIANT
  size?: keyof typeof SIZE
  icon?: Icon
  /** a link that looks like a button */
  href?: string
  /** a form's button, unless said otherwise */
  type?: 'submit' | 'button'
  /** what it says while the form is being answered */
  busy?: string
  /** attributes, as HTML */
  more?: string
}

export function button(label: string, { variant = 'default', size = 'tiny', icon: name, href, type = 'submit', busy, more = '' }: ButtonOptions = {}): string {
  const inside = `${name ? `<span aria-hidden="true" class="inline-flex items-center justify-center shrink-0 ${ICON_COLOR[variant]}">${icon(name, 14, '', 2)}</span>` : ''}${label && `<span class="truncate">${label}</span>`}`
  const cls = `${BUTTON} ${VARIANT[variant]} ${SIZE[size]}`
  return href !== undefined ? `<a class="${cls}" href="${esc(href)}" ${more}>${inside}</a>` : `<button type="${type}" class="${cls}"${busy ? ` data-busy="${esc(busy)}"` : ''} ${more}>${inside}</button>`
}

// ── fields ─────────────────────────────────────────────────────────────

const INPUT =
  'flex w-full rounded-md border border-control hover:border-control-hover read-only:border-button bg-field placeholder:text-foreground-muted read-only:text-foreground-light focus:border-control-hover focus-ring disabled:cursor-not-allowed disabled:text-foreground-muted transition-colors duration-200 text-sm leading-4 px-3 py-2 h-[34px]'

export const input = (id: string, value: unknown = '', more = '', cls = ''): string => `<input id="${id}" name="${id}" value="${esc(value)}" class="${INPUT} ${cls}" ${more}>`

export const passwordInput = (id: string, autocomplete: string): string =>
  `<div class="relative w-full">${input(id, '', `type="password" autocomplete="${autocomplete}" required${autocomplete === 'new-password' ? ' minlength="8"' : ''} placeholder="••••••••"`, 'pr-10')}<span class="absolute right-1 top-1">${button('', { size: 'icon', icon: 'eye', type: 'button', more: `data-show="${id}" title="Show password" aria-label="Show password"` })}</span></div>`

/** A value to take along, with the button inside the field. */
export const copyInput = (id: string, value: string): string =>
  `<div class="relative w-full">${input(id, value, 'readonly', 'pr-20')}<span class="absolute right-1 top-1 inline-flex">${button('Copy', { icon: 'copy', type: 'button', more: `data-copy="${esc(value)}"` }).replace('h-[26px]', 'h-6')}</span></div>`

export const select = (id: string, options: [value: string, label: string][], chosen: string): string =>
  `<div class="relative w-full"><select id="${id}" name="${id}" class="flex w-full cursor-pointer items-center border-0 focus-ring transition-colors duration-200 text-left control-surface-shadows raised-control-surface text-sm leading-4 px-3 py-2 pr-10 h-[34px] rounded-md">${options.map(([v, label]) => `<option value="${esc(v)}"${v === chosen ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select><span class="absolute right-3 top-2 pointer-events-none text-foreground-lighter">${icon('down', 16)}</span></div>`

const LABEL = 'text-sm transition-colors text-foreground flex gap-2 items-center wrap-break-word leading-normal'

/** A label with its field below it, as on the login. */
export const stacked = (id: string, label: string, control: string, hint = ''): string =>
  `<div class="flex flex-col gap-2"><label class="${LABEL}" for="${id}">${label}</label>${control}${hint && `<p class="text-sm text-foreground-lighter">${hint}</p>`}</div>`

/** A row of a card: label and description on the left, the field on the right. */
export const row = (id: string, label: string, control: string, hint = ''): string =>
  `<div class="relative text-sm flex flex-col-reverse gap-2 md:gap-6 md:flex-row-reverse md:justify-between [&>div]:md:w-1/2"><div class="flex flex-col justify-center items-start md:items-end shrink-0 md:w-1/2 [&>div]:md:w-full">${control}</div><div class="flex flex-col min-w-0 grow order-2"><label class="${LABEL}" for="${id}">${label}</label>${hint && `<p class="text-sm text-foreground-lighter">${hint}</p>`}</div></div>`

/** Something said on the left, and what can be done about it on the right. */
export const line = (what: string, control = ''): string => `<div class="flex items-center justify-between gap-4 text-sm"><div class="min-w-0 break-words text-foreground-light">${what}</div>${control && `<div class="shrink-0">${control}</div>`}</div>`

export const link = (href: string, text: string, more = ''): string => `<a class="text-foreground underline underline-offset-2 break-all" href="${esc(href)}" ${more}>${text}</a>`
export const code = (text: string): string => `<code class="font-mono text-xs text-foreground rounded border bg-muted px-1 py-0.5">${text}</code>`
export const command = (text: string): string => `<pre class="mt-3 w-full rounded-md border bg-field px-3 py-2 font-mono text-xs text-foreground whitespace-pre-wrap break-all">${esc(text)}</pre>`

// ── cards ──────────────────────────────────────────────────────────────

const CARD = 'overflow-hidden rounded-lg border bg-surface-100 text-card-foreground shadow-xs'
export const part = (body: string): string => (body ? `<div class="py-4 px-(--card-padding-x) border-b last:border-none">${body}</div>` : '')
export const card = (...rows: string[]): string => `<div class="${CARD}">${rows.map(part).join('')}</div>`
/** The main button comes first, as it is what Enter presses; it stands on the right. */
export const formCard = (action: string, rows: string[], ...buttons: string[]): string =>
  `<form method="post" action="${action}"><div class="${CARD}">${rows.map(part).join('')}<div class="flex flex-row-reverse items-center gap-2 py-4 px-(--card-padding-x)">${buttons.join('')}</div></div></form>`

export const section = (title: string, hint: string, body: string): string =>
  `<section class="pt-12 last:pb-12 gap-6 flex flex-col"><div class="flex flex-col gap-1"><h2 class="heading-section">${title}</h2>${hint && `<p class="text-sm text-foreground-light">${hint}</p>`}</div>${body}</section>`

const BADGE = {
  default: 'bg-surface-75 text-foreground-light border border-strong',
  warning: 'bg-warning/10 text-warning-600 border border-warning-500',
  // (Studio's has the brand's color, which is orange here and would look like a warning)
  success: 'bg-surface-75 text-green-900 border border-green-900',
  destructive: 'bg-destructive/10 text-destructive border border-border-destructive',
}
export const badge = (text: string, variant: keyof typeof BADGE = 'default'): string =>
  `<span class="inline-flex items-center gap-1 justify-center rounded-full whitespace-nowrap tracking-[0.07em] uppercase font-medium text-[9px] leading-none px-[5.5px] py-[3px] ${BADGE[variant]}">${text}</span>`

/** Studio's Admonition: what happened, or what to look at. `text` is HTML. */
export function message(kind: 'default' | 'success' | 'destructive', text: string, action = ''): string {
  const look = {
    default: ['bg-surface-200/25 border-default', 'text-background bg-foreground-muted'],
    success: ['bg-brand-400/15 dark:bg-brand-default/10 border-brand-400 dark:border-brand-500', 'text-white dark:text-primary bg-brand-default dark:bg-brand-500/50'],
    destructive: ['bg-destructive-200 border-destructive-400', 'text-destructive-200 bg-destructive-600'],
  }[kind]
  const drawing =
    kind === 'success'
      ? 'M14.7803 7.78033C15.0732 7.48744 15.0732 7.01256 14.7803 6.71967C14.4874 6.42678 14.0126 6.42678 13.7197 6.71967L9.25 11.1893L7.28033 9.21967C6.98744 8.92678 6.51256 8.92678 6.21967 9.21967C5.92678 9.51256 5.92678 9.98744 6.21967 10.2803L8.71967 12.7803C9.01256 13.0732 9.48744 13.0732 9.78033 12.7803L14.7803 7.78033Z'
      : 'M9.4 4.4h2.2v7H9.4zM9.4 13.4h2.2v2.2H9.4z'
  return `<div role="${kind === 'destructive' ? 'alert' : 'status'}" class="relative w-full text-sm rounded-lg border p-4 overflow-hidden leading-normal text-foreground ${look[0]}"><div class="flex items-start gap-3"><svg viewBox="0 0 21 20" width="23" height="23" fill="currentColor" aria-hidden="true" class="shrink-0 rounded-sm p-1 ${look[1]}"><path d="${drawing}"/></svg><div class="min-w-0 flex-1 flex flex-row items-center justify-between gap-x-6"><div class="mt-0.5 whitespace-pre-wrap break-words">${text}</div>${action && `<div class="shrink-0">${action}</div>`}</div></div></div>`
}

export const empty = (name: Icon, title: string, text: string, action = ''): string =>
  `<aside class="border border-dashed w-full bg-surface-100 rounded-lg px-4 py-10 flex flex-col items-center gap-y-3">${icon(name, 24, 'text-foreground-muted')}<div class="flex flex-col items-center text-center text-balance"><h3>${title}</h3><p class="text-foreground-light text-sm max-w-[640px]">${text}</p></div>${action}</aside>`

// ── menus ──────────────────────────────────────────────────────────────

const ITEM = 'relative flex w-full cursor-pointer select-none items-center gap-2 rounded-item px-2 py-1.5 text-xs outline-hidden transition-colors hover:bg-overlay-hover hover:text-foreground focus:bg-overlay-hover focus:text-foreground'
export const itemLink = (name: Icon, text: string, href: string): string => `<a class="${ITEM}" href="${esc(href)}">${icon(name, 14, 'text-foreground-lighter')}${text}</a>`
export const itemButton = (name: Icon, text: string, more = '', type = 'button'): string => `<button type="${type}" class="${ITEM}" ${more}>${icon(name, 14, 'text-foreground-lighter')}${text}</button>`
export const itemPost = (name: Icon, text: string, action: string, title = ''): string =>
  `<form method="post" action="${esc(action)}">${itemButton(name, text, title && `title="${esc(title)}"`, 'submit')}</form>`
export const separator = '<div class="-mx-1 my-1 h-px bg-border-overlay"></div>'

/** @param opener the classes and content of what opens it */
const menu = (label: string, opener: [cls: string, inside: string], items: string): string =>
  `<details class="relative" data-menu><summary class="${opener[0]}" aria-label="${esc(label)}" title="${esc(label)}">${opener[1]}</summary><div class="absolute right-0 top-full mt-1 z-50 min-w-32 w-48 rounded-md bg-overlay floating-surface-shadow-md p-1 text-foreground-light">${items}</div></details>`
export const moreMenu = (label: string, items: string): string => menu(label, [`${BUTTON} ${VARIANT.text} ${SIZE.icon}`, icon('more', 14, 'text-foreground-lighter', 2)], items)

const THEMES: [string, string][] = [['dark', 'Dark'], ['light', 'Light'], ['system', 'System']]
const userMenu = (items: string, last: string): string =>
  menu(
    'Settings',
    ['flex items-center justify-center cursor-pointer rounded-full overflow-hidden h-8 w-8 bg-foreground text-background focus-ring', icon('user', 18)],
    `${items && items + separator}<div class="px-2 py-1.5 text-xs text-foreground-lighter">Theme</div>${THEMES.map(([value, name]) => `<button type="button" class="${ITEM} pl-8" data-theme-choice="${value}"><span class="absolute left-3 hidden h-2 w-2 rounded-full bg-foreground"></span>${name}</button>`).join('')}${last && separator + last}`
  )

// ── pages ──────────────────────────────────────────────────────────────

/** Only what the stylesheet cannot know: places, no looks. */
const CSS = `select{appearance:none;background-image:none}summary{list-style:none}summary::-webkit-details-marker{display:none}.cover::after{content:"";position:absolute;inset:0}
.rail>div{width:3rem;transition:width .1s linear}.rail>div:hover,.rail>div:focus-within{width:13rem}[data-theme-choice][aria-pressed=true]>span{display:block}[hidden]{display:none!important}`

/** Small helps; every form also works without them. */
const JS = `
addEventListener('click',e=>{const t=e.target;document.querySelectorAll('[data-menu][open]').forEach(m=>{if(!m.contains(t))m.open=false});const b=t.closest('button');if(!b)return;
if(b.dataset.show){const i=document.getElementById(b.dataset.show);const on=i.type==='password';i.type=on?'text':'password';b.title=on?'Hide password':'Show password';b.setAttribute('aria-label',b.title)}
if(b.dataset.themeChoice){localStorage.setItem('theme',b.dataset.themeChoice);dispatchEvent(new Event('storage'));theme()}
if(b.dataset.copy){const s=b.querySelector('.truncate');navigator.clipboard?.writeText(b.dataset.copy).then(()=>{if(s){s.textContent='Copied';setTimeout(()=>s.textContent='Copy',1500)}else b.closest('details').open=false})}});
addEventListener('keydown',e=>{if(e.key==='Escape')document.querySelectorAll('[data-menu][open]').forEach(m=>{m.open=false;m.querySelector('summary').focus()})});
const theme=()=>document.querySelectorAll('[data-theme-choice]').forEach(b=>b.setAttribute('aria-pressed',b.dataset.themeChoice===(localStorage.getItem('theme')||'system')));theme();
addEventListener('submit',e=>{const b=e.submitter;if(b)setTimeout(()=>{b.disabled=true;const s=b.querySelector('.truncate');if(b.dataset.busy&&s)s.textContent=b.dataset.busy})});
addEventListener('pageshow',e=>{if(e.persisted)location.reload()});
`

/** @param css Studio's stylesheet; `script` runs after the page's own */
export function document(title: string, body: string, { css, script = '', favicon = '/manager/logo.svg' }: { css?: string; script?: string; favicon?: string } = {}): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} | Bunbase</title><link rel="icon" href="${favicon}"><script>${THEME_SCRIPT}</script>${css ? `<link rel="stylesheet" href="/${esc(css)}">` : ''}<style>${CSS}</style></head><body>${body}<script>${JS}${script}</script></body></html>`
}

export const logo = (height: number): string => LOGO_SVG.replace('<svg ', `<svg style="height:${height}px;width:${height}px" `)

const railItem = (name: Icon, text: string, href: string, active: boolean): string =>
  `<li class="relative"><a href="${href}" title="${text}"${active ? ' data-active="true" aria-current="page"' : ''} class="flex w-full h-8 items-center gap-2 overflow-hidden rounded-md py-2 px-1.5 text-left text-sm outline-hidden ring-sidebar-ring focus-visible:ring-2 text-foreground-lighter data-[active=true]:bg-sidebar-accent data-[active=true]:font-medium data-[active=true]:text-foreground hover:bg-sidebar-accent/50 hover:text-sidebar-accent-foreground">${icon(name, 20)}<span class="truncate">${text}</span></a></li>`

export interface ShellOptions {
  /** beside the logo */
  crumb?: string
  /** right of it, before the user's menu */
  actions?: string
  /** in the user's menu, above and below the themes */
  menu?: string
  menuEnd?: string
  nav?: { icon: Icon; text: string; href: string; active: boolean }[]
  home?: string
}

/** Studio's frame: the bar at the top, and the icons on the left that open to their names. */
export const shell = (body: string, { crumb, actions = '', menu: items = '', menuEnd = '', nav, home = '/' }: ShellOptions): string =>
  `<div class="flex flex-col h-screen w-screen"><header class="flex h-12 items-center shrink-0 border-b"><div class="flex items-center justify-between h-full pr-3 flex-1 gap-x-8 pl-4"><div class="flex items-center text-sm"><a class="flex items-center justify-center shrink-0" href="${home}" title="Projects">${logo(18)}<span class="sr-only">Bunbase</span></a>${crumb ? `<span class="pl-4 text-foreground">${crumb}</span>` : ''}</div><div class="flex items-center gap-x-2">${actions}${userMenu(items, menuEnd)}</div></div></header><div class="flex flex-1 w-full overflow-y-hidden">${
    nav ? `<div class="rail w-12 relative hidden md:block text-sidebar-foreground shrink-0"><div class="absolute h-full inset-y-0 left-0 overflow-hidden border-r bg-sidebar z-50"><nav><ul class="flex flex-col gap-1 p-2">${nav.map((n) => railItem(n.icon, n.text, n.href, n.active)).join('')}</ul></nav></div></div>` : ''
  }<main class="relative h-full w-full overflow-y-auto">${body}</main></div></div>`

/** The width of Studio's settings pages, or that of its lists. */
export const container = (body: string, wide = false): string => `<div class="mx-auto w-full @container px-6 xl:px-10 ${wide ? 'max-w-[1200px]' : 'max-w-[768px]'}">${body}</div>`
export const heading = (title: string, text = '', aside = ''): string =>
  `<div class="flex items-center justify-between gap-4 pt-12"><div class="flex flex-col gap-1"><h1 class="heading-title">${title}</h1>${text && `<div class="heading-subSection text-foreground-light">${text}</div>`}</div>${aside && `<div class="shrink-0">${aside}</div>`}</div>`
