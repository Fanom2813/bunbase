import { afterAll, beforeAll, expect, it } from 'bun:test'
import { createBackend, type BunbaseBackend } from '../src/index.js'
import { testEngine } from './helpers.js'

/** Queued web requests and cron jobs start because Postgres says so, not because we keep asking. */
let backend: BunbaseBackend
let release!: () => void
const slow = new Promise<void>((r) => (release = r))
const sent = new Map<string, number>()
let out = 0
let most = 0
const asked: string[] = []

const until = async (ok: () => boolean | Promise<boolean>, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) if (await ok()) return
  throw new Error('waited too long')
}
const count = async (sql: string) => Number((await backend.db.query<{ n: number }>(`select count(*)::int as n from ${sql}`)).rows[0].n)

beforeAll(async () => {
  backend = await createBackend({
    engine: await testEngine(),
    netFetch: (async (url: string) => {
      sent.set(url, performance.now())
      most = Math.max(most, ++out)
      await (url.endsWith('/slow') ? slow : Bun.sleep(5))
      out--
      return new Response('ok')
    }) as unknown as typeof fetch,
  })
  await Bun.sleep(1500) // the first notification has to come back, and the scheduler reads its jobs once
  const engine = backend.db.engine
  const query = engine.query.bind(engine)
  engine.query = ((sql: string, ...rest: []) => (asked.push(sql), query(sql, ...rest))) as typeof engine.query
}, 60_000)
afterAll(() => backend.close())

it('leaves the database alone while there is nothing to do', async () => {
  asked.length = 0
  await Bun.sleep(2500)
  expect(asked).toEqual([])
})

it('sends a request right away, and a slow receiver does not hold up the others', async () => {
  await backend.db.query(`select net.http_get('https://api.test/slow')`)
  await until(() => sent.has('https://api.test/slow'))
  const start = performance.now()
  await backend.db.query(`select net.http_get('https://api.test/quick')`)
  await until(() => sent.has('https://api.test/quick'))
  expect(sent.get('https://api.test/quick')! - start).toBeLessThan(400) // it used to wait for the next half second
  await backend.db.query(`select net.http_get('https://api.test/n' || n) from generate_series(1, 90) n`)
  await until(async () => (await count('net.http_request_queue')) === 1)
  expect(sent.size).toBe(92)
  expect(most).toBeLessThanOrEqual(20)
  release()
  await until(async () => (await count('net._http_response')) === 92)
})

it('picks up a job that is added, changed or removed', async () => {
  await backend.db.exec(`create table ran (what text)`)
  await backend.db.query(`select cron.schedule('job', '1 second', $$insert into ran values ('a')$$)`)
  await until(async () => (await count(`ran where what = 'a'`)) > 0)
  await backend.db.query(`select cron.schedule('job', '1 second', $$insert into ran values ('b')$$)`)
  await until(async () => (await count(`ran where what = 'b'`)) > 0)
  await backend.db.query(`select cron.unschedule('job')`)
  await Bun.sleep(1200)
  const before = await count('ran')
  await Bun.sleep(1500)
  expect(await count('ran')).toBe(before)
}, 15_000)
