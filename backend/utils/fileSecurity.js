import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import sharp from 'sharp'

/**
 * File Upload Security Utilities:
 * - Strict path traversal containment
 * - Magic-byte signature inspection (PNG, JPEG, WEBP)
 * - Sharp pixel/header decode integrity check (rejects disguised/corrupt polyglots)
 * - Safe temporary file cleanup
 */

export const MAX_UPLOAD_SIZE_BYTES = 10 * 1024 * 1024 // 10 MB

export const ALLOWED_IMAGE_MIME_BY_EXT = Object.freeze({
  '.png': ['image/png'],
  '.jpg': ['image/jpeg', 'image/jpg'],
  '.jpeg': ['image/jpeg', 'image/jpg'],
  '.webp': ['image/webp']
})

export function generateSafeUploadFilename(originalName) {
  const ext = path.extname(String(originalName || '')).toLowerCase()
  const safeExt = Object.prototype.hasOwnProperty.call(ALLOWED_IMAGE_MIME_BY_EXT, ext) ? ext : '.bin'
  return `asset-${crypto.randomUUID()}${safeExt}`
}

export function ensureWithinDirectory(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir)
  const resolvedTarget = path.resolve(targetPath)
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    const err = new Error('Invalid upload path')
    err.status = 400
    throw err
  }
  return resolvedTarget
}

/**
 * Inspects file header magic bytes to determine real container format.
 */
export function detectImageSignature(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    return null
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png'
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpeg'
  }

  // WEBP: "RIFF" (0..3) + "WEBP" (8..11)
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp'
  }

  return null
}

/**
 * Reads uploaded file magic bytes and verifies real image structure with sharp.
 */
export async function verifyUploadedImageFile(filePath, declaredExt, declaredMime) {
  const handle = await fs.promises.open(filePath, 'r')
  const headerBuf = Buffer.alloc(16)
  try {
    await handle.read(headerBuf, 0, 16, 0)
  } finally {
    await handle.close()
  }

  const detected = detectImageSignature(headerBuf)
  if (!detected) {
    const err = new Error('Invalid file signature: uploaded file is not a recognized PNG, JPG, or WEBP image.')
    err.status = 400
    throw err
  }

  const normalizedExt = String(declaredExt || '').toLowerCase()
  const extMatches =
    (detected === 'png' && normalizedExt === '.png') ||
    (detected === 'jpeg' && (normalizedExt === '.jpg' || normalizedExt === '.jpeg')) ||
    (detected === 'webp' && normalizedExt === '.webp')

  if (!extMatches) {
    const err = new Error('File extension does not match actual image file signature.')
    err.status = 400
    throw err
  }

  const expectedMimes = ALLOWED_IMAGE_MIME_BY_EXT[normalizedExt] || []
  if (!expectedMimes.includes(String(declaredMime || '').toLowerCase())) {
    const err = new Error('MIME type does not match image signature.')
    err.status = 400
    throw err
  }

  // Decode image metadata with sharp to ensure structural validity & bounded dimensions
  let meta
  try {
    meta = await sharp(filePath, { failOn: 'error' }).metadata()
  } catch {
    const err = new Error('Corrupted or invalid image content rejected during verification.')
    err.status = 400
    throw err
  }

  if (!meta?.width || !meta?.height || meta.width > 12000 || meta.height > 12000) {
    const err = new Error('Image dimensions invalid or exceed safe maximum bounds (12000x12000).')
    err.status = 400
    throw err
  }

  return {
    format: detected,
    width: meta.width,
    height: meta.height
  }
}

export async function cleanupTempFile(filePath) {
  if (!filePath) return
  try {
    await fs.promises.unlink(filePath)
  } catch {
    // Ignore already-removed files
  }
}
