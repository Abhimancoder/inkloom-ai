#!/usr/bin/env node
/**
 * Inkloom AI — Staging Deployment Preflight & Isolation Safety Validator.
 *
 * Non-mutating local validator: NEVER connects to Atlas, NEVER executes deploys,
 * and NEVER prints secrets or full connection URIs.
 */

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { inspectMongoTarget, validateStagingIsolation } from '../config/db.js'
import { resolveCookieSecurityPolicy } from '../routes/authRoutes.js'
import { hasS3SdkInstalled, resolveStorageConfig } from '../config/storageConfig.js'

const __filename = fileURLToPath(import.meta.url)
const PRODUCTION_FRONTEND_ORIGIN = 'https://inkloom-ai-snowy.vercel.app'
const PLACEHOLDER_MARKERS = ['replace_with_', 'replace-with-', 'your-cloud-backend', 'example.com', 'staging-user', 'changeme']

function looksLikePlaceholder(value) {
  if (!value || typeof value !== 'string') return true
  const lower = value.toLowerCase()
  return PLACEHOLDER_MARKERS.some((marker) => lower.includes(marker))
}

function recordCheck(results, id, name, status, detail) {
  results.push({ id, name, status, detail })
}

export function validateStagingEnvironment({
  backendEnv = {},
  frontendEnv = {},
  pythonEnv = {},
  bundlePaths = [],
  checkSdkInstalled = hasS3SdkInstalled,
  checkAdapterExists = () =>
    fs.existsSync(path.resolve(path.dirname(__filename), '../services/storage/r2StorageProvider.js')) &&
    fs.existsSync(path.resolve(path.dirname(__filename), '../services/storage/storageService.js')),
  liveStorageVerified = false
} = {}) {
  const results = []

  // 1. Environment identifiers & cookie security policy
  const appEnv = (backendEnv.APP_ENV || backendEnv.ENV || '').trim().toLowerCase()
  const nodeEnv = (backendEnv.NODE_ENV || '').trim().toLowerCase()
  let cookiePolicyError = null
  try {
    resolveCookieSecurityPolicy(backendEnv)
  } catch (err) {
    cookiePolicyError = err.message
  }

  if (appEnv !== 'staging' && appEnv !== 'stage') {
    recordCheck(results, 'ENV_TAG', 'Backend staging environment marker', 'FAIL', 'APP_ENV must be set to "staging".')
  } else if (nodeEnv !== 'production') {
    recordCheck(
      results,
      'ENV_TAG',
      'Backend staging environment marker',
      'FAIL',
      'Hosted staging backends must set NODE_ENV="production" alongside APP_ENV="staging" to enforce Secure cookies and strict checks.'
    )
  } else if (cookiePolicyError) {
    recordCheck(results, 'ENV_TAG', 'Backend staging environment marker', 'FAIL', cookiePolicyError)
  } else {
    recordCheck(results, 'ENV_TAG', 'Backend staging environment marker', 'PASS', 'APP_ENV=staging with NODE_ENV=production and Secure cookie policy.')
  }

  // 2. Database isolation check (refuses production /inkloom or localhost)
  try {
    const dbCheck = validateStagingIsolation({
      env: { ...backendEnv, APP_ENV: 'staging' }
    })
    const host = dbCheck.target?.host || ''
    if (looksLikePlaceholder(host)) {
      recordCheck(
        results,
        'DB_ISOLATION',
        'Atlas staging database isolation',
        'FAIL',
        `MONGODB_URI uses a placeholder host "${host}" instead of a real staging Atlas cluster.`
      )
    } else if (host === 'localhost' || host === '127.0.0.1') {
      recordCheck(
        results,
        'DB_ISOLATION',
        'Atlas staging database isolation',
        'FAIL',
        `MONGODB_URI targets local host "${host}" rather than a remote staging Atlas cluster.`
      )
    } else {
      recordCheck(
        results,
        'DB_ISOLATION',
        'Atlas staging database isolation',
        'PASS',
        `Dedicated staging database "${dbCheck.target?.dbName}" on host "${host}".`
      )
    }
  } catch (err) {
    const target = inspectMongoTarget(backendEnv.MONGODB_URI)
    recordCheck(
      results,
      'DB_ISOLATION',
      'Atlas staging database isolation',
      'FAIL',
      `${err.message} (db=${target.dbName || 'unset'}, host=${target.host || 'unset'})`
    )
  }

  // 3. JWT Secret verification (never expose secret text)
  const jwtSecret = (backendEnv.JWT_SECRET || '').trim()
  if (jwtSecret.length < 32 || looksLikePlaceholder(jwtSecret)) {
    recordCheck(
      results,
      'JWT_SECRET',
      'Staging JWT signing secret',
      'FAIL',
      'JWT_SECRET must be a real CSPRNG secret >= 32 characters (not empty or placeholder).'
    )
  } else {
    recordCheck(results, 'JWT_SECRET', 'Staging JWT signing secret', 'PASS', `Configured (length=${jwtSecret.length}).`)
  }

  // 4. Backend CORS origins
  const rawAllowedOrigins = (backendEnv.ALLOWED_ORIGINS || '').trim()
  const origins = rawAllowedOrigins.split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean)
  if (origins.length === 0 || origins.includes('*')) {
    recordCheck(
      results,
      'BACKEND_CORS',
      'Backend staging CORS allowlist',
      'FAIL',
      'ALLOWED_ORIGINS must specify explicit staging origin(s) and must never contain wildcard "*".'
    )
  } else if (origins.includes(PRODUCTION_FRONTEND_ORIGIN)) {
    recordCheck(
      results,
      'BACKEND_CORS',
      'Backend staging CORS allowlist',
      'FAIL',
      `ALLOWED_ORIGINS includes production URL "${PRODUCTION_FRONTEND_ORIGIN}". Keep staging origins isolated.`
    )
  } else if (origins.some((o) => !o.startsWith('https://') || o.includes('localhost') || o.includes('127.0.0.1') || looksLikePlaceholder(o))) {
    recordCheck(
      results,
      'BACKEND_CORS',
      'Backend staging CORS allowlist',
      'FAIL',
      'Hosted staging ALLOWED_ORIGINS must use real HTTPS origins (never placeholders or localhost).'
    )
  } else {
    recordCheck(results, 'BACKEND_CORS', 'Backend staging CORS allowlist', 'PASS', `${origins.length} isolated HTTPS origin(s) configured.`)
  }

  // 5. Frontend staging API URL & zero exposed secret env vars
  const viteApiUrl = (frontendEnv.VITE_API_URL || '').trim().replace(/\/+$/, '')
  if (!viteApiUrl || looksLikePlaceholder(viteApiUrl)) {
    recordCheck(
      results,
      'FRONTEND_API_URL',
      'Frontend staging VITE_API_URL',
      'FAIL',
      'VITE_API_URL must be configured to the staging backend HTTPS /api URL.'
    )
  } else if (!viteApiUrl.startsWith('https://') || viteApiUrl.includes('localhost') || viteApiUrl.includes('127.0.0.1')) {
    recordCheck(
      results,
      'FRONTEND_API_URL',
      'Frontend staging VITE_API_URL',
      'FAIL',
      'VITE_API_URL must use https:// in staging and never localhost.'
    )
  } else if (
    backendEnv.PRODUCTION_API_URL &&
    viteApiUrl === String(backendEnv.PRODUCTION_API_URL).trim().replace(/\/+$/, '')
  ) {
    recordCheck(
      results,
      'FRONTEND_API_URL',
      'Frontend staging VITE_API_URL',
      'FAIL',
      'VITE_API_URL points to the production backend API URL.'
    )
  } else {
    recordCheck(results, 'FRONTEND_API_URL', 'Frontend staging VITE_API_URL', 'PASS', `Configured HTTPS endpoint (${new URL(viteApiUrl).host}).`)
  }

  const forbiddenFrontendKeys = Object.keys(frontendEnv).filter(
    (k) => k.startsWith('VITE_') && /(SECRET|PASSWORD|TOKEN|KEY|URI)/i.test(k) && frontendEnv[k]
  )
  if (forbiddenFrontendKeys.length > 0) {
    recordCheck(
      results,
      'FRONTEND_ENV_SECRETS',
      'Frontend VITE_ env isolation',
      'FAIL',
      `Sensitive key(s) exposed with VITE_ prefix: ${forbiddenFrontendKeys.join(', ')}`
    )
  } else {
    recordCheck(results, 'FRONTEND_ENV_SECRETS', 'Frontend VITE_ env isolation', 'PASS', 'Zero secret keys prefixed with VITE_.')
  }

  // 6. Python ML service & Internal Secret consistency
  const mlUrl = (backendEnv.PYTHON_ML_URL || '').trim()
  const nodeMlSecret = (backendEnv.INTERNAL_ML_SECRET || '').trim()
  const pySecret = (pythonEnv.INTERNAL_ML_SECRET || '').trim()
  const pyOrigins = (pythonEnv.ALLOWED_ORIGINS || '').trim()

  if (!mlUrl && !pythonEnv.APP_ENV) {
    recordCheck(
      results,
      'PYTHON_ML',
      'Python ML microservice config',
      'WARNING',
      'PYTHON_ML_URL not configured (Express deterministic/fallback audit mode active; optional ML offline).'
    )
  } else {
    if (looksLikePlaceholder(mlUrl) || mlUrl.includes('localhost') || mlUrl.includes('127.0.0.1')) {
      recordCheck(results, 'PYTHON_ML_URL', 'Python ML service URL', 'FAIL', 'PYTHON_ML_URL cannot target localhost or placeholder hosts in cloud staging.')
    } else {
      recordCheck(results, 'PYTHON_ML_URL', 'Python ML service URL', 'PASS', `Configured (${mlUrl}).`)
    }

    if (nodeMlSecret.length < 24 || looksLikePlaceholder(nodeMlSecret)) {
      recordCheck(
        results,
        'INTERNAL_ML_SECRET',
        'Node-to-Python internal ML secret',
        'FAIL',
        'INTERNAL_ML_SECRET (>= 24 chars) is mandatory when Python ML service is enabled in staging.'
      )
    } else if (pythonEnv.APP_ENV && pySecret !== nodeMlSecret) {
      recordCheck(
        results,
        'INTERNAL_ML_SECRET',
        'Node-to-Python internal ML secret',
        'FAIL',
        'Python INTERNAL_ML_SECRET does not match Backend INTERNAL_ML_SECRET.'
      )
    } else {
      recordCheck(results, 'INTERNAL_ML_SECRET', 'Node-to-Python internal ML secret', 'PASS', `Configured & aligned (length=${nodeMlSecret.length}).`)
    }

    if (pythonEnv.APP_ENV !== undefined) {
      const pyAppEnv = (pythonEnv.APP_ENV || '').trim().toLowerCase()
      const pyList = pyOrigins.split(',').map((s) => s.trim()).filter(Boolean)
      if (pyAppEnv !== 'staging' && pyAppEnv !== 'stage') {
        recordCheck(results, 'PYTHON_ENV', 'Python staging environment', 'FAIL', 'Python APP_ENV must be "staging".')
      } else if (pyList.length === 0 || pyList.includes('*')) {
        recordCheck(results, 'PYTHON_CORS', 'Python CORS allowlist', 'FAIL', 'Python ALLOWED_ORIGINS must be explicit (no "*").')
      } else {
        recordCheck(results, 'PYTHON_CORS', 'Python staging CORS & env', 'PASS', `${pyList.length} origin(s) allowed under APP_ENV=staging.`)
      }
    }
  }

  // 7. Persistent upload object storage readiness (F-10)
  const sdkPresent = Boolean(checkSdkInstalled())
  const adapterPresent = Boolean(checkAdapterExists())
  try {
    const storagePlan = resolveStorageConfig({
      APP_ENV: backendEnv.APP_ENV || 'staging',
      NODE_ENV: backendEnv.NODE_ENV || 'production',
      ...backendEnv
    })

    if (storagePlan.provider === 'r2') {
      if (!sdkPresent) {
        recordCheck(
          results,
          'UPLOAD_STORAGE',
          'Persistent object storage',
          'FAIL',
          'Storage SDK "@aws-sdk/client-s3" is missing for configured private R2 storage.'
        )
      } else if (!adapterPresent) {
        recordCheck(
          results,
          'UPLOAD_STORAGE',
          'Persistent object storage',
          'FAIL',
          'Backend R2 storage adapter implementation is missing.'
        )
      } else if (liveStorageVerified) {
        recordCheck(
          results,
          'UPLOAD_STORAGE',
          'Persistent object storage',
          'PASS',
          `Private R2 storage ("${storagePlan.bucket}", region="${storagePlan.region}") verified.`
        )
      } else {
        recordCheck(
          results,
          'UPLOAD_STORAGE',
          'Persistent object storage',
          'NOT VERIFIED',
          `Private R2 SDK, adapter, and config are ready (bucket="${storagePlan.bucket}", region="${storagePlan.region}"), but live R2 bucket connectivity has NOT VERIFIED offline.`
        )
      }
    } else if (storagePlan.explicitEphemeral) {
      recordCheck(
        results,
        'UPLOAD_STORAGE',
        'Persistent object storage',
        'WARNING',
        'Local ephemeral storage is explicitly permitted (REQUIRE_PERSISTENT_STORAGE=false); uploaded assets are NOT durable across restarts or redeploys.'
      )
    } else {
      recordCheck(
        results,
        'UPLOAD_STORAGE',
        'Persistent object storage',
        'WARNING',
        'External object storage (R2/S3) is not configured; visual uploads remain ephemeral on container disk (F-10 limitation).'
      )
    }
  } catch (storageErr) {
    recordCheck(
      results,
      'UPLOAD_STORAGE',
      'Persistent object storage',
      'FAIL',
      storageErr.message
    )
  }

  // 8. Production bundle hygiene scan if built dist JS paths supplied
  if (bundlePaths.length === 0) {
    recordCheck(results, 'BUNDLE_SCAN', 'Built frontend bundle scan', 'NOT VERIFIED', 'No dist/assets/*.js files supplied to scan.')
  } else {
    const leakPattern = /localhost:5000|localhost:8000|MONGODB_URI|mongodb\+srv|gsk_|JWT_SECRET|hooks\.slack\.com|localStorage|INTERNAL_ML_SECRET|R2_ACCESS_KEY_ID|R2_SECRET_ACCESS_KEY|r2\.cloudflarestorage\.com/
    const leakedFiles = []
    for (const filePath of bundlePaths) {
      const content = fs.readFileSync(filePath, 'utf8')
      if (leakPattern.test(content)) {
        leakedFiles.push(path.basename(filePath))
      }
    }
    if (leakedFiles.length > 0) {
      recordCheck(results, 'BUNDLE_SCAN', 'Built frontend bundle scan', 'FAIL', `Disallowed strings detected in: ${leakedFiles.join(', ')}`)
    } else {
      recordCheck(results, 'BUNDLE_SCAN', 'Built frontend bundle scan', 'PASS', `Scanned ${bundlePaths.length} bundle file(s) with 0 forbidden strings.`)
    }
  }

  const hasFailures = results.some((r) => r.status === 'FAIL')
  const hasWarnings = results.some((r) => r.status === 'WARNING')

  return {
    passed: !hasFailures,
    hasWarnings,
    summary: {
      pass: results.filter((r) => r.status === 'PASS').length,
      fail: results.filter((r) => r.status === 'FAIL').length,
      warning: results.filter((r) => r.status === 'WARNING').length,
      notVerified: results.filter((r) => r.status === 'NOT VERIFIED').length
    },
    results
  }
}

function parseEnvFileSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {}
  const raw = fs.readFileSync(filePath, 'utf8')
  const envMap = {}
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx > 0) {
      envMap[trimmed.slice(0, eqIdx).trim()] = trimmed.slice(eqIdx + 1).trim()
    }
  }
  return envMap
}

function runCli() {
  const args = process.argv.slice(2)
  const getArg = (flag) => {
    const idx = args.indexOf(flag)
    return idx >= 0 ? args[idx + 1] : null
  }

  const backendEnv = getArg('--backend-env') ? parseEnvFileSafe(getArg('--backend-env')) : { ...process.env }
  const frontendEnv = getArg('--frontend-env') ? parseEnvFileSafe(getArg('--frontend-env')) : { ...process.env }
  const pythonEnv = getArg('--python-env') ? parseEnvFileSafe(getArg('--python-env')) : {}

  const distAssetsDir = path.resolve(path.dirname(__filename), '../../frontend/dist/assets')
  const bundlePaths = fs.existsSync(distAssetsDir)
    ? fs.readdirSync(distAssetsDir).filter((f) => f.endsWith('.js')).map((f) => path.join(distAssetsDir, f))
    : []

  const report = validateStagingEnvironment({ backendEnv, frontendEnv, pythonEnv, bundlePaths })
  console.log('=== INKLOOM AI STAGING CONFIGURATION PREFLIGHT ===')
  for (const item of report.results) {
    console.log(`[${item.status}] ${item.id} (${item.name}): ${item.detail}`)
  }
  console.log(`Summary: PASS=${report.summary.pass} FAIL=${report.summary.fail} WARNING=${report.summary.warning} NOT_VERIFIED=${report.summary.notVerified}`)
  process.exit(report.passed ? 0 : 1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runCli()
}
