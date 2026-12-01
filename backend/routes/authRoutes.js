import crypto from 'crypto'
import express from 'express'
import { PERMISSIONS } from '../constants/roles.js'
import { authenticate } from '../middleware/auth.js'
import { requireDbReady } from '../middleware/dbReady.js'
import { getAllowedOrigins, isOriginAllowed } from '../middleware/corsConfig.js'
import { findUnexpectedFields, isPlainObject } from '../middleware/validate.js'
import {
  loginWithCredentials,
  refreshSession,
  revokeUserSession,
  getAuthenticatedProfile
} from '../services/authService.js'

export const REFRESH_COOKIE_NAME = 'inkloom_refresh'
export const CSRF_COOKIE_NAME = 'inkloom_csrf'
const REFRESH_MAX_AGE_SECONDS = 7 * 24 * 60 * 60

export function parseCookies(cookieHeader) {
  const cookies = {}
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies
  cookieHeader.split(';').forEach((part) => {
    const idx = part.indexOf('=')
    if (idx === -1) return
    const key = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val)
      } catch {
        cookies[key] = val
      }
    }
  })
  return cookies
}

export function resolveCookieSecurityPolicy(env = process.env) {
  const effectiveNodeEnv = String(env?.NODE_ENV ?? process.env.NODE_ENV ?? 'development')
    .trim()
    .toLowerCase()
  const isProd = effectiveNodeEnv === 'production'
  const rawCookieSecure = env?.COOKIE_SECURE ?? (env === process.env ? process.env.COOKIE_SECURE : undefined)

  if (rawCookieSecure === undefined || rawCookieSecure === null || String(rawCookieSecure).trim() === '') {
    return {
      secure: isProd,
      sameSite: isProd ? 'None' : 'Lax',
      isSecureCrossSite: isProd
    }
  }

  const normalized = String(rawCookieSecure).trim().toLowerCase()
  if (normalized !== 'true' && normalized !== 'false') {
    throw new Error('Invalid COOKIE_SECURE configuration: must be "true" or "false" when set.')
  }

  const cookieSecure = normalized === 'true'
  if (isProd && !cookieSecure) {
    throw new Error(
      'Fatal security configuration error: COOKIE_SECURE cannot be "false" when NODE_ENV is "production".'
    )
  }

  return {
    secure: cookieSecure,
    sameSite: cookieSecure ? 'None' : 'Lax',
    isSecureCrossSite: cookieSecure
  }
}

function buildCookieAttributes({ httpOnly, maxAge, isSecureCrossSite }) {
  const parts = [`Path=/api/auth`, `Max-Age=${maxAge}`]
  if (httpOnly) parts.push('HttpOnly')
  if (isSecureCrossSite) {
    parts.push('SameSite=None', 'Secure')
  } else {
    parts.push('SameSite=Lax')
  }
  return parts.join('; ')
}

function setSessionCookies(res, refreshToken, csrfToken, env) {
  const { isSecureCrossSite } = resolveCookieSecurityPolicy(env)
  const refreshCookie = `${REFRESH_COOKIE_NAME}=${encodeURIComponent(refreshToken)}; ${buildCookieAttributes({
    httpOnly: true,
    maxAge: REFRESH_MAX_AGE_SECONDS,
    isSecureCrossSite
  })}`
  const csrfCookie = `${CSRF_COOKIE_NAME}=${encodeURIComponent(csrfToken)}; ${buildCookieAttributes({
    httpOnly: false,
    maxAge: REFRESH_MAX_AGE_SECONDS,
    isSecureCrossSite
  })}`
  res.setHeader('Set-Cookie', [refreshCookie, csrfCookie])
}

function clearSessionCookies(res, env) {
  const { isSecureCrossSite } = resolveCookieSecurityPolicy(env)
  const clearRefresh = `${REFRESH_COOKIE_NAME}=; ${buildCookieAttributes({
    httpOnly: true,
    maxAge: 0,
    isSecureCrossSite
  })}; Expires=Thu, 01 Jan 1970 00:00:00 GMT`
  const clearCsrf = `${CSRF_COOKIE_NAME}=; ${buildCookieAttributes({
    httpOnly: false,
    maxAge: 0,
    isSecureCrossSite
  })}; Expires=Thu, 01 Jan 1970 00:00:00 GMT`
  res.setHeader('Set-Cookie', [clearRefresh, clearCsrf])
}

function verifyDoubleSubmitCsrf(req, cookies, env) {
  const origin = req.headers.origin
  if (origin && !isOriginAllowed(origin, getAllowedOrigins(env))) {
    return false
  }

  const cookieToken = cookies[CSRF_COOKIE_NAME]
  const headerToken = req.headers['x-csrf-token']
  if (!cookieToken || typeof headerToken !== 'string' || !headerToken.trim()) {
    return false
  }

  const a = Buffer.from(cookieToken, 'utf8')
  const b = Buffer.from(headerToken.trim(), 'utf8')
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

export function createAuthRouter({
  rateLimiters,
  dbReadyMiddleware = requireDbReady,
  UserModel,
  authMiddleware = authenticate,
  env = process.env
} = {}) {
  resolveCookieSecurityPolicy(env)
  const router = express.Router()
  const authLim = rateLimiters?.authLimiter || ((_req, _res, next) => next())
  const readLim = rateLimiters?.readLimiter || ((_req, _res, next) => next())

  // POST /api/auth/login - Issues in-memory access JWT and HttpOnly refresh cookie + CSRF nonce
  router.post('/login', authLim, dbReadyMiddleware, async (req, res, next) => {
    try {
      if (!isPlainObject(req.body)) {
        return res.status(400).json({ success: false, error: 'Request body must be a JSON object.' })
      }
      const unexpected = findUnexpectedFields(req.body, ['email', 'password'])
      if (unexpected.length > 0) {
        return res.status(400).json({ success: false, error: `Unexpected fields are not permitted: ${unexpected.join(', ')}` })
      }

      const { email, password } = req.body
      if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
        return res.status(400).json({ success: false, error: 'Please provide a valid email address.' })
      }
      if (typeof password !== 'string' || !password) {
        return res.status(400).json({ success: false, error: 'Password is required.' })
      }

      const session = await loginWithCredentials({ email, password }, { UserModel })
      const csrfToken = crypto.randomBytes(24).toString('base64url')
      setSessionCookies(res, session.refreshToken, csrfToken, env)

      // Strict separation: refreshToken stays in HttpOnly cookie, never exposed in JSON payload
      res.status(200).json({
        success: true,
        data: {
          accessToken: session.accessToken,
          csrfToken,
          expiresInSeconds: session.expiresInSeconds,
          user: session.user
        }
      })
    } catch (error) {
      next(error)
    }
  })

  // POST /api/auth/refresh - Validates HttpOnly refresh cookie + CSRF double-submit header and rotates session
  router.post('/refresh', authLim, dbReadyMiddleware, async (req, res, next) => {
    try {
      if (req.body !== undefined && Object.keys(req.body).length > 0) {
        if (!isPlainObject(req.body)) {
          return res.status(400).json({ success: false, error: 'Request body must be a JSON object.' })
        }
        const unexpected = findUnexpectedFields(req.body, [])
        if (unexpected.length > 0) {
          return res.status(400).json({ success: false, error: `Unexpected fields are not permitted: ${unexpected.join(', ')}` })
        }
      }

      const cookies = parseCookies(req.headers.cookie)
      const refreshToken = cookies[REFRESH_COOKIE_NAME]
      if (!refreshToken) {
        return res.status(401).json({ success: false, error: 'Refresh session cookie missing or expired.' })
      }

      if (!verifyDoubleSubmitCsrf(req, cookies, env)) {
        return res.status(403).json({ success: false, error: 'CSRF validation failed for session refresh.' })
      }

      const session = await refreshSession({ refreshToken }, { UserModel })
      const nextCsrfToken = crypto.randomBytes(24).toString('base64url')
      setSessionCookies(res, session.refreshToken, nextCsrfToken, env)

      res.status(200).json({
        success: true,
        data: {
          accessToken: session.accessToken,
          csrfToken: nextCsrfToken,
          expiresInSeconds: session.expiresInSeconds,
          user: session.user
        }
      })
    } catch (error) {
      if (error?.status === 401 || error?.status === 403) {
        clearSessionCookies(res, env)
      }
      next(error)
    }
  })

  // POST /api/auth/logout - Revokes active session in DB and clears HttpOnly refresh & CSRF cookies
  router.post('/logout', authMiddleware, dbReadyMiddleware, async (req, res, next) => {
    try {
      const cookies = parseCookies(req.headers.cookie)
      if (cookies[REFRESH_COOKIE_NAME] && !verifyDoubleSubmitCsrf(req, cookies, env)) {
        return res.status(403).json({ success: false, error: 'CSRF validation failed for session logout.' })
      }

      await revokeUserSession({ userId: req.user.id }, { UserModel })
      clearSessionCookies(res, env)
      res.status(200).json({
        success: true,
        message: 'Session terminated successfully.'
      })
    } catch (error) {
      next(error)
    }
  })

  // GET /api/auth/me - Return verified authenticated user profile
  router.get('/me', authMiddleware, readLim, dbReadyMiddleware, async (req, res, next) => {
    try {
      const user = await getAuthenticatedProfile({ userId: req.user.id }, { UserModel })
      res.status(200).json({
        success: true,
        data: { user, permissions: PERMISSIONS }
      })
    } catch (error) {
      next(error)
    }
  })

  return router
}

export default createAuthRouter()
