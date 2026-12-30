/** True when `v` is a JSON object: not null, not an array. */
export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** `v` when it is a JSON object, else null. */
export function asObject(v: unknown): Record<string, unknown> | null {
  return isObject(v) ? v : null
}
