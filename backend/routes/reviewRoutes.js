import express from 'express'
import { ReviewDecision } from '../models/ReviewDecision.js'
import { ContentCheck } from '../models/ContentCheck.js'
import { triggerApprovalWebhooks } from '../services/webhookService.js'
import { PERMISSIONS, ROLES, toReviewerRoleEnum } from '../constants/roles.js'
import {
  authenticate,
  authorize,
  isBrandAuthorized,
  applyBrandScopeFilter
} from '../middleware/auth.js'
import { requireDbReady } from '../middleware/dbReady.js'
import {
  validateReviewPayload,
  parsePaginationParams,
  applyPaginatedQuery
} from '../middleware/validate.js'

export function createReviewRouter({ rateLimiters, dbReadyMiddleware = requireDbReady, authMiddleware = authenticate } = {}) {
  const router = express.Router()
  const readLim = rateLimiters?.readLimiter || ((_req, _res, next) => next())
  const writeLim = rateLimiters?.writeLimiter || ((_req, _res, next) => next())

  // GET /api/reviews - Paginated review decisions scoped at DB query level to authorized brands
  router.get(
    '/',
    authMiddleware,
    readLim,
    authorize(PERMISSIONS.REVIEW_READ),
    dbReadyMiddleware,
    async (req, res, next) => {
      try {
        const pagination = parsePaginationParams(req, { defaultLimit: 25, maxLimit: 100 })
        if (pagination.error) {
          return res.status(400).json({ success: false, error: pagination.error })
        }

        let reviewFilter = {}
        if (req.user.role !== ROLES.ADMIN) {
          const checkScopeQuery = applyBrandScopeFilter(req.user, {})
          const checkFind = ContentCheck.find(checkScopeQuery)
          const scopedChecks = typeof checkFind?.select === 'function'
            ? await checkFind.select('_id')
            : await checkFind
          const authorizedCheckIds = Array.isArray(scopedChecks) ? scopedChecks.map((c) => c._id) : []

          reviewFilter = {
            $or: [
              { brandProfileId: { $in: req.user.brandIds } },
              { checkId: { $in: authorizedCheckIds } }
            ]
          }
        }

        const baseQuery = ReviewDecision.find(reviewFilter)
        const populated = typeof baseQuery?.populate === 'function'
          ? baseQuery.populate('checkId', 'title channel brandProfileId brandProfileName status')
          : baseQuery
        const sorted = typeof populated?.sort === 'function'
          ? populated.sort({ decidedAt: -1, _id: -1 })
          : populated

        const reviews = await applyPaginatedQuery(sorted, pagination)
        const total = typeof ReviewDecision.countDocuments === 'function'
          ? await ReviewDecision.countDocuments(reviewFilter)
          : reviews.length

        res.status(200).json({
          success: true,
          count: reviews.length,
          pagination: {
            page: pagination.page,
            limit: pagination.limit,
            total,
            totalPages: Math.max(1, Math.ceil(total / pagination.limit))
          },
          data: reviews
        })
      } catch (error) {
        next(error)
      }
    }
  )

  // POST /api/reviews - Record authorized human reviewer decision & trigger approval webhooks
  router.post(
    '/',
    authMiddleware,
    writeLim,
    authorize(PERMISSIONS.REVIEW_DECIDE),
    dbReadyMiddleware,
    validateReviewPayload,
    async (req, res, next) => {
      try {
        const { checkId, decision, reviewerNotes } = req.validatedBody

        const check = await ContentCheck.findById(checkId)
        if (!check) {
          return res.status(404).json({ success: false, error: 'Content check not found' })
        }

        if (!isBrandAuthorized(req.user, check.brandProfileId)) {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: you are not authorized to review content for this brand.'
          })
        }

        // Identity and role are derived strictly from verified JWT claims
        const verifiedReviewerName = req.user.name
        const verifiedReviewerRole = toReviewerRoleEnum(req.user.role)

        // STRICT HUMAN GATE: Webhooks dispatch ONLY on explicit Approved decision
        let webhookResults = null
        if (decision === 'Approved') {
          webhookResults = await triggerApprovalWebhooks({
            check,
            decision,
            reviewerName: verifiedReviewerName,
            reviewerNotes
          })
        }

        const newDecision = await ReviewDecision.create({
          brandProfileId: check.brandProfileId,
          checkId,
          decision,
          reviewerName: verifiedReviewerName,
          reviewerRole: verifiedReviewerRole,
          reviewerNotes
        })

        let newStatus = 'Pending Review'
        let newStatusType = 'warning'
        if (decision === 'Approved') {
          newStatus = 'Approved'
          newStatusType = 'passed'
        } else if (decision === 'Changes Requested') {
          newStatus = 'Changes Requested'
          newStatusType = 'critical'
        } else if (decision === 'Dismissed') {
          newStatus = 'Dismissed'
          newStatusType = 'warning'
        }

        check.status = newStatus
        check.statusType = newStatusType
        await check.save()

        res.status(201).json({
          success: true,
          message: `Content check marked as ${decision}`,
          data: newDecision,
          webhookResults
        })
      } catch (error) {
        next(error)
      }
    }
  )

  return router
}

export default createReviewRouter()
