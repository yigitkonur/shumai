import { z } from 'zod'
import type { ExternalObjectEntry } from '../s3/external-ro'

export const namedPatternSchema = z.union([
  z.string().min(1),
  z.object({
    name: z.string().min(1).optional(),
    pattern: z.string().min(1),
  }),
])

export type NamedPattern = z.infer<typeof namedPatternSchema>

export const externalSyncExcludeSchema = z.object({
  prefixes: z.array(z.string().min(1)).optional(),
  extensions: z.array(z.string().min(1)).optional(),
  filenames: z.array(z.string().min(1)).optional(),
  segmentRegexes: z.array(namedPatternSchema).optional(),
  pathRegexes: z.array(namedPatternSchema).optional(),
  filenameRegexes: z.array(namedPatternSchema).optional(),
  foldDiacritics: z.boolean().optional(),
})

export type ExternalSyncExcludeConfig = z.infer<typeof externalSyncExcludeSchema>

export const externalSyncFieldOptionSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  color: z.string().min(1).optional(),
})

export const externalSyncFieldSchema = z.object({
  key: z.string().min(1),
  name: z.string().min(1),
  type: z.enum(['text', 'select', 'selectMulti', 'number', 'date', 'toggle']),
  description: z.string().optional(),
  readOnly: z.boolean().optional(),
  scope: z.enum(['TEAM', 'PROJECT']).optional(),
  options: z.array(externalSyncFieldOptionSchema).optional(),
})

export type ExternalSyncFieldConfig = z.infer<typeof externalSyncFieldSchema>

export const metadataExtractRuleSchema = z.object({
  regex: z.string().min(1),
  group: z.number().int().min(0).optional(),
  transform: z.enum(['upper', 'lower', 'trim']).optional(),
})

export const externalSyncMetadataRuleSchema = z.object({
  name: z.string().optional(),
  matchPrefix: z.string().optional(),
  matchPathRegex: z.string().optional(),
  rawMatch: z.boolean().optional(),
  matchExtensions: z.array(z.string().min(1)).optional(),
  set: z
    .record(
      z.string(),
      z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()]),
    )
    .optional(),
  extract: z.record(z.string(), metadataExtractRuleSchema).optional(),
  folderPrefix: z.array(z.string().min(1)).optional(),
  stopOnMatch: z.boolean().optional(),
})

export type ExternalSyncMetadataRule = z.infer<typeof externalSyncMetadataRuleSchema>

export const externalSyncConfigSchema = z.object({
  prefixes: z.array(z.string()).min(1),
  teamName: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  projectName: z.string().min(1).optional(),
  ownerEmail: z.string().email().optional(),
  ownerName: z.string().min(1).optional(),
  rootFolderName: z.string().min(1).optional(),
  assetStatus: z.enum(['uploaded', 'processed']).optional(),
  batchSize: z.number().int().min(1).max(2000).optional(),
  pageSize: z.number().int().min(1).max(1000).optional(),
  exclude: externalSyncExcludeSchema.optional(),
  metadataFields: z.array(externalSyncFieldSchema).optional(),
  metadataRules: z.array(externalSyncMetadataRuleSchema).optional(),
  mapperModule: z.string().min(1).optional(),
})

export type ExternalSyncConfig = z.infer<typeof externalSyncConfigSchema>

export type ExternalMetadataPrimitive = string | number | boolean | string[] | Date | null

export interface ExternalMappedObject {
  exclude?: boolean
  excludeReason?: string
  folderPath?: string[]
  displayName?: string
  mediaType?: string
  metadata?: Record<string, ExternalMetadataPrimitive>
}

export interface ExternalMapperContext {
  defaultFolderPath: string[]
  defaultName: string
  defaultMediaType: string
  configBaseDir?: string
}

export type ExternalSyncMapperFn = (
  obj: ExternalObjectEntry,
  context: ExternalMapperContext,
) => ExternalMappedObject | Promise<ExternalMappedObject>

export interface ExternalSyncState {
  version: 1
  updatedAt: string
  prefixIndex: number
  continuationToken?: string
  completedPrefixes: string[]
  cumulativeStats: {
    listedTotal: number
    directoryMarkersSkipped: number
    excludedCount: number
    nonExcludedCount: number
    createdCount: number
    updatedCount: number
    skippedUnchangedCount: number
  }
}

export interface ExternalSyncRunOptions {
  limit?: number
  dryRun?: boolean
  stateFile?: string
  resume?: boolean
  configBaseDir?: string
  mapper?: ExternalSyncMapperFn
  onProgress?: (progress: ExternalSyncProgress) => void
}

export interface ExternalSyncProgress {
  prefix: string
  listedTotal: number
  excludedCount: number
  nonExcludedCount: number
  createdCount: number
  updatedCount: number
  skippedUnchangedCount: number
  elapsedMs: number
}

export interface ExternalSyncReport {
  bucket: string
  projectId: string
  projectName: string
  prefixes: string[]
  dryRun: boolean
  limit: number | null
  listedTotal: number
  directoryMarkersSkipped: number
  excludedCount: number
  excludedByReason: Record<string, number>
  nonExcludedCount: number
  createdCount: number
  updatedCount: number
  skippedUnchangedCount: number
  foldersCreated: number
  metadataFieldsEnsured: number
  metadataValuesWritten: number
  errorsCount: number
  completed: boolean
  stoppedByLimit: boolean
  resumeState: ExternalSyncState
  timing: {
    totalMs: number
    s3ListMs: number
    dbWriteMs: number
    folderRollupMs: number
    objectsPerSec: number
    nonExcludedPerSec: number
  }
  safetyAudit: {
    externalWriteCalls: number
    externalDeleteCalls: number
  }
}
