/**
 * Supabase Studio as Supabase releases it, made into Bunbase's pack.
 *
 * Studio (https://github.com/supabase/supabase, Copyright Supabase, Apache License
 * 2.0) is a static app plus a small server. Only the static app is taken, from the
 * official container image; `api.ts` does the server's work. Changes made here:
 * Bunbase's name, logo and orange (theme.ts) in place of Supabase's, its license added, and files nothing uses left out.
 */
import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { sha256Hex } from '../crypto.js'
import { CONNECT_MODULE, CONNECT_REPLACED } from './connect.js'
import { HELP_REPLACED } from './help.js'
import { ADDRESSES_MODULE, PROJECT_SETTINGS_REPLACED } from './project-settings.js'
import { REFRESH_MODULE, REFRESH_REPLACED } from './refresh.js'
import { StudioPack, writePack } from './pack.js'
import { LOADER_PARTS, loaderStyle, LOGO_LAYERS, LOGO_PNG, LOGO_SVG, LOGO_TOP, wordmark } from './logo.js'
import { ORANGE, THEME } from './theme.js'

/** The Studio release Bunbase ships. To move to a newer one, change all three together. */
export const STUDIO_RELEASE = '2026.12.21-sha-0ceff90'
/** The image layer that holds the app, and so the checksum of what is downloaded. */
const LAYER = 'sha256:86bb55d9b64a528c47582ac08fa9a3e255fb7b1925af56d443a9ebf27ceb4271'
const PUBLIC_DIR = 'app/apps/studio/.output/public/'
/** Raise when `customize` changes, so cached packs are rebuilt. */
const REVISION = 17

const PACK_NAME = `studio-${STUDIO_RELEASE}-${REVISION}.pack`

/** Says which release and revision a pack was made from. */
const STAMP = '_bunbase'

/** Whether the pack at `path` is what {@link buildStudioPack} would make now. */
export async function isCurrentPack(path: string): Promise<boolean> {
  try {
    const { body } = await (await StudioPack.open(Bun.file(path))).read(STAMP, false)
    return (await new Response(body as BodyInit).text()) === PACK_NAME
  } catch {
    return false
  }
}

/** Source maps, icons of other sizes, and pictures no page of this release refers to. */
const UNUSED =
  /\.map$|^archive\/|^\.well-known\/|^favicon\/(archive|staging)\/|^img\/(vault(-dark|-light)?\.png|wrappers-(dark|light)\.png|eastwood-fatal-error\.svg)$/

/** Says in a file that it is not as Supabase released it, as its license asks. */
const CHANGED = 'Changed by Bunbase: name, logo and colors. See /THIRD_PARTY_NOTICES.txt'

/**
 * Supabase's name and logo are its trademarks, which its license does not give away: Studio carries Bunbase's own. What
 * stays is text that speaks about Supabase itself (its client libraries, its CLI, who wrote an integration).
 */
const REPLACED: { in: RegExp; from: RegExp; to: string | ((...found: any[]) => string) }[] = [
  { in: /^_shell\.html$/, from: /<title>Supabase<\/title>/g, to: '<title>Bunbase</title>' },
  { in: /^assets\/.*\.js$/, from: /"app:title":null/g, to: '"app:title":"Bunbase"' },
  { in: /^_shell\.html$|^assets\/.*\.js$/, from: /\bSupabase Studio\b/g, to: 'Bunbase Studio' },
  // page titles, and what stands in for a title that is not set
  { in: /^assets\/.*\.js$/, from: /(brand:|title:|[\w$]\|\||\?\?)`Supabase( Dashboard)?`(?<!\.name\|\|`Supabase`)/g, to: '$1`Bunbase`' },
  { in: /^assets\/.*\.js$/, from: / \| Supabase`/g, to: ' | Bunbase`' },
  // what a screen reader says for the logo
  { in: /^assets\/.*\.js$/, from: /(alt:|"aria-label":)`[Ss]upabase( Logo)?`/g, to: '$1`Bunbase`' },
  // the head of a notebook's PDF, where the logo is drawn
  { in: /^assets\/exportNotebookToPdf/, from: /headerLogoText,children:`supabase`/g, to: 'headerLogoText,children:`bunbase`' },
  { in: /^assets\/exportNotebookToPdf/, from: /d:`M63\.7076[^`]*`,fill:`#3ECF8E`/g, to: `d:\`${LOGO_TOP}\`,fill:\`#ee8f32\`` },
  { in: /^assets\/exportNotebookToPdf/, from: /d:`M45\.317 2\.07103[^`]*`,fill:`#3ECF8E`/g, to: `d:\`${LOGO_LAYERS}\`,fill:\`#c9621f\`` },
  // the outline that is traced while a page loads: in the page itself, in the app (the same, or React draws it again), and how it moves
  {
    in: /^_shell\.html$/,
    from: /<svg [^>]*class="(_loading_\w+)"><path d="M30\.2571 [^>]*><\/path><\/svg>/g,
    to: `<div class="$1">${'<i></i>'.repeat(LOADER_PARTS)}</div>`,
  },
  {
    in: /^assets\/index-.*\.js$/,
    from: /\(0,([\w$]+)\.jsx\)\(`svg`,\{width:`60`,height:`62`,[^{}]*className:([\w$.]+),children:\(0,[\w$]+\.jsx\)\(`path`,\{d:`M30\.2571 [^}]*\}\)\}\)/g,
    to: `(0,$1.jsxs)(\`div\`,{className:$2,children:[${Array(LOADER_PARTS).fill('(0,$1.jsx)(`i`,{})').join(',')}]})`,
  },
  {
    in: /^assets\/index-.*\.css$/,
    from: /(\._loading_\w+) path\{[^}]*\}@keyframes (_dash_\w+)\{0%\{[^}]*\}to\{[^}]*\}\}/g,
    to: loaderStyle('$1', '$2'),
  },
  // Supabase's green, where it is not one of the stylesheet's variables
  // (a chart's second color is an orange already, so it gets another)
  { in: /^assets\/Charts\..*\.js$/, from: /`#3ECF8E`,`#DA760B`/g, to: `\`${ORANGE}\`,\`#2a9d8f\`` },
  { in: /^assets\/.*\.js$/, from: /#3ECF8E/gi, to: ORANGE },
  { in: /^assets\/index-.*\.css$/, from: /#24b47e/g, to: 'var(--primary)' },
  { in: /^assets\/index-.*\.css$/, from: /$(?![\s\S])/, to: THEME },
  ...CONNECT_REPLACED,
  ...HELP_REPLACED,
  ...REFRESH_REPLACED,
  ...PROJECT_SETTINGS_REPLACED,
]

/** Pictures of Supabase's own logo, by what they become. The icon beside its client library stays: it stands for that library. */
const PICTURES: { is: RegExp; body: string | Uint8Array }[] = [
  { is: /^(img\/)?supabase-logo\.svg$|^favicon\/(local\/)?favicon\.ico$/, body: LOGO_SVG },
  { is: /^img\/supabase-(logo|og)\.png$|^favicon\/(local\/)?(android|apple)-icon-[\dx]+\.png$/, body: LOGO_PNG },
  { is: /^img\/supabase-light\.svg$/, body: wordmark('#1f1f1f') },
  { is: /^img\/supabase-dark\.svg$/, body: wordmark('#ffffff') },
  {
    is: /^favicon\/(local\/)?manifest\.json$/,
    body: JSON.stringify({
      name: 'Bunbase Studio',
      short_name: 'Bunbase',
      display: 'standalone',
      theme_color: '#1C1C1C',
      background_color: '#1C1C1C',
      scope: '/',
      start_url: '/',
      icons: [{ src: 'android-icon-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any' }],
    }),
  },
]
/** The shape of Supabase's logo, wherever it is drawn: filled, and as the outline of its loading animation. */
const THEIR_LOGO = /M63\.70\d* 110\.28|M30\.2571 4\.128/

/** Fails when a new release moved something, instead of shipping it half-branded. */
function rebrand(files: Map<string, Uint8Array>): void {
  const expect = (hits: number, what: unknown): void => {
    if (hits === 0) throw new Error(`Studio ${STUDIO_RELEASE}: nothing matches ${what}`)
  }
  for (const { is, body } of PICTURES) {
    const found = [...files.keys()].filter((path) => is.test(path))
    expect(found.length, is)
    for (const path of found) files.set(path, Buffer.from(body as string))
  }
  const hits = REPLACED.map(() => 0)
  for (const [path, body] of files) {
    if (!/^_shell\.html$|^assets\/.*\.(js|css)$/.test(path)) continue
    const before = Buffer.from(body).toString()
    let text = before
    REPLACED.forEach((r, i) => {
      if (!r.in.test(path)) return
      const after = text.replace(r.from, r.to as string)
      if (after !== text) hits[i]++
      text = after
    })
    if (text !== before) files.set(path, Buffer.from(/\.(js|css)$/.test(path) ? `/* ${CHANGED} */\n${text}` : `${text}<!-- ${CHANGED} -->`))
  }
  REPLACED.forEach((r, i) => expect(hits[i], r.from))
  for (const [path, body] of files) {
    if (!/\.(js|html|svg)$/.test(path) || path === 'img/libraries/supabase-icon.svg') continue
    if (THEIR_LOGO.test(Buffer.from(body).toString())) throw new Error(`Studio ${STUDIO_RELEASE}: Supabase's logo is still in ${path}`)
  }
}

/** Browsers keep files under assets/ for a year, so those of another revision need other addresses: a folder of their own. */
function versionAssets(files: Map<string, Uint8Array>): void {
  const old = [...files.keys()].filter((path) => path.startsWith('assets/'))
  const known = new Set(old)
  const moved = (path: string) => path.replace('assets/', `assets/${REVISION}/`)
  for (const [path, body] of files) {
    if (!/\.(js|css|html)$/.test(path)) continue
    const text = Buffer.from(body).toString()
    const after = text.replace(/\bassets\/[^"'`)\\\s,;?#]+/g, (p) => (known.has(p) ? moved(p) : p))
    if (after !== text) files.set(path, Buffer.from(after))
  }
  for (const path of old) {
    files.set(moved(path), files.get(path)!)
    files.delete(path)
  }
}

async function customize(files: Map<string, Uint8Array>): Promise<void> {
  for (const path of files.keys()) if (UNUSED.test(path)) files.delete(path)
  if (!files.has('_shell.html')) throw new Error(`Studio ${STUDIO_RELEASE}: no _shell.html`)
  rebrand(files)
  files.set('assets/bunbase-connect.js', Buffer.from(CONNECT_MODULE))
  files.set('assets/bunbase-refresh.js', Buffer.from(REFRESH_MODULE))
  files.set('assets/bunbase-addresses.js', Buffer.from(ADDRESSES_MODULE))
  versionAssets(files)
  files.set('THIRD_PARTY_NOTICES.txt', await Bun.file(join(import.meta.dirname, '../../THIRD_PARTY_NOTICES.md')).bytes())
}

async function download(log: (m: string) => void): Promise<Uint8Array> {
  log(`downloading Studio ${STUDIO_RELEASE}…`)
  const auth = await fetch('https://auth.docker.io/token?service=registry.docker.io&scope=repository:supabase/studio:pull')
  if (!auth.ok) throw new Error(`Studio download: registry sign-in failed (HTTP ${auth.status})`)
  const { token } = (await auth.json()) as { token: string }
  const res = await fetch(`https://registry-1.docker.io/v2/supabase/studio/blobs/${LAYER}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw new Error(`Studio download failed (HTTP ${res.status})`)
  const layer = await res.bytes()
  const got = `sha256:${sha256Hex(layer)}`
  if (got !== LAYER) throw new Error(`Studio download is damaged: expected ${LAYER}, got ${got}`)
  return layer
}

/** Download the release and write its pack to `path`. */
export async function buildStudioPack(path: string, opts: { quality: number; log: (m: string) => void }): Promise<void> {
  const archive = await new Bun.Archive(await download(opts.log)).files()
  const files = new Map<string, Uint8Array>()
  for (const [name, file] of archive) {
    const at = name.indexOf(PUBLIC_DIR)
    if (at !== -1 && !name.endsWith('.map')) files.set(name.slice(at + PUBLIC_DIR.length), await file.bytes())
  }
  await customize(files)
  files.set(STAMP, Buffer.from(PACK_NAME))
  await mkdir(dirname(path), { recursive: true })
  const partial = `${path}.${process.pid}.tmp` // another process may be doing the same
  try {
    await Bun.write(partial, await writePack(files, opts.quality))
    await rename(partial, path)
  } finally {
    await rm(partial, { force: true })
  }
}

/**
 * Find Studio: inside the single binary, next to the built package, or in the
 * cache. A source checkout has neither of the first two and downloads it once.
 */
export async function openStudio(log: (m: string) => void = () => {}): Promise<StudioPack> {
  const own = process.env.BUNBASE_STUDIO_PACK
  if (own) return StudioPack.open(Bun.file(own))
  const embedded = Bun.embeddedFiles.find((f) => /studio[^/]*\.pack$/.test((f as File).name))
  if (embedded) return StudioPack.open(embedded)
  const shipped = join(import.meta.dirname, 'studio.pack')
  if (existsSync(shipped)) return StudioPack.open(Bun.file(shipped))
  const cache = join(homedir(), '.cache', 'bunbase')
  const cached = join(cache, PACK_NAME)
  if (!existsSync(cached)) {
    await buildStudioPack(cached, { quality: 5, log })
    // earlier releases of this same file
    for (const name of await readdir(cache)) {
      if (/^studio-.*\.pack$/.test(name) && name !== PACK_NAME) await rm(join(cache, name), { force: true })
    }
  }
  return StudioPack.open(Bun.file(cached))
}
