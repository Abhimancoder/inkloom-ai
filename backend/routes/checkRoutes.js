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

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const uploadsDir = path.join(__dirname, '../uploads')

if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true })
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, uploadsDir)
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

export function createCheckRouter({ rateLimiters, dbReadyMiddleware = requireDbReady, authMiddleware = authenticate } = {}) {
  const router = express.Router()
  const readLim = rateLimiters?.readLimiter || ((_req, _res, next) => next())
  const auditLim = rateLimiters?.auditLimiter || ((_req, _res, next) => next())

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
      try {
        // 1. Verify body fields after multipart parsing
        let validationFailed = false
        validateCheckPayload(req, {
          status: (code) => ({
            json: (payload) => {
              validationFailed = true
              cleanupTempFile(uploadedPath)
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
            await cleanupTempFile(uploadedPath)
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
            await cleanupTempFile(uploadedPath)
            return res.status(404).json({ success: false, error: 'Brand profile not found' })
          }
        } else if (req.user.role === ROLES.ADMIN) {
          profile = await BrandProfile.findOne()
        } else if (req.user.brandIds.length > 0) {
          profile = await BrandProfile.findById(req.user.brandIds[0])
        }

        if (!profile) {
          await cleanupTempFile(uploadedPath)
          return res.status(404).json({ success: false, error: 'No authorized brand profile found' })
        }

        if (!isBrandAuthorized(req.user, profile._id)) {
          await cleanupTempFile(uploadedPath)
          return res.status(403).json({
            success: false,
            error: 'Forbidden: access to the specified brand profile is denied.'
          })
        }

        // 4. Verify magic bytes & Sharp decoding for uploaded asset BEFORE auditing
        let verifiedImageInfo = null
        if (req.file) {
          ensureWithinDirectory(uploadsDir, req.file.path)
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

        // 6. Visual Asset Audit (Sharp verified + ColorThief + WCAG contrast)
        let visualResult = null
        let assetMetadata = {
          assetUrl: null,
          assetFilename: null,
          assetOriginalName: null,
          assetMimeType: null,
          assetSize: null,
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

          assetMetadata = {
            assetUrl: null,
            assetFilename: path.basename(req.file.path),
            assetOriginalName: path.basename(req.file.originalname),
            assetMimeType: req.file.mimetype,
            assetSize: req.file.size,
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

        const newCheck = await ContentCheck.create({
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
          newCheck.assetUrl = `/api/checks/${newCheck._id}/asset`
          if (typeof newCheck.save === 'function') {
            await newCheck.save()
          }
        }

        const findingsWithCheckId = combinedFindings.map((f) => ({
          ...f,
          checkId: newCheck._id
        }))
        const savedFindings = await Finding.insertMany(findingsWithCheckId)

        res.status(201).json({
          success: true,
          data: {
            check: newCheck,
            findings: savedFindings,
            mlInsights,
            visualAnalytics,
            nlpMetrics,
            visualAnalysis: visualResult
          }
        })
      } catch (error) {
        await cleanupTempFile(uploadedPath)
        next(error)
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

        const storedName = check.assetFilename || (check.assetUrl?.startsWith('/uploads/') ? path.basename(check.assetUrl) : null)
        if (!storedName) {
          return res.status(404).json({ success: false, error: 'No visual asset is attached to this check.' })
        }

        const safeFilename = path.basename(storedName)
        const safePath = ensureWithinDirectory(uploadsDir, path.join(uploadsDir, safeFilename))

        try {
          await fs.promises.access(safePath, fs.constants.R_OK)
        } catch {
          return res.status(404).json({
            success: false,
            error: 'Uploaded asset file is unavailable (ephemeral local container storage may have reset).'
          })
        }

        const ext = path.extname(safeFilename).toLowerCase()
        const mimeList = ALLOWED_IMAGE_MIME_BY_EXT[ext]
        if (!mimeList) {
          return res.status(400).json({ success: false, error: 'Unsupported stored asset extension.' })
        }

        res.setHeader('Content-Type', check.assetMimeType || mimeList[0])
        res.setHeader('Content-Security-Policy', "default-src 'none'")
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.setHeader('Cache-Control', 'private, no-store')
        return res.sendFile(safePath)
      } catch (error) {
        next(error)
      }
    }
  )

  return router
}

export default createCheckRouter()
