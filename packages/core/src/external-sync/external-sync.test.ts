import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { prisma } from '@shumai/db'
import { setupTestDbHooks } from '@shumai/db/test'
import { AssetService } from '../asset/asset'
import {
  s3Service,
  STORAGE_SOURCE_MODE_EXTERNAL_RO,
  toExternalReadOnlyKey,
  type ExternalObjectEntry,
  type ExternalObjectPage,
  type S3Service,
} from '../s3/s3'
import { parseExternalSyncCliArgs } from './cli'
import { compileExclusionFilter, foldForPathMatch } from './filter'
import { compileRulesMapper, inferMediaTypeFromFilename } from './mapper'
import { ExternalS3Syncer } from './syncer'
import type { ExternalSyncConfig } from './types'

function createMockExternalS3(objectsByPrefix: Record<string, ExternalObjectEntry[]>): {
  s3: S3Service
  putSpy: ReturnType<typeof vi.fn>
  deleteSpy: ReturnType<typeof vi.fn>
  deletePrefixSpy: ReturnType<typeof vi.fn>
} {
  const putSpy = vi.fn().mockRejectedValue(new Error('putObject must never be called'))
  const deleteSpy = vi.fn().mockRejectedValue(new Error('deleteObject must never be called'))
  const deletePrefixSpy = vi.fn().mockRejectedValue(new Error('deletePrefix must never be called'))

  const s3: S3Service = {
    getObjectSize: vi.fn(),
    putObject: putSpy,
    getObject: vi.fn(),
    getObjectStream: vi.fn(),
    uploadStream: vi.fn(),
    copyObject: vi.fn(),
    downloadToFile: vi.fn(),
    deleteObject: deleteSpy,
    deletePrefix: deletePrefixSpy,
    headObject: vi.fn(),
    listObjects: vi.fn(),
    uploadFile: vi.fn(),
    uploadFileToKey: vi.fn(),
    presign: vi.fn().mockResolvedValue('https://signed.example.com/get'),
    presignMultipart: vi.fn(),
    abortMultipartUpload: vi.fn(),
    resolveInput: vi.fn(),
    getStoragePath: vi.fn(),
    getExternalReadOnlyBucket: () => 'test-external-bucket',
    listExternalObjectsPage: async (
      prefix: string,
      options?: { continuationToken?: string; maxKeys?: number },
    ): Promise<ExternalObjectPage> => {
      const all = objectsByPrefix[prefix] ?? []
      const start = options?.continuationToken ? Number(options.continuationToken) : 0
      const maxKeys = options?.maxKeys ?? 1000
      const slice = all.slice(start, start + maxKeys)
      const next = start + slice.length
      const isTruncated = next < all.length
      return {
        bucket: 'test-external-bucket',
        items: slice,
        isTruncated,
        nextContinuationToken: isTruncated ? String(next) : undefined,
      }
    },
  }

  return { s3, putSpy, deleteSpy, deletePrefixSpy }
}

function makeEntry(key: string, size: number, etag: string): ExternalObjectEntry {
  return {
    key,
    virtualKey: toExternalReadOnlyKey(key),
    size,
    etag,
    lastModified: new Date('2026-06-15T10:00:00Z'),
  }
}

describe('External sync filter, mapper, and CLI parser', () => {
  it('folds Turkish and Unicode diacritics plus CamelCase boundaries consistently', () => {
    expect(foldForPathMatch('İşeGirişBelgeleri')).toBe('ise giris belgeleri')
    expect(foldForPathMatch('ÖzlükBilgileri/MaaşBordro.pdf')).toBe(
      'ozluk bilgileri/maas bordro.pdf',
    )
    expect(foldForPathMatch('Yıllıkİzinler')).toBe('yillik izinler')
  })

  it('excludes configured prefixes, extensions, filenames, segments, and filename patterns', () => {
    const filter = compileExclusionFilter({
      prefixes: ['_versions/', 'private-lib/'],
      extensions: ['.pst', '.msg', '.tmp'],
      filenames: ['Thumbs.db', '.DS_Store'],
      segmentRegexes: [{ name: 'hr_folder', pattern: '^(hr|payroll|ozluk bilgileri)$' }],
      pathRegexes: [{ name: 'cred', pattern: '(password|sifre)' }],
      filenameRegexes: [{ name: 'national_id', pattern: '(?<!\\d)[1-9]\\d{10}(?!\\d)' }],
    })

    expect(filter('_versions/old.pdf')).toEqual({ excluded: true, reason: 'prefix:_versions/' })
    expect(filter('docs/mailbox.PST')).toEqual({ excluded: true, reason: 'ext:.pst' })
    expect(filter('docs/Thumbs.db')).toEqual({ excluded: true, reason: 'filename:thumbs.db' })
    expect(filter('docs/ÖzlükBilgileri/form.pdf')).toEqual({
      excluded: true,
      reason: 'hr_folder',
    })
    expect(filter('docs/wifi_Şifreleri.txt')).toEqual({ excluded: true, reason: 'cred' })
    expect(filter('docs/scan_12345678901.pdf')).toEqual({
      excluded: true,
      reason: 'national_id',
    })
    expect(filter('docs/SOP-01_Quality_Manual.pdf')).toEqual({ excluded: false })
  })

  it('extracts structured metadata via declarative JSON rules and infers MIME types', () => {
    expect(inferMediaTypeFromFilename('manual.PDF')).toBe('application/pdf')
    expect(inferMediaTypeFromFilename('training.MOV')).toBe('video/quicktime')
    expect(inferMediaTypeFromFilename('unknown.xyz123')).toBe('application/octet-stream')

    /* eslint-disable @typescript-eslint/naming-convention */
    const mapper = compileRulesMapper([
      {
        matchPrefix: 'docs/',
        set: { doc_class: 'policy' },
      },
      {
        matchPathRegex: 'quality',
        set: { job_family: 'quality' },
        extract: {
          doc_code: { regex: '([A-Z]{2,4}-\\d{2,4})', group: 1, transform: 'upper' },
          revision: { regex: 'Rev[._-]?(\\d+)', group: 1 },
        },
      },
    ])

    const res = mapper(makeEntry('docs/Quality/PR-014_Safety_Rev03.pdf', 1200, 'e1'), {
      defaultFolderPath: ['docs', 'Quality'],
      defaultName: 'PR-014_Safety_Rev03.pdf',
      defaultMediaType: 'application/pdf',
    })
    expect(res.metadata).toEqual({
      doc_class: 'policy',
      job_family: 'quality',
      doc_code: 'PR-014',
      revision: '03',
    })
    /* eslint-enable @typescript-eslint/naming-convention */
  })

  it('parses CLI flags cleanly', () => {
    const parsed = parseExternalSyncCliArgs([
      '--config',
      '/tmp/sync.json',
      '--prefix=docs/',
      '-p',
      'media/',
      '--limit',
      '20000',
      '--state-file=/tmp/state.json',
      '--resume',
      '--dry-run',
      '--json',
    ])
    expect(parsed).toMatchObject({
      configPath: '/tmp/sync.json',
      prefixes: ['docs/', 'media/'],
      limit: 20000,
      stateFile: '/tmp/state.json',
      resume: true,
      dryRun: true,
      json: true,
    })
  })
})

describe('ExternalS3Syncer (real DB integration)', () => {
  setupTestDbHooks()

  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shumai-sync-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('imports hierarchy, metadata, and external_ro StorageKeys idempotently with zero external writes', async () => {
    const entries = [
      makeEntry('docs/Quality/', 0, 'dir'), // directory marker -> skipped
      makeEntry('docs/Quality/PR-001_Handbook.pdf', 5000, 'etag-1'),
      makeEntry('docs/Quality/Checklists/CL-02.docx', 2500, 'etag-2'),
      makeEntry('docs/HR/Payroll.xlsx', 9000, 'etag-hr'), // excluded
      makeEntry('docs/Mail/backup.pst', 12000, 'etag-pst'), // excluded
      makeEntry('media/Training/Intro.mp4', 45000, 'etag-3'),
    ]

    const { s3, putSpy, deleteSpy, deletePrefixSpy } = createMockExternalS3({
      'docs/': entries.filter((e) => e.key.startsWith('docs/')),
      'media/': entries.filter((e) => e.key.startsWith('media/')),
    })

    const syncer = new ExternalS3Syncer(s3, prisma)
    const config: ExternalSyncConfig = {
      prefixes: ['docs/', 'media/'],
      projectName: 'Generic Archive',
      exclude: {
        extensions: ['.pst'],
        segmentRegexes: [{ name: 'hr', pattern: '^hr$' }],
      },
      metadataFields: [
        {
          key: 'job_family',
          name: 'Job Family',
          type: 'select',
          options: [
            { id: 'quality', displayName: 'Quality' },
            { id: 'training', displayName: 'Training' },
          ],
        },
        { key: 'doc_code', name: 'Document Code', type: 'text' },
        { key: 'doc_date', name: 'Document Date', type: 'date' },
      ],
      /* eslint-disable @typescript-eslint/naming-convention */
      metadataRules: [
        {
          matchPathRegex: 'quality',
          set: { job_family: 'quality', doc_date: '2026-01-15' },
          extract: { doc_code: { regex: '([A-Z]{2}-\\d{2,3})', group: 1, transform: 'upper' } },
        },
        {
          matchPrefix: 'media/Training/',
          set: { job_family: 'training' },
        },
      ],
      /* eslint-enable @typescript-eslint/naming-convention */
    }

    const first = await syncer.sync(config)
    expect(first.completed).toBe(true)
    expect(first.listedTotal).toBe(6)
    expect(first.directoryMarkersSkipped).toBe(1)
    expect(first.excludedCount).toBe(2)
    expect(first.nonExcludedCount).toBe(3)
    expect(first.createdCount).toBe(3)
    expect(first.updatedCount).toBe(0)
    expect(first.skippedUnchangedCount).toBe(0)
    expect(first.safetyAudit).toEqual({ externalWriteCalls: 0, externalDeleteCalls: 0 })
    expect(putSpy).not.toHaveBeenCalled()
    expect(deleteSpy).not.toHaveBeenCalled()
    expect(deletePrefixSpy).not.toHaveBeenCalled()

    // Verify StorageKey rows carry external_ro provenance
    const storedKeys = await prisma.storageKey.findMany({
      where: { sourceMode: STORAGE_SOURCE_MODE_EXTERNAL_RO },
      orderBy: { key: 'asc' },
    })
    expect(storedKeys.map((k) => k.key)).toEqual([
      'ext-ro/docs/Quality/Checklists/CL-02.docx',
      'ext-ro/docs/Quality/PR-001_Handbook.pdf',
      'ext-ro/media/Training/Intro.mp4',
    ])
    expect(storedKeys[0].externalBucket).toBe('test-external-bucket')
    expect(storedKeys[0].externalKey).toBe('docs/Quality/Checklists/CL-02.docx')
    expect(storedKeys[0].externalEtag).toBe('etag-2')

    // Verify custom metadata + ngrams + folder rollups
    const pdfAsset = await prisma.asset.findFirst({
      where: { projectId: first.projectId, name: 'PR-001_Handbook.pdf' },
      include: { metadataValues: true },
    })
    expect(pdfAsset).not.toBeNull()
    expect(pdfAsset!.nameNgram.length).toBeGreaterThan(0)
    const metaMap = new Map(pdfAsset!.metadataValues.map((m) => [m.fieldKey, m]))
    expect(metaMap.get('job_family')?.stringValue).toBe('quality')
    expect(metaMap.get('doc_code')?.stringValue).toBe('PR-001')
    expect(metaMap.get('doc_date')?.dateValue?.toISOString().slice(0, 10)).toBe('2026-01-15')

    const project = await prisma.project.findUnique({
      where: { id: first.projectId },
      include: { rootFolder: true },
    })
    expect(Number(project?.rootFolder?.sizeByte)).toBe(5000 + 2500 + 45000)
    expect(project?.rootFolder?.fileCount).toBe(2) // 'docs' and 'media' top-level folders

    // Verify re-running is 100% idempotent (skips unchanged)
    const second = await syncer.sync(config)
    expect(second.createdCount).toBe(0)
    expect(second.updatedCount).toBe(0)
    expect(second.skippedUnchangedCount).toBe(3)

    // Verify changing ETag + size triggers an update in-place without duplicating
    entries[1] = makeEntry('docs/Quality/PR-001_Handbook.pdf', 6200, 'etag-1-v2')
    const { s3: s3Updated } = createMockExternalS3({
      'docs/': entries.filter((e) => e.key.startsWith('docs/')),
      'media/': entries.filter((e) => e.key.startsWith('media/')),
    })
    const third = await new ExternalS3Syncer(s3Updated, prisma).sync(config)
    expect(third.createdCount).toBe(0)
    expect(third.updatedCount).toBe(1)
    expect(third.skippedUnchangedCount).toBe(2)

    const updatedPdf = await prisma.asset.findUnique({
      where: { id: pdfAsset!.id },
      include: { storageKey: true },
    })
    expect(Number(updatedPdf?.sizeByte)).toBe(6200)
    expect(updatedPdf?.storageKey?.externalEtag).toBe('etag-1-v2')
  })

  it('supports resumable staged --limit sync across a single page without dropping or duplicating keys', async () => {
    const stateFile = path.join(tmpDir, 'sync-state.json')
    const pageItems = [
      makeEntry('archive/a.pdf', 100, 'e1'),
      makeEntry('archive/b.pdf', 200, 'e2'),
      makeEntry('archive/c.pdf', 300, 'e3'),
      makeEntry('archive/d.pdf', 400, 'e4'),
      makeEntry('archive/e.pdf', 500, 'e5'),
    ]
    const { s3 } = createMockExternalS3({ 'archive/': pageItems })
    const syncer = new ExternalS3Syncer(s3, prisma)
    const config: ExternalSyncConfig = {
      prefixes: ['archive/'],
      projectName: 'Staged Archive',
      pageSize: 5,
      batchSize: 2,
    }

    // Stage 1: stop mid-page at 3
    const stage1 = await syncer.sync(config, { limit: 3, stateFile })
    expect(stage1.completed).toBe(false)
    expect(stage1.stoppedByLimit).toBe(true)
    expect(stage1.createdCount).toBe(3)
    expect(fs.existsSync(stateFile)).toBe(true)

    // Stage 2: resume with higher limit -> imports remaining 2, skips 3 unchanged, zero drops
    const stage2 = await syncer.sync(config, { limit: 10, stateFile, resume: true })
    expect(stage2.completed).toBe(true)
    expect(stage2.stoppedByLimit).toBe(false)
    expect(stage2.createdCount).toBe(2)
    expect(stage2.skippedUnchangedCount).toBe(3)

    const totalAssets = await prisma.asset.count({
      where: { projectId: stage1.projectId, type: 'file', isDeleted: false },
    })
    expect(totalAssets).toBe(5)
  })

  it('isolates sibling external_ro keys on download URLs while allowing original and derived keys', async () => {
    const entries = [
      makeEntry('shared/alpha.pdf', 1000, 'ea'),
      makeEntry('shared/beta.pdf', 2000, 'eb'),
    ]
    const { s3 } = createMockExternalS3({ 'shared/': entries })
    const syncer = new ExternalS3Syncer(s3, prisma)
    const res = await syncer.sync({
      prefixes: ['shared/'],
      projectName: 'Download Isolation Test',
    })

    const alpha = await prisma.asset.findFirstOrThrow({
      where: { projectId: res.projectId, name: 'alpha.pdf' },
    })

    const assetSvc = new AssetService(prisma)
    const presignSpy = vi
      .spyOn(s3Service, 'presign')
      .mockResolvedValue('https://signed.example.com/get')

    try {
      // Exact external key for alpha is allowed
      const orig = await assetSvc.getDownloadUrlWithAsset(alpha.id, 'ext-ro/shared/alpha.pdf')
      expect(orig.assetId).toBe(alpha.id)

      // Derived artifact under files/<alpha.id>/... is allowed
      const derived = await assetSvc.getDownloadUrlWithAsset(
        alpha.id,
        `files/${alpha.id}/proxy.pdf`,
      )
      expect(derived.assetId).toBe(alpha.id)

      // Sibling file in the SAME external folder MUST be rejected!
      await expect(
        assetSvc.getDownloadUrlWithAsset(alpha.id, 'ext-ro/shared/beta.pdf'),
      ).rejects.toThrow('Key does not belong to this asset')
    } finally {
      presignSpy.mockRestore()
    }
  })
})
