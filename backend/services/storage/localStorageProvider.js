import fs from 'fs'
import path from 'path'
import { ensureWithinDirectory } from '../../utils/fileSecurity.js'

/**
 * Local Disk Storage Provider (development and explicit ephemeral staging smoke tests only).
 * Never treated as durable persistence across container restarts or redeploys.
 */
export function createLocalStorageProvider({ baseDir } = {}) {
  if (!baseDir) {
    throw new Error('Local storage provider requires baseDir.')
  }
  fs.mkdirSync(baseDir, { recursive: true })

  function resolveSafePath(objectKey) {
    const clean = path.basename(String(objectKey || ''))
    if (!clean || clean === '.' || clean === '..' || clean !== String(objectKey || '').trim()) {
      const err = new Error('Invalid local object key.')
      err.status = 400
      throw err
    }
    return ensureWithinDirectory(baseDir, path.join(baseDir, clean))
  }

  return {
    providerName: 'local',
    isPersistent: false,

    async uploadFile({ key, filePath, contentType }) {
      const destPath = resolveSafePath(key)
      const resolvedSrc = path.resolve(filePath)
      if (resolvedSrc !== destPath) {
        await fs.promises.copyFile(resolvedSrc, destPath)
      }
      const stat = await fs.promises.stat(destPath)
      return {
        provider: 'local',
        key: path.basename(destPath),
        size: stat.size,
        contentType
      }
    },

    async getObjectStream({ key }) {
      const safePath = resolveSafePath(key)
      try {
        await fs.promises.access(safePath, fs.constants.R_OK)
      } catch {
        const err = new Error('Uploaded asset file is unavailable (ephemeral local container storage may have reset).')
        err.code = 'STORAGE_OBJECT_NOT_FOUND'
        err.status = 404
        throw err
      }
      const stat = await fs.promises.stat(safePath)
      return {
        stream: fs.createReadStream(safePath),
        contentLength: stat.size,
        contentType: null
      }
    },

    async deleteObject({ key }) {
      const safePath = resolveSafePath(key)
      try {
        await fs.promises.unlink(safePath)
        return { deleted: true, key, alreadyMissing: false }
      } catch (err) {
        if (err?.code === 'ENOENT') {
          return { deleted: true, key, alreadyMissing: true }
        }
        throw err
      }
    },

    async exists({ key }) {
      const safePath = resolveSafePath(key)
      try {
        await fs.promises.access(safePath, fs.constants.F_OK)
        return true
      } catch {
        return false
      }
    }
  }
}
