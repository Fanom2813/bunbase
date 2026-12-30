/**
 * S3 access keys. With the default (public, local-dev) JWT secret bunbase uses
 * the Supabase CLI's own local S3 keys, so tooling written against
 * `supabase start` works unchanged. With any other JWT secret the keys are
 * derived from it, the same way the anon/service_role keys are: stable across
 * restarts, known to whoever holds the secret, and never the public defaults
 * on a deployed server.
 */
import { hmac } from '../../crypto.js'
import { DEFAULT_JWT_SECRET } from '../../types.js'

/** The Supabase CLI's local S3 access key id (`supabase status`). */
export const SUPABASE_LOCAL_S3_ACCESS_KEY_ID = '625729a08b95bf1b7ff351a663f3a23c'
/** The Supabase CLI's local S3 secret access key. */
export const SUPABASE_LOCAL_S3_SECRET_ACCESS_KEY = '850181e4652dd023b7a98c58ae0d2d34bd487ee0cc3254aed6eda37307425907'
/** The Supabase CLI's local S3 region. */
export const DEFAULT_S3_REGION = 'local'

/** Credentials for the S3 endpoint. */
export interface S3Credentials {
  accessKeyId: string
  secretAccessKey: string
  region: string
}

/**
 * The S3 credentials for a JWT secret, with any explicit values taking
 * precedence (config / BUNBASE_S3_* env vars).
 */
export async function deriveS3Credentials(
  jwtSecret: string = DEFAULT_JWT_SECRET,
  overrides: Partial<S3Credentials> = {}
): Promise<S3Credentials> {
  const region = overrides.region || DEFAULT_S3_REGION
  if (overrides.accessKeyId && overrides.secretAccessKey) {
    return { accessKeyId: overrides.accessKeyId, secretAccessKey: overrides.secretAccessKey, region }
  }
  if (jwtSecret === DEFAULT_JWT_SECRET) {
    return {
      accessKeyId: overrides.accessKeyId || SUPABASE_LOCAL_S3_ACCESS_KEY_ID,
      secretAccessKey: overrides.secretAccessKey || SUPABASE_LOCAL_S3_SECRET_ACCESS_KEY,
      region,
    }
  }
  return {
    accessKeyId: overrides.accessKeyId || hmac(jwtSecret, 'bunbase:s3:access-key-id').toHex().slice(0, 32),
    secretAccessKey: overrides.secretAccessKey || hmac(jwtSecret, 'bunbase:s3:secret-access-key').toHex(),
    region,
  }
}
