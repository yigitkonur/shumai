import * as path from 'path'
import { pathToFileURL } from 'url'
import type { ExternalObjectEntry } from '../s3/external-ro'
import { foldForPathMatch } from './filter'
import type {
  ExternalMappedObject,
  ExternalMapperContext,
  ExternalMetadataPrimitive,
  ExternalSyncConfig,
  ExternalSyncMapperFn,
  ExternalSyncMetadataRule,
} from './types'

const EXTENSION_MIME_MAP: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.docm': 'application/vnd.ms-word.document.macroEnabled.12',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xlsm': 'application/vnd.ms-excel.sheet.macroEnabled.12',
  '.xlsb': 'application/vnd.ms-excel.sheet.binary.macroEnabled.12',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.pptm': 'application/vnd.ms-powerpoint.presentation.macroEnabled.12',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.rtf': 'application/rtf',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.svg': 'image/svg+xml',
  '.heic': 'image/heic',
  '.psd': 'image/vnd.adobe.photoshop',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska',
  '.wmv': 'video/x-ms-wmv',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.mts': 'video/mp2t',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.glb': 'model/gltf-binary',
  '.obj': 'model/obj',
  '.stl': 'model/stl',
  '.fbx': 'application/octet-stream',
  '.dwg': 'image/vnd.dwg',
  '.dxf': 'image/vnd.dxf',
  '.kml': 'application/vnd.google-earth.kml+xml',
  '.kmz': 'application/vnd.google-earth.kmz',
}

export function inferMediaTypeFromFilename(filename: string): string {
  const ext = path.posix.extname(filename).toLowerCase()
  if (ext && ext in EXTENSION_MIME_MAP) {
    return EXTENSION_MIME_MAP[ext]
  }
  return 'application/octet-stream'
}

interface CompiledMetadataRule {
  raw: ExternalSyncMetadataRule
  pathRegex?: RegExp
  extensions?: Set<string>
  extractors: Array<{
    fieldKey: string
    regex: RegExp
    group: number
    transform?: 'upper' | 'lower' | 'trim'
  }>
}

function compileRule(rule: ExternalSyncMetadataRule): CompiledMetadataRule {
  const extensions = rule.matchExtensions
    ? new Set(
        rule.matchExtensions.map((e) => {
          const lower = e.toLowerCase()
          return lower.startsWith('.') ? lower : `.${lower}`
        }),
      )
    : undefined

  const extractors = Object.entries(rule.extract ?? {}).map(([fieldKey, spec]) => ({
    fieldKey,
    regex: new RegExp(spec.regex, 'iu'),
    group: spec.group ?? 1,
    transform: spec.transform,
  }))

  return {
    raw: rule,
    pathRegex: rule.matchPathRegex ? new RegExp(rule.matchPathRegex, 'iu') : undefined,
    extensions,
    extractors,
  }
}

export function compileRulesMapper(
  rules?: ExternalSyncMetadataRule[],
): (obj: ExternalObjectEntry, context: ExternalMapperContext) => ExternalMappedObject {
  if (!rules || rules.length === 0) {
    return () => ({})
  }

  const compiled = rules.map(compileRule)

  return (obj: ExternalObjectEntry, context: ExternalMapperContext): ExternalMappedObject => {
    const ext = path.posix.extname(context.defaultName).toLowerCase()
    let foldedKey: string | null = null
    const getFolded = () => {
      if (foldedKey === null) {
        foldedKey = foldForPathMatch(obj.key)
      }
      return foldedKey
    }

    const metadata: Record<string, ExternalMetadataPrimitive> = {}
    let folderPrefix: string[] | undefined

    for (const rule of compiled) {
      if (rule.raw.matchPrefix && !obj.key.startsWith(rule.raw.matchPrefix)) {
        continue
      }
      if (rule.extensions && !rule.extensions.has(ext)) {
        continue
      }
      if (rule.pathRegex) {
        const target = rule.raw.rawMatch ? obj.key : getFolded()
        if (!rule.pathRegex.test(target)) {
          continue
        }
      }

      if (rule.raw.set) {
        for (const [k, v] of Object.entries(rule.raw.set)) {
          metadata[k] = v
        }
      }

      for (const extractor of rule.extractors) {
        const match = extractor.regex.exec(obj.key)
        const captured = match?.[extractor.group]
        if (captured !== undefined && captured !== '') {
          let value = captured.trim()
          if (extractor.transform === 'upper') value = value.toUpperCase()
          else if (extractor.transform === 'lower') value = value.toLowerCase()
          metadata[extractor.fieldKey] = value
        }
      }

      if (rule.raw.folderPrefix && rule.raw.folderPrefix.length > 0) {
        folderPrefix = rule.raw.folderPrefix
      }

      if (rule.raw.stopOnMatch) {
        break
      }
    }

    return {
      metadata,
      folderPath: folderPrefix ? [...folderPrefix, ...context.defaultFolderPath] : undefined,
    }
  }
}

export async function loadMapperModule(
  modulePath: string,
  baseDir?: string,
): Promise<ExternalSyncMapperFn> {
  const resolvedPath = path.isAbsolute(modulePath)
    ? modulePath
    : path.resolve(baseDir || process.cwd(), modulePath)
  const mod: unknown = await import(pathToFileURL(resolvedPath).href)
  if (!mod || typeof mod !== 'object') {
    throw new Error(`Mapper module "${resolvedPath}" did not export an object`)
  }
  const record = mod as Record<string, unknown>
  const fn =
    typeof record.mapExternalObject === 'function'
      ? record.mapExternalObject
      : typeof record.default === 'function'
        ? record.default
        : null
  if (!fn) {
    throw new Error(
      `Mapper module "${resolvedPath}" must export a "mapExternalObject" or default function`,
    )
  }
  return fn as ExternalSyncMapperFn
}

export async function buildCompositeMapper(
  config: ExternalSyncConfig,
  options?: { configBaseDir?: string; customMapper?: ExternalSyncMapperFn },
): Promise<ExternalSyncMapperFn> {
  const rulesMapper = compileRulesMapper(config.metadataRules)
  const moduleMapper = config.mapperModule
    ? await loadMapperModule(config.mapperModule, options?.configBaseDir)
    : null
  const customMapper = options?.customMapper ?? null

  return async (
    obj: ExternalObjectEntry,
    context: ExternalMapperContext,
  ): Promise<ExternalMappedObject> => {
    const merged: ExternalMappedObject = { metadata: {} }

    const apply = (part: ExternalMappedObject | undefined) => {
      if (!part) return
      if (part.exclude) {
        merged.exclude = true
        merged.excludeReason = part.excludeReason || merged.excludeReason
      }
      if (part.folderPath) merged.folderPath = part.folderPath
      if (part.displayName) merged.displayName = part.displayName
      if (part.mediaType) merged.mediaType = part.mediaType
      if (part.metadata) {
        merged.metadata = { ...(merged.metadata ?? {}), ...part.metadata }
      }
    }

    apply(await rulesMapper(obj, context))
    if (merged.exclude) return merged

    if (moduleMapper) {
      apply(await moduleMapper(obj, context))
      if (merged.exclude) return merged
    }

    if (customMapper) {
      apply(await customMapper(obj, context))
    }

    return merged
  }
}
