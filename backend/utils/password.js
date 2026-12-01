import crypto from 'crypto'

/**
 * Memory-hard password hashing using Node.js native crypto.scrypt
 * with 16-byte CSPRNG salt and constant-time comparison.
 */

const SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1 })
const KEY_LENGTH = 64
const MIN_PASSWORD_LENGTH = 10

export function validatePasswordStrength(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH || password.length > 128) {
    return `Password must be between ${MIN_PASSWORD_LENGTH} and 128 characters.`
  }
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password)) {
    return 'Password must include uppercase, lowercase, and numeric characters.'
  }
  return null
}

export function hashPassword(plaintext) {
  const err = validatePasswordStrength(plaintext)
  if (err) {
    throw new Error(err)
  }

  const salt = crypto.randomBytes(16).toString('hex')
  const derived = crypto.scryptSync(plaintext, salt, KEY_LENGTH, SCRYPT_PARAMS).toString('hex')
  return `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt}$${derived}`
}

export function verifyPassword(plaintext, storedHash) {
  if (!plaintext || typeof plaintext !== 'string' || !storedHash || typeof storedHash !== 'string') {
    return false
  }

  const parts = storedHash.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false
  }

  const N = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  const salt = parts[4]
  const expectedHex = parts[5]

  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || !salt || !expectedHex) {
    return false
  }

  try {
    const expectedBuf = Buffer.from(expectedHex, 'hex')
    const derivedBuf = crypto.scryptSync(plaintext, salt, expectedBuf.length, { N, r, p })
    return expectedBuf.length === derivedBuf.length && crypto.timingSafeEqual(expectedBuf, derivedBuf)
  } catch {
    return false
  }
}

export function hashOpaqueToken(token) {
  if (!token || typeof token !== 'string') return ''
  return crypto.createHash('sha256').update(token).digest('hex')
}

export function generateOpaqueToken() {
  return crypto.randomBytes(48).toString('base64url')
}
