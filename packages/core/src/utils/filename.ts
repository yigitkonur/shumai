import * as crypto from 'crypto'
import path from 'path'
import { isExternalReadOnlyKey } from '../s3/external-ro'

/**
 * Sanitize a filename for safe use as an S3 key segment.
 * - Replaces characters unsafe for S3/filesystems with '_'
 * - Trims leading/trailing whitespace and dots
 * - Falls back to 'file' if the result is empty
 */
export function sanitizeFilename(filename: string): string {
  // Replace NUL bytes, slashes, backslashes, and control characters
  // eslint-disable-next-line no-control-regex
  let safe = filename.replace(/[\x00-\x1f\x7f/\\]/g, '_')

  // Trim leading/trailing whitespace and dots
  safe = safe.replace(/^[\s.]+|[\s.]+$/g, '')

  // Collapse multiple underscores
  safe = safe.replace(/_+/g, '_')

  if (!safe) {
    return 'file'
  }

  return safe
}

/**
 * Extract the filename stem (without extension) from a storage key.
 * e.g. 'files/01ABC.../foo.mp4' → 'foo'
 *      'files/01ABC.../raw' → 'raw'
 */
export function stemFromKey(key: string): string {
  const basename = path.basename(key)
  const ext = path.extname(basename)
  return ext ? basename.slice(0, -ext.length) : basename
}

/**
 * Resolves the parent directory for derived artifacts (e.g. screenshots, proxies, annotations).
 *
 * - For external read-only keys (`ext-ro/...`), ALWAYS returns a managed primary-storage prefix
 *   (`files/<assetId>` or a deterministic hash under `files/ext-derived/<hash>`) so derived
 *   artifacts are never written back to the read-only source bucket.
 * - For managed keys, prefers the directory of the asset's storage key, falling back to
 *   `files/<assetId>` if the key has no directory prefix.
 *
 * e.g. 'files/01ABC.../video.mp4' → 'files/01ABC...'
 *      'ext-ro/sharepoint/a/b.pdf' (with assetId '01XYZ...') → 'files/01XYZ...'
 *      'video.mp4' (with assetId '01XYZ...') → 'files/01XYZ...'
 */
export function getDerivedArtifactDirectory(assetKey: string, assetId?: string | null): string {
  if (isExternalReadOnlyKey(assetKey)) {
    if (assetId) {
      return `files/${assetId}`
    }
    const digest = crypto.createHash('sha256').update(assetKey).digest('hex').slice(0, 24)
    return `files/ext-derived/${digest}`
  }

  const dir = path.posix.dirname(assetKey)
  if (dir === '.' || !dir) {
    return assetId ? `files/${assetId}` : ''
  }
  return dir
}

/**
 * Resolves the sibling directory for derived transcode outputs (posters, sprites, proxies, info.json).
 * - For external read-only keys (`ext-ro/...`), redirects to managed primary storage via
 *   `getDerivedArtifactDirectory` so derived files are never written to the read-only source.
 * - For managed keys, preserves the key's exact parent prefix (`''` when the key has no slash).
 */
export function getSiblingDerivedDirectory(assetKey: string, assetId?: string | null): string {
  if (isExternalReadOnlyKey(assetKey)) {
    return getDerivedArtifactDirectory(assetKey, assetId)
  }
  const lastSlashIndex = assetKey.lastIndexOf('/')
  return lastSlashIndex === -1 ? '' : assetKey.substring(0, lastSlashIndex)
}
