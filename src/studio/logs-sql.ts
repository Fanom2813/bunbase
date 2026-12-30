/**
 * Runs the log queries Studio writes, which are BigQuery SQL over Supabase's log
 * tables, on PostgreSQL: the rows are passed in as JSON, each `unnest(m.request)`
 * becomes a typed record, and the few BigQuery-only functions are replaced.
 */

type Token = { kind: 'word' | 'string' | 'number' | 'quoted' | 'op'; text: string }

const TOKEN =
  /\s+|--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|(?<string>[rR]?'(?:[^'\\]|\\[\s\S]|'')*'|[rR]?"(?:[^"\\]|\\[\s\S])*")|(?<quoted>`[^`]*`)|(?<number>\d+(?:\.\d+)?)|(?<word>[A-Za-z_][A-Za-z0-9_]*)|(?<op><=|>=|<>|!=|\|\||.)/gsy

export class LogQueryError extends Error {}

function tokenize(sql: string): Token[] {
  const out: Token[] = []
  for (const m of sql.matchAll(TOKEN)) {
    const g = m.groups!
    if (g.string) out.push({ kind: 'string', text: stringValue(g.string) })
    else if (g.quoted) out.push({ kind: 'quoted', text: g.quoted.slice(1, -1) })
    else if (g.number) out.push({ kind: 'number', text: g.number })
    else if (g.word) out.push({ kind: 'word', text: g.word })
    else if (g.op) out.push({ kind: 'op', text: g.op })
  }
  while (out.at(-1)?.text === ';') out.pop()
  return out
}

function stringValue(literal: string): string {
  const raw = /^r/i.test(literal)
  const body = literal.slice(raw ? 2 : 1, -1)
  if (raw) return body
  const escapes: Record<string, string> = { n: '\n', t: '\t', r: '\r' }
  return body.replace(/''/g, "'").replace(/\\([\s\S])/g, (_, c: string) => escapes[c] ?? c)
}

const quote = (s: string) => ` E'${s.replaceAll('\\', '\\\\').replaceAll("'", "''").replaceAll('\0', '')}'`
const ident = (s: string) => `"${s.replaceAll('"', '""')}"`

/** Columns of each record, by the field that holds it. Anything else a query names is text. */
const RECORDS: Record<string, string[]> = {
  // the rest of `metadata` differs per table, and would hide the request's fields of the same name
  metadata: ['request', 'response', 'parsed'],
  request: ['headers', 'cf', 'sb', 'method', 'path', 'pathname', 'search', 'host', 'url', 'protocol', 'port'],
  response: ['headers', 'status_code', 'origin_time'],
  parsed: ['error_severity', 'detail', 'hint', 'query', 'user_name', 'database_name', 'application_name', 'sql_state_code', 'process_id', 'backend_type', 'session_id', 'command_tag'],
  headers: ['user_agent', 'x_real_ip', 'x_client_info', 'cf_connecting_ip', 'cf_cache_status', 'cf_ray', 'content_length', 'content_type', 'x_sb_error_code', 'x_sb_edge_region', 'referer'],
  cf: ['country', 'city', 'region', 'colo'],
  sb: ['jwt', 'apikey', 'auth_user'],
}
const JSON_FIELDS = new Set(['request', 'response', 'parsed', 'headers', 'cf', 'sb', 'jwt', 'apikey', 'payload', 'authorization'])
const NUMBER_FIELDS = new Set(['status_code', 'origin_time', 'execution_time_ms', 'duration'])
const typeOf = (field: string) => (JSON_FIELDS.has(field) ? 'jsonb' : NUMBER_FIELDS.has(field) ? 'numeric' : 'text')

const TYPES: Record<string, string> = { int64: 'bigint', float64: 'float8', numeric: 'numeric', string: 'text', bool: 'boolean', datetime: 'timestamp', timestamp: 'timestamptz', date: 'date' }
const KEYWORDS = new Set('select from where group order by limit having as on and or not in is null true false case when then else end between like ilike join left right inner outer full cross union all distinct asc desc offset with unnest interval cast safe_cast using over partition nulls first last exists any'.split(' '))
const UNITS = /^(second|minute|hour|day|week|month|quarter|year)$/i

export const LOG_TABLES = ['edge_logs', 'postgres_logs', 'auth_logs', 'storage_logs', 'realtime_logs', 'postgrest_logs', 'function_edge_logs', 'function_logs', 'auth_audit_logs', 'supavisor_logs', 'pgbouncer_logs', 'pg_upgrade_logs', 'etl_replication_logs', 'multigres_logs', 'pg_cron_logs']

export interface TranslatedQuery {
  sql: string
  /** log tables it reads, in the order of the parameters that hold their rows */
  tables: string[]
}

export function translateLogQuery(query: string): TranslatedQuery {
  const tokens = tokenize(query)
  const lower = (i: number) => (tokens[i]?.kind === 'word' ? tokens[i].text.toLowerCase() : (tokens[i]?.text ?? ''))
  if (lower(0) !== 'select' && lower(0) !== 'with') throw new LogQueryError('Only SELECT queries can be run on logs')
  if (tokens.some((t) => t.kind === 'op' && t.text === ';')) throw new LogQueryError('Only one query can be run at a time')

  /** the token after the bracket that closes the one at `i` */
  const after = (i: number): number => {
    let depth = 0
    for (; i < tokens.length; i++) {
      if (tokens[i].kind !== 'op') continue
      if (tokens[i].text === '(') depth++
      if (tokens[i].text === ')' && --depth === 0) return i + 1
    }
    throw new LogQueryError('Syntax error: a bracket is not closed')
  }

  // fields the query names, so that a record has a column for each of them
  const named = new Map<string, Set<string>>()
  tokens.forEach((t, i) => {
    if (t.kind === 'word' && tokens[i + 1]?.text === '.' && tokens[i + 2]?.kind === 'word') {
      const key = t.text.toLowerCase()
      if (!named.has(key)) named.set(key, new Set())
      named.get(key)!.add(tokens[i + 2].text)
    }
  })

  const tables: string[] = []
  const used = new Set<string>()

  const convert = (from: number, to: number): string => {
    let out = ''
    let i = from
    while (i < to) {
      const t = tokens[i]
      const word = lower(i)
      const next = tokens[i + 1]?.text
      if (t.kind === 'string') out += quote(t.text)
      else if (t.kind === 'quoted') {
        const name = t.text.split('.').at(-1)!
        if (LOG_TABLES.includes(name)) used.add(name)
        out += ` ${ident(name)}`
      } else if (t.kind === 'op' && t.text === ',' && lower(i + 1) === 'from') {
        // BigQuery allows a comma after the last column
      } else if (t.kind !== 'word') out += t.text === '.' || t.kind === 'op' ? t.text : ` ${t.text}`
      else if (tokens[i - 1]?.text === '.') out += ident(t.text)
      else if (word === 'unnest' && next === '(') {
        const end = after(i + 1)
        const field = lower(end - 2)
        let alias = lower(end) === 'as' ? end + 1 : end
        const hasAlias = tokens[alias]?.kind === 'word' && !KEYWORDS.has(lower(alias))
        const name = hasAlias ? tokens[alias].text : field
        alias += hasAlias ? 1 : 0
        const columns = new Set([...(RECORDS[field] ?? []), ...(named.get(name.toLowerCase()) ?? [])])
        if (columns.size === 0) columns.add('_')
        const list = [...columns].map((c) => `${ident(c)} ${typeOf(c)}`).join(', ')
        out += ` lateral jsonb_to_record((${convert(i + 2, end - 1)})->0) as ${ident(name)}(${list})`
        i = alias
        continue
      } else if (/^(timestamp_trunc|datetime_trunc|date_trunc)$/.test(word) && next === '(') {
        const end = after(i + 1)
        if (tokens[end - 3]?.text === ',' && UNITS.test(lower(end - 2))) {
          out += ` date_trunc('${lower(end - 2)}', ${convert(i + 2, end - 3)})`
          i = end
          continue
        }
        out += ' date_trunc'
      } else if (/^(timestamp|datetime)_(sub|add)$/.test(word) && next === '(') {
        const end = after(i + 1)
        const [comma, interval, amount, unit] = [end - 5, end - 4, end - 3, end - 2]
        if (tokens[comma]?.text !== ',' || lower(interval) !== 'interval' || !UNITS.test(lower(unit)) || !/^\d+$/.test(tokens[amount].text)) {
          throw new LogQueryError(`Unsupported use of ${word}`)
        }
        out += ` (${convert(i + 2, comma)} ${word.endsWith('sub') ? '-' : '+'} interval '${tokens[amount].text} ${lower(unit)}')`
        i = end
        continue
      } else if ((word === 'cast' || word === 'safe_cast') && next === '(') {
        const end = after(i + 1)
        const type = TYPES[lower(end - 2)]
        if (lower(end - 3) !== 'as' || !type) throw new LogQueryError(`Unsupported cast to ${tokens[end - 2]?.text}`)
        const value = convert(i + 2, end - 3)
        out +=
          word === 'safe_cast' && /^(bigint|float8|numeric)$/.test(type)
            ? ` (case when (${value})::text ~ '^-?[0-9]+(\\.[0-9]+)?$' then (${value})::numeric end)::${type}`
            : ` (${value})::${type}`
        i = end
        continue
      } else if (/^(regexp_contains|safe_divide|countif)$/.test(word) && next === '(') {
        const end = after(i + 1)
        if (word === 'countif') out += ` count(*) filter (where ${convert(i + 2, end - 1)})`
        else {
          let comma = -1
          for (let j = i + 2; j < end - 1; j++) {
            if (tokens[j].text === '(' && tokens[j].kind === 'op') j = after(j) - 1
            else if (tokens[j].text === ',' && tokens[j].kind === 'op') comma = j
          }
          if (comma < 0) throw new LogQueryError(`${word} needs two arguments`)
          const [a, b] = [convert(i + 2, comma), convert(comma + 1, end - 1)]
          out += word === 'safe_divide' ? ` ((${a})::numeric / nullif(${b}, 0))` : ` ((${a})::text ~ ${b})`
        }
        i = end
        continue
      } else if (word === 'approx_quantiles' && next === '(') {
        // approx_quantiles(x, 100)[offset(95)]
        const end = after(i + 1)
        const [parts, at] = [Number(tokens[end - 2]?.text), Number(tokens[end + 3]?.text)]
        if (tokens[end - 3]?.text !== ',' || lower(end + 1) !== 'offset' || tokens[end + 5]?.text !== ']' || !(at <= parts)) {
          throw new LogQueryError('Unsupported use of approx_quantiles')
        }
        out += ` (percentile_cont(${at / parts}) within group (order by ${convert(i + 2, end - 3)}))::numeric`
        i = end + 6
        continue
      } else if (word === 'json_value' && next === '(') {
        const end = after(i + 1)
        const path = tokens[end - 2]
        if (tokens[end - 3]?.text !== ',' || path.kind !== 'string' || !/^\$(\.\w+)+$/.test(path.text)) {
          throw new LogQueryError('Unsupported use of json_value')
        }
        out += ` ((${convert(i + 2, end - 3)})::jsonb #>> '{${path.text.slice(2).split('.').join(',')}}')`
        i = end
        continue
      } else if (word === 'current_timestamp' && next === '(') {
        out += ' now()'
        i += 3
        continue
      } else if (word === 'ifnull' && next === '(') out += ' coalesce'
      else if (word === 'group' && lower(i + 1) === 'by') {
        out += ` group by ${groupBy(i + 2)}`
        i += 2
        while (i < to && !/^(order|limit|having|union)$/.test(lower(i)) && tokens[i].text !== ')') i++
        continue
      } else {
        if (LOG_TABLES.includes(word) && /^(from|join)$/.test(lower(i - 1))) used.add(word)
        // a function or a keyword stays as it is; any other word is a name
        out += KEYWORDS.has(word) || next === '(' ? ` ${word}` : ` ${ident(t.text)}`
      }
      i++
    }
    return out
  }

  /**
   * In BigQuery `group by timestamp` means the output column of that name, in
   * PostgreSQL the table's. Give the output column's expression instead.
   */
  const groupBy = (start: number): string => {
    // the select list this belongs to: the last `select` before it at the same depth
    let depth = 0
    let select = -1
    for (let i = start; i >= 0 && select < 0; i--) {
      if (tokens[i]?.kind === 'op' && tokens[i].text === ')') depth++
      else if (tokens[i]?.kind === 'op' && tokens[i].text === '(') depth--
      else if (depth === 0 && lower(i) === 'select') select = i
    }
    const aliases = new Map<string, string>()
    let item = select + 1
    for (let i = item; i < start; i++) {
      if (tokens[i].kind === 'op' && tokens[i].text === '(') {
        i = after(i) - 1
        continue
      }
      const ends = lower(i) === 'from' || (tokens[i].kind === 'op' && tokens[i].text === ',')
      if (!ends) continue
      if (i > item) {
        const named = lower(i - 2) === 'as'
        const field = tokens[i - 2]?.text === '.' // `r.path` is called `path`
        if (named || field) aliases.set(lower(i - 1), convert(item, named ? i - 2 : i))
      }
      item = i + 1
      if (lower(i) === 'from') break
    }
    const parts: string[] = []
    let from = start
    for (let i = start; ; i++) {
      const stop = i >= tokens.length || /^(order|limit|having|union)$/.test(lower(i)) || (tokens[i].kind === 'op' && tokens[i].text === ')')
      if (tokens[i]?.text === '(' && tokens[i].kind === 'op') {
        i = after(i) - 1
        continue
      }
      if (stop || tokens[i].text === ',') {
        const alias = i - from === 1 ? aliases.get(lower(from)) : undefined
        if (i > from) parts.push(alias ?? convert(from, i))
        from = i + 1
      }
      if (stop) break
    }
    return parts.join(', ')
  }

  const body = convert(0, tokens.length)
  for (const name of used) tables.push(name)
  const sources = tables.map(
    (name, i) =>
      `${ident(name)} as (select * from jsonb_to_recordset($1 -> ${i}) as t(id text, "timestamp" timestamptz, event_message text, identifier text, function_id text, metadata jsonb))`
  )
  if (sources.length === 0) return { sql: body, tables }
  const own = lower(0) === 'with'
  return { sql: `with ${sources.join(', ')}${own ? `, ${body.trim().slice(4)}` : body}`, tables }
}
