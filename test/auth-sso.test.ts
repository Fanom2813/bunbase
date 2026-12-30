import 'reflect-metadata'
import { describe, expect, it } from 'bun:test'
import { createClient } from '@supabase/supabase-js'
import { X509CertificateGenerator } from '@peculiar/x509'
import { SignedXml } from 'xml-crypto'
import { inflateRawSync } from 'node:zlib'
import { encrypt as xmlEncrypt } from 'xml-encryption'
import { decodeJwt } from '../src/jwt.js'
import { testEngine } from './helpers.js'
import { createBackend } from '../src/index.js'

/**
 * SAML single sign-on, driven end to end: a throwaway identity provider (a key, a self-signed certificate
 * and a signer, all from libraries) answers the AuthnRequest bunbase sends, and bunbase takes the signed
 * response through node-saml. supabase-js is the client wherever it can be.
 */
const IDP = 'https://idp.example.com/metadata'
const SSO_URL = 'https://idp.example.com/sso'
const SITE = 'http://localhost:3000'

const idp = await (async () => {
  const keys = (await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ['sign', 'verify'])) as CryptoKeyPair
  const cert = await X509CertificateGenerator.createSelfSigned({
    serialNumber: '01',
    name: 'CN=idp.example.com',
    notBefore: new Date(Date.now() - 86_400_000),
    notAfter: new Date(Date.now() + 86_400_000 * 365),
    signingAlgorithm: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    keys,
  })
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', keys.privateKey)).toString('base64')
  const privateKey = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g)!.join('\n')}\n-----END PRIVATE KEY-----\n`
  const der = cert.toString('base64')
  return { privateKey, der, pem: `-----BEGIN CERTIFICATE-----\n${der.match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n` }
})()

const metadataXml = (entityId = IDP) =>
  `<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${entityId}"><IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">` +
  `<KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>${idp.der}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></KeyDescriptor>` +
  `<SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${SSO_URL}"/></IDPSSODescriptor></EntityDescriptor>`

let n = 0
/** Swap the (signed) assertion for an EncryptedAssertion addressed to the SP certificate. */
async function encryptAssertion(xml: string, certPem: string): Promise<string> {
  const m = /<saml:Assertion[\s\S]*<\/saml:Assertion>/.exec(xml)![0]
  const out = await new Promise<string>((resolve, reject) => xmlEncrypt(m, { rsa_pub: Buffer.from(certPem), pem: Buffer.from(certPem), encryptionAlgorithm: 'http://www.w3.org/2001/04/xmlenc#aes256-cbc', keyEncryptionAlgorithm: 'http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p' }, (err: Error | null, res: string) => (err ? reject(err) : resolve(res))))
  return xml.replace(m, `<saml:EncryptedAssertion>${out}</saml:EncryptedAssertion>`)
}
/** A signed SAML response for `email`, as the IdP would post it. `inResponseTo` is absent for an IdP-initiated login. */
async function samlResponse(o: { acs: string; audience: string; email: string; nameId?: string; inResponseTo?: string; extra?: string; sign?: boolean; sessionEnd?: Date; encryptTo?: string }): Promise<string> {
  const now = new Date()
  const iso = (d: Date) => d.toISOString()
  const later = iso(new Date(now.getTime() + 300_000))
  const irt = o.inResponseTo ? ` InResponseTo="${o.inResponseTo}"` : ''
  const id = `_a${++n}${crypto.randomUUID().slice(0, 8)}`
  const assertion =
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" Version="2.0" IssueInstant="${iso(now)}"><saml:Issuer>${IDP}</saml:Issuer>` +
    `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:persistent">${o.nameId ?? 'idp-user-1'}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${later}" Recipient="${o.acs}"${irt}/></saml:SubjectConfirmation></saml:Subject>` +
    `<saml:Conditions NotBefore="${iso(new Date(now.getTime() - 60_000))}" NotOnOrAfter="${later}"><saml:AudienceRestriction><saml:Audience>${o.audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
    `<saml:AuthnStatement AuthnInstant="${iso(now)}" SessionIndex="_s1"${o.sessionEnd ? ` SessionNotOnOrAfter="${iso(o.sessionEnd)}"` : ''}><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
    `<saml:AttributeStatement><saml:Attribute Name="mail"><saml:AttributeValue>${o.email}</saml:AttributeValue></saml:Attribute>` +
    `<saml:Attribute Name="displayName" FriendlyName="name"><saml:AttributeValue>Ada Corp</saml:AttributeValue></saml:Attribute>${o.extra ?? ''}</saml:AttributeStatement></saml:Assertion>`
  const response =
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${id}" Version="2.0" IssueInstant="${iso(now)}" Destination="${o.acs}"${irt}>` +
    `<saml:Issuer>${IDP}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${assertion}</samlp:Response>`
  if (o.sign === false) return response
  const finish = async (xml: string) => (o.encryptTo ? encryptAssertion(xml, o.encryptTo) : xml)
  const sig = new SignedXml({
    privateKey: idp.privateKey,
    publicCert: idp.pem,
    signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
    canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
  })
  sig.addReference({
    xpath: `//*[local-name(.)='Assertion']`,
    transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'],
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
  })
  sig.computeSignature(response, { location: { reference: `//*[local-name(.)='Assertion']/*[local-name(.)='Issuer']`, action: 'after' } })
  return finish(sig.getSignedXml())
}

const boot = async (settings: Record<string, unknown> = {}, saml: Record<string, unknown> = {}, oauthFetch?: (url: unknown, init?: RequestInit) => Promise<Response>) => {
  const backend = await createBackend({ engine: await testEngine(),  siteUrl: SITE, uriAllowList: [`${SITE}/**`], ...(oauthFetch ? { oauthFetch: oauthFetch as typeof fetch } : {}), saml: { enabled: true, ...saml }, authSettings: { autoconfirm: true, ...settings } })
  const fetch = (i: any, init?: RequestInit) => backend.fetch(new Request(i, init))
  const client = (flowType: 'implicit' | 'pkce' = 'implicit') =>
    createClient('http://localhost:54321', backend.anonKey, { auth: { persistSession: false, autoRefreshToken: false, flowType }, global: { fetch } })
  const admin = (path: string, method = 'GET', body?: unknown) =>
    backend.fetch(
      new Request(`http://localhost:54321/auth/v1/${path}`, {
        method,
        headers: { 'content-type': 'application/json', apikey: backend.serviceRoleKey, authorization: `Bearer ${backend.serviceRoleKey}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    )
  const meta = await (await backend.fetch(new Request('http://localhost:54321/auth/v1/sso/saml/metadata', { headers: { apikey: backend.anonKey } }))).text()
  const acs = /AssertionConsumerService[^>]*Location="([^"]+)"/.exec(meta)![1]
  const audience = /entityID="([^"]+)"/.exec(meta)![1]
  const post = (url: string, fields: Record<string, string>) =>
    backend.fetch(new Request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) }))
  /** Start a login at the SP and answer the AuthnRequest it sent. */
  const login = async (c: ReturnType<typeof client>, opts: { email?: string; nameId?: string; domain?: string; sessionEnd?: Date; encryptTo?: string } = {}) => {
    const { data, error } = await c.auth.signInWithSSO({ domain: opts.domain ?? 'corp.example.com', options: { redirectTo: `${SITE}/done` } })
    expect(error).toBeNull()
    const u = new URL(data!.url)
    expect(`${u.origin}${u.pathname}`).toBe(SSO_URL)
    const requestId = /ID="([^"]+)"/.exec(inflateRawSync(Buffer.from(u.searchParams.get('SAMLRequest')!, 'base64')).toString())![1]
    const relay = u.searchParams.get('RelayState')!
    const response = Buffer.from(await samlResponse({ acs, audience, email: opts.email ?? 'ada@corp.example.com', nameId: opts.nameId, inResponseTo: requestId, sessionEnd: opts.sessionEnd, encryptTo: opts.encryptTo })).toString('base64')
    return { relay, response, send: (r = response) => post(acs, { SAMLResponse: r, RelayState: relay }) }
  }
  const create = async (extra: Record<string, unknown> = {}) => {
    const res = await admin('admin/sso/providers', 'POST', { type: 'saml', metadata_xml: metadataXml(), domains: ['corp.example.com'], ...extra })
    return { res, body: (await res.clone().json()) as any }
  }
  return { backend, client, admin, acs, audience, post, login, create }
}

const fragment = (res: Response) => new URLSearchParams(new URL(res.headers.get('location')!).hash.slice(1))

describe('SAML single sso', () => {
  it('decrypts encrypted assertions only when allowed, and advertises the encryption key', async () => {
    const on = await boot({}, { allowEncryptedAssertions: true, privateKey: idp.privateKey, certificate: idp.pem })
    try {
      await on.create()
      const meta = await (await on.backend.fetch(new Request('http://localhost:54321/auth/v1/sso/saml/metadata', { headers: { apikey: on.backend.anonKey } }))).text()
      expect(meta).toContain('use="encryption"')
      const res = await (await on.login(on.client(), { encryptTo: idp.pem })).send()
      expect(res.status).toBe(302)
      expect(fragment(res).get('access_token')).toBeTruthy()
    } finally {
      await on.backend.close()
    }
    const off = await boot({}, { privateKey: idp.privateKey, certificate: idp.pem })
    try {
      await off.create()
      expect(await (await off.backend.fetch(new Request('http://localhost:54321/auth/v1/sso/saml/metadata', { headers: { apikey: off.backend.anonKey } }))).text()).not.toContain('use="encryption"')
      const res = await (await off.login(off.client(), { encryptTo: idp.pem })).send()
      expect(fragment(res).get('access_token')).toBeNull()
    } finally {
      await off.backend.close()
    }
  })

  it('keeps SSO accounts apart from password accounts, and out of the password flows', async () => {
    const { backend, client, create, login } = await boot()
    try {
      await create()
      // someone already signed up with that address and a password
      const own = client()
      const signup = await own.auth.signUp({ email: 'ada@corp.example.com', password: 'secret123' })
      expect(signup.error).toBeNull()
      const res = await (await login(client())).send()
      expect(res.status).toBe(302)
      const ssoToken = fragment(res).get('access_token')!

      const users = (await backend.db.query(`select id, is_sso_user from auth.users where email = 'ada@corp.example.com' order by is_sso_user`)).rows as any[]
      expect(users.map((u) => u.is_sso_user), 'two accounts, not one merged').toEqual([false, true])
      const again = await client().auth.signInWithPassword({ email: 'ada@corp.example.com', password: 'secret123' })
      expect(again.data.user?.id, 'the password still opens the password account').toBe(users[0].id)

      // the SSO account cannot take a password, or move to another address
      const put = (body: unknown) => backend.fetch(new Request('http://localhost:54321/auth/v1/user', { method: 'PUT', headers: { 'content-type': 'application/json', apikey: backend.anonKey, authorization: `Bearer ${ssoToken}` }, body: JSON.stringify(body) }))
      expect((await put({ password: 'takeover123' })).status).toBe(422)
      expect((await put({ email: 'other@corp.example.com' })).status).toBe(422)
      expect((await put({ data: { theme: 'dark' } })).status, 'its profile data is still its own').toBe(200)

      // a magic link or recovery for that address belongs to the password account only
      await client().auth.resetPasswordForEmail('ada@corp.example.com')
      const tokens = (await backend.db.query(`select user_id from auth.one_time_tokens`)).rows as any[]
      expect(tokens.every((t) => t.user_id === users[0].id)).toBe(true)
    } finally {
      await backend.close()
    }
  })

  it("ends the session when the IdP's assertion says it ends", async () => {
    const { backend, client, create, login } = await boot()
    try {
      await create()
      const end = new Date(Date.now() + 90_000)
      const res = await (await login(client(), { sessionEnd: end })).send()
      expect(res.status).toBe(302)
      const row = (await backend.db.query(`select not_after from auth.sessions order by created_at desc limit 1`)).rows[0] as any
      expect(Math.abs(new Date(row.not_after).getTime() - end.getTime())).toBeLessThan(1000)
      await backend.db.query(`update auth.sessions set not_after = now() - interval '1 second'`)
      expect((await client().auth.refreshSession({ refresh_token: fragment(res).get('refresh_token')! })).error?.code).toBe('session_expired')
    } finally {
      await backend.close()
    }
  })

  it('is off unless enabled, as in GoTrue', async () => {
    const backend = await createBackend({ engine: await testEngine(),  siteUrl: SITE })
    try {
      const r = await backend.fetch(new Request('http://localhost:54321/auth/v1/sso', { method: 'POST', headers: { apikey: backend.anonKey, 'content-type': 'application/json' }, body: '{"domain":"x.com"}' }))
      expect(r.status).toBe(404)
      expect(((await r.json()) as any).error_code).toBe('saml_provider_disabled')
      const settings = await (await backend.fetch(new Request('http://localhost:54321/auth/v1/settings', { headers: { apikey: backend.anonKey } }))).json()
      expect((settings as any).saml_enabled).toBe(false)
    } finally {
      await backend.close()
    }
  })

  it('manages providers over the admin API', async () => {
    const t = await boot()
    try {
      const { res, body } = await t.create({ resource_id: 'corp', attribute_mapping: { keys: { name: { name: 'displayName' } } } })
      expect(res.status).toBe(201)
      expect(body).toMatchObject({ resource_id: 'corp', saml: { entity_id: IDP }, domains: [{ domain: 'corp.example.com' }] })
      expect(body.saml.metadata_xml).toContain('IDPSSODescriptor')

      const dup = await t.create()
      expect(dup.res.status).toBe(422)
      expect(dup.body.error_code).toBe('saml_idp_already_exists')

      const list = (await (await t.admin('admin/sso/providers')).json()) as any
      expect(list.items).toHaveLength(1)
      expect(list.items[0].saml.metadata_xml, 'the list leaves the XML out').toBeUndefined()

      expect(((await (await t.admin(`admin/sso/providers/resource_corp`)).json()) as any).id).toBe(body.id)
      const upd = (await (await t.admin(`admin/sso/providers/${body.id}`, 'PUT', { domains: ['corp.example.com', 'corp.io'], disabled: false })).json()) as any
      expect(upd.domains.map((d: any) => d.domain).sort()).toEqual(['corp.example.com', 'corp.io'])
      const mismatch = await t.admin(`admin/sso/providers/${body.id}`, 'PUT', { metadata_xml: metadataXml('https://other.example/m') })
      expect(((await mismatch.json()) as any).error_code).toBe('saml_entity_id_mismatch')
      const bad = await t.admin('admin/sso/providers', 'POST', { type: 'saml', metadata_xml: '<nope' })
      expect(bad.status).toBe(400)
      const noXml = await t.admin('admin/sso/providers', 'POST', { type: 'saml' })
      expect(noXml.status).toBe(400)

      expect((await t.admin(`admin/sso/providers/${body.id}`, 'DELETE')).status).toBe(200)
      expect((await t.admin(`admin/sso/providers/${body.id}`)).status).toBe(404)
    } finally {
      await t.backend.close()
    }
  })

  it('refuses admin calls without the service key', async () => {
    const t = await boot()
    try {
      const r = await t.backend.fetch(new Request('http://localhost:54321/auth/v1/admin/sso/providers', { headers: { apikey: t.backend.anonKey } }))
      expect(r.status).toBe(401)
    } finally {
      await t.backend.close()
    }
  })

  it('serves the service-provider metadata', async () => {
    const t = await boot()
    try {
      const r = await t.backend.fetch(new Request('http://localhost:54321/auth/v1/sso/saml/metadata?download=true'))
      expect(r.headers.get('content-type')).toContain('xml')
      expect(r.headers.get('content-disposition')).toContain('metadata.xml')
      expect(await r.text()).toContain('/auth/v1/sso/saml/acs')
    } finally {
      await t.backend.close()
    }
  })

  it('signInWithSSO: unknown domain and unknown provider', async () => {
    const t = await boot()
    try {
      await t.create()
      const c = t.client()
      expect((await c.auth.signInWithSSO({ domain: 'nobody.com' })).error?.code).toBe('sso_provider_not_found')
      expect((await c.auth.signInWithSSO({ providerId: crypto.randomUUID() })).error?.code).toBe('sso_provider_not_found')
      const { body } = { body: (await (await t.admin('admin/sso/providers')).json()) as any }
      await t.admin(`admin/sso/providers/${body.items[0].id}`, 'PUT', { disabled: true })
      expect((await c.auth.signInWithSSO({ domain: 'corp.example.com' })).error?.code).toBe('sso_provider_disabled')
    } finally {
      await t.backend.close()
    }
  })

  it('logs a user in (implicit flow) and recognises them next time', async () => {
    const t = await boot()
    try {
      const { body } = await t.create({ attribute_mapping: { keys: { name: { name: 'displayName' } } } })
      const c = t.client()
      const first = await (await t.login(c)).send()
      expect(first.status).toBe(302)
      expect(first.headers.get('location')).toMatch(/^http:\/\/localhost:3000\/done#/)
      const tokens = fragment(first)
      expect(tokens.get('token_type')).toBe('bearer')

      const authed = createClient('http://localhost:54321', t.backend.anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: (i, init) => t.backend.fetch(new Request(i as any, init)) },
      })
      const got = await authed.auth.getUser(tokens.get('access_token')!)
      expect(got.error).toBeNull()
      const me = got.data.user!
      expect(me.email).toBe('ada@corp.example.com')
      expect(me.app_metadata.provider).toBe(`sso:${body.id}`)
      expect(me.user_metadata).toMatchObject({ iss: IDP, sub: 'idp-user-1', name: 'Ada Corp' })

      const second = await (await t.login(c)).send()
      const again = (await authed.auth.getUser(fragment(second).get('access_token')!)).data.user!
      expect(again.id, 'same person, same account').toBe(me.id)
    } finally {
      await t.backend.close()
    }
  })

  it('logs a user in with PKCE through exchangeCodeForSession', async () => {
    const t = await boot()
    try {
      await t.create()
      const c = t.client('pkce')
      const res = await (await t.login(c)).send()
      const redirect = new URL(res.headers.get('location')!)
      const code = redirect.searchParams.get('code')
      expect(redirect.origin + redirect.pathname).toBe(`${SITE}/done`)
      expect(code).toBeTruthy()
      const { data, error } = await c.auth.exchangeCodeForSession(code!)
      expect(error).toBeNull()
      expect(data.user?.email).toBe('ada@corp.example.com')
    } finally {
      await t.backend.close()
    }
  })

  it('accepts an IdP-initiated response, with the URL in RelayState', async () => {
    const t = await boot()
    try {
      await t.create()
      const response = Buffer.from(await samlResponse({ acs: t.acs, audience: t.audience, email: 'grace@corp.example.com', nameId: 'idp-user-2' })).toString('base64')
      const res = await t.post(t.acs, { SAMLResponse: response, RelayState: `${SITE}/portal` })
      expect(res.headers.get('location')).toMatch(/^http:\/\/localhost:3000\/portal#access_token=/)
    } finally {
      await t.backend.close()
    }
  })

  it('fetches the answer itself when it is given an artifact, and takes it only if it is signed', async () => {
    const [soap, protocol, assertion] = ['http://schemas.xmlsoap.org/soap/envelope/', 'urn:oasis:names:tc:SAML:2.0:protocol', 'urn:oasis:names:tc:SAML:2.0:assertion']
    let answer: (requestId: string) => string | Promise<string> = () => ''
    const asked: string[] = []
    const t = await boot({}, {}, async (_url, init) => {
      const body = String(init?.body)
      asked.push(body)
      return new Response(await answer(/ID="([^"]+)"/.exec(body)![1]))
    })
    try {
      const metadata_xml = metadataXml().replace('<SingleSignOnService', '<ArtifactResolutionService Binding="urn:oasis:names:tc:SAML:2.0:bindings:SOAP" Location="https://93.184.216.34/artifact" index="0"/><SingleSignOnService')
      expect((await t.create({ metadata_xml })).res.status).toBe(201)
      const around = (o: { to: string; inner: string; sign?: boolean; issuer?: string; status?: string; at?: Date }) => {
        const xml =
          `<s:Envelope xmlns:s="${soap}"><s:Body><samlp:ArtifactResponse xmlns:samlp="${protocol}" xmlns:saml="${assertion}" ID="_art" Version="2.0" InResponseTo="${o.to}" IssueInstant="${(o.at ?? new Date()).toISOString()}">` +
          `<saml:Issuer>${o.issuer ?? IDP}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:${o.status ?? 'Success'}"/></samlp:Status>${o.inner}</samlp:ArtifactResponse></s:Body></s:Envelope>`
        if (!o.sign) return xml
        const sig = new SignedXml({ privateKey: idp.privateKey, signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256', canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#' })
        const outer = `//*[local-name(.)='ArtifactResponse']`
        sig.addReference({ xpath: outer, transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'], digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256' })
        sig.computeSignature(xml, { location: { reference: `${outer}/*[local-name(.)='Issuer']`, action: 'after' } })
        return sig.getSignedXml()
      }
      /** Sign in with an artifact; `reply` says what the identity provider answers when asked about it. */
      const attempt = async (reply: (to: string, inner: (signed: boolean) => Promise<string>) => string | Promise<string>) => {
        const { data } = await t.client().auth.signInWithSSO({ domain: 'corp.example.com', options: { redirectTo: `${SITE}/done` } })
        const u = new URL(data!.url)
        const inResponseTo = /ID="([^"]+)"/.exec(inflateRawSync(Buffer.from(u.searchParams.get('SAMLRequest')!, 'base64')).toString())![1]
        answer = (to) => reply(to, (sign) => samlResponse({ acs: t.acs, audience: t.audience, email: 'ada@corp.example.com', inResponseTo, sign }))
        return (await t.post(t.acs, { SAMLart: 'AAQ<&', RelayState: u.searchParams.get('RelayState')! })).headers.get('location')!
      }
      // signed inside, or only around it
      expect(await attempt(async (to, inner) => around({ to, inner: await inner(true) }))).toContain('/done#access_token=')
      expect(await attempt(async (to, inner) => around({ to, inner: await inner(false), sign: true }))).toContain('/done#access_token=')
      expect(await attempt(async (to, inner) => around({ to, inner: await inner(true), sign: true }))).toContain('/done#access_token=')
      expect(asked[0]).toContain('<samlp:Artifact>AAQ&#60;&#38;</samlp:Artifact>')
      expect(asked[0]).toContain(`>${t.audience}</saml:Issuer>`)

      const refused: Record<string, Parameters<typeof attempt>[0]> = {
        'signed nowhere': async (to, inner) => around({ to, inner: await inner(false) }),
        'changed after it was signed': async (to, inner) => around({ to, inner: await inner(false), sign: true }).replace('ada@corp', 'root@corp'),
        'signature broken, though the inside is signed': async (to, inner) => around({ to, inner: await inner(true), sign: true }).replace('ID="_art" ', 'ID="_art" Extra="1" '),
        'a second answer beside the signed one': async (to, inner) => around({ to, inner: await inner(false), sign: true }).replace('<s:Body>', `<s:Body><samlp:ArtifactResponse xmlns:samlp="${protocol}" InResponseTo="${to}"/>`),
        'two answers inside': async (to, inner) => around({ to, inner: (await inner(false)) + (await inner(false)), sign: true }),
        'for another question': async (_, inner) => around({ to: 'id-other', inner: await inner(true), sign: true }),
        'from someone else': async (to, inner) => around({ to, inner: await inner(true), issuer: 'https://evil.example.com' }),
        'too old': async (to, inner) => around({ to, inner: await inner(true), at: new Date(Date.now() - 600_000) }),
        'a refusal': async (to, inner) => around({ to, inner: await inner(true), status: 'Requester' }),
        'for another sign-in': async (to) => around({ to, inner: await samlResponse({ acs: t.acs, audience: t.audience, email: 'ada@corp.example.com', inResponseTo: '_other', sign: false }), sign: true }),
        'not XML': () => 'nope',
      }
      for (const [why, reply] of Object.entries(refused)) expect(new URL(await attempt(reply)).searchParams.get('error_code'), why).toBe('validation_failed')
      // nobody was sent to an identity provider, so there is none to ask
      expect(new URL((await t.post(t.acs, { SAMLart: 'AAQ' })).headers.get('location')!).searchParams.get('error_description')).toContain('SP initiated flow')
      expect((await t.backend.db.query(`select email from auth.users`)).rows).toEqual([{ email: 'ada@corp.example.com' }])
    } finally {
      await t.backend.close()
    }
  })

  it('refuses a tampered assertion, an unsigned one, a replay and a lapsed relay state', async () => {
    const t = await boot()
    try {
      await t.create()
      const c = t.client()
      const denied = (res: Response) => {
        const u = new URL(res.headers.get('location')!)
        expect(`${u.origin}`).toBe(SITE)
        expect(u.searchParams.get('error')).toBeTruthy()
        expect(u.hash).toBe('')
        return u.searchParams.get('error_code')
      }

      const a = await t.login(c)
      const xml = Buffer.from(a.response, 'base64').toString().replace('ada@corp.example.com', 'root@corp.example.com')
      expect(denied(await a.send(Buffer.from(xml).toString('base64')))).toBe('validation_failed')

      const unsigned = await t.login(c)
      const bare = await samlResponse({ acs: t.acs, audience: t.audience, email: 'ada@corp.example.com', sign: false })
      expect(denied(await unsigned.send(Buffer.from(bare).toString('base64')))).toBe('validation_failed')

      const ok = await t.login(c)
      expect((await ok.send()).headers.get('location')).toContain('#access_token=')
      expect(denied(await ok.send()), 'a response is good once').toBeTruthy()

      expect(denied(await t.post(t.acs, { SAMLResponse: ok.response, RelayState: crypto.randomUUID() }))).toBe('saml_relay_state_not_found')

      const users = await t.backend.db.query(`select email from auth.users where is_sso_user`)
      expect(users.rows.map((r: any) => r.email)).toEqual(['ada@corp.example.com'])
    } finally {
      await t.backend.close()
    }
  })

  it('keeps an SSO account apart from a password account with the same address', async () => {
    const t = await boot()
    try {
      await t.create()
      const c = t.client()
      await c.auth.signUp({ email: 'ada@corp.example.com', password: 'secret123' })
      const res = await (await t.login(c)).send()
      expect(res.headers.get('location')).toContain('#access_token=')
      const rows = await t.backend.db.query(`select is_sso_user from auth.users where email = 'ada@corp.example.com' order by is_sso_user`)
      expect(rows.rows.map((r: any) => r.is_sso_user)).toEqual([false, true])
    } finally {
      await t.backend.close()
    }
  })
})
