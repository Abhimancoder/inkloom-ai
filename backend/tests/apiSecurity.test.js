import test from 'node:test'
import assert from 'node:assert/strict'
import mongoose from 'mongoose'
import sharp from 'sharp'

import { createApp } from '../app.js'
import { signJwt } from '../utils/jwt.js'
import { ROLES } from '../constants/roles.js'
import { createAppRateLimiters } from '../middleware/rateLimiter.js'
import { BrandProfile } from '../models/BrandProfile.js'
import { ContentCheck } from '../models/ContentCheck.js'
import { Finding } from '../models/Finding.js'
import { ReviewDecision } from '../models/ReviewDecision.js'
import { ApprovedCopy } from '../models/ApprovedCopy.js'
import { IntegrationConfig } from '../models/IntegrationConfig.js'
import { WebhookEvent } from '../models/WebhookEvent.js'
import { MonitoringScan } from '../models/MonitoringScan.js'
import { Alert } from '../models/Alert.js'

const TEST_JWT_SECRET = 'inkloom_http_security_integration_test_secret_32_bytes_plus'

const BRAND_A_ID = '507f1f77bcf86cd799439011'
const BRAND_B_ID = '507f1f77bcf86cd799439022'
const CHECK_A_ID = '507f1f77bcf86cd799439033'
const COPY_B_ID = '507f1f77bcf86cd799439044'

function startTestApp({ dbReady = true, rateLimiters, validateWebhookUrl } = {}) {
  const env = {
    NODE_ENV: 'production',
    APP_ENV: 'staging',
    REQUIRE_PERSISTENT_STORAGE: 'false',
    JWT_SECRET: TEST_JWT_SECRET,
    ALLOWED_ORIGINS: 'https://inkloom-ai-snowy.vercel.app'
  }
  const app = createApp({
    env,
    rateLimiters: rateLimiters || createAppRateLimiters(),
    isDbReady: () => dbReady,
    getDbLabel: () => (dbReady ? 'connected' : 'disconnected'),
    validateWebhookUrl
  })

  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`
      })
    })
  })
}

test('HTTP Integration Security Suite (Auth, RBAC, CORS, SSRF, Rate Limit, Validation, Mass Assignment, DB, Uploads, Error Leakage)', async (t) => {
  process.env.JWT_SECRET = TEST_JWT_SECRET

  // Patch Mongoose model methods cleanly for non-destructive offline integration verification
  const orig = {
    BP_find: BrandProfile.find,
    BP_findById: BrandProfile.findById,
    BP_findByIdAndUpdate: BrandProfile.findByIdAndUpdate,
    BP_create: BrandProfile.create,
    CC_find: ContentCheck.find,
    CC_findById: ContentCheck.findById,
    CC_create: ContentCheck.create,
    F_find: Finding.find,
    F_insertMany: Finding.insertMany,
    RD_find: ReviewDecision.find,
    RD_create: ReviewDecision.create,
    AC_findById: ApprovedCopy.findById,
    AC_findByIdAndDelete: ApprovedCopy.findByIdAndDelete,
    IC_find: IntegrationConfig.find,
    IC_findOne: IntegrationConfig.findOne,
    IC_findOneAndUpdate: IntegrationConfig.findOneAndUpdate,
    WE_find: WebhookEvent.find,
    WE_findOne: WebhookEvent.findOne,
    WE_create: WebhookEvent.create,
    AC_find: ApprovedCopy.find,
    AC_count: ApprovedCopy.countDocuments,
    RD_count: ReviewDecision.countDocuments,
    MS_count: MonitoringScan.countDocuments,
    AL_find: Alert.find,
    CC_count: ContentCheck.countDocuments,
    F_count: Finding.countDocuments
  }

  let capturedProfileUpdate = null
  const brandAProfile = {
    _id: BRAND_A_ID,
    name: 'Brand Alpha',
    tone: 'Professional',
    restrictedPhrases: ['cheap'],
    requiredTerms: ['Brand Alpha'],
    approvedPalette: ['#142B4A', '#FFFFFF'],
    save: async () => {}
  }

  BrandProfile.find = () => ({ sort: async () => [brandAProfile] })
  BrandProfile.findById = async (id) => (String(id) === BRAND_A_ID ? brandAProfile : { _id: BRAND_B_ID, name: 'Brand Beta', restrictedPhrases: [], requiredTerms: [] })
  BrandProfile.findByIdAndUpdate = async (id, update) => {
    capturedProfileUpdate = update
    return { ...brandAProfile, ...(update.$set || update) }
  }

  ContentCheck.find = () => ({ sort: async () => [{ _id: CHECK_A_ID, brandProfileId: BRAND_A_ID, title: 'Check A', status: 'Pending Review' }] })
  ContentCheck.findById = async (id) =>
    String(id) === CHECK_A_ID
      ? { _id: CHECK_A_ID, brandProfileId: BRAND_A_ID, title: 'Check A', channel: 'Email Marketing', brandProfileName: 'Brand Alpha', status: 'Pending Review', save: async () => {} }
      : null
  ContentCheck.create = async (doc) => ({ _id: CHECK_A_ID, ...doc })
  Finding.find = async () => []
  Finding.insertMany = async (docs) => docs.map((d, i) => ({ _id: `fnd_${i}`, ...d }))
  ReviewDecision.create = async (doc) => ({ _id: 'rev_1', ...doc })
  ReviewDecision.countDocuments = async () => 0
  ApprovedCopy.find = () => {
    const query = {
      sort: () => query,
      skip: () => query,
      limit: () => query,
      maxTimeMS: () => query,
      lean: async () => [],
      then: (resolve, reject) => Promise.resolve([]).then(resolve, reject)
    }
    return query
  }
  ApprovedCopy.countDocuments = async () => 0
  ApprovedCopy.findById = async (id) => (String(id) === COPY_B_ID ? { _id: COPY_B_ID, brandProfileId: BRAND_B_ID } : null)
  ApprovedCopy.findByIdAndDelete = async () => ({})
  IntegrationConfig.find = () => ({ sort: async () => [{ provider: 'slack', displayName: 'Slack', enabled: true, mode: 'simulation', status: 'Test Mode', targetChannelOrEndpoint: '#alerts', publishAsDraftOnly: true, webhookUrl: 'https://hooks.slack.com/services/SECRET' }] })
  IntegrationConfig.findOne = async () => ({ provider: 'slack' })
  IntegrationConfig.findOneAndUpdate = async (_q, update) => ({ provider: 'slack', displayName: 'Slack', enabled: true, ...(update.$set || update) })
  WebhookEvent.find = () => ({ sort: () => ({ limit: async () => [] }) })
  MonitoringScan.countDocuments = async () => 2
  Alert.find = () => ({ sort: () => ({ limit: async () => [] }) })
  ContentCheck.find = () => {
    const arr = [{ _id: CHECK_A_ID, brandProfileId: BRAND_A_ID, title: 'Check A', status: 'Pending Review' }]
    const query = {
      sort: () => query,
      skip: () => query,
      limit: () => query,
      select: () => query,
      lean: async () => arr,
      then: (resolve, reject) => Promise.resolve(arr).then(resolve, reject)
    }
    return query
  }
  ContentCheck.countDocuments = async () => 1
  Finding.countDocuments = async () => 1

  t.after(() => {
    BrandProfile.find = orig.BP_find
    BrandProfile.findById = orig.BP_findById
    BrandProfile.findByIdAndUpdate = orig.BP_findByIdAndUpdate
    BrandProfile.create = orig.BP_create
    ContentCheck.find = orig.CC_find
    ContentCheck.findById = orig.CC_findById
    ContentCheck.create = orig.CC_create
    Finding.find = orig.F_find
    Finding.insertMany = orig.F_insertMany
    ReviewDecision.create = orig.RD_create
    ReviewDecision.countDocuments = orig.RD_count
    ApprovedCopy.find = orig.AC_find
    ApprovedCopy.countDocuments = orig.AC_count
    ApprovedCopy.findById = orig.AC_findById
    ApprovedCopy.findByIdAndDelete = orig.AC_findByIdAndDelete
    IntegrationConfig.find = orig.IC_find
    IntegrationConfig.findOne = orig.IC_findOne
    IntegrationConfig.findOneAndUpdate = orig.IC_findOneAndUpdate
    WebhookEvent.find = orig.WE_find
    MonitoringScan.countDocuments = orig.MS_count
    Alert.find = orig.AL_find
    ContentCheck.countDocuments = orig.CC_count
    Finding.countDocuments = orig.F_count
  })

  const { server, baseUrl } = await startTestApp({
    dbReady: true,
    rateLimiters: createAppRateLimiters({ authMax: 3, assistantMax: 2, auditMax: 10, integrationMax: 10, writeMax: 20, readMax: 50 })
  })
  t.after(() => server.close())

  const managerTokenA = signJwt({ sub: 'u_mgr_a', role: ROLES.BRAND_MANAGER, brandIds: [BRAND_A_ID], name: 'Manager A' }, 300)
  const viewerTokenA = signJwt({ sub: 'u_view_a', role: ROLES.VIEWER, brandIds: [BRAND_A_ID], name: 'Viewer A' }, 300)
  const expiredToken = signJwt({ sub: 'u_exp', role: ROLES.ADMIN, brandIds: [] }, -30)

  // 1. AUTHENTICATION TESTS
  const unauthRes = await fetch(`${baseUrl}/api/profiles`)
  assert.equal(unauthRes.status, 401)

  const badSigRes = await fetch(`${baseUrl}/api/profiles`, {
    headers: { Authorization: 'Bearer a.b.c' }
  })
  assert.equal(badSigRes.status, 401)

  const expRes = await fetch(`${baseUrl}/api/profiles`, {
    headers: { Authorization: `Bearer ${expiredToken}` }
  })
  assert.equal(expRes.status, 401)

  const validRes = await fetch(`${baseUrl}/api/profiles`, {
    headers: { Authorization: `Bearer ${managerTokenA}` }
  })
  assert.equal(validRes.status, 200)

  // 2. AUTHORIZATION & CROSS-BRAND IDOR TESTS
  const unauthRoleReview = await fetch(`${baseUrl}/api/reviews`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${viewerTokenA}` },
    body: JSON.stringify({ checkId: CHECK_A_ID, decision: 'Approved' })
  })
  assert.equal(unauthRoleReview.status, 403)

  const crossBrandUpdate = await fetch(`${baseUrl}/api/profiles/${BRAND_B_ID}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerTokenA}` },
    body: JSON.stringify({ name: 'Hijacked Brand' })
  })
  assert.equal(crossBrandUpdate.status, 403)

  const crossBrandDeleteCopy = await fetch(`${baseUrl}/api/approved-copy/${COPY_B_ID}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${managerTokenA}` }
  })
  assert.equal(crossBrandDeleteCopy.status, 403)

  // Spoofed role in body must be ignored; server uses JWT role (Brand Manager)
  const spoofCheck = await fetch(`${baseUrl}/api/checks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerTokenA}` },
    body: JSON.stringify({ title: 'Valid Draft', brandProfileId: BRAND_A_ID, draftText: 'We offer cheap solutions.' })
  })
  assert.equal(spoofCheck.status, 201)
  const spoofCheckJson = await spoofCheck.json()
  assert.equal(spoofCheckJson.data.check.submittedBy, 'Manager A')

  // Authorized Review Decision (Changes Requested blocks webhooks; verifies JWT identity override)
  const authReviewChanges = await fetch(`${baseUrl}/api/reviews`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerTokenA}` },
    body: JSON.stringify({ checkId: CHECK_A_ID, decision: 'Changes Requested', reviewerRole: 'Admin', reviewerName: 'Spoofed' })
  })
  assert.equal(authReviewChanges.status, 201)
  const authReviewChangesJson = await authReviewChanges.json()
  assert.equal(authReviewChangesJson.data.reviewerName, 'Manager A')
  assert.equal(authReviewChangesJson.data.reviewerRole, 'Brand Manager')
  assert.equal(authReviewChangesJson.webhookResults, null)

  // Authorized Regression Endpoints: Approved Copy, Rewrites, Monitoring, Reports, Alerts, Ready
  assert.equal((await fetch(`${baseUrl}/api/approved-copy?brandProfileId=${BRAND_A_ID}`, { headers: { Authorization: `Bearer ${managerTokenA}` } })).status, 200)
  assert.equal((await fetch(`${baseUrl}/api/rewrites/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerTokenA}` },
    body: JSON.stringify({ originalSentence: 'We offer cheap rates.', brandProfileId: BRAND_A_ID })
  })).status, 200)
  assert.equal((await fetch(`${baseUrl}/api/monitoring/stats`, { headers: { Authorization: `Bearer ${managerTokenA}` } })).status, 200)
  assert.equal((await fetch(`${baseUrl}/api/reports/summary`, { headers: { Authorization: `Bearer ${managerTokenA}` } })).status, 200)
  assert.equal((await fetch(`${baseUrl}/api/alerts`, { headers: { Authorization: `Bearer ${managerTokenA}` } })).status, 200)
  assert.equal((await fetch(`${baseUrl}/api/ready`)).status, 200)

  // 3. CORS TESTS
  const trustedCors = await fetch(`${baseUrl}/api/health`, {
    headers: { Origin: 'https://inkloom-ai-snowy.vercel.app' }
  })
  assert.equal(trustedCors.status, 200)
  assert.equal(trustedCors.headers.get('access-control-allow-origin'), 'https://inkloom-ai-snowy.vercel.app')

  const untrustedCors = await fetch(`${baseUrl}/api/health`, {
    headers: { Origin: 'https://malicious-site.example' }
  })
  assert.equal(untrustedCors.status, 403)
  assert.equal(untrustedCors.headers.get('access-control-allow-origin'), null)

  // 4. SSRF INTEGRATION URL TESTS
  const ssrfLocal = await fetch(`${baseUrl}/api/integrations/slack`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerTokenA}` },
    body: JSON.stringify({ webhookUrl: 'http://127.0.0.1:8080/internal' })
  })
  assert.equal(ssrfLocal.status, 400)

  const ssrfEvilDomain = await fetch(`${baseUrl}/api/integrations/slack`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerTokenA}` },
    body: JSON.stringify({ webhookUrl: 'https://attacker.example.com/steal' })
  })
  assert.equal(ssrfEvilDomain.status, 400)

  const fakeLiveHubspot = await fetch(`${baseUrl}/api/integrations/hubspot`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerTokenA}` },
    body: JSON.stringify({ mode: 'live' })
  })
  assert.equal(fakeLiveHubspot.status, 400)

  // Secret webhookUrl must never leak on GET /api/integrations
  const getInt = await fetch(`${baseUrl}/api/integrations`, {
    headers: { Authorization: `Bearer ${managerTokenA}` }
  })
  const getIntJson = await getInt.json()
  assert.equal(getIntJson.data[0].webhookUrl, undefined)
  assert.equal(getIntJson.data[0].hasWebhookUrl, true)

  // 5. RATE LIMITING TESTS (assistantMax: 2)
  const chatPayload = JSON.stringify({ messages: [{ role: 'user', content: 'How do I run my first content audit?' }] })
  const chatHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${managerTokenA}` }
  assert.equal((await fetch(`${baseUrl}/api/assistant/chat`, { method: 'POST', headers: chatHeaders, body: chatPayload })).status, 200)
  assert.equal((await fetch(`${baseUrl}/api/assistant/chat`, { method: 'POST', headers: chatHeaders, body: chatPayload })).status, 200)
  const chatRateLimited = await fetch(`${baseUrl}/api/assistant/chat`, { method: 'POST', headers: chatHeaders, body: chatPayload })
  assert.equal(chatRateLimited.status, 429)

  // 6. INPUT VALIDATION & MASS ASSIGNMENT TESTS
  const badIdRes = await fetch(`${baseUrl}/api/checks/not-an-objectid`, {
    headers: { Authorization: `Bearer ${managerTokenA}` }
  })
  assert.equal(badIdRes.status, 400)

  const unexpectedFieldUpdate = await fetch(`${baseUrl}/api/profiles/${BRAND_A_ID}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerTokenA}` },
    body: JSON.stringify({ name: 'Legit', isAdmin: true, ownerId: 'attacker' })
  })
  assert.equal(unexpectedFieldUpdate.status, 400)

  const allowedUpdate = await fetch(`${baseUrl}/api/profiles/${BRAND_A_ID}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerTokenA}` },
    body: JSON.stringify({ name: 'Brand Alpha Updated', primaryColor: '#176B59' })
  })
  assert.equal(allowedUpdate.status, 200)
  assert.deepEqual(capturedProfileUpdate.$set, { name: 'Brand Alpha Updated', primaryColor: '#176B59' })

  const overSizeText = await fetch(`${baseUrl}/api/checks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${managerTokenA}` },
    body: JSON.stringify({ brandProfileId: BRAND_A_ID, draftText: 'a'.repeat(25001) })
  })
  assert.equal(overSizeText.status, 400)

  // 7. UPLOAD SECURITY (VALID MAGIC BYTES vs SPOOFED vs OVERSIZED vs UNSUPPORTED)
  const validPngBuf = await sharp({
    create: { width: 20, height: 20, channels: 3, background: { r: 20, g: 43, b: 74 } }
  }).png().toBuffer()

  const validForm = new FormData()
  validForm.append('brandProfileId', BRAND_A_ID)
  validForm.append('title', 'Visual Upload Check')
  validForm.append('draftText', 'Verified governance draft text.')
  validForm.append('asset', new Blob([validPngBuf], { type: 'image/png' }), 'banner.png')

  const validUploadRes = await fetch(`${baseUrl}/api/checks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${managerTokenA}` },
    body: validUploadResPayload(validForm)
  })
  assert.equal(validUploadRes.status, 201)

  // Clean up test uploaded file created on disk during valid upload test
  const validUploadJson = await validUploadRes.json()
  if (validUploadJson?.data?.check?.assetFilename || validUploadJson?.data?.check?.assetUrl) {
    const fsPromises = (await import('fs')).promises
    const pathMod = await import('path')
    const rawRef = validUploadJson.data.check.assetFilename || pathMod.basename(validUploadJson.data.check.assetUrl)
    await fsPromises.unlink(pathMod.resolve('uploads', pathMod.basename(rawRef))).catch(() =>
      fsPromises.unlink(pathMod.resolve('backend/uploads', pathMod.basename(rawRef))).catch(() => {})
    )
  }

  const spoofForm = new FormData()
  spoofForm.append('brandProfileId', BRAND_A_ID)
  spoofForm.append('draftText', 'Testing spoofed image')
  spoofForm.append('asset', new Blob([Buffer.from('<html>not a png</html>')], { type: 'image/png' }), 'evil.png')

  const spoofUploadRes = await fetch(`${baseUrl}/api/checks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${managerTokenA}` },
    body: spoofForm
  })
  assert.equal(spoofUploadRes.status, 400)

  const unsupportedForm = new FormData()
  unsupportedForm.append('brandProfileId', BRAND_A_ID)
  unsupportedForm.append('draftText', 'Testing svg upload')
  unsupportedForm.append('asset', new Blob([Buffer.from('<svg></svg>')], { type: 'image/svg+xml' }), 'bad.svg')

  const unsupportedRes = await fetch(`${baseUrl}/api/checks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${managerTokenA}` },
    body: unsupportedForm
  })
  assert.equal(unsupportedRes.status, 400)

  const hugeForm = new FormData()
  hugeForm.append('brandProfileId', BRAND_A_ID)
  hugeForm.append('draftText', 'Testing oversized upload')
  hugeForm.append('asset', new Blob([Buffer.alloc(10 * 1024 * 1024 + 512, 0)], { type: 'image/png' }), 'huge.png')

  const hugeRes = await fetch(`${baseUrl}/api/checks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${managerTokenA}` },
    body: hugeForm
  })
  assert.equal(hugeRes.status, 413)

  // 8. SAFE ERROR LEAKAGE CHECK (Simulate internal DB failure throwing connection string)
  BrandProfile.find = () => ({
    sort: async () => {
      throw new Error('ECONNREFUSED mongodb+srv://admin:SecretPass99@cluster0.mongodb.net/inkloom')
    }
  })
  const errLeakRes = await fetch(`${baseUrl}/api/profiles`, {
    headers: { Authorization: `Bearer ${managerTokenA}` }
  })
  assert.equal(errLeakRes.status, 500)
  const errLeakText = await errLeakRes.text()
  assert.equal(errLeakText.includes('SecretPass99'), false)
  assert.equal(errLeakText.includes('stack'), false)

  // 9. DATABASE READINESS PROBE WHEN DISCONNECTED
  const { server: downServer, baseUrl: downUrl } = await startTestApp({ dbReady: false })
  t.after(() => downServer.close())

  const livenessRes = await fetch(`${downUrl}/api/health`)
  assert.equal(livenessRes.status, 200)
  const livenessJson = await livenessRes.json()
  assert.equal(livenessJson.ready, false)

  const readyDownRes = await fetch(`${downUrl}/api/ready`)
  assert.equal(readyDownRes.status, 503)

  const protectedDownRes = await fetch(`${downUrl}/api/profiles`, {
    headers: { Authorization: `Bearer ${managerTokenA}` }
  })
  assert.equal(protectedDownRes.status, 503)
})

function validUploadResPayload(form) {
  return form
}
