import test from 'node:test'
import assert from 'node:assert/strict'

import { connectDB, inspectMongoTarget, validateStagingIsolation } from '../config/db.js'
import { validateStagingEnvironment } from '../scripts/validateStagingConfig.js'

test('Phase 3A.1 DB Isolation Guard: refuses /inkloom production DB and accepts dedicated staging DB without leaking credentials', async () => {
  const prodUri = 'mongodb+srv://user:TopSecretPass99@cluster0.r2trjmg.mongodb.net/inkloom?retryWrites=true&w=majority'
  const stagingUri = 'mongodb+srv://stg_user:StgPass99@staging-cluster.mongodb.net/inkloom_staging?retryWrites=true&w=majority'

  const inspected = inspectMongoTarget(prodUri)
  assert.equal(inspected.dbName, 'inkloom')
  assert.equal(inspected.host, 'cluster0.r2trjmg.mongodb.net')
  assert.equal(JSON.stringify(inspected).includes('TopSecretPass99'), false)

  // Refuses staging run against /inkloom production DB without connecting
  assert.throws(
    () => validateStagingIsolation({ env: { APP_ENV: 'staging', MONGODB_URI: prodUri } }),
    /refusing staging connection to production database "inkloom"/
  )

  await assert.rejects(
    () => connectDB({ env: { APP_ENV: 'staging', NODE_ENV: 'production', MONGODB_URI: prodUri } }),
    /refusing staging connection to production database "inkloom"/
  )

  // Refuses DB missing staging identifier
  assert.throws(
    () =>
      validateStagingIsolation({
        env: { APP_ENV: 'staging', MONGODB_URI: 'mongodb+srv://u:p@cluster.mongodb.net/inkloom_qa' }
      }),
    /not identified as a staging database/
  )

  // Accepts dedicated staging DB + optional host verification
  const ok = validateStagingIsolation({
    env: {
      APP_ENV: 'staging',
      MONGODB_URI: stagingUri,
      STAGING_ALLOWED_DB_HOST: 'staging-cluster.mongodb.net'
    }
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.target.dbName, 'inkloom_staging')
})

test('Phase 3A.1 Staging Safety Validator: enforces isolation, catches misconfigurations, and never leaks secrets', () => {
  const validSecret = 'staging_jwt_secret_csprng_value_at_least_32_chars_long'
  const validMlSecret = 'staging_internal_ml_secret_24_plus_chars'
  const validStagingUri = 'mongodb+srv://stg_user:SecretDbPass123@staging.mongodb.net/inkloom_staging'

  // 1. Clean staging configuration passes (with only WARNING for unconfigured persistent storage)
  const cleanReport = validateStagingEnvironment({
    backendEnv: {
      APP_ENV: 'staging',
      NODE_ENV: 'production',
      MONGODB_URI: validStagingUri,
      JWT_SECRET: validSecret,
      ALLOWED_ORIGINS: 'https://inkloom-staging.vercel.app',
      PYTHON_ML_URL: 'https://inkloom-ml-staging.onrender.com',
      INTERNAL_ML_SECRET: validMlSecret
    },
    frontendEnv: {
      VITE_API_URL: 'https://inkloom-api-staging.onrender.com/api'
    },
    pythonEnv: {
      APP_ENV: 'staging',
      ALLOWED_ORIGINS: 'https://inkloom-api-staging.onrender.com',
      INTERNAL_ML_SECRET: validMlSecret
    },
    bundlePaths: []
  })

  assert.equal(cleanReport.passed, true)
  assert.equal(cleanReport.summary.fail, 0)
  assert.equal(cleanReport.summary.warning, 1) // UPLOAD_STORAGE ephemeral warning
  const serialized = JSON.stringify(cleanReport)
  assert.equal(serialized.includes(validSecret), false)
  assert.equal(serialized.includes(validMlSecret), false)
  assert.equal(serialized.includes('SecretDbPass123'), false)

  // 2. Rejects production URI reuse, localhost Vite API, wildcard CORS, missing ML secret, and VITE_ secrets
  const badReport = validateStagingEnvironment({
    backendEnv: {
      APP_ENV: 'production',
      NODE_ENV: 'development',
      MONGODB_URI: 'mongodb+srv://u:p@cluster0.r2trjmg.mongodb.net/inkloom',
      JWT_SECRET: 'short',
      ALLOWED_ORIGINS: '*,https://inkloom-ai-snowy.vercel.app',
      PYTHON_ML_URL: 'http://localhost:8000',
      INTERNAL_ML_SECRET: '',
      REQUIRE_PERSISTENT_STORAGE: 'true'
    },
    frontendEnv: {
      VITE_API_URL: 'http://localhost:5000/api',
      VITE_GROQ_API_KEY: 'gsk_oops_leaked'
    },
    pythonEnv: {
      APP_ENV: 'development',
      ALLOWED_ORIGINS: '*',
      INTERNAL_ML_SECRET: 'mismatch'
    },
    bundlePaths: []
  })

  assert.equal(badReport.passed, false)
  const failedIds = new Set(badReport.results.filter((r) => r.status === 'FAIL').map((r) => r.id))
  for (const expectedId of [
    'ENV_TAG',
    'DB_ISOLATION',
    'JWT_SECRET',
    'BACKEND_CORS',
    'FRONTEND_API_URL',
    'FRONTEND_ENV_SECRETS',
    'PYTHON_ML_URL',
    'INTERNAL_ML_SECRET',
    'PYTHON_ENV',
    'UPLOAD_STORAGE'
  ]) {
    assert.ok(failedIds.has(expectedId), `Expected FAIL check ${expectedId}`)
  }
})
