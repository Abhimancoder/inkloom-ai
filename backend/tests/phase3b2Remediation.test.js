import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

import { createApp } from '../app.js'
import { createAppRateLimiters } from '../middleware/rateLimiter.js'
import { resolveCookieSecurityPolicy } from '../routes/authRoutes.js'
import { validateStagingEnvironment } from '../scripts/validateStagingConfig.js'
import { triggerApprovalWebhooks } from '../services/webhookService.js'
import { IntegrationConfig } from '../models/IntegrationConfig.js'
import { User } from '../models/User.js'
import { ROLES } from '../constants/roles.js'
import { signJwt } from '../utils/jwt.js'
import { hashPassword } from '../utils/password.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT_DIR = path.resolve(__dirname, '../..')

const TEST_JWT_SECRET = 'inkloom_phase3b2_test_jwt_secret_at_least_32_chars'
const BRAND_A_ID = '507f1f77bcf86cd799439011'

function parseEnvKeysAndValues(relPath) {
  const fullPath = path.join(ROOT_DIR, relPath)
  const raw = fs.readFileSync(fullPath, 'utf8')
  const entries = new Map()
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq > 0) {
      entries.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim())
    }
  }
  return entries
}

function createMemoryUserModel(users) {
  return {
    users,
    findOne: ({ email }) => {
      const match = users.find((u) => u.email === email) || null
      return {
        select: async () => match,
        then: (resolve, reject) => Promise.resolve(match).then(resolve, reject)
      }
    },
    findById: (id) => {
      const match = users.find((u) => String(u._id) === String(id)) || null
      return {
        select: async () => match,
        then: (resolve, reject) => Promise.resolve(match).then(resolve, reject)
      }
    },
    findByIdAndUpdate: async (id, update) => {
      const idx = users.findIndex((u) => String(u._id) === String(id))
      if (idx === -1) return null
      if (update?.$set) Object.assign(users[idx], update.$set)
      if (update?.$inc?.tokenVersion) users[idx].tokenVersion = (users[idx].tokenVersion || 0) + update.$inc.tokenVersion
      return users[idx]
    }
  }
}

test('Phase 3B.2 Templates: WORDPRESS_USERNAME added with empty placeholder and unused SLACK_WEBHOOK_URL removed', () => {
  for (const relPath of ['.env.example', 'backend/.env.example', 'backend/.env.staging.example']) {
    const envMap = parseEnvKeysAndValues(relPath)
    assert.equal(envMap.has('WORDPRESS_USERNAME'), true, `${relPath} must define WORDPRESS_USERNAME`)
    assert.equal(envMap.get('WORDPRESS_USERNAME'), '', `${relPath} must keep WORDPRESS_USERNAME placeholder empty`)
    assert.equal(envMap.has('SLACK_WEBHOOK_URL'), false, `${relPath} must not define unused SLACK_WEBHOOK_URL`)
    assert.equal(envMap.has('COOKIE_SECURE'), true, `${relPath} must document COOKIE_SECURE`)
  }
  assert.equal(parseEnvKeysAndValues('backend/.env.staging.example').get('COOKIE_SECURE'), 'true')
})

test('Phase 3B.2 Integrations: WORDPRESS_USERNAME conditional on live mode & Slack uses per-brand IntegrationConfig.webhookUrl', async () => {
  process.env.JWT_SECRET = TEST_JWT_SECRET
  const orig = {
    IC_find: IntegrationConfig.find,
    IC_findOne: IntegrationConfig.findOne,
    IC_update: IntegrationConfig.findOneAndUpdate
  }

  const storedConfigs = [
    {
      brandProfileId: BRAND_A_ID,
      provider: 'slack',
      displayName: 'Slack Brand Alerts',
      enabled: true,
      mode: 'simulation',
      status: 'Test Mode',
      webhookUrl: '',
      targetChannelOrEndpoint: '#brand-alerts',
      publishAsDraftOnly: true
    },
    {
      brandProfileId: BRAND_A_ID,
      provider: 'wordpress',
      displayName: 'WordPress Headless CMS',
      enabled: true,
      mode: 'simulation',
      status: 'Test Mode',
      webhookUrl: '',
      targetChannelOrEndpoint: '/wp-json/wp/v2/posts (status=draft)',
      publishAsDraftOnly: true
    }
  ]

  IntegrationConfig.find = (q = {}) => ({
    sort: async () => storedConfigs.filter((c) => c.brandProfileId === q.brandProfileId)
  })
  IntegrationConfig.findOne = async (q = {}) =>
    storedConfigs.find((c) => c.provider === q.provider && c.brandProfileId === q.brandProfileId) || null
  IntegrationConfig.findOneAndUpdate = async (q, update) => {
    const target = storedConfigs.find((c) => c.provider === q.provider && c.brandProfileId === q.brandProfileId)
    if (!target) return null
    Object.assign(target, update.$set || update)
    return target
  }

  const origUserFind = User.findById
  User.findById = (id) => ({
    select: async () => ({
      _id: id,
      status: 'Active',
      tokenVersion: 0,
      role: ROLES.BRAND_MANAGER,
      brandIds: [BRAND_A_ID]
    })
  })

  const token = signJwt(
    { sub: '65f1f77bcf86cd799439000a', role: ROLES.BRAND_MANAGER, brandIds: [BRAND_A_ID], tv: 0 },
    300
  )

  const appMissingWpUser = createApp({
    env: {
      WORDPRESS_ENDPOINT: 'https://sandbox-wp.example.com/wp-json',
      WORDPRESS_APP_PASSWORD: 'sandbox_app_password'
    },
    rateLimiters: createAppRateLimiters(),
    isDbReady: () => true,
    validateWebhookUrl: async (url) => url
  })

  const serverA = appMissingWpUser.listen(0)
  const baseUrlA = `http://127.0.0.1:${serverA.address().port}`

  try {
    // 1. WordPress simulation mode and unrelated Slack update work without WORDPRESS_USERNAME
    const rWpSim = await fetch(`${baseUrlA}/api/integrations/wordpress`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'simulation', enabled: true })
    })
    assert.equal(rWpSim.status, 200)

    // 2. Enabling WordPress live mode without WORDPRESS_USERNAME rejects 400
    const rWpLiveMissing = await fetch(`${baseUrlA}/api/integrations/wordpress`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'live', enabled: true })
    })
    assert.equal(rWpLiveMissing.status, 400)
    const wpMissingBody = await rWpLiveMissing.json()
    assert.match(wpMissingBody.error, /WORDPRESS_USERNAME/)

    // 3. Per-brand Slack webhook updates IntegrationConfig.webhookUrl cleanly without any SLACK_WEBHOOK_URL env var
    const rSlackPut = await fetch(`${baseUrlA}/api/integrations/slack`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'live',
        enabled: true,
        webhookUrl: 'https://hooks.slack.com/services/T01/B01/TESTKEY'
      })
    })
    assert.equal(rSlackPut.status, 200)
    const slackPutBody = await rSlackPut.json()
    assert.equal(slackPutBody.data.hasWebhookUrl, true)
    assert.equal(slackPutBody.data.webhookUrl, undefined)

    // 4. triggerApprovalWebhooks delivers Slack from DB config without SLACK_WEBHOOK_URL env
    const postedCalls = []
    const webhookRes = await triggerApprovalWebhooks(
      {
        check: { _id: '507f1f77bcf86cd799439055', title: 'Per-Brand Slack Check', brandProfileId: BRAND_A_ID, channel: 'Blog' },
        decision: 'Approved',
        reviewerName: 'Brand Reviewer'
      },
      {
        isDbReady: () => true,
        IntegrationConfigModel: { find: async () => [storedConfigs[0]], findOneAndUpdate: async () => {} },
        WebhookEventModel: { findOne: async () => null, create: async (d) => d },
        env: {},
        safePostFn: async (url, provider) => {
          postedCalls.push({ url, provider })
          return { ok: true, status: 200 }
        }
      }
    )
    assert.equal(webhookRes.results[0].status, 'Delivered')
    assert.equal(postedCalls[0].url, 'https://hooks.slack.com/services/T01/B01/TESTKEY')
  } finally {
    await new Promise((resolve) => serverA.close(resolve))
  }

  // 5. With WORDPRESS_USERNAME configured, PUT /api/integrations/wordpress mode=live succeeds
  const appWithWpUser = createApp({
    env: {
      WORDPRESS_ENDPOINT: 'https://sandbox-wp.example.com/wp-json',
      WORDPRESS_USERNAME: 'wp_staging_bot',
      WORDPRESS_APP_PASSWORD: 'sandbox_app_password'
    },
    rateLimiters: createAppRateLimiters(),
    isDbReady: () => true
  })
  const serverB = appWithWpUser.listen(0)
  try {
    const rWpLiveOk = await fetch(`http://127.0.0.1:${serverB.address().port}/api/integrations/wordpress`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'live', enabled: true })
    })
    assert.equal(rWpLiveOk.status, 200)
  } finally {
    IntegrationConfig.find = orig.IC_find
    IntegrationConfig.findOne = orig.IC_findOne
    IntegrationConfig.findOneAndUpdate = orig.IC_update
    User.findById = origUserFind
    await new Promise((resolve) => serverB.close(resolve))
  }
})

test('Phase 3B.2 COOKIE_SECURE policy: fail-closed production guards, SameSite=None pairing, and dev compatibility', async () => {
  process.env.JWT_SECRET = TEST_JWT_SECRET

  // 1. Unit policy verification across modes
  assert.deepEqual(resolveCookieSecurityPolicy({ NODE_ENV: 'production' }), {
    secure: true,
    sameSite: 'None',
    isSecureCrossSite: true
  })
  assert.deepEqual(resolveCookieSecurityPolicy({ NODE_ENV: 'production', COOKIE_SECURE: 'true' }), {
    secure: true,
    sameSite: 'None',
    isSecureCrossSite: true
  })
  assert.deepEqual(resolveCookieSecurityPolicy({ NODE_ENV: 'development' }), {
    secure: false,
    sameSite: 'Lax',
    isSecureCrossSite: false
  })
  assert.deepEqual(resolveCookieSecurityPolicy({ NODE_ENV: 'development', COOKIE_SECURE: 'false' }), {
    secure: false,
    sameSite: 'Lax',
    isSecureCrossSite: false
  })
  assert.deepEqual(resolveCookieSecurityPolicy({ NODE_ENV: 'development', COOKIE_SECURE: 'true' }), {
    secure: true,
    sameSite: 'None',
    isSecureCrossSite: true
  })

  // 2. Contradictory production & invalid values throw cleanly
  assert.throws(
    () => resolveCookieSecurityPolicy({ NODE_ENV: 'production', COOKIE_SECURE: 'false' }),
    /COOKIE_SECURE cannot be "false" when NODE_ENV is "production"/
  )
  assert.throws(
    () => createApp({ env: { NODE_ENV: 'production', COOKIE_SECURE: 'false' } }),
    /COOKIE_SECURE cannot be "false" when NODE_ENV is "production"/
  )
  for (const invalidVal of ['yes', '1', 'off', 'invalid']) {
    assert.throws(
      () => resolveCookieSecurityPolicy({ NODE_ENV: 'development', COOKIE_SECURE: invalidVal }),
      /Invalid COOKIE_SECURE configuration/
    )
    assert.throws(
      () => createApp({ env: { NODE_ENV: 'production', COOKIE_SECURE: invalidVal } }),
      /Invalid COOKIE_SECURE configuration/
    )
  }

  // 3. Staging preflight validator catches COOKIE_SECURE=false under NODE_ENV=production
  const badCookieStaging = validateStagingEnvironment({
    backendEnv: {
      APP_ENV: 'staging',
      NODE_ENV: 'production',
      COOKIE_SECURE: 'false',
      MONGODB_URI: 'mongodb+srv://u:p@stg.mongodb.net/inkloom_staging',
      JWT_SECRET: TEST_JWT_SECRET,
      ALLOWED_ORIGINS: 'https://stg.vercel.app'
    },
    frontendEnv: { VITE_API_URL: 'https://stg.onrender.com/api' }
  })
  assert.equal(badCookieStaging.passed, false)
  assert.equal(badCookieStaging.results.find((r) => r.id === 'ENV_TAG')?.status, 'FAIL')

  // 4. End-to-end HTTP login under development with COOKIE_SECURE=true vs unset
  const passHash = await hashPassword('StrongPass123!')
  const UserModel = createMemoryUserModel([
    {
      _id: '65f1f77bcf86cd7994390090',
      name: 'Cookie Tester',
      email: 'cookie@inkloom.ai',
      passwordHash: passHash,
      role: ROLES.BRAND_MANAGER,
      brandIds: [BRAND_A_ID],
      status: 'Active',
      tokenVersion: 0,
      failedLoginAttempts: 0,
      lockedUntil: null,
      refreshTokenHash: null
    }
  ])

  const devSecureApp = createApp({
    env: { NODE_ENV: 'development', COOKIE_SECURE: 'true', ALLOWED_ORIGINS: 'http://localhost:5173' },
    UserModel,
    rateLimiters: createAppRateLimiters(),
    isDbReady: () => true
  })
  const devSecureSrv = devSecureApp.listen(0)
  try {
    const r = await fetch(`http://127.0.0.1:${devSecureSrv.address().port}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
      body: JSON.stringify({ email: 'cookie@inkloom.ai', password: 'StrongPass123!' })
    })
    assert.equal(r.status, 200)
    const body = await r.json()
    assert.equal(body.data.refreshToken, undefined)
    const setCookies = r.headers.getSetCookie()
    const refreshCookie = setCookies.find((c) => c.startsWith('inkloom_refresh='))
    assert.ok(refreshCookie.includes('HttpOnly'))
    assert.ok(refreshCookie.includes('SameSite=None'))
    assert.ok(refreshCookie.includes('Secure'))
    assert.ok(refreshCookie.includes('Path=/api/auth'))
  } finally {
    await new Promise((resolve) => devSecureSrv.close(resolve))
  }

  const devDefaultApp = createApp({
    env: { NODE_ENV: 'development', ALLOWED_ORIGINS: 'http://localhost:5173' },
    UserModel,
    rateLimiters: createAppRateLimiters(),
    isDbReady: () => true
  })
  const devDefaultSrv = devDefaultApp.listen(0)
  try {
    const r = await fetch(`http://127.0.0.1:${devDefaultSrv.address().port}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
      body: JSON.stringify({ email: 'cookie@inkloom.ai', password: 'StrongPass123!' })
    })
    assert.equal(r.status, 200)
    const setCookies = r.headers.getSetCookie()
    const refreshCookie = setCookies.find((c) => c.startsWith('inkloom_refresh='))
    assert.ok(refreshCookie.includes('HttpOnly'))
    assert.ok(refreshCookie.includes('SameSite=Lax'))
    assert.equal(refreshCookie.includes('Secure'), false)
  } finally {
    await new Promise((resolve) => devDefaultSrv.close(resolve))
  }
})
