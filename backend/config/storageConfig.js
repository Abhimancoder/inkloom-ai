import { createRequire } from 'module'

const require = createRequire(import.meta.url)

const ALLOWED_PROVIDERS = new Set(['local', 'r2'])
const PLACEHOLDER_MARKERS = ['replace_with_', 'replace-with-', 'changeme', 'your-account', 'your_account', 'example.com']

function readEnvValue(env, key) {
  if (!env || typeof env !== 'object') return undefined
  if (Object.prototype.hasOwnProperty.call(env, key)) return env[key]
  if (env === process.env) return process.env[key]
  return undefined
}

function isPlaceholder(value) {
  if (!value || typeof value !== 'string') return true
  const lower = value.trim().toLowerCase()
  if (!lower) return true
  return PLACEHOLDER_MARKERS.some((marker) => lower.includes(marker))
}

export function hasS3SdkInstalled() {
  try {
    require.resolve('@aws-sdk/client-s3')
    return true
  } catch {
    return false
  }
}

export function redactStorageErrorMessage(errOrMsg) {
  const raw = typeof errOrMsg === 'string' ? errOrMsg : errOrMsg?.message || 'Storage operation failed.'
  return String(raw)
    .replace(/https:\/\/[a-zA-Z0-9.-]+\.r2\.cloudflarestorage\.com[^\s'"]*/gi, '[REDACTED_R2_ENDPOINT]')
    .replace(/(X-Amz-(?:Credential|Signature|Security-Token)=)[^&\s'"]+/gi, '$1[REDACTED]')
    .replace(/([a-zA-Z0-9+/=_-]{24,})/g, (m) => (m.includes('-') || m.startsWith('http') ? m : '[REDACTED_KEY]'))
}

export function validateR2AccountId(accountId) {
  const clean = String(accountId || '').trim()
  if (!clean || isPlaceholder(clean)) {
    throw new Error('R2_ACCOUNT_ID is missing or uses a placeholder value.')
  }
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(clean)) {
    throw new Error('Invalid R2_ACCOUNT_ID format.')
  }
  return clean
}

export function validateR2BucketName(bucket) {
  const clean = String(bucket || '').trim()
  if (!clean || isPlaceholder(clean)) {
    throw new Error('R2_BUCKET_NAME is missing or uses a placeholder value.')
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(clean) || clean.includes('..')) {
    throw new Error('Invalid R2_BUCKET_NAME format: must match S3/R2 lowercase bucket naming rules.')
  }
  return clean
}

export function validateR2Endpoint(rawEndpoint) {
  const clean = String(rawEndpoint || '').trim().replace(/\/+$/, '')
  if (!clean || isPlaceholder(clean)) {
    throw new Error('R2_ENDPOINT (or valid R2_ACCOUNT_ID) is required for private R2 storage.')
  }

  let parsed
  try {
    parsed = new URL(clean)
  } catch {
    throw new Error('Invalid R2_ENDPOINT URL format.')
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('R2_ENDPOINT must strictly use HTTPS.')
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('R2_ENDPOINT must not include embedded credentials, query parameters, or fragments.')
  }
  const host = parsed.hostname.toLowerCase()
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
    throw new Error('R2_ENDPOINT cannot target loopback addresses.')
  }

  return parsed.origin
}

function parseOptionalBoolean(raw, varName) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null
  const normalized = String(raw).trim().toLowerCase()
  if (normalized === 'true') return true
  if (normalized === 'false') return false
  throw new Error(`Invalid ${varName} configuration: expected "true" or "false".`)
}

/**
 * Resolves and validates Inkloom AI asset storage configuration across development, staging, and production.
 * Fails closed whenever persistent storage is required or production lacks valid private R2 configuration.
 */
export function resolveStorageConfig(env = process.env) {
  const nodeEnv = String(readEnvValue(env, 'NODE_ENV') ?? 'development').trim().toLowerCase()
  const appEnv = String(readEnvValue(env, 'APP_ENV') ?? readEnvValue(env, 'ENV') ?? '').trim().toLowerCase()
  const isStaging = appEnv === 'staging' || appEnv === 'stage'
  const isProduction = nodeEnv === 'production' && !isStaging

  const rawProvider = readEnvValue(env, 'UPLOAD_STORAGE') ?? readEnvValue(env, 'OBJECT_STORAGE_PROVIDER')
  const requestedProvider = rawProvider !== undefined && rawProvider !== null
    ? String(rawProvider).trim().toLowerCase()
    : ''

  if (requestedProvider && !ALLOWED_PROVIDERS.has(requestedProvider)) {
    throw new Error(`Invalid UPLOAD_STORAGE provider "${requestedProvider}": expected "r2" or "local".`)
  }

  const requirePersistentFlag = parseOptionalBoolean(
    readEnvValue(env, 'REQUIRE_PERSISTENT_STORAGE'),
    'REQUIRE_PERSISTENT_STORAGE'
  )

  if (isProduction) {
    if (requirePersistentFlag === false) {
      throw new Error('Production runtime cannot disable persistent storage (REQUIRE_PERSISTENT_STORAGE=false is forbidden).')
    }
    if (requestedProvider === 'local') {
      throw new Error('Production runtime cannot downgrade to ephemeral local disk storage (UPLOAD_STORAGE=local is forbidden).')
    }
  }

  if (requirePersistentFlag === true && requestedProvider === 'local') {
    throw new Error('Contradictory storage configuration: REQUIRE_PERSISTENT_STORAGE=true cannot be combined with UPLOAD_STORAGE=local.')
  }

  const mustBePersistent = isProduction || requirePersistentFlag === true || requestedProvider === 'r2'

  if (!mustBePersistent) {
    return {
      provider: 'local',
      isPersistent: false,
      explicitEphemeral: isStaging && requirePersistentFlag === false,
      environment: isProduction ? 'production' : isStaging ? 'staging' : 'development',
      region: null,
      bucket: null,
      endpoint: null
    }
  }

  const accountIdRaw = readEnvValue(env, 'R2_ACCOUNT_ID')
  const bucketRaw = readEnvValue(env, 'R2_BUCKET_NAME') ?? readEnvValue(env, 'OBJECT_STORAGE_BUCKET')
  const accessKeyId = String(readEnvValue(env, 'R2_ACCESS_KEY_ID') ?? readEnvValue(env, 'OBJECT_STORAGE_ACCESS_KEY_ID') ?? '').trim()
  const secretAccessKey = String(readEnvValue(env, 'R2_SECRET_ACCESS_KEY') ?? readEnvValue(env, 'OBJECT_STORAGE_SECRET_ACCESS_KEY') ?? '').trim()
  const endpointRaw = readEnvValue(env, 'R2_ENDPOINT') ?? readEnvValue(env, 'OBJECT_STORAGE_ENDPOINT')
  const region = String(readEnvValue(env, 'R2_REGION') ?? 'auto').trim() || 'auto'

  if (!/^[a-z0-9_-]{2,32}$/i.test(region)) {
    throw new Error('Invalid R2_REGION format.')
  }

  const bucket = validateR2BucketName(bucketRaw)

  if (!accessKeyId || isPlaceholder(accessKeyId)) {
    throw new Error('R2_ACCESS_KEY_ID is missing or uses a placeholder value.')
  }
  if (!secretAccessKey || isPlaceholder(secretAccessKey)) {
    throw new Error('R2_SECRET_ACCESS_KEY is missing or uses a placeholder value.')
  }

  let accountId = null
  let endpoint
  if (endpointRaw && String(endpointRaw).trim()) {
    endpoint = validateR2Endpoint(endpointRaw)
    if (accountIdRaw && String(accountIdRaw).trim()) {
      accountId = validateR2AccountId(accountIdRaw)
    }
  } else {
    accountId = validateR2AccountId(accountIdRaw)
    endpoint = `https://${accountId}.r2.cloudflarestorage.com`
  }

  return {
    provider: 'r2',
    isPersistent: true,
    explicitEphemeral: false,
    environment: isProduction ? 'production' : isStaging ? 'staging' : 'development',
    accountId,
    bucket,
    endpoint,
    region,
    accessKeyId,
    secretAccessKey
  }
}
