/**
 * Browser uploads by form (`POST /<bucket>` as multipart/form-data): the form carries a signed POST policy instead of a
 * request signature. The policy names every field it allows, so nothing the signer did not agree to gets through.
 */
import { hmac, safeEqual } from '../../crypto.js'
import { S3Error } from './errors.js'
import { type SecretLookup, signingKey } from './sigv4.js'

/** Fields a policy need not mention: the signature itself. (`x-ignore-*` is exempt too.) */
const EXEMPT = new Set(['policy', 'x-amz-signature', 'x-amz-algorithm', 'x-amz-credential', 'x-amz-date', 'x-amz-security-token'])
const MAX_FORM_FIELDS = 20

/** What a verified form may do. */
export interface PostGrant {
  /** the form's fields, by lowercase name */
  fields: Map<string, string>
  sessionToken: string | null
  /** the file size the policy allows, in bytes */
  range?: { min: number; max: number }
}

const invalid = (message: string) => new S3Error('InvalidSignature', message)
const failed = (message: string) => new S3Error('AccessDenied', `Policy condition failed: ${message}`)

/**
 * Check a form's policy: its signature, its expiry, and that the fields sent are exactly the ones it allows.
 *
 * @param entries the fields that came before the file; later ones are not covered by this check and must not be used
 * @throws S3Error when anything does not check out
 */
export function verifyPostPolicy(entries: [string, string][], bucket: string, lookup: SecretLookup, now = Date.now()): PostGrant {
  if (entries.length > MAX_FORM_FIELDS) throw new S3Error('InvalidRequest', `The form has more than ${MAX_FORM_FIELDS} fields`)
  const fields = new Map<string, string>()
  for (const [name, value] of entries) {
    const key = name.toLowerCase()
    if (fields.has(key)) throw invalid('Duplicate form field in POST policy request')
    fields.set(key, value)
  }
  const raw = fields.get('policy')
  const signature = fields.get('x-amz-signature')
  const amzDate = fields.get('x-amz-date')
  const credential = fields.get('x-amz-credential')?.split('/')
  if (!raw || !signature || !amzDate || !credential) throw new S3Error('AccessDenied', 'Missing signature')
  if ((fields.get('x-amz-algorithm') ?? 'AWS4-HMAC-SHA256') !== 'AWS4-HMAC-SHA256') throw invalid('Unsupported signature algorithm')
  const [accessKeyId, date, region, service, terminator] = credential
  if (credential.length !== 5 || terminator !== 'aws4_request' || !/^\d{8}$/.test(date)) throw invalid('Invalid credentials')
  if (service !== 's3') throw new S3Error('AccessDenied', 'Invalid Service')
  if (!/^\d{8}T\d{6}Z$/.test(amzDate) || !amzDate.startsWith(date)) throw invalid('Credential scope date does not match request date')
  const sessionToken = fields.get('x-amz-security-token') ?? null
  const secret = lookup(accessKeyId, sessionToken)
  if (secret === null) throw new S3Error('InvalidAccessKeyId', 'The AWS Access Key Id you provided does not exist in our records.')
  if (!safeEqual(hmac(signingKey(secret, date, region, service), raw).toHex(), signature.toLowerCase())) {
    throw new S3Error('SignatureDoesNotMatch', 'The request signature we calculated does not match the signature you provided. Check your key and signing method.')
  }

  let policy: { expiration?: unknown; conditions?: unknown }
  try {
    policy = JSON.parse(Buffer.from(raw, 'base64').toString())
  } catch {
    throw invalid('Invalid POST policy')
  }
  const expires = typeof policy?.expiration === 'string' ? Date.parse(policy.expiration) : NaN
  if (Number.isNaN(expires)) throw invalid('Missing or invalid policy expiration')
  if (expires < now) throw new S3Error('ExpiredToken', 'The provided token has expired.')
  if (!Array.isArray(policy.conditions)) throw invalid('Invalid policy conditions')

  const sent = new Map(fields).set('bucket', bucket) // the bucket is in the URL
  const covered = new Set<string>()
  let range: PostGrant['range']
  for (const condition of policy.conditions) {
    if (Array.isArray(condition) && String(condition[0]).toLowerCase() === 'content-length-range') {
      range = lengthRange(condition) // the last one counts, as on S3
      continue
    }
    const [operator, field, expected] = parseCondition(condition)
    const actual = sent.get(field)
    if (operator === 'eq') {
      if (actual !== expected) throw failed(`"${field}" does not match`)
    } else {
      // a content type may be a list, and every entry must match
      const values = field === 'content-type' ? actual?.replace(/,+$/, '').split(',').map((v) => v.trim()) : actual === undefined ? undefined : [actual]
      if (!values?.every((v) => v.startsWith(expected))) throw failed(`"${field}" does not start with "${expected}"`)
    }
    covered.add(field)
  }
  for (const field of sent.keys()) {
    if (!EXEMPT.has(field) && !field.startsWith('x-ignore-') && !covered.has(field)) throw failed(`field "${field}" is not covered by the policy`)
  }
  return { fields, sessionToken, range }
}

/** `{"field": "value"}`, `["eq", "$field", "value"]` or `["starts-with", "$field", "prefix"]`. */
function parseCondition(condition: unknown): ['eq' | 'starts-with', string, string] {
  if (Array.isArray(condition)) {
    const [operator, target, value] = condition
    if ((operator === 'eq' || operator === 'starts-with') && typeof target === 'string' && target.startsWith('$')) {
      return [operator, target.slice(1).toLowerCase(), String(value ?? '')]
    }
  } else if (condition && typeof condition === 'object') {
    const pairs = Object.entries(condition)
    if (pairs.length === 1) return ['eq', pairs[0][0].toLowerCase(), String(pairs[0][1])]
  }
  throw invalid('Unsupported policy condition')
}

function lengthRange(condition: unknown[]): { min: number; max: number } {
  // S3 takes the bounds as digits in a string too
  const [min, max] = condition.slice(1).map((v) => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v)) as number[]
  if (condition.length !== 3 || !Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 0 || min > max) {
    throw invalid('Invalid content-length-range condition')
  }
  return { min, max }
}
