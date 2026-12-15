import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3'
import {
  EXTERNAL_RO_PREFIX,
  ExternalReadOnlyError,
  getExternalReadOnlyConfigFromEnv,
  isExternalReadOnlyKey,
  isValidAssetStorageKey,
  LocalStorageService,
  S3StorageService,
  stripExternalReadOnlyPrefix,
  toExternalReadOnlyKey,
} from './s3'
import { getDerivedArtifactDirectory } from '../utils/filename'
import { getJpegKeyForWebp } from './preview-converter'

interface MockClientRecord {
  params: {
    endpoint?: string
    region?: string
    credentials?: { accessKeyId: string; secretAccessKey: string }
  }
  send: ReturnType<typeof vi.fn>
}

const createdClients: MockClientRecord[] = []
const getSignedUrlSpy = vi.fn()

vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>()
  return {
    ...actual,
    S3Client: class {
      send = vi.fn()
      constructor(readonly params: MockClientRecord['params']) {
        createdClients.push({ params, send: this.send })
      }
    },
  }
})

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn((client, command, options) => getSignedUrlSpy(client, command, options)),
}))

function createDualS3Service() {
  createdClients.length = 0
  const service = new S3StorageService(
    'https://derived.example.com',
    'derived-key',
    'derived-secret',
    'derived-bucket',
    'auto',
    undefined,
    {
      endpoint: 'https://source-ro.example.com',
      accessKeyId: 'ro-key',
      secretAccessKey: 'ro-secret',
      bucket: 'source-bucket',
      region: 'auto',
      publicEndpoint: 'https://public-source-ro.example.com',
    },
  )

  // Client creation order: [0] primary client, [1] externalRoClient, [2] externalRoPresignClient
  const primaryClient = createdClients[0]
  const externalRoClient = createdClients[1]
  const externalRoPresignClient = createdClients[2]

  return { service, primaryClient, externalRoClient, externalRoPresignClient }
}

describe('External read-only S3 storage routing and isolation', () => {
  let tmpDir: string

  beforeEach(() => {
    vi.clearAllMocks()
    createdClients.length = 0
    getSignedUrlSpy.mockReset()
    getSignedUrlSpy.mockResolvedValue('https://signed.example.com/object')
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shumai-ext-ro-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('key and env helpers', () => {
    it('identifies, strips, and constructs ext-ro virtual keys', () => {
      expect(EXTERNAL_RO_PREFIX).toBe('ext-ro/')
      expect(isExternalReadOnlyKey('ext-ro/docs/a.pdf')).toBe(true)
      expect(isExternalReadOnlyKey('files/123/a.pdf')).toBe(false)
      expect(stripExternalReadOnlyPrefix('ext-ro/docs/a.pdf')).toBe('docs/a.pdf')
      expect(stripExternalReadOnlyPrefix('files/123/a.pdf')).toBe('files/123/a.pdf')
      expect(toExternalReadOnlyKey('/docs/a.pdf')).toBe('ext-ro/docs/a.pdf')
      expect(toExternalReadOnlyKey('ext-ro/docs/a.pdf')).toBe('ext-ro/docs/a.pdf')
      expect(isValidAssetStorageKey('files/abc/test.pdf')).toBe(true)
      expect(isValidAssetStorageKey('ext-ro/docs/test.pdf')).toBe(true)
      expect(isValidAssetStorageKey('ext-ro/../secret')).toBe(false)
      expect(isValidAssetStorageKey('other/test.pdf')).toBe(false)
    })

    it('parses EXTERNAL_RO_S3_* env vars and rejects partial configuration', () => {
      expect(getExternalReadOnlyConfigFromEnv({})).toBeNull()

      const parsed = getExternalReadOnlyConfigFromEnv({
        EXTERNAL_RO_S3_ENDPOINT: 'https://r2.example.com',
        EXTERNAL_RO_S3_ACCESS_KEY_ID: 'ro-id',
        EXTERNAL_RO_S3_SECRET_ACCESS_KEY: 'ro-sec',
        EXTERNAL_RO_S3_BUCKET: 'archive-bucket',
        EXTERNAL_RO_S3_PUBLIC_ENDPOINT: 'https://pub.example.com',
      })
      expect(parsed).toEqual({
        endpoint: 'https://r2.example.com',
        accessKeyId: 'ro-id',
        secretAccessKey: 'ro-sec',
        bucket: 'archive-bucket',
        region: 'auto',
        publicEndpoint: 'https://pub.example.com',
      })

      expect(() =>
        getExternalReadOnlyConfigFromEnv({
          EXTERNAL_RO_S3_ENDPOINT: 'https://r2.example.com',
          EXTERNAL_RO_S3_BUCKET: 'archive-bucket',
        }),
      ).toThrow(/Incomplete external read-only S3 configuration/)
    })

    it('never places derived artifacts under ext-ro/', () => {
      const withId = getDerivedArtifactDirectory('ext-ro/archive/2026/report.pdf', 'asset01')
      expect(withId).toBe('files/asset01')
      expect(isExternalReadOnlyKey(withId)).toBe(false)

      const withoutId = getDerivedArtifactDirectory('ext-ro/archive/2026/report.pdf')
      expect(withoutId).toMatch(/^files\/ext-derived\/[a-f0-9]{24}$/)
      expect(isExternalReadOnlyKey(withoutId)).toBe(false)

      const jpegKey = getJpegKeyForWebp('ext-ro/archive/img.webp')
      expect(isExternalReadOnlyKey(jpegKey)).toBe(false)
      expect(jpegKey.startsWith('files/ext-derived/')).toBe(true)
      expect(jpegKey.endsWith('/img.jpeg')).toBe(true)
    })
  })

  describe('S3StorageService read routing for ext-ro/* keys', () => {
    it('routes getObject, getObjectStream, getObjectSize, headObject, and downloadToFile to externalRoClient with stripped key', async () => {
      const { service, primaryClient, externalRoClient } = createDualS3Service()

      /* eslint-disable @typescript-eslint/naming-convention */
      externalRoClient.send.mockImplementation(async (command: unknown) => {
        if (command instanceof HeadObjectCommand) {
          return {
            ContentLength: 4200,
            ContentType: 'application/pdf',
            LastModified: new Date('2026-01-02T03:04:05Z'),
            ETag: '"abc123"',
          }
        }
        /* eslint-enable @typescript-eslint/naming-convention */
        if (command instanceof GetObjectCommand) {
          return {
            ContentLength: 5,
            ContentType: 'application/pdf',
            Body: {
              transformToByteArray: async () => new Uint8Array([1, 2, 3, 4, 5]),
              transformToWebStream: () =>
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(new Uint8Array([65, 66, 67]))
                    controller.close()
                  },
                }),
              [Symbol.asyncIterator]: async function* () {
                yield Buffer.from('hello')
              },
            },
          }
        }
        return {}
      })

      const size = await service.getObjectSize('derived-bucket', 'ext-ro/folder/doc.pdf')
      expect(size).toBe(4200)

      const head = await service.headObject('derived-bucket', 'ext-ro/folder/doc.pdf')
      expect(head.key).toBe('ext-ro/folder/doc.pdf')
      expect(head.size).toBe(4200)
      expect(head.eTag).toBe('"abc123"')

      const obj = await service.getObject('derived-bucket', 'ext-ro/folder/doc.pdf')
      expect(obj.buffer).toEqual(Buffer.from([1, 2, 3, 4, 5]))
      expect(obj.contentType).toBe('application/pdf')

      const streamObj = await service.getObjectStream('derived-bucket', 'ext-ro/folder/doc.pdf')
      expect(await new Response(streamObj.stream).text()).toBe('ABC')

      const outFile = path.join(tmpDir, 'downloaded.pdf')
      await service.downloadToFile('derived-bucket', 'ext-ro/folder/doc.pdf', outFile)
      expect(fs.readFileSync(outFile, 'utf8')).toBe('hello')

      expect(primaryClient.send).not.toHaveBeenCalled()
      expect(externalRoClient.send).toHaveBeenCalledTimes(5)

      for (const [cmd] of externalRoClient.send.mock.calls) {
        expect(cmd.input).toMatchObject({
          Bucket: 'source-bucket',
          Key: 'folder/doc.pdf',
        })
      }
    })

    it('routes presign(GET) and presign(HEAD) to externalRoPresignClient/externalRoClient with stripped key', async () => {
      const { service, primaryClient, externalRoClient, externalRoPresignClient } =
        createDualS3Service()

      const publicUrl = await service.presign(
        'derived-bucket',
        'ext-ro/share/video.mp4',
        'GET',
        true,
        'video.mp4',
        false,
      )
      expect(publicUrl).toBe('https://signed.example.com/object')

      const internalUrl = await service.presign(
        'derived-bucket',
        'ext-ro/share/video.mp4',
        'HEAD',
        false,
        undefined,
        true,
      )
      expect(internalUrl).toBe('https://signed.example.com/object')

      expect(getSignedUrlSpy).toHaveBeenCalledTimes(2)
      const [firstClient, firstCmd] = getSignedUrlSpy.mock.calls[0]
      expect(firstClient.params.endpoint).toBe(externalRoPresignClient.params.endpoint)
      expect(firstCmd).toBeInstanceOf(GetObjectCommand)
      expect(firstCmd.input).toMatchObject({
        Bucket: 'source-bucket',
        Key: 'share/video.mp4',
      })

      const [secondClient, secondCmd] = getSignedUrlSpy.mock.calls[1]
      expect(secondClient.params.endpoint).toBe(externalRoClient.params.endpoint)
      expect(secondCmd).toBeInstanceOf(HeadObjectCommand)
      expect(secondCmd.input).toMatchObject({
        Bucket: 'source-bucket',
        Key: 'share/video.mp4',
      })

      expect(primaryClient.send).not.toHaveBeenCalled()
    })

    it('routes listObjects and listExternalObjectsPage to externalRoClient and preserves ext-ro virtual keys', async () => {
      const { service, primaryClient, externalRoClient } = createDualS3Service()

      /* eslint-disable @typescript-eslint/naming-convention */
      externalRoClient.send.mockResolvedValueOnce({
        Contents: [
          { Key: 'docs/a.pdf', Size: 100, ETag: '"e1"' },
          { Key: 'docs/b.mp4', Size: 200, ETag: '"e2"' },
        ],
        IsTruncated: false,
      })
      /* eslint-enable @typescript-eslint/naming-convention */

      const keys = await service.listObjects('derived-bucket', 'ext-ro/docs/')
      expect(keys).toEqual(['ext-ro/docs/a.pdf', 'ext-ro/docs/b.mp4'])
      expect(primaryClient.send).not.toHaveBeenCalled()
      expect(externalRoClient.send).toHaveBeenCalledTimes(1)
      const [listCmd] = externalRoClient.send.mock.calls[0]
      expect(listCmd).toBeInstanceOf(ListObjectsV2Command)
      expect(listCmd.input).toMatchObject({
        Bucket: 'source-bucket',
        Prefix: 'docs/',
      })

      /* eslint-disable @typescript-eslint/naming-convention */
      externalRoClient.send.mockResolvedValueOnce({
        Contents: [{ Key: 'docs/c.pdf', Size: 300, ETag: '"e3"' }],
        IsTruncated: true,
        NextContinuationToken: 'tok-2',
      })
      /* eslint-enable @typescript-eslint/naming-convention */

      const page = await service.listExternalObjectsPage('docs/', { maxKeys: 1 })
      expect(page).toEqual({
        bucket: 'source-bucket',
        items: [
          {
            key: 'docs/c.pdf',
            virtualKey: 'ext-ro/docs/c.pdf',
            size: 300,
            etag: 'e3',
            lastModified: undefined,
          },
        ],
        isTruncated: true,
        nextContinuationToken: 'tok-2',
      })
      expect(service.getStoragePath('derived-bucket', 'ext-ro/docs/c.pdf')).toBe(
        's3://source-bucket/docs/c.pdf',
      )
    })
  })

  describe('S3StorageService write and delete guardrails for ext-ro/* keys', () => {
    it('throws ExternalReadOnlyError immediately on every write or mutating presign without calling any S3 client', async () => {
      const { service, primaryClient, externalRoClient, externalRoPresignClient } =
        createDualS3Service()

      await expect(
        service.putObject('derived-bucket', 'ext-ro/docs/a.pdf', Buffer.from('x'), 1),
      ).rejects.toThrow(ExternalReadOnlyError)

      await expect(
        service.uploadStream({
          bucket: 'derived-bucket',
          key: 'ext-ro/docs/a.pdf',
          stream: new ReadableStream<Uint8Array>(),
          contentLength: 0,
        }),
      ).rejects.toThrow(ExternalReadOnlyError)

      const dummyFile = path.join(tmpDir, 'dummy.txt')
      fs.writeFileSync(dummyFile, 'dummy')
      await expect(
        service.uploadFileToKey(dummyFile, 'ext-ro/docs/a.pdf', 'text/plain'),
      ).rejects.toThrow(ExternalReadOnlyError)

      await expect(service.presign('derived-bucket', 'ext-ro/docs/a.pdf', 'PUT')).rejects.toThrow(
        ExternalReadOnlyError,
      )

      await expect(
        service.presign('derived-bucket', 'ext-ro/docs/a.pdf', 'DELETE'),
      ).rejects.toThrow(ExternalReadOnlyError)

      await expect(
        service.presignMultipart('derived-bucket', 'ext-ro/docs/a.pdf', {
          method: 'PUT',
          key: 'ext-ro/docs/a.pdf',
          fileId: 'file-1',
        }),
      ).rejects.toThrow(ExternalReadOnlyError)

      await expect(
        service.abortMultipartUpload('derived-bucket', 'ext-ro/docs/a.pdf', 'upload-1'),
      ).rejects.toThrow(ExternalReadOnlyError)

      await expect(
        service.copyObject(
          'derived-bucket',
          'files/1/a.pdf',
          'derived-bucket',
          'ext-ro/docs/a.pdf',
        ),
      ).rejects.toThrow(ExternalReadOnlyError)

      expect(primaryClient.send).not.toHaveBeenCalled()
      expect(externalRoClient.send).not.toHaveBeenCalled()
      expect(externalRoPresignClient.send).not.toHaveBeenCalled()
      expect(getSignedUrlSpy).not.toHaveBeenCalled()
    })

    it('treats deleteObject and deletePrefix on ext-ro/* as logged no-ops returning 0 with ZERO calls to externalRoClient', async () => {
      const { service, primaryClient, externalRoClient } = createDualS3Service()

      const delObjCount = await service.deleteObject('derived-bucket', 'ext-ro/docs/a.pdf')
      const delPrefixCount1 = await service.deletePrefix('derived-bucket', 'ext-ro/docs/')
      const delPrefixCount2 = await service.deletePrefix('derived-bucket', 'ext-ro/')
      const delPrefixCount3 = await service.deletePrefix('derived-bucket', 'ext-ro')

      expect(delObjCount).toBe(0)
      expect(delPrefixCount1).toBe(0)
      expect(delPrefixCount2).toBe(0)
      expect(delPrefixCount3).toBe(0)
      expect(externalRoClient.send).not.toHaveBeenCalled()
      expect(primaryClient.send).not.toHaveBeenCalled()
    })

    it('fails explicitly on ext-ro reads when externalRoConfig is not set while still blocking writes and no-oping deletes', async () => {
      createdClients.length = 0
      const service = new S3StorageService(
        'https://derived.example.com',
        'derived-key',
        'derived-secret',
        'derived-bucket',
      )
      const primaryClient = createdClients[0]

      await expect(service.getObject('derived-bucket', 'ext-ro/a.pdf')).rejects.toThrow(
        /External read-only storage is not configured/,
      )
      await expect(
        service.putObject('derived-bucket', 'ext-ro/a.pdf', Buffer.from('x'), 1),
      ).rejects.toThrow(ExternalReadOnlyError)
      await expect(service.deleteObject('derived-bucket', 'ext-ro/a.pdf')).resolves.toBe(0)
      await expect(service.deletePrefix('derived-bucket', 'ext-ro/')).resolves.toBe(0)
      expect(primaryClient.send).not.toHaveBeenCalled()
    })
  })

  describe('managed keys continue routing to primary S3 client', () => {
    it('routes managed GET, PUT, DELETE, deletePrefix, and presign strictly to primary client', async () => {
      const { service, primaryClient, externalRoClient } = createDualS3Service()

      primaryClient.send.mockImplementation(async (command: unknown) => {
        if (command instanceof ListObjectsV2Command) {
          return { Contents: [{ Key: 'files/asset1/proxy.pdf' }], IsTruncated: false }
        }
        if (command instanceof GetObjectCommand) {
          return {
            ContentType: 'application/pdf',
            Body: { transformToByteArray: async () => new Uint8Array([9, 8]) },
          }
        }
        return {}
      })

      await service.putObject(
        'derived-bucket',
        'files/asset1/proxy.pdf',
        Buffer.from('pdf'),
        3,
        'application/pdf',
      )
      const fetched = await service.getObject('derived-bucket', 'files/asset1/proxy.pdf')
      expect(fetched.buffer).toEqual(Buffer.from([9, 8]))

      const putUrl = await service.presign('derived-bucket', 'files/asset1/proxy.pdf', 'PUT')
      expect(putUrl).toBe('https://signed.example.com/object')

      const deletedOne = await service.deleteObject('derived-bucket', 'files/asset1/proxy.pdf')
      expect(deletedOne).toBe(1)

      const deletedPrefix = await service.deletePrefix('derived-bucket', 'files/asset1/')
      expect(deletedPrefix).toBe(1)

      expect(externalRoClient.send).not.toHaveBeenCalled()
      expect(primaryClient.send).toHaveBeenCalledTimes(5)

      const commands = primaryClient.send.mock.calls.map(([cmd]) => cmd)
      expect(commands[0]).toBeInstanceOf(PutObjectCommand)
      expect(commands[1]).toBeInstanceOf(GetObjectCommand)
      expect(commands[2]).toBeInstanceOf(DeleteObjectCommand)
      expect(commands[3]).toBeInstanceOf(ListObjectsV2Command)
      expect(commands[4]).toBeInstanceOf(DeleteObjectsCommand)
    })
  })

  describe('LocalStorageService external read-only guardrails', () => {
    it('blocks ext-ro writes, no-ops deletes, and delegates reads to externalRoClient', async () => {
      createdClients.length = 0
      const local = new LocalStorageService('http://localhost:3000', tmpDir, {
        endpoint: 'https://source-ro.example.com',
        accessKeyId: 'ro-key',
        secretAccessKey: 'ro-secret',
        bucket: 'source-bucket',
      })
      const externalRoClient = createdClients[createdClients.length - 1]
      externalRoClient.send.mockResolvedValueOnce({ ContentLength: 777 })

      expect(await local.getObjectSize('shumai', 'ext-ro/a/b.txt')).toBe(777)
      await expect(
        local.putObject('shumai', 'ext-ro/a/b.txt', Buffer.from('x'), 1),
      ).rejects.toThrow(ExternalReadOnlyError)
      await expect(local.presign('shumai', 'ext-ro/a/b.txt', 'PUT')).rejects.toThrow(
        ExternalReadOnlyError,
      )
      expect(await local.deleteObject('shumai', 'ext-ro/a/b.txt')).toBe(0)
      expect(await local.deletePrefix('shumai', 'ext-ro/a/')).toBe(0)
    })
  })
})
