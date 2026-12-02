import crypto from 'crypto'
import path from 'path'
import { fileURLToPath } from 'url'
import { resolveStorageConfig } from '../../config/storageConfig.js'
import { ALLOWED_IMAGE_MIME_BY_EXT } from '../../utils/fileSecurity.js'
import { createLocalStorageProvider } from './localStorageProvider.js'
import { createR2StorageProvider, assertValidR2ObjectKey } from './r2StorageProvider.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_LOCAL_UPLOADS_DIR = path.resolve(__dirname, '../../uploads')

/**
 * Generates an unpredictable, collision-resistant object key scoped by provider.
 * Untrusted user filenames are never embedded in the stored key.
 */
export function generateStorageObjectKey({ provider = 'local', brandProfileId, originalName } = {}) {
  const ext = path.extname(String(originalName || '')).toLowerCase()
  const safeExt = Object.prototype.hasOwnProperty.call(ALLOWED_IMAGE_MIME_BY_EXT, ext) ? ext : '.bin'
  const fileToken = `asset-${crypto.randomUUID()}${safeExt}`

  if (provider === 'r2') {
    const rawBrand = String(brandProfileId || 'shared').replace(/[^a-zA-Z0-9_-]/g, '') || 'shared'
    const datePrefix = new Date().toISOString().slice(0, 10)
    return `checks/${rawBrand}/${datePrefix}/${fileToken}`
  }

  return fileToken
}

/**
 * High-level storage facade selecting the configured private R2 or local-disk provider
 * while maintaining safe read/delete dispatch for legacy local records.
 */
export function createStorageService({
  env = process.env,
  uploadsDir = DEFAULT_LOCAL_UPLOADS_DIR,
  s3Client,
  S3ClientClass
} = {}) {
  const config = resolveStorageConfig(env)
  const localProvider = createLocalStorageProvider({ baseDir: uploadsDir })
  const r2Provider = config.provider === 'r2'
    ? createR2StorageProvider(config, { s3Client, S3ClientClass })
    : null

  const activeProvider = r2Provider || localProvider

  function getProviderInstance(providerName = activeProvider.providerName) {
    const target = providerName || activeProvider.providerName
    if (target === 'r2') {
      if (!r2Provider) {
        const err = new Error('Private R2 storage is not configured for this environment.')
        err.code = 'STORAGE_PROVIDER_UNCONFIGURED'
        err.status = 503
        throw err
      }
      return r2Provider
    }
    if (target === 'local') {
      return localProvider
    }
    const err = new Error('Unsupported asset storage provider.')
    err.status = 400
    throw err
  }

  return {
    providerName: activeProvider.providerName,
    isPersistent: activeProvider.isPersistent,
    config,

    generateObjectKey({ brandProfileId, originalName } = {}) {
      return generateStorageObjectKey({
        provider: activeProvider.providerName,
        brandProfileId,
        originalName
      })
    },

    validateKey(key, providerName = activeProvider.providerName) {
      if (providerName === 'r2') return assertValidR2ObjectKey(key)
      const clean = path.basename(String(key || ''))
      if (!clean || clean !== String(key || '').trim()) {
        const err = new Error('Invalid local storage key.')
        err.status = 400
        throw err
      }
      return clean
    },

    async uploadFile({ key, filePath, contentType, metadata }) {
      const targetKey = key || generateStorageObjectKey({ provider: activeProvider.providerName })
      return activeProvider.uploadFile({
        key: targetKey,
        filePath,
        contentType,
        metadata
      })
    },

    async getObjectStream({ key, provider }) {
      return getProviderInstance(provider).getObjectStream({ key })
    },

    async deleteObject({ key, provider }) {
      return getProviderInstance(provider).deleteObject({ key })
    },

    async exists({ key, provider }) {
      return getProviderInstance(provider).exists({ key })
    }
  }
}
