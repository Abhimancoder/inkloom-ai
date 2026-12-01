/**
 * Route-Specific Configurable Rate Limiter Middleware.
 *
 * Uses a bounded in-memory sliding/fixed-window store by default for single-instance
 * deployments and supports an injected distributed store (e.g. Redis) via options.store
 * for multi-instance production hosting.
 */

export class MemoryRateLimitStore {
  constructor(maxEntries = 10000) {
    this.hits = new Map()
    this.maxEntries = maxEntries
  }

  async increment(key, windowMs) {
    const now = Date.now()
    let entry = this.hits.get(key)

    if (!entry || now >= entry.resetAt) {
      if (this.hits.size >= this.maxEntries) {
        // Evict oldest expired/first entry to keep memory bounded
        const firstKey = this.hits.keys().next().value
        if (firstKey !== undefined) this.hits.delete(firstKey)
      }
      entry = { count: 1, resetAt: now + windowMs }
      this.hits.set(key, entry)
      return entry
    }

    entry.count += 1
    return entry
  }

  reset() {
    this.hits.clear()
  }
}

function parsePositiveInt(raw, fallback) {
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

/**
 * Builds an Express rate-limiting middleware for a named route category.
 */
export function createRateLimiter({
  name = 'default',
  windowMs = 60_000,
  max = 60,
  envMaxKey = null,
  envWindowKey = null,
  store = new MemoryRateLimitStore(),
  keyGenerator = (req) => `${name}:${req.user?.id || req.ip || 'anonymous'}`
} = {}) {
  return async (req, res, next) => {
    const effectiveMax = envMaxKey ? parsePositiveInt(process.env[envMaxKey], max) : max
    const effectiveWindowMs = envWindowKey ? parsePositiveInt(process.env[envWindowKey], windowMs) : windowMs

    const key = keyGenerator(req)

    try {
      const record = await store.increment(key, effectiveWindowMs)
      const now = Date.now()
      const remaining = Math.max(0, effectiveMax - record.count)
      const retryAfterSeconds = Math.max(1, Math.ceil((record.resetAt - now) / 1000))

      res.setHeader('X-RateLimit-Limit', String(effectiveMax))
      res.setHeader('X-RateLimit-Remaining', String(remaining))
      res.setHeader('X-RateLimit-Reset', String(Math.ceil(record.resetAt / 1000)))

      if (record.count > effectiveMax) {
        res.setHeader('Retry-After', String(retryAfterSeconds))
        return res.status(429).json({
          success: false,
          error: 'Too many requests. Please try again later.',
          retryAfterSeconds
        })
      }

      return next()
    } catch {
      // Fail open on transient store failure while still proceeding cleanly
      return next()
    }
  }
}

/**
 * Factory producing Inkloom AI's route-specific rate limiters.
 * Creating via factory allows isolated limiter instances per app/test suite.
 */
export function createAppRateLimiters(overrides = {}) {
  return {
    authLimiter: createRateLimiter({
      name: 'auth',
      windowMs: 15 * 60_000,
      max: overrides.authMax ?? 20,
      envMaxKey: 'RATE_LIMIT_AUTH_MAX',
      envWindowKey: 'RATE_LIMIT_AUTH_WINDOW_MS'
    }),
    assistantLimiter: createRateLimiter({
      name: 'assistant',
      windowMs: 5 * 60_000,
      max: overrides.assistantMax ?? 30,
      envMaxKey: 'RATE_LIMIT_ASSISTANT_MAX',
      envWindowKey: 'RATE_LIMIT_WINDOW_MS'
    }),
    auditLimiter: createRateLimiter({
      name: 'audit',
      windowMs: 5 * 60_000,
      max: overrides.auditMax ?? 25,
      envMaxKey: 'RATE_LIMIT_AUDIT_MAX',
      envWindowKey: 'RATE_LIMIT_WINDOW_MS'
    }),
    rewriteLimiter: createRateLimiter({
      name: 'rewrite',
      windowMs: 5 * 60_000,
      max: overrides.rewriteMax ?? 30,
      envMaxKey: 'RATE_LIMIT_REWRITE_MAX',
      envWindowKey: 'RATE_LIMIT_WINDOW_MS'
    }),
    integrationLimiter: createRateLimiter({
      name: 'integration',
      windowMs: 5 * 60_000,
      max: overrides.integrationMax ?? 20,
      envMaxKey: 'RATE_LIMIT_INTEGRATION_MAX',
      envWindowKey: 'RATE_LIMIT_WINDOW_MS'
    }),
    writeLimiter: createRateLimiter({
      name: 'write',
      windowMs: 5 * 60_000,
      max: overrides.writeMax ?? 60,
      envMaxKey: 'RATE_LIMIT_WRITE_MAX',
      envWindowKey: 'RATE_LIMIT_WINDOW_MS'
    }),
    readLimiter: createRateLimiter({
      name: 'read',
      windowMs: 60_000,
      max: overrides.readMax ?? 120,
      envMaxKey: 'RATE_LIMIT_READ_MAX'
    })
  }
}
