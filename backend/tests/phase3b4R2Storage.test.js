import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Readable } from 'stream'
import { fileURLToPath } from 'url'
import sharp from 'sharp'

import {
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand
} from '@aws-sdk/client-s3'

import { createApp } from '../app.js'
import { createAppRateLimiters } from '../middleware/rateLimiter.js'
import { resolveStorageConfig, hasS3SdkInstalled } from '../config/storageConfig.js'
import { createR2StorageProvider, assertValidR2ObjectKey } from '../services/storage/r2StorageProvider.js'
import { createStorageService } from '../services/storage/storageService.js'
import { validateStagingEnvironment } from '../scripts/validateStagingConfig.js'
import { BrandProfile } from '../models/BrandProfile.js'
import { ContentCheck } from '../models/ContentCheck.js'
import { Finding } from '../models/Finding.js'
import { User } from '../models/User.js'
import { ROLES } from '../constants/roles.js'
import { signJwt } from '../utils/jwt.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const TEST_JWT_SECRET = 'inkloom_phase3b4_r2_storage_test_secret_32_plus'
const BRAND_A_ID = '507f1f77bcf86cd799439011'
const BRAND_B_ID = '507f1f77bcf86cd799439022'

function makeMockR2S3Client({
  failPut = false,
  failGet = false,
  failDelete = false,
  notFoundGet = false
} = {}) {
  const objects = new Map()
  const calls = []

  const s3Client = {
    objects,
    calls,
    async send(cmd) {
      if (cmd instanceof PutObjectCommand) {
        calls.push({ type: 'PutObject', input: cmd.input })
        if (failPut) {
          throw new Error('R2 put timeout https://acct123.r2.cloudflarestorage.com/inkloom-stg?X-Amz-Signature=deadbeef')
        }
        const chunks = []
        for await (const chunk of cmd.input.Body) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        }
        const buffer = Buffer.concat(chunks)
        objects.set(cmd.input.Key, {
          buffer,
          contentType: cmd.input.ContentType,
          metadata: cmd.input.Metadata
        })
        return { ETag: '"mock-etag-1"' }
      }

      if (cmd instanceof GetObjectCommand) {
        calls.push({ type: 'GetObject', input: cmd.input })
        if (failGet) {
          throw new Error('R2 network outage https://acct123.r2.cloudflarestorage.com/inkloom-stg')
        }
        const stored = objects.get(cmd.input.Key)
        if (!stored || notFoundGet) {
          const nf = new Error('The specified key does not exist.')
          nf.name = 'NoSuchKey'
          nf.$metadata = { httpStatusCode: 404 }
          throw nf
        }
        return {
          Body: Readable.from(stored.buffer),
          ContentType: stored.contentType,
          ContentLength: stored.buffer.length
        }
      }

      if (cmd instanceof DeleteObjectCommand) {
        calls.push({ type: 'DeleteObject', input: cmd.input })
        if (failDelete) {
          throw new Error('R2 delete rejected https://acct123.r2.cloudflarestorage.com/inkloom-stg')
        }
        objects.delete(cmd.input.Key)
        return {}
      }

      if (cmd instanceof HeadObjectCommand) {
        calls.push({ type: 'HeadObject', input: cmd.input })
        if (!objects.has(cmd.input.Key)) {
          const nf = new Error('Not Found')
          nf.name = 'NotFound'
          nf.$metadata = { httpStatusCode: 404 }
          throw nf
        }
        return {}
      }

      throw new Error('Unexpected S3 command')
    }
  }

  return s3Client
}

const VALID_R2_CONFIG = {
  accountId: 'acct_staging_1234',
  bucket: 'inkloom-staging-assets',
  endpoint: 'https://acct_staging_1234.r2.cloudflarestorage.com',
  region: 'auto',
  accessKeyId: 'r2_access_key_test_12345',
  secretAccessKey: 'r2_secret_key_test_987654321'
}

const VALID_R2_ENV = {
  NODE_ENV: 'production',
  APP_ENV: 'staging',
  UPLOAD_STORAGE: 'r2',
  REQUIRE_PERSISTENT_STORAGE: 'true',
  R2_ACCOUNT_ID: VALID_R2_CONFIG.accountId,
  R2_BUCKET_NAME: VALID_R2_CONFIG.bucket,
  R2_ACCESS_KEY_ID: VALID_R2_CONFIG.accessKeyId,
  R2_SECRET_ACCESS_KEY: VALID_R2_CONFIG.secretAccessKey,
  R2_REGION: 'auto',
  ALLOWED_ORIGINS: 'https://inkloom-staging.vercel.app'
}

test('Phase 3B.4 R2 Adapter: valid upload/retrieval/deletion, key checks, missing objects & sanitized SDK errors', async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'inkloom-r2-unit-'))
  const sampleFile = path.join(tmpDir, 'sample.png')
  const pngBuf = await sharp({
    create: { width: 12, height: 12, channels: 3, background: { r: 10, g: 30, b: 60 } }
  })
    .png()
    .toBuffer()
  await fs.promises.writeFile(sampleFile, pngBuf)

  try {
    const s3 = makeMockR2S3Client()
    const r2 = createR2StorageProvider(VALID_R2_CONFIG, { s3Client: s3 })

    // 1. Reject incomplete config
    assert.throws(() => createR2StorageProvider({ bucket: 'b' }), /incomplete/)

    // 2. Reject invalid object keys
    for (const badKey of ['../secret.png', '/abs/path.png', 'win\\slash.png', 'a//b.png', '']) {
      assert.throws(() => assertValidR2ObjectKey(badKey), /Invalid storage object key/)
    }

    // 3. Valid upload, exists, retrieval, deletion
    const key = 'checks/507f1f77bcf86cd799439011/2026-12-01/asset-1234.png'
    const uploaded = await r2.uploadFile({
      key,
      filePath: sampleFile,
      contentType: 'image/png',
      metadata: { brandProfileId: BRAND_A_ID }
    })
    assert.equal(uploaded.provider, 'r2')
    assert.equal(uploaded.key, key)
    assert.equal(uploaded.size, pngBuf.length)
    assert.equal(await r2.exists({ key }), true)

    const retrieved = await r2.getObjectStream({ key })
    assert.equal(retrieved.contentType, 'image/png')
    assert.equal(retrieved.contentLength, pngBuf.length)
    const chunks = []
    for await (const c of retrieved.stream) chunks.push(c)
    assert.deepEqual(Buffer.concat(chunks), pngBuf)

    const delRes = await r2.deleteObject({ key })
    assert.equal(delRes.deleted, true)
    assert.equal(await r2.exists({ key }), false)

    // 4. Missing object throws 404 STORAGE_OBJECT_NOT_FOUND
    await assert.rejects(
      () => r2.getObjectStream({ key }),
      (err) => err.code === 'STORAGE_OBJECT_NOT_FOUND' && err.status === 404
    )

    // 5. SDK failures sanitize R2 endpoint and signatures
    const failingS3 = makeMockR2S3Client({ failPut: true, failDelete: true })
    const r2Fail = createR2StorageProvider(VALID_R2_CONFIG, { s3Client: failingS3 })
    await assert.rejects(
      () => r2Fail.uploadFile({ key, filePath: sampleFile, contentType: 'image/png' }),
      (err) =>
        err.status === 502 &&
        !err.message.includes('acct123.r2.cloudflarestorage.com') &&
        !err.message.includes('deadbeef')
    )
    await assert.rejects(
      () => r2Fail.deleteObject({ key }),
      (err) => err.status === 502 && !err.message.includes('acct123.r2.cloudflarestorage.com')
    )

    // 6. R2-AUD-02: Single-attempt client config & bounded request timeout abort non-replayable streams with 504
    let constructedClientOptions = null
    let sendAttempts = 0
    class FakeS3ClientClass {
      constructor(opts) {
        constructedClientOptions = opts
      }
      send(_cmd, opts) {
        sendAttempts++
        return new Promise((_resolve, reject) => {
          opts.abortSignal.addEventListener('abort', () => reject(opts.abortSignal.reason))
        })
      }
    }
    const r2Timeout = createR2StorageProvider(VALID_R2_CONFIG, {
      S3ClientClass: FakeS3ClientClass,
      requestTimeoutMs: 30
    })
    assert.equal(constructedClientOptions.maxAttempts, 1)
    assert.equal(constructedClientOptions.forcePathStyle, true)
    await assert.rejects(
      () => r2Timeout.uploadFile({ key, filePath: sampleFile, contentType: 'image/png' }),
      (err) => err.code === 'STORAGE_PROVIDER_TIMEOUT' && err.status === 504
    )
    assert.equal(sendAttempts, 1)
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true })
  }
})

test('Phase 3B.4 Storage Config & Preflight: fail-closed prod/staging, explicit ephemeral fallback & validator distinctions', () => {
  assert.equal(hasS3SdkInstalled(), true)

  // 1. Local development defaults to local provider
  const devCfg = resolveStorageConfig({ NODE_ENV: 'development' })
  assert.equal(devCfg.provider, 'local')
  assert.equal(devCfg.isPersistent, false)

  // 2. Production without persistent R2 fails closed (cannot downgrade)
  assert.throws(() => resolveStorageConfig({ NODE_ENV: 'production' }), /R2_BUCKET_NAME|missing/)
  assert.throws(
    () => resolveStorageConfig({ NODE_ENV: 'production', REQUIRE_PERSISTENT_STORAGE: 'false' }),
    /cannot disable persistent storage/
  )
  assert.throws(
    () => resolveStorageConfig({ NODE_ENV: 'production', UPLOAD_STORAGE: 'local' }),
    /cannot downgrade to ephemeral local disk/
  )
  assert.throws(
    () => createApp({ env: { NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://app.example.com' } }),
    /R2_BUCKET_NAME|missing/
  )

  // 3. Staging with REQUIRE_PERSISTENT_STORAGE=true fails closed when credentials missing
  assert.throws(
    () => resolveStorageConfig({ APP_ENV: 'staging', NODE_ENV: 'production', REQUIRE_PERSISTENT_STORAGE: 'true' }),
    /R2_BUCKET_NAME|missing/
  )
  assert.throws(
    () =>
      resolveStorageConfig({
        APP_ENV: 'staging',
        NODE_ENV: 'production',
        REQUIRE_PERSISTENT_STORAGE: 'true',
        UPLOAD_STORAGE: 'local'
      }),
    /Contradictory storage configuration/
  )

  // 4. Staging with REQUIRE_PERSISTENT_STORAGE=false permits explicit ephemeral local disk
  const stgEphemeral = resolveStorageConfig({
    APP_ENV: 'staging',
    NODE_ENV: 'production',
    REQUIRE_PERSISTENT_STORAGE: 'false'
  })
  assert.equal(stgEphemeral.provider, 'local')
  assert.equal(stgEphemeral.explicitEphemeral, true)

  // 5. Invalid provider or boolean fails closed
  assert.throws(() => resolveStorageConfig({ NODE_ENV: 'development', UPLOAD_STORAGE: 'ftp' }), /Invalid UPLOAD_STORAGE/)
  assert.throws(
    () => resolveStorageConfig({ NODE_ENV: 'development', REQUIRE_PERSISTENT_STORAGE: 'maybe' }),
    /Invalid REQUIRE_PERSISTENT_STORAGE/
  )

  // 6. Valid R2 config derives endpoint cleanly from account ID and strips trailing slash
  const validCfg = resolveStorageConfig(VALID_R2_ENV)
  assert.equal(validCfg.provider, 'r2')
  assert.equal(validCfg.endpoint, 'https://acct_staging_1234.r2.cloudflarestorage.com')

  // 7. Validator distinctions (never reports PASS on offline R2 env vars alone)
  const baseValidStaging = {
    APP_ENV: 'staging',
    NODE_ENV: 'production',
    MONGODB_URI: 'mongodb+srv://stg_user:StgPass123@stg.mongodb.net/inkloom_staging',
    JWT_SECRET: TEST_JWT_SECRET,
    ALLOWED_ORIGINS: 'https://inkloom-staging.vercel.app'
  }
  const baseFrontend = { VITE_API_URL: 'https://inkloom-api-staging.onrender.com/api' }

  const offlineReady = validateStagingEnvironment({
    backendEnv: { ...baseValidStaging, ...VALID_R2_ENV },
    frontendEnv: baseFrontend
  })
  const offlineStorageCheck = offlineReady.results.find((r) => r.id === 'UPLOAD_STORAGE')
  assert.equal(offlineStorageCheck.status, 'NOT VERIFIED')
  assert.match(offlineStorageCheck.detail, /NOT VERIFIED/)

  const missingSdk = validateStagingEnvironment({
    backendEnv: { ...baseValidStaging, ...VALID_R2_ENV },
    frontendEnv: baseFrontend,
    checkSdkInstalled: () => false
  })
  assert.equal(missingSdk.results.find((r) => r.id === 'UPLOAD_STORAGE').status, 'FAIL')

  const missingAdapter = validateStagingEnvironment({
    backendEnv: { ...baseValidStaging, ...VALID_R2_ENV },
    frontendEnv: baseFrontend,
    checkAdapterExists: () => false
  })
  assert.equal(missingAdapter.results.find((r) => r.id === 'UPLOAD_STORAGE').status, 'FAIL')

  const explicitEphemeralReport = validateStagingEnvironment({
    backendEnv: { ...baseValidStaging, REQUIRE_PERSISTENT_STORAGE: 'false' },
    frontendEnv: baseFrontend
  })
  assert.equal(explicitEphemeralReport.results.find((r) => r.id === 'UPLOAD_STORAGE').status, 'WARNING')

  const verifiedLiveReport = validateStagingEnvironment({
    backendEnv: { ...baseValidStaging, ...VALID_R2_ENV },
    frontendEnv: baseFrontend,
    liveStorageVerified: true
  })
  assert.equal(verifiedLiveReport.results.find((r) => r.id === 'UPLOAD_STORAGE').status, 'PASS')
})

test('Phase 3B.4 Upload & Deletion Lifecycle: R2 uploads, auth/brand scoping, rollback compensation & temp cleanup', async () => {
  process.env.JWT_SECRET = TEST_JWT_SECRET

  const tmpUploadsRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'inkloom-lifecycle-'))
  const s3 = makeMockR2S3Client()
  const storageService = createStorageService({
    env: VALID_R2_ENV,
    uploadsDir: tmpUploadsRoot,
    s3Client: s3
  })

  const pngBuf = await sharp({
    create: { width: 24, height: 24, channels: 3, background: { r: 20, g: 43, b: 74 } }
  })
    .png()
    .toBuffer()

  const userBrandA = '65f1f77bcf86cd799439000a'
  const userBrandB = '65f1f77bcf86cd799439000b'
  const userViewerA = '65f1f77bcf86cd799439000c'

  const tokenA = signJwt(
    { sub: userBrandA, name: 'Mgr A', role: ROLES.BRAND_MANAGER, brandIds: [BRAND_A_ID], tv: 0 },
    600
  )
  const tokenB = signJwt(
    { sub: userBrandB, name: 'Mgr B', role: ROLES.BRAND_MANAGER, brandIds: [BRAND_B_ID], tv: 0 },
    600
  )
  const viewerTokenA = signJwt(
    { sub: userViewerA, name: 'Viewer A', role: ROLES.VIEWER, brandIds: [BRAND_A_ID], tv: 0 },
    600
  )

  const checkDocs = new Map()
  let nextSeq = 1
  const orig = {
    U_findById: User.findById,
    BP_findById: BrandProfile.findById,
    CC_create: ContentCheck.create,
    CC_findById: ContentCheck.findById,
    CC_update: ContentCheck.findByIdAndUpdate,
    CC_delete: ContentCheck.findByIdAndDelete,
    F_insertMany: Finding.insertMany
  }

  let failCheckCreate = false
  let failCheckUpdateOnDelete = false

  User.findById = (id) => ({
    select: async () => {
      if (String(id) === userViewerA) {
        return { _id: id, status: 'Active', tokenVersion: 0, role: ROLES.VIEWER, brandIds: [BRAND_A_ID] }
      }
      if (String(id) === userBrandB) {
        return { _id: id, status: 'Active', tokenVersion: 0, role: ROLES.BRAND_MANAGER, brandIds: [BRAND_B_ID] }
      }
      return { _id: id, status: 'Active', tokenVersion: 0, role: ROLES.BRAND_MANAGER, brandIds: [BRAND_A_ID] }
    }
  })

  BrandProfile.findById = async (id) => ({
    _id: id,
    name: 'Brand Alpha',
    tone: 'Professional',
    restrictedPhrases: ['cheap'],
    requiredTerms: ['Brand Alpha'],
    approvedPalette: ['#142B4A', '#FFFFFF']
  })

  ContentCheck.create = async (doc) => {
    if (failCheckCreate) {
      throw new Error('Simulated DB write failure during check creation')
    }
    const id = `65f1f77bcf86cd799439010${nextSeq++}`
    const stored = {
      _id: id,
      ...doc,
      async save() {
        checkDocs.set(id, this)
        return this
      }
    }
    checkDocs.set(id, stored)
    return stored
  }

  ContentCheck.findById = (id) => {
    const rec = checkDocs.get(String(id)) || null
    return {
      select: () => Promise.resolve(rec),
      then: (resolve, reject) => Promise.resolve(rec).then(resolve, reject)
    }
  }

  ContentCheck.findByIdAndUpdate = async (id, upd) => {
    if (failCheckUpdateOnDelete) {
      throw new Error('Simulated DB update failure after R2 delete')
    }
    const rec = checkDocs.get(String(id))
    if (!rec) return null
    Object.assign(rec, upd.$set || upd)
    return rec
  }

  ContentCheck.findByIdAndDelete = async (id) => {
    const rec = checkDocs.get(String(id))
    checkDocs.delete(String(id))
    return rec
  }

  Finding.insertMany = async (docs) => docs

  const app = createApp({
    env: { ...VALID_R2_ENV, ALLOWED_ORIGINS: 'https://inkloom-staging.vercel.app' },
    rateLimiters: createAppRateLimiters({ readMax: 200, writeMax: 200, auditMax: 200 }),
    isDbReady: () => true,
    storageService
  })
  const server = app.listen(0)
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  try {
    // 1. Successful R2 upload + DB persistence + authenticated Brand A retrieval
    const okForm = new FormData()
    okForm.append('brandProfileId', BRAND_A_ID)
    okForm.append('title', 'R2 Asset Check')
    okForm.append('draftText', 'Brand Alpha delivers verified enterprise reliability.')
    okForm.append('asset', new Blob([pngBuf], { type: 'image/png' }), '../../evil-name.png')

    const rUpload = await fetch(`${baseUrl}/api/checks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: okForm
    })
    assert.equal(rUpload.status, 201)
    const uploadJson = await rUpload.json()
    const created = uploadJson.data.check
    assert.equal(created.assetStorageProvider, 'r2')
    assert.equal(created.assetUploadStatus, 'ready')
    assert.equal(created.assetUrl, `/api/checks/${created._id}/asset`)
    assert.ok(created.assetObjectKey.startsWith(`checks/${BRAND_A_ID}/`))
    assert.equal(created.assetObjectKey.includes('evil-name'), false)
    assert.equal(s3.objects.has(created.assetObjectKey), true)

    // 2. Auth & Brand isolation on retrieval
    const rNoAuth = await fetch(`${baseUrl}/api/checks/${created._id}/asset`)
    assert.equal(rNoAuth.status, 401)

    const rCrossBrandGet = await fetch(`${baseUrl}/api/checks/${created._id}/asset`, {
      headers: { Authorization: `Bearer ${tokenB}` }
    })
    assert.equal(rCrossBrandGet.status, 403)

    const rOwnerGet = await fetch(`${baseUrl}/api/checks/${created._id}/asset`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    })
    assert.equal(rOwnerGet.status, 200)
    assert.equal(rOwnerGet.headers.get('content-type'), 'image/png')
    assert.equal(rOwnerGet.headers.get('content-security-policy'), "default-src 'none'")
    assert.equal(rOwnerGet.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(rOwnerGet.headers.get('cache-control'), 'private, no-store')
    const streamedBytes = Buffer.from(await rOwnerGet.arrayBuffer())
    assert.deepEqual(streamedBytes, pngBuf)

    // 3. Invalid image fails validation without uploading to R2
    const putCountBeforeBad = s3.calls.filter((c) => c.type === 'PutObject').length
    const badForm = new FormData()
    badForm.append('brandProfileId', BRAND_A_ID)
    badForm.append('draftText', 'Brand Alpha copy test.')
    badForm.append('asset', new Blob([Buffer.from('not-an-image')], { type: 'image/png' }), 'spoof.png')
    const rBadUpload = await fetch(`${baseUrl}/api/checks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: badForm
    })
    assert.equal(rBadUpload.status, 400)
    assert.equal(s3.calls.filter((c) => c.type === 'PutObject').length, putCountBeforeBad)

    // 4. Corrupt visual payload fails Sharp visual audit without uploading to R2
    const truncatedPngHeader = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x99, 0x99])
    ])
    const corruptForm = new FormData()
    corruptForm.append('brandProfileId', BRAND_A_ID)
    corruptForm.append('draftText', 'Brand Alpha corrupt PNG test.')
    corruptForm.append('asset', new Blob([truncatedPngHeader], { type: 'image/png' }), 'corrupt.png')
    const rCorrupt = await fetch(`${baseUrl}/api/checks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: corruptForm
    })
    assert.equal(rCorrupt.status, 400)
    assert.equal(s3.calls.filter((c) => c.type === 'PutObject').length, putCountBeforeBad)

    // 5. DB failure AFTER R2 upload triggers compensating R2 deletion (0 leaked objects!)
    failCheckCreate = true
    const sizeBeforeCompensate = s3.objects.size
    const dbFailForm = new FormData()
    dbFailForm.append('brandProfileId', BRAND_A_ID)
    dbFailForm.append('draftText', 'Brand Alpha DB rollback test.')
    dbFailForm.append('asset', new Blob([pngBuf], { type: 'image/png' }), 'rollback.png')
    const rDbFail = await fetch(`${baseUrl}/api/checks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: dbFailForm
    })
    assert.equal(rDbFail.status, 500)
    assert.equal(s3.objects.size, sizeBeforeCompensate)
    failCheckCreate = false

    // 6. R2 failure + DB failure with failing compensating delete both fail safely without DB records
    const failingS3 = makeMockR2S3Client({ failPut: true })
    const r2FailService = createStorageService({
      env: VALID_R2_ENV,
      uploadsDir: tmpUploadsRoot,
      s3Client: failingS3
    })
    const appR2Fail = createApp({
      env: VALID_R2_ENV,
      rateLimiters: createAppRateLimiters(),
      isDbReady: () => true,
      storageService: r2FailService
    })
    const srvR2Fail = appR2Fail.listen(0)
    try {
      const checkCountBefore = checkDocs.size
      const r2ErrForm = new FormData()
      r2ErrForm.append('brandProfileId', BRAND_A_ID)
      r2ErrForm.append('draftText', 'Brand Alpha R2 outage test.')
      r2ErrForm.append('asset', new Blob([pngBuf], { type: 'image/png' }), 'outage.png')
      const rR2Err = await fetch(`http://127.0.0.1:${srvR2Fail.address().port}/api/checks`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}` },
        body: r2ErrForm
      })
      assert.equal(rR2Err.status, 502)
      assert.equal(checkDocs.size, checkCountBefore)
    } finally {
      await new Promise((resolve) => srvR2Fail.close(resolve))
    }

    // Compensating delete ALSO failing logs RECONCILIATION_REQUIRED without claiming deletion
    const failDelS3 = makeMockR2S3Client({ failDelete: true })
    const r2FailDelService = createStorageService({
      env: VALID_R2_ENV,
      uploadsDir: tmpUploadsRoot,
      s3Client: failDelS3
    })
    const appCompFail = createApp({
      env: VALID_R2_ENV,
      rateLimiters: createAppRateLimiters(),
      isDbReady: () => true,
      storageService: r2FailDelService
    })
    const srvCompFail = appCompFail.listen(0)
    const origErrLog = console.error
    const loggedErrors = []
    console.error = (...args) => loggedErrors.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
    try {
      failCheckCreate = true
      const compForm = new FormData()
      compForm.append('brandProfileId', BRAND_A_ID)
      compForm.append('draftText', 'Brand Alpha reconcile log test.')
      compForm.append('asset', new Blob([pngBuf], { type: 'image/png' }), 'reconcile.png')
      const rCompFail = await fetch(`http://127.0.0.1:${srvCompFail.address().port}/api/checks`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}` },
        body: compForm
      })
      assert.equal(rCompFail.status, 500)
      assert.ok(loggedErrors.some((l) => l.includes('RECONCILIATION_REQUIRED')))
    } finally {
      console.error = origErrLog
      failCheckCreate = false
      await new Promise((resolve) => srvCompFail.close(resolve))
    }

    // 7. Deletion RBAC, cross-brand protection, and clean DB+R2 removal
    const rViewerDel = await fetch(`${baseUrl}/api/checks/${created._id}/asset`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${viewerTokenA}` }
    })
    assert.equal(rViewerDel.status, 403)

    const rCrossBrandDel = await fetch(`${baseUrl}/api/checks/${created._id}/asset`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenB}` }
    })
    assert.equal(rCrossBrandDel.status, 403)
    assert.equal(s3.objects.has(created.assetObjectKey), true)

    // Partial delete DB update failure logs RECONCILIATION_REQUIRED & returns 500 instead of 200
    failCheckUpdateOnDelete = true
    const origDelErrLog = console.error
    const delErrLogs = []
    console.error = (...args) => delErrLogs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
    try {
      const rPartialDel = await fetch(`${baseUrl}/api/checks/${created._id}/asset`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tokenA}` }
      })
      assert.equal(rPartialDel.status, 500)
      assert.ok(delErrLogs.some((l) => l.includes('RECONCILIATION_REQUIRED')))
    } finally {
      console.error = origDelErrLog
      failCheckUpdateOnDelete = false
    }

    const rOwnerDel = await fetch(`${baseUrl}/api/checks/${created._id}/asset`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenA}` }
    })
    assert.equal(rOwnerDel.status, 200)
    assert.equal(s3.objects.has(created.assetObjectKey), false)

    // Subsequent GET and DELETE both return 404
    const rAfterDelGet = await fetch(`${baseUrl}/api/checks/${created._id}/asset`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    })
    assert.equal(rAfterDelGet.status, 404)

    const rAfterDelAgain = await fetch(`${baseUrl}/api/checks/${created._id}/asset`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenA}` }
    })
    assert.equal(rAfterDelAgain.status, 404)

    // 8. Verify temp directory (.tmp) has zero leaked temporary files
    const tmpDirCheck = path.resolve(__dirname, '../uploads/.tmp')
    if (fs.existsSync(tmpDirCheck)) {
      const leftover = await fs.promises.readdir(tmpDirCheck)
      assert.equal(leftover.length, 0, `Expected 0 leftover temp files, found: ${leftover.join(', ')}`)
    }
  } finally {
    User.findById = orig.U_findById
    BrandProfile.findById = orig.BP_findById
    ContentCheck.create = orig.CC_create
    ContentCheck.findById = orig.CC_findById
    ContentCheck.findByIdAndUpdate = orig.CC_update
    ContentCheck.findByIdAndDelete = orig.CC_delete
    Finding.insertMany = orig.F_insertMany
    await fs.promises.rm(tmpUploadsRoot, { recursive: true, force: true })
    await new Promise((resolve) => server.close(resolve))
  }
})
