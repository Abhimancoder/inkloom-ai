import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'http'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

import { createApp } from '../app.js'
import { createAppRateLimiters } from '../middleware/rateLimiter.js'
import { ROLES } from '../constants/roles.js'
import { signJwt } from '../utils/jwt.js'
import { BrandProfile } from '../models/BrandProfile.js'
import { ContentCheck } from '../models/ContentCheck.js'
import { Finding } from '../models/Finding.js'
import { User } from '../models/User.js'
import { WebhookEvent } from '../models/WebhookEvent.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const TEST_JWT_SECRET = 'inkloom_phase3a_staging_test_secret_at_least_32_chars'
const BRAND_A_ID = '507f1f77bcf86cd799439011'
const USER_A_ID = '65f1f77bcf86cd799439000a'

test('F-15 Node-to-Python Auth: Express sends X-Internal-Secret, fails safely on 401, and never leaks secret to frontend', async () => {
  process.env.JWT_SECRET = TEST_JWT_SECRET
  const prevMlUrl = process.env.PYTHON_ML_URL
  const prevSecret = process.env.INTERNAL_ML_SECRET
  const sharedSecret = 'staging_internal_ml_secret_value_32ch'

  let capturedAnalyzeHeader = null
  let capturedChartsHeader = null
  let rejectCharts = false

  const mockPythonServer = http.createServer((req, res) => {
    if (req.url === '/analyze' && req.method === 'POST') {
      capturedAnalyzeHeader = req.headers['x-internal-secret']
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          mlInsights: { toneAnalysis: { predictedTone: 'Professional', confidenceScore: 94 } },
          visualAnalytics: { toneDistributionChart: 'base64_ok' },
          nlpFindings: [],
          metrics: { wordCount: 10, sentenceCount: 1, readingEaseScore: 68 }
        })
      )
      return
    }
    if (req.url === '/visualize/charts' && req.method === 'GET') {
      capturedChartsHeader = req.headers['x-internal-secret']
      if (rejectCharts) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ detail: 'Unauthorized internal ML service request' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ trendChart: 'ok', violationDonutChart: 'ok', channelMetrics: [] }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise((resolve) => mockPythonServer.listen(0, '127.0.0.1', resolve))
  const pyPort = mockPythonServer.address().port
  process.env.PYTHON_ML_URL = `http://127.0.0.1:${pyPort}`
  process.env.INTERNAL_ML_SECRET = sharedSecret

  const orig = {
    U_findById: User.findById,
    BP_findById: BrandProfile.findById,
    CC_create: ContentCheck.create,
    F_insertMany: Finding.insertMany
  }

  User.findById = (id) => ({
    select: async () => ({
      _id: id,
      status: 'Active',
      tokenVersion: 0,
      role: ROLES.BRAND_MANAGER,
      brandIds: [BRAND_A_ID],
      name: 'Staging Manager',
      email: 'mgr@staging.inkloom.ai'
    })
  })
  BrandProfile.findById = async () => ({
    _id: BRAND_A_ID,
    name: 'Brand Alpha',
    tone: 'Professional',
    restrictedPhrases: ['cheap'],
    requiredTerms: ['Brand Alpha'],
    approvedPalette: ['#142B4A']
  })
  ContentCheck.create = async (doc) => ({ _id: '65f1f77bcf86cd7994390555', ...doc })
  Finding.insertMany = async (docs) => docs

  const app = createApp({
    rateLimiters: createAppRateLimiters(),
    isDbReady: () => true
  })
  const server = app.listen(0)
  const apiBase = `http://127.0.0.1:${server.address().port}`
  const token = signJwt(
    { sub: USER_A_ID, role: ROLES.BRAND_MANAGER, brandIds: [BRAND_A_ID], name: 'Staging Manager', tv: 0 },
    300
  )

  try {
    // 1. POST /api/checks forwards X-Internal-Secret and omits secret from client JSON response
    const checkRes = await fetch(`${apiBase}/api/checks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        title: 'Staging ML Check',
        channel: 'Email Marketing',
        brandProfileId: BRAND_A_ID,
        draftText: 'Brand Alpha delivers enterprise-grade reliability for modern organizations.'
      })
    })
    assert.equal(checkRes.status, 201)
    const checkRaw = await checkRes.text()
    assert.equal(capturedAnalyzeHeader, sharedSecret)
    assert.equal(checkRaw.includes(sharedSecret), false)

    // 2. GET /api/reports/charts forwards X-Internal-Secret and falls back safely when Python rejects 401
    const chartsOk = await fetch(`${apiBase}/api/reports/charts`, {
      headers: { Authorization: `Bearer ${token}` }
    })
    assert.equal(chartsOk.status, 200)
    const chartsOkRaw = await chartsOk.text()
    assert.equal(capturedChartsHeader, sharedSecret)
    assert.equal(chartsOkRaw.includes(sharedSecret), false)

    rejectCharts = true
    const chartsFallback = await fetch(`${apiBase}/api/reports/charts`, {
      headers: { Authorization: `Bearer ${token}` }
    })
    assert.equal(chartsFallback.status, 200)
    const chartsFallbackBody = await chartsFallback.json()
    assert.equal(chartsFallbackBody.data.fallback, true)
    assert.equal(JSON.stringify(chartsFallbackBody).includes(sharedSecret), false)
  } finally {
    User.findById = orig.U_findById
    BrandProfile.findById = orig.BP_findById
    ContentCheck.create = orig.CC_create
    Finding.insertMany = orig.F_insertMany
    if (prevMlUrl === undefined) delete process.env.PYTHON_ML_URL
    else process.env.PYTHON_ML_URL = prevMlUrl
    if (prevSecret === undefined) delete process.env.INTERNAL_ML_SECRET
    else process.env.INTERNAL_ML_SECRET = prevSecret
    await new Promise((resolve) => server.close(resolve))
    await new Promise((resolve) => mockPythonServer.close(resolve))
  }
})

test('F-15 & Migration Schema Guardrails: Python enforces mandatory INTERNAL_ML_SECRET in staging/prod and WebhookEvent schema uses retry-safe partial index', () => {
  const pySource = fs.readFileSync(path.resolve(__dirname, '../../python/main.py'), 'utf8')
  assert.match(pySource, /def validate_ml_security_config/)
  assert.match(pySource, /MIN_INTERNAL_SECRET_LENGTH = 24/)
  assert.match(pySource, /status_code=503/)
  assert.match(pySource, /hmac\.compare_digest/)
  assert.match(pySource, /allow_credentials=False/)
  assert.equal(pySource.includes('allow_origins=["*"]'), false)

  const webhookPartial = WebhookEvent.schema
    .indexes()
    .find(([fields]) => fields.idempotencyKey === 1)
  assert.ok(webhookPartial)
  assert.equal(webhookPartial[1].unique, true)
  assert.deepEqual(webhookPartial[1].partialFilterExpression, {
    status: { $in: ['Pending', 'Delivered', 'Simulated'] }
  })
})
