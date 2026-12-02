import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs/promises'
import path from 'path'
import { EventEmitter } from 'events'
import { fileURLToPath } from 'url'

import { createApp } from '../app.js'
import { createAppRateLimiters } from '../middleware/rateLimiter.js'
import { ROLES } from '../constants/roles.js'
import { hashPassword } from '../utils/password.js'
import { signJwt } from '../utils/jwt.js'
import { createPinnedLookup, safeOutboundPost } from '../utils/ssrfGuard.js'
import { User } from '../models/User.js'
import { ContentCheck } from '../models/ContentCheck.js'
import { Finding } from '../models/Finding.js'
import { ReviewDecision } from '../models/ReviewDecision.js'
import { ApprovedCopy } from '../models/ApprovedCopy.js'
import { IntegrationConfig } from '../models/IntegrationConfig.js'
import { WebhookEvent } from '../models/WebhookEvent.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const TEST_JWT_SECRET = 'inkloom_phase28_test_secret_at_least_32_characters'
const BRAND_A_ID = '507f1f77bcf86cd799439011'
const BRAND_B_ID = '507f1f77bcf86cd799439022'

const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

function createInMemoryUserModel(seedUsers = []) {
  const users = seedUsers.map((u) => ({ ...u }))

  function wrapUser(doc) {
    if (!doc) return null
    return {
      ...doc,
      async save() {
        const idx = users.findIndex((x) => x._id === this._id)
        if (idx >= 0) users[idx] = { ...this }
        return this
      }
    }
  }

  return {
    users,
    findOne(query = {}) {
      let match = null
      for (const u of users) {
        if (query.email && u.email === query.email) match = u
        if (query.refreshTokenHash && u.refreshTokenHash === query.refreshTokenHash) match = u
      }
      const wrapped = wrapUser(match)
      return {
        select() {
          return Promise.resolve(wrapped)
        },
        then(resolve, reject) {
          return Promise.resolve(wrapped).then(resolve, reject)
        }
      }
    },
    findById(id) {
      const match = users.find((u) => String(u._id) === String(id)) || null
      const wrapped = wrapUser(match)
      return {
        select() {
          return Promise.resolve(wrapped)
        },
        then(resolve, reject) {
          return Promise.resolve(wrapped).then(resolve, reject)
        }
      }
    }
  }
}

function createMockQuery(items) {
  let result = items.map((item) => ({ ...item }))
  const query = {
    sort(spec) {
      if (spec && typeof spec === 'object') {
        const [[field, dir]] = Object.entries(spec)
        result = [...result].sort((a, b) => {
          const av = a[field] instanceof Date ? a[field].getTime() : String(a[field] || '')
          const bv = b[field] instanceof Date ? b[field].getTime() : String(b[field] || '')
          return dir < 0 ? (bv > av ? 1 : bv < av ? -1 : 0) : (av > bv ? 1 : av < bv ? -1 : 0)
        })
      }
      return query
    },
    select() {
      return query
    },
    skip(n) {
      result = result.slice(n)
      return query
    },
    limit(n) {
      result = result.slice(0, n)
      return query
    },
    lean() {
      return Promise.resolve(result)
    },
    then(resolve, reject) {
      return Promise.resolve(result).then(resolve, reject)
    }
  }
  return query
}

function buildCookieMap(setCookieList = []) {
  const map = new Map()
  for (const raw of setCookieList) {
    const first = raw.split(';')[0]
    const eqIdx = first.indexOf('=')
    if (eqIdx > 0) {
      map.set(first.slice(0, eqIdx).trim(), raw)
    }
  }
  return map
}

test('F-04: HttpOnly refresh cookies, production SameSite=None; Secure, CSRF enforcement & CORS credentials', async () => {
  process.env.JWT_SECRET = TEST_JWT_SECRET
  const passHash = await hashPassword('StrongPass123!')
  const UserModel = createInMemoryUserModel([
    {
      _id: 'user_p28_1',
      name: 'Phase 2.8 Manager',
      email: 'p28@inkloom.ai',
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

  const prodApp = createApp({
    env: {
      NODE_ENV: 'production',
      APP_ENV: 'staging',
      REQUIRE_PERSISTENT_STORAGE: 'false',
      ALLOWED_ORIGINS: 'https://inkloom-ai-snowy.vercel.app'
    },
    UserModel,
    rateLimiters: createAppRateLimiters(),
    isDbReady: () => true
  })

  const server = prodApp.listen(0)
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    // 1. CORS allows credentials for allowlisted origin and withholds ACAO for untrusted origin
    const preflightAllowed = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://inkloom-ai-snowy.vercel.app',
        'Access-Control-Request-Method': 'POST'
      }
    })
    assert.equal(preflightAllowed.status, 204)
    assert.equal(preflightAllowed.headers.get('access-control-allow-credentials'), 'true')
    assert.equal(preflightAllowed.headers.get('access-control-allow-origin'), 'https://inkloom-ai-snowy.vercel.app')

    const preflightEvil = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil-attacker.example',
        'Access-Control-Request-Method': 'POST'
      }
    })
    assert.equal(preflightEvil.headers.get('access-control-allow-origin'), null)

    // 2. Production login issues HttpOnly + SameSite=None + Secure cookie & omits refreshToken from JSON
    const rLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://inkloom-ai-snowy.vercel.app'
      },
      body: JSON.stringify({ email: 'p28@inkloom.ai', password: 'StrongPass123!' })
    })
    assert.equal(rLogin.status, 200)
    const loginBody = await rLogin.json()
    assert.equal(loginBody.data.refreshToken, undefined)
    assert.ok(loginBody.data.csrfToken)

    const cookieMap = buildCookieMap(rLogin.headers.getSetCookie())
    const refreshAttr = cookieMap.get('inkloom_refresh')
    assert.ok(refreshAttr.includes('HttpOnly'))
    assert.ok(refreshAttr.includes('SameSite=None'))
    assert.ok(refreshAttr.includes('Secure'))
    assert.ok(refreshAttr.includes('Path=/api/auth'))
    const cookieHeader = Array.from(cookieMap.values())
      .map((c) => c.split(';')[0])
      .join('; ')

    // 3. Rejects refresh without X-CSRF-Token, mismatched CSRF, untrusted Origin, or body fields
    const rMissingCsrf = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: {
        Origin: 'https://inkloom-ai-snowy.vercel.app',
        Cookie: cookieHeader
      }
    })
    assert.equal(rMissingCsrf.status, 403)

    const rBadCsrf = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: {
        Origin: 'https://inkloom-ai-snowy.vercel.app',
        Cookie: cookieHeader,
        'X-CSRF-Token': 'wrong-token'
      }
    })
    assert.equal(rBadCsrf.status, 403)

    const rEvilOrigin = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil-attacker.example',
        Cookie: cookieHeader,
        'X-CSRF-Token': loginBody.data.csrfToken
      }
    })
    assert.equal(rEvilOrigin.status, 403)

    const rUnexpectedBody = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://inkloom-ai-snowy.vercel.app',
        Cookie: cookieHeader,
        'X-CSRF-Token': loginBody.data.csrfToken
      },
      body: JSON.stringify({ refreshToken: 'legacy-body-not-allowed' })
    })
    assert.equal(rUnexpectedBody.status, 400)

    // 4. Logout rejects bad CSRF, then clears cookies + bumps tokenVersion on valid CSRF
    const rLogoutBadCsrf = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${loginBody.data.accessToken}`,
        Origin: 'https://inkloom-ai-snowy.vercel.app',
        Cookie: cookieHeader,
        'X-CSRF-Token': 'mismatched'
      }
    })
    assert.equal(rLogoutBadCsrf.status, 403)

    const rLogoutOk = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${loginBody.data.accessToken}`,
        Origin: 'https://inkloom-ai-snowy.vercel.app',
        Cookie: cookieHeader,
        'X-CSRF-Token': loginBody.data.csrfToken
      }
    })
    assert.equal(rLogoutOk.status, 200)
    const clearedMap = buildCookieMap(rLogoutOk.headers.getSetCookie())
    assert.ok(clearedMap.get('inkloom_refresh').includes('Max-Age=0'))
    assert.equal(UserModel.users[0].tokenVersion, 1)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('F-10: Public /uploads is disabled; /api/checks/:id/asset enforces auth, brand isolation & safe headers', async () => {
  process.env.JWT_SECRET = TEST_JWT_SECRET
  const uploadsDir = path.resolve(__dirname, '../uploads')
  await fs.mkdir(uploadsDir, { recursive: true })
  const testFilename = `phase28_test_${Date.now()}.png`
  const testFilePath = path.join(uploadsDir, testFilename)
  await fs.writeFile(testFilePath, Buffer.from(VALID_PNG_BASE64, 'base64'))

  const origFindById = ContentCheck.findById
  const origUserFindById = User.findById
  const checkId = '65f1f77bcf86cd7994390099'
  const missingCheckId = '65f1f77bcf86cd7994390098'
  const userBrandAId = '65f1f77bcf86cd799439000a'
  const userBrandBId = '65f1f77bcf86cd799439000b'

  User.findById = (id) => ({
    select: async () => ({
      _id: id,
      status: 'Active',
      tokenVersion: 0,
      role: ROLES.BRAND_MANAGER,
      brandIds: String(id) === userBrandAId ? [BRAND_A_ID] : [BRAND_B_ID]
    })
  })

  ContentCheck.findById = (id) => {
    const record =
      id === checkId
        ? {
            _id: checkId,
            brandProfileId: BRAND_A_ID,
            assetFilename: testFilename,
            assetUrl: `/api/checks/${checkId}/asset`,
            assetMimeType: 'image/png',
            assetOriginalName: 'banner.png'
          }
        : id === missingCheckId
          ? {
              _id: missingCheckId,
              brandProfileId: BRAND_A_ID,
              assetFilename: 'ephemeral_missing_asset.png',
              assetUrl: `/api/checks/${missingCheckId}/asset`,
              assetMimeType: 'image/png',
              assetOriginalName: 'wiped.png'
            }
          : null
    return {
      select: () => Promise.resolve(record),
      then: (resolve, reject) => Promise.resolve(record).then(resolve, reject)
    }
  }

  const brandAToken = signJwt(
    { sub: userBrandAId, email: 'a@inkloom.ai', name: 'Brand A', role: ROLES.BRAND_MANAGER, brandIds: [BRAND_A_ID], tv: 0 },
    900
  )
  const brandBToken = signJwt(
    { sub: userBrandBId, email: 'b@inkloom.ai', name: 'Brand B', role: ROLES.BRAND_MANAGER, brandIds: [BRAND_B_ID], tv: 0 },
    900
  )

  const app = createApp({
    rateLimiters: createAppRateLimiters(),
    isDbReady: () => true
  })

  const server = app.listen(0)
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    // 1. Direct static /uploads URL is completely removed
    const rStatic = await fetch(`${baseUrl}/uploads/${testFilename}`)
    assert.equal(rStatic.status, 404)

    // 2. Unauthenticated asset fetch rejected
    const rUnauth = await fetch(`${baseUrl}/api/checks/${checkId}/asset`)
    assert.equal(rUnauth.status, 401)

    // 3. Brand B cannot read Brand A's visual asset
    const rCrossBrand = await fetch(`${baseUrl}/api/checks/${checkId}/asset`, {
      headers: { Authorization: `Bearer ${brandBToken}` }
    })
    assert.equal(rCrossBrand.status, 403)

    // 4. Authorized Brand A receives image with security headers
    const rOwner = await fetch(`${baseUrl}/api/checks/${checkId}/asset`, {
      headers: { Authorization: `Bearer ${brandAToken}` }
    })
    assert.equal(rOwner.status, 200)
    assert.equal(rOwner.headers.get('content-type'), 'image/png')
    assert.equal(rOwner.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(rOwner.headers.get('content-security-policy'), "default-src 'none'")
    assert.equal(rOwner.headers.get('cache-control'), 'private, no-store')

    // 5. Missing/ephemeral file returns clear 404 without crashing server
    const rMissing = await fetch(`${baseUrl}/api/checks/${missingCheckId}/asset`, {
      headers: { Authorization: `Bearer ${brandAToken}` }
    })
    assert.equal(rMissing.status, 404)
  } finally {
    ContentCheck.findById = origFindById
    User.findById = origUserFindById
    await fs.unlink(testFilePath).catch(() => {})
    await new Promise((resolve) => server.close(resolve))
  }
})

test('F-13: Schema indexes avoid duplicate/non-sparse traps; GET endpoints enforce bounded DB pagination & review scoping', async () => {
  process.env.JWT_SECRET = TEST_JWT_SECRET

  // 1. Inspect declared schema indexes without touching live MongoDB
  const userIndexes = User.schema.indexes()
  const emailIndexes = userIndexes.filter(([fields]) => fields.email === 1)
  assert.equal(emailIndexes.length, 1)
  const refreshHashIndex = userIndexes.find(([fields]) => fields.refreshTokenHash === 1)
  assert.equal(refreshHashIndex[1].sparse, true)

  const checkIndexes = ContentCheck.schema.indexes()
  assert.ok(checkIndexes.some(([fields]) => fields.brandProfileId === 1 && fields.createdAt === -1))
  assert.ok(checkIndexes.some(([fields]) => fields.status === 1 && fields.createdAt === -1))

  const findingIndexes = Finding.schema.indexes()
  assert.ok(findingIndexes.some(([fields]) => fields.checkId === 1 && fields.severityType === 1))

  const reviewIndexes = ReviewDecision.schema.indexes()
  assert.ok(reviewIndexes.some(([fields]) => fields.brandProfileId === 1 && fields.decidedAt === -1))
  assert.ok(reviewIndexes.some(([fields]) => fields.checkId === 1 && fields.decidedAt === -1))

  const integrationIndexes = IntegrationConfig.schema.indexes()
  assert.ok(integrationIndexes.some(([fields, opts]) => fields.provider === 1 && fields.brandProfileId === 1 && opts.unique))

  const webhookIndexes = WebhookEvent.schema.indexes()
  assert.ok(webhookIndexes.some(([fields, opts]) => fields.idempotencyKey === 1 && opts.unique))

  // 2. Bounded pagination and DB-level cross-brand isolation on GET routes
  const origCheckFind = ContentCheck.find
  const origCheckCount = ContentCheck.countDocuments
  const origReviewFind = ReviewDecision.find
  const origReviewCount = ReviewDecision.countDocuments
  const origCopyFind = ApprovedCopy.find
  const origCopyCount = ApprovedCopy.countDocuments
  const origUserFindById = User.findById
  const userBrandAId = '65f1f77bcf86cd799439000a'

  User.findById = (id) => ({
    select: async () => ({
      _id: id,
      status: 'Active',
      tokenVersion: 0,
      role: ROLES.BRAND_MANAGER,
      brandIds: [BRAND_A_ID]
    })
  })

  const mockChecks = [
    { _id: '65f1f77bcf86cd7994390001', brandProfileId: BRAND_A_ID, title: 'A1', createdAt: new Date('2026-01-03') },
    { _id: '65f1f77bcf86cd7994390002', brandProfileId: BRAND_A_ID, title: 'A2', createdAt: new Date('2026-01-02') },
    { _id: '65f1f77bcf86cd7994390003', brandProfileId: BRAND_A_ID, title: 'A3', createdAt: new Date('2026-01-01') }
  ]
  const mockReviews = [
    { _id: 'rev1', checkId: '65f1f77bcf86cd7994390001', brandProfileId: BRAND_A_ID, decision: 'Approved', decidedAt: new Date('2026-01-03') }
  ]
  const mockCopies = [
    { _id: 'copy1', brandProfileId: BRAND_A_ID, title: 'Approved 1', createdAt: new Date('2026-01-03') },
    { _id: 'copy2', brandProfileId: BRAND_A_ID, title: 'Approved 2', createdAt: new Date('2026-01-02') }
  ]

  let capturedReviewFilter = null
  ContentCheck.find = (filter = {}) => {
    const matched = filter.brandProfileId
      ? mockChecks.filter((c) => String(c.brandProfileId) === String(filter.brandProfileId) || (filter.brandProfileId.$in || []).map(String).includes(String(c.brandProfileId)))
      : mockChecks
    return createMockQuery(matched)
  }
  ContentCheck.countDocuments = async () => mockChecks.length

  ReviewDecision.find = (filter = {}) => {
    capturedReviewFilter = filter
    return createMockQuery(mockReviews)
  }
  ReviewDecision.countDocuments = async () => mockReviews.length

  ApprovedCopy.find = () => createMockQuery(mockCopies)
  ApprovedCopy.countDocuments = async () => mockCopies.length

  const brandAToken = signJwt(
    { sub: userBrandAId, email: 'a@inkloom.ai', name: 'Brand A', role: ROLES.BRAND_MANAGER, brandIds: [BRAND_A_ID], tv: 0 },
    900
  )

  const app = createApp({
    rateLimiters: createAppRateLimiters(),
    isDbReady: () => true
  })

  const server = app.listen(0)
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    // Reject out-of-bounds pagination parameters
    const rBadLimit = await fetch(`${baseUrl}/api/checks?limit=999`, {
      headers: { Authorization: `Bearer ${brandAToken}` }
    })
    assert.equal(rBadLimit.status, 400)

    const rBadPage = await fetch(`${baseUrl}/api/approved-copy?page=0`, {
      headers: { Authorization: `Bearer ${brandAToken}` }
    })
    assert.equal(rBadPage.status, 400)

    // Valid page=2&limit=1 slice
    const rPage = await fetch(`${baseUrl}/api/checks?page=2&limit=1`, {
      headers: { Authorization: `Bearer ${brandAToken}` }
    })
    assert.equal(rPage.status, 200)
    const pageBody = await rPage.json()
    assert.equal(pageBody.data.length, 1)
    assert.equal(pageBody.data[0].title, 'A2')
    assert.deepEqual(pageBody.pagination, { page: 2, limit: 1, total: 3, totalPages: 3 })

    // GET /api/reviews passes DB-level scoping filter ($or brandProfileId/authorizedCheckIds) and pagination metadata
    const rReviews = await fetch(`${baseUrl}/api/reviews?page=1&limit=10`, {
      headers: { Authorization: `Bearer ${brandAToken}` }
    })
    assert.equal(rReviews.status, 200)
    const reviewsBody = await rReviews.json()
    assert.ok(Array.isArray(capturedReviewFilter.$or))
    assert.deepEqual(reviewsBody.pagination, { page: 1, limit: 10, total: 1, totalPages: 1 })
  } finally {
    ContentCheck.find = origCheckFind
    ContentCheck.countDocuments = origCheckCount
    ReviewDecision.find = origReviewFind
    ReviewDecision.countDocuments = origReviewCount
    ApprovedCopy.find = origCopyFind
    ApprovedCopy.countDocuments = origCopyCount
    User.findById = origUserFindById
    await new Promise((resolve) => server.close(resolve))
  }
})

test('F-11: SSRF guard pins validated public IP directly into HTTPS transport and rejects redirect bypass', async () => {
  assert.throws(() => createPinnedLookup(['127.0.0.1']), { code: 'SSRF_PRIVATE_IP_BLOCKED' })

  let observedLookupResult = null
  let observedServername = null
  const mockTransport = {
    request(options, onResponse) {
      observedServername = options.servername
      options.lookup('hooks.slack.com', { all: false }, (_err, addr, family) => {
        observedLookupResult = { addr, family }
      })
      const req = new EventEmitter()
      req.setTimeout = () => {}
      req.destroy = () => {}
      req.write = () => {}
      req.end = () => {
        const res = new EventEmitter()
        res.statusCode = 200
        res.headers = { 'content-type': 'application/json' }
        onResponse(res)
        res.emit('data', Buffer.from(JSON.stringify({ ok: true })))
        res.emit('end')
      }
      return req
    }
  }

  const res = await safeOutboundPost(
    'https://hooks.slack.com/services/T000/B000/XXX',
    'slack',
    { hello: 'world' },
    {
      dnsLookup: async () => [{ address: '54.230.10.20', family: 4 }],
      transport: mockTransport
    }
  )

  assert.equal(res.status, 200)
  assert.equal(observedServername, 'hooks.slack.com')
  assert.deepEqual(observedLookupResult, { addr: '54.230.10.20', family: 4 })

  // Redirect responses remain strictly blocked
  await assert.rejects(
    () =>
      safeOutboundPost(
        'https://hooks.slack.com/services/T000/B000/XXX',
        'slack',
        { hello: 'world' },
        {
          dnsLookup: async () => [{ address: '54.230.10.20', family: 4 }],
          transport: {
            request(_opts, onResponse) {
              const req = new EventEmitter()
              req.setTimeout = () => {}
              req.destroy = () => {}
              req.write = () => {}
              req.end = () => {
                const resRedirect = new EventEmitter()
                resRedirect.statusCode = 302
                resRedirect.headers = { location: 'http://169.254.169.254/latest/meta-data/' }
                onResponse(resRedirect)
                resRedirect.emit('end')
              }
              return req
            }
          }
        }
      ),
    { code: 'SSRF_REDIRECT_BLOCKED' }
  )
})
