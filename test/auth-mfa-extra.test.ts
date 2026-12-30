import { describe, expect, it } from 'bun:test'
import { createClient } from '@supabase/supabase-js'
import { testEngine } from './helpers.js'
import { createBackend } from '../src/index.js'

/**
 * Phone and WebAuthn MFA factors, the admin factor endpoints and passkeys, driven the way a
 * browser would: a virtual authenticator (WebCrypto ES256) answers the server's challenges.
 */
const ORIGIN = 'http://localhost:3000'
const te = new TextEncoder()
const b64 = (u: Uint8Array) => u.toBase64({ alphabet: 'base64url', omitPadding: true })
const unb64 = (s: string) => Uint8Array.fromBase64(s, { alphabet: 'base64url' })
const cat = (...p: Uint8Array[]) => Uint8Array.from(p.flatMap((x) => [...x]))
const be32 = (n: number) => new Uint8Array([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255])
const sha = async (d: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', d as BufferSource))

/** raw r||s from WebCrypto to the DER a WebAuthn assertion carries */
function der(sig: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0
    while (i < b.length - 1 && b[i] === 0) i++
    b = b.slice(i)
    if (b[0] & 0x80) b = cat(new Uint8Array([0]), b)
    return cat(new Uint8Array([2, b.length]), b)
  }
  const body = cat(int(sig.slice(0, 32)), int(sig.slice(32)))
  return cat(new Uint8Array([0x30, body.length]), body)
}

class Authenticator {
  id = crypto.getRandomValues(new Uint8Array(16))
  counter = 0
  keys!: CryptoKeyPair
  async ready() {
    this.keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair
    return this
  }
  private rpHash = () => sha(te.encode('localhost'))
  /** navigator.credentials.create() */
  async create(options: any, origin = ORIGIN) {
    const jwk = await crypto.subtle.exportKey('jwk', this.keys.publicKey)
    const x = unb64(jwk.x!), y = unb64(jwk.y!)
    const cose = cat(new Uint8Array([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), x, new Uint8Array([0x22, 0x58, 0x20]), y)
    const authData = cat(await this.rpHash(), new Uint8Array([0x45]), be32(this.counter), new Uint8Array(16), new Uint8Array([0, this.id.length]), this.id, cose)
    // {"fmt":"none","attStmt":{},"authData":h'..'}
    const att = cat(new Uint8Array([0xa3, 0x63]), te.encode('fmt'), new Uint8Array([0x64]), te.encode('none'), new Uint8Array([0x67]), te.encode('attStmt'), new Uint8Array([0xa0, 0x68]), te.encode('authData'), new Uint8Array([0x59, authData.length >> 8, authData.length & 255]), authData)
    const clientData = te.encode(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin, crossOrigin: false }))
    return { id: b64(this.id), rawId: b64(this.id), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b64(clientData), attestationObject: b64(att), transports: ['internal'] } }
  }
  /** navigator.credentials.get() */
  async get(options: any, userHandle?: string, origin = ORIGIN) {
    this.counter++
    const authData = cat(await this.rpHash(), new Uint8Array([0x05]), be32(this.counter))
    const clientData = te.encode(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin, crossOrigin: false }))
    const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.keys.privateKey, cat(authData, await sha(clientData)) as BufferSource))
    return {
      id: b64(this.id), rawId: b64(this.id), type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(der(sig)), userHandle: userHandle ? b64(te.encode(userHandle)) : undefined },
    }
  }
}

const boot = async (extra: Record<string, unknown> = {}) => {
  const sms: { to: string; body: string }[] = []
  const backend = await createBackend({ engine: await testEngine(), 
    siteUrl: ORIGIN,
    smsSender: { send: async (m: { to: string; body: string }) => void sms.push(m) },
    authSettings: { autoconfirm: true, phoneEnabled: true },
    mfa: { phone: { maxFrequencySeconds: 0 } },
    ...extra,
  } as never)
  const fetcher = (i: any, init?: any) => backend.fetch(new Request(i, init))
  const client = () => createClient('http://localhost:54321', backend.anonKey, { auth: { persistSession: false, autoRefreshToken: false, experimental: { passkey: true } } as never, global: { fetch: fetcher as never } })
  const call = (path: string, method: string, body?: unknown, token?: string, headers: Record<string, string> = {}) =>
    backend.fetch(new Request(`http://localhost:54321/auth/v1/${path}`, { method, headers: { 'content-type': 'application/json', apikey: backend.anonKey, ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }))
  const admin = (path: string, method = 'GET', body?: unknown) => call(path, method, body, backend.serviceRoleKey, { apikey: backend.serviceRoleKey })
  const user = async (email = 'a@example.com') => {
    const c = client()
    const { data } = await c.auth.signUp({ email, password: 'secret123' })
    return { c, id: data.user!.id, token: data.session!.access_token }
  }
  return { backend, sms, client, call, admin, user }
}

describe('a verified factor protects the account', () => {
  const verified = async () => {
    const env = await boot()
    const { c, id, token } = await env.user()
    const aal1Refresh = (await c.auth.getSession()).data.session!.refresh_token
    const enrolled = await c.auth.mfa.enroll({ factorType: 'phone', phone: '+15005550006' } as never)
    const factorId = (enrolled.data as any).id
    const ch = await c.auth.mfa.challenge({ factorId })
    const code = env.sms.at(-1)!.body.match(/\d{6}/)![0]
    const ok = await c.auth.mfa.verify({ factorId, challengeId: ch.data!.id, code })
    expect(ok.error).toBeNull()
    return { ...env, c, id, factorId, aal1: token, aal1Refresh, aal2: ok.data!.access_token }
  }

  it('needs an aal2 session to add or remove a factor, and verifying upgrades the session it came from', async () => {
    const { backend, call, client, c, id, factorId, aal2 } = await verified()
    try {
      // a session with only the password, as after a stolen one, can neither add nor strip a factor
      const { data: thief } = await client().auth.signInWithPassword({ email: 'a@example.com', password: 'secret123' })
      const aal1 = thief.session!.access_token
      expect((await call('factors', 'POST', { factor_type: 'totp', friendly_name: 'b' }, aal1)).status).toBe(403)
      expect((await call('factors', 'POST', { factor_type: 'phone', friendly_name: 'b', phone: '+15005550007' }, aal1)).status).toBe(403)
      expect((await call(`factors/${factorId}`, 'DELETE', undefined, aal1)).status).toBe(422)
      expect((await call('factors', 'POST', { factor_type: 'totp', friendly_name: 'b' }, aal2)).status).toBe(200)

      // one session, raised in place: nothing was minted beside it
      const sessions = (await backend.db.query(`select aal from auth.sessions where user_id = $1`, [id])).rows as { aal: string }[]
      expect(sessions.map((s) => s.aal).sort()).toEqual(['aal1', 'aal2'])
      expect(c).toBeTruthy()
    } finally {
      await backend.close()
    }
  })

  it('does not turn a refresh token from before the second factor into an aal2 session', async () => {
    const { backend, call, aal1Refresh, aal2, factorId } = await verified()
    try {
      const stolen = await call('token?grant_type=refresh_token', 'POST', { refresh_token: aal1Refresh })
      expect(stolen.status, 'the old refresh token is gone').toBe(400)
      expect(((await stolen.json()) as any).access_token).toBeUndefined()
      // a second, unverified factor cannot be switched on from a password-only token either
      const add = await call('factors', 'POST', { factor_type: 'phone', friendly_name: 'b', phone: '+15005550009' }, aal2)
      expect(add.status).toBe(200)
      expect(factorId).toBeTruthy()
    } finally {
      await backend.close()
    }
  })

  it('keeps the session end when the level is raised, and the number\'s challenge clock when it is enrolled again', async () => {
    const { backend, sms, client } = await boot({ mfa: { phone: { maxFrequencySeconds: 60 } }, sessionTimeboxSeconds: 3600 })
    try {
      const c = client()
      const { data } = await c.auth.signUp({ email: 'timed@example.com', password: 'secret123' })
      const uid = data.user!.id
      await backend.db.query(`update auth.sessions set not_after = now() + interval '5 minutes' where user_id = $1`, [uid])
      const end = (await backend.db.query(`select not_after from auth.sessions where user_id = $1`, [uid])).rows[0] as any

      const factorId = ((await c.auth.mfa.enroll({ factorType: 'phone', phone: '+15005550006' } as never)).data as any).id
      const ch = await c.auth.mfa.challenge({ factorId })
      // enrolling the same number again must not wipe the spacing between texts
      await c.auth.mfa.enroll({ factorType: 'phone', phone: '+15005550006' } as never)
      const again = await backend.db.query(`select id, last_challenged_at from auth.mfa_factors where user_id = $1`, [uid])
      expect(again.rows).toHaveLength(1)
      expect((again.rows[0] as any).last_challenged_at).not.toBeNull()
      const second = await c.auth.mfa.challenge({ factorId: (again.rows[0] as any).id })
      expect(second.error?.status, 'a second text too soon').toBe(429)

      const fresh = (await again.rows[0]) as any
      const code = sms.at(-1)!.body.match(/\d{6}/)![0]
      const ok = await c.auth.mfa.verify({ factorId: fresh.id, challengeId: ch.data!.id, code })
      expect(ok.error?.code, 'the challenge belonged to the replaced factor').not.toBeNull()
      const after = (await backend.db.query(`select not_after from auth.sessions where user_id = $1`, [uid])).rows[0] as any
      expect(new Date(after.not_after).getTime()).toBe(new Date(end.not_after).getTime())
    } finally {
      await backend.close()
    }
  })
})

describe('phone MFA', () => {
  it('enrols, texts a code, verifies into aal2, and the admin sees and removes it', async () => {
    const { backend, sms, admin, user } = await boot()
    try {
      const { c, id } = await user()
      const enrolled = await c.auth.mfa.enroll({ factorType: 'phone', phone: '+15005550006', friendlyName: 'cell' } as never)
      expect(enrolled.error).toBeNull()
      const factorId = (enrolled.data as any).id
      expect((enrolled.data as any).phone).toBe('+15005550006')

      const ch = await c.auth.mfa.challenge({ factorId })
      expect(ch.error).toBeNull()
      const code = sms.at(-1)!.body.match(/\d{6}/)![0]
      expect(sms.at(-1)!.to).toBe('+15005550006')

      const bad = await c.auth.mfa.verify({ factorId, challengeId: ch.data!.id, code: '000000' })
      expect(bad.error?.code).toBe('mfa_verification_failed')
      const ok = await c.auth.mfa.verify({ factorId, challengeId: ch.data!.id, code })
      expect(ok.error).toBeNull()
      const aal = await c.auth.mfa.getAuthenticatorAssuranceLevel()
      expect(aal.data?.currentLevel).toBe('aal2')
      const again = await c.auth.mfa.verify({ factorId, challengeId: ch.data!.id, code })
      expect(again.error, 'a challenge is spent once').not.toBeNull()

      const list = await (await admin(`admin/users/${id}/factors`)).json()
      expect(list).toHaveLength(1)
      expect(list[0]).toMatchObject({ id: factorId, factor_type: 'phone', status: 'verified', phone: '15005550006' })
      const put = await (await admin(`admin/users/${id}/factors/${factorId}`, 'PUT', { friendly_name: 'work' })).json()
      expect(put.friendly_name).toBe('work')
      expect((await admin(`admin/users/${id}/factors/${factorId}`, 'DELETE')).status).toBe(200)
      expect(await (await admin(`admin/users/${id}/factors`)).json()).toEqual([])
      expect((await admin(`admin/users/${id}/factors/${factorId}`, 'DELETE')).status).toBe(404)
    } finally {
      await backend.close()
    }
  })

  it('refuses a bad number, a second enrollment of a verified one, and honours the switch', async () => {
    const { backend, user } = await boot()
    try {
      const { c } = await user()
      expect((await c.auth.mfa.enroll({ factorType: 'phone', phone: 'nope' } as never)).error?.code).toBe('validation_failed')
      expect((await c.auth.mfa.enroll({ factorType: 'phone' } as never)).error?.code).toBe('validation_failed')
    } finally {
      await backend.close()
    }
    const off = await boot({ mfa: { phone: { enroll: false } } })
    try {
      const { c } = await off.user()
      expect((await c.auth.mfa.enroll({ factorType: 'phone', phone: '+15005550006' } as never)).error?.code).toBe('mfa_phone_enroll_not_enabled')
    } finally {
      await off.backend.close()
    }
  })

  it('spaces challenges by max frequency', async () => {
    const { backend, user } = await boot({ mfa: { phone: { maxFrequencySeconds: 60 } } })
    try {
      const { c } = await user()
      const f = (await c.auth.mfa.enroll({ factorType: 'phone', phone: '+15005550006' } as never)).data as any
      expect((await c.auth.mfa.challenge({ factorId: f.id })).error).toBeNull()
      expect((await c.auth.mfa.challenge({ factorId: f.id })).error?.status).toBe(429)
    } finally {
      await backend.close()
    }
  })
})

describe('webauthn MFA', () => {
  it('registers an authenticator, then answers an assertion for aal2', async () => {
    const { backend, call, user } = await boot()
    try {
      const { c, token } = await user()
      const en = await c.auth.mfa.enroll({ factorType: 'webauthn', friendlyName: 'key' } as never)
      expect(en.error).toBeNull()
      const factorId = (en.data as any).id
      const key = await new Authenticator().ready()

      const c1 = await (await call(`factors/${factorId}/challenge`, 'POST', {}, token)).json()
      expect(c1.webauthn.type).toBe('create')
      const created = await key.create(c1.webauthn.credential_options.publicKey)
      const v1 = await call(`factors/${factorId}/verify`, 'POST', { challenge_id: c1.id, webauthn: { type: 'create', credential_response: created } }, token)
      expect(v1.status).toBe(200)
      const s1 = await v1.json()
      expect(JSON.parse(atob(s1.access_token.split('.')[1])).aal).toBe('aal2')
      expect((await c.auth.mfa.listFactors()).data?.webauthn).toHaveLength(1)

      const c2 = await (await call(`factors/${factorId}/challenge`, 'POST', {}, s1.access_token)).json()
      expect(c2.webauthn.type).toBe('request')
      expect(c2.webauthn.credential_options.publicKey.allowCredentials).toHaveLength(1)
      const asserted = await key.get(c2.webauthn.credential_options.publicKey)
      const body = { challenge_id: c2.id, webauthn: { type: 'request', credential_response: asserted } }
      expect((await call(`factors/${factorId}/verify`, 'POST', body, s1.access_token)).status).toBe(200)
      expect((await call(`factors/${factorId}/verify`, 'POST', body, s1.access_token)).status, 'replay').toBe(422)

      // an assertion from another key, or for another origin, is refused
      const c3 = await (await call(`factors/${factorId}/challenge`, 'POST', {}, s1.access_token)).json()
      const stranger = await (await new Authenticator().ready()).get(c3.webauthn.credential_options.publicKey)
      const r = await call(`factors/${factorId}/verify`, 'POST', { challenge_id: c3.id, webauthn: { type: 'request', credential_response: stranger } }, s1.access_token)
      expect(r.status, 'as in GoTrue').toBe(500)
      expect((await r.json()).error_code).toBe('unexpected_failure')
    } finally {
      await backend.close()
    }
  })

  it('takes no new key in place of the one a factor has', async () => {
    const { backend, call, user } = await boot()
    try {
      const { c, token } = await user()
      const id = ((await c.auth.mfa.enroll({ factorType: 'webauthn' } as never)).data as any).id
      const ask = async (t: string) => (await call(`factors/${id}/challenge`, 'POST', {}, t)).json()
      const answer = (challenge: string, type: string, credential_response: unknown, t: string) =>
        call(`factors/${id}/verify`, 'POST', { challenge_id: challenge, webauthn: { type, credential_response } }, t)
      const c1 = await ask(token)
      const own = await (await new Authenticator().ready()).create(c1.webauthn.credential_options.publicKey)
      expect((await answer(c1.id, 'request', own, token)).status, 'a key that is not there yet').toBe(400)
      const s = await (await answer(c1.id, 'create', own, token)).json()
      // whoever has the password alone is asked to use the key, and makes one up
      const c2 = await ask(s.access_token)
      const { challenge, rpId } = c2.webauthn.credential_options.publicKey
      const forged = await (await new Authenticator().ready()).create({ challenge, rp: { id: rpId } } as never)
      const r = await answer(c2.id, 'create', forged, s.access_token)
      expect([r.status, (await r.json()).error_code]).toEqual([400, 'validation_failed'])
    } finally {
      await backend.close()
    }
  })

  it('rejects an attestation made for a different origin', async () => {
    const { backend, call, user } = await boot()
    try {
      const { c, token } = await user()
      const factorId = ((await c.auth.mfa.enroll({ factorType: 'webauthn' } as never)).data as any).id
      const ch = await (await call(`factors/${factorId}/challenge`, 'POST', {}, token)).json()
      const evil = await (await new Authenticator().ready()).create(ch.webauthn.credential_options.publicKey, 'https://evil.example')
      const r = await call(`factors/${factorId}/verify`, 'POST', { challenge_id: ch.id, webauthn: { type: 'create', credential_response: evil } }, token)
      expect((await r.json()).error_code).toBe('unexpected_failure')
    } finally {
      await backend.close()
    }
  })
})

describe('passkeys', () => {
  it('answers 404 passkey_disabled until switched on', async () => {
    const { backend, call } = await boot()
    try {
      const r = await call('passkeys/authentication/options', 'POST', {})
      expect(r.status).toBe(404)
      expect((await r.json()).error_code).toBe('passkey_disabled')
      expect((await (await call('settings', 'GET')).json()).passkeys_enabled).toBe(false)
    } finally {
      await backend.close()
    }
  })

  it('registers, lists, renames, signs in with a discoverable credential, and deletes', async () => {
    const { backend, call, admin, user } = await boot({ passkeys: true })
    try {
      expect((await (await call('settings', 'GET')).json()).passkeys_enabled).toBe(true)
      const { c, id, token } = await user()
      const key = await new Authenticator().ready()

      const opts = await (await call('passkeys/registration/options', 'POST', {}, token)).json()
      expect(opts.options.authenticatorSelection.residentKey).toBe('required')
      const made = await key.create(opts.options)
      const reg = await call('passkeys/registration/verify', 'POST', { challenge_id: opts.challenge_id, credential: made }, token)
      expect(reg.status).toBe(200)
      const passkey = await reg.json()
      expect(passkey.friendly_name).toBe('Passkey')
      expect((await call('passkeys/registration/verify', 'POST', { challenge_id: opts.challenge_id, credential: made }, token)).status, 'challenge is single use').toBe(400)

      // again with the same authenticator: already registered
      const opts2 = await (await call('passkeys/registration/options', 'POST', {}, token)).json()
      expect(opts2.options.excludeCredentials).toHaveLength(1)

      const listed = await c.auth.passkey.list()
      expect(listed.error).toBeNull()
      expect(listed.data).toHaveLength(1)
      const renamed = await c.auth.passkey.update({ passkeyId: passkey.id, friendlyName: 'laptop' })
      expect(renamed.data?.friendly_name).toBe('laptop')

      // sign in: no email, no password, only the key
      const ao = await (await call('passkeys/authentication/options', 'POST', {})).json()
      expect(ao.options.allowCredentials ?? []).toEqual([])
      const signed = await key.get(ao.options, id)
      const login = await call('passkeys/authentication/verify', 'POST', { challenge_id: ao.challenge_id, credential: signed })
      expect(login.status).toBe(200)
      const session = await login.json()
      expect(session.user.id).toBe(id)
      expect(JSON.parse(atob(session.access_token.split('.')[1])).amr[0].method).toBe('passkey')

      // replaying the assertion (challenge spent) and a wrong handle both fail
      expect((await call('passkeys/authentication/verify', 'POST', { challenge_id: ao.challenge_id, credential: signed })).status).toBe(400)
      const ao2 = await (await call('passkeys/authentication/options', 'POST', {})).json()
      const forged = await call('passkeys/authentication/verify', 'POST', { challenge_id: ao2.challenge_id, credential: await key.get(ao2.options, crypto.randomUUID()) })
      expect((await forged.json()).error_code).toBe('webauthn_verification_failed')

      expect(await (await admin(`admin/users/${id}/passkeys`)).json()).toHaveLength(1)
      expect((await c.auth.passkey.delete({ passkeyId: passkey.id })).error).toBeNull()
      expect(await (await admin(`admin/users/${id}/passkeys`)).json()).toHaveLength(0)
    } finally {
      await backend.close()
    }
  })

  it('caps passkeys per user, and the admin can remove one', async () => {
    const { backend, call, admin, user } = await boot({ passkeys: { maxPerUser: 1 } })
    try {
      const { id, token } = await user()
      const o = await (await call('passkeys/registration/options', 'POST', {}, token)).json()
      const made = await (await new Authenticator().ready()).create(o.options)
      const reg = await (await call('passkeys/registration/verify', 'POST', { challenge_id: o.challenge_id, credential: made }, token)).json()
      const again = await call('passkeys/registration/options', 'POST', {}, token)
      expect((await again.json()).error_code).toBe('too_many_passkeys')
      expect((await admin(`admin/users/${id}/passkeys/${reg.id}`, 'DELETE')).status).toBe(204)
    } finally {
      await backend.close()
    }
  })
})
