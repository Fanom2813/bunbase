/** The auth server's rows as clients see them: Go's field names, order and times. */
import type { AmrEntry, Factor, Identity, Json, User } from './models.js'

/** RFC 3339 as Go writes it: no trailing zeros. */
export const goTime = (d: Date): string => d.toISOString().replace(/\.?0*Z$/, 'Z')
const times = (o: Record<string, Date | null>): Json => Object.fromEntries(Object.entries(o).filter(([, d]) => d).map(([k, d]) => [k, goTime(d!)]))
const given = (o: Record<string, string | null>): Json => Object.fromEntries(Object.entries(o).filter(([, v]) => v))

export const identityJson = (i: Identity): Json => ({
  identity_id: i.id, id: i.provider_id, user_id: i.user_id, ...(Object.keys(i.identity_data ?? {}).length > 0 ? { identity_data: i.identity_data } : {}), provider: i.provider,
  ...times({ last_sign_in_at: i.last_sign_in_at, created_at: i.created_at, updated_at: i.updated_at }), ...given({ email: i.email }),
})
export const factorJson = (f: Factor): Json => ({
  id: f.id, ...times({ created_at: f.created_at, updated_at: f.updated_at }), status: f.status, ...given({ friendly_name: f.friendly_name }), factor_type: f.factor_type,
  phone: f.phone ?? '', last_challenged_at: f.last_challenged_at ? goTime(f.last_challenged_at) : null, ...given({ web_authn_aaguid: f.web_authn_aaguid }),
  ...(f.last_webauthn_challenge_data ? { last_webauthn_challenge_data: f.last_webauthn_challenge_data } : {}),
})
export const userJson = (u: User): Json => ({
  id: u.id, aud: u.aud ?? '', role: u.role ?? '', email: u.email ?? '', ...times({ email_confirmed_at: u.email_confirmed_at, invited_at: u.invited_at }),
  phone: u.phone ?? '',
  ...times({ phone_confirmed_at: u.phone_confirmed_at, confirmation_sent_at: u.confirmation_sent_at, confirmed_at: u.confirmed_at, recovery_sent_at: u.recovery_sent_at }),
  ...given({ new_email: u.email_change }), ...times({ email_change_sent_at: u.email_change_sent_at }),
  ...given({ new_phone: u.phone_change }), ...times({ phone_change_sent_at: u.phone_change_sent_at, reauthentication_sent_at: u.reauthentication_sent_at, last_sign_in_at: u.last_sign_in_at }),
  app_metadata: u.raw_app_meta_data ?? {}, user_metadata: u.raw_user_meta_data ?? {}, ...(u.factors.length > 0 ? { factors: u.factors.map(factorJson) } : {}),
  identities: u.identities.map(identityJson), ...times({ created_at: u.created_at, updated_at: u.updated_at, banned_until: u.banned_until, deleted_at: u.deleted_at }),
  is_anonymous: u.is_anonymous,
})
export interface TokenAnswer {
  access_token: string
  token_type: 'bearer'
  expires_in: number
  expires_at: number
  refresh_token: string
  user: User
  provider_token?: string
  provider_refresh_token?: string
  weak_password?: { message: string; reasons: string[] }
  id_token?: string
}
export const tokenJson = (t: TokenAnswer): Json => ({
  access_token: t.access_token, token_type: t.token_type, expires_in: t.expires_in, expires_at: t.expires_at, refresh_token: t.refresh_token, user: userJson(t.user),
  ...given({ provider_token: t.provider_token ?? null, provider_refresh_token: t.provider_refresh_token ?? null }), ...(t.weak_password ? { weak_password: t.weak_password } : {}),
  ...given({ id_token: t.id_token ?? null }),
})

/** `url.Values.Encode`: sorted, and escaped as Go does. */
export const goEscape = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).replace(/%20/g, '+')
export const goQuery = (params: Iterable<[string, string]>): string => [...params].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${goEscape(k)}=${goEscape(v)}`).join('&')
/** `u` with these parameters set in its query and/or its fragment; the rest of it stays as written. */
export function withParams(u: string, query: Record<string, string> | null, fragment: Record<string, string> | null): string {
  const [, before, search = '', hash] = /^([^?#]*)(?:\?([^#]*))?(?:#([^]*))?$/.exec(u)!
  let q = search
  if (query) {
    const all = new URLSearchParams(search)
    for (const [k, v] of Object.entries(query)) all.set(k, v)
    q = goQuery(all)
  }
  const f = fragment ? goQuery(Object.entries(fragment)) : hash
  return `${before}${q ? `?${q}` : ''}${f ? `#${f}` : ''}`
}
