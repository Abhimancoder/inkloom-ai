import express from 'express'
import axios from 'axios'
import path from 'path'
import fs from 'fs'
import multer from 'multer'
import { fileURLToPath } from 'url'
import { ContentCheck } from '../models/ContentCheck.js'
import { Finding } from '../models/Finding.js'
import { BrandProfile } from '../models/BrandProfile.js'
import { runDeterministicAudit } from '../services/auditService.js'
import { auditVisualAsset } from '../services/visualAuditService.js'
import { PERMISSIONS, ROLES } from '../constants/roles.js'
import {
  authenticate,
  authorize,
  isBrandAuthorized,
  applyBrandScopeFilter
} from '../middleware/auth.js'
import { requireDbReady } from '../middleware/dbReady.js'
import {
  validateObjectIdParam,
  validateCheckPayload,
  parsePaginationParams,
  applyPaginatedQuery
} from '../middleware/validate.js'
import {
  MAX_UPLOAD_SIZE_BYTES,
  ALLOWED_IMAGE_MIME_BY_EXT,
  generateSafeUploadFilename,
  ensureWithinDirectory,
  verifyUploadedImageFile,
  cleanupTempFile
} from '../utils/fileSecurity.js'
import { createStorageService } from '../services/storage/storageService.js'
import { redactStorageErrorMessage } from '../config/storageConfig.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const uploadsDir = path.join(__dirname, '../uploads')
const tempUploadsDir = path.join(uploadsDir, '.tmp')

if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true })
}
if (!fs.existsSync(tempUploadsDir)) {
  fs.mkdirSync(tempUploadsDir, { recursive: true })
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, tempUploadsDir)
  },
  filename: (_req, file, cb) => {
    cb(null, generateSafeUploadFilename(file.originalname))
  }
})

const fileFilter = (_req, file, cb) => {
  const ext = path.extname(String(file.originalname || '')).toLowerCase()
  const allowedMimes = ALLOWED_IMAGE_MIME_BY_EXT[ext]
  if (allowedMimes && allowedMimes.includes(String(file.mimetype || '').toLowerCase())) {
    cb(null, true)
  } else {
    const err = new Error('Unsupported file format. Please upload a PNG, JPG, or WEBP image asset.')
    err.status = 400
    cb(err)
  }
}

const upload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: MAX_UPLOAD_SIZE_BYTES,
    files: 1
  }
})

export function createCheckRouter({
  rateLimiters,
  dbReadyMiddleware = requireDbReady,
  authMiddleware = authenticate,
  storageService = null
} = {}) {
  const router = express.Router()
  const readLim = rateLimiters?.readLimiter || ((_req, _res, next) => next())
  const writeLim = rateLimiters?.writeLimiter || ((_req, _res, next) => next())
  const auditLim = rateLimiters?.auditLimiter || ((_req, _res, next) => next())
  let cachedStorageService = storageService

  function getStorageService() {
    if (!cachedStorageService) {
      cachedStorageService = createStorageService({ uploadsDir })
    }
    return cachedStorageService
  }

  // GET /api/checks - List paginated checks scoped to caller's authorized brands
  router.get(
    '/',
    authMiddleware,
    readLim,
    authorize(PERMISSIONS.CHECK_READ),
    dbReadyMiddleware,
    async (req, res, next) => {
      try {
        const pagination = parsePaginationParams(req, { defaultLimit: 25, maxLimit: 100 })
        if (pagination.error) {
          return res.status(400).json({ success: false, error: pagination.error })
        }

        const filter = applyBrandScopeFilter(req.user, {})
        const query = ContentCheck.find(filter).sort({ createdAt: -1, _id: -1 })
        const checks = await applyPaginatedQuery(query, pagination)
        const total = typeof ContentCheck.countDocuments === 'function'
          ? await ContentCheck.countDocuments(filter)
          : checks.length

        res.status(200).json({
          success: true,
          count: checks.length,
          pagination: {
            page: pagination.page,
            limit: pagination.limit,
            total,
            totalPages: Math.max(1, Math.ceil(total / pagination.limit))
          },
          data: checks
        })
      } catch (error) {
        next(error)
      }
    }
  )

  // POST /api/checks - Authenticated audit & optional magic-byte verified image upload
  router.post(
    '/',
    authMiddleware,
    auditLim,
    authorize(PERMISSIONS.CHECK_CREATE),
    dbReadyMiddleware,
    upload.single('asset'),
    async (req, res, next) => {
      const uploadedPath = req.file?.path
      let uploadedObject = null
      let createdCheck = null
      try {
        // 1. Verify body fields after multipart parsing
        let validationFailed = false
        validateCheckPayload(req, {
          status: (code) => ({
            json: (payload) => {
              validationFailed = true
              return res.status(code).json(payload)
            }
          })
        }, () => {})
        if (validationFailed) return

        const { title, channel, brandProfileId, draftText } = req.validatedBody

        // 2. Enforce brand ownership BEFORE reading/processing upload
        if (req.user.role !== ROLES.ADMIN) {
          const targetBrand = brandProfileId || req.user.brandIds[0]
          if (!targetBrand || !isBrandAuthorized(req.user, targetBrand)) {
            return res.status(403).json({
              success: false,
              error: 'Forbidden: access to the specified brand profile is denied.'
            })
          }
        }

        // 3. Look up target brand profile
        let profile = null
        if (brandProfileId) {
          profile = await BrandProfile.findById(brandProfileId)
          if (!profile) {
            return res.status(404).json({ success: false, error: 'Brand profile not found' })
          }
        } else if (req.user.role === ROLES.ADMIN) {
          profile = await BrandProfile.findOne()
        } else if (req.user.brandIds.length > 0) {
          profile = await BrandProfile.findById(req.user.brandIds[0])
        }

        if (!profile) {
          return res.status(404).json({ success: false, error: 'No authorized brand profile found' })
        }

        if (!isBrandAuthorized(req.user, profile._id)) {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: access to the specified brand profile is denied.'
          })
        }

        // 4. Verify magic bytes & Sharp decoding on temporary disk path BEFORE auditing or object upload
        let verifiedImageInfo = null
        if (req.file) {
          ensureWithinDirectory(tempUploadsDir, req.file.path)
          const ext = path.extname(req.file.originalname).toLowerCase()
          verifiedImageInfo = await verifyUploadedImageFile(req.file.path, ext, req.file.mimetype)
        }

        // 5. Run deterministic text audit
        const deterministicResults = runDeterministicAudit(draftText, profile)
        let combinedFindings = [...deterministicResults.findings]
        let mlInsights = null
        let visualAnalytics = null
        let nlpMetrics = null

        // Optional local Python ML microservice
        if (process.env.PYTHON_ML_URL || process.env.NODE_ENV !== 'production') {
          const mlBase = process.env.PYTHON_ML_URL || 'http://localhost:8000'
          const mlHeaders = process.env.INTERNAL_ML_SECRET
            ? { 'X-Internal-Secret': process.env.INTERNAL_ML_SECRET }
            : {}
          try {
            const mlResponse = await axios.post(
              `${mlBase.replace(/\/+$/, '')}/analyze`,
              {
                content: draftText,
                targetTone: profile.tone || 'Professional & Authoritative',
                brandProfile: { restrictedPhrases: profile.restrictedPhrases || [] }
              },
              { timeout: 3000, headers: mlHeaders }
            )
            if (mlResponse.data) {
              if (mlResponse.data.nlpFindings?.length > 0) {
                combinedFindings = [...combinedFindings, ...mlResponse.data.nlpFindings]
              }
              nlpMetrics = mlResponse.data.metrics || null
              mlInsights = mlResponse.data.mlInsights || null
              visualAnalytics = mlResponse.data.visualAnalytics || null
            }
          } catch {
            // Optional ML service offline; deterministic baseline active
          }
        }

        // 6. Visual Asset Audit (Sharp verified + ColorThief + WCAG contrast) & Storage Upload
        let visualResult = null
        let assetMetadata = {
          assetUrl: null,
          assetFilename: null,
          assetOriginalName: null,
          assetMimeType: null,
          assetSize: null,
          assetStorageProvider: null,
          assetObjectKey: null,
          assetUploadStatus: null,
          assetColorPalette: [],
          assetContrastRatio: null,
          assetContrastPass: null
        }

        if (req.file && verifiedImageInfo) {
          visualResult = await auditVisualAsset(req.file.path, profile, {
            originalName: path.basename(req.file.originalname),
            mimeType: req.file.mimetype,
            size: req.file.size,
            verifiedFormat: verifiedImageInfo.format
          })

          if (visualResult?.findings) {
            combinedFindings = [...combinedFindings, ...visualResult.findings]
          }

          const activeStorage = getStorageService()
          const targetKey = activeStorage.generateObjectKey({
            brandProfileId: profile._id,
            originalName: req.file.originalname
          })
          uploadedObject = await activeStorage.uploadFile({
            key: targetKey,
            filePath: req.file.path,
            contentType: req.file.mimetype,
            metadata: {
              brandProfileId: String(profile._id),
              verifiedFormat: verifiedImageInfo.format
            }
          })

          assetMetadata = {
            assetUrl: null,
            assetFilename: path.basename(uploadedObject.key),
            assetOriginalName: path.basename(req.file.originalname),
            assetMimeType: req.file.mimetype,
            assetSize: uploadedObject.size ?? req.file.size,
            assetStorageProvider: uploadedObject.provider,
            assetObjectKey: uploadedObject.key,
            assetUploadStatus: 'ready',
            assetColorPalette: visualResult?.extractedPalette || [],
            assetContrastRatio: visualResult?.contrast?.ratio ?? null,
            assetContrastPass: visualResult?.contrast?.passes ?? null
          }
        }

        const criticalCount = combinedFindings.filter((f) => f.severityType === 'critical').length
        const warningCount = combinedFindings.filter((f) => f.severityType === 'warning').length
        const passedCount = combinedFindings.filter((f) => f.severityType === 'passed').length

        let status = 'Approved'
        let statusType = 'passed'
        if (criticalCount > 0) {
          status = 'Issues Found'
          statusType = 'critical'
        } else if (warningCount > 0) {
          status = 'Pending Review'
          statusType = 'warning'
        }

        const readabilityMerged = {
          readingEaseScore: nlpMetrics?.readingEaseScore ?? deterministicResults.readabilityMetrics.readingEaseScore,
          readabilityLabel: deterministicResults.readabilityMetrics.readabilityLabel,
          wordCount: nlpMetrics?.wordCount ?? deterministicResults.readabilityMetrics.wordCount,
          sentenceCount: nlpMetrics?.sentenceCount ?? deterministicResults.readabilityMetrics.sentenceCount,
          shannonEntropy: nlpMetrics?.shannonEntropy ?? 4.2,
          typeTokenRatio: nlpMetrics?.typeTokenRatio ?? 0.75,
          fleschKincaidGrade: nlpMetrics?.fleschKincaidGrade ?? 8.5
        }

        createdCheck = await ContentCheck.create({
          title,
          channel,
          brandProfileId: profile._id,
          brandProfileName: profile.name,
          submittedBy: req.user.name,
          status,
          statusType,
          criticalCount,
          warningCount,
          passedCount,
          draftText,
          governanceScore: deterministicResults.governanceScore || 90,
          categoryScores: deterministicResults.categoryScores,
          evidence: deterministicResults.evidence,
          visualAssets: [],
          readabilityMetrics: readabilityMerged,
          mlInsights,
          visualAnalytics,
          ...assetMetadata
        })

        if (assetMetadata.assetFilename) {
          createdCheck.assetUrl = `/api/checks/${createdCheck._id}/asset`
          if (typeof createdCheck.save === 'function') {
            await createdCheck.save()
          }
        }

        const findingsWithCheckId = combinedFindings.map((f) => ({
          ...f,
          checkId: createdCheck._id
        }))
        const savedFindings = await Finding.insertMany(findingsWithCheckId)

        res.status(201).json({
          success: true,
          data: {
            check: createdCheck,
            findings: savedFindings,
            mlInsights,
            visualAnalytics,
            nlpMetrics,
            visualAnalysis: visualResult
          }
        })
      } catch (error) {
        if (createdCheck?._id && typeof ContentCheck.findByIdAndDelete === 'function') {
          try {
            await ContentCheck.findByIdAndDelete(createdCheck._id)
          } catch (dbRollbackErr) {
            console.error('[Inkloom Storage] Failed to roll back partial ContentCheck record after error:', {
              checkId: String(createdCheck._id),
              error: redactStorageErrorMessage(dbRollbackErr)
            })
          }
        }

        if (uploadedObject?.key) {
          try {
            await getStorageService().deleteObject({
              key: uploadedObject.key,
              provider: uploadedObject.provider
            })
            console.warn('[Inkloom Storage] Compensating object deletion succeeded after database persistence failure:', {
              provider: uploadedObject.provider,
              key: uploadedObject.key
            })
          } catch (compensateErr) {
            console.error('[Inkloom Storage] RECONCILIATION_REQUIRED: compensating deletion failed after database error:', {
              provider: uploadedObject.provider,
              key: uploadedObject.key,
              error: redactStorageErrorMessage(compensateErr)
            })
          }
        }
        next(error)
      } finally {
        await cleanupTempFile(uploadedPath)
      }
    }
  )

  // GET /api/checks/:id - Brand-scoped single check detail
  router.get(
    '/:id',
    authMiddleware,
    readLim,
    authorize(PERMISSIONS.CHECK_READ),
    dbReadyMiddleware,
    validateObjectIdParam('id'),
    async (req, res, next) => {
      try {
        const check = await ContentCheck.findById(req.params.id)
        if (!check) {
          return res.status(404).json({ success: false, error: 'Content check not found' })
        }
        if (!isBrandAuthorized(req.user, check.brandProfileId)) {
          return res.status(403).json({ success: false, error: 'Forbidden: access denied for this brand check.' })
        }
        const findings = await Finding.find({ checkId: check._id })
        res.status(200).json({ success: true, data: { check, findings } })
      } catch (error) {
        next(error)
      }
    }
  )

  // GET /api/checks/:id/asset - Authenticated & brand-scoped uploaded visual asset retrieval
  router.get(
    '/:id/asset',
    authMiddleware,
    readLim,
    authorize(PERMISSIONS.CHECK_READ),
    dbReadyMiddleware,
    validateObjectIdParam('id'),
    async (req, res, next) => {
      try {
        const check = await ContentCheck.findById(req.params.id)
        if (!check) {
          return res.status(404).json({ success: false, error: 'Content check not found' })
        }

        if (!isBrandAuthorized(req.user, check.brandProfileId)) {
          return res.status(403).json({ success: false, error: 'Forbidden: access denied for this brand asset.' })
        }

        if (check.assetUploadStatus === 'deleted') {
          return res.status(404).json({ success: false, error: 'No visual asset is attached to this check.' })
        }

        const targetProvider = check.assetStorageProvider || 'local'
        const targetKey =
          check.assetObjectKey ||
          check.assetFilename ||
          (check.assetUrl?.startsWith('/uploads/') ? path.basename(check.assetUrl) : null)

        if (!targetKey) {
          return res.status(404).json({ success: false, error: 'No visual asset is attached to this check.' })
        }

        const ext = path.extname(targetKey).toLowerCase()
        const mimeList = ALLOWED_IMAGE_MIME_BY_EXT[ext]
        if (!mimeList) {
          return res.status(400).json({ success: false, error: 'Unsupported stored asset extension.' })
        }

        const activeStorage = getStorageService()
        activeStorage.validateKey(targetKey, targetProvider)
        const { stream, contentLength } = await activeStorage.getObjectStream({
          key: targetKey,
          provider: targetProvider
        })

        res.setHeader('Content-Type', check.assetMimeType || mimeList[0])
        res.setHeader('Content-Security-Policy', "default-src 'none'")
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.setHeader('Cache-Control', 'private, no-store')
        if (typeof contentLength === 'number' && Number.isFinite(contentLength) && contentLength >= 0) {
          res.setHeader('Content-Length', String(contentLength))
        }

        stream.on('error', (streamErr) => {
          if (!res.headersSent) {
            return next(streamErr)
          }
          res.destroy(streamErr)
        })

        return stream.pipe(res)
      } catch (error) {
        if (error?.code === 'STORAGE_OBJECT_NOT_FOUND' || error?.status === 404) {
          return res.status(404).json({
            success: false,
            error: error.message || 'Visual asset is unavailable.'
          })
        }
        next(error)
      }
    }
  )

  // DELETE /api/checks/:id/asset - Authenticated & brand-scoped asset deletion with safe DB update ordering
  router.delete(
    '/:id/asset',
    authMiddleware,
    writeLim,
    authorize(PERMISSIONS.CHECK_DELETE),
    dbReadyMiddleware,
    validateObjectIdParam('id'),
    async (req, res, next) => {
      let objectDeleted = false
      let targetProvider = null
      let targetKey = null
      try {
        const check = await ContentCheck.findById(req.params.id)
        if (!check) {
          return res.status(404).json({ success: false, error: 'Content check not found' })
        }

        if (!isBrandAuthorized(req.user, check.brandProfileId)) {
          return res.status(403).json({ success: false, error: 'Forbidden: access denied for this brand asset.' })
        }

        targetProvider = check.assetStorageProvider || 'local'
        targetKey =
          check.assetObjectKey ||
          check.assetFilename ||
          (check.assetUrl?.startsWith('/uploads/') ? path.basename(check.assetUrl) : null)

        if (!targetKey || check.assetUploadStatus === 'deleted') {
          return res.status(404).json({ success: false, error: 'No visual asset is attached to this check.' })
        }

        const activeStorage = getStorageService()
        activeStorage.validateKey(targetKey, targetProvider)
        await activeStorage.deleteObject({ key: targetKey, provider: targetProvider })
        objectDeleted = true

        const clearedFields = {
          assetUrl: null,
          assetFilename: null,
          assetOriginalName: null,
          assetMimeType: null,
          assetSize: null,
          assetStorageProvider: null,
          assetObjectKey: null,
          assetUploadStatus: 'deleted',
          assetColorPalette: [],
          assetContrastRatio: null,
          assetContrastPass: null
        }

        if (typeof ContentCheck.findByIdAndUpdate === 'function') {
          await ContentCheck.findByIdAndUpdate(req.params.id, { $set: clearedFields }, { new: true })
        } else {
          Object.assign(check, clearedFields)
          if (typeof check.save === 'function') {
            await check.save()
          }
        }

        return res.status(200).json({
          success: true,
          message: 'Visual asset removed cleanly.',
          data: {
            checkId: String(check._id),
            deleted: true,
            provider: targetProvider
          }
        })
      } catch (error) {
        if (objectDeleted) {
          console.error('[Inkloom Storage] RECONCILIATION_REQUIRED: storage object deleted but ContentCheck metadata update failed:', {
            checkId: req.params.id,
            provider: targetProvider,
            key: targetKey,
            error: redactStorageErrorMessage(error)
          })
        }
        next(error)
      }
    }
  )

  return router
}

export default createCheckRouter()
