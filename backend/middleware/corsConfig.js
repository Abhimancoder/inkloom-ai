import cors from 'cors'

const DEV_DEFAULT_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173'
]

/**
 * Parses explicit trusted origins from ALLOWED_ORIGINS and FRONTEND_ORIGIN.
 * Never returns '*' wildcard; in production only explicitly listed HTTPS/trusted origins are permitted.
 */
export function getAllowedOrigins(env = process.env) {
  const configured = []

  if (env.ALLOWED_ORIGINS) {
    configured.push(
      ...env.ALLOWED_ORIGINS.split(',')
        .map((o) => o.trim().replace(/\/+$/, ''))
        .filter((o) => o && o !== '*')
    )
  }

  if (env.FRONTEND_ORIGIN) {
    const clean = env.FRONTEND_ORIGIN.trim().replace(/\/+$/, '')
    if (clean && clean !== '*') configured.push(clean)
  }

  if (configured.length > 0) {
    return [...new Set(configured)]
  }

  // Local development defaults only when NOT in production
  if (env.NODE_ENV !== 'production') {
    return [...DEV_DEFAULT_ORIGINS]
  }

  return []
}

export function isOriginAllowed(origin, allowedOrigins) {
  if (!origin) return true // Non-browser / same-origin probes without Origin header
  const normalized = String(origin).trim().replace(/\/+$/, '')
  return allowedOrigins.includes(normalized)
}

/**
 * Creates strict CORS middleware honoring environment allowlists and preflight OPTIONS.
 */
export function createCorsMiddleware(env = process.env) {
  return cors((req, callback) => {
    const allowedOrigins = getAllowedOrigins(env)
    const origin = req.headers.origin

    if (isOriginAllowed(origin, allowedOrigins)) {
      return callback(null, {
        origin: origin || false,
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token'],
        exposedHeaders: ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset', 'Retry-After'],
        credentials: true,
        maxAge: 600,
        optionsSuccessStatus: 204
      })
    }

    const corsErr = new Error('Origin not allowed by CORS policy')
    corsErr.status = 403
    corsErr.code = 'CORS_FORBIDDEN'
    return callback(corsErr)
  })
}
