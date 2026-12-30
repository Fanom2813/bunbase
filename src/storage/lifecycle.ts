/** Bucket lifecycle rules: when versions that are no longer current are deleted for good. */
import { sha256Hex } from '../crypto.js'
import { S3Error } from './s3/errors.js'
import { xmlChildren, xmlDocument, xmlElement, xmlNode, type XmlNode, xmlText } from './s3/xml.js'

export interface LifecycleRule {
  id: string
  status: 'Enabled' | 'Disabled'
  /** a rule is for the whole bucket: filters are not supported, as on Supabase */
  filter: Record<string, never>
  noncurrentVersionExpiration?: { noncurrentDays: number; newerNoncurrentVersions?: number }
  /** kept from configurations of earlier versions; it does nothing */
  abortIncompleteMultipartUpload?: { daysAfterInitiation: number }
}

export interface LifecycleConfiguration {
  rules: LifecycleRule[]
}

type Fault = 'MalformedXML' | 'InvalidArgument' | 'InvalidRequest'

/** A configuration that isn't valid; `code` is what S3 calls it. */
export class LifecycleError extends Error {
  constructor(
    message: string,
    readonly code: Fault = 'MalformedXML'
  ) {
    super(message)
  }
}

const MAX_RULES = 1000
const MAX_DAYS = 2147483647
const DAYS = "'NoncurrentDays' for NoncurrentVersionExpiration action must be a positive integer"
const NEWER = "'NewerNoncurrentVersions' for NoncurrentVersionExpiration action must be an integer between 1 and 100"
/** A character XML 1.0 can't hold. */
const NOT_XML = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u

type Fields = Record<string, unknown>

function record(value: unknown, message: string): Fields {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new LifecycleError(message)
  return value as Fields
}

function only(value: Fields, allowed: string[], label: string): void {
  const unknown = Object.keys(value).find((k) => !allowed.includes(k))
  if (unknown !== undefined) throw new LifecycleError(`${label} contains unsupported field ${unknown}`)
}

/** Check a configuration as the REST API takes it, and name the rules that have no id. @throws LifecycleError */
export function lifecycleFromJson(input: unknown): LifecycleConfiguration {
  const config = record(input, 'Lifecycle configuration must be an object')
  only(config, ['rules'], 'Lifecycle configuration')
  if (!Array.isArray(config.rules)) throw new LifecycleError('Lifecycle configuration rules must be an array')
  const { rules } = config
  if (rules.length < 1 || rules.length > MAX_RULES) throw new LifecycleError(`Lifecycle configuration must contain between 1 and ${MAX_RULES} rules`)
  const checked = rules.map((rule, i) => checkRule(rule, `Rule ${i + 1}`))

  const ids = new Set<string>()
  for (const { id } of checked) {
    if (id !== undefined && ids.has(id)) throw new LifecycleError('Rule ID must be unique. Found same ID for more than one rule', 'InvalidArgument')
    if (id !== undefined) ids.add(id)
  }
  return {
    rules: checked.map((rule) => {
      if (rule.id !== undefined) return { ...rule, id: rule.id }
      const { noncurrentDays, newerNoncurrentVersions } = rule.noncurrentVersionExpiration!
      const content = JSON.stringify({ filter: {}, noncurrentVersionExpiration: { newerNoncurrentVersions, noncurrentDays }, status: rule.status })
      const base = `rule-${sha256Hex(content)}`
      let id = base
      for (let n = 1; ids.has(id); n++) id = `${base}-${n}`
      ids.add(id)
      return { ...rule, id }
    }),
  }
}

function checkRule(value: unknown, label: string): Omit<LifecycleRule, 'id'> & { id?: string } {
  const rule = record(value, `${label} must be an object`)
  only(rule, ['id', 'status', 'filter', 'noncurrentVersionExpiration'], label)
  if (!Object.hasOwn(rule, 'filter')) throw new LifecycleError(`${label} must contain filter`)
  const id = rule.id === '' ? undefined : rule.id
  if (id !== undefined && typeof id !== 'string') throw new LifecycleError(`${label} ID must be a string`)
  if (id !== undefined && id.length > 255) throw new LifecycleError(`${label} ID must be 255 characters or fewer`, 'InvalidArgument')
  if (id !== undefined && NOT_XML.test(id)) throw new LifecycleError(`${label} ID must contain only valid XML 1.0 characters`, 'InvalidArgument')
  const { status } = rule
  if (status !== 'Enabled' && status !== 'Disabled') throw new LifecycleError(`${label} Status must be Enabled or Disabled`)

  const expiration = record(rule.noncurrentVersionExpiration, `${label} noncurrentVersionExpiration must be an object`)
  only(expiration, ['noncurrentDays', 'newerNoncurrentVersions'], `${label} expiration`)
  const { noncurrentDays: days, newerNoncurrentVersions: newer } = expiration
  if (days === undefined) throw new LifecycleError(`${label} noncurrentVersionExpiration must contain noncurrentDays`)
  if (!Number.isSafeInteger(days) || (days as number) < 1) throw new LifecycleError(DAYS, 'InvalidArgument')
  if ((days as number) > MAX_DAYS) throw new LifecycleError(`The integer value must be less than or equal to ${MAX_DAYS}.`, 'InvalidArgument')
  if (newer !== undefined && !(Number.isSafeInteger(newer) && (newer as number) >= 1 && (newer as number) <= 100)) throw new LifecycleError(NEWER, 'InvalidArgument')

  const filter = record(rule.filter, `${label} filter must be an object`)
  const keys = Object.keys(filter)
  // an empty prefix is every object too
  if (keys.length > 1 || (keys.length === 1 && filter.prefix !== '')) throw new LifecycleError(`${label} uses a lifecycle filter that is not supported in v1`)
  return {
    ...(id === undefined ? {} : { id }),
    status,
    filter: {},
    noncurrentVersionExpiration: { noncurrentDays: days as number, ...(newer === undefined ? {} : { newerNoncurrentVersions: newer as number }) },
  }
}

/** What S3 has and this doesn't: asking for it is a request that can't be served, not a malformed one. */
const S3_ONLY_RULE = ['AbortIncompleteMultipartUpload', 'Expiration', 'NoncurrentVersionTransition', 'Prefix', 'Transition']
const S3_FILTERS = ['And', 'ObjectSizeGreaterThan', 'ObjectSizeLessThan', 'Prefix', 'Tag']

/** The same, from the body of S3's PutBucketLifecycleConfiguration. @throws S3Error */
export function lifecycleFromXml(root: XmlNode): LifecycleConfiguration {
  const elements = (node: XmlNode) => node.children.flatMap((c) => (typeof c === 'object' && 'name' in c ? [c.name.slice(c.name.indexOf(':') + 1)] : []))
  const number = (node: XmlNode, tag: string) => {
    const text = xmlText(node, tag)?.trim()
    return text === undefined ? {} : { value: /^\d+$/.test(text) ? Number(text) : Number.NaN }
  }
  try {
    const stray = elements(root).find((n) => n !== 'Rule')
    if (stray) throw new LifecycleError(`LifecycleConfiguration contains unsupported field ${stray}`)
    const rules = xmlChildren(root, 'Rule').map((rule, i) => {
      const label = `Rule ${i + 1}`
      const unknown = elements(rule).filter((n) => !['ID', 'Status', 'Filter', 'NoncurrentVersionExpiration'].includes(n))
      if (unknown.length > 0) {
        const hint = unknown[0] === 'Prefix' ? '; use Filter instead' : ''
        throw new LifecycleError(`${label} contains unsupported element ${unknown[0]}${hint}`, unknown.every((n) => S3_ONLY_RULE.includes(n)) ? 'InvalidRequest' : 'MalformedXML')
      }
      const [expiration] = xmlChildren(rule, 'NoncurrentVersionExpiration')
      if (!expiration) throw new LifecycleError(`${label} must contain NoncurrentVersionExpiration`, 'InvalidRequest')
      const [filter] = xmlChildren(rule, 'Filter')
      if (!filter) throw new LifecycleError(`${label} must contain Filter`)
      const by = elements(filter)
      if (by.length > 1 || (by.length === 1 && !(by[0] === 'Prefix' && xmlText(filter, 'Prefix') === ''))) {
        throw new LifecycleError(`${label} uses a lifecycle filter that is not supported in v1`, by.length === 1 && S3_FILTERS.includes(by[0]) ? 'InvalidRequest' : 'MalformedXML')
      }
      const other = elements(expiration).find((n) => n !== 'NoncurrentDays' && n !== 'NewerNoncurrentVersions')
      if (other) throw new LifecycleError(`${label} expiration contains unsupported field ${other}`)
      return {
        id: xmlText(rule, 'ID'),
        status: xmlText(rule, 'Status'),
        filter: {},
        noncurrentVersionExpiration: { noncurrentDays: number(expiration, 'NoncurrentDays').value, newerNoncurrentVersions: number(expiration, 'NewerNoncurrentVersions').value },
      }
    })
    return lifecycleFromJson({ rules })
  } catch (e) {
    throw e instanceof LifecycleError ? new S3Error(e.code, e.message) : e
  }
}

export function lifecycleToXml(config: LifecycleConfiguration): string {
  const rules = config.rules.map((r) => {
    const { noncurrentVersionExpiration: old, abortIncompleteMultipartUpload: abort } = r
    return xmlNode(
      'Rule',
      (r.id === undefined ? '' : xmlElement('ID', r.id)) +
        xmlElement('Status', r.status) +
        xmlNode('Filter', '') +
        (old
          ? xmlNode(
              'NoncurrentVersionExpiration',
              xmlElement('NoncurrentDays', old.noncurrentDays) +
                (old.newerNoncurrentVersions === undefined ? '' : xmlElement('NewerNoncurrentVersions', old.newerNoncurrentVersions))
            )
          : '') +
        (abort ? xmlNode('AbortIncompleteMultipartUpload', xmlElement('DaysAfterInitiation', abort.daysAfterInitiation)) : '')
    )
  })
  return xmlDocument('LifecycleConfiguration', rules.join(''))
}

/** A version goes once it stopped being current before `before`, and `keep` later ones are kept. */
export interface Expiry {
  before: Date
  keep: number
}

/** What a configuration deletes as of `now`. Days are whole ones, from midnight UTC, as in S3. */
export function expiries(config: LifecycleConfiguration, now = new Date()): Expiry[] {
  const day = 86_400_000
  return config.rules.flatMap(({ status, noncurrentVersionExpiration: old }) => {
    if (status !== 'Enabled' || !old) return []
    const before = (Math.floor(now.getTime() / day) - old.noncurrentDays) * day
    return before > 0 ? [{ before: new Date(before), keep: old.newerNoncurrentVersions ?? 0 }] : []
  })
}
