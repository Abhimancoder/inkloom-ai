import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import sharp from 'sharp'

import { signJwt, verifyJwt } from '../utils/jwt.js'
import { ROLES, PERMISSIONS, hasPermission } from '../constants/roles.js'
import { getAllowedOrigins, isOriginAllowed } from '../middleware/corsConfig.js'
import { isPrivateOrReservedIp, validateOutboundWebhookUrl, safeOutboundPost } from '../utils/ssrfGuard.js'
import { createRateLimiter, MemoryRateLimitStore } from '../middleware/rateLimiter.js'
import { connectDB, maskMongoUri } from '../config/db.js'
import { createDbReadyMiddleware } from '../middleware/dbReady.js'
import { detectImageSignature, verifyUploadedImageFile } from '../utils/fileSecurity.js'
import { redactSensitiveText } from '../middleware/errorHandler.js'
import { triggerApprovalWebhooks } from '../services/webhookService.js'
import { runDeterministicAudit } from '../services/auditService.js'
import { auditVisualAsset, calculateContrastRatio } from '../services/visualAuditService.js'
import { extractFactualConstraints, generateContextualRewrite } from '../services/ragRewriteService.js'

const TEST_SECRET = 'inkloom_test_jwt_secret_key_for_phase1_verification_only_32plus'

// ----------------------------------------------------------------
// 1. JWT AUTHENTICATION MODULE TESTS
// ----------------------------------------------------------------
test('Authentication JWT: accepts valid signed HS256 token and rejects missing/tampered/expired/alg-none', () => {
  process.env.JWT_SECRET = TEST_SECRET

  const valid = signJwt({ sub: 'user_1', role: ROLES.BRAND_MANAGER, brandIds: ['b1'], name: 'Tester' }, 300)
  const decoded = verifyJwt(valid)
  assert.equal(decoded.sub, 'user_1')
  assert.equal(decoded.role, ROLES.BRAND_MANAGER)

  // Missing token
  assert.throws(() => verifyJwt(''), /Missing authentication token/)

  // Tampered signature
  const parts = valid.split('.')
  const tampered = `${parts[0]}.${parts[1]}.invalid_signature_segment`
  assert.throws(() => verifyJwt(tampered), /Invalid authentication token signature/)

  // Expired token
  const expired = signJwt({ sub: 'user_1', role: ROLES.BRAND_MANAGER }, -10)
  assert.throws(() => verifyJwt(expired), /expired/)

  // alg=none downgrade attempt
  const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const noneToken = `${noneHeader}.${parts[1]}.fake`
  assert.throws(() => verifyJwt(noneToken), /Unsupported authentication token algorithm/)
})

// ----------------------------------------------------------------
// 2. ROLE PERMISSIONS MATRIX TESTS
// ----------------------------------------------------------------
test('Authorization RBAC: role permission matrix enforces least privilege', () => {
  assert.equal(hasPermission(ROLES.VIEWER, PERMISSIONS.CHECK_READ), true)
  assert.equal(hasPermission(ROLES.VIEWER, PERMISSIONS.REVIEW_DECIDE), false)
  assert.equal(hasPermission(ROLES.VIEWER, PERMISSIONS.INTEGRATION_MANAGE), false)
  assert.equal(hasPermission(ROLES.CONTENT_AUTHOR, PERMISSIONS.CHECK_CREATE), true)
  assert.equal(hasPermission(ROLES.CONTENT_AUTHOR, PERMISSIONS.REVIEW_DECIDE), false)
  assert.equal(hasPermission(ROLES.BRAND_MANAGER, PERMISSIONS.INTEGRATION_MANAGE), true)
  assert.equal(hasPermission(ROLES.ADMIN, PERMISSIONS.INTEGRATION_MANAGE), true)
})

// ----------------------------------------------------------------
// 3. CORS ALLOWLIST HARDENING TESTS
// ----------------------------------------------------------------
test('CORS Config: production allows explicit trusted origins only and rejects wildcards/untrusted origins', () => {
  const prodEnv = {
    NODE_ENV: 'production',
    ALLOWED_ORIGINS: 'https://inkloom-ai-snowy.vercel.app, *, http://localhost:5173'
  }
  const allowed = getAllowedOrigins(prodEnv)
  assert.equal(allowed.includes('*'), false)
  assert.equal(isOriginAllowed('https://inkloom-ai-snowy.vercel.app', allowed), true)
  assert.equal(isOriginAllowed('https://evil-attacker.example.com', allowed), false)

  const emptyProdAllowed = getAllowedOrigins({ NODE_ENV: 'production' })
  assert.deepEqual(emptyProdAllowed, [])
  assert.equal(isOriginAllowed('https://any.example.com', emptyProdAllowed), false)
})

// ----------------------------------------------------------------
// 4. SSRF PROTECTION TESTS
// ----------------------------------------------------------------
test('SSRF Guard: rejects localhost, private IPs, metadata IP, invalid protocol, unapproved domains, DNS rebinding & redirects', async () => {
  // Private/reserved IP classification
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true)
  assert.equal(isPrivateOrReservedIp('10.0.0.5'), true)
  assert.equal(isPrivateOrReservedIp('172.16.5.4'), true)
  assert.equal(isPrivateOrReservedIp('192.168.1.10'), true)
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true)
  assert.equal(isPrivateOrReservedIp('::1'), true)
  assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true)
  assert.equal(isPrivateOrReservedIp('34.192.0.1'), false)

  const publicDns = async () => [{ address: '34.192.0.1', family: 4 }]
  const privateDns = async () => [{ address: '127.0.0.1', family: 4 }]

  // Localhost & IP literals rejected
  await assert.rejects(
    () => validateOutboundWebhookUrl('https://localhost/hooks', 'slack', { dnsLookup: publicDns }),
    /not permitted/
  )
  await assert.rejects(
    () => validateOutboundWebhookUrl('https://127.0.0.1/hooks', 'slack', { dnsLookup: publicDns }),
    /not permitted/
  )
  await assert.rejects(
    () => validateOutboundWebhookUrl('https://169.254.169.254/latest/meta-data/', 'slack', { dnsLookup: publicDns }),
    /not permitted/
  )

  // Invalid protocol rejected
  await assert.rejects(
    () => validateOutboundWebhookUrl('http://hooks.slack.com/services/T/B/X', 'slack', { dnsLookup: publicDns }),
    /Only HTTPS protocol/
  )
  await assert.rejects(
    () => validateOutboundWebhookUrl('file:///etc/passwd', 'slack', { dnsLookup: publicDns }),
    /Only HTTPS protocol/
  )

  // Unapproved provider domain rejected
  await assert.rejects(
    () => validateOutboundWebhookUrl('https://evil.example.com/services/T/B/X', 'slack', { dnsLookup: publicDns }),
    /not on the approved allowlist/
  )

  // DNS rebinding / internal resolution rejected even if hostname looks right
  await assert.rejects(
    () => validateOutboundWebhookUrl('https://hooks.slack.com/services/T/B/X', 'slack', { dnsLookup: privateDns }),
    /restricted or non-public/
  )

  // Redirect bypass rejected in safeOutboundPost
  await assert.rejects(
    () =>
      safeOutboundPost(
        'https://hooks.slack.com/services/T/B/X',
        'slack',
        { text: 'test' },
        {
          dnsLookup: publicDns,
          fetchFn: async () => ({ status: 302, ok: false })
        }
      ),
    /redirect blocked/i
  )

  // Valid approved Slack URL with public DNS succeeds
  const validated = await validateOutboundWebhookUrl('https://hooks.slack.com/services/T00/B00/XXX', 'slack', {
    dnsLookup: publicDns
  })
  assert.equal(validated, 'https://hooks.slack.com/services/T00/B00/XXX')
})

// ----------------------------------------------------------------
// 5. RATE LIMITER TESTS
// ----------------------------------------------------------------
test('Rate Limiter: allows within quota and returns HTTP 429 on excess', async () => {
  const store = new MemoryRateLimitStore()
  const limiter = createRateLimiter({ name: 'test-rl', windowMs: 60_000, max: 2, store })

  const runReq = async () => {
    let statusCode = 200
    let body = null
    let nextCalled = false
    const headers = {}
    const req = { ip: '1.2.3.4' }
    const res = {
      setHeader: (k, v) => { headers[k] = v },
      status: (code) => ({
        json: (payload) => { statusCode = code; body = payload }
      })
    }
    await limiter(req, res, () => { nextCalled = true })
    return { statusCode, body, nextCalled, headers }
  }

  assert.equal((await runReq()).nextCalled, true)
  assert.equal((await runReq()).nextCalled, true)
  const third = await runReq()
  assert.equal(third.nextCalled, false)
  assert.equal(third.statusCode, 429)
  assert.equal(typeof third.body.retryAfterSeconds, 'number')
})

// ----------------------------------------------------------------
// 6. DATABASE STARTUP & READINESS GATES
// ----------------------------------------------------------------
test('Database Reliability: fails safely when production MONGODB_URI is missing and blocks requests when DB is down', async () => {
  await assert.rejects(
    () => connectDB({ env: { NODE_ENV: 'production' } }),
    /MONGODB_URI environment variable is required/
  )

  assert.equal(maskMongoUri('mongodb+srv://admin:SuperSecret123@cluster0.mongodb.net/inkloom'), 'mongodb+srv://admin:****@cluster0.mongodb.net/inkloom')

  const dbGateDown = createDbReadyMiddleware(() => false)
  let status = 200
  let jsonBody = null
  dbGateDown({}, { status: (c) => ({ json: (b) => { status = c; jsonBody = b } }) }, () => {
    throw new Error('Should not call next when DB is down')
  })
  assert.equal(status, 503)
  assert.equal(jsonBody.ready, false)
})

// ----------------------------------------------------------------
// 7. FILE UPLOAD MAGIC-BYTE SIGNATURE & SHARP INTEGRITY TESTS
// ----------------------------------------------------------------
test('Upload Security: verifies real PNG via magic bytes + sharp and rejects spoofed/corrupt files', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'inkloom-upload-test-'))
  const validPngPath = path.join(tmpDir, 'valid.png')
  const fakePngPath = path.join(tmpDir, 'fake.png')

  try {
    // Create real 16x16 PNG via Sharp
    await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 43, b: 74 } }
    })
      .png()
      .toFile(validPngPath)

    const verified = await verifyUploadedImageFile(validPngPath, '.png', 'image/png')
    assert.equal(verified.format, 'png')
    assert.equal(verified.width, 16)

    // Spoofed PNG (HTML/script disguised with .png extension)
    await fs.promises.writeFile(fakePngPath, '<script>alert(1)</script>')
    await assert.rejects(
      () => verifyUploadedImageFile(fakePngPath, '.png', 'image/png'),
      /Invalid file signature/
    )

    // WEBP signature detection
    const webpHdr = Buffer.from('524946460000000057454250', 'hex')
    assert.equal(detectImageSignature(webpHdr), 'webp')
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true })
  }
})

// ----------------------------------------------------------------
// 8. ERROR SANITIZATION TESTS
// ----------------------------------------------------------------
test('Error Handler Redaction: strips DB URIs, Bearer tokens, API keys, and Slack webhook secrets', () => {
  const dirty = 'Failed connecting to mongodb+srv://user:pass@cluster.net/db with Bearer abc123.xyz and gsk_secretKey123 or https://hooks.slack.com/services/T1/B2/SECRET'
  const clean = redactSensitiveText(dirty)
  assert.equal(clean.includes('pass'), false)
  assert.equal(clean.includes('abc123.xyz'), false)
  assert.equal(clean.includes('gsk_secretKey123'), false)
  assert.equal(clean.includes('SECRET'), false)
})

// ----------------------------------------------------------------
// 9. WEBHOOK GATE, IDEMPOTENCY & FAILURE CLASSIFICATION TESTS
// ----------------------------------------------------------------
test('Webhooks: blocks unapproved decisions, prevents duplicates, and accurately records failed delivery', async () => {
  // Unapproved decision strictly blocked
  const blocked = await triggerApprovalWebhooks({
    check: { _id: '507f1f77bcf86cd799439011', title: 'Draft A' },
    decision: 'Changes Requested'
  })
  assert.equal(blocked.dispatched, false)

  // In-memory mock store for WebhookEvent & IntegrationConfig
  const events = []
  const configs = [
    { provider: 'slack', enabled: true, mode: 'live', webhookUrl: 'https://hooks.slack.com/services/T/B/X', targetChannelOrEndpoint: '#alerts' },
    { provider: 'hubspot', enabled: true, mode: 'simulation', targetChannelOrEndpoint: '/crm/v3/drafts' }
  ]

  const MockConfig = {
    find: async () => configs,
    findOneAndUpdate: async () => ({})
  }
  const MockEvent = {
    findOne: async ({ idempotencyKey, status }) =>
      events.find((e) => e.idempotencyKey === idempotencyKey && status.$in.includes(e.status)) || null,
    create: async (doc) => {
      events.push(doc)
      return doc
    }
  }

  // First dispatch succeeds (Slack delivered, HubSpot simulated)
  const first = await triggerApprovalWebhooks(
    { check: { _id: '507f1f77bcf86cd799439011', title: 'Approved Campaign' }, decision: 'Approved', reviewerName: 'Alice' },
    {
      isDbReady: () => true,
      IntegrationConfigModel: MockConfig,
      WebhookEventModel: MockEvent,
      safePostFn: async () => ({ ok: true, status: 200 })
    }
  )
  assert.equal(first.dispatched, true)
  assert.equal(first.results[0].status, 'Delivered')
  assert.equal(first.results[1].status, 'Simulated')

  // Second dispatch for same checkId is blocked by idempotency key
  const second = await triggerApprovalWebhooks(
    { check: { _id: '507f1f77bcf86cd799439011', title: 'Approved Campaign' }, decision: 'Approved', reviewerName: 'Alice' },
    {
      isDbReady: () => true,
      IntegrationConfigModel: MockConfig,
      WebhookEventModel: MockEvent,
      safePostFn: async () => { throw new Error('Should not make duplicate outbound request') }
    }
  )
  assert.equal(second.results.every((r) => r.duplicate === true), true)

  // Failed delivery (provider returns HTTP 500) must report Failed, never Delivered
  const failedDispatch = await triggerApprovalWebhooks(
    { check: { _id: '507f1f77bcf86cd799439099', title: 'Failing Campaign' }, decision: 'Approved', reviewerName: 'Alice' },
    {
      isDbReady: () => true,
      IntegrationConfigModel: MockConfig,
      WebhookEventModel: MockEvent,
      safePostFn: async () => ({ ok: false, status: 500 })
    }
  )
  assert.equal(failedDispatch.results[0].status, 'Failed')
  assert.equal(failedDispatch.results[0].retryable, true)
})

// ----------------------------------------------------------------
// 10. REGRESSION: CORE SERVICES (AUDIT, VISUAL, RAG RETRIEVAL)
// ----------------------------------------------------------------
test('Regression: deterministic audit, WCAG math, Sharp visual audit, and RAG fact preservation remain functional', async () => {
  const audit = runDeterministicAudit('We offer the best in class solution at cheap rates.')
  assert.equal(audit.criticalCount >= 2, true)
  assert.equal(audit.status, 'Issues Found')

  assert.equal(calculateContrastRatio('#000000', '#FFFFFF'), 21)
  assert.equal(calculateContrastRatio('#142B4A', '#FFFFFF'), 14.25)

  const slide1 = path.resolve('docs/slides/1.png')
  if (fs.existsSync(slide1)) {
    const vis = await auditVisualAsset(slide1, { name: 'Acme' }, { originalName: '1.png' })
    assert.ok(vis.extractedPalette.length > 0)
    assert.ok(vis.assetMetadata.dimensions.width > 0)
  }

  const facts = extractFactualConstraints('Trusted by 500+ enterprises with SOC-2 and 60% savings.')
  assert.deepEqual(facts.sort(), ['500+ enterprises', '60%', 'SOC-2'].sort())

  const rag = await generateContextualRewrite({
    originalSentence: 'We are offering cheap rates with SOC-2 security.',
    brandProfile: { name: 'TechCorp' }
  })
  assert.ok(rag.suggestedAlternative.includes('cost-effective'))
  assert.ok(rag.suggestedAlternative.includes('SOC-2'))
})
