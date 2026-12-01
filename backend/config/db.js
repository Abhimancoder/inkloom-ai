import mongoose from 'mongoose'

let listenersAttached = false

export function maskMongoUri(uri) {
  if (!uri || typeof uri !== 'string') return '[unconfigured]'
  return uri.replace(/\/\/([^:]+):([^@]+)@/, '//$1:****@')
}

const KNOWN_PRODUCTION_DB_NAMES = new Set(['inkloom', 'prod', 'production'])

/**
 * Safely parses MongoDB connection metadata without exposing credentials or query tokens.
 */
export function inspectMongoTarget(uri) {
  if (!uri || typeof uri !== 'string' || !uri.trim()) {
    return { valid: false, protocol: null, host: null, dbName: null }
  }
  try {
    const parsed = new URL(uri.trim())
    const cleanPath = (parsed.pathname || '').replace(/^\/+|\/+$/g, '')
    const dbName = cleanPath.split('/')[0] || null
    return {
      valid: parsed.protocol === 'mongodb:' || parsed.protocol === 'mongodb+srv:',
      protocol: parsed.protocol.replace(/:$/, ''),
      host: parsed.hostname ? parsed.hostname.toLowerCase() : null,
      dbName
    }
  } catch {
    return { valid: false, protocol: null, host: null, dbName: null }
  }
}

/**
 * Enforces strict staging/production database isolation whenever APP_ENV or ENV is 'staging'.
 * Refuses execution if the URI points to the production 'inkloom' database or lacks explicit staging target.
 */
export function validateStagingIsolation({ env = process.env } = {}) {
  const appEnv = (env.APP_ENV || env.ENV || '').trim().toLowerCase()
  if (appEnv !== 'staging' && appEnv !== 'stage') {
    return { checked: false, ok: true, target: inspectMongoTarget(env.MONGODB_URI) }
  }

  const target = inspectMongoTarget(env.MONGODB_URI)
  if (!target.valid || !target.host) {
    throw new Error('Fatal staging isolation error: valid dedicated staging MONGODB_URI is required.')
  }

  if (!target.dbName) {
    throw new Error('Fatal staging isolation error: MONGODB_URI must explicitly specify a staging database name.')
  }

  const normalizedDb = target.dbName.toLowerCase()
  if (
    KNOWN_PRODUCTION_DB_NAMES.has(normalizedDb) ||
    /(?:^|[_-])prod(?:uction)?(?:$|[_-])/i.test(normalizedDb)
  ) {
    throw new Error(
      `Fatal staging isolation error: refusing staging connection to production database "${target.dbName}" on host "${target.host}".`
    )
  }

  const expectedCustom = (env.STAGING_EXPECTED_DB_NAME || '').trim().toLowerCase()
  const isStagingNamed = normalizedDb.includes('staging') || (expectedCustom && normalizedDb === expectedCustom)
  if (!isStagingNamed) {
    throw new Error(
      `Fatal staging isolation error: database "${target.dbName}" is not identified as a staging database (include "staging" in DB name).`
    )
  }

  const allowedHost = (env.STAGING_ALLOWED_DB_HOST || '').trim().toLowerCase()
  if (allowedHost && target.host !== allowedHost) {
    throw new Error(
      `Fatal staging isolation error: database host "${target.host}" does not match STAGING_ALLOWED_DB_HOST "${allowedHost}".`
    )
  }

  return { checked: true, ok: true, target }
}

export function isDatabaseConnected() {
  return mongoose.connection.readyState === 1
}

export function getDatabaseStateLabel() {
  const map = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting'
  }
  return map[mongoose.connection.readyState] || 'unknown'
}

export function attachDbLifecycleListeners() {
  if (listenersAttached) return
  listenersAttached = true

  mongoose.connection.on('connected', () => {
    console.log('[Inkloom DB] Connection established.')
  })

  mongoose.connection.on('disconnected', () => {
    console.warn('[Inkloom DB] Connection lost (disconnected). Protected routes will return 503 until reconnected.')
  })

  mongoose.connection.on('reconnected', () => {
    console.log('[Inkloom DB] Connection re-established.')
  })

  mongoose.connection.on('error', (error) => {
    // Log sanitized message only (never raw connection strings or credentials)
    console.error(`[Inkloom DB] Connection error: ${maskMongoUri(error?.message || 'unknown error')}`)
  })
}

/**
 * Establishes MongoDB connection with strict production configuration checks,
 * bounded timeouts, and explicit connection pool settings.
 */
export async function connectDB({ env = process.env } = {}) {
  const isProd = env.NODE_ENV === 'production'
  let uri = env.MONGODB_URI

  if (!uri || !uri.trim()) {
    if (isProd) {
      throw new Error('Fatal startup error: MONGODB_URI environment variable is required in production.')
    }
    uri = 'mongodb://127.0.0.1:27017/inkloom'
  }

  validateStagingIsolation({ env: { ...env, MONGODB_URI: uri } })

  attachDbLifecycleListeners()

  const poolSize = Number(env.DB_MAX_POOL_SIZE)
  const options = {
    maxPoolSize: Number.isInteger(poolSize) && poolSize > 0 ? poolSize : 10,
    minPoolSize: isProd ? 2 : 0,
    serverSelectionTimeoutMS: Number(env.DB_SERVER_SELECTION_TIMEOUT_MS) || 5000,
    connectTimeoutMS: Number(env.DB_CONNECT_TIMEOUT_MS) || 10000,
    socketTimeoutMS: Number(env.DB_SOCKET_TIMEOUT_MS) || 45000
  }

  console.log(`[Inkloom DB] Connecting to: ${maskMongoUri(uri)}`)

  try {
    await mongoose.connect(uri, options)
    console.log(`[Inkloom DB] Connected (db: ${mongoose.connection.name || 'inkloom'})`)
    return true
  } catch (error) {
    console.error(`[Inkloom DB] Startup connection failed: ${maskMongoUri(error?.message || 'unknown error')}`)
    if (isProd) {
      throw new Error('Fatal startup error: could not connect to production database.')
    }
    return false
  }
}
