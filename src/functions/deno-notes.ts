/**
 * What to change in a function that was written for Deno, as Supabase's examples are. Nothing of Deno runs here: this
 * only reads the function's files and says, line by line, what to write instead.
 */
import { existsSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'

const MOST_FILES = 100
const MOST_NOTES = 20

/** What to write for a `Deno.…` that starts `code`. */
function forGlobal(code: string): string {
  const env = /^Deno\.env\.get\(\s*(['"`])([A-Za-z_]\w*)\1\s*\)/.exec(code)
  if (env) return `process.env.${env[2]} instead of ${env[0]}`
  const name = /^Deno\.\w+/.exec(code)![0]
  switch (name) {
    case 'Deno.env': return 'process.env instead of Deno.env'
    case 'Deno.serve': return 'export default { fetch(req) { … } } instead of Deno.serve(…)'
    case 'Deno.readFile': return 'await Bun.file(path).bytes() instead of Deno.readFile(path)'
    case 'Deno.readTextFile': return 'await Bun.file(path).text() instead of Deno.readTextFile(path)'
    case 'Deno.writeFile':
    case 'Deno.writeTextFile': return `await Bun.write(path, data) instead of ${name}(path, data)`
    case 'Deno.upgradeWebSocket': return 'fetch(req, server) { server.upgrade(req) } and a websocket object beside it, instead of Deno.upgradeWebSocket(req)'
    default: return `what Bun or Node has for ${name}`
  }
}

/** `@scope/name@1/sub` in its parts. */
function parts(spec: string): { name: string; version?: string; path: string } | undefined {
  const m = /^\/?((?:@[^/@]+\/)?[^/@]+)(?:@([^/]+))?(\/.*)?$/.exec(spec)
  return m ? { name: m[1], version: m[2], path: m[3] ?? '' } : undefined
}

/** What to write for an import only Deno understands; undefined for one Bun does. */
function forImport(spec: string): string | undefined {
  const [scheme] = /^(npm:|jsr:|https?:)/.exec(spec) ?? []
  if (!scheme) return
  if (/edge-runtime\.d\.ts$/.test(spec)) return `remove the import of '${spec}': it only has types for Deno`
  if (/^https:\/\/deno\.land\/std[^/]*\/http\/server\.ts$/.test(spec)) return `use export default { fetch(req) { … } } instead of serve(…) from '${spec}'`
  const cdn = /^https?:\/\/(?:esm\.sh\/(?:v\d+\/|stable\/)?|cdn\.skypack\.dev\/|unpkg\.com\/|cdn\.jsdelivr\.net\/npm\/)(?!jsr\/|gh\/|pr\/)([^?#]+)/.exec(spec)
  const pkg = scheme === 'https:' || scheme === 'http:' ? cdn && parts(cdn[1]) : parts(spec.slice(4))
  if (!pkg) return `use a package from npm instead of '${spec}'`
  // Supabase's are on npm by the same name; most others on JSR are not
  if (scheme === 'jsr:' && !pkg.name.startsWith('@supabase/')) return `run \`bunx jsr add ${pkg.name}\` in supabase/functions, then import '${pkg.name}${pkg.path}' instead of '${spec}'`
  // (a path on a CDN names a built file, which the package may not offer)
  const version = pkg.version ? ` (version: "${pkg.name}": "${pkg.version}" in supabase/functions/package.json)` : ''
  return `use '${pkg.name}${cdn ? '' : pkg.path}' instead of '${spec}'${version}`
}

/** The import map Deno would use for `entry`. */
async function importMap(entry: string): Promise<Record<string, string>> {
  const own = dirname(entry)
  for (const file of [join(own, 'deno.json'), join(own, 'deno.jsonc'), join(own, 'import_map.json'), join(own, '..', 'deno.json'), join(own, '..', 'import_map.json')]) {
    if (!existsSync(file)) continue
    const { imports } = (Bun.JSONC.parse(await Bun.file(file).text()) ?? {}) as { imports?: Record<string, string> }
    if (imports) return imports
  }
  return {}
}

function mapped(spec: string, map: Record<string, string>): string | undefined {
  if (typeof map[spec] === 'string') return map[spec]
  const prefix = Object.keys(map).filter((k) => k.endsWith('/') && spec.startsWith(k)).sort((a, b) => b.length - a.length)[0]
  return prefix && typeof map[prefix] === 'string' ? map[prefix] + spec.slice(prefix.length) : undefined
}

/** One note for each thing to change in `entry` and the files it imports, such as `index.ts:3  use …`. */
export async function denoNotes(entry: string): Promise<string[]> {
  const notes: string[] = []
  const map = await importMap(entry).catch(() => ({}))
  const files = new Set([entry])
  for (const file of files) {
    try {
      const text = await Bun.file(file).text()
      const lines = text.split('\n')
      const found: [line: number, note: string][] = []
      // code that asks whether it runs on Deno knows what to do when it does not
      if (!/typeof Deno\b|globalThis\.Deno\b/.test(text)) {
        lines.forEach((line, i) => {
          for (const m of line.matchAll(/(?<![\w.$'"`])Deno\.\w+/g)) {
            const before = line.slice(0, m.index)
            const comment = /^\s*(\*|\/\*)|(^|\s)\/\//.test(before)
            const type = /^Deno\.[A-Z]/.test(m[0]) && /(\b(satisfies|as)|[:<|])\s*$/.test(before)
            if (!comment && !type) found.push([i, `use ${forGlobal(line.slice(m.index))}`])
          }
        })
      }
      const loader = /\.(tsx?|jsx?)$/.exec(file)?.[1] ?? (/\.[cm]ts$/.test(file) ? 'ts' : 'js')
      // (types are left out: Bun does not load them)
      for (const { path } of new Bun.Transpiler({ loader: loader as Bun.JavaScriptLoader }).scanImports(text)) {
        if (/^\.\.?\//.test(path)) {
          const next = join(dirname(file), path)
          if (files.size < MOST_FILES && /\.[cm]?[jt]sx?$/.test(next) && existsSync(next)) files.add(next)
          continue
        }
        const target = mapped(path, map)
        const instead = forImport(target ?? path)
        // an entry of the import map that gives a package its own name changes nothing
        if (!instead || (target && parts(target.replace(/^npm:/, ''))?.name === parts(path)?.name)) continue
        const at = lines.findIndex((l) => l.includes(`'${path}'`) || l.includes(`"${path}"`))
        if (at < 0) continue // Bun's own, for JSX
        found.push([at, `${instead}${target ? ` ('${path}' in Deno's import map, which Bun does not read)` : ''}`])
      }
      const name = file === entry ? basename(file) : relative(dirname(entry), file)
      for (const [line, note] of found.sort((a, b) => a[0] - b[0])) notes.push(`${name}:${line + 1}  ${note}`)
    } catch {
      // a file that can't be read or parsed: Bun says so itself
    }
  }
  const all = [...new Set(notes)]
  return all.length > MOST_NOTES ? [...all.slice(0, MOST_NOTES), `and ${all.length - MOST_NOTES} more`] : all
}
