/**
 * Studio's MCP server (`/api/mcp`), which lets a coding assistant work with the
 * database. Stateless JSON over HTTP, with the tools Supabase offers when self-hosted.
 */
import type { StudioApi } from './api.js'
import type { StudioSqlResult } from './sql.js'

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

type Args = Record<string, any>
interface Tool {
  group: 'database' | 'development' | 'debugging'
  description: string
  input?: Record<string, object>
  required?: string[]
  /** changes something, so it is left out in read-only mode */
  writes?: boolean
  run: (api: StudioApi, args: Args, ctx: { apiUrl: string; readOnly: boolean }) => Promise<unknown>
}

const text = (description: string) => ({ type: 'string', description })

function rows(res: StudioSqlResult): unknown {
  if (res.error) throw new Error(res.error.formattedError)
  return res.rows
}

const TABLES = `select n.nspname as schema, c.relname as name, obj_description(c.oid) as comment, c.relrowsecurity as rls_enabled,
  greatest(c.reltuples, 0)::bigint as estimated_rows,
  (select json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'nullable', not a.attnotnull,
     'default', pg_get_expr(d.adbin, d.adrelid)) order by a.attnum)
   from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
   where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
  (select json_agg(json_build_object('name', k.conname, 'definition', pg_get_constraintdef(k.oid)) order by k.conname)
   from pg_constraint k where k.conrelid = c.oid) as constraints
  from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r', 'p') and n.nspname = any (string_to_array($BB$SCHEMAS$BB$, ',')) order by 1, 2`

const TOOLS: Record<string, Tool> = {
  list_tables: {
    group: 'database',
    description: 'Lists all tables in one or more schemas, with their columns and constraints.',
    input: { schemas: { type: 'array', items: { type: 'string' }, description: 'Schemas to include. Defaults to public.' } },
    run: async (api, a) => {
      const schemas = ((a.schemas as string[] | undefined) ?? ['public']).join(',')
      if (schemas.includes('$BB$')) throw new Error('invalid schema name')
      return rows(await api.sql(TABLES.replace('SCHEMAS', () => schemas)))
    },
  },
  list_extensions: {
    group: 'database',
    description: 'Lists all extensions in the database.',
    run: async (api) =>
      rows(await api.sql('select name, default_version, installed_version, comment from pg_available_extensions order by name')),
  },
  list_migrations: {
    group: 'database',
    description: 'Lists all migrations in the database.',
    run: async (api) => rows(await api.listMigrations()),
  },
  apply_migration: {
    group: 'database',
    description: 'Applies a migration to the database. Use this when executing DDL operations.',
    input: { name: text('The name of the migration in snake_case'), query: text('The SQL query to apply') },
    required: ['name', 'query'],
    writes: true,
    run: async (api, a) => (rows(await api.applyMigration(a.query, a.name)), { success: true }),
  },
  execute_sql: {
    group: 'database',
    description: 'Executes raw SQL in the Postgres database. Use `apply_migration` instead for DDL operations.',
    input: { query: text('The SQL query to execute') },
    required: ['query'],
    run: async (api, a, { readOnly }) => (readOnly ? api.readOnlySql(a.query) : rows(await api.sql(a.query))),
  },
  get_project_url: {
    group: 'development',
    description: 'Gets the API URL for the project.',
    run: async (_api, _a, { apiUrl }) => apiUrl,
  },
  get_publishable_keys: {
    group: 'development',
    description: 'Gets the API keys that are safe to use in a browser or app.',
    run: async (api) => [{ api_key: api.anonKey, name: 'anon key', type: 'legacy' }],
  },
  generate_typescript_types: {
    group: 'development',
    description: 'Generates TypeScript types for the database.',
    run: async (api) => ({ types: await api.types() }),
  },
  query_logs: {
    group: 'debugging',
    description:
      'Queries the logs with BigQuery SQL. Tables: edge_logs, postgres_logs, auth_logs, storage_logs, realtime_logs, postgrest_logs, function_edge_logs, function_logs; each has id, timestamp, event_message, metadata.',
    input: {
      sql: text('The query to run'),
      iso_timestamp_start: text('Start of the time range, ISO 8601. Defaults to one hour ago.'),
      iso_timestamp_end: text('End of the time range, ISO 8601. Defaults to now.'),
    },
    required: ['sql'],
    run: (api, a) => api.logs.endpoint('logs.all', a),
  },
  get_advisors: {
    group: 'debugging',
    description: 'Gets security or performance advisory notices, such as a table without row level security.',
    input: { type: { type: 'string', enum: ['security', 'performance'], description: 'The type of advisors to fetch' } },
    required: ['type'],
    run: async (api, a) => {
      const found = rows(await api.lints()) as { categories: string[] }[]
      return found.filter((l) => l.categories.includes(String(a.type).toUpperCase()))
    },
  },
}

interface Call {
  id?: string | number | null
  method?: string
  params?: any
}

export async function handleMcp(api: StudioApi, req: Request, q: URLSearchParams, apiUrl: string): Promise<Response> {
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
  const readOnly = q.get('read_only') === 'true'
  const groups = q.get('features')?.split(',').map((s) => s.trim())
  const tools = Object.entries(TOOLS).filter(([, t]) => (!groups || groups.includes(t.group)) && !(readOnly && t.writes))

  const answer = async (call: Call): Promise<object | null> => {
    if (call.id === undefined || call.id === null) return null // a notification
    const reply = (result: object) => ({ jsonrpc: '2.0', id: call.id, result })
    const refuse = (code: number, message: string) => ({ jsonrpc: '2.0', id: call.id, error: { code, message } })
    switch (call.method) {
      case 'initialize': {
        const asked = call.params?.protocolVersion
        return reply({
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'bunbase', title: 'Bunbase', version: '1.0.0' },
        })
      }
      case 'ping':
        return reply({})
      case 'tools/list':
        return reply({
          tools: tools.map(([name, t]) => ({
            name,
            description: t.description,
            inputSchema: { type: 'object', properties: t.input ?? {}, required: t.required ?? [] },
            annotations: { readOnlyHint: !t.writes && (readOnly || name !== 'execute_sql') },
          })),
        })
      case 'tools/call': {
        const tool = tools.find(([name]) => name === call.params?.name)?.[1]
        if (!tool) return refuse(-32602, `Unknown tool: ${call.params?.name}`)
        const args = (call.params.arguments ?? {}) as Args
        const missing = tool.required?.find((k) => typeof args[k] !== 'string')
        if (missing) return refuse(-32602, `Missing argument: ${missing}`)
        try {
          const result = await tool.run(api, args, { apiUrl, readOnly })
          return reply({ content: [{ type: 'text', text: JSON.stringify(result) }] })
        } catch (e) {
          return reply({ isError: true, content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }] })
        }
      }
    }
    return refuse(-32601, `Method not found: ${call.method}`)
  }

  const sent = (await req.json()) as Call | Call[]
  const answers = (await Promise.all([sent].flat().map(answer))).filter((a) => a !== null)
  if (answers.length === 0) return new Response(null, { status: 202 })
  return Response.json(Array.isArray(sent) ? answers : answers[0])
}
