export const EXTERNAL_RO_PREFIX = 'ext-ro/'
export const STORAGE_SOURCE_MODE_MANAGED = 'managed'
export const STORAGE_SOURCE_MODE_EXTERNAL_RO = 'external_ro'

export type StorageSourceMode =
  typeof STORAGE_SOURCE_MODE_MANAGED | typeof STORAGE_SOURCE_MODE_EXTERNAL_RO

/**
 * Thrown whenever code attempts any write/mutation against an external read-only storage key.
 * Defense-in-depth alongside bucket-level read-only IAM/R2 tokens.
 */
export class ExternalReadOnlyError extends Error {
  readonly operation: string
  readonly key: string

  constructor(operation: string, key: string) {
    super(`Write operation "${operation}" is forbidden on external read-only storage key "${key}"`)
    this.name = 'ExternalReadOnlyError'
    this.operation = operation
    this.key = key
  }
}

export interface ExternalReadOnlyConfig {
  endpoint: string
  accessKeyId: string
  secretAccessKey: string
  bucket: string
  region?: string
  publicEndpoint?: string
}

export interface ExternalObjectEntry {
  key: string
  virtualKey: string
  size: number
  etag: string
  lastModified?: Date
}

export interface ExternalObjectPage {
  bucket: string
  items: ExternalObjectEntry[]
  isTruncated: boolean
  nextContinuationToken?: string
}

export function isExternalReadOnlyKey(key: string): boolean {
  return key.startsWith(EXTERNAL_RO_PREFIX)
}

export function isExternalReadOnlyPrefix(prefix: string): boolean {
  return (
    prefix === EXTERNAL_RO_PREFIX ||
    prefix === EXTERNAL_RO_PREFIX.slice(0, -1) ||
    prefix.startsWith(EXTERNAL_RO_PREFIX)
  )
}

export function stripExternalReadOnlyPrefix(key: string): string {
  if (!key.startsWith(EXTERNAL_RO_PREFIX)) {
    return key
  }
  return key.slice(EXTERNAL_RO_PREFIX.length)
}

export function toExternalReadOnlyKey(externalKey: string): string {
  const cleaned = externalKey.replace(/^\/+/, '')
  if (cleaned.startsWith(EXTERNAL_RO_PREFIX)) {
    return cleaned
  }
  return `${EXTERNAL_RO_PREFIX}${cleaned}`
}

export function isValidAssetStorageKey(key: string): boolean {
  if (!key || key.includes('..')) {
    return false
  }
  return key.startsWith('files/') || isExternalReadOnlyKey(key)
}

export function getExternalReadOnlyConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): ExternalReadOnlyConfig | null {
  const endpoint = env.EXTERNAL_RO_S3_ENDPOINT?.trim()
  const accessKeyId = env.EXTERNAL_RO_S3_ACCESS_KEY_ID?.trim()
  const secretAccessKey = env.EXTERNAL_RO_S3_SECRET_ACCESS_KEY?.trim()
  const bucket = env.EXTERNAL_RO_S3_BUCKET?.trim()

  if (!endpoint && !accessKeyId && !secretAccessKey && !bucket) {
    return null
  }

  if (!endpoint || !accessKeyId || !secretAccessKey || !bucket) {
    throw new Error(
      'Incomplete external read-only S3 configuration: EXTERNAL_RO_S3_ENDPOINT, EXTERNAL_RO_S3_ACCESS_KEY_ID, EXTERNAL_RO_S3_SECRET_ACCESS_KEY, and EXTERNAL_RO_S3_BUCKET must all be set together.',
    )
  }

  return {
    endpoint,
    accessKeyId,
    secretAccessKey,
    bucket,
    region: env.EXTERNAL_RO_S3_REGION?.trim() || 'auto',
    publicEndpoint: env.EXTERNAL_RO_S3_PUBLIC_ENDPOINT?.trim() || undefined,
  }
}
