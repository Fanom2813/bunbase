/** What is wrong with a vector request: the errors, and a check of its JSON that words faults as Supabase's validator does. Nothing is converted. */
import { isObject } from '../object.js'
import { ApiError } from '../types.js'

export const fail = (status: number, code: string, message: string, error = code) => new ApiError(status, { statusCode: String(status), code, error, message })
export const invalid = (message: string) => fail(400, 'InvalidParameter', message)

export type Rule =
  | { type: 'string'; min?: number; max?: number; pattern?: string; oneOf?: string[] }
  | { type: 'boolean' | 'number' }
  | { type: 'integer'; min: number; max: number }
  | { type: 'array'; items: Rule; min?: number; max?: number; unique?: boolean }
  /** `values`: the rule for every value; `strict`: nothing but `properties` */
  | { type: 'object'; properties?: Record<string, Rule>; required?: string[]; values?: Rule; strict?: boolean }
  | { anyOf: Rule[] }

/** The first fault, as `<path> <what>`, or undefined. */
export function check(rule: Rule, value: unknown, path = ''): string | undefined {
  if ('anyOf' in rule) return rule.anyOf.some((r) => !check(r, value)) ? undefined : `${path} must match a schema in anyOf`
  const bad = (what: string) => `${path.slice(0, 256)} ${what}`
  switch (rule.type) {
    case 'boolean':
      return typeof value === 'boolean' ? undefined : bad('must be boolean')
    case 'number':
      return Number.isFinite(value) ? undefined : bad('must be number')
    case 'integer':
      if (!Number.isInteger(value)) return bad('must be integer')
      if ((value as number) < rule.min) return bad(`must be >= ${rule.min}`)
      return (value as number) > rule.max ? bad(`must be <= ${rule.max}`) : undefined
    case 'string': {
      if (typeof value !== 'string') return bad('must be string')
      const length = value.length > (rule.max ?? 0) ? [...value].length : value.length
      if (rule.max !== undefined && length > rule.max) return bad(`must NOT have more than ${rule.max} characters`)
      if (rule.min !== undefined && length < rule.min) return bad(`must NOT have fewer than ${rule.min} characters`)
      if (rule.pattern && !new RegExp(rule.pattern, 'u').test(value)) return bad(`must match pattern "${rule.pattern}"`)
      return rule.oneOf && !rule.oneOf.includes(value) ? bad('must be equal to one of the allowed values') : undefined
    }
    case 'array': {
      if (!Array.isArray(value)) return bad('must be array')
      if (rule.max !== undefined && value.length > rule.max) return bad(`must NOT have more than ${rule.max} items`)
      if (rule.min !== undefined && value.length < rule.min) return bad(`must NOT have fewer than ${rule.min} items`)
      for (let i = 0; i < value.length; i++) {
        const fault = check(rule.items, value[i], `${path}/${i}`)
        if (fault) return fault
      }
      return rule.unique && new Set(value).size < value.length ? bad('must NOT have duplicate items') : undefined
    }
    case 'object': {
      if (!isObject(value)) return bad('must be object')
      const absent = rule.required?.find((k) => !Object.hasOwn(value, k))
      if (absent) return bad(`must have required property '${absent}'`)
      for (const [k, v] of Object.entries(value)) {
        const own = rule.properties && Object.hasOwn(rule.properties, k) ? rule.properties[k] : undefined
        if (!own && rule.strict) return bad('must NOT have additional properties')
        const fault = own ? check(own, v, `${path}/${k}`) : rule.values && check(rule.values, v, `${path}/${k}`)
        if (fault) return fault
      }
    }
  }
  return undefined
}
