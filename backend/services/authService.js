import { User } from '../models/User.js'
import { signJwt } from '../utils/jwt.js'
import {
  verifyPassword,
  generateOpaqueToken,
  hashOpaqueToken
} from '../utils/password.js'

const ACCESS_TOKEN_TTL_SECONDS = 900 // 15 minutes short-lived access token
const MAX_FAILED_ATTEMPTS = 5
const LOCKOUT_DURATION_MS = 15 * 60 * 1000

function formatUser(userDoc) {
  if (!userDoc) return null
  if (typeof userDoc.toSafeJSON === 'function') return userDoc.toSafeJSON()
  return {
    id: String(userDoc._id),
    email: userDoc.email,
    name: userDoc.name,
    role: userDoc.role,
    brandIds: Array.isArray(userDoc.brandIds) ? userDoc.brandIds.map((b) => String(b)) : [],
    status: userDoc.status,
    lastLoginAt: userDoc.lastLoginAt || null
  }
}

function issueSessionTokens(userDoc) {
  const safeUser = formatUser(userDoc)
  const accessToken = signJwt(
    {
      sub: safeUser.id,
      email: safeUser.email,
      name: safeUser.name,
      role: safeUser.role,
      brandIds: safeUser.brandIds,
      tv: userDoc.tokenVersion || 0
    },
    ACCESS_TOKEN_TTL_SECONDS
  )
  const refreshToken = generateOpaqueToken()
  return {
    accessToken,
    refreshToken,
    expiresInSeconds: ACCESS_TOKEN_TTL_SECONDS,
    user: safeUser
  }
}

/**
 * Authenticates an existing active user and issues a short-lived access JWT + rotatable refresh token.
 */
export async function loginWithCredentials({ email, password }, { UserModel = User } = {}) {
  const normalizedEmail = String(email || '').trim().toLowerCase()
  const rawPassword = typeof password === 'string' ? password : ''

  if (!normalizedEmail || !rawPassword) {
    const err = new Error('Email and password are required.')
    err.status = 400
    throw err
  }

  const user = await UserModel.findOne({ email: normalizedEmail }).select('+passwordHash +refreshTokenHash')

  // Consistent error message to prevent account enumeration
  if (!user) {
    const err = new Error('Invalid email or password.')
    err.status = 401
    throw err
  }

  if (user.lockedUntil && new Date(user.lockedUntil).getTime() > Date.now()) {
    const err = new Error('Account temporarily locked due to repeated failed login attempts. Try again later.')
    err.status = 429
    throw err
  }

  const valid = verifyPassword(rawPassword, user.passwordHash)
  if (!valid) {
    user.failedLoginAttempts = (user.failedLoginAttempts || 0) + 1
    if (user.failedLoginAttempts >= MAX_FAILED_ATTEMPTS) {
      user.lockedUntil = new Date(Date.now() + LOCKOUT_DURATION_MS)
    }
    if (typeof user.save === 'function') await user.save()

    const err = new Error('Invalid email or password.')
    err.status = 401
    throw err
  }

  if (user.status !== 'Active') {
    const err = new Error('Account is disabled. Contact your administrator.')
    err.status = 403
    throw err
  }

  const session = issueSessionTokens(user)
  user.failedLoginAttempts = 0
  user.lockedUntil = null
  user.lastLoginAt = new Date()
  user.refreshTokenHash = hashOpaqueToken(session.refreshToken)
  if (typeof user.save === 'function') await user.save()

  return session
}

/**
 * Rotates an active refresh token and issues a fresh access JWT.
 */
export async function refreshSession({ refreshToken }, { UserModel = User } = {}) {
  if (!refreshToken || typeof refreshToken !== 'string') {
    const err = new Error('Refresh token is required.')
    err.status = 401
    throw err
  }

  const tokenHash = hashOpaqueToken(refreshToken.trim())
  const user = await UserModel.findOne({ refreshTokenHash: tokenHash }).select('+refreshTokenHash')

  if (!user) {
    const err = new Error('Invalid or expired session refresh token.')
    err.status = 401
    throw err
  }

  if (user.status !== 'Active') {
    const err = new Error('Account is disabled.')
    err.status = 403
    throw err
  }

  const session = issueSessionTokens(user)
  user.refreshTokenHash = hashOpaqueToken(session.refreshToken)
  if (typeof user.save === 'function') await user.save()

  return session
}

/**
 * Revokes active refresh session and bumps tokenVersion.
 */
export async function revokeUserSession({ userId }, { UserModel = User } = {}) {
  const user = await UserModel.findById(userId).select('+refreshTokenHash')
  if (!user) return

  user.refreshTokenHash = null
  user.tokenVersion = (user.tokenVersion || 0) + 1
  if (typeof user.save === 'function') await user.save()
}

export async function getAuthenticatedProfile({ userId }, { UserModel = User } = {}) {
  const user = await UserModel.findById(userId)
  if (!user) {
    const err = new Error('User account not found.')
    err.status = 401
    throw err
  }
  if (user.status !== 'Active') {
    const err = new Error('Account is disabled.')
    err.status = 403
    throw err
  }
  return formatUser(user)
}
