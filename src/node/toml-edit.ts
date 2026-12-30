/** Changes values in a config.toml and leaves the rest of it as it is: comments, order and spacing. */
import { ConfigError } from './config-toml.js'

export type Value = string | number | boolean | string[]
export interface Table {
  [key: string]: Value | Table
}
export interface Setting {
  path: string[]
  value: Value
}

export const isTable = (v: unknown): v is Table => typeof v === 'object' && v !== null && !Array.isArray(v)
export const tomlKey = (k: string) => (/^[\w-]+$/.test(k) ? k : JSON.stringify(k))
export const tomlLine = (k: string, v: Value) => `${tomlKey(k)} = ${Array.isArray(v) ? `[${v.map((x) => JSON.stringify(x)).join(', ')}]` : JSON.stringify(v)}`

export const valueAt = (t: Table, path: string[]): Value | Table | undefined =>
  path.reduce<Value | Table | undefined>((at, k) => (isTable(at) && Object.hasOwn(at, k) ? at[k] : undefined), t)

/** Every value in `t`, by where it is. */
export function settingsIn(t: Table, path: string[] = []): Setting[] {
  return Object.entries(t).flatMap(([k, v]) => (isTable(v) ? settingsIn(v, [...path, k]) : [{ path: [...path, k], value: v }]))
}

/** Put a value where `path` says, making the tables on the way. */
export function putAt(t: Table, path: string[], value: Value): void {
  let at = t
  for (const k of path.slice(0, -1)) {
    if (!Object.hasOwn(at, k) || !isTable(at[k])) at[k] = {}
    at = at[k] as Table
  }
  at[path.at(-1)!] = value
}

const parse = (text: string) => Bun.TOML.parse(text) as Table
const same = (a: unknown, b: unknown) => Bun.deepEquals(a, b)

/** The names in a line `[a."b.c"]` or `key =`, or undefined when it is neither. */
function names(text: string): string[] | undefined {
  try {
    const out: string[] = []
    let t: Value | Table = parse(`${text} = 1`)
    while (isTable(t)) {
      const [k]: string[] = Object.keys(t)
      out.push(k)
      t = t[k]
    }
    return out
  } catch {
    return undefined
  }
}

/** How many lines the value that starts at `lines[i]` takes. An array can have several. */
function linesOf(lines: string[], i: number): number {
  for (let n = 1; i + n <= lines.length; n++) {
    try {
      parse(lines.slice(i, i + n).join('\n'))
      return n
    } catch {
      // it goes on
    }
  }
  return 1
}

const KEY = /^\s*((?:"(?:[^"\\]|\\.)*"|'[^']*'|[\w-]+)(?:\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[\w-]+))*)\s*=/

interface Section {
  path: string[]
  /** the line of its `[name]`; -1 for what comes before the first */
  head: number
  end: number
  /** `#[name]`, as in the file `init` writes: it is not set */
  off: boolean
  /** where each value of its own starts, by its path from here */
  keys: Map<string, number>
}

function sections(lines: string[]): Section[] {
  const all: Section[] = [{ path: [], head: -1, end: lines.length, off: false, keys: new Map() }]
  for (let i = 0; i < lines.length; i++) {
    const head = /^\s*(#?)\[(?!\[)(.+?)\]\s*(#.*)?$/.exec(lines[i])
    const path = head && names(head[2].trim())
    if (path) {
      all.at(-1)!.end = i
      all.push({ path, head: i, end: lines.length, off: head[1] === '#', keys: new Map() })
      continue
    }
    const key = KEY.exec(lines[i])
    if (!key) continue
    const own = names(key[1])
    if (own) all.at(-1)!.keys.set(JSON.stringify(own), i)
    i += linesOf(lines, i) - 1
  }
  return all
}

function setOne(text: string, { path, value }: Setting): string {
  const lines = text.split('\n')
  const all = sections(lines)
  // the value has a line already, under its table or as a dotted name under one around it
  for (const s of all) {
    if (s.off || !s.path.every((k, i) => path[i] === k)) continue
    const own = path.slice(s.path.length)
    const at = s.keys.get(JSON.stringify(own))
    if (at === undefined) continue
    const n = linesOf(lines, at)
    const comment = n === 1 ? /\s+#[^"'\]]*$/.exec(lines[at])?.[0] ?? '' : ''
    const line = tomlLine('x', value).slice(1)
    lines.splice(at, n, `${/^\s*/.exec(lines[at])![0]}${KEY.exec(lines[at])![1]}${line}${comment}`)
    return lines.join('\n')
  }
  const table = path.slice(0, -1)
  const key = path.at(-1)!
  const s = all.find((x) => !x.off && same(x.path, table)) ?? all.find((x) => x.off && same(x.path, table))
  if (!s) {
    // beside the tables it belongs with, so that all of [auth.…] stays together
    let near: Section | undefined
    for (let n = table.length - 1; n > 0 && !near; n--) near = all.findLast((x) => same(x.path.slice(0, n), table.slice(0, n)))
    let end = near ? near.end : lines.length
    // (the comment above the next table is that one's)
    if (near) while (end > near.head + 1 && /^\s*#(?!\[)/.test(lines[end - 1])) end--
    const before = lines.slice(0, end).join('\n').trimEnd()
    const after = lines.slice(end).join('\n')
    return `${before}\n\n[${table.map(tomlKey).join('.')}]\n${tomlLine(key, value)}\n${after ? `\n${after}` : ''}`
  }
  const from = s.head + 1
  const example = lines.findIndex((l, i) => i >= from && i < s.end && new RegExp(`^#${key.replace(/\W/g, '\\$&')} = `).test(l))
  if (example >= 0) lines[example] = tomlLine(key, value)
  else {
    // after its last line that is not empty; the comment before the next section belongs to that
    let at = from
    for (let i = from; i < s.end && lines[i].trim() !== ''; i++) at = i + 1
    lines.splice(at, 0, tomlLine(key, value))
  }
  if (s.off) lines[s.head] = lines[s.head].replace('#', '')
  return lines.join('\n')
}

/** `text` with these settings in it. */
export function editToml(text: string, settings: Setting[]): string {
  for (const s of settings) {
    const wanted = parse(text)
    putAt(wanted, s.path, s.value)
    const name = s.path.map(tomlKey).join('.')
    let after: string
    try {
      after = setOne(text, s)
      if (!same(parse(after), wanted)) throw new Error('it is written in a way that this cannot change')
    } catch (e) {
      throw new ConfigError(`${name} could not be changed in config.toml: ${(e as Error).message}. Set it there by hand: ${tomlLine(s.path.at(-1)!, s.value)}`)
    }
    text = after
  }
  return text
}
