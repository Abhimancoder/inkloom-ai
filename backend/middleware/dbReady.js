import { isDatabaseConnected } from '../config/db.js'

/**
 * Prevents protected API operations from executing against an unavailable database.
 * Can accept an injected readiness check (for unit testing startup/readiness gates).
 */
export function createDbReadyMiddleware(checkConnected = isDatabaseConnected) {
  return (req, res, next) => {
    if (!checkConnected()) {
      return res.status(503).json({
        success: false,
        ready: false,
        error: 'Service temporarily unavailable: database connection is not ready.'
      })
    }
    return next()
  }
}

export const requireDbReady = createDbReadyMiddleware()
