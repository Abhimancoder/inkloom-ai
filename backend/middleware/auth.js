import mongoose from 'mongoose'
import { ALL_ROLES, ROLES, hasPermission } from '../constants/roles.js'
import { verifyJwt } from '../utils/jwt.js'
import { User } from '../models/User.js'
import { isDatabaseConnected } from '../config/db.js'

/**
 * Resolves and validates a user record against the JWT claims when user lookup is active.
 */
async function verifyStatefulUserClaims(claims, UserModel, isDbReady) {
  const customModelInjected = Boolean(UserModel && UserModel !== User)
  const shouldCheckDb = customModelInjected || isDatabaseConnected() || (UserModel === User && isDbReady?.() && mongoose.connection.readyState === 1)

  if (!shouldCheckDb) {
    return null
  }

  const targetModel = UserModel || User
  if (targetModel === User && !mongoose.isValidObjectId(claims.sub)) {
    const err = new Error('Invalid authentication session identifier.')
    err.status = 401
    throw err
  }

  let userDoc
  try {
    const q = targetModel.findById(claims.sub)
    userDoc = typeof q?.select === 'function'
      ? await q.select('status tokenVersion role brandIds name email')
      : await q
  } catch {
    const err = new Error('Authentication verification service temporarily unavailable.')
    err.status = 503
    throw err
  }

  if (!userDoc) {
    const err = new Error('Authentication session invalid or user not found.')
    err.status = 401
    throw err
  }

  if (userDoc.status !== 'Active') {
    const err = new Error('Account is disabled. Contact your administrator.')
    err.status = 403
    throw err
  }

  const currentVersion = Number.isInteger(userDoc.tokenVersion) ? userDoc.tokenVersion : 0
  if (typeof claims.tv !== 'number' || claims.tv !== currentVersion) {
    const err = new Error('Session has been revoked or expired. Please sign in again.')
    err.status = 401
    throw err
  }

  return userDoc
}

/**
 * Factory producing Express authentication middleware verifying Bearer HS256 JWTs,
 * stateful tokenVersion (`tv`), active account status, and authoritative RBAC/brand claims.
 */
export function createAuthenticate({ UserModel = User, isDbReady = isDatabaseConnected } = {}) {
  return async function authenticateMiddleware(req, res, next) {
    const authHeader = req.headers.authorization
    if (!authHeader || typeof authHeader !== 'string') {
      return res.status(401).json({
        success: false,
        error: 'Authentication required. Provide a valid Bearer token.'
      })
    }

    const match = authHeader.match(/^Bearer\s+([^\s]+)$/i)
    if (!match) {
      return res.status(401).json({
        success: false,
        error: 'Malformed Authorization header. Expected Bearer <token>.'
      })
    }

    try {
      const claims = verifyJwt(match[1])

      if (!ALL_ROLES.includes(claims.role)) {
        return res.status(401).json({
          success: false,
          error: 'Authentication token contains an unrecognized role.'
        })
      }

      const verifiedUser = await verifyStatefulUserClaims(claims, UserModel, isDbReady)

      const sourceRole = verifiedUser?.role || claims.role
      if (!ALL_ROLES.includes(sourceRole)) {
        return res.status(401).json({
          success: false,
          error: 'Account role configuration is invalid.'
        })
      }

      const rawBrands = verifiedUser ? verifiedUser.brandIds : claims.brandIds
      const normalizedBrandIds = Array.isArray(rawBrands)
        ? rawBrands.map((id) => String(id).trim()).filter(Boolean)
        : []

      const rawName = verifiedUser?.name ?? claims.name
      const rawEmail = verifiedUser?.email ?? claims.email

      req.user = Object.freeze({
        id: String(claims.sub),
        role: sourceRole,
        brandIds: Object.freeze(normalizedBrandIds),
        name: typeof rawName === 'string' && rawName.trim() ? rawName.trim().slice(0, 120) : 'Verified User',
        email: typeof rawEmail === 'string' ? rawEmail.trim().slice(0, 200) : null
      })

      return next()
    } catch (err) {
      const status = err.status === 401 || err.status === 403 || err.status === 503 ? err.status : 500
      const message = status !== 500 ? err.message : 'Authentication service unavailable'
      return res.status(status).json({ success: false, error: message })
    }
  }
}

export const authenticate = createAuthenticate()

/**
 * Enforces that req.user holds every listed permission.
 */
export function authorize(...requiredPermissions) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, error: 'Authentication required.' })
    }

    const allowed = requiredPermissions.every((perm) => hasPermission(req.user.role, perm))
    if (!allowed) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: your role does not have permission to perform this action.'
      })
    }

    return next()
  }
}

/**
 * Verifies resource ownership against req.user.brandIds.
 * Admins have cross-brand access; all other roles are strictly scoped to their authorized brands.
 */
export function isBrandAuthorized(user, brandId) {
  if (!user) return false
  if (user.role === ROLES.ADMIN) return true
  if (!brandId) return false
  return user.brandIds.includes(String(brandId))
}

/**
 * Express middleware checking brandId extracted from params, query, or body.
 */
export function requireBrandAccess(extractBrandId, { required = true } = {}) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, error: 'Authentication required.' })
    }

    if (req.user.role === ROLES.ADMIN) {
      return next()
    }

    const targetBrandId = extractBrandId(req)
    if (!targetBrandId) {
      if (!required) return next()
      return res.status(400).json({
        success: false,
        error: 'Target brandProfileId is required for non-admin access.'
      })
    }

    if (!isBrandAuthorized(req.user, targetBrandId)) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: access to the specified brand profile is denied.'
      })
    }

    return next()
  }
}

/**
 * Builds a MongoDB filter constrained by req.user.brandIds for list endpoints.
 */
export function applyBrandScopeFilter(user, query = {}, field = 'brandProfileId') {
  if (!user || user.role === ROLES.ADMIN) {
    return query
  }
  return {
    ...query,
    [field]: { $in: user.brandIds }
  }
}
