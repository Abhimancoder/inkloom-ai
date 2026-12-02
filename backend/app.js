import express from 'express'
import path from 'path'
import fs from 'fs'
import { fileURLToPath } from 'url'
import { createCorsMiddleware } from './middleware/corsConfig.js'
import { createAppRateLimiters } from './middleware/rateLimiter.js'
import { createDbReadyMiddleware } from './middleware/dbReady.js'
import { createAuthenticate } from './middleware/auth.js'
import { globalErrorHandler, notFoundHandler } from './middleware/errorHandler.js'
import { getDatabaseStateLabel, isDatabaseConnected } from './config/db.js'
import { resolveCookieSecurityPolicy } from './routes/authRoutes.js'
import { createStorageService } from './services/storage/storageService.js'

import { createProfileRouter } from './routes/profileRoutes.js'
import { createAuthRouter } from './routes/authRoutes.js'
import { createCheckRouter } from './routes/checkRoutes.js'
import { createReviewRouter } from './routes/reviewRoutes.js'
import { createAssistantRouter } from './routes/assistantRoutes.js'
import { createMonitoringRouter } from './routes/monitoringRoutes.js'
import { createReportRouter } from './routes/reportRoutes.js'
import { createAlertRouter } from './routes/alertRoutes.js'
import { createApprovedCopyRouter } from './routes/approvedCopyRoutes.js'
import { createRewriteRouter } from './routes/rewriteRoutes.js'
import { createIntegrationRouter } from './routes/integrationRoutes.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

/**
 * Builds the configured Express application without initiating network listen or DB connect side-effects.
 * This separation enables reliable startup sequencing in server.js and fast automated testing.
 */
export function createApp({
  env = process.env,
  rateLimiters = createAppRateLimiters(),
  isDbReady = isDatabaseConnected,
  getDbLabel = getDatabaseStateLabel,
  validateWebhookUrl,
  assistantFetchFn,
  UserModel,
  storageService
} = {}) {
  const uploadsDir = path.join(__dirname, 'uploads')
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true })
  }
  resolveCookieSecurityPolicy(env)
  const activeStorageService = storageService || createStorageService({ env, uploadsDir })

  const app = express()
  app.disable('x-powered-by')

  if (env.TRUST_PROXY !== undefined) {
    app.set('trust proxy', env.TRUST_PROXY === 'true' ? 1 : Number(env.TRUST_PROXY) || 1)
  }

  // Baseline security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    next()
  })

  // Hardened environment-driven CORS
  app.use(createCorsMiddleware(env))

  // Bounded JSON parser
  app.use(express.json({ limit: '1mb' }))

  // Note (F-10): Uploaded visual assets are served strictly via authenticated, brand-scoped
  // GET /api/checks/:id/asset rather than unauthenticated public static directories.

  // Liveness endpoint (process alive — no sensitive DB host/URI strings)
  app.get('/api/health', (_req, res) => {
    const connected = Boolean(isDbReady())
    res.status(200).json({
      status: 'ok',
      service: 'inkloom-backend',
      version: '1.0.0',
      ready: connected,
      database: {
        status: connected ? 'connected' : getDbLabel(),
        connected
      },
      timestamp: new Date().toISOString()
    })
  })

  // Readiness probe (200 only when database is connected & ready for protected operations)
  app.get('/api/ready', (_req, res) => {
    const connected = Boolean(isDbReady())
    if (!connected) {
      return res.status(503).json({
        success: false,
        ready: false,
        database: { status: getDbLabel(), connected: false },
        error: 'Database is not ready.'
      })
    }
    return res.status(200).json({
      success: true,
      ready: true,
      database: { status: 'connected', connected: true }
    })
  })

  const dbReadyMiddleware = createDbReadyMiddleware(isDbReady)
  const authMiddleware = createAuthenticate({ UserModel, isDbReady })

  // Authenticated, rate-limited, validated API routers
  app.use('/api/auth', createAuthRouter({ rateLimiters, dbReadyMiddleware, UserModel, authMiddleware, env }))
  app.use('/api/profiles', createProfileRouter({ rateLimiters, dbReadyMiddleware, UserModel, authMiddleware }))
  app.use('/api/checks', createCheckRouter({ rateLimiters, dbReadyMiddleware, authMiddleware, storageService: activeStorageService }))
  app.use('/api/reviews', createReviewRouter({ rateLimiters, dbReadyMiddleware, authMiddleware }))
  app.use('/api/assistant', createAssistantRouter({ rateLimiters, fetchFn: assistantFetchFn, isDbReady, env, authMiddleware }))
  app.use('/api/monitoring', createMonitoringRouter({ rateLimiters, dbReadyMiddleware, authMiddleware }))
  app.use('/api/reports', createReportRouter({ rateLimiters, dbReadyMiddleware, authMiddleware }))
  app.use('/api/alerts', createAlertRouter({ rateLimiters, dbReadyMiddleware, authMiddleware }))
  app.use('/api/approved-copy', createApprovedCopyRouter({ rateLimiters, dbReadyMiddleware, authMiddleware }))
  app.use('/api/rewrites', createRewriteRouter({ rateLimiters, dbReadyMiddleware, authMiddleware }))
  app.use('/api/integrations', createIntegrationRouter({ rateLimiters, dbReadyMiddleware, validateWebhookUrl, env, authMiddleware }))

  // Centralized 404 & safe error handlers
  app.use(notFoundHandler)
  app.use(globalErrorHandler)

  return app
}
