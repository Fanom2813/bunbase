/**
 * Single sign-on with SAML 2.0: the identity providers a project knows, sending people to them, and taking in what they answer.
 * Whether an answer is genuine (signatures, times, whom it is for) is `@node-saml/node-saml`'s to say.
 */
import { randomBytes } from '../../crypto.js'
import type { CacheProvider, SAML } from '@node-saml/node-saml'
import { claimFlowState, createFlowState, flowState, UUID, validatePkce, type Call, type FlowState } from './api.js'
import { privateKeyOf, selfSigned } from './certificate.js'
import { badRequest, HttpError, internal, json, notFound, unprocessable } from './errors.js'
import { accountFor, askBeforeCreating, errorParams } from './external.js'
import { goTime, withParams, type TokenAnswer } from './json.js'
import { insert, select, updateOnly, uuid, type Json, type Tx, type User } from './models.js'
import { standardClaims, type Profile } from './oidc.js'
import { orFail } from './signup.js'
import { grantOf, startSession } from './tokens.js'
import { redirect, signedInURL } from './verify.js'

/** node-saml and its XML tools take about 11 MB to load, so they wait for the first single sign-on call. */
let library: Promise<typeof import('@node-saml/node-saml') & typeof import('@node-saml/node-saml/lib/xml.js')> | undefined
const nodeSaml = () => (library ??= Promise.all([import('@node-saml/node-saml'), import('@node-saml/node-saml/lib/xml.js')]).then(([saml, xml]) => ({ ...saml, ...xml })))

const NAME_ID = 'urn:oasis:names:tc:SAML:'
const EMAIL = `${NAME_ID}1.1:nameid-format:emailAddress`
const PERSISTENT = `${NAME_ID}2.0:nameid-format:persistent`
const TRANSIENT = `${NAME_ID}2.0:nameid-format:transient`
const FORMATS = [PERSISTENT, EMAIL, TRANSIENT, `${NAME_ID}1.1:nameid-format:unspecified`]
const BINDINGS = `${NAME_ID}2.0:bindings:`
const [ASSERTION, PROTOCOL, SOAP] = [`${NAME_ID}2.0:assertion`, `${NAME_ID}2.0:protocol`, 'http://schemas.xmlsoap.org/soap/envelope/']
const SKEW = 180_000
const invalid = (message: string) => badRequest('validation_failed', message)

// ── the identity provider's metadata ──
interface Element { name: string; attributes: Record<string, string>; children: (Element | string)[] }
interface Idp { entityId: string; ssoUrl: string; artifactUrl: string; certificates: string[]; validUntil: number; keepFor: number }

const local = (name: string) => name.slice(name.indexOf(':') + 1)
const inside = (e: Element | undefined, name: string): Element[] => (e?.children ?? []).filter((c): c is Element => typeof c === 'object' && 'name' in c && local(c.name) === name)
const textOf = (e: Element | undefined): string => (e?.children ?? []).filter((c) => typeof c === 'string').join('')
const parseXml = (xml: string): Element => Bun.XML.parse(xml, { compact: false }) as unknown as Element

/** @returns an ISO 8601 duration in milliseconds, 0 for none */
function duration(s = ''): number {
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(s)
  if (!m) return 0
  const [years, months, days, hours, minutes, seconds] = m.slice(1).map((n) => Number(n ?? 0))
  return (((years * 365 + months * 30 + days) * 24 + hours) * 3600 + minutes * 60 + seconds) * 1000
}
function parseMetadata(xml: string): Idp {
  let root: Element | undefined
  try {
    root = parseXml(xml)
  } catch (e) {
    throw invalid('SAML Metadata is not valid XML').because(e)
  }
  if (local(root.name) === 'EntitiesDescriptor') root = inside(root, 'EntityDescriptor').find((e) => inside(e, 'IDPSSODescriptor').length > 0)
  if (!root || local(root.name) !== 'EntityDescriptor') throw invalid('SAML Metadata does not contain an EntityDescriptor')
  const { entityID: entityId, validUntil, cacheDuration } = root.attributes
  if (!entityId) throw invalid('SAML Metadata does not contain an EntityID')
  const idps = inside(root, 'IDPSSODescriptor')
  if (idps.length === 0) throw invalid('SAML Metadata does not contain any IDPSSODescriptor')
  if (idps.length > 1) throw invalid('SAML Metadata contains multiple IDPSSODescriptors')
  return {
    entityId, ssoUrl: inside(idps[0], 'SingleSignOnService').find((s) => s.attributes.Binding === `${BINDINGS}HTTP-Redirect`)?.attributes.Location ?? '',
    artifactUrl: inside(idps[0], 'ArtifactResolutionService').find((s) => s.attributes.Binding === `${BINDINGS}SOAP`)?.attributes.Location ?? '',
    certificates: inside(idps[0], 'KeyDescriptor').filter((d) => ['', 'signing'].includes(d.attributes.use ?? ''))
      .flatMap((d) => inside(d, 'KeyInfo')).flatMap((i) => inside(i, 'X509Data')).flatMap((x) => inside(x, 'X509Certificate')).map((c) => textOf(c).replace(/\s+/g, '')).filter(Boolean),
    validUntil: (validUntil && Date.parse(/(Z|[+-]\d\d:\d\d)$/.test(validUntil) ? validUntil : `${validUntil}Z`)) || 0, keepFor: duration(cacheDuration),
  }
}
async function fetchMetadata(k: Call, url: string): Promise<string> {
  const res = await k.c.saml.fetch(url, { headers: { Accept: 'application/xml;charset=UTF-8', 'Accept-Charset': 'UTF-8' }, signal: AbortSignal.timeout(10_000) }).catch((e: unknown) => {
    throw badRequest('saml_metadata_fetch_failed', `Error fetching SAML Metadata from URL '${url}'`).because(e)
  })
  if (res.status !== 200) throw badRequest('saml_metadata_fetch_failed', `HTTP ${res.status} error fetching SAML Metadata from URL '${url}'`)
  return readMetadata(await res.bytes())
}
function readMetadata(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw invalid('SAML Metadata XML contains invalid UTF-8 characters, which are not supported at this time')
  }
}

// ── the providers a project has ──
interface Mapping { keys?: Record<string, { name?: string; names?: string[]; default?: unknown; array?: boolean }> }
interface Provider {
  id: string
  resource_id: string | null
  disabled: boolean | null
  created_at: Date
  updated_at: Date
  saml: { id: string; entity_id: string; metadata_xml: string; metadata_url: string | null; attribute_mapping: Mapping | null; name_id_format: string | null; dedicated_scope: boolean | null; updated_at: Date }
  domains: { id: string; domain: string }[]
}
async function providers(tx: Tx, where: string, params: unknown[]): Promise<Provider[]> {
  const { rows } = await tx.query<Provider>(
    `select p.*, to_json(s) as saml, (select coalesce(json_agg(json_build_object('id', d.id, 'domain', d.domain) order by d.created_at, d.domain), '[]') from auth.sso_domains d where d.sso_provider_id = p.id) as domains
     from auth.sso_providers p join auth.saml_providers s on s.sso_provider_id = p.id ${where}`,
    params
  )
  for (const p of rows) {
    p.created_at = new Date(p.created_at)
    p.updated_at = new Date(p.updated_at)
    p.saml.updated_at = new Date(p.saml.updated_at)
  }
  return rows
}
const one = async (tx: Tx, where: string, value: string): Promise<Provider | undefined> => (await providers(tx, `where ${where}`, [value]))[0]
const byId = (tx: Tx, id: string) => one(tx, 'p.id = $1', id)
const byEntity = (tx: Tx, entityId: string) => one(tx, 's.entity_id = $1', entityId)
const byDomain = (tx: Tx, domain: string) => one(tx, 'p.id = (select sso_provider_id from auth.sso_domains where lower(domain) = lower($1) limit 1)', domain)

const providerJson = ({ saml, ...p }: Provider, withXml = true): Json => ({
  id: p.id, ...(p.resource_id !== null ? { resource_id: p.resource_id } : {}), disabled: p.disabled,
  saml: {
    entity_id: saml.entity_id, ...(withXml ? { metadata_xml: saml.metadata_xml } : {}), ...(saml.metadata_url !== null ? { metadata_url: saml.metadata_url } : {}), attribute_mapping: saml.attribute_mapping ?? {},
    ...(saml.name_id_format !== null ? { name_id_format: saml.name_id_format } : {}), ...(saml.dedicated_scope !== null ? { dedicated_scope: saml.dedicated_scope } : {}),
  },
  domains: p.domains.map(({ domain }) => ({ domain })), created_at: goTime(p.created_at), updated_at: goTime(p.updated_at),
})

const FIELDS = {
  type: 'string', metadata_url: 'string', metadata_xml: 'string', domains: 'strings', attribute_mapping: 'object', name_id_format: 'string', resource_id: 'string?', disabled: 'boolean?', dedicated_scope: 'boolean?',
} as const
async function asked(k: Call, update: boolean) {
  const p = await k.body(FIELDS)
  if (!update && p.type !== 'saml') throw invalid("Only 'saml' supported for SSO provider type")
  if (p.metadata_url && p.metadata_xml) throw invalid('Only one of metadata_xml or metadata_url needs to be set')
  if (!update && !p.metadata_url && !p.metadata_xml) throw invalid('Either metadata_xml or metadata_url must be set')
  if (p.metadata_url) {
    if (!URL.canParse(p.metadata_url) || p.metadata_url.includes('\\')) throw invalid('metadata_url is not a valid URL')
    if (new URL(p.metadata_url).protocol !== 'https:') throw invalid('metadata_url is not a HTTPS URL')
  }
  if (p.name_id_format && !FORMATS.includes(p.name_id_format)) throw invalid(`name_id_format must be unspecified or one of ${FORMATS.join(', ')}`)
  if (update && p.dedicated_scope !== null) throw invalid('dedicated_scope cannot be changed after the SSO provider is created, as doing so changes the entity ID presented to the Identity Provider')
  const xml = p.metadata_xml || (p.metadata_url ? await fetchMetadata(k, p.metadata_url) : '')
  return { ...p, xml, idp: xml ? parseMetadata(xml) : null, mapping: p.attribute_mapping as Mapping | null }
}
const addDomain = (tx: Tx, providerId: string, domain: string) => insert(tx, 'sso_domains', { id: uuid(), sso_provider_id: providerId, domain, created_at: new Date(), updated_at: new Date() })

export async function listProviders(k: Call): Promise<Response> {
  const q = k.url.searchParams
  const [id, prefix] = [q.get('resource_id'), q.get('resource_id_prefix')]
  const found = id ? await providers(k.pool, 'where p.resource_id = $1', [id]) : prefix ? await providers(k.pool, 'where starts_with(p.resource_id, $1)', [prefix]) : await providers(k.pool, '', [])
  return json(200, { items: found.map((p) => providerJson(p, false)) }, k.headers)
}
/** @throws unless there is a provider of this id, or of this `resource_<id the user chose>` */
async function theProvider(k: Call): Promise<Provider> {
  const [id] = k.params
  const p = id.startsWith('resource_') ? await one(k.pool, 'p.resource_id = $1', id.slice(9)) : UUID.test(id) ? await byId(k.pool, id) : undefined
  if (!p) throw notFound('sso_provider_not_found', 'SSO Identity Provider not found')
  return p
}
export const getProvider = async (k: Call): Promise<Response> => json(200, providerJson(await theProvider(k)), k.headers)

export async function createProvider(k: Call): Promise<Response> {
  const p = await asked(k, false)
  const { entityId } = p.idp!
  if (await byEntity(k.pool, entityId)) throw unprocessable('saml_idp_already_exists', `SAML Identity Provider with this EntityID (${entityId}) already exists`)
  for (const domain of p.domains ?? []) {
    const other = await byDomain(k.pool, domain)
    if (other) throw badRequest('sso_domain_already_exists', `SSO Domain '${domain}' is already assigned to an SSO identity provider (${other.id})`)
  }
  const id = uuid()
  const now = new Date()
  const created = await k.transaction(async (tx) => {
    await insert(tx, 'sso_providers', { id, resource_id: p.resource_id, disabled: p.disabled, created_at: now, updated_at: now })
    await insert(tx, 'saml_providers', {
      id: uuid(), sso_provider_id: id, entity_id: entityId, metadata_xml: p.xml, metadata_url: p.metadata_url || null, attribute_mapping: p.mapping ?? {}, name_id_format: p.name_id_format || null,
      dedicated_scope: p.dedicated_scope, created_at: now, updated_at: now,
    })
    for (const domain of p.domains ?? []) await addDomain(tx, id, domain)
    return (await byId(tx, id))!
  })
  return json(201, providerJson(created), k.headers)
}

export async function updateProvider(k: Call): Promise<Response> {
  const cur = await theProvider(k)
  const p = await asked(k, true)
  const { saml } = cur
  if (p.idp && p.idp.entityId !== saml.entity_id)
    throw badRequest('saml_entity_id_mismatch', `SAML Metadata can be updated only if the EntityID matches for the provider; expected '${saml.entity_id}' but got '${p.idp.entityId}'`)
  const add: string[] = []
  for (const domain of p.domains ?? []) {
    const other = await byDomain(k.pool, domain)
    if (other && other.id !== cur.id) throw badRequest('sso_domain_already_exists', `SSO domain '${domain}' already assigned to another provider (${other.id})`)
    if (!other) add.push(domain)
  }
  const kept = new Set(p.domains?.map((d) => d.toLowerCase()))
  const drop = p.domains ? cur.domains.filter((d) => !kept.has(d.domain.toLowerCase())) : []
  const mapped = !!p.mapping?.keys && !Bun.deepEquals(p.mapping, saml.attribute_mapping)
  const formatted = !!p.name_id_format && p.name_id_format !== saml.name_id_format
  const renamed = p.resource_id !== null && p.resource_id !== (cur.resource_id ?? '')
  const switched = p.disabled !== null && p.disabled !== cur.disabled
  const samlChanged = !!p.idp || mapped || formatted
  if (!samlChanged && !renamed && !switched && add.length === 0 && drop.length === 0) return json(200, providerJson(cur), k.headers)

  if (p.idp) Object.assign(saml, { metadata_xml: p.xml, metadata_url: p.metadata_url || saml.metadata_url })
  if (mapped) saml.attribute_mapping = p.mapping
  if (formatted) saml.name_id_format = p.name_id_format
  if (renamed) cur.resource_id = p.resource_id || null
  if (switched) cur.disabled = p.disabled
  const updated = await k
    .transaction(async (tx) => {
      await updateOnly(tx, 'sso_providers', cur, 'resource_id', 'disabled')
      for (const d of drop) await tx.query('delete from auth.sso_domains where id = $1', [d.id])
      for (const domain of add) await addDomain(tx, cur.id, domain)
      if (samlChanged) await updateOnly(tx, 'saml_providers', saml, 'metadata_xml', 'metadata_url', 'attribute_mapping', 'name_id_format')
      return (await byId(tx, cur.id))!
    })
    .catch((e: unknown) => {
      throw unprocessable('conflict', 'Updating SSO provider failed, likely due to a conflict. Try again?').because(e)
    })
  return json(200, providerJson(updated), k.headers)
}
export async function deleteProvider(k: Call): Promise<Response> {
  const p = await theProvider(k)
  await k.pool.query('delete from auth.sso_providers where id = $1', [p.id])
  return json(200, providerJson(p), k.headers)
}

// ── ourselves, as a service provider ──
/** @param scope the one identity provider that these addresses are for */
function addresses(k: Call, scope?: string) {
  const base = `${(k.c.saml.externalUrl || k.c.externalUrl).replace(/\/$/, '')}/sso/${scope ? `${scope}/` : ''}saml/`
  return { metadata: `${base}metadata`, acs: `${base}acs`, slo: `${base}slo` }
}
interface KeyPair { pem: string; certificate: string }
/** Our key, then the one that takes over after it. */
function keyPairs(k: Call): KeyPair[] {
  const { privateKey, privateKeyNext, certificate, certificateNext, allowEncryptedAssertions } = k.c.saml
  const host = new URL(k.c.externalUrl).hostname
  return [[privateKey, certificate], [privateKeyNext, certificateNext]].filter(([key]) => key).map(([text, own]) => {
    const key = privateKeyOf(text!)
    return { pem: key.export({ type: 'pkcs8', format: 'pem' }) as string, certificate: own ? own.replace(/-----[^-]+-----|\s+/g, '') : selfSigned(key, host, allowEncryptedAssertions).toString('base64') }
  })
}
const escapeXml = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
const CIPHERS = ['aes128-cbc', 'aes192-cbc', 'aes256-cbc', 'rsa-oaep-mgf1p'].map((c) => `<EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#${c}"/>`).join('')

export async function metadata(k: Call): Promise<Response> {
  const [scope] = k.params
  if (scope) {
    const p = UUID.test(scope) ? await byId(k.pool, scope) : undefined
    if (!p) throw notFound('sso_provider_not_found', 'No such SSO provider')
    if (!p.saml.dedicated_scope) throw notFound('sso_provider_not_found', 'SSO provider does not use a dedicated scope')
  }
  const at = addresses(k, scope)
  const download = (await k.form('download')) === 'true'
  const until = new Date(Date.now() + 2 * 86_400_000)
  const validUntil = `validUntil="${until.toISOString()}"`
  if (download) until.setUTCFullYear(until.getUTCFullYear() + 5)
  const pairs = keyPairs(k)
  const uses = ['signing', ...(k.c.saml.allowEncryptedAssertions ? ['encryption'] : [])]
  const keys = pairs.flatMap(({ certificate }) =>
    uses.map((use) => `<KeyDescriptor use="${use}"><KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#"><X509Data><X509Certificate>${certificate}</X509Certificate></X509Data></KeyInfo>${use === 'encryption' ? CIPHERS : ''}</KeyDescriptor>`)
  )
  const [acs, slo] = [escapeXml(at.acs), escapeXml(at.slo)]
  const rotating = pairs.length > 1
  k.headers.set('Content-Type', 'application/xml')
  k.headers.set('Cache-Control', `public, max-age=${rotating ? 60 : 600}`)
  if (download) k.headers.set('Content-Disposition', 'attachment; filename="metadata.xml"')
  return new Response(
    `<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" validUntil="${until.toISOString()}"${rotating ? ' cacheDuration="PT1H"' : ''} entityID="${escapeXml(at.metadata)}">` +
      `<SPSSODescriptor ${validUntil} protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol" WantAssertionsSigned="true">${keys.join('')}` +
      `<SingleLogoutService Binding="${BINDINGS}HTTP-POST" Location="${slo}" ResponseLocation="${slo}"/><NameIDFormat>${EMAIL}</NameIDFormat><NameIDFormat>${PERSISTENT}</NameIDFormat>` +
      `<AssertionConsumerService Binding="${BINDINGS}HTTP-POST" Location="${acs}" index="1"/><AssertionConsumerService Binding="${BINDINGS}HTTP-Artifact" Location="${acs}" index="2"/></SPSSODescriptor></EntityDescriptor>`,
    { headers: k.headers }
  )
}

/** What node-saml keeps between a request and its answer: the request's id lives in our relay state, and an answer is good for once. */
class Memory implements CacheProvider {
  constructor(private readonly tx: Tx, public requestId: string | null = null) {}
  async saveAsync(id: string, value: string) {
    this.requestId = id
    return { value, createdAt: Date.now() }
  }
  async getAsync(id: string) {
    return id === this.requestId ? new Date().toISOString() : null
  }
  async removeAsync(id: string | null) {
    return id
  }
  async consumeAsync(id: string) {
    return id === this.requestId ? id : null
  }
  async saveIfAbsentAsync(assertion: string, _: string, until: number) {
    await this.tx.query('delete from auth.saml_assertions where expires_at < now()')
    return (await this.tx.query('insert into auth.saml_assertions (id, expires_at) values ($1, $2) on conflict (id) do nothing returning id', [assertion, new Date(until)])).rows.length > 0
  }
}
const samlFor = async (k: Call, idp: Idp, acs: string, entityId: string, memory: Memory, key: KeyPair | undefined, o: { format?: string | null; idpInitiated?: boolean } = {}): Promise<SAML> => {
  const { SAML, ValidateInResponseTo } = await nodeSaml()
  return new SAML({
    entryPoint: idp.ssoUrl, issuer: entityId, audience: entityId, callbackUrl: acs, idpCert: idp.certificates, idpIssuer: idp.entityId, identifierFormat: o.format || PERSISTENT,
    // a signed answer or a signed assertion will do; neither being signed won't
    wantAssertionsSigned: false, wantAuthnResponseSigned: false, disableRequestedAuthnContext: true, acceptedClockSkewMs: SKEW, rejectReplayedAssertions: true, cacheProvider: memory,
    // (some identity providers name a request in answers that nobody asked for)
    validateInResponseTo: o.idpInitiated ? ValidateInResponseTo.never : ValidateInResponseTo.always,
    ...(key ? { privateKey: key.pem, signatureAlgorithm: 'sha256', digestAlgorithm: 'sha256', ...(k.c.saml.allowEncryptedAssertions ? { decryptionPvk: key.pem } : {}) } : {}),
  })
}

// ── going there ──
export async function signOn(k: Call): Promise<Response> {
  const p = await k.body({ provider_id: 'string', domain: 'string', redirect_to: 'string', skip_http_redirect: 'boolean?', code_challenge: 'string', code_challenge_method: 'string' })
  if (p.provider_id && !UUID.test(p.provider_id)) throw badRequest('bad_json', `Could not parse request body as JSON: uuid: incorrect UUID format in string ${JSON.stringify(p.provider_id)}`)
  if (p.provider_id && p.domain) throw invalid('Only one of provider_id or domain supported')
  if (!p.provider_id && !p.domain) throw invalid('A provider_id or domain needs to be provided')
  const to = p.provider_id ? await byId(k.pool, p.provider_id).catch(orFail('Unable to find SSO provider by ID')) : await byDomain(k.pool, p.domain).catch(orFail('Unable to find SSO provider by domain'))
  if (!to) throw notFound('sso_provider_not_found', p.provider_id ? 'No such SSO provider' : 'No SSO provider assigned for this domain')
  if (to.disabled) throw notFound('sso_provider_disabled', 'SSO Provider is currently disabled')
  validatePkce(p.code_challenge_method, p.code_challenge)
  if (p.code_challenge && !['s256', 'plain'].includes(p.code_challenge_method.toLowerCase())) throw invalid('Invalid code_challenge_method')
  const flow = await createFlowState(k.pool, 'sso/saml', 'sso/saml', p, null, { referrer: p.redirect_to || null }).catch(orFail('Error creating flow state'))
  let idp: Idp
  try {
    idp = parseMetadata(to.saml.metadata_xml)
    if (!idp.ssoUrl) throw new Error('there is no address for the HTTP-Redirect binding')
  } catch (e) {
    throw internal('Error parsing SAML Metadata for SAML provider').because(e)
  }
  const at = addresses(k, to.saml.dedicated_scope ? to.id : undefined)
  const memory = new Memory(k.pool)
  const relayId = uuid()
  const url = await (await samlFor(k, idp, at.acs, at.metadata, memory, keyPairs(k)[0], { format: to.saml.name_id_format })).getAuthorizeUrlAsync(relayId, undefined, {}).catch(orFail('Error creating SAML Authentication Request'))
  const now = new Date()
  await insert(k.pool, 'saml_relay_states', { id: relayId, sso_provider_id: to.id, request_id: memory.requestId, redirect_to: p.redirect_to, flow_state_id: flow.id, created_at: now, updated_at: now })
    .catch(orFail('Error creating SAML relay state from sign up'))
  return p.skip_http_redirect ? json(200, { url }, k.headers) : redirect(k, url)
}

// ── coming back ──
/** A verified assertion as xml2js reads it: everything is a list. */
type Parsed = { $?: Record<string, string>; _?: string } & { [child: string]: Parsed[] | undefined }
const list = (e: Parsed | undefined, name: string): Parsed[] => (e?.[name] as Parsed[] | undefined) ?? []
interface Assertion { nameId: string; format: string; endsAt: Date | null; recipients: string[]; values(name: string): string[] }
function readAssertion(a: Parsed): Assertion {
  const [subject] = list(a, 'Subject')
  const [name] = list(subject, 'NameID')
  const attributes = list(a, 'AttributeStatement').flatMap((s) => list(s, 'Attribute'))
  const end = list(a, 'AuthnStatement').map((s) => s.$?.SessionNotOnOrAfter).find(Boolean)
  return {
    nameId: name?._ ?? '', format: name?.$?.Format ?? '', endsAt: end ? new Date(end) : null,
    recipients: list(subject, 'SubjectConfirmation').flatMap((c) => list(c, 'SubjectConfirmationData')).map((d) => d.$?.Recipient ?? ''),
    values: (wanted) =>
      attributes.filter(({ $ }) => [$?.Name, $?.FriendlyName].some((n) => n?.toLowerCase() === wanted.toLowerCase()))
        .flatMap((at) => list(at, 'AttributeValue')).map((v) => (typeof v === 'string' ? v : (v._ ?? ''))).filter(Boolean),
  }
}
const EMAIL_ATTRIBUTES = [
  'urn:oid:0.9.2342.19200300.100.1.3', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress', 'http://schemas.xmlsoap.org/claims/EmailAddress', 'mail', 'email',
]
function profileOf(a: Assertion, p: Provider): Profile {
  const id = a.values('urn:oasis:names:tc:SAML:attribute:subject-id')[0] ?? (a.format === EMAIL ? a.nameId.trim().toLowerCase() : a.format === TRANSIENT ? '' : a.nameId)
  if (!id) throw badRequest('saml_assertion_no_user_id', 'SAML Assertion did not contain a persistent Subject Identifier attribute or Subject NameID uniquely identifying this user')
  const mapped: Json = {}
  for (const [claim, { name, names = [], array, default: otherwise }] of Object.entries(p.saml.attribute_mapping?.keys ?? {})) {
    const found = [name ?? '', ...names].filter(Boolean).map((n) => a.values(n)).find((v) => v.length > 0)
    if (found) mapped[claim] = array ? found : found[0]
    else if (otherwise !== undefined && otherwise !== null) mapped[claim] = otherwise
  }
  const email = (typeof mapped.email === 'string' && mapped.email) || EMAIL_ATTRIBUTES.map((n) => a.values(n)[0]).find(Boolean) || (a.format === EMAIL ? a.nameId : '')
  if (!email) throw badRequest('saml_assertion_no_email', 'SAML Assertion does not contain an email address')
  let claims: Json
  try {
    claims = standardClaims({ ...mapped, sub: id, iss: p.saml.entity_id, email, email_verified: true })
  } catch (e) {
    throw internal('Mapped claims from provider could not be deserialized from JSON').because(e)
  }
  const custom = Object.fromEntries(Object.entries(mapped).filter(([claim]) => !(claim in claims)))
  if (Object.keys(custom).length > 0) claims.custom_claims = custom
  return { emails: [{ email, verified: true, primary: true }], claims }
}
const isStale = (idp: Idp, updated: Date): boolean => {
  const age = Date.now() - updated.getTime()
  return idp.validUntil || idp.keepFor ? (idp.validUntil > 0 && Date.now() > idp.validUntil) || (idp.keepFor > 0 && age > idp.keepFor) : age > 86_400_000
}

interface Answer { provider: Provider; requestId: string | null; redirectTo: string; flow: FlowState | null }
/** Whom the answer is from: the provider we sent someone to, else the one it says it is from (which its signature has yet to prove). */
async function whoAnswers(k: Call, response: string, acs: (p: Provider) => string): Promise<Answer> {
  const relay = await k.form('RelayState')
  const known = (p: Provider | undefined): Provider => {
    if (!p) throw notFound('saml_idp_not_found', 'A SAML connection has not been established with this Identity Provider')
    if (p.disabled) throw notFound('sso_provider_disabled', 'SSO Provider assigned for this domain is currently disabled')
    return p
  }
  if (UUID.test(relay)) {
    // (a relay state is good for one answer, whatever comes of that)
    const { rows } = await k.pool.query<{ sso_provider_id: string; request_id: string; redirect_to: string | null; flow_state_id: string | null; created_at: Date | string }>('delete from auth.saml_relay_states where id = $1 returning *', [relay])
    const [state] = rows
    if (!state) throw notFound('saml_relay_state_not_found', 'SAML RelayState does not exist, try logging in again?')
    if (Date.now() - new Date(state.created_at).getTime() >= k.c.saml.relayStateExpiry * 1000) throw unprocessable('saml_relay_state_expired', 'SAML RelayState has expired. Try logging in again?')
    const flow = state.flow_state_id ? await flowState(k.pool, 'id = $1', [state.flow_state_id]) : null
    return { provider: known(await byId(k.pool, state.sso_provider_id)), requestId: state.request_id, redirectTo: state.redirect_to ?? '', flow }
  }
  if (relay && !/^([a-z][a-z0-9+.-]*:|\/)/i.test(relay)) throw invalid('SAML RelayState is not a valid UUID or URL')
  if (await k.form('SAMLart')) throw invalid('SAML Artifact response can only be used with SP initiated flow')
  if (!response) throw invalid('SAMLResponse is missing')
  if (!/^[A-Za-z0-9+/\r\n]+={0,2}[\r\n]*$/.test(response)) throw invalid('SAMLResponse is not a valid Base64 string')
  let root: Element
  try {
    root = parseXml(Buffer.from(response, 'base64').toString('utf8'))
    if (local(root.name) !== 'Response') throw new Error(`expected element type <Response> but have <${root.name}>`)
  } catch (e) {
    throw invalid('SAMLResponse is not a valid XML SAML assertion').because(e)
  }
  const provider = known(await byEntity(k.pool, textOf(inside(root, 'Issuer')[0])))
  const { Destination: destination } = root.attributes
  if (destination && destination !== acs(provider)) throw invalid("SAML Response Destination does not match this SSO Provider's ACS URL")
  return { provider, requestId: null, redirectTo: relay, flow: null }
}

/** A key pair for `seal`, made when first needed. */
let sealing: Promise<{ privateKey: string; publicKey: string }> | undefined
const sealKeys = () =>
  (sealing ??= (async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ['sign', 'verify'])) as CryptoKeyPair
    const pem = async (format: 'pkcs8' | 'spki', key: CryptoKey, label: string) =>
      `-----BEGIN ${label}-----\n${Buffer.from(await crypto.subtle.exportKey(format, key)).toString('base64').replace(/.{64}/g, '$&\n').trimEnd()}\n-----END ${label}-----\n`
    return { privateKey: await pem('pkcs8', pair.privateKey, 'PRIVATE KEY'), publicKey: await pem('spki', pair.publicKey, 'PUBLIC KEY') }
  })())

/**
 * The artifact binding: the browser brings only a reference, and we ask the identity provider itself for the answer.
 * @returns the answer in base64, and the keys it has to be signed with
 */
async function resolveArtifact(k: Call, idp: Idp, entityId: string, artifact: string): Promise<{ response: string; certificates: string[] }> {
  if (!idp.artifactUrl) throw new Error('the SAML Metadata has no ArtifactResolutionService with the SOAP binding')
  const id = `id-${randomBytes(20).toHex()}`
  const res = await k.c.saml.fetch(idp.artifactUrl, {
    method: 'POST', headers: { 'Content-Type': 'text/xml' }, signal: AbortSignal.timeout(10_000),
    body:
      `<soapenv:Envelope xmlns:soapenv="${SOAP}"><soapenv:Body><samlp:ArtifactResolve xmlns:saml="${ASSERTION}" xmlns:samlp="${PROTOCOL}" ID="${id}" Version="2.0" IssueInstant="${new Date().toISOString()}">` +
      `<saml:Issuer Format="${NAME_ID}2.0:nameid-format:entity">${escapeXml(entityId)}</saml:Issuer><samlp:Artifact>${escapeXml(artifact)}</samlp:Artifact></samlp:ArtifactResolve></soapenv:Body></soapenv:Envelope>`,
  })
  if (res.status !== 200) throw new Error(`the artifact could not be resolved: HTTP ${res.status}`)
  const { getVerifiedXml, parseDomFromString, signXml, xpath } = await nodeSaml()
  const only = (node: Node, path: string) => {
    const found = xpath.selectElements(node, path.replace(/(\w+):(\w+)/g, (_, ns: string, name: string) => `*[local-name()='${name}' and namespace-uri()='${{ soap: SOAP, samlp: PROTOCOL, saml: ASSERTION }[ns]}']`))
    if (found.length !== 1) throw new Error(`expected one ${path} in the answer about the artifact, not ${found.length}`)
    return found[0]
  }
  const isSigned = (e: globalThis.Element) => xpath.selectElements(e, `./*[local-name()='Signature' and namespace-uri()='http://www.w3.org/2000/09/xmldsig#']`).length > 0

  const xml = await res.text()
  let outer = only(await parseDomFromString(xml), '/soap:Envelope/soap:Body/samlp:ArtifactResponse')
  const vouched = isSigned(outer)
  if (vouched) {
    // from here on, nothing but what the signature covers
    const verified = getVerifiedXml(xml, outer, idp.certificates.map((c) => `-----BEGIN CERTIFICATE-----\n${c.replace(/.{64}/g, '$&\n').trimEnd()}\n-----END CERTIFICATE-----\n`))
    if (!verified) throw new Error('the signature of the ArtifactResponse is not valid')
    outer = only(await parseDomFromString(verified), '/samlp:ArtifactResponse')
  }
  if (outer.getAttribute('InResponseTo') !== id) throw new Error('the ArtifactResponse is not for our request')
  if (!(Date.parse(outer.getAttribute('IssueInstant') ?? '') + SKEW > Date.now())) throw new Error('the ArtifactResponse is too old')
  const issuer = xpath.selectElements(outer, `./*[local-name()='Issuer']`)
  if (issuer.some((i) => i.textContent !== idp.entityId)) throw new Error(`the ArtifactResponse is not from ${idp.entityId}`)
  const status = only(outer, './samlp:Status/samlp:StatusCode').getAttribute('Value')
  if (status !== `${NAME_ID}2.0:status:Success`) throw new Error(`the identity provider answered ${status}`)

  const inner = only(outer, './samlp:Response')
  // (cut out of its surroundings, it takes the namespaces declared there with it)
  for (let e = inner.parentNode as globalThis.Element | null; e?.attributes; e = e.parentNode as globalThis.Element | null)
    for (const { name, value } of Array.from(e.attributes)) if (/^xmlns(:|$)/.test(name) && !inner.hasAttribute(name)) inner.setAttributeNS('http://www.w3.org/2000/xmlns/', name, value)
  const response = inner.toString()
  if (!vouched || isSigned(inner)) return { response: Buffer.from(response).toString('base64'), certificates: idp.certificates }
  // The signature around the answer speaks for it, and needn't be repeated inside. node-saml wants one there, so we
  // put our own, which holds for this one check: every other rule stays node-saml's.
  const { privateKey, publicKey } = await sealKeys()
  const sealed = signXml(response, `/*[local-name()='Response']`, { reference: `/*[local-name()='Response']`, action: 'prepend' }, { privateKey, signatureAlgorithm: 'sha256', digestAlgorithm: 'sha256' })
  return { response: Buffer.from(sealed).toString('base64'), certificates: [publicKey] }
}

async function consume(k: Call): Promise<Response> {
  const [scope] = k.params
  const elsewhere = () => notFound('saml_idp_not_found', 'SSO Provider does not have a SAML connection at this ACS URL')
  const at = addresses(k, scope)
  const response = await k.form('SAMLResponse')
  const { provider: p, requestId, redirectTo, flow } = await whoAnswers(k, response, () => at.acs)
  if (scope && !UUID.test(scope)) throw elsewhere()

  let idp = parseMetadata(p.saml.metadata_xml)
  let fresh = ''
  if (p.saml.metadata_url && isStale(idp, p.saml.updated_at)) {
    try {
      fresh = await fetchMetadata(k, p.saml.metadata_url)
      // (who they are doesn't change with their keys)
      const now = parseMetadata(fresh)
      if (now.entityId !== idp.entityId) throw new Error(`it is about ${now.entityId}`)
      idp = now
    } catch (e) {
      fresh = ''
      console.warn(`[bunbase] auth: SAML Metadata of ${p.id} could not be retrieved, continuing with existing metadata:`, (e as Error).message)
    }
  }

  const artifact = await k.form('SAMLart')
  if (!response && !artifact) throw invalid('SAML Assertion is not valid').because(new Error('SAMLResponse is missing'))
  const answer = artifact
    ? await resolveArtifact(k, idp, at.metadata, artifact).catch((e: unknown) => Promise.reject(invalid('SAML Assertion is not valid').because(e)))
    : { response, certificates: idp.certificates }
  const [key, next] = keyPairs(k)
  const verify = async (with_: KeyPair | undefined): Promise<Assertion> => {
    const { profile } = await (await samlFor(k, { ...idp, certificates: answer.certificates }, at.acs, at.metadata, new Memory(k.pool, requestId), with_, { idpInitiated: requestId === null }))
      .validatePostResponseAsync({ SAMLResponse: answer.response })
    const a = readAssertion((profile?.getAssertion?.() as { Assertion: Parsed } | undefined)?.Assertion ?? {})
    if (a.recipients.length === 0 || a.recipients.some((r) => r !== at.acs)) throw new Error(`assertion SubjectConfirmation Recipient is not ${at.acs}`)
    return a
  }
  let assertion: Assertion
  try {
    assertion = await verify(key).catch(async (e: unknown) => {
      // an identity provider that already heard of the next key may encrypt for that one
      if (!k.c.saml.allowEncryptedAssertions || !next) throw e
      return verify(next).catch(() => Promise.reject(e))
    })
  } catch (e) {
    throw invalid('SAML Assertion is not valid').because(e)
  }
  if (!!scope !== !!p.saml.dedicated_scope || (scope && scope.toLowerCase() !== p.id)) throw elsewhere()

  const profile = profileOf(assertion, p)
  if (fresh) {
    p.saml.metadata_xml = fresh
    await updateOnly(k.pool, 'saml_providers', p.saml, 'metadata_xml')
  }
  const name = `sso:${p.id}`
  await askBeforeCreating(k, profile, name, false)
  let user!: User
  let created = false
  let code: string | null = null
  let t: TokenAnswer | undefined
  await k.transaction(async (tx) => {
    ;({ u: user, created } = await accountFor(k, tx, profile, name, false))
    if (flow?.code_challenge) code = await claimFlowState(tx, flow, user)
    else t = await startSession(k, tx, user, 'sso/saml', { ...grantOf(k), notAfter: assertion.endsAt }).catch(orFail('Unable to issue refresh token from SAML Assertion'))
  })
  const back = k.redirectAllowed(redirectTo) ? redirectTo : k.c.siteUrl
  return redirect(k, await signedInURL(k, user, created, code, t, back), 302)
}
/** Whoever posts here is a browser on its way back: what went wrong goes to the site with it. */
export async function acs(k: Call): Promise<Response> {
  try {
    return await consume(k)
  } catch (e) {
    console.warn('[bunbase] auth: SAML sign-in failed:', e instanceof HttpError ? e.message : e, ...(e instanceof HttpError && e.internal ? [(e.internal as Error).message] : []))
    return redirect(k, withParams(k.c.siteUrl, errorParams(e), null))
  }
}
