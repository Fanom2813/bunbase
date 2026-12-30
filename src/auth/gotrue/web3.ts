/** Signing in with a wallet: a message it signed (EIP-4361 for Ethereum, its likeness for Solana) says who and where. */
import { ed25519 } from '@noble/curves/ed25519.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { keccak_256 } from '@noble/hashes/sha3.js'
import type { Call } from './api.js'
import { badRequest, HttpError, json, OAuthError, unprocessable } from './errors.js'
import { accountFor, askBeforeCreating } from './external.js'
import { afterUserCreated } from './hooks.js'
import { tokenJson } from './json.js'
import type { Profile } from './oidc.js'
import { startSession } from './tokens.js'

type Chain = 'ethereum' | 'solana'
interface Message {
  domain: string
  address: string
  statement: string
  uri: string
  chainId: string
  issuedAt: number
  expires?: number
  notBefore?: number
}

const CHAINS = {
  ethereum: { name: 'Ethereum', by: 'siwe', address: /^0x[a-fA-F0-9]{40}$/, wrongAddress: 'wallet address is not a valid Ethereum address', network: (v: string) => /^\+?\d+$/.test(v) && Number(v) > 0 },
  solana: { name: 'Solana', by: 'siws', address: /^[a-zA-Z0-9]{32,44}$/, wrongAddress: 'wallet address is not in base58 format', network: (v: string) => v === '' || /^solana:(main|dev|test|local)net$/.test(v) },
} as const
const DOMAIN = /^(localhost|(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,})(?::\d{1,5})?$/
const RFC3339 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d([.,]\d+)?(Z|[+-]\d\d:\d\d)$/
/** (an absolute address or a path, as Go's `ParseRequestURI` has it) */
const isUri = (s: string): boolean => s.startsWith('/') || (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s) && URL.canParse(s))

/** @throws what is wrong with the message */
export function parseMessage(raw: string, chain: Chain): Message {
  const { name, by, address: isAddress, wrongAddress, network } = CHAINS[chain]
  const fault = (message: string) => new Error(`${by}: ${message}`)
  const lines = raw.split('\n')
  if (lines.length < 6) throw fault('message needs at least 6 lines')
  const suffix = ` wants you to sign in with your ${name} account:`
  if (!lines[0].endsWith(suffix)) throw fault(`message first line does not end in "${suffix}"`)
  const domain = lines[0].slice(0, -suffix.length).trim()
  if (!DOMAIN.test(domain)) throw fault('domain in first line of message is not valid')
  const address = lines[1].trim()
  if (!isAddress.test(address)) throw fault(wrongAddress)
  if (lines[2] !== '') throw fault('third line must be empty')
  const stated = lines[3] !== '' && lines[4] === ''
  const m: Message = { domain, address, statement: stated ? lines[3] : '', uri: '', chainId: '', issuedAt: NaN }
  const time = (v: string, what: string): number => {
    const at = RFC3339.test(v) ? Date.parse(v) : NaN
    if (Number.isNaN(at)) throw fault(`${what} is not a valid ISO8601 timestamp`)
    return at
  }
  let version = ''
  let resources = -1
  for (let i = stated ? 5 : 3; i < lines.length; i++) {
    const line = lines[i].trim()
    if (resources >= 0 && line.startsWith('- ')) {
      if (!isUri(line.slice(2).trim())) throw fault(`Resource at position ${resources} has invalid URI`)
      resources++
      continue
    }
    resources = -1
    if (line === 'Resources:') resources = 0
    if (line === '' || resources === 0) continue
    const colon = line.indexOf(':')
    if (colon < 0) throw fault(`encountered unparsable line at index ${i}`)
    const value = line.slice(colon + 1).trim()
    switch (line.slice(0, colon)) {
      case 'URI':
        if (!isUri(value)) throw fault('URI is not valid')
        m.uri = value
        break
      case 'Version': version = value; break
      case 'Chain ID':
        if (!network(value)) throw fault('Chain ID is not valid')
        m.chainId = value
        break
      case 'Issued At': m.issuedAt = time(value, 'Issued At'); break
      case 'Expiration Time': m.expires = time(value, 'Expiration Time'); break
      case 'Not Before': m.notBefore = time(value, 'Not Before'); break
    }
  }
  if (version !== '1') throw fault(`Version value is not supported, expected 1 got ${JSON.stringify(version)}`)
  if (Number.isNaN(m.issuedAt)) throw fault('Issued At is not specified')
  if (!m.uri) throw fault('URI is not specified')
  if (m.expires !== undefined && m.issuedAt > m.expires) throw fault('Issued At is after Expiration Time')
  if (m.expires !== undefined && m.notBefore !== undefined && m.notBefore > m.expires) throw fault('Not Before is after Expiration Time')
  return m
}

// ── signatures ──
function signedByEthereum(message: string, signature: string, address: string): boolean {
  try {
    if (!signature.startsWith('0x')) return false
    const sig = Uint8Array.fromHex(signature.slice(2))
    const recovery = sig[64] >= 27 ? sig[64] - 27 : sig[64]
    if (sig.length !== 65 || recovery > 1) return false
    const text = Buffer.from(message)
    const hash = keccak_256(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${text.length}`), text]))
    const key = secp256k1.Point.fromBytes(secp256k1.recoverPublicKey(Uint8Array.of(recovery, ...sig.subarray(0, 64)), hash, { prehash: false })).toBytes(false)
    return keccak_256(key.subarray(1)).subarray(12).toHex() === address.slice(2).toLowerCase()
  } catch {
    return false
  }
}
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function base58(s: string): Buffer | null {
  let n = 0n
  for (const c of s) {
    const digit = BASE58.indexOf(c)
    if (digit < 0) return null
    n = n * 58n + BigInt(digit)
  }
  const hex = n ? n.toString(16) : ''
  return Buffer.concat([Buffer.alloc(/^1*/.exec(s)![0].length), Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex')])
}
function signedBySolana(m: Message, message: string, signature: Uint8Array): boolean {
  const key = base58(m.address)
  const raw = Buffer.from(message)
  if (key?.length !== 32 || signature.length !== 64) return false
  try {
    if (ed25519.verify(signature, raw, key)) return true
    // hardware wallets sign it inside an envelope (docs.anza.xyz/proposals/off-chain-message-signing)
    const domain = Buffer.alloc(32)
    domain.write(m.domain)
    const length = Buffer.alloc(2)
    length.writeUInt16LE(raw.length)
    return ed25519.verify(signature, Buffer.concat([Buffer.of(0xff), Buffer.from('solana offchain'), Buffer.of(0), domain, Buffer.of(0, 1), key, length, raw]), key)
  } catch {
    return false
  }
}

// ── the grant ──
const invalid = (message: string) => badRequest('validation_failed', message)
export async function web3Grant(k: Call): Promise<Response> {
  const { web3 } = k.c.external
  if (!web3.solana && !web3.ethereum) throw unprocessable('web3_provider_disabled', 'Web3 provider is disabled')
  const p = await k.body({ message: 'string', signature: 'string', chain: 'string' })
  const { chain } = p
  if (chain !== 'solana' && chain !== 'ethereum') throw badRequest('web3_unsupported_chain', 'Unsupported chain')
  const { name } = CHAINS[chain]
  if (!web3[chain]) throw unprocessable('web3_provider_disabled', `${name} Web3 provider is disabled`)
  const size = Buffer.byteLength(p.message)
  if (size < 64) throw invalid('message is too short')
  if (size > 20 * 1024) throw invalid('message must not exceed 20KB')
  const plain = p.signature.replace(/=+$/, '')
  if (chain === 'ethereum') {
    if (p.signature.replace(/^0x/, '').length !== 130) throw invalid('signature must be 65 bytes long, encoded as a 130 character-long hexadecimal string')
  } else {
    if (p.signature.length !== 86 && p.signature.length !== 88) throw invalid('signature must be 64 bytes encoded as base64 with or without padding')
    if (!/^[A-Za-z0-9+/_-]*$/.test(plain)) throw invalid('signature does not contain valid base64 characters')
  }
  let m: Message
  try {
    m = parseMessage(p.message, chain)
  } catch (e) {
    throw invalid((e as Error).message)
  }
  const refuse = (message: string) => new OAuthError('invalid_grant', message)
  if (!(chain === 'ethereum' ? signedByEthereum(p.message, p.signature, m.address) : signedBySolana(m, p.message, Buffer.from(plain, 'base64')))) throw refuse('Signature does not match address in message')
  // (as written: a default port that was spelled out is part of what was signed)
  const [, scheme = '', host = ''] = /^([^:/]*):\/\/(?:[^/?#]*@)?([^/?#]*)/.exec(m.uri) ?? []
  const local = host.replace(/:\d*$/, '') === 'localhost'
  if (scheme.toLowerCase() !== 'https' && !local) throw refuse(`Signed ${name} message is using URI which does not use HTTPS`)
  if (!k.redirectAllowed(m.uri)) throw refuse(`Signed ${name} message is using URI which is not allowed on this server, message was signed for another app`)
  // (GoTrue lets any domain pass with a localhost address, which a project may still allow: a message made on another site would do)
  if ((k.c.strict && host !== m.domain) || (!local && (host !== m.domain || !k.redirectAllowed(`https://${m.domain}/`)))) throw refuse(`Signed ${name} message is using a Domain that does not match the one in URI which is not allowed on this server`)
  const now = k.now().getTime()
  const window = web3.maximumValidity * 1000
  if (m.notBefore !== undefined && now < m.notBefore) throw refuse(`Signed ${name} message becomes valid in the future`)
  if (m.expires !== undefined && now > m.expires) throw refuse(`Signed ${name} message is expired`)
  if (now > m.issuedAt + window) throw refuse(`${name} message was issued too long ago`)
  if (now < m.issuedAt - window) throw refuse(`${name} message was issued too far in the future`)

  const about = { address: m.address, chain, network: m.chainId, domain: m.domain }
  const profile: Profile = { emails: [], claims: { sub: `web3:${chain}:${m.address}`, custom_claims: { ...about, statement: m.statement }, email_verified: false, phone_verified: false } }
  await askBeforeCreating(k, profile, 'web3', true)
  let created = false
  const t = await k
    .transaction(async (tx) => {
      const account = await accountFor(k, tx, profile, 'web3', true)
      created = account.created
      await k.audit(tx, account.u, 'login', { provider: 'web3', ...about, uri: m.uri })
      return startSession(k, tx, account.u, 'web3')
    })
    .catch((e: unknown) => {
      if (e instanceof HttpError) throw e
      console.error('[bunbase] auth: wallet sign-in failed:', e)
      throw new OAuthError('server_error', 'Internal Server Error')
    })
  if (created) await afterUserCreated(k, t.user)
  return json(200, tokenJson(t), k.headers)
}
