import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import path from 'path'
import os from 'os'
import sharp from 'sharp'

import { createApp } from '../app.js'
import { createAppRateLimiters } from '../middleware/rateLimiter.js'
import { ROLES } from '../constants/roles.js'
import { hashPassword } from '../utils/password.js'
import { signJwt } from '../utils/jwt.js'
import { BrandProfile } from '../models/BrandProfile.js'
import { MonitoringScan } from '../models/MonitoringScan.js'
import { Alert } from '../models/Alert.js'
import { IntegrationConfig } from '../models/IntegrationConfig.js'
import { WebhookEvent } from '../models/WebhookEvent.js'
import { triggerApprovalWebhooks } from '../services/webhookService.js'
import {
  extractFactualConstraints,
  detectUnsupportedAdditions,
  generateContextualRewrite
} from '../services/ragRewriteService.js'
import { auditVisualAsset } from '../services/visualAuditService.js'

const TEST_JWT_SECRET = 'inkloom_phase26_remediation_test_secret_32_bytes_min'
const BRAND_A_ID = '507f1f77bcf86cd799439011'
const BRAND_B_ID = '507f1f77bcf86cd799439022'
const BRAND_NEW_ID = '507f1f77bcf86cd799439033'

function createMockUserModel(seedUsers = []) {
  const store = new Map()
  for (const raw of seedUsers) {
    const doc = {
      ...raw,
      toSafeJSON() {
        return {
          id: String(this._id),
          email: this.email,
          name: this.name,
          role: this.role,
          brandIds: Array.isArray(this.brandIds) ? this.brandIds.map((b) => String(b)) : [],
          status: this.status,
          lastLoginAt: this.lastLoginAt || null
        }
      },
      async save() {
        store.set(String(this._id), this)
        return this
      }
    }
    store.set(String(doc._id), doc)
  }

  return {
    _store: store,
    findOne(query) {
      let match = null
      for (const u of store.values()) {
        if (query.email && u.email === query.email) match = u
        if (query.refreshTokenHash && u.refreshTokenHash === query.refreshTokenHash) match = u
      }
      return {
        select: async () => match,
        then: (resolve) => Promise.resolve(match).then(resolve)
      }
    },
    findById(id) {
      const match = store.get(String(id)) || null
      return {
        select: async () => match,
        then: (resolve) => Promise.resolve(match).then(resolve)
      }
    },
    async findByIdAndUpdate(id, update) {
      const u = store.get(String(id))
      if (!u) return null
      const addId = update?.$addToSet?.brandIds
      if (addId && !u.brandIds.map((b) => String(b)).includes(String(addId))) {
        u.brandIds.push(addId)
      }
      return u
    }
  }
}

function startAppServer({ UserModel, envOverrides = {} }) {
  process.env.JWT_SECRET = TEST_JWT_SECRET
  const env = {
    NODE_ENV: 'production',
    APP_ENV: 'staging',
    REQUIRE_PERSISTENT_STORAGE: 'false',
    JWT_SECRET: TEST_JWT_SECRET,
    ALLOWED_ORIGINS: 'https://inkloom-ai-snowy.vercel.app',
    ...envOverrides
  }
  const app = createApp({
    env,
    rateLimiters: createAppRateLimiters({ readMax: 100, writeMax: 100, integrationMax: 100 }),
    isDbReady: () => true,
    getDbLabel: () => 'connected',
    UserModel
  })

  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` })
    })
  })
}

test('F-03: Authenticate validates tokenVersion (tv), logout invalidation, disabled accounts & DB failures', async () => {
  const UserModel = createMockUserModel([
    {
      _id: '507f1f77bcf86cd799439101',
      email: 'active@inkloom.ai',
      name: 'Active Manager',
      role: ROLES.BRAND_MANAGER,
      brandIds: [BRAND_A_ID],
      passwordHash: hashPassword('StrongPass123!'),
      status: 'Active',
      tokenVersion: 0,
      failedLoginAttempts: 0
    }
  ])

  const origBPFind = BrandProfile.find
  BrandProfile.find = () => ({ sort: async () => [{ _id: BRAND_A_ID, name: 'Brand A' }] })

  const { server, baseUrl } = await startAppServer({ UserModel })
  try {
    // 1. Login and verify active session works
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'active@inkloom.ai', password: 'StrongPass123!' })
    })
    assert.equal(loginRes.status, 200)
    const { accessToken } = (await loginRes.json()).data

    const okRes = await fetch(`${baseUrl}/api/profiles`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    })
    assert.equal(okRes.status, 200)

    // 2. Logout increments tokenVersion -> previously valid accessToken immediately rejected (401)
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` }
    })
    assert.equal(logoutRes.status, 200)

    const revokedRes = await fetch(`${baseUrl}/api/profiles`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    })
    assert.equal(revokedRes.status, 401)
    const revokedJson = await revokedRes.json()
    assert.match(revokedJson.error, /revoked|expired/i)

    // 3. Re-login -> admin disables account -> existing accessToken immediately rejected (403)
    const loginRes2 = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'active@inkloom.ai', password: 'StrongPass123!' })
    })
    const { accessToken: token2 } = (await loginRes2.json()).data
    UserModel._store.get('507f1f77bcf86cd799439101').status = 'Disabled'

    const disabledRes = await fetch(`${baseUrl}/api/profiles`, {
      headers: { Authorization: `Bearer ${token2}` }
    })
    assert.equal(disabledRes.status, 403)

    // 4. Token for missing/deleted user returns 401
    const ghostToken = signJwt({ sub: '507f1f77bcf86cd799439999', role: ROLES.BRAND_MANAGER, tv: 0, brandIds: [] }, 300)
    const ghostRes = await fetch(`${baseUrl}/api/profiles`, {
      headers: { Authorization: `Bearer ${ghostToken}` }
    })
    assert.equal(ghostRes.status, 401)

    // 5. DB failure in authenticate fails closed with 503
    const origFindById = UserModel.findById
    UserModel.findById = () => { throw new Error('mongodb+srv://secret:leak@cluster/db timeout') }
    const dbErrRes = await fetch(`${baseUrl}/api/profiles`, {
      headers: { Authorization: `Bearer ${token2}` }
    })
    assert.equal(dbErrRes.status, 503)
    const dbErrText = await dbErrRes.text()
    assert.equal(dbErrText.includes('secret'), false)
    UserModel.findById = origFindById
  } finally {
    BrandProfile.find = origBPFind
    await new Promise((r) => server.close(r))
  }
})

test('F-01 & F-02 & F-06: Tenant isolation (Monitoring, Alerts, Integrations), Honest Monitoring Scans & Brand Creation', async () => {
  const UserModel = createMockUserModel([
    {
      _id: '507f1f77bcf86cd799439201',
      email: 'mgr_a@inkloom.ai',
      name: 'Manager A',
      role: ROLES.BRAND_MANAGER,
      brandIds: [BRAND_A_ID],
      passwordHash: hashPassword('StrongPass123!'),
      status: 'Active',
      tokenVersion: 0
    },
    {
      _id: '507f1f77bcf86cd799439202',
      email: 'admin@inkloom.ai',
      name: 'Super Admin',
      role: ROLES.ADMIN,
      brandIds: [],
      passwordHash: hashPassword('StrongPass123!'),
      status: 'Active',
      tokenVersion: 0
    }
  ])

  const profilesDB = new Map([
    [BRAND_A_ID, { _id: BRAND_A_ID, name: 'Brand Alpha', restrictedPhrases: ['cheap'], requiredTerms: ['Alpha'] }],
    [BRAND_B_ID, { _id: BRAND_B_ID, name: 'Brand Beta', restrictedPhrases: ['miracle'], requiredTerms: ['Beta'] }]
  ])
  const alertsDB = [
    { _id: '507f1f77bcf86cd799439301', brandProfileId: BRAND_A_ID, title: 'Alert A', read: false },
    { _id: '507f1f77bcf86cd799439302', brandProfileId: BRAND_B_ID, title: 'Alert B SECRET', read: false }
  ]
  const scansDB = [
    { _id: 'scan_a', brandProfileId: BRAND_A_ID, assetName: 'Page A', channel: 'LinkedIn Post', complianceScore: 88, status: 'Audit Complete' },
    { _id: 'scan_b', brandProfileId: BRAND_B_ID, assetName: 'Page B SECRET', channel: 'LinkedIn Post', complianceScore: 72, status: 'Issues Found' }
  ]
  const eventsDB = [
    { eventId: 'evt_a', brandProfileId: BRAND_A_ID, checkTitle: 'Title A', status: 'Delivered' },
    { eventId: 'evt_b', brandProfileId: BRAND_B_ID, checkTitle: 'Title B SECRET', status: 'Delivered' }
  ]

  const orig = {
    BP_find: BrandProfile.find,
    BP_findById: BrandProfile.findById,
    BP_create: BrandProfile.create,
    BP_findByIdAndUpdate: BrandProfile.findByIdAndUpdate,
    MS_count: MonitoringScan.countDocuments,
    MS_find: MonitoringScan.find,
    MS_create: MonitoringScan.create,
    AL_find: Alert.find,
    AL_findById: Alert.findById,
    AL_create: Alert.create,
    AL_update: Alert.findByIdAndUpdate,
    IC_find: IntegrationConfig.find,
    IC_update: IntegrationConfig.findOneAndUpdate,
    WE_find: WebhookEvent.find
  }

  const filterByBrand = (items, q = {}) => {
    const allowed = q?.brandProfileId?.$in
    if (Array.isArray(allowed)) {
      return items.filter((i) => allowed.includes(String(i.brandProfileId)))
    }
    if (q?.brandProfileId) {
      return items.filter((i) => String(i.brandProfileId) === String(q.brandProfileId))
    }
    return items
  }

  BrandProfile.find = (q = {}) => ({ sort: async () => filterByBrand(Array.from(profilesDB.values()), { brandProfileId: q._id }) })
  BrandProfile.findById = async (id) => profilesDB.get(String(id)) || null
  BrandProfile.create = async (doc) => {
    const rec = { _id: BRAND_NEW_ID, ...doc }
    profilesDB.set(BRAND_NEW_ID, rec)
    return rec
  }
  BrandProfile.findByIdAndUpdate = async (id, upd) => {
    const cur = profilesDB.get(String(id))
    if (!cur) return null
    const merged = { ...cur, ...(upd.$set || upd) }
    profilesDB.set(String(id), merged)
    return merged
  }
  MonitoringScan.countDocuments = async (q = {}) => {
    let rows = filterByBrand(scansDB, q)
    if (q?.status?.$in) rows = rows.filter((r) => q.status.$in.includes(r.status))
    return rows.length
  }
  MonitoringScan.find = (q = {}) => ({
    sort: () => {
      const list = filterByBrand(scansDB, q)
      const p = Promise.resolve(list)
      p.limit = async (n) => list.slice(0, n)
      return p
    }
  })
  MonitoringScan.create = async (doc) => {
    const rec = { _id: `scan_${scansDB.length + 1}`, ...doc }
    scansDB.push(rec)
    return rec
  }
  Alert.find = (q = {}) => ({ sort: () => ({ limit: async () => filterByBrand(alertsDB, q) }) })
  Alert.findById = async (id) => alertsDB.find((a) => String(a._id) === String(id)) || null
  Alert.create = async (doc) => {
    const rec = { _id: `alert_${alertsDB.length + 1}`, ...doc }
    alertsDB.push(rec)
    return rec
  }
  Alert.findByIdAndUpdate = async (id, upd) => {
    const found = alertsDB.find((a) => String(a._id) === String(id))
    if (!found) return null
    Object.assign(found, upd.$set || upd)
    return found
  }
  IntegrationConfig.find = (q = {}) => ({
    sort: async () => [{ brandProfileId: q.brandProfileId ?? null, provider: 'slack', displayName: 'Slack', enabled: true, mode: 'simulation', status: 'Test Mode' }]
  })
  IntegrationConfig.findOneAndUpdate = async (q, upd) => ({
    brandProfileId: q.brandProfileId ?? null,
    provider: q.provider,
    displayName: 'Slack',
    enabled: true,
    mode: 'simulation',
    status: 'Test Mode',
    ...(upd.$set || {})
  })
  WebhookEvent.find = (q = {}) => ({ sort: () => ({ limit: async () => filterByBrand(eventsDB, q) }) })

  const { server, baseUrl } = await startAppServer({ UserModel })
  try {
    const tokA = (await (await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'mgr_a@inkloom.ai', password: 'StrongPass123!' })
    })).json()).data.accessToken

    const tokAdmin = (await (await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@inkloom.ai', password: 'StrongPass123!' })
    })).json()).data.accessToken

    // F-01 Monitoring isolation
    const monAssets = await (await fetch(`${baseUrl}/api/monitoring/assets`, { headers: { Authorization: `Bearer ${tokA}` } })).json()
    assert.equal(monAssets.data.length, 1)
    assert.equal(monAssets.data[0].assetName, 'Page A')

    const crossScan = await fetch(`${baseUrl}/api/monitoring/trigger-scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
      body: JSON.stringify({ assetName: 'Hijack Scan', brandProfileId: BRAND_B_ID })
    })
    assert.equal(crossScan.status, 403)

    // F-02 Honest monitoring scan: URL-only must NOT fabricate 100 / Compliant
    const urlOnlyScan = await fetch(`${baseUrl}/api/monitoring/trigger-scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
      body: JSON.stringify({ assetName: 'External Landing', urlOrIdentifier: 'https://example.com/promo', brandProfileId: BRAND_A_ID })
    })
    assert.equal(urlOnlyScan.status, 201)
    const urlOnlyJson = await urlOnlyScan.json()
    assert.equal(urlOnlyJson.audited, false)
    assert.equal(urlOnlyJson.data.complianceScore, null)
    assert.equal(urlOnlyJson.data.status, 'Scan Unavailable')

    // F-02 Snapshot audit produces real violation findings & non-100 score
    const snapshotScan = await fetch(`${baseUrl}/api/monitoring/trigger-scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
      body: JSON.stringify({
        assetName: 'Real Copy Scan',
        brandProfileId: BRAND_A_ID,
        contentSnapshot: 'Buy our cheap service right now!'
      })
    })
    const snapshotJson = await snapshotScan.json()
    assert.equal(snapshotScan.status, 201)
    assert.equal(snapshotJson.audited, true)
    assert.ok(snapshotJson.data.complianceScore < 100)
    assert.ok(snapshotJson.data.issuesDetected >= 1)
    assert.equal(snapshotJson.data.status, 'Issues Found')

    // F-01 Alerts isolation
    const alertsRes = await (await fetch(`${baseUrl}/api/alerts`, { headers: { Authorization: `Bearer ${tokA}` } })).json()
    assert.ok(alertsRes.data.every((a) => String(a.brandProfileId) === BRAND_A_ID))
    const crossAlertPut = await fetch(`${baseUrl}/api/alerts/507f1f77bcf86cd799439302/read`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokA}` }
    })
    assert.equal(crossAlertPut.status, 403)

    // F-01 Integrations isolation: Manager A cannot read/modify Brand B or global null config
    const crossIntGet = await fetch(`${baseUrl}/api/integrations?brandProfileId=${BRAND_B_ID}`, {
      headers: { Authorization: `Bearer ${tokA}` }
    })
    assert.equal(crossIntGet.status, 403)

    const crossIntEvents = await (await fetch(`${baseUrl}/api/integrations/events`, {
      headers: { Authorization: `Bearer ${tokA}` }
    })).json()
    assert.equal(crossIntEvents.data.length, 1)
    assert.equal(crossIntEvents.data[0].eventId, 'evt_a')

    const globalIntPutByManager = await fetch(`${baseUrl}/api/integrations/slack`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
      body: JSON.stringify({ brandProfileId: null, enabled: false })
    })
    assert.equal(globalIntPutByManager.status, 403)

    const globalIntPutByAdmin = await fetch(`${baseUrl}/api/integrations/slack`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokAdmin}` },
      body: JSON.stringify({ brandProfileId: null, enabled: false })
    })
    assert.equal(globalIntPutByAdmin.status, 200)

    // F-06 Brand Manager creates a new brand -> immediate access on GET/PUT while Brand B stays 403
    const createProfileRes = await fetch(`${baseUrl}/api/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
      body: JSON.stringify({ name: 'Brand Gamma Created' })
    })
    assert.equal(createProfileRes.status, 201)

    const updateNewRes = await fetch(`${baseUrl}/api/profiles/${BRAND_NEW_ID}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
      body: JSON.stringify({ tone: 'Confident and clear' })
    })
    assert.equal(updateNewRes.status, 200)

    const stillForbiddenB = await fetch(`${baseUrl}/api/profiles/${BRAND_B_ID}`, {
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
      method: 'PUT',
      body: JSON.stringify({ tone: 'Hijack' })
    })
    assert.equal(stillForbiddenB.status, 403)
  } finally {
    BrandProfile.find = orig.BP_find
    BrandProfile.findById = orig.BP_findById
    BrandProfile.create = orig.BP_create
    BrandProfile.findByIdAndUpdate = orig.BP_findByIdAndUpdate
    MonitoringScan.countDocuments = orig.MS_count
    MonitoringScan.find = orig.MS_find
    MonitoringScan.create = orig.MS_create
    Alert.find = orig.AL_find
    Alert.findById = orig.AL_findById
    Alert.create = orig.AL_create
    Alert.findByIdAndUpdate = orig.AL_update
    IntegrationConfig.find = orig.IC_find
    IntegrationConfig.findOneAndUpdate = orig.IC_update
    WebhookEvent.find = orig.WE_find
    await new Promise((r) => server.close(r))
  }
})

test('F-05: Webhook partial unique index & concurrent duplicate delivery protection', async () => {
  const indexes = WebhookEvent.schema.indexes()
  const idemIdx = indexes.find(([fields]) => fields.idempotencyKey === 1)
  assert.ok(idemIdx, 'WebhookEvent must index idempotencyKey')
  assert.equal(idemIdx[1].unique, true)
  assert.deepEqual(idemIdx[1].partialFilterExpression, { status: { $in: ['Pending', 'Delivered', 'Simulated'] } })

  // Test 1: Same-process Promise.all concurrency invokes safePostFn strictly once
  let outboundCalls = 0
  const savedDocs = []
  const MockConfig = {
    find: async () => [{ provider: 'slack', brandProfileId: BRAND_A_ID, mode: 'live', webhookUrl: 'https://hooks.slack.com/services/T/B/C', targetChannelOrEndpoint: '#ok' }],
    findOneAndUpdate: async () => ({})
  }
  const MockEvent = {
    findOne: async ({ idempotencyKey, status }) =>
      savedDocs.find((d) => d.idempotencyKey === idempotencyKey && status.$in.includes(d.status)) || null,
    create: async (doc) => {
      if (savedDocs.some((d) => d.idempotencyKey === doc.idempotencyKey && ['Pending', 'Delivered', 'Simulated'].includes(d.status))) {
        const err = new Error('E11000 duplicate key error')
        err.code = 11000
        throw err
      }
      savedDocs.push(doc)
      return doc
    }
  }

  const [r1, r2] = await Promise.all([
    triggerApprovalWebhooks(
      { check: { _id: '507f1f77bcf86cd799439800', brandProfileId: BRAND_A_ID, title: 'Concurrent Draft' }, decision: 'Approved' },
      {
        isDbReady: () => true,
        IntegrationConfigModel: MockConfig,
        WebhookEventModel: MockEvent,
        safePostFn: async () => {
          outboundCalls++
          await new Promise((res) => setTimeout(res, 20))
          return { ok: true, status: 200 }
        }
      }
    ),
    triggerApprovalWebhooks(
      { check: { _id: '507f1f77bcf86cd799439800', brandProfileId: BRAND_A_ID, title: 'Concurrent Draft' }, decision: 'Approved' },
      {
        isDbReady: () => true,
        IntegrationConfigModel: MockConfig,
        WebhookEventModel: MockEvent,
        safePostFn: async () => {
          outboundCalls++
          return { ok: true, status: 200 }
        }
      }
    )
  ])

  assert.equal(outboundCalls, 1)
  assert.equal(r1.results[0].status, 'Delivered')
  assert.equal(r2.results[0].duplicate, true)

  // Test 2: Simulated multi-instance 11000 DB claim race blocks outbound call completely
  let remoteCallsOnRace = 0
  const raceRes = await triggerApprovalWebhooks(
    { check: { _id: '507f1f77bcf86cd799439801', brandProfileId: BRAND_A_ID, title: 'Race Check' }, decision: 'Approved' },
    {
      isDbReady: () => true,
      IntegrationConfigModel: MockConfig,
      WebhookEventModel: {
        findOne: async () => null,
        create: async () => {
          const err = new Error('E11000 duplicate key')
          err.code = 11000
          throw err
        }
      },
      safePostFn: async () => {
        remoteCallsOnRace++
        return { ok: true, status: 200 }
      }
    }
  )
  assert.equal(remoteCallsOnRace, 0)
  assert.equal(raceRes.results[0].duplicate, true)
  assert.equal(raceRes.results[0].status, 'Duplicate')
})

test('F-08: RAG factual constraints fix 100% error reduction, numeric ranges, dates & boundary checks', async () => {
  // 1. Exact failing cases from audit report
  assert.deepEqual(extractFactualConstraints('100% error reduction guarantee'), [])
  assert.deepEqual(extractFactualConstraints('10-20% faster between 5-7 days'), ['10-20%', '5-7 days'])
  assert.ok(extractFactualConstraints('Launch Jan 15, 2026 in Q4 2026 before 2026-12-31').includes('Jan 15, 2026'))
  assert.ok(extractFactualConstraints('Launch Jan 15, 2026 in Q4 2026 before 2026-12-31').includes('Q4 2026'))
  assert.ok(extractFactualConstraints('Launch Jan 15, 2026 in Q4 2026 before 2026-12-31').includes('2026-12-31'))

  // 2. Date mutations and range mutations rejected by detectUnsupportedAdditions
  assert.ok(detectUnsupportedAdditions('Launch Jan 15, 2026', 'Launch Dec 31, 2030', []).includes('Dec 31, 2030'))
  assert.ok(detectUnsupportedAdditions('10-20% faster in 5-7 days', '10-30% faster in 5-7 days', []).includes('10-30%'))
  assert.ok(detectUnsupportedAdditions('SOC-2 audited', 'SOC-2 Type II audited', []).includes('SOC-2 Type II'))

  // 3. Fallback rewrite on "100% error reduction guarantee" never appends [100%]
  const emptyCorpus = { find: () => ({ maxTimeMS: () => ({ lean: async () => [] }) }) }
  const fallback = await generateContextualRewrite(
    {
      originalSentence: 'Our cheap platform offers a 100% error reduction guarantee by Jan 15, 2026.',
      brandProfile: { _id: BRAND_A_ID, name: 'Brand Alpha', tone: 'Authoritative' }
    },
    { ApprovedCopyModel: emptyCorpus, isDbReady: () => true, env: {} }
  )
  assert.ok(!fallback.preservedFacts.includes('100%'))
  assert.ok(!fallback.suggestedAlternative.includes('[100%]'))
  assert.ok(fallback.suggestedAlternative.includes('Jan 15, 2026'))

  // 4. Mocked Groq narrowing "10-20%" to "20%" is rejected; exact preserved range passes
  const narrowed = await generateContextualRewrite(
    {
      originalSentence: 'Achieve 10-20% faster cycles in 5-7 days using cheap tools.',
      brandProfile: { _id: BRAND_A_ID, name: 'Brand Alpha' }
    },
    {
      ApprovedCopyModel: emptyCorpus,
      isDbReady: () => true,
      env: { GROQ_API_KEY: 'gsk_test' },
      fetchFn: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { choices: [{ message: { content: JSON.stringify({ rewrite: 'Achieve 20% faster cycles in 7 days cleanly.' }) } }] }
        }
      })
    }
  )
  assert.equal(narrowed.isLlmGenerated, false)
  assert.match(narrowed.fallbackReason, /10-20%/)

  const preservedRange = await generateContextualRewrite(
    {
      originalSentence: 'Achieve 10-20% faster cycles by Jan 15, 2026 with SOC-2.',
      brandProfile: { _id: BRAND_A_ID, name: 'Brand Alpha' }
    },
    {
      ApprovedCopyModel: emptyCorpus,
      isDbReady: () => true,
      env: { GROQ_API_KEY: 'gsk_test' },
      fetchFn: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { choices: [{ message: { content: JSON.stringify({ rewrite: 'Deliver 10-20% faster review cycles before Jan 15, 2026 with SOC-2 controls.' }) } }] }
        }
      })
    }
  )
  assert.equal(preservedRange.isLlmGenerated, true)
})

test('F-09: Visual audit reports extraction unavailable cleanly without fabricated brand swatches', async () => {
  const tmpPng = path.join(os.tmpdir(), `inkloom_f09_${Date.now()}.png`)
  await sharp({
    create: { width: 40, height: 40, channels: 3, background: { r: 10, g: 120, b: 90 } }
  }).png().toFile(tmpPng)

  try {
    // 1. Successful extraction
    const okRes = await auditVisualAsset(tmpPng, { name: 'Brand Alpha' }, { originalName: 'ok.png' })
    assert.equal(okRes.paletteExtractionUnavailable, false)
    assert.ok(okRes.extractedPalette.length > 0)

    // 2. ColorThief throws error -> MUST NOT return #142B4A / #F5F7FA fake swatches
    const failRes = await auditVisualAsset(
      tmpPng,
      { name: 'Brand Alpha' },
      { originalName: 'fail.png' },
      { getPaletteFn: async () => { throw new Error('Simulated ColorThief failure') } }
    )
    assert.equal(failRes.paletteExtractionUnavailable, true)
    assert.deepEqual(failRes.extractedPalette, [])
    assert.equal(failRes.contrast, null)
    assert.ok(failRes.findings.some((f) => f.category === 'Brand Color Palette' && f.confidence.includes('Unavailable')))

    // 3. Empty swatches returned -> same honest unavailable state
    const emptyRes = await auditVisualAsset(
      tmpPng,
      { name: 'Brand Alpha' },
      { originalName: 'empty.png' },
      { getPaletteFn: async () => [] }
    )
    assert.equal(emptyRes.paletteExtractionUnavailable, true)
    assert.deepEqual(emptyRes.extractedPalette, [])

    // 4. Missing image file rejects explicitly
    await assert.rejects(
      () => auditVisualAsset(path.join(os.tmpdir(), 'does_not_exist_12345.png'), { name: 'Brand Alpha' }),
      /could not be decoded safely/i
    )
  } finally {
    await fs.promises.unlink(tmpPng).catch(() => {})
  }
})

test('F-07: Frontend API client propagates 403/unconfigured/network rejections without swallowing errors', async () => {
  const { apiClient, updateBrandProfile, deleteApprovedCopy } = await import('../../frontend/src/services/api.js')

  // 1. Offline / unconfigured state must throw explicit error (never resolve silently)
  await assert.rejects(
    () => updateBrandProfile('507f1f77bcf86cd799439011', { name: 'Updated' }),
    (err) => err?.code === 'ERR_API_UNCONFIGURED'
  )
  await assert.rejects(
    () => deleteApprovedCopy('507f1f77bcf86cd799439011'),
    (err) => err?.code === 'ERR_API_UNCONFIGURED'
  )

  // 2. HTTP 403 response interceptor enriches friendlyMessage and rejects cleanly
  const rejectedInterceptor = apiClient.interceptors.response.handlers[0].rejected
  const err403 = {
    response: { status: 403, data: { error: 'Forbidden: role cannot modify brand guidelines.' } },
    config: { url: '/profiles/123' }
  }
  await assert.rejects(
    () => rejectedInterceptor(err403),
    (err) => err?.friendlyMessage === 'Forbidden: role cannot modify brand guidelines.'
  )

  // 3. HTTP 500 server error propagates intact as rejection
  const err500 = {
    response: { status: 500, data: { error: 'Internal server error' } },
    config: { url: '/approved-copy/123' }
  }
  await assert.rejects(
    () => rejectedInterceptor(err500),
    (err) => err === err500
  )
})
