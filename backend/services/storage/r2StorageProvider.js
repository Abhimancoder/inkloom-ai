import fs from 'fs'
import { Readable } from 'stream'
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand
} from '@aws-sdk/client-s3'
import { redactStorageErrorMessage } from '../../config/storageConfig.js'

const SAFE_OBJECT_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{2,255}$/

export function assertValidR2ObjectKey(objectKey) {
  const key = String(objectKey || '').trim()
  if (
    !key ||
    !SAFE_OBJECT_KEY_PATTERN.test(key) ||
    key.includes('..') ||
    key.includes('\\') ||
    key.startsWith('/') ||
    key.includes('//')
  ) {
    const err = new Error('Invalid storage object key.')
    err.status = 400
    err.code = 'INVALID_OBJECT_KEY'
    throw err
  }
  return key
}

function isNotFoundError(err) {
  const name = err?.name || err?.Code || ''
  const status = err?.$metadata?.httpStatusCode
  return status === 404 || name === 'NoSuchKey' || name === 'NotFound'
}

function toNodeReadableStream(body) {
  if (!body) return null
  if (typeof body.pipe === 'function') return body
  if (typeof Readable.fromWeb === 'function' && typeof body.getReader === 'function') {
    return Readable.fromWeb(body)
  }
  if (typeof body.transformToByteArray === 'function') {
    return Readable.from((async function* () {
      yield Buffer.from(await body.transformToByteArray())
    })())
  }
  return null
}

function wrapStorageSdkError(err, fallbackMessage) {
  const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError' || err?.code === 'ETIMEDOUT'
  const safeMsg = redactStorageErrorMessage(
    isTimeout ? `request timed out (${err?.name || 'TimeoutError'})` : err?.message || fallbackMessage
  )
  const wrapped = new Error(`${fallbackMessage}: ${safeMsg}`)
  wrapped.code = isTimeout ? 'STORAGE_PROVIDER_TIMEOUT' : err?.code || 'STORAGE_PROVIDER_ERROR'
  wrapped.status = isTimeout ? 504 : 502
  return wrapped
}

/**
 * Private Cloudflare R2 Storage Provider using official S3-compatible AWS SDK client.
 * Never configures public ACLs or exposes direct bucket URLs.
 */
export function createR2StorageProvider(config, { s3Client, S3ClientClass = S3Client, requestTimeoutMs = 20000 } = {}) {
  if (!config?.bucket || !config?.endpoint || !config?.accessKeyId || !config?.secretAccessKey) {
    throw new Error('Private Cloudflare R2 configuration is incomplete.')
  }

  const effectiveTimeoutMs = Number.isInteger(requestTimeoutMs) && requestTimeoutMs > 0 ? requestTimeoutMs : 20000

  const client =
    s3Client ||
    new S3ClientClass({
      region: config.region || 'auto',
      endpoint: config.endpoint,
      forcePathStyle: true,
      // Single-attempt policy avoids corrupting non-replayable file streams; callers handle retry safely.
      maxAttempts: 1,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey
      }
    })

  const bucket = config.bucket

  return {
    providerName: 'r2',
    isPersistent: true,

    async uploadFile({ key, filePath, contentType, metadata = {} }) {
      const safeKey = assertValidR2ObjectKey(key)
      const stat = await fs.promises.stat(filePath)
      const fileStream = fs.createReadStream(filePath)

      const safeMeta = {}
      for (const [k, v] of Object.entries(metadata || {})) {
        if (/^[a-zA-Z0-9_-]{1,40}$/.test(k) && v !== undefined && v !== null) {
          safeMeta[k.toLowerCase()] = String(v).replace(/[\r\n]/g, '').slice(0, 128)
        }
      }

      try {
        const res = await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: safeKey,
            Body: fileStream,
            ContentLength: stat.size,
            ContentType: contentType || 'application/octet-stream',
            Metadata: safeMeta
          }),
          { abortSignal: AbortSignal.timeout(effectiveTimeoutMs) }
        )
        return {
          provider: 'r2',
          key: safeKey,
          size: stat.size,
          contentType: contentType || 'application/octet-stream',
          eTag: res?.ETag || null
        }
      } catch (err) {
        fileStream.destroy()
        throw wrapStorageSdkError(err, 'Failed to upload verified asset to private R2 storage')
      }
    },

    async getObjectStream({ key }) {
      const safeKey = assertValidR2ObjectKey(key)
      let res
      try {
        res = await client.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: safeKey
          }),
          { abortSignal: AbortSignal.timeout(effectiveTimeoutMs) }
        )
      } catch (err) {
        if (isNotFoundError(err)) {
          const notFound = new Error('Stored asset object could not be found.')
          notFound.code = 'STORAGE_OBJECT_NOT_FOUND'
          notFound.status = 404
          throw notFound
        }
        throw wrapStorageSdkError(err, 'Failed to retrieve asset from private R2 storage')
      }

      const stream = toNodeReadableStream(res?.Body)
      if (!stream) {
        const invalidBody = new Error('Storage provider returned an unreadable object stream.')
        invalidBody.code = 'STORAGE_STREAM_UNAVAILABLE'
        invalidBody.status = 502
        throw invalidBody
      }

      return {
        stream,
        contentType: res?.ContentType || null,
        contentLength: typeof res?.ContentLength === 'number' ? res.ContentLength : null
      }
    },

    async deleteObject({ key }) {
      const safeKey = assertValidR2ObjectKey(key)
      try {
        await client.send(
          new DeleteObjectCommand({
            Bucket: bucket,
            Key: safeKey
          }),
          { abortSignal: AbortSignal.timeout(effectiveTimeoutMs) }
        )
        return { deleted: true, key: safeKey }
      } catch (err) {
        if (isNotFoundError(err)) {
          return { deleted: true, key: safeKey, alreadyMissing: true }
        }
        throw wrapStorageSdkError(err, 'Failed to delete object from private R2 storage')
      }
    },

    async exists({ key }) {
      const safeKey = assertValidR2ObjectKey(key)
      try {
        await client.send(
          new HeadObjectCommand({
            Bucket: bucket,
            Key: safeKey
          }),
          { abortSignal: AbortSignal.timeout(effectiveTimeoutMs) }
        )
        return true
      } catch (err) {
        if (isNotFoundError(err)) return false
        throw wrapStorageSdkError(err, 'Failed to check object existence in private R2 storage')
      }
    }
  }
}
