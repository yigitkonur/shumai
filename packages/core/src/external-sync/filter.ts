import * as path from 'path'
import type { ExternalSyncExcludeConfig, NamedPattern } from './types'

const COMBINING_MARKS_RE = /[\u0300-\u036f]/g
const CAMEL_LOWER_TO_UPPER_RE = /(?<=[\p{Ll}0-9])(?=[\p{Lu}])/gu
const CAMEL_ACRONYM_RE = /(?<=[\p{Lu}])(?=[\p{Lu}][\p{Ll}])/gu

/**
 * Splits CamelCase/acronym boundaries and folds Unicode + Turkish case/diacritics
 * (`İ`/`I`/`ı` → `i`, `ç`→`c`, `ğ`→`g`, `ö`→`o`, `ş`→`s`, `ü`→`u`, etc.)
 * so exclusion patterns match consistently across mixed-locale file paths.
 */
export function foldForPathMatch(input: string): string {
  const nfc = input.normalize('NFC')
  const split = nfc.replace(CAMEL_LOWER_TO_UPPER_RE, ' ').replace(CAMEL_ACRONYM_RE, ' ')
  const turkishFolded = split.replace(/İ/g, 'i').replace(/I/g, 'i').replace(/ı/g, 'i').toLowerCase()
  return turkishFolded.normalize('NFD').replace(COMBINING_MARKS_RE, '')
}

interface CompiledPattern {
  name: string
  regex: RegExp
}

function compilePatterns(
  patterns: NamedPattern[] | undefined,
  defaultPrefix: string,
): CompiledPattern[] {
  if (!patterns || patterns.length === 0) return []
  return patterns.map((entry, idx) => {
    if (typeof entry === 'string') {
      return {
        name: `${defaultPrefix}:${idx}`,
        regex: new RegExp(entry, 'iu'),
      }
    }
    return {
      name: entry.name || `${defaultPrefix}:${idx}`,
      regex: new RegExp(entry.pattern, 'iu'),
    }
  })
}

export interface ExclusionResult {
  excluded: boolean
  reason?: string
}

export type ExclusionFilterFn = (externalKey: string) => ExclusionResult

export function compileExclusionFilter(config?: ExternalSyncExcludeConfig): ExclusionFilterFn {
  if (!config) {
    return () => ({ excluded: false })
  }

  const fold = config.foldDiacritics !== false
  const prefixes = (config.prefixes ?? []).map((p) => p.replace(/^\/+/, ''))
  const extensions = new Set(
    (config.extensions ?? []).map((ext) => {
      const lower = ext.toLowerCase()
      return lower.startsWith('.') ? lower : `.${lower}`
    }),
  )
  const filenames = new Set((config.filenames ?? []).map((n) => n.toLowerCase()))
  const segmentPatterns = compilePatterns(config.segmentRegexes, 'segment')
  const pathPatterns = compilePatterns(config.pathRegexes, 'path')
  const filenamePatterns = compilePatterns(config.filenameRegexes, 'filename')

  return (externalKey: string): ExclusionResult => {
    for (const prefix of prefixes) {
      if (externalKey.startsWith(prefix)) {
        return { excluded: true, reason: `prefix:${prefix}` }
      }
    }

    const basename = path.posix.basename(externalKey)
    const lowerBasename = basename.toLowerCase()
    if (filenames.has(lowerBasename)) {
      return { excluded: true, reason: `filename:${lowerBasename}` }
    }

    const ext = path.posix.extname(lowerBasename)
    if (ext && extensions.has(ext)) {
      return { excluded: true, reason: `ext:${ext}` }
    }

    for (const pat of filenamePatterns) {
      if (pat.regex.test(basename)) {
        return { excluded: true, reason: pat.name }
      }
    }

    if (segmentPatterns.length > 0) {
      const segments = externalKey.split('/').filter(Boolean)
      for (const seg of segments) {
        const candidate = fold ? foldForPathMatch(seg) : seg
        for (const pat of segmentPatterns) {
          if (pat.regex.test(candidate)) {
            return { excluded: true, reason: pat.name }
          }
        }
      }
    }

    if (pathPatterns.length > 0) {
      const candidatePath = fold ? foldForPathMatch(externalKey) : externalKey
      for (const pat of pathPatterns) {
        if (pat.regex.test(candidatePath)) {
          return { excluded: true, reason: pat.name }
        }
      }
    }

    return { excluded: false }
  }
}
