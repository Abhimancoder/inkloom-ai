import express from 'express'
import { ApprovedCopy } from '../models/ApprovedCopy.js'
import { BrandProfile } from '../models/BrandProfile.js'
import { PERMISSIONS, ROLES } from '../constants/roles.js'
import {
  authenticate,
  authorize,
  isBrandAuthorized,
  requireBrandAccess,
  applyBrandScopeFilter
} from '../middleware/auth.js'
import { requireDbReady } from '../middleware/dbReady.js'
import {
  validateObjectIdParam,
  validateQueryBrandProfileId,
  validateApprovedCopyPayload,
  parsePaginationParams,
  applyPaginatedQuery
} from '../middleware/validate.js'

export function createApprovedCopyRouter({ rateLimiters, dbReadyMiddleware = requireDbReady, authMiddleware = authenticate } = {}) {
  const router = express.Router()
  const readLim = rateLimiters?.readLimiter || ((_req, _res, next) => next())
  const writeLim = rateLimiters?.writeLimiter || ((_req, _res, next) => next())

  // GET /api/approved-copy - Brand-isolated paginated approved copy corpus
  router.get(
    '/',
    authMiddleware,
    readLim,
    authorize(PERMISSIONS.COPY_READ),
    dbReadyMiddleware,
    validateQueryBrandProfileId,
    requireBrandAccess((req) => req.query?.brandProfileId, { required: false }),
    async (req, res, next) => {
      try {
        const pagination = parsePaginationParams(req, { defaultLimit: 50, maxLimit: 100 })
        if (pagination.error) {
          return res.status(400).json({ success: false, error: pagination.error })
        }

        const baseQuery = { isApproved: true }
        if (req.query?.brandProfileId) {
          baseQuery.brandProfileId = req.query.brandProfileId
        }
        const scopedQuery = applyBrandScopeFilter(req.user, baseQuery)
        const query = ApprovedCopy.find(scopedQuery).sort({ createdAt: -1, _id: -1 })
        const records = await applyPaginatedQuery(query, pagination)
        const total = typeof ApprovedCopy.countDocuments === 'function'
          ? await ApprovedCopy.countDocuments(scopedQuery)
          : records.length

        res.status(200).json({
          success: true,
          count: records.length,
          pagination: {
            page: pagination.page,
            limit: pagination.limit,
            total,
            totalPages: Math.max(1, Math.ceil(total / pagination.limit))
          },
          data: records
        })
      } catch (error) {
        next(error)
      }
    }
  )

  // POST /api/approved-copy - Add verified brand copy within authorized brand scope
  router.post(
    '/',
    authMiddleware,
    writeLim,
    authorize(PERMISSIONS.COPY_MANAGE),
    dbReadyMiddleware,
    validateApprovedCopyPayload,
    requireBrandAccess((req) => req.validatedBody.brandProfileId, { required: false }),
    async (req, res, next) => {
      try {
        const { title, brandProfileId, channel, contentType, approvedText, tags, performanceNotes } = req.validatedBody

        let profile = null
        if (brandProfileId) {
          profile = await BrandProfile.findById(brandProfileId)
        } else if (req.user.role === ROLES.ADMIN) {
          profile = await BrandProfile.findOne()
        } else if (req.user.brandIds.length > 0) {
          profile = await BrandProfile.findById(req.user.brandIds[0])
        }

        if (!profile) {
          return res.status(404).json({ success: false, error: 'Target brand profile not found' })
        }
        if (!isBrandAuthorized(req.user, profile._id)) {
          return res.status(403).json({ success: false, error: 'Forbidden: access denied for this brand profile.' })
        }

        const newRecord = await ApprovedCopy.create({
          title,
          brandProfileId: profile._id,
          brandProfileName: profile.name,
          channel,
          contentType,
          approvedText,
          tags,
          performanceNotes,
          isApproved: true,
          approvedBy: req.user.name
        })

        res.status(201).json({ success: true, data: newRecord })
      } catch (error) {
        next(error)
      }
    }
  )

  // DELETE /api/approved-copy/:id - Delete only after verifying brand ownership
  router.delete(
    '/:id',
    authMiddleware,
    writeLim,
    authorize(PERMISSIONS.COPY_MANAGE),
    dbReadyMiddleware,
    validateObjectIdParam('id'),
    async (req, res, next) => {
      try {
        const existing = await ApprovedCopy.findById(req.params.id)
        if (!existing) {
          return res.status(404).json({ success: false, error: 'Record not found' })
        }

        if (!isBrandAuthorized(req.user, existing.brandProfileId)) {
          return res.status(403).json({ success: false, error: 'Forbidden: cannot delete another brand record.' })
        }

        await ApprovedCopy.findByIdAndDelete(req.params.id)
        res.status(200).json({ success: true, message: 'Approved copy deleted successfully' })
      } catch (error) {
        next(error)
      }
    }
  )

  return router
}

export default createApprovedCopyRouter()
