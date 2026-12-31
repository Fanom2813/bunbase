/**
 * Realtime, as @supabase/realtime-js speaks it. Three things reach a channel:
 *
 * - broadcast and presence, from client to client (or in over HTTP) without the database;
 * - broadcasts the database sends (realtime.send, or a row in realtime.messages);
 * - postgres_changes, from triggers.
 *
 * Transport-agnostic: a socket is anything with send() and close().
 */
import type { CdcEvent, ChangeTable, Database } from '../db/database.js'
import { decodeJwt, jwtFault, verifyJwt } from '../jwt.js'
import { asObject, isObject } from '../object.js'
import type { RequestContext } from '../types.js'
import { parseFilter, passes, regexTests, type RegexTest, type RowFilter } from './filter.js'
import { bytesFrames, changeFrame, decode, decodeBinary, encode, framesOf, isJson, WIRES, type Frames, type PhoenixMessage, type Wire } from './wire.js'

/** The minimal socket surface the engine needs; any transport can supply it. */
export interface RealtimeSocketLike {
  /** send a text or binary frame to the client */
  send(data: string | Uint8Array): void
  /** close the connection with an optional WebSocket close code/reason */
  close(code?: number, reason?: string): void
  /**
   * Native publish/subscribe, when the transport has it (Bun's server does).
   * Without it the engine sends to each socket itself.
   */
  pubsub?: {
    /** reaches every socket of the same server */
    hub: RealtimeHub
    subscribe(room: string): void
    unsubscribe(room: string): void
    /** send to everyone in the room except this socket */
    publish(room: string, data: string | Uint8Array): void
  }
}

/** Sends one frame to every socket subscribed to a room. */
export interface RealtimeHub {
  publish(room: string, data: string | Uint8Array): void
  /** how many sockets are in the room */
  listeners(room: string): number
}

/** Trips for permission checks under way at once: below the pool size, so requests still get connections. */
const CDC_CHECKS = 4

/** Changes checked together, and how many permission checks they may need before no more are added. */
const CDC_BATCH = 100
const CDC_BATCH_CHECKS = 1000

/** Subscribers a change goes to before requests that are waiting get a turn. */
const SEND_BATCH = 100

/** Supabase's highest limits. */
const MAX_PAYLOAD = 3_000_500
const MAX_PRESENCE_KEY = 1024
const MAX_REPLAY = 100
const PRIVATE_ONLY = 'This project only allows private channels'
const TTL_MESSAGE = `persist ttl must be a positive integer of seconds from 1 to ${72 * 3600}`
const MAX_TTL = 72 * 3600

/** The longest setTimeout takes. */
const MAX_TIMER = 2 ** 31 - 1

interface PostgresBinding {
  /** server-assigned id echoed to the client so it can route matching events */
  id: number
  /** change type to match: INSERT, UPDATE, DELETE, or `*` for all */
  event: string
  /** schema to watch, or `*` */
  schema: string
  /** table to watch, or `*` for every table in the schema */
  table: string
  filter?: RowFilter
  /** send only these columns, and the key */
  select?: string[]
}

interface Channel {
  /** Phoenix topic, e.g. `realtime:room-1` */
  topic: string
  /** the join message's ref, echoed back on replies for this channel */
  joinRef: string | null
  bindings: PostgresBinding[]
  /** echo broadcasts back to the sender (config.broadcast.self) */
  broadcastSelf: boolean
  /** ack a broadcast with a phx_reply (config.broadcast.ack) */
  broadcastAck: boolean
  /** presence identity key; a random uuid when the client sends none */
  presenceKey: string
  presenceEnabled: boolean
  /** who the subscriber is, by their token */
  ctx: RequestContext
  private: boolean
  /** what the policies on realtime.messages allow; null on a public channel, where all is */
  access: Set<string> | null
  /** the rooms it hears: one for broadcasts, one for presence */
  rooms: string[]
  /** fires when the token expires */
  expiry?: ReturnType<typeof setTimeout>
  /** the token it was last given */
  token?: string
  /** the last state it tracked, as JSON: tracking the same again changes nothing */
  tracked?: string
  /** presence messages it may still send */
  presenceLeft: Bucket
}

/** Limits a project sets; the defaults are Supabase Realtime's. */
export interface RealtimeLimits {
  /** Refuse public channels. */
  privateOnly?: boolean
  /** Channels one socket may hold. Default 100. */
  maxChannelsPerClient?: number
  /** Sockets open at once. No limit by default: it is your own server. */
  maxConcurrentUsers?: number
  /** Presence messages one channel may send per {@link presenceWindowMs}. Default 5. */
  maxPresenceEventsPerWindow?: number
  /** Default 30 seconds. */
  presenceWindowMs?: number
}

/** Holds `burst` tokens and gets one back every `every` milliseconds. */
class Bucket {
  /** when it is full again */
  private fullAt = 0
  constructor(private burst: number, private every: number) {}
  take(now = performance.now()): boolean {
    const at = Math.max(now, this.fullAt)
    if (at - now > (this.burst - 1) * this.every) return false
    this.fullAt = at + this.every
    return true
  }
}

interface Connection {
  socket: RealtimeSocketLike
  /** channels this connection has joined, keyed by topic */
  channels: Map<string, Channel>
  /** joins under way, by topic: leaving, or joining again, calls them off */
  joining: Map<string, symbol>
  wire: Wire
  apikey?: string
  /** broadcasts it may still have stored */
  storing: Bucket
  closed: boolean
}

/** One postgres_changes binding, and who asked for it. */
interface Subscription {
  conn: Connection
  channel: Channel
  binding: PostgresBinding
}

/**
 * Who hears a broadcast. A private channel and a public one with the same topic
 * are different rooms: joining the public one takes no permission.
 */
const roomOf = (topic: string, isPrivate: boolean): string => `${isPrivate ? 'private' : 'public'}:${topic}`
/** Presence has its own rooms, as hearing it takes its own permission. */
const presenceRoom = (c: Channel): string => `presence:${roomOf(c.topic, c.private)}`
/** Subscribers of one room can need different frames, so each kind has its own native topic. */
const nativeTopic = (room: string, wire: Wire): string => `${wire}:${room}`

const subTopicOf = (topic: string): string => topic.replace(/^realtime:/, '')

/** Subscribers with the same role and claims, who may see the same rows. */
interface Audience {
  ctx: RequestContext
  frames: { conn: Connection; topic: string; data: () => string; ids: number[] }[]
}

/** What makes two subscribers one audience; kept, as every change asks for it. */
const audienceKeys = new WeakMap<RequestContext, string>()
function audienceKey(ctx: RequestContext): string {
  let key = audienceKeys.get(ctx)
  if (!key) audienceKeys.set(ctx, (key = JSON.stringify([ctx.role, ctx.claims])))
  return key
}

type Meta = Record<string, unknown>

/** One change, worked out up to the permission checks. */
interface Delivery {
  schema: string
  name: string
  key: Meta
  /** who gets it, and who does if row-level security lets them see the row */
  free: Audience[]
  users: Audience[]
}

/** A broadcast from outside a socket: HTTP, SQL, or the program Bunbase is part of. */
export interface Broadcast {
  topic: string
  event: string
  /** JSON, or bytes for clients of protocol 2.0.0 */
  payload: unknown
  private?: boolean
  meta?: Record<string, unknown>
}

/** A refusal the client should read: `Code: text` in a join reply, the text alone when a channel is closed. */
class Refused extends Error {
  constructor(
    readonly code: string,
    readonly text: string
  ) {
    super(`${code}: ${text}`)
  }
}
const textOf = (e: unknown): string => (e instanceof Refused ? e.text : e instanceof Error ? e.message : String(e))

/** Realtime reads `true` and `"false"` alike; what it can't read it leaves at the default. */
const flag = (v: unknown): boolean => v === true || (typeof v === 'string' && v.toLowerCase() === 'true')
const object = (v: unknown): Record<string, unknown> => asObject(v) ?? {}

/** Holds all live connections and fans database changes and broadcasts out to them. */
export class RealtimeEngine {
  private connections = new Set<Connection>()
  private bindingCounter = 1
  private phxRefCounter = 1
  /** open sockets per server that can publish natively */
  private hubs = new Map<RealtimeHub, number>()
  /** room → key → each channel's state: one person may have two tabs open */
  private presence = new Map<string, Map<string, Map<Channel, Meta>>>()
  /** `schema.table`, either of them `*` → who listens */
  private subscriptions = new Map<string, Set<Subscription>>()
  private stopCdc: (() => void) | null = null
  /** changes that nobody has been told of yet */
  private changes: CdcEvent[] = []
  private delivering = false
  private stopDbBroadcast: (() => void) | null = null
  /** patterns that took too long to try, or broke */
  private badPatterns = new Set<string>()

  constructor(
    private db: Database,
    private jwtSecret?: string,
    private limits: RealtimeLimits = {},
    /** new-style API keys, and the JWT each stands for */
    private keys: ReadonlyMap<string, string> = new Map()
  ) {}

  /** Wire up the CDC and database-broadcast listeners; idempotent once started. */
  async start(): Promise<void> {
    if (this.stopCdc) return
    this.stopCdc = await this.db.onCdcEvent((e) => this.queueCdc(e))
    this.stopDbBroadcast = await this.db.listenLarge('bunbase_realtime_broadcast', (payload) => {
      try {
        const m = JSON.parse(payload) as { id: string; topic: string; event: string; payload: unknown; private: boolean; binary: string | null }
        this.publish({
          topic: m.topic,
          event: m.event,
          payload: m.binary === null ? m.payload : new Uint8Array(Buffer.from(m.binary, 'base64')),
          private: m.private,
          meta: { id: m.id },
        })
      } catch {
        // malformed payload - drop
      }
    })
  }

  /** Detach listeners and close every open socket (server shutdown). */
  stop(): void {
    this.stopCdc?.()
    this.stopCdc = null
    this.stopDbBroadcast?.()
    this.stopDbBroadcast = null
    for (const conn of this.connections) {
      conn.closed = true
      for (const c of conn.channels.values()) clearTimeout(c.expiry)
      conn.socket.close(1001, 'server shutting down')
    }
    this.connections.clear()
    this.hubs.clear()
    this.subscriptions.clear()
    this.presence.clear()
  }

  /** Attach a socket. Returns callbacks the transport must wire up. */
  connect(socket: RealtimeSocketLike, opts: { vsn?: string; apikey?: string } = {}): {
    onMessage: (data: string | Uint8Array) => void
    onClose: () => void
  } {
    const conn: Connection = {
      socket,
      channels: new Map(),
      joining: new Map(),
      wire: opts.vsn === '2.0.0' ? 'array' : 'object',
      apikey: this.keys.get(opts.apikey ?? '') ?? opts.apikey,
      storing: new Bucket(500, 20),
      closed: false,
    }
    const hub = socket.pubsub?.hub
    this.connections.add(conn)
    if (hub) this.hubs.set(hub, (this.hubs.get(hub) ?? 0) + 1)
    return {
      onMessage: (data) => void this.handleMessage(conn, data),
      onClose: () => {
        conn.closed = true
        for (const channel of [...conn.channels.values()]) this.leaveChannel(conn, channel)
        if (!this.connections.delete(conn) || !hub) return
        const left = (this.hubs.get(hub) ?? 1) - 1
        if (left > 0) this.hubs.set(hub, left)
        else this.hubs.delete(hub)
      },
    }
  }

  // ── sending ───────────────────────────────────────────────────────────

  private send(conn: Connection, msg: PhoenixMessage): void {
    this.sendFrame(conn, encode(conn.wire, msg))
  }

  private sendFrame(conn: Connection, frame: string | Uint8Array): void {
    try {
      conn.socket.send(frame)
    } catch {
      // transport already closed
    }
  }

  /** Send to everyone in a room. A frame is made only for the kinds of client that are there. */
  private broadcast(room: string, frames: Frames, except?: Connection): void {
    for (const hub of this.hubs.keys()) {
      for (const wire of WIRES) {
        const to = nativeTopic(room, wire)
        if (hub.listeners(to) === 0) continue
        const frame = frames(wire)
        if (frame === null) continue
        const own = except?.wire === wire ? except.socket.pubsub : undefined
        const from = own?.hub === hub ? own : hub // a socket's own publish skips that socket
        from.publish(to, frame)
      }
    }
    let native = 0
    for (const count of this.hubs.values()) native += count
    if (native === this.connections.size) return
    for (const conn of this.connections) {
      if (conn.socket.pubsub || conn === except) continue
      for (const c of conn.channels.values()) {
        const frame = c.rooms.includes(room) ? frames(conn.wire) : null
        if (frame !== null) this.sendFrame(conn, frame)
      }
    }
  }

  /** Send a broadcast to a topic's subscribers, without the database. The caller has checked who may. */
  publish(msg: Broadcast): void {
    // supabase-js prefixes its topics; a raw client may not. Permission was asked for this very
    // name, so one with the prefix in it is not another way to the channel without.
    const topics = [`realtime:${msg.topic}`]
    if (!msg.topic.startsWith('realtime:')) topics.push(msg.topic)
    for (const topic of topics) {
      this.broadcast(
        roomOf(topic, msg.private === true),
        msg.payload instanceof Uint8Array
          ? bytesFrames(topic, msg.event, msg.payload, false, msg.meta)
          : framesOf({
              topic,
              event: 'broadcast',
              payload: { type: 'broadcast', event: msg.event, payload: msg.payload, ...(msg.meta ? { meta: msg.meta } : {}) },
              ref: null,
            })
      )
    }
  }

  private reply(conn: Connection, orig: PhoenixMessage, status: 'ok' | 'error', response: unknown): void {
    this.send(conn, { topic: orig.topic, event: 'phx_reply', payload: { status, response }, ref: orig.ref, join_ref: orig.join_ref ?? null })
  }

  private system(conn: Connection, topic: string, status: 'ok' | 'error', extension: string, message: string): void {
    this.send(conn, { topic, event: 'system', payload: { status, extension, message, channel: subTopicOf(topic) }, ref: null })
  }

  /** End a channel the client did not leave. */
  private closeChannel(conn: Connection, channel: Channel, message: string): void {
    if (conn.channels.get(channel.topic) !== channel) return
    this.system(conn, channel.topic, 'error', 'system', message)
    this.leaveChannel(conn, channel)
    this.send(conn, { topic: channel.topic, event: 'phx_close', payload: {}, ref: channel.joinRef, join_ref: channel.joinRef })
  }

  // ── who may ───────────────────────────────────────────────────────────

  /**
   * Who a token stands for.
   *
   * @throws {@link Refused} when it is not valid any more, or never was
   */
  private async contextFromToken(token: string | undefined): Promise<RequestContext> {
    if (token === undefined || !this.jwtSecret) return { role: 'anon', claims: null }
    const claims = await verifyJwt(token, this.jwtSecret)
    if (!claims) {
      const fault = await jwtFault(token, this.jwtSecret)
      if (fault === 'signature') throw new Refused('JwtSignatureError', 'Failed to validate JWT signature')
      if (fault === 'expired') throw new Refused('InvalidJWTToken', `Token has expired ${Math.max(0, Math.floor(Date.now() / 1000 - Number(decodeJwt(token)?.exp)))} seconds ago`)
      throw new Refused('MalformedJWT', 'The token provided is not a valid JWT')
    }
    if (typeof claims.role !== 'string' || typeof claims.exp !== 'number') throw new Refused('InvalidJWTToken', 'Fields `role` and `exp` are required in JWT')
    return { role: claims.role, claims }
  }

  /** Whether a socket may open: Realtime answers the handshake of a key it refuses with 401. */
  async authorizeConnect(apikey: string | undefined): Promise<Response | null> {
    const fail = (error: string): Response => Response.json({ error }, { status: 401 })
    if (!apikey) return fail('API key is missing')
    try {
      await this.contextFromToken(this.keys.get(apikey) ?? apikey)
      if (this.connections.size >= (this.limits.maxConcurrentUsers ?? Infinity)) return Response.json({ error: 'Too many connected users' }, { status: 429 })
      return null
    } catch (e) {
      const text = textOf(e)
      return fail(text.startsWith('Token has expired') ? 'Token has expired' : text)
    }
  }

  /**
   * What the policies on realtime.messages let someone do on a private topic.
   *
   * @throws {@link Refused} when they may not even listen
   */
  private async authorize(topic: string, ctx: RequestContext, presence: boolean): Promise<Set<string>> {
    // subset engines have no policies
    if (this.db.engine.minimalBootstrap) return new Set(['r:broadcast', 'w:broadcast', 'r:presence', 'w:presence'])
    const access = await this.db.realtimeAccess(ctx, subTopicOf(topic))
    if (!access.has('r:broadcast') && !(presence && access.has('r:presence'))) {
      throw new Refused('Unauthorized', `You do not have permissions to read from this Channel topic: ${subTopicOf(topic)}`)
    }
    return access
  }

  /** Close the channel when its token runs out, unless a new one comes first. */
  private watchExpiry(conn: Connection, channel: Channel): void {
    clearTimeout(channel.expiry)
    const exp = channel.ctx.claims?.exp
    if (typeof exp !== 'number') return
    const left = exp * 1000 - Date.now()
    channel.expiry = setTimeout(
      () => {
        if (left > MAX_TIMER) this.watchExpiry(conn, channel)
        else this.closeChannel(conn, channel, `Token has expired ${Math.max(0, Math.floor(Date.now() / 1000 - exp))} seconds ago`)
      },
      Math.min(Math.max(left, 0), MAX_TIMER)
    )
    channel.expiry.unref()
  }

  /** A client's new token: what it may do on its channels is decided afresh. */
  private async renewAccess(conn: Connection, msg: PhoenixMessage): Promise<void> {
    const one = conn.channels.get(msg.topic)
    const token = msg.payload.access_token
    if (typeof token !== 'string' || token.startsWith('sb_')) return
    const channels = (one ? [one] : [...conn.channels.values()]).filter((c) => c.token !== token)
    let ctx: RequestContext
    try {
      ctx = await this.contextFromToken(token)
    } catch (e) {
      for (const c of channels) this.closeChannel(conn, c, textOf(e))
      return
    }
    await Promise.all(
      channels.map(async (channel) => {
        try {
          const before = channel.access
          const access = channel.private ? await this.authorize(channel.topic, ctx, channel.presenceEnabled) : null
          // the new token may read tables the first one could not: have their changes reported (before the check below, with no await after it)
          for (const b of channel.bindings) await this.db.watchTables(ctx.role, b.schema, b.table).catch(() => 0)
          if (conn.channels.get(channel.topic) !== channel) return // left meanwhile
          if (before && access && (['r:broadcast', 'r:presence'] as const).some((r) => before.has(r) && !access.has(r) && (r === 'r:broadcast' || channel.presenceEnabled))) {
            throw new Refused('ReadPermissionsRevoked', `You no longer have permission to read from this Channel topic: ${subTopicOf(channel.topic)}`)
          }
          channel.ctx = ctx
          channel.token = token
          channel.access = access
          this.enterRooms(conn, channel)
          if (access && !access.has('w:presence')) this.untrack(channel)
          if (channel.presenceEnabled && access && !before?.has('r:presence') && access.has('r:presence')) this.sendPresenceState(conn, channel)
          this.watchExpiry(conn, channel)
        } catch (e) {
          this.closeChannel(conn, channel, textOf(e))
        }
      })
    )
  }

  // ── messages in ───────────────────────────────────────────────────────

  private async handleMessage(conn: Connection, data: string | Uint8Array): Promise<void> {
    if (typeof data !== 'string') {
      const push = decodeBinary(data)
      if (!push || (push.json && !isJson(push.payload))) return
      this.handleBroadcast(
        conn,
        { topic: push.topic, event: 'broadcast', payload: { event: push.event }, ref: push.ref, join_ref: push.joinRef },
        bytesFrames(push.topic, push.event, push.payload, push.json),
        push.payload.length,
        push.meta.persist === undefined ? undefined : { ttl: push.meta.persist, json: push.json, payload: push.payload }
      )
      return
    }
    const msg = decode(data)
    if (!msg) return
    // A handler throwing must never become an unhandled rejection: reply with an
    // error and keep the socket alive.
    try {
      switch (msg.event) {
        case 'heartbeat':
          if (msg.topic === 'phoenix') this.reply(conn, msg, 'ok', {})
          break
        case 'phx_join':
          await this.handleJoin(conn, msg)
          break
        case 'phx_leave': {
          conn.joining.delete(msg.topic)
          const channel = conn.channels.get(msg.topic)
          if (channel) this.leaveChannel(conn, channel)
          this.reply(conn, msg, 'ok', {})
          break
        }
        case 'broadcast':
          if (!conn.channels.has(msg.topic)) return this.unmatched(conn, msg)
          this.handleBroadcast(
            conn,
            msg,
            framesOf({ topic: msg.topic, event: 'broadcast', payload: { type: 'broadcast', event: msg.payload.event, payload: msg.payload.payload }, ref: null }),
            data.length
          )
          break
        case 'presence':
          if (!conn.channels.has(msg.topic)) return this.unmatched(conn, msg)
          this.handlePresence(conn, msg)
          break
        case 'access_token':
          await this.renewAccess(conn, msg)
          break
        default:
          if (!conn.channels.has(msg.topic)) this.unmatched(conn, msg)
      }
    } catch (e) {
      this.reply(conn, msg, 'error', { reason: e instanceof Error ? e.message : String(e) })
    }
  }

  /** A message for a channel that was never joined, or has been left: Phoenix says so, unless the join is still under way. */
  private unmatched(conn: Connection, msg: PhoenixMessage): void {
    if (!conn.joining.has(msg.topic)) this.reply(conn, msg, 'error', { reason: 'unmatched topic' })
  }

  private async handleJoin(conn: Connection, msg: PhoenixMessage): Promise<void> {
    const joining = Symbol()
    try {
      await this.join(conn, msg, joining)
    } finally {
      if (conn.joining.get(msg.topic) === joining) conn.joining.delete(msg.topic)
    }
  }

  private async join(conn: Connection, msg: PhoenixMessage, joining: symbol): Promise<void> {
    if (!msg.topic.startsWith('realtime:')) return this.reply(conn, msg, 'error', { reason: 'unmatched topic' })
    if (msg.topic === 'realtime:') throw new Refused('TopicNameRequired', 'You must provide a topic name')
    // As Realtime reads a join: a field it can't read is left at its default, and the join goes on.
    const config = object(msg.payload.config)
    const broadcast = object(config.broadcast)
    const presence = object(config.presence)
    const options = object(config.postgres_changes_options)
    const specs = (Array.isArray(config.postgres_changes) ? config.postgres_changes : []).filter((s) => s && typeof s === 'object') as {
      event?: string
      schema?: string
      table?: string
      filter?: string
      select?: string[]
    }[]
    conn.joining.set(msg.topic, joining)

    const key = presence.key
    const presenceKey = (typeof key === 'string' || typeof key === 'number' || typeof key === 'boolean') && String(key) !== '' ? String(key) : crypto.randomUUID()
    if (typeof key === 'string' && Buffer.byteLength(key) > MAX_PRESENCE_KEY) {
      throw new Refused('PresenceKeyTooLarge', `Presence key is ${Buffer.byteLength(key)} bytes, the maximum is ${MAX_PRESENCE_KEY} bytes`)
    }
    const isPrivate = flag(config.private)
    const presenceEnabled = flag(presence.enabled)

    const given = msg.payload.access_token || msg.payload.user_token
    const sent = typeof msg.payload.user_token === 'string' ? msg.payload.user_token : msg.payload.access_token
    const token = typeof given === 'string' && given.startsWith('sb_') ? conn.apikey : typeof sent === 'string' ? sent : conn.apikey
    const ctx = await this.contextFromToken(token)
    if (this.limits.privateOnly && !isPrivate) throw new Refused('PrivateOnly', PRIVATE_ONLY)
    // (one that is being joined counts too, or a client could join any number at once)
    const others = new Set([...conn.channels.keys(), ...conn.joining.keys()])
    others.delete(msg.topic)
    if (others.size >= (this.limits.maxChannelsPerClient ?? 100)) throw new Refused('ChannelRateLimitReached', 'Too many channels')
    const access = isPrivate ? await this.authorize(msg.topic, ctx, presenceEnabled) : null

    let replay: { since: number; limit: number } | undefined
    if ('replay' in broadcast) {
      if (!isPrivate) throw new Refused('UnableToReplayMessages', 'Replay is not allowed for public channels')
      if (access && !access.has('r:broadcast')) throw new Refused('Unauthorized', `You do not have permissions to read from this Channel topic: ${subTopicOf(msg.topic)}`)
      const asked = object(broadcast.replay)
      if (isObject(broadcast.replay)) {
        const since = asked.since || 0
        const limit = asked.limit || 25
        if (!Number.isInteger(since) || !Number.isInteger(limit)) throw new Refused('UnableToReplayMessages', 'Replay params are not valid')
        replay = { since: since as number, limit: Math.max(1, Math.min(limit as number, MAX_REPLAY)) }
      }
    }

    const bindings: PostgresBinding[] = []
    let refusal = ''
    for (const spec of specs) {
      const binding: PostgresBinding = {
        id: this.bindingCounter++,
        event: (spec.event ?? '*').toUpperCase(),
        schema: spec.schema ?? 'public',
        table: spec.table ?? '*',
      }
      bindings.push(binding)
      refusal ||= await this.prepareBinding(binding, spec, ctx.role).then(
        () => '',
        (e: Error) => `Unable to subscribe to changes with given parameters. ${e.message}: [event: ${binding.event}, schema: ${binding.schema}, table: ${binding.table}${spec.filter ? `, filter: ${spec.filter}` : ''}]`
      )
    }
    // asked to wait, the join says what went wrong; else it is told in a message after
    if (refusal && flag(options.wait)) throw new Refused('RealtimeDisabledForConfiguration', refusal)
    const replayed = replay ? await this.stored(msg.topic, replay) : []

    // the client may have left, joined again or gone while we asked the database
    if (conn.closed || conn.joining.get(msg.topic) !== joining) return
    conn.joining.delete(msg.topic)
    const previous = conn.channels.get(msg.topic)
    if (previous) this.leaveChannel(conn, previous)

    const channel: Channel = {
      topic: msg.topic,
      joinRef: msg.join_ref ?? msg.ref ?? null,
      bindings: refusal ? [] : bindings,
      broadcastSelf: flag(broadcast.self),
      broadcastAck: flag(broadcast.ack),
      presenceKey,
      presenceEnabled,
      ctx,
      token: typeof sent === 'string' ? sent : undefined,
      private: isPrivate,
      access,
      rooms: [],
      presenceLeft: this.presenceBucket(),
    }
    conn.channels.set(msg.topic, channel)
    this.enterRooms(conn, channel)
    for (const binding of channel.bindings) {
      const key = `${binding.schema}.${binding.table}`
      let subs = this.subscriptions.get(key)
      if (!subs) this.subscriptions.set(key, (subs = new Set()))
      subs.add({ conn, channel, binding })
    }
    this.watchExpiry(conn, channel)

    this.reply(conn, msg, 'ok', {
      // as asked, also when refused: the client gives up on a channel whose answer differs
      postgres_changes: bindings.map((b, i) => ({ ...specs[i], id: b.id })),
    })
    for (const frames of replayed) {
      const frame = frames(conn.wire)
      if (frame !== null) this.sendFrame(conn, frame)
    }
    if (presenceEnabled) this.sendPresenceState(conn, channel)
    if (refusal) this.system(conn, msg.topic, 'error', 'postgres_changes', refusal)
    else if (bindings.length > 0) this.system(conn, msg.topic, 'ok', 'postgres_changes', 'Subscribed to PostgreSQL')
    // Realtime tells a client that asked (`broadcast.replication_ready`) when broadcasts from the database
    // will arrive. Ours are delivered in process, so that is already true.
    if (flag(broadcast.replication_ready)) this.system(conn, msg.topic, 'ok', 'system', 'Replication connection established')
  }

  private presenceBucket(): Bucket {
    const { maxPresenceEventsPerWindow: most = 5, presenceWindowMs: window = 30_000 } = this.limits
    return new Bucket(most, window / most)
  }

  /** Who is here, for a channel that may hear it. */
  private sendPresenceState(conn: Connection, channel: Channel): void {
    if (channel.access && !channel.access.has('r:presence')) return
    const state = this.presence.get(roomOf(channel.topic, channel.private)) ?? []
    const payload = Object.fromEntries([...state].map(([key, metas]) => [key, { metas: [...metas.values()] }]))
    this.send(conn, { topic: channel.topic, event: 'presence_state', payload, ref: null })
  }

  /** @throws saying why the binding can't be */
  private async prepareBinding(binding: PostgresBinding, spec: { filter?: string; select?: string[] }, role: string): Promise<void> {
    if (!['*', 'INSERT', 'UPDATE', 'DELETE'].includes(binding.event)) throw new Error('Unknown event')
    if (spec.filter) {
      binding.filter = parseFilter(spec.filter)
      for (const c of binding.filter.conditions) {
        if (c.op === 'match' || c.op === 'imatch') await this.db.query(`select '' ~ $1::text`, [c.value])
      }
    }
    if (spec.select?.length) {
      if (binding.table === '*' || binding.schema === '*') throw new Error('select needs a schema and a table')
      binding.select = spec.select.map(String)
    }
    // As Supabase: a join needs the table to be there, not the role to read it (a filter is checked against what it may read). What a
    // subscriber may read is decided for each change, by the token it has then, so one that joins with the anon key and sends its
    // own after still hears its rows. The trigger that reports a table's changes is only made for a role that can read it.
    const readable = await this.db.watchTables(role, binding.schema, binding.table)
    if (readable === 0 && binding.table !== '*' && !(await this.db.tableExists(binding.schema, binding.table))) throw new Error('The table is not there')
  }

  /** Have the channel hear what it now may, and no more. */
  private enterRooms(conn: Connection, channel: Channel): void {
    const rooms: string[] = []
    if (!channel.access || channel.access.has('r:broadcast')) rooms.push(roomOf(channel.topic, channel.private))
    // a public channel hears who comes and goes whether it asked for presence or not
    if ((!channel.private || channel.presenceEnabled) && (!channel.access || channel.access.has('r:presence'))) rooms.push(presenceRoom(channel))
    const native = conn.socket.pubsub
    for (const room of channel.rooms) if (!rooms.includes(room)) native?.unsubscribe(nativeTopic(room, conn.wire))
    for (const room of rooms) if (!channel.rooms.includes(room)) native?.subscribe(nativeTopic(room, conn.wire))
    channel.rooms = rooms
  }

  private leaveChannel(conn: Connection, channel: Channel): void {
    conn.channels.delete(channel.topic)
    clearTimeout(channel.expiry)
    for (const room of channel.rooms) conn.socket.pubsub?.unsubscribe(nativeTopic(room, conn.wire))
    channel.rooms = []
    for (const { schema, table } of channel.bindings) {
      const key = `${schema}.${table}`
      const subs = this.subscriptions.get(key)
      if (!subs) continue
      for (const s of subs) if (s.channel === channel) subs.delete(s)
      if (subs.size === 0) this.subscriptions.delete(key)
    }
    this.untrack(channel)
  }

  // ── broadcast ─────────────────────────────────────────────────────────

  private handleBroadcast(
    conn: Connection,
    msg: PhoenixMessage,
    frames: Frames,
    size: number,
    persist?: { ttl: unknown; json: boolean; payload: Uint8Array }
  ): void {
    const sender = conn.channels.get(msg.topic)
    if (!sender) return
    const answer = (error: string | null, response: Record<string, unknown> = {}): void => {
      if (sender.broadcastAck && msg.ref) this.reply(conn, msg, error ? 'error' : 'ok', error ? { error } : response)
    }
    if (sender.access && !sender.access.has('w:broadcast')) return answer('unauthorized')
    if (size > MAX_PAYLOAD) return answer('payload_size_exceeded')
    const keep = persist && sender.private ? ttlOf(persist.ttl) : null
    if (keep === undefined) return answer('persistence_invalid_ttl')

    this.broadcast(roomOf(sender.topic, sender.private), frames, sender.broadcastSelf ? undefined : conn)
    if (keep === null || !persist) return answer(null)
    if (!sender.access?.has('w:persistence')) return answer('persistence_unauthorized')
    if (!conn.storing.take()) return answer('persistence_rate_limit')
    this.store(subTopicOf(sender.topic), String(msg.payload.event), persist.json, persist.payload, keep).then(
      (id) => answer(null, { id }),
      () => answer('persistence_failed')
    )
  }

  /** Keep a private broadcast that has been sent, for replay. */
  private async store(topic: string, event: string, json: boolean, payload: Uint8Array, ttl: number): Promise<string> {
    const { rows } = await this.db.query<{ id: string }>(
      `with quiet as (select set_config('bunbase.stored_only', 'on', true) as v)
       insert into realtime.messages (topic, extension, event, payload, binary_payload, private, expires_at)
       select $1, 'broadcast', $2, $3::text::jsonb, decode($4::text, 'base64'), true, now() + $5::int * interval '1 second' from quiet
       returning id`,
      [topic, event, json ? new TextDecoder().decode(payload) : null, json ? null : Buffer.from(payload).toString('base64'), ttl]
    )
    return rows[0].id
  }

  /** Stored broadcasts of a private topic, the latest of them, oldest first. */
  private async stored(topic: string, { since, limit }: { since: number; limit: number }): Promise<Frames[]> {
    const { rows } = await this.db.query<{ id: string; event: string; payload: string | null; bytes: string | null }>(
      `select id, event, payload::text as payload, encode(binary_payload, 'base64') as bytes from realtime.messages
       where topic = $1 and private and extension = 'broadcast' and inserted_at >= to_timestamp($2::float8 / 1000)
         and (expires_at is null or expires_at > now())
       order by inserted_at desc, ctid desc limit $3`,
      [subTopicOf(topic), since, limit]
    )
    return rows.reverse().map((r) => {
      const payload = new Uint8Array(Buffer.from(r.bytes ?? r.payload ?? 'null', r.bytes === null ? 'utf8' : 'base64'))
      return bytesFrames(topic, r.event, payload, r.bytes === null, { id: r.id, replayed: true })
    })
  }

  // ── HTTP ──────────────────────────────────────────────────────────────

  /**
   * Broadcasts over HTTP, for those who only send:
   * `POST /realtime/v1/api/broadcast` with `{ messages: [{ topic, event, payload, private }] }`, and
   * `POST /realtime/v1/api/broadcast/{topic}/events/{event}` with the payload, JSON or bytes, as the body.
   */
  async handle(req: Request, ctx: RequestContext, url: URL): Promise<Response> {
    const fail = (status: number, message: string): Response => Response.json({ message, error: message }, { status })
    const invalid = (errors: unknown): Response => Response.json({ errors }, { status: 422 })
    const m = /^\/realtime\/v1\/api\/broadcast(?:\/([^/]+)\/events\/([^/]+))?\/?$/.exec(url.pathname)
    if (!m) return fail(426, 'Realtime requires a WebSocket connection')
    if (req.method !== 'POST') return fail(405, 'Method not allowed')
    const single = m[1] !== undefined
    const type = /^application\/(json|octet-stream)\s*(;|$)/i.exec(req.headers.get('content-type')?.trim() ?? '')?.[1]?.toLowerCase()
    if (single && !type) return Response.json({ error: 'Unsupported Media Type. Use application/json or application/octet-stream' }, { status: 415 })
    const tooBig = single ? invalid({ payload: [TOO_BIG] }) : invalid({ messages: [{ payload: [TOO_BIG] }] })
    if (Number(req.headers.get('content-length')) > MAX_BODY) return tooBig
    const body = await req.bytes()
    if (body.length > MAX_BODY) return tooBig

    const binary = single && type === 'octet-stream'
    let parsed: unknown = {}
    try {
      if (!binary && body.length > 0) parsed = JSON.parse(new TextDecoder().decode(body))
    } catch {
      return Response.json('Bad Request', { status: 400 })
    }

    let keep: number | null = null
    let messages: Broadcast[]
    if (single) {
      const isPrivate = url.searchParams.get('private') === 'true'
      const asked = persistOf(url)
      if (asked === undefined) return Response.json({ message: TTL_MESSAGE }, { status: 422 })
      keep = asked
      const errors: Record<string, string[]> = {}
      if (sizeOf(binary ? body : parsed) > MAX_PAYLOAD) errors.payload = [TOO_BIG]
      if (keep !== null && !isPrivate) errors.persist = ['can only be used on private channels']
      if (Object.keys(errors).length > 0) return invalid(errors)
      try {
        messages = [{ topic: decodeURIComponent(m[1]), event: decodeURIComponent(m[2]), payload: binary ? body : parsed, private: isPrivate }]
      } catch {
        return fail(422, 'The topic or event is not valid')
      }
    } else {
      const list = (parsed as { messages?: unknown } | null)?.messages
      if (list === undefined || list === null || (Array.isArray(list) && list.length === 0)) return invalid({ messages: ["can't be blank"] })
      if (!Array.isArray(list) || list.some((e) => !e || typeof e !== 'object' || Array.isArray(e))) return invalid({ messages: ['is invalid'] })
      const problems = list.map(problemsOf)
      if (problems.some((p) => Object.keys(p).length > 0)) return invalid({ messages: problems })
      messages = (list as Record<string, unknown>[]).map((e) => ({
        topic: e.topic as string,
        event: e.event as string,
        payload: e.payload,
        private: flag(e.private),
        ...(typeof e.id === 'string' ? { meta: { id: e.id } } : {}),
      }))
    }

    if (this.limits.privateOnly && messages.some((b) => !b.private)) return Response.json({ message: PRIVATE_ONLY }, { status: 403 })
    // A batch is taken as a whole, and what a private topic does not let this caller write is left out of it.
    // A message alone is refused, as its sender has nothing else to learn from.
    const may = new Map<string, Set<string>>()
    for (const topic of new Set(messages.filter((b) => b.private === true).map((b) => b.topic))) {
      const access = this.db.engine.minimalBootstrap ? new Set(['w:broadcast', 'w:persistence']) : await this.db.realtimeAccess(ctx, topic)
      if (single && !access.has('w:broadcast')) return Response.json({ message: 'Unauthorized' }, { status: 403 })
      may.set(topic, access)
    }
    for (const msg of messages) if (!msg.private || may.get(msg.topic)!.has('w:broadcast')) this.publish(msg)
    if (keep !== null && may.get(messages[0].topic)?.has('w:persistence')) {
      await this.store(messages[0].topic, messages[0].event, !binary, body, keep).catch((e) => console.warn(`realtime: broadcast not stored: ${e}`))
    }
    return new Response(null, { status: 202 })
  }

  // ── presence ──────────────────────────────────────────────────────────

  private handlePresence(conn: Connection, msg: PhoenixMessage): void {
    const channel = conn.channels.get(msg.topic)
    if (!channel) return
    const done = (status: 'ok' | 'error', response: Record<string, unknown> = {}): void => {
      if (msg.ref) this.reply(conn, msg, status, response)
    }
    if (typeof msg.payload.event !== 'string') return done('ok')
    if (!channel.presenceLeft.take()) return this.closeChannel(conn, channel, 'Client presence rate limit exceeded')
    const event = msg.payload.event.replace(/[A-Z]/g, (c) => c.toLowerCase())
    if (event === 'track') {
      if (channel.access && !channel.access.has('w:presence')) return done('error')
      const state = 'payload' in msg.payload ? msg.payload.payload : {}
      if (!state || typeof state !== 'object' || Array.isArray(state)) return done('error', { reason: 'Presence track payload must be a map' })
      const json = JSON.stringify(state)
      if (json === channel.tracked) return done('ok')
      if (json.length > MAX_PAYLOAD) return this.closeChannel(conn, channel, 'Track message size exceeded')
      channel.tracked = json
      this.track(channel, state as Meta)
      // tracking is what turns presence on for a channel that did not ask for it
      if (!channel.presenceEnabled) {
        channel.presenceEnabled = true
        this.enterRooms(conn, channel)
        done('ok')
        return this.sendPresenceState(conn, channel)
      }
    } else if (event === 'untrack') {
      channel.tracked = undefined
      this.untrack(channel)
    } else return done('error')
    done('ok')
  }

  private track(channel: Channel, state: Meta): void {
    const room = roomOf(channel.topic, channel.private)
    let keys = this.presence.get(room)
    if (!keys) this.presence.set(room, (keys = new Map()))
    let metas = keys.get(channel.presenceKey)
    if (!metas) keys.set(channel.presenceKey, (metas = new Map()))
    const previous = metas.get(channel)
    const meta = { ...state, phx_ref: `F${this.phxRefCounter++}`, ...(previous ? { phx_ref_prev: previous.phx_ref } : {}) }
    metas.set(channel, meta)
    this.presenceDiff(channel, meta, previous)
  }

  private untrack(channel: Channel): void {
    const room = roomOf(channel.topic, channel.private)
    const keys = this.presence.get(room)
    const metas = keys?.get(channel.presenceKey)
    const meta = metas?.get(channel)
    if (!keys || !metas || !meta) return
    metas.delete(channel)
    if (metas.size === 0) keys.delete(channel.presenceKey)
    if (keys.size === 0) this.presence.delete(room)
    this.presenceDiff(channel, undefined, meta)
  }

  private presenceDiff(channel: Channel, joined?: Meta, left?: Meta): void {
    const side = (meta?: Meta): Record<string, unknown> => (meta ? { [channel.presenceKey]: { metas: [meta] } } : {})
    this.broadcast(
      presenceRoom(channel),
      framesOf({ topic: channel.topic, event: 'presence_diff', payload: { joins: side(joined), leaves: side(left) }, ref: null })
    )
  }

  // ── postgres_changes ──────────────────────────────────────────────────

  /**
   * Changes are told in the order they came. Those that come while others are being checked
   * are checked together next: a trip each would, on a busy server, wait each time for a
   * connection, and fall ever further behind.
   */
  private queueCdc(event: CdcEvent): void {
    if (this.subscriptions.size === 0) return
    this.changes.push(event)
    if (!this.delivering) void this.deliverChanges()
  }

  private async deliverChanges(): Promise<void> {
    this.delivering = true
    const dropped = (e: unknown): void => console.warn(`realtime: change event dropped: ${(e as Error)?.message ?? e}`)
    while (this.changes.length > 0) {
      const batch: Delivery[] = []
      for (let taken = 0, checks = 0; taken < CDC_BATCH && checks < CDC_BATCH_CHECKS && this.changes.length > 0; taken++) {
        const delivery = await this.prepare(this.changes.shift()!).catch(dropped)
        if (!delivery) continue
        batch.push(delivery)
        checks += delivery.users.length
      }
      await this.tell(batch).catch(dropped)
    }
    this.delivering = false
  }

  private async tell(batch: Delivery[]): Promise<void> {
    let sent = 0
    const send = async (groups: Audience[]): Promise<void> => {
      for (const group of groups) {
        for (const f of group.frames) this.sendFrame(f.conn, changeFrame(f.conn.wire, f.topic, f.ids, f.data()))
        sent += group.frames.length
        if (sent >= SEND_BATCH) {
          sent = 0
          await new Promise((r) => setImmediate(r))
        }
      }
    }
    // a change that needs no check still waits for those before it
    let next = 0
    const sendFreeUpTo = async (i: number): Promise<void> => {
      while (next <= i) await send(batch[next++].free)
    }
    if (batch.some((d) => d.users.length > 0)) {
      await this.db.visibleTo(
        batch,
        async (i, users) => {
          await sendFreeUpTo(i)
          await send(users)
        },
        CDC_CHECKS
      )
    }
    await sendFreeUpTo(batch.length - 1)
  }

  /** Who may be told of a change. */
  private async prepare(event: CdcEvent): Promise<Delivery | undefined> {
    const subs: Subscription[] = []
    for (const key of [`${event.schema}.${event.table}`, `${event.schema}.*`, `*.${event.table}`, '*.*']) {
      for (const s of this.subscriptions.get(key) ?? []) if (s.binding.event === '*' || s.binding.event === event.type) subs.push(s)
    }
    if (subs.length === 0) return

    const access = await this.accessTo(event, subs)
    if (!access) return
    const { rls, pk } = access
    let columns: { name: string; type: string }[] = []
    try {
      const info = await this.db.getSchemaInfo(event.schema)
      columns = (info.tables.get(event.table)?.columns ?? []).map((c) => ({ name: c.name, type: c.udtName }))
    } catch {
      // schema went away - still deliver the event without columns
    }

    const record = event.record ?? {}
    // Of the old row Supabase tells the key, or all with `replica identity full`. A deleted
    // row can't be checked against policies any more, so then it is just the key.
    const oldKey = pick(event.old_record ?? {}, pk)
    const oldFull = access.fullOld ? (event.old_record ?? {}) : oldKey
    const oldFor = (bypass: boolean): Meta => (event.type === 'DELETE' && rls && !bypass ? oldKey : oldFull)

    const matches = await this.matcher(event.type === 'DELETE' ? oldFull : record, subs, columns)

    // The change is written out once for all who read the same columns.
    const written = new Map<string, string>()
    const write = (role: string, select: string[] | undefined): string => {
      const may = access.roles.get(role)!
      const key = `${may.bypass} ${may.all ? '' : role} ${select ? JSON.stringify(select) : ''}`
      let json = written.get(key)
      if (json === undefined) {
        const only = may.all && !select ? null : (c: string): boolean => (may.all || may.columns.has(c)) && (!select || select.includes(c) || pk.includes(c))
        const old = oldFor(may.bypass)
        json = this.changeData(
          event,
          only ? columns.filter((c) => only(c.name)) : columns,
          only ? pick(record, Object.keys(record).filter(only)) : record,
          only ? pick(old, Object.keys(old).filter(only)) : old,
          event.errors ?? null
        )
        written.set(key, json)
      }
      return json
    }
    const refuse = (error: string) => {
      let json: string | undefined
      return () => (json ??= this.changeData(event, [], {}, {}, [error]))
    }
    const unauthorized = refuse('Error 401: Unauthorized')
    const noKey = refuse('Error 400: Bad Request, no primary key')

    // Subscribers with the same role and claims share one check.
    const allowed: Audience[] = []
    const toCheck: Audience[] = []
    const audiences = new Map<string, Audience>()
    const toldNothing: Audience = { ctx: { role: '', claims: null }, frames: [] }
    const perChannel = new Map<Channel, Map<string, number[]>>()
    for (const { conn, channel, binding } of subs) {
      const { role } = channel.ctx
      const may = access.roles.get(role)!
      const { filter, select } = binding
      const refused = may.columns.size === 0 ? unauthorized : rls && !may.bypass && event.type !== 'DELETE' && pk.length === 0 ? noKey : null
      // whether a filter matched would tell about columns they may not read
      if (filter && (refused || !filter.conditions.every((c) => may.columns.has(c.column)) || !matches(filter))) continue
      if (filter && event.type === 'DELETE' && !filter.conditions.every((c) => c.column in oldFor(may.bypass))) continue

      // one message per channel, naming all its bindings that match
      let byKind = perChannel.get(channel)
      if (!byKind) perChannel.set(channel, (byKind = new Map()))
      const kind = refused ? '!' : JSON.stringify(select ?? null)
      const ids = byKind.get(kind)
      if (ids) {
        ids.push(binding.id)
        continue
      }
      const frame = { conn, topic: channel.topic, data: refused ?? (() => write(role, select)), ids: [binding.id] }
      byKind.set(kind, frame.ids)
      if (refused) {
        toldNothing.frames.push(frame)
        continue
      }
      const key = audienceKey(channel.ctx)
      let group = audiences.get(key)
      if (!group) {
        audiences.set(key, (group = { ctx: channel.ctx, frames: [] }))
        ;(rls && !may.bypass && event.type !== 'DELETE' ? toCheck : allowed).push(group)
      }
      group.frames.push(frame)
    }

    return { schema: event.schema, name: event.table, key: pick(record, pk), free: [...allowed, toldNothing], users: toCheck }
  }

  private changeData(event: CdcEvent, columns: unknown[], record: Meta, oldRecord: Meta, errors: string[] | null): string {
    return JSON.stringify({
      schema: event.schema,
      table: event.table,
      commit_timestamp: event.commit_timestamp,
      type: event.type,
      columns,
      record,
      old_record: oldRecord,
      errors,
    })
  }

  private async accessTo(event: CdcEvent, subs: Subscription[]): Promise<ChangeTable | null> {
    const roles = [...new Set(subs.map((s) => s.channel.ctx.role))]
    if (!this.db.jsCdc) return this.db.getChangeAccess(event.schema, event.table, roles)
    // the in-memory engine has no rights to check
    const columns = new Set(Object.keys(event.record ?? event.old_record ?? {}))
    return { rls: false, fullOld: true, pk: [], roles: new Map(roles.map((r) => [r, { bypass: true, all: true, columns }])) }
  }

  /** Whether each filter lets a row through; every distinct one is tried once. */
  private async matcher(row: Meta, subs: Subscription[], columns: { name: string; type: string }[]): Promise<(f: RowFilter) => boolean> {
    const types = new Map(columns.map((c) => [c.name, c.type]))
    const filters = new Map<string, RowFilter>()
    for (const { binding } of subs) if (binding.filter) filters.set(binding.filter.text, binding.filter)
    const tests = new Map<string, RegexTest>()
    for (const f of filters.values()) for (const t of regexTests(f, row)) tests.set(JSON.stringify([t.pattern, t.ignoreCase, t.value]), t)
    const fits = tests.size > 0 ? await this.tryPatterns(tests) : new Set<string>()
    const results = new Map<string, boolean>()
    for (const [text, f] of filters) {
      results.set(text, passes(f, row, types, (t) => fits.has(JSON.stringify([t.pattern, t.ignoreCase, t.value]))))
    }
    return (f) => results.get(f.text) === true
  }

  /** Have Postgres try regular expressions. One that breaks, or takes too long, is not tried again. */
  private async tryPatterns(tests: Map<string, RegexTest>): Promise<Set<string>> {
    const ask = (list: [string, RegexTest][]): Promise<string[]> =>
      this.db.engine.transaction(async (tx) => {
        await tx.query(`select set_config('statement_timeout', '250', true)`)
        const res = await tx.query<{ ok: boolean }>(
          `select case when i then v ~* p else v ~ p end as ok
           from unnest($1::text[], $2::text[], $3::bool[]) with ordinality t(v, p, i, n) order by n`,
          [list.map(([, t]) => t.value), list.map(([, t]) => t.pattern), list.map(([, t]) => t.ignoreCase)]
        )
        return list.filter((_, i) => res.rows[i].ok).map(([key]) => key)
      })
    const list = [...tests].filter(([, t]) => !this.badPatterns.has(t.pattern))
    if (list.length === 0) return new Set()
    try {
      return new Set(await ask(list))
    } catch {
      const fits: string[] = []
      for (const test of list) {
        fits.push(
          ...(await ask([test]).catch(() => {
            this.badPatterns.add(test[1].pattern)
            return []
          }))
        )
      }
      return new Set(fits)
    }
  }
}

function pick(row: Meta, columns: string[]): Meta {
  const out: Meta = {}
  for (const c of columns) if (c in row) out[c] = row[c]
  return out
}

/** Seconds to keep a message: null when it asks for none, undefined when what it asks is not valid. */
function ttlOf(persist: unknown): number | null | undefined {
  if (persist === true) return MAX_TTL
  if (!persist) return null
  const ttl = (persist as { ttl?: unknown }).ttl
  return Number.isInteger(ttl) && (ttl as number) >= 1 && (ttl as number) <= MAX_TTL ? (ttl as number) : undefined
}

const TOO_BIG = 'Payload size exceeds tenant limit'
/** The most an HTTP body may hold before it is read at all. */
const MAX_BODY = 8 * 1024 * 1024

/** How big Realtime counts a payload: bytes, or the JSON of it. */
function sizeOf(payload: unknown): number {
  return payload instanceof Uint8Array ? payload.length + 5 : (JSON.stringify(payload) ?? '').length
}

/** What is wrong with one message of a batch, by field, as Realtime says it. */
function problemsOf(entry: unknown): Record<string, string[]> {
  const e = entry as Record<string, unknown>
  const out: Record<string, string[]> = {}
  for (const field of ['topic', 'event'] as const) {
    if (e[field] === undefined || e[field] === null || e[field] === '') out[field] = ["can't be blank"]
    else if (typeof e[field] !== 'string') out[field] = ['is invalid']
  }
  if (e.payload === undefined || e.payload === null) out.payload = ["can't be blank"]
  else if (typeof e.payload !== 'object' || Array.isArray(e.payload)) out.payload = ['is invalid']
  else if (sizeOf(e.payload) > MAX_PAYLOAD) out.payload = [TOO_BIG]
  if (e.private !== undefined && e.private !== null && typeof e.private !== 'boolean' && e.private !== 'true' && e.private !== 'false') out.private = ['is invalid']
  return out
}

/** What `persist` and `persist[ttl]` of a URL ask for, the last one winning: seconds to keep, null for none, undefined when not valid. */
function persistOf(url: URL): number | null | undefined {
  let keep: number | null | undefined = null
  for (const [name, value] of url.searchParams) {
    if (name === 'persist') keep = value === 'true' ? MAX_TTL : value === 'false' ? null : undefined
    else if (name === 'persist[ttl]') keep = /^[+-]?\d+$/.test(value) && Number(value) >= 1 && Number(value) <= MAX_TTL ? Number(value) : undefined
  }
  return keep
}
