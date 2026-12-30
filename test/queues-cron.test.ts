import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { PGMQ_SQL } from '../src/db/emulated.js'
import { createBackend, cronMatches, CronService, type BunbaseBackend } from '../src/index.js'

let backend: BunbaseBackend
let supabase: ReturnType<typeof createClient>

beforeAll(async () => {
  backend = await createBackend({})
  supabase = createClient('http://localhost:54321', backend.serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (i, init) => backend.fetch(new Request(i, init)) },
  })
})
afterAll(async () => {
  await backend.close()
})

describe('pgmq: send_batch, set_vt, read_with_poll, metrics, batch delete and archive', () => {
  const q = (fn: string, args: Record<string, unknown>) => supabase.schema('pgmq').rpc(fn, args)
  it('behaves as pgmq 1.5 does', async () => {
    await q('create', { queue_name: 'batch' })
    const ids = await q('send_batch', { queue_name: 'batch', msgs: [{ n: 1 }, { n: 2 }, { n: 3 }] })
    expect(ids.error).toBeNull()
    expect((ids.data as number[]).length).toBe(3)

    const m = await q('metrics', { queue_name: 'batch' })
    expect(m.error).toBeNull()
    expect(Number((m.data as any[])[0].queue_length)).toBe(3)
    expect(((await q('metrics_all', {})).data as any[]).some((r) => r.queue_name === 'batch')).toBe(true)

    const read = await q('read', { queue_name: 'batch', vt: 60, qty: 1 })
    const first = (read.data as any[])[0]
    const vt = await q('set_vt', { queue_name: 'batch', msg_id: first.msg_id, vt: 0 })
    expect(vt.error).toBeNull()
    expect(((await q('read', { queue_name: 'batch', vt: 60, qty: 10 })).data as any[]).length).toBe(3)

    const [a, b] = ids.data as number[]
    expect(((await q('delete', { queue_name: 'batch', msg_ids: [a] })).data as number[])).toEqual([a])
    expect(((await q('archive', { queue_name: 'batch', msg_ids: [b] })).data as number[])).toEqual([b])
  })

  it('read_with_poll waits for a message and gives up after max_poll_seconds', async () => {
    await q('create', { queue_name: 'poll' })
    const t = Date.now()
    const none = await q('read_with_poll', { queue_name: 'poll', vt: 30, qty: 1, max_poll_seconds: 1, poll_interval_ms: 100 })
    expect(none.error).toBeNull()
    expect((none.data as any[]).length).toBe(0)
    expect(Date.now() - t).toBeGreaterThanOrEqual(900)
  })
})

describe('pgmq: functions added to a project that has the older ones', () => {
  it('get the rights of the one they extend, not the default of every role', async () => {
    const db = backend.db.engine
    // a project from before: send is closed to everyone but service_role, and send_batch is not there yet
    await db.exec('drop function pgmq.send_batch(text, jsonb[], integer); revoke all on function pgmq.send(text, jsonb, integer) from public; grant execute on function pgmq.send(text, jsonb, integer) to service_role')
    await db.exec(PGMQ_SQL)
    const acl = (await db.query<{ who: string[] }>(`select array_agg(coalesce(nullif(a.grantee, 0)::regrole::text, 'public') order by 1) as who
      from pg_proc p, aclexplode(p.proacl) a where p.proname = 'send_batch' and p.pronamespace = 'pgmq'::regnamespace and a.privilege_type = 'EXECUTE'`)).rows[0]
    expect(acl?.who).not.toContain('public')
    expect(acl?.who).toContain('service_role')
  })
})

describe('pgmq queues (via supabase-js rpc)', () => {
  it('send → read → delete roundtrip', async () => {
    await supabase.schema('pgmq').rpc('create', { queue_name: 'jobs' })
    const sent = await supabase.schema('pgmq').rpc('send', { queue_name: 'jobs', msg: { task: 'email', to: 'a@b.com' } })
    expect(sent.error).toBeNull()
    expect(typeof sent.data).toBe('number')

    const read = await supabase.schema('pgmq').rpc('read', { queue_name: 'jobs', vt: 30, qty: 5 })
    expect(read.error).toBeNull()
    expect((read.data as any[]).length).toBe(1)
    const m = (read.data as any[])[0]
    expect(m.message).toEqual({ task: 'email', to: 'a@b.com' })
    expect(m.read_ct).toBe(1)

    const del = await supabase.schema('pgmq').rpc('delete', { queue_name: 'jobs', msg_id: m.msg_id })
    expect(del.data).toBe(true)
  })

  it('read respects visibility timeout (message hidden after read)', async () => {
    await supabase.schema('pgmq').rpc('send', { queue_name: 'jobs', msg: { n: 1 } })
    const first = await supabase.schema('pgmq').rpc('read', { queue_name: 'jobs', vt: 30, qty: 10 })
    expect((first.data as any[]).length).toBe(1)
    // immediately reading again sees nothing (still within the 30s vt)
    const second = await supabase.schema('pgmq').rpc('read', { queue_name: 'jobs', vt: 30, qty: 10 })
    expect((second.data as any[]).length).toBe(0)
  })

  it('pop reads and removes in one call; archive moves to the archive table', async () => {
    await supabase.schema('pgmq').rpc('create', { queue_name: 'q2' })
    const id = (await supabase.schema('pgmq').rpc('send', { queue_name: 'q2', msg: { x: 1 } })).data
    const popped = await supabase.schema('pgmq').rpc('pop', { queue_name: 'q2' })
    expect((popped.data as any[])[0].message).toEqual({ x: 1 })

    const id2 = (await supabase.schema('pgmq').rpc('send', { queue_name: 'q2', msg: { y: 2 } })).data
    const arch = await supabase.schema('pgmq').rpc('archive', { queue_name: 'q2', msg_id: id2 })
    expect(arch.data).toBe(true)
    const inArchive = await backend.db.query(`select * from pgmq.a_q2 where msg_id = $1`, [id2])
    expect(inArchive.rows.length).toBe(1)
    void id
  })
})

describe('cron', () => {
  it('cron.schedule() records a job that migrations/SQL can call', async () => {
    const r = await backend.db.query(`select cron.schedule('nightly', '0 0 * * *', 'select 1') as id`)
    expect(typeof (r.rows[0] as any).id).toBe('number')
    const jobs = await backend.db.query(`select jobname, schedule from cron.job where jobname = 'nightly'`)
    expect((jobs.rows[0] as any).schedule).toBe('0 0 * * *')
    await backend.db.query(`select cron.unschedule('nightly')`)
    const after = await backend.db.query(`select 1 from cron.job where jobname = 'nightly'`)
    expect(after.rows.length).toBe(0)
  })

  it('cronMatches handles *, ranges, lists, and steps (in UTC)', () => {
    // built in UTC — cron fields are matched in UTC to mirror hosted pg_cron
    const at = (m: number, h: number, dom = 1, mon = 1, dow = 1) => new Date(Date.UTC(2026, mon - 1, dom, h, m))
    expect(cronMatches('* * * * *', at(37, 9))).toBe(true)
    expect(cronMatches('0 0 * * *', at(0, 0))).toBe(true)
    expect(cronMatches('0 0 * * *', at(1, 0))).toBe(false)
    expect(cronMatches('*/15 * * * *', at(30, 9))).toBe(true)
    expect(cronMatches('*/15 * * * *', at(31, 9))).toBe(false)
    expect(cronMatches('0 9-17 * * *', at(0, 13))).toBe(true)
    expect(cronMatches('0 9-17 * * *', at(0, 20))).toBe(false)
    expect(cronMatches('0 0,12 * * *', at(0, 12))).toBe(true)
  })

  it('cronMatches takes names, nicknames, 7 for Sunday, and either day field', () => {
    const on = (iso: string) => new Date(`${iso}Z`)
    expect(cronMatches('0 9 * * MON-FRI', on('2027-01-01T09:00:30'))).toBe(true) // a Friday
    expect(cronMatches('0 9 * * MON-FRI', on('2027-01-02T09:00:00'))).toBe(false)
    expect(cronMatches('@hourly', on('2027-01-01T05:00:59'))).toBe(true)
    expect(cronMatches('0 0 * * 7', on('2027-01-03T00:00:00'))).toBe(true)
    // the 15th or any Friday, not only a Friday the 15th
    expect(cronMatches('0 0 15 * 5', on('2027-01-01T00:00:00'))).toBe(true)
    expect(cronMatches('0 0 15 * 5', on('2027-02-15T00:00:00'))).toBe(true)
    expect(() => cronMatches('61 * * * *', on('2027-01-01T00:00:00'))).toThrow()
  })

  it("runs a due 'N seconds' job and logs it", async () => {
    // dedicated backend with a fast-ticking cron and a job that writes a row
    const b = await createBackend({ migrations: [{ name: '20240101_c', sql: 'create table cron_hits (at timestamptz default now())' }] })
    try {
      await b.db.query(`select cron.schedule('ping', '1 seconds', 'insert into cron_hits default values')`)
      await new Promise((r) => setTimeout(r, 2500))
      const hits = await b.db.query(`select count(*)::int as n from cron_hits`)
      expect((hits.rows[0] as any).n).toBeGreaterThanOrEqual(1)
      const runs = await b.db.query(`select status from cron.job_run_details order by runid desc limit 1`)
      expect((runs.rows[0] as any).status).toBe('succeeded')
    } finally {
      await b.close()
    }
  }, 15000)

  it("throttles a '0 seconds' job to at most once per second (no busy loop)", async () => {
    const b = await createBackend({ migrations: [{ name: '20240101_z', sql: 'create table zhits (at timestamptz default now())' }] })
    try {
      // drive the scheduler with a controllable clock instead of the real timer
      let t = new Date('2024-01-01T00:00:00Z').getTime()
      await b.cron.stop() // the backend's own service would run the job as well, on the real clock
      const svc = new CronService(b.db, 1000, () => new Date(t))
      await b.db.query(`select cron.schedule('busy', '0 seconds', 'insert into zhits default values')`)
      await svc.tick() // t=0     → runs
      t += 500
      await svc.tick() // t=500ms → must NOT run (interval floored to 1s)
      const n1 = await b.db.query(`select count(*)::int as n from zhits`)
      expect((n1.rows[0] as any).n).toBe(1)
      t += 600
      await svc.tick() // t=1100ms → runs again
      const n2 = await b.db.query(`select count(*)::int as n from zhits`)
      expect((n2.rows[0] as any).n).toBe(2)
    } finally {
      await b.close()
    }
  }, 15000)
})
