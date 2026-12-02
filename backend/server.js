import dotenv from 'dotenv'
import mongoose from 'mongoose'
import { connectDB } from './config/db.js'
import { getJwtSecret } from './utils/jwt.js'
import { resolveCookieSecurityPolicy } from './routes/authRoutes.js'
import { resolveStorageConfig } from './config/storageConfig.js'
import { createApp } from './app.js'

dotenv.config()

const PORT = Number(process.env.PORT) || 5000
const HOST = process.env.HOST || '0.0.0.0'

/**
 * Safe startup sequence:
 * 1. Validate required security configuration (JWT_SECRET in production)
 * 2. Establish database connection BEFORE opening HTTP listener
 * 3. Start Express server only after readiness requirements are satisfied
 * 4. Register graceful shutdown handlers for Render/Railway zero-downtime deploys
 */
export async function startServer() {
  const isProd = process.env.NODE_ENV === 'production'

  try {
    resolveCookieSecurityPolicy(process.env)
  } catch (err) {
    console.error(`[Inkloom Startup] ${err.message}`)
    process.exit(1)
  }

  try {
    resolveStorageConfig(process.env)
  } catch (err) {
    console.error(`[Inkloom Startup] ${err.message}`)
    process.exit(1)
  }

  try {
    getJwtSecret()
  } catch (err) {
    console.error(`[Inkloom Startup] ${err.message}`)
    if (isProd) {
      process.exit(1)
    }
  }

  let dbConnected = false
  try {
    dbConnected = await connectDB()
  } catch (err) {
    console.error(`[Inkloom Startup] ${err.message}`)
    process.exit(1)
  }

  if (!dbConnected && isProd) {
    console.error('[Inkloom Startup] Refusing to start HTTP listener in production without a connected database.')
    process.exit(1)
  }

  const app = createApp()
  const server = app.listen(PORT, HOST, () => {
    console.log(`[Inkloom Backend] Server running on ${HOST}:${PORT} (${process.env.NODE_ENV || 'development'})`)
    console.log(`[Inkloom Backend] Liveness: /api/health | Readiness: /api/ready`)
  })

  let shuttingDown = false
  const shutdown = async (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`[Inkloom Backend] Received ${signal}. Closing HTTP server and database connections...`)

    const forceTimer = setTimeout(() => {
      console.error('[Inkloom Backend] Graceful shutdown timed out; forcing exit.')
      process.exit(1)
    }, 10_000)
    forceTimer.unref()

    server.close(async () => {
      try {
        await mongoose.disconnect()
        console.log('[Inkloom Backend] Graceful shutdown complete.')
        process.exit(0)
      } catch (err) {
        console.error('[Inkloom Backend] Error disconnecting database:', err?.message || err)
        process.exit(1)
      }
    })
  }

  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))

  return server
}

if (process.argv[1] && process.argv[1].endsWith('server.js')) {
  startServer().catch((err) => {
    console.error('[Inkloom Startup] Unhandled startup failure:', err?.message || err)
    process.exit(1)
  })
}
