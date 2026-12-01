import crypto from 'crypto'

/**
 * Zero-dependency RFC 7519 HS256 JWT implementation built on Node.js crypto.
 * Strictly enforces algorithm matching, constant-time signature checks, and expiration.
 */

const MIN_SECRET_LENGTH_PROD = 32
const MIN_SECRET_LENGTH_DEV = 16

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8')
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
}

function base64UrlDecodeToBuffer(segment) {
  if (typeof segment !== 'string' || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new Error('Malformed base64url segment')
  }
  const padLength = (4 - (segment.length % 4)) % 4
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLength)
  return Buffer.from(base64, 'base64')
}

export function getJwtSecret() {
  const secret = process.env.JWT_SECRET
  const isProd = process.env.NODE_ENV === 'production'
  const minLen = isProd ? MIN_SECRET_LENGTH_PROD : MIN_SECRET_LENGTH_DEV

  if (!secret || typeof secret !== 'string' || secret.trim().length < minLen) {
    throw new Error(`JWT configuration invalid: JWT_SECRET must be set (>= ${minLen} characters)`)
  }
  return secret
}

export function signJwt(payload, expiresInSeconds = 3600) {
  const secret = getJwtSecret()
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('JWT payload must be a plain object')
  }

  const now = Math.floor(Date.now() / 1000)
  const fullPayload = {
    ...payload,
    iat: typeof payload.iat === 'number' ? payload.iat : now,
    exp: typeof payload.exp === 'number' ? payload.exp : now + expiresInSeconds
  }

  const encodedHeader = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const encodedPayload = base64UrlEncode(JSON.stringify(fullPayload))
  const signingInput = `${encodedHeader}.${encodedPayload}`
  const signature = crypto.createHmac('sha256', secret).update(signingInput).digest()

  return `${signingInput}.${base64UrlEncode(signature)}`
}

export function verifyJwt(token) {
  const secret = getJwtSecret()

  if (!token || typeof token !== 'string') {
    const err = new Error('Missing authentication token')
    err.status = 401
    err.code = 'AUTH_MISSING'
    throw err
  }

  const parts = token.split('.')
  if (parts.length !== 3 || parts.some((p) => !p)) {
    const err = new Error('Invalid authentication token format')
    err.status = 401
    err.code = 'AUTH_MALFORMED'
    throw err
  }

  const [encodedHeader, encodedPayload, encodedSig] = parts

  let header
  let claims
  let providedSig
  try {
    header = JSON.parse(base64UrlDecodeToBuffer(encodedHeader).toString('utf8'))
    claims = JSON.parse(base64UrlDecodeToBuffer(encodedPayload).toString('utf8'))
    providedSig = base64UrlDecodeToBuffer(encodedSig)
  } catch {
    const err = new Error('Invalid authentication token encoding')
    err.status = 401
    err.code = 'AUTH_MALFORMED'
    throw err
  }

  if (!header || header.alg !== 'HS256' || (header.typ && header.typ !== 'JWT')) {
    const err = new Error('Unsupported authentication token algorithm')
    err.status = 401
    err.code = 'AUTH_ALG_INVALID'
    throw err
  }

  const signingInput = `${encodedHeader}.${encodedPayload}`
  const expectedSig = crypto.createHmac('sha256', secret).update(signingInput).digest()

  if (providedSig.length !== expectedSig.length || !crypto.timingSafeEqual(providedSig, expectedSig)) {
    const err = new Error('Invalid authentication token signature')
    err.status = 401
    err.code = 'AUTH_INVALID_SIGNATURE'
    throw err
  }

  const now = Math.floor(Date.now() / 1000)

  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) {
    const err = new Error('Authentication token missing expiration claim')
    err.status = 401
    err.code = 'AUTH_NO_EXP'
    throw err
  }

  if (now >= claims.exp) {
    const err = new Error('Authentication token has expired')
    err.status = 401
    err.code = 'AUTH_EXPIRED'
    throw err
  }

  if (typeof claims.nbf === 'number' && now < claims.nbf) {
    const err = new Error('Authentication token is not yet valid')
    err.status = 401
    err.code = 'AUTH_NOT_ACTIVE'
    throw err
  }

  if (!claims.sub || !claims.role) {
    const err = new Error('Authentication token missing required identity claims')
    err.status = 401
    err.code = 'AUTH_CLAIMS_INVALID'
    throw err
  }

  return claims
}
