// Mixed traffic of 50 signed-in users, with 50 live-update sockets open (k6). run.sh starts it; README.md explains it.
import http from 'k6/http'
import ws from 'k6/ws'
import { check } from 'k6'
import { Counter, Trend } from 'k6/metrics'
const B = __ENV.BASE, ANON = __ENV.ANON, SVC = __ENV.SVC, F = parseFloat(__ENV.F || '1')
const heard = new Counter('live_updates'), bad = new Counter('bad'), made = new Counter('made'), lag = new Trend('lag'), wsClosed = new Counter('ws_closed_early'), wsOther = new Counter('ws_other')
// A mix is the share of each kind of request, in percent.
const MIXES = {
  usual: { list: 35, one: 20, user: 15, insert: 10, update: 7, delete: 8, download: 3, upload: 0.7, rpc: 0.9, signin: 0.4 },
  read:  { list: 45, one: 30, user: 15, insert: 1.5, update: 1, delete: 1.5, download: 5, upload: 0, rpc: 1, signin: 0 },
  half:  { list: 25, one: 15, user: 7, insert: 20, update: 13, delete: 16, download: 2, upload: 1, rpc: 1, signin: 0 },
  write: { list: 7, one: 5, user: 3, insert: 35, update: 20, delete: 28, download: 0, upload: 2, rpc: 0, signin: 0 },
  files: { list: 15, one: 10, user: 10, insert: 3, update: 2, delete: 3, download: 47, upload: 10, rpc: 0, signin: 0 },
  keep:  { list: 40, one: 20, user: 10, insert: 30, update: 0, delete: 0, download: 0, upload: 0, rpc: 0, signin: 0 },
  gone:  { list: 25, one: 10, user: 5, insert: 30, update: 0, delete: 30, download: 0, upload: 0, rpc: 0, signin: 0 },
  tail:  { list: 100, one: 0, user: 0, insert: 0, update: 0, delete: 0, download: 0, upload: 0, rpc: 0, signin: 0 },
  logins:{ list: 30, one: 20, user: 30, insert: 5, update: 3, delete: 4, download: 3, upload: 0, rpc: 0, signin: 5 },
}
// A phase is name:requests per second:seconds:mix, or name:from-to:seconds:mix for a slope.
const steps = (secs, ...rates) => rates.map((r) => `s${r}:${r}:${secs}:usual`).join(',')
const PLANS = {
  // half a minute: does the test itself work?
  quick: 'usual:200:6:usual,half:300:6:half,files:200:5:files,logins:100:5:logins,slope:100-400:6:read',
  // where does it get slow?
  steps: steps(75, 250, 500, 750, 1000, 1250, 1500, 1750, 2000, 2500, 3000),
  // past the limit, then back to little: does it fail, does it recover?
  limit: `${steps(40, 3500, 4000, 4500, 5000, 6000)},after:500:40:usual`,
  // 24 minutes of quiet, busy and sudden bursts, while the mix changes too
  changing:
    'quiet:200:90:read,usual:1000:120:usual,climb:500-2500:120:half,burst1:3500:30:usual,calm:300:60:usual,writes:1200:150:write,reads:2500:120:read,' +
    'logins:500:60:logins,files:1000:90:files,burst2:4000:30:half,quiet2:100:60:usual,fall:2500-500:90:usual,rise:500-2500:90:half,writes2:1800:90:write,' +
    'burst3:5000:20:usual,steady:1000:200:usual',
  // how late do live updates come? Without deletes every one must arrive: sockets get 5 s to subscribe first, and late ones 30 s at the end
  live: 'join:4:5:tail,inserts:1500:12:keep,tail:4:30:tail',
  // the same with rows deleted soon after: one gone before its permission check is not told, as in Supabase
  'live-deletes': 'join:4:5:tail,inserts:1500:12:gone,tail:4:30:tail',
}
// F scales the time of every phase
const plan = (PLANS[__ENV.PLAN || 'quick'] || __ENV.PLAN).split(',').map((p) => { const [n, r, d, m] = p.split(':'), [from, to] = r.split('-').map(Number); return [n, Math.max(2, Math.round(d * F)), from, to || from, m || 'usual'] })
const scenarios = {}; let at = 0
for (const [name, d, from, to, mixName] of plan) {
  const top = Math.max(from, to), vus = { preAllocatedVUs: Math.min(400, 20 + Math.ceil(top / 15)), maxVUs: 800, exec: 'mix', env: { MIX: mixName }, gracefulStop: '10s', startTime: `${at}s`, timeUnit: '1s' }
  scenarios[name] = from === to ? { executor: 'constant-arrival-rate', rate: from, duration: `${d}s`, ...vus } : { executor: 'ramping-arrival-rate', startRate: from, stages: [{ target: to, duration: `${d}s` }], ...vus }
  at += d
}
scenarios.live = { executor: 'per-vu-iterations', vus: 50, iterations: 1, maxDuration: `${at + 20}s`, exec: 'live', gracefulStop: '5s' }
const OPS = ['list', 'one', 'user', 'insert', 'update', 'delete', 'download', 'upload', 'rpc', 'signin']
const thresholds = {}
for (const [n] of plan) { thresholds[`http_req_duration{scenario:${n}}`] = ['max>=0']; thresholds[`http_reqs{scenario:${n}}`] = ['count>=0']; thresholds[`dropped_iterations{scenario:${n}}`] = ['count>=0']; thresholds[`http_req_failed{scenario:${n}}`] = ['rate>=0'] }
for (const o of OPS) { thresholds[`http_req_duration{name:${o}}`] = ['max>=0']; thresholds[`http_req_failed{name:${o}}`] = ['rate>=0'] }
export const options = { scenarios, thresholds, discardResponseBodies: true, setupTimeout: '120s', noCookiesReset: true, summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max', 'count'] }
const H = (tok, more) => Object.assign({ apikey: ANON, authorization: `Bearer ${tok}` }, more)
const J = { 'content-type': 'application/json' }
export function setup() {
  const users = []
  for (let i = 0; i < 50; i++) {
    const email = `load${i}@example.com`, body = JSON.stringify({ email, password: 'load-pass-123', email_confirm: true })
    http.post(`${B}/auth/v1/admin/users`, body, { headers: Object.assign({}, H(SVC, J), { apikey: SVC }) })
    const r = http.post(`${B}/auth/v1/token?grant_type=password`, body, { headers: H(ANON, J), responseType: 'text' }).json()
    if (!r.access_token) throw new Error('sign-in failed: ' + JSON.stringify(r))
    const rows = Array.from({ length: 60 }, (_, n) => ({ title: `note ${n}`, body: 'x'.repeat(120) }))
    const ids = http.post(`${B}/rest/v1/notes?select=id`, JSON.stringify(rows), { headers: H(r.access_token, Object.assign({ prefer: 'return=representation' }, J)), responseType: 'text' }).json().map((x) => x.id)
    users.push({ email, tok: r.access_token, id: r.user.id, ids })
  }
  for (let i = 0; i < 20; i++) http.post(`${B}/storage/v1/object/pub/f${i}.txt`, 'y'.repeat(8000), { headers: H(SVC, { 'content-type': 'text/plain', 'x-upsert': 'true' }) })
  return users
}
function kind(mix) {
  const m = MIXES[mix]; let x = Math.random() * 100
  for (const k in m) if ((x -= m[k]) < 0) return k
  return 'list'
}
const mine = {} // what this virtual user added and may delete again
export function mix(users) {
  const u = users[Math.floor(Math.random() * users.length)], x = kind(__ENV.MIX), t = (name) => ({ headers: H(u.tok, J), tags: { name }, timeout: '30s' })
  const id = u.ids[Math.floor(Math.random() * u.ids.length)]; let r, want = 200
  if (x === 'list') r = http.get(`${B}/rest/v1/notes?select=id,title,done,created_at&order=id.desc&limit=20`, t('list'))
  else if (x === 'one') r = http.get(`${B}/rest/v1/notes?id=eq.${id}`, t('one'))
  else if (x === 'user') r = http.get(`${B}/auth/v1/user`, t('user'))
  else if (x === 'insert') { r = http.post(`${B}/rest/v1/notes?select=id`, JSON.stringify({ title: `t${Date.now()}`, body: 'z'.repeat(150) }), Object.assign(t('insert'), { headers: H(u.tok, Object.assign({ prefer: 'return=representation' }, J)), responseType: 'text' })); want = 201; if (r.status === 201) made.add(1); if (r.status === 201) (mine[u.email] = mine[u.email] || []).push(r.json()[0].id) }
  else if (x === 'update') { r = http.patch(`${B}/rest/v1/notes?id=eq.${id}`, JSON.stringify({ body: 'w'.repeat(100) + Math.random(), done: true }), t('update')); want = 204 }
  else if (x === 'delete') { const gone = (mine[u.email] || []).splice(0, 2); r = http.del(`${B}/rest/v1/notes?id=in.(${gone.length ? gone.join(',') : 0})`, null, t('delete')); want = 204 }
  else if (x === 'download') r = http.get(`${B}/storage/v1/object/public/pub/f${Math.floor(Math.random() * 20)}.txt`, { tags: { name: 'download' } })
  else if (x === 'upload') r = http.post(`${B}/storage/v1/object/pub/f${Math.floor(Math.random() * 20)}.txt`, 'y'.repeat(8000), { headers: H(SVC, { 'content-type': 'text/plain', 'x-upsert': 'true' }), tags: { name: 'upload' } })
  else if (x === 'rpc') r = http.post(`${B}/rest/v1/rpc/my_count`, '{}', t('rpc'))
  else r = http.post(`${B}/auth/v1/token?grant_type=password`, JSON.stringify({ email: u.email, password: 'load-pass-123' }), { headers: H(ANON, J), tags: { name: 'signin' } })
  if (r.status !== want) bad.add(1, { name: `${r.status}` })
  check(r, { ok: (y) => y.status === want })
}
export function live(users) {
  const u = users[(__VU - 1) % users.length], topic = `realtime:notes-${__VU}`
  const t0 = Date.now(); let said = 0
  ws.connect(`${B.replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=${ANON}&vsn=1.0.0`, {}, (s) => {
    s.on('open', () => {
      s.send(JSON.stringify({ topic, event: 'phx_join', ref: '1', join_ref: '1', payload: { config: { broadcast: { ack: false, self: false }, presence: { key: '' }, postgres_changes: [{ event: 'INSERT', schema: 'public', table: 'notes', filter: `user_id=eq.${u.id}` }], private: false }, access_token: u.tok } }))
      s.setInterval(() => s.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: 'h' })), 25000)
      s.setTimeout(() => s.close(), at * 1000)
    })
    s.on('message', (m) => { if (m.includes('"postgres_changes"') && m.includes('INSERT') && !m.includes('phx_reply')) { heard.add(1); const at = /"title":"t(\d+)"/.exec(m); if (at) lag.add(Date.now() - Number(at[1])) }
      else if (!m.includes('phx_reply') && !m.includes('presence_state') && !(m.includes('system') && m.includes('"ok"'))) { wsOther.add(1); if (said++ < 2 && __VU % 10 === 0) console.log('live: ' + m.slice(0, 200)) } })
    s.on('close', () => { if (Date.now() - t0 < at * 1000 - 3000) wsClosed.add(1) })
    s.on('error', (e) => { wsClosed.add(1); console.log('live error ' + e.error()) })
  })
}
export function handleSummary(d) {
  const m = d.metrics, f = (v) => (v === undefined ? '-' : v.toFixed(1)).padStart(8), out = ['phase      requests    /s  failed%  dropped      avg      med      p95      p99      max ms']
  for (const [n, secs, from, to] of plan) { const t = m[`http_req_duration{scenario:${n}}`], c = m[`http_reqs{scenario:${n}}`], e = m[`http_req_failed{scenario:${n}}`], dr = m[`dropped_iterations{scenario:${n}}`]; if (t && c) out.push(`${n.padEnd(9)} ${String(c.values.count).padStart(9)} ${(c.values.count / secs).toFixed(0).padStart(5)} ${(e.values.rate * 100).toFixed(3).padStart(8)} ${String(dr ? dr.values.count : 0).padStart(8)} ${['avg', 'med', 'p(95)', 'p(99)', 'max'].map((k) => f(t.values[k])).join(' ')}`) }
  out.push('')
  for (const o of OPS) { const t = m[`http_req_duration{name:${o}}`], e = m[`http_req_failed{name:${o}}`]; if (t) out.push(`${o.padEnd(9)} ${String(t.values.count).padStart(9)}       ${(e.values.rate * 100).toFixed(3).padStart(8)}          ${['avg', 'med', 'p(95)', 'p(99)', 'max'].map((k) => f(t.values[k])).join(' ')}`) }
  out.push(`inserted ${m.made ? m.made.values.count : 0} heard ${m.live_updates ? m.live_updates.values.count : 0} | late by ms: ${m.lag ? ['med', 'p(95)', 'max'].map((k) => m.lag.values[k].toFixed(0)).join(' / ') : '-'}\nchecks ok ${(m.checks.values.rate * 100).toFixed(3)}%  live sockets closed early ${m.ws_closed_early ? m.ws_closed_early.values.count : 0}  other messages ${m.ws_other ? m.ws_other.values.count : 0}  wrong answers ${m.bad ? m.bad.values.count : 0}`)
  return { stdout: out.join('\n') + '\n', [__ENV.SUMMARY || 'summary.json']: JSON.stringify(d) }
}
