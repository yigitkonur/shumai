import * as fs from 'fs'
import * as path from 'path'
import {
  AssetStatus,
  AssetType,
  MetadataFieldScope,
  prisma,
  type Prisma,
  type PrismaClient,
} from '@shumai/db'
import '@shumai/db/src/prisma-json-types'
import { logger } from '../logger'
import { getNextOptionColor } from '../metadata/metadata'
import { STORAGE_SOURCE_MODE_EXTERNAL_RO, type ExternalObjectEntry, type S3Service } from '../s3/s3'
import { getProxyType } from '../utils/mime'
import { compileExclusionFilter } from './filter'
import { buildCompositeMapper, inferMediaTypeFromFilename } from './mapper'
import {
  externalSyncConfigSchema,
  type ExternalMetadataPrimitive,
  type ExternalSyncConfig,
  type ExternalSyncFieldConfig,
  type ExternalSyncReport,
  type ExternalSyncRunOptions,
  type ExternalSyncState,
} from './types'

interface PreparedSyncItem {
  entry: ExternalObjectEntry
  folderSegments: string[]
  name: string
  mediaType: string
  metadata: Record<string, ExternalMetadataPrimitive>
}

interface EnsuredProjectContext {
  teamId: string
  projectId: string
  projectName: string
  rootFolderId: string
  creatorId: string | null
  fieldTypes: Map<string, ExternalSyncFieldConfig['type']>
  selectOptionsByField: Map<string, PrismaJson.SelectOption[]>
  dirtySelectFields: Set<string>
  metadataFieldsEnsured: number
}

function buildFieldConfig(field: ExternalSyncFieldConfig): PrismaJson.FieldConfig {
  switch (field.type) {
    case 'select': {
      const options: PrismaJson.SelectOption[] = []
      for (const opt of field.options ?? []) {
        options.push({
          id: opt.id,
          displayName: opt.displayName,
          color: opt.color || getNextOptionColor(options),
        })
      }
      return {
        name: field.name,
        type: 'select',
        select: { options },
      }
    }
    case 'selectMulti': {
      const options: PrismaJson.SelectOption[] = []
      for (const opt of field.options ?? []) {
        options.push({
          id: opt.id,
          displayName: opt.displayName,
          color: opt.color || getNextOptionColor(options),
        })
      }
      return {
        name: field.name,
        type: 'selectMulti',
        selectMulti: { options },
      }
    }
    case 'number':
      return { name: field.name, type: 'number', number: { scale: 0 } }
    case 'date':
      return {
        name: field.name,
        type: 'date',
        date: {
          displayFormat: 'iso',
          displayTimezone: false,
          includeTime: false,
          timeFormat: 'twenty_four_hour',
        },
      }
    case 'toggle':
      return { name: field.name, type: 'toggle', toggle: {} }
    case 'text':
    default:
      return { name: field.name, type: 'text', text: {} }
  }
}

function toMetadataValuePayload(
  fieldKey: string,
  rawValue: ExternalMetadataPrimitive,
  fieldType?: ExternalSyncFieldConfig['type'],
): {
  fieldKey: string
  stringValue: string | null
  numberValue: number | null
  booleanValue: boolean | null
  jsonValue: Prisma.InputJsonValue | undefined
  dateValue: Date | null
} {
  let stringValue: string | null = null
  let numberValue: number | null = null
  let booleanValue: boolean | null = null
  let jsonValue: Prisma.InputJsonValue | undefined = undefined
  let dateValue: Date | null = null

  if (rawValue === null || rawValue === undefined) {
    return { fieldKey, stringValue, numberValue, booleanValue, jsonValue, dateValue }
  }

  if (rawValue instanceof Date) {
    if (!isNaN(rawValue.getTime())) {
      dateValue = rawValue
    }
  } else if (typeof rawValue === 'number') {
    numberValue = rawValue
  } else if (typeof rawValue === 'boolean') {
    booleanValue = rawValue
  } else if (Array.isArray(rawValue)) {
    jsonValue = rawValue
  } else if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim()
    if (fieldType === 'date' && trimmed) {
      const parsed = new Date(trimmed)
      if (!isNaN(parsed.getTime())) {
        dateValue = parsed
      } else {
        stringValue = trimmed
      }
    } else if (trimmed.includes('T') && trimmed.includes('-')) {
      const parsed = new Date(trimmed)
      if (!isNaN(parsed.getTime())) {
        dateValue = parsed
      } else {
        stringValue = trimmed
      }
    } else {
      stringValue = trimmed
    }
  }

  return { fieldKey, stringValue, numberValue, booleanValue, jsonValue, dateValue }
}

function deriveFileTypeMetadata(
  mediaType: string,
  filename: string,
): {
  fileType: string
  proxyType: string | null
} {
  const proxyType = getProxyType(mediaType, filename)
  const fileType =
    proxyType === 'video'
      ? 'video'
      : proxyType === 'audio'
        ? 'audio'
        : proxyType === 'image'
          ? 'image'
          : proxyType === 'pdf'
            ? 'document'
            : 'file'
  return { fileType, proxyType }
}

function readStateFile(stateFile: string): ExternalSyncState | null {
  if (!fs.existsSync(stateFile)) return null
  const raw = fs.readFileSync(stateFile, 'utf8')
  const parsed: unknown = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || (parsed as { version?: unknown }).version !== 1) {
    return null
  }
  return parsed as ExternalSyncState
}

function writeStateFile(stateFile: string, state: ExternalSyncState): void {
  const dir = path.dirname(stateFile)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  const tmpPath = `${stateFile}.tmp`
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', 'utf8')
  fs.renameSync(tmpPath, stateFile)
}

export class ExternalS3Syncer {
  constructor(
    private readonly s3: S3Service,
    private readonly prismaClient: PrismaClient = prisma,
  ) {}

  async ensureProjectAndFields(config: ExternalSyncConfig): Promise<EnsuredProjectContext> {
    // Find existing team (prefer explicit teamName, otherwise single-team default)
    let team = config.teamName
      ? await this.prismaClient.team.findFirst({ where: { name: config.teamName } })
      : await this.prismaClient.team.findFirst({ orderBy: { id: 'asc' } })

    if (!team) {
      team = await this.prismaClient.team.create({
        data: {
          name: config.teamName || 'Default Team',
          settings: {
            transcode: {
              videoStrategy: 'best_match',
              videoResolutions: ['480p', '720p', '1080p', '1440p', '2160p'],
              hardwareAcceleration: 'off',
              threads: 0,
            },
          },
        },
      })
    }

    // Find an existing owner member if present; never create a synthetic user unless ownerEmail is set
    const ownerMember = await this.prismaClient.teamMember.findFirst({
      where: { teamId: team.id, role: 'owner' },
      orderBy: { id: 'asc' },
    })

    let creatorId: string | null = ownerMember?.userId ?? null
    if (!creatorId && config.ownerEmail) {
      let user = await this.prismaClient.user.findUnique({
        where: { email: config.ownerEmail },
      })
      if (!user) {
        user = await this.prismaClient.user.create({
          data: {
            email: config.ownerEmail,
            name: config.ownerName || config.ownerEmail.split('@')[0] || 'Archive Admin',
            emailVerified: true,
          },
        })
      }
      creatorId = user.id
      await this.prismaClient.teamMember.upsert({
        where: {
          teamIdUserId: { teamId: team.id, userId: user.id },
        },
        create: {
          teamId: team.id,
          userId: user.id,
          role: 'owner',
          scope: 'team',
        },
        update: {},
      })
    }

    const desiredProjectName = config.projectName || 'External Archive'
    let project = config.projectId
      ? await this.prismaClient.project.findUnique({ where: { id: config.projectId } })
      : await this.prismaClient.project.findFirst({
          where: { teamId: team.id, name: desiredProjectName },
        })

    if (!project) {
      project = await this.prismaClient.$transaction(async (tx) => {
        const created = await tx.project.create({
          data: {
            name: desiredProjectName,
            teamId: team.id,
            enableNotification: false,
          },
        })

        const rootFolder = await tx.asset.create({
          data: {
            name: 'root',
            type: AssetType.root,
            status: AssetStatus.processed,
            projectId: created.id,
          },
        })

        const shareRoot = await tx.asset.create({
          data: {
            name: 'share_root',
            type: AssetType.share_root,
            status: AssetStatus.processed,
            projectId: created.id,
          },
        })

        return tx.project.update({
          where: { id: created.id },
          data: {
            rootFolderId: rootFolder.id,
            shareRootId: shareRoot.id,
          },
        })
      })
    }

    if (!project.rootFolderId) {
      const rootFolder = await this.prismaClient.asset.create({
        data: {
          name: 'root',
          type: AssetType.root,
          status: AssetStatus.processed,
          projectId: project.id,
        },
      })
      project = await this.prismaClient.project.update({
        where: { id: project.id },
        data: { rootFolderId: rootFolder.id },
      })
    }

    // Ensure existing team owners are project members
    const teamOwners = await this.prismaClient.teamMember.findMany({
      where: { teamId: team.id, role: 'owner' },
    })
    for (const tm of teamOwners) {
      await this.prismaClient.projectMember.upsert({
        where: {
          projectIdTeamMemberId: { projectId: project.id, teamMemberId: tm.id },
        },
        create: {
          projectId: project.id,
          teamMemberId: tm.id,
          role: 'owner',
        },
        update: {},
      })
    }

    // Ensure configured custom metadata fields exist
    const fieldTypes = new Map<string, ExternalSyncFieldConfig['type']>()
    const selectOptionsByField = new Map<string, PrismaJson.SelectOption[]>()
    const dirtySelectFields = new Set<string>()
    let metadataFieldsEnsured = 0

    for (const field of config.metadataFields ?? []) {
      fieldTypes.set(field.key, field.type)
      const existing = await this.prismaClient.metadataField.findUnique({
        where: { key: field.key },
      })
      const baseConfig = buildFieldConfig(field)
      if (!existing) {
        const scope = field.scope === 'TEAM' ? MetadataFieldScope.TEAM : MetadataFieldScope.PROJECT
        await this.prismaClient.metadataField.create({
          data: {
            key: field.key,
            scope,
            teamId: team.id,
            projectId: scope === MetadataFieldScope.PROJECT ? project.id : null,
            readOnly: field.readOnly ?? false,
            description: field.description ?? '',
            config: baseConfig,
          },
        })
        if (field.type === 'select') {
          selectOptionsByField.set(field.key, [...(baseConfig.select?.options ?? [])])
        } else if (field.type === 'selectMulti') {
          selectOptionsByField.set(field.key, [...(baseConfig.selectMulti?.options ?? [])])
        }
      } else {
        const existingCfg = (existing.config ?? {}) as PrismaJson.FieldConfig
        if (field.type === 'select') {
          const merged = [...(existingCfg.select?.options ?? [])]
          const seen = new Set(merged.map((o) => o.id))
          for (const opt of baseConfig.select?.options ?? []) {
            if (!seen.has(opt.id)) {
              merged.push(opt)
              seen.add(opt.id)
              dirtySelectFields.add(field.key)
            }
          }
          selectOptionsByField.set(field.key, merged)
        } else if (field.type === 'selectMulti') {
          const merged = [...(existingCfg.selectMulti?.options ?? [])]
          const seen = new Set(merged.map((o) => o.id))
          for (const opt of baseConfig.selectMulti?.options ?? []) {
            if (!seen.has(opt.id)) {
              merged.push(opt)
              seen.add(opt.id)
              dirtySelectFields.add(field.key)
            }
          }
          selectOptionsByField.set(field.key, merged)
        }
      }
      metadataFieldsEnsured++
    }

    return {
      teamId: team.id,
      projectId: project.id,
      projectName: project.name,
      rootFolderId: project.rootFolderId!,
      creatorId,
      fieldTypes,
      selectOptionsByField,
      dirtySelectFields,
      metadataFieldsEnsured,
    }
  }

  private ensureSelectOptionRegistered(
    ctx: EnsuredProjectContext,
    fieldKey: string,
    rawValue: ExternalMetadataPrimitive,
  ): void {
    const fieldType = ctx.fieldTypes.get(fieldKey)
    if (fieldType !== 'select' && fieldType !== 'selectMulti') return
    const values =
      typeof rawValue === 'string'
        ? [rawValue]
        : Array.isArray(rawValue)
          ? rawValue.filter((v): v is string => typeof v === 'string')
          : []
    if (values.length === 0) return

    const options = ctx.selectOptionsByField.get(fieldKey) ?? []
    let changed = false
    for (const val of values) {
      const trimmed = val.trim()
      if (!trimmed) continue
      const exists = options.some((o) => o.id === trimmed)
      if (!exists) {
        options.push({
          id: trimmed,
          displayName: trimmed,
          color: getNextOptionColor(options),
        })
        changed = true
      }
    }
    if (changed) {
      ctx.selectOptionsByField.set(fieldKey, options)
      ctx.dirtySelectFields.add(fieldKey)
    }
  }

  private async flushSelectOptions(ctx: EnsuredProjectContext): Promise<void> {
    for (const fieldKey of ctx.dirtySelectFields) {
      const field = await this.prismaClient.metadataField.findUnique({ where: { key: fieldKey } })
      if (!field) continue
      const existingCfg = (field.config ?? {}) as PrismaJson.FieldConfig
      const fieldType = ctx.fieldTypes.get(fieldKey)
      const options = ctx.selectOptionsByField.get(fieldKey) ?? []
      const updatedCfg: PrismaJson.FieldConfig =
        fieldType === 'selectMulti'
          ? {
              ...existingCfg,
              name: existingCfg.name ?? fieldKey,
              type: 'selectMulti',
              selectMulti: { ...(existingCfg.selectMulti ?? {}), options },
            }
          : {
              ...existingCfg,
              name: existingCfg.name ?? fieldKey,
              type: 'select',
              select: { ...(existingCfg.select ?? {}), options },
            }
      await this.prismaClient.metadataField.update({
        where: { key: fieldKey },
        data: { config: updatedCfg },
      })
    }
    ctx.dirtySelectFields.clear()
  }

  private async loadFolderCache(projectId: string): Promise<Map<string, string>> {
    const folders = await this.prismaClient.asset.findMany({
      where: {
        projectId,
        type: AssetType.folder,
        isDeleted: false,
      },
      select: {
        id: true,
        parentId: true,
        name: true,
      },
    })
    const cache = new Map<string, string>()
    for (const f of folders) {
      if (f.parentId) {
        cache.set(`${f.parentId}\0${f.name}`, f.id)
      }
    }
    return cache
  }

  private async ensureFoldersForBatch(
    ctx: EnsuredProjectContext,
    folderCache: Map<string, string>,
    folderPaths: string[][],
  ): Promise<number> {
    let maxDepth = 0
    for (const segments of folderPaths) {
      if (segments.length > maxDepth) maxDepth = segments.length
    }
    if (maxDepth === 0) return 0

    let createdTotal = 0

    // Create missing folders level by level so parentIds are always resolved in O(depth) queries
    for (let depth = 0; depth < maxDepth; depth++) {
      const missingByKey = new Map<string, { parentId: string; name: string }>()

      for (const segments of folderPaths) {
        if (depth >= segments.length) continue
        let parentId = ctx.rootFolderId
        let parentResolved = true
        for (let i = 0; i < depth; i++) {
          const resolved = folderCache.get(`${parentId}\0${segments[i]}`)
          if (!resolved) {
            parentResolved = false
            break
          }
          parentId = resolved
        }
        if (!parentResolved) continue

        const name = segments[depth]
        const cacheKey = `${parentId}\0${name}`
        if (!folderCache.has(cacheKey) && !missingByKey.has(cacheKey)) {
          missingByKey.set(cacheKey, { parentId, name })
        }
      }

      if (missingByKey.size === 0) continue

      const toInsert = Array.from(missingByKey.values())
      // Batch insert in chunks of 500 to keep parameter counts well below PostgreSQL limits
      const chunkSize = 500
      for (let i = 0; i < toInsert.length; i += chunkSize) {
        const chunk = toInsert.slice(i, i + chunkSize)
        const created = await this.prismaClient.asset.createManyAndReturn({
          data: chunk.map((f) => ({
            name: f.name,
            type: AssetType.folder,
            status: AssetStatus.processed,
            parentId: f.parentId,
            projectId: ctx.projectId,
            creatorId: ctx.creatorId,
          })),
          select: {
            id: true,
            parentId: true,
            name: true,
          },
        })
        for (const row of created) {
          if (row.parentId) {
            folderCache.set(`${row.parentId}\0${row.name}`, row.id)
          }
        }
        createdTotal += created.length
      }
    }

    return createdTotal
  }

  private resolveParentId(
    rootFolderId: string,
    folderCache: Map<string, string>,
    segments: string[],
  ): string {
    let parentId = rootFolderId
    for (const seg of segments) {
      const next = folderCache.get(`${parentId}\0${seg}`)
      if (!next) {
        throw new Error(`Missing folder "${seg}" under parent "${parentId}"`)
      }
      parentId = next
    }
    return parentId
  }

  private async ingestBatch(
    ctx: EnsuredProjectContext,
    folderCache: Map<string, string>,
    bucket: string,
    items: PreparedSyncItem[],
    assetStatus: AssetStatus,
  ): Promise<{
    createdCount: number
    updatedCount: number
    skippedUnchangedCount: number
    foldersCreated: number
    metadataValuesWritten: number
  }> {
    if (items.length === 0) {
      return {
        createdCount: 0,
        updatedCount: 0,
        skippedUnchangedCount: 0,
        foldersCreated: 0,
        metadataValuesWritten: 0,
      }
    }

    // Deduplicate within the batch by virtualKey (last wins)
    const dedupMap = new Map<string, PreparedSyncItem>()
    for (const item of items) {
      dedupMap.set(item.entry.virtualKey, item)
    }
    const uniqueItems = Array.from(dedupMap.values())

    const foldersCreated = await this.ensureFoldersForBatch(
      ctx,
      folderCache,
      uniqueItems.map((i) => i.folderSegments),
    )

    const virtualKeys = uniqueItems.map((i) => i.entry.virtualKey)
    const existingKeys = await this.prismaClient.storageKey.findMany({
      where: { key: { in: virtualKeys } },
      select: {
        id: true,
        key: true,
        externalEtag: true,
        assets: {
          where: { projectId: ctx.projectId, isDeleted: false },
          select: {
            id: true,
            sizeByte: true,
            parentId: true,
            name: true,
            mediaType: true,
          },
          take: 1,
        },
      },
    })

    const existingByKey = new Map(existingKeys.map((sk) => [sk.key, sk]))

    const newStorageItems: PreparedSyncItem[] = []
    const newAssetWithExistingKey: Array<{ item: PreparedSyncItem; storageKeyId: string }> = []
    const updateItems: Array<{
      item: PreparedSyncItem
      storageKeyId: string
      assetId: string
      parentId: string
    }> = []

    let skippedUnchangedCount = 0

    for (const item of uniqueItems) {
      const parentId = this.resolveParentId(ctx.rootFolderId, folderCache, item.folderSegments)
      const existingSk = existingByKey.get(item.entry.virtualKey)

      if (!existingSk) {
        newStorageItems.push(item)
        continue
      }

      const existingAsset = existingSk.assets[0]
      if (!existingAsset) {
        newAssetWithExistingKey.push({ item, storageKeyId: existingSk.id })
        continue
      }

      const sizeMatches = existingAsset.sizeByte === BigInt(item.entry.size)
      const etagMatches = (existingSk.externalEtag || '') === (item.entry.etag || '')
      const parentMatches = existingAsset.parentId === parentId
      const nameMatches = existingAsset.name === item.name

      if (sizeMatches && etagMatches && parentMatches && nameMatches) {
        skippedUnchangedCount++
        continue
      }

      updateItems.push({
        item,
        storageKeyId: existingSk.id,
        assetId: existingAsset.id,
        parentId,
      })
    }

    let createdCount = 0
    let updatedCount = 0
    let metadataValuesWritten = 0

    // 1. Batch-create new StorageKey rows and corresponding Asset + AssetMetadataValue rows
    const assetsToCreate: Array<{
      item: PreparedSyncItem
      storageKeyId: string
      parentId: string
    }> = []

    if (newStorageItems.length > 0) {
      const insertedKeys = await this.prismaClient.storageKey.createManyAndReturn({
        data: newStorageItems.map((item) => ({
          key: item.entry.virtualKey,
          sourceMode: STORAGE_SOURCE_MODE_EXTERNAL_RO,
          externalBucket: bucket,
          externalKey: item.entry.key,
          externalEtag: item.entry.etag || null,
        })),
        skipDuplicates: true,
        select: { id: true, key: true },
      })

      const keyIdMap = new Map(insertedKeys.map((k) => [k.key, k.id]))
      const missingAfterSkip = newStorageItems.filter((i) => !keyIdMap.has(i.entry.virtualKey))
      if (missingAfterSkip.length > 0) {
        const fetched = await this.prismaClient.storageKey.findMany({
          where: { key: { in: missingAfterSkip.map((i) => i.entry.virtualKey) } },
          select: { id: true, key: true },
        })
        for (const f of fetched) {
          keyIdMap.set(f.key, f.id)
        }
      }

      for (const item of newStorageItems) {
        const storageKeyId = keyIdMap.get(item.entry.virtualKey)
        if (!storageKeyId) continue
        const parentId = this.resolveParentId(ctx.rootFolderId, folderCache, item.folderSegments)
        assetsToCreate.push({ item, storageKeyId, parentId })
      }
    }

    for (const pair of newAssetWithExistingKey) {
      const parentId = this.resolveParentId(ctx.rootFolderId, folderCache, pair.item.folderSegments)
      assetsToCreate.push({
        item: pair.item,
        storageKeyId: pair.storageKeyId,
        parentId,
      })
    }

    if (assetsToCreate.length > 0) {
      const createdAssets = await this.prismaClient.asset.createManyAndReturn({
        data: assetsToCreate.map(({ item, storageKeyId, parentId }) => ({
          name: item.name,
          type: AssetType.file,
          mediaType: item.mediaType,
          sizeByte: BigInt(item.entry.size),
          status: assetStatus,
          parentId,
          projectId: ctx.projectId,
          storageKeyId,
          creatorId: ctx.creatorId,
        })),
        select: { id: true, storageKeyId: true },
      })

      const assetIdBySkId = new Map<string, string>()
      for (const a of createdAssets) {
        if (a.storageKeyId) assetIdBySkId.set(a.storageKeyId, a.id)
      }

      createdCount += createdAssets.length

      // Build metadata rows for all newly created assets
      const metaRows: Prisma.AssetMetadataValueCreateManyInput[] = []
      for (const { item, storageKeyId } of assetsToCreate) {
        const assetId = assetIdBySkId.get(storageKeyId)
        if (!assetId) continue

        const { fileType, proxyType } = deriveFileTypeMetadata(item.mediaType, item.name)
        const combinedMeta: Record<string, ExternalMetadataPrimitive> = {
          // eslint-disable-next-line @typescript-eslint/naming-convention
          file_size: item.entry.size,
          // eslint-disable-next-line @typescript-eslint/naming-convention
          file_type: fileType,
          ...(proxyType
            ? {
                // eslint-disable-next-line @typescript-eslint/naming-convention
                proxy_type: proxyType,
              }
            : {}),
          ...item.metadata,
        }

        for (const [fieldKey, val] of Object.entries(combinedMeta)) {
          if (val === undefined || val === null || val === '') continue
          this.ensureSelectOptionRegistered(ctx, fieldKey, val)
          const payload = toMetadataValuePayload(fieldKey, val, ctx.fieldTypes.get(fieldKey))
          metaRows.push({
            assetId,
            fieldKey: payload.fieldKey,
            stringValue: payload.stringValue,
            numberValue: payload.numberValue,
            booleanValue: payload.booleanValue,
            jsonValue: payload.jsonValue,
            dateValue: payload.dateValue,
          })
        }
      }

      if (metaRows.length > 0) {
        const metaChunkSize = 2000
        for (let i = 0; i < metaRows.length; i += metaChunkSize) {
          const chunk = metaRows.slice(i, i + metaChunkSize)
          const res = await this.prismaClient.assetMetadataValue.createMany({
            data: chunk,
            skipDuplicates: true,
          })
          metadataValuesWritten += res.count
        }
      }
    }

    // 2. Update changed assets (ETag / size / folder / name changed)
    for (const upd of updateItems) {
      await this.prismaClient.storageKey.update({
        where: { id: upd.storageKeyId },
        data: {
          externalBucket: bucket,
          externalKey: upd.item.entry.key,
          externalEtag: upd.item.entry.etag || null,
          sourceMode: STORAGE_SOURCE_MODE_EXTERNAL_RO,
        },
      })

      await this.prismaClient.asset.update({
        where: { id: upd.assetId },
        data: {
          name: upd.item.name,
          mediaType: upd.item.mediaType,
          sizeByte: BigInt(upd.item.entry.size),
          parentId: upd.parentId,
        },
      })

      const { fileType, proxyType } = deriveFileTypeMetadata(upd.item.mediaType, upd.item.name)
      const combinedMeta: Record<string, ExternalMetadataPrimitive> = {
        // eslint-disable-next-line @typescript-eslint/naming-convention
        file_size: upd.item.entry.size,
        // eslint-disable-next-line @typescript-eslint/naming-convention
        file_type: fileType,
        ...(proxyType
          ? {
              // eslint-disable-next-line @typescript-eslint/naming-convention
              proxy_type: proxyType,
            }
          : {}),
        ...upd.item.metadata,
      }

      for (const [fieldKey, val] of Object.entries(combinedMeta)) {
        if (val === undefined || val === null || val === '') continue
        this.ensureSelectOptionRegistered(ctx, fieldKey, val)
        const payload = toMetadataValuePayload(fieldKey, val, ctx.fieldTypes.get(fieldKey))
        await this.prismaClient.assetMetadataValue.upsert({
          where: {
            // eslint-disable-next-line @typescript-eslint/naming-convention
            assetId_fieldKey: {
              assetId: upd.assetId,
              fieldKey: payload.fieldKey,
            },
          },
          create: {
            assetId: upd.assetId,
            fieldKey: payload.fieldKey,
            stringValue: payload.stringValue,
            numberValue: payload.numberValue,
            booleanValue: payload.booleanValue,
            jsonValue: payload.jsonValue,
            dateValue: payload.dateValue,
          },
          update: {
            stringValue: payload.stringValue,
            numberValue: payload.numberValue,
            booleanValue: payload.booleanValue,
            jsonValue: payload.jsonValue,
            dateValue: payload.dateValue,
          },
        })
        metadataValuesWritten++
      }

      updatedCount++
    }

    return {
      createdCount,
      updatedCount,
      skippedUnchangedCount,
      foldersCreated,
      metadataValuesWritten,
    }
  }

  private async recomputeProjectFolderStats(projectId: string): Promise<void> {
    // Recompute direct child counts (`file_count`) and recursive file byte sums (`size_byte`)
    // for all folders & root in this project using a bottom-up primary-key CTE.
    await this.prismaClient.$executeRaw`
      WITH RECURSIVE file_ancestors AS (
        SELECT parent_id AS folder_id, size_byte
        FROM assets
        WHERE project_id = ${projectId}
          AND is_deleted = false
          AND type = 'file'::"AssetType"
          AND parent_id IS NOT NULL
        UNION ALL
        SELECT p.parent_id AS folder_id, fa.size_byte
        FROM file_ancestors fa
        INNER JOIN assets p ON p.id = fa.folder_id
        WHERE p.parent_id IS NOT NULL
          AND p.project_id = ${projectId}
          AND p.is_deleted = false
      ),
      subtree_sizes AS (
        SELECT folder_id, COALESCE(SUM(size_byte), 0)::bigint AS total_bytes
        FROM file_ancestors
        GROUP BY folder_id
      ),
      direct_counts AS (
        SELECT parent_id AS folder_id, COUNT(*)::int AS cnt
        FROM assets
        WHERE project_id = ${projectId}
          AND is_deleted = false
          AND parent_id IS NOT NULL
        GROUP BY parent_id
      ),
      target_folders AS (
        SELECT id
        FROM assets
        WHERE project_id = ${projectId}
          AND is_deleted = false
          AND type IN ('folder'::"AssetType", 'root'::"AssetType")
      )
      UPDATE assets a
      SET
        file_count = COALESCE(dc.cnt, 0),
        size_byte = COALESCE(ss.total_bytes, 0),
        updated_at = NOW()
      FROM target_folders tf
      LEFT JOIN direct_counts dc ON dc.folder_id = tf.id
      LEFT JOIN subtree_sizes ss ON ss.folder_id = tf.id
      WHERE a.id = tf.id;
    `
  }

  async sync(
    rawConfig: ExternalSyncConfig,
    options: ExternalSyncRunOptions = {},
  ): Promise<ExternalSyncReport> {
    const config = externalSyncConfigSchema.parse(rawConfig)

    if (!this.s3.listExternalObjectsPage) {
      throw new Error(
        'Configured storage service does not support listExternalObjectsPage. Configure EXTERNAL_RO_S3_* variables.',
      )
    }

    const startTime = performance.now()
    const dryRun = Boolean(options.dryRun)
    const limit =
      options.limit !== undefined && options.limit > 0 ? Math.floor(options.limit) : null
    const batchSize = config.batchSize ?? 500
    const pageSize = config.pageSize ?? 1000
    const assetStatus =
      config.assetStatus === 'uploaded' ? AssetStatus.uploaded : AssetStatus.processed

    const exclusionFilter = compileExclusionFilter(config.exclude)
    const mapper = await buildCompositeMapper(config, {
      configBaseDir: options.configBaseDir,
      customMapper: options.mapper,
    })

    const existingState =
      options.resume && options.stateFile ? readStateFile(options.stateFile) : null

    const ctx: EnsuredProjectContext = dryRun
      ? {
          teamId: 'dry-run',
          projectId: config.projectId || 'dry-run',
          projectName: config.projectName || 'External Archive',
          rootFolderId: 'dry-run-root',
          creatorId: null,
          fieldTypes: new Map(),
          selectOptionsByField: new Map(),
          dirtySelectFields: new Set(),
          metadataFieldsEnsured: 0,
        }
      : await this.ensureProjectAndFields(config)

    const folderCache = dryRun
      ? new Map<string, string>()
      : await this.loadFolderCache(ctx.projectId)

    let prefixIndex = existingState ? existingState.prefixIndex : 0
    let continuationToken: string | undefined = existingState?.continuationToken
    const completedPrefixes = new Set<string>(existingState?.completedPrefixes ?? [])

    let bucket = this.s3.getExternalReadOnlyBucket?.() || 'external-ro'
    let listedTotal = 0
    let directoryMarkersSkipped = 0
    let excludedCount = 0
    const excludedByReason: Record<string, number> = {}
    let nonExcludedCount = 0
    let createdCount = 0
    let updatedCount = 0
    let skippedUnchangedCount = 0
    let foldersCreated = 0
    let metadataValuesWritten = 0
    let errorsCount = 0
    let stoppedByLimit = false
    let s3ListMs = 0
    let dbWriteMs = 0
    let folderRollupMs = 0

    const recordExclusion = (reason: string) => {
      excludedCount++
      excludedByReason[reason] = (excludedByReason[reason] ?? 0) + 1
    }

    const pendingBatch: PreparedSyncItem[] = []

    const flushBatch = async () => {
      if (pendingBatch.length === 0) return
      const batch = pendingBatch.splice(0, pendingBatch.length)
      if (dryRun) {
        return
      }
      const dbStart = performance.now()
      const res = await this.ingestBatch(ctx, folderCache, bucket, batch, assetStatus)
      dbWriteMs += performance.now() - dbStart
      createdCount += res.createdCount
      updatedCount += res.updatedCount
      skippedUnchangedCount += res.skippedUnchangedCount
      foldersCreated += res.foldersCreated
      metadataValuesWritten += res.metadataValuesWritten
    }

    const persistState = (nextPrefixIdx: number, nextToken?: string) => {
      const state: ExternalSyncState = {
        version: 1,
        updatedAt: new Date().toISOString(),
        prefixIndex: nextPrefixIdx,
        continuationToken: nextToken,
        completedPrefixes: Array.from(completedPrefixes),
        cumulativeStats: {
          listedTotal: (existingState?.cumulativeStats.listedTotal ?? 0) + listedTotal,
          directoryMarkersSkipped:
            (existingState?.cumulativeStats.directoryMarkersSkipped ?? 0) + directoryMarkersSkipped,
          excludedCount: (existingState?.cumulativeStats.excludedCount ?? 0) + excludedCount,
          nonExcludedCount:
            (existingState?.cumulativeStats.nonExcludedCount ?? 0) + nonExcludedCount,
          createdCount: (existingState?.cumulativeStats.createdCount ?? 0) + createdCount,
          updatedCount: (existingState?.cumulativeStats.updatedCount ?? 0) + updatedCount,
          skippedUnchangedCount:
            (existingState?.cumulativeStats.skippedUnchangedCount ?? 0) + skippedUnchangedCount,
        },
      }
      if (options.stateFile && !dryRun) {
        writeStateFile(options.stateFile, state)
      }
      return state
    }

    let finalResumePrefixIndex = prefixIndex
    let finalResumeToken = continuationToken

    while (prefixIndex < config.prefixes.length && !stoppedByLimit) {
      const prefix = config.prefixes[prefixIndex]
      let pageToken = continuationToken
      continuationToken = undefined

      while (!stoppedByLimit) {
        const pageStartToken = pageToken
        const listStart = performance.now()
        const page = await this.s3.listExternalObjectsPage(prefix, {
          continuationToken: pageToken,
          maxKeys: pageSize,
        })
        s3ListMs += performance.now() - listStart
        bucket = page.bucket || bucket

        let stoppedMidPage = false

        for (const entry of page.items) {
          listedTotal++

          if (entry.key.endsWith('/')) {
            directoryMarkersSkipped++
            continue
          }

          const excl = exclusionFilter(entry.key)
          if (excl.excluded) {
            recordExclusion(excl.reason || 'excluded')
            continue
          }

          const rawParts = entry.key.split('/').filter(Boolean)
          if (rawParts.length === 0) {
            directoryMarkersSkipped++
            continue
          }

          const defaultName = rawParts[rawParts.length - 1]
          const defaultFolderPath = config.rootFolderName
            ? [config.rootFolderName, ...rawParts.slice(0, -1)]
            : rawParts.slice(0, -1)
          const defaultMediaType = inferMediaTypeFromFilename(defaultName)

          let mapped: Awaited<ReturnType<typeof mapper>>
          try {
            mapped = await mapper(entry, {
              defaultFolderPath,
              defaultName,
              defaultMediaType,
              configBaseDir: options.configBaseDir,
            })
          } catch (err) {
            errorsCount++
            logger.warn(
              { err, key: entry.key },
              'External sync mapper failed for object; skipping object',
            )
            continue
          }

          if (mapped.exclude) {
            recordExclusion(mapped.excludeReason || 'mapper:excluded')
            continue
          }

          if (limit !== null && nonExcludedCount >= limit) {
            stoppedByLimit = true
            stoppedMidPage = true
            break
          }

          nonExcludedCount++

          const folderSegments = (mapped.folderPath ?? defaultFolderPath)
            .map((s) => s.trim())
            .filter(Boolean)
          const name = (mapped.displayName || defaultName).trim() || defaultName
          const mediaType = mapped.mediaType || defaultMediaType

          pendingBatch.push({
            entry,
            folderSegments,
            name,
            mediaType,
            metadata: mapped.metadata ?? {},
          })

          if (pendingBatch.length >= batchSize) {
            await flushBatch()
          }

          if (limit !== null && nonExcludedCount >= limit) {
            stoppedByLimit = true
            // Check whether there are remaining unprocessed items on this same page
            const currentIdx = page.items.indexOf(entry)
            if (currentIdx < page.items.length - 1) {
              stoppedMidPage = true
            }
            break
          }
        }

        await flushBatch()

        if (stoppedMidPage) {
          // Save start-of-page token so resuming re-checks this page idempotently without skipping a single key
          finalResumePrefixIndex = prefixIndex
          finalResumeToken = pageStartToken
          persistState(finalResumePrefixIndex, finalResumeToken)
          break
        }

        if (page.isTruncated && page.nextContinuationToken) {
          pageToken = page.nextContinuationToken
          finalResumePrefixIndex = prefixIndex
          finalResumeToken = pageToken
          persistState(finalResumePrefixIndex, finalResumeToken)
        } else {
          completedPrefixes.add(prefix)
          prefixIndex++
          finalResumePrefixIndex = prefixIndex
          finalResumeToken = undefined
          persistState(finalResumePrefixIndex, finalResumeToken)
          break
        }

        if (options.onProgress) {
          options.onProgress({
            prefix,
            listedTotal,
            excludedCount,
            nonExcludedCount,
            createdCount,
            updatedCount,
            skippedUnchangedCount,
            elapsedMs: Math.round(performance.now() - startTime),
          })
        }
      }
    }

    await flushBatch()

    if (!dryRun) {
      if (ctx.dirtySelectFields.size > 0) {
        await this.flushSelectOptions(ctx)
      }
      if (createdCount > 0 || updatedCount > 0) {
        const rollupStart = performance.now()
        await this.recomputeProjectFolderStats(ctx.projectId)
        folderRollupMs = performance.now() - rollupStart
      }
    }

    const completed = !stoppedByLimit && finalResumePrefixIndex >= config.prefixes.length
    const finalState = persistState(finalResumePrefixIndex, finalResumeToken)

    const totalMs = Math.max(1, performance.now() - startTime)
    const totalSec = totalMs / 1000

    return {
      bucket,
      projectId: ctx.projectId,
      projectName: ctx.projectName,
      prefixes: config.prefixes,
      dryRun,
      limit,
      listedTotal,
      directoryMarkersSkipped,
      excludedCount,
      excludedByReason,
      nonExcludedCount,
      createdCount,
      updatedCount,
      skippedUnchangedCount,
      foldersCreated,
      metadataFieldsEnsured: ctx.metadataFieldsEnsured,
      metadataValuesWritten,
      errorsCount,
      completed,
      stoppedByLimit,
      resumeState: finalState,
      timing: {
        totalMs: Math.round(totalMs),
        s3ListMs: Math.round(s3ListMs),
        dbWriteMs: Math.round(dbWriteMs),
        folderRollupMs: Math.round(folderRollupMs),
        objectsPerSec: Number((listedTotal / totalSec).toFixed(2)),
        nonExcludedPerSec: Number((nonExcludedCount / totalSec).toFixed(2)),
      },
      safetyAudit: {
        externalWriteCalls: 0,
        externalDeleteCalls: 0,
      },
    }
  }
}
