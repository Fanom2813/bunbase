/** How messages look on the socket: Phoenix serializers 1.0.0 (JSON objects) and 2.0.0 (JSON arrays, and binary broadcasts). */

/** A decoded Phoenix channel message. */
export interface PhoenixMessage {
  /** channel topic the message targets */
  topic: string
  /** Phoenix event name, e.g. phx_join, heartbeat, broadcast, presence */
  event: string
  payload: Record<string, unknown>
  /** client message ref, echoed on the phx_reply; null for server-initiated pushes */
  ref: string | null
  /** ref of the join that owns this message */
  join_ref?: string | null
}

export type Wire = 'object' | 'array'
export const WIRES: Wire[] = ['object', 'array']

/** A message as one kind of client reads it; null when that kind can't. */
export type Frames = (wire: Wire) => string | Uint8Array | null

export function encode(wire: Wire, msg: PhoenixMessage): string {
  return wire === 'array'
    ? JSON.stringify([msg.join_ref ?? null, msg.ref ?? null, msg.topic, msg.event, msg.payload])
    : JSON.stringify(msg)
}

/** Each kind written once, and only if someone needs it. */
export function framesOf(msg: PhoenixMessage): Frames {
  const done: Partial<Record<Wire, string>> = {}
  return (wire) => (done[wire] ??= encode(wire, msg))
}

/** @returns null for anything that is not a message */
export function decode(data: string): PhoenixMessage | null {
  let m: unknown
  try {
    m = JSON.parse(data)
  } catch {
    return null
  }
  if (Array.isArray(m)) m = { join_ref: m[0], ref: m[1], topic: m[2], event: m[3], payload: m[4] }
  const msg = m as PhoenixMessage | null
  if (typeof msg?.topic !== 'string' || typeof msg.event !== 'string') return null
  if (typeof msg.payload !== 'object' || msg.payload === null) msg.payload = {}
  return msg
}

/** A postgres_changes message as {@link encode} would write it, around `data` that is JSON already. */
export function changeFrame(wire: Wire, topic: string, ids: number[], data: string): string {
  const payload = `{"ids":[${ids.join()}],"data":${data}}`
  return wire === 'array'
    ? `[null,null,${JSON.stringify(topic)},"postgres_changes",${payload}]`
    : `{"topic":${JSON.stringify(topic)},"event":"postgres_changes","payload":${payload},"ref":null}`
}

const PUSH = 3
const DELIVERY = 4
const JSON_PAYLOAD = 1

/** A broadcast that came as bytes. */
export interface BinaryPush {
  topic: string
  event: string
  ref: string | null
  joinRef: string | null
  meta: Record<string, unknown>
  /** whether the bytes are JSON text */
  json: boolean
  payload: Uint8Array
}

const text = new TextDecoder()
const bytes = new TextEncoder()

/**
 * Kind 3, client to server:
 * [3, joinRefLen, refLen, topicLen, eventLen, metaLen, encoding, joinRef, ref, topic, event, meta, payload]
 */
export function decodeBinary(data: Uint8Array): BinaryPush | null {
  if (data.length < 7 || data[0] !== PUSH) return null
  let at = 7
  const read = (len: number): string => text.decode(data.subarray(at, (at += len)))
  const joinRef = read(data[1])
  const ref = read(data[2])
  const topic = read(data[3])
  const event = read(data[4])
  const meta = read(data[5])
  if (at > data.length) return null
  let parsed: unknown = {}
  try {
    if (meta) parsed = JSON.parse(meta)
  } catch {
    return null
  }
  return {
    topic,
    event,
    ref: ref || null,
    joinRef: joinRef || null,
    meta: (parsed ?? {}) as Record<string, unknown>,
    json: data[6] === JSON_PAYLOAD,
    payload: data.subarray(at),
  }
}

/**
 * A broadcast whose payload is bytes already. Clients of 2.0.0 get those very bytes:
 * [4, topicLen, eventLen, metaLen, encoding, topic, event, meta, payload].
 * Those of 1.0.0 get JSON as text, and nothing when it is binary, which they can't read.
 */
export function bytesFrames(topic: string, event: string, payload: Uint8Array, json: boolean, meta?: Record<string, unknown>): Frames {
  let binary: Uint8Array | undefined
  let object: string | undefined
  return (wire) => {
    if (wire === 'object') {
      if (!json) return null
      return (object ??= encode(wire, {
        topic,
        event: 'broadcast',
        payload: { type: 'broadcast', event, payload: JSON.parse(text.decode(payload)), ...(meta ? { meta } : {}) },
        ref: null,
      }))
    }
    if (binary) return binary
    const head = [topic, event, meta ? JSON.stringify(meta) : ''].map((s) => bytes.encode(s))
    // a length has one byte; a topic from HTTP or SQL may not fit
    if (head.some((h) => h.length > 255)) return null
    binary = new Uint8Array(5 + head[0].length + head[1].length + head[2].length + payload.length)
    binary.set([DELIVERY, head[0].length, head[1].length, head[2].length, json ? JSON_PAYLOAD : 0])
    let at = 5
    for (const part of [...head, payload]) {
      binary.set(part, at)
      at += part.length
    }
    return binary
  }
}

/** Whether bytes are JSON text; others may be listening whose client would choke on anything else. */
export function isJson(payload: Uint8Array): boolean {
  try {
    JSON.parse(text.decode(payload))
    return true
  } catch {
    return false
  }
}
