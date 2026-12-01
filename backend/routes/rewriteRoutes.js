import express from 'express'
import { BrandProfile } from '../models/BrandProfile.js'
import { generateContextualRewrite } from '../services/ragRewriteService.js'
import { PERMISSIONS, ROLES } from '../constants/roles.js'
import {
  authenticate,
  authorize,
  isBrandAuthorized,
  requireBrandAccess
} from '../middleware/auth.js'
import { requireDbReady } from '../middleware/dbReady.js'
import { validateRewritePayload } from '../middleware/validate.js'

export function createRewriteRouter({ rateLimiters, dbReadyMiddleware = requireDbReady, authMiddleware = authenticate } = {}) {
  const router = express.Router()
  const rewriteLim = rateLimiters?.rewriteLimiter || ((_req, _res, next) => next())

  // POST /api/rewrites/generate - Brand-isolated RAG retrieval & contextual rewrite
  router.post(
    '/generate',
    authMiddleware,
    rewriteLim,
    authorize(PERMISSIONS.REWRITE_GENERATE),
    dbReadyMiddleware,
    validateRewritePayload,
    requireBrandAccess((req) => req.validatedBody.brandProfileId, { required: false }),
    async (req, res, next) => {
      try {
        const { originalSentence, brandProfileId, matchedRule, explanation, userInstruction } = req.validatedBody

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

        if (profile && !isBrandAuthorized(req.user, profile._id)) {
          return res.status(403).json({ success: false, error: 'Forbidden: brand access denied.' })
        }

        const rewriteResult = await generateContextualRewrite({
          originalSentence,
          brandProfile: profile,
          matchedRule,
          explanation,
          userInstruction
        })

        res.status(200).json({ success: true, data: rewriteResult })
      } catch (error) {
        next(error)
      }
    }
  )

  return router
}

export default createRewriteRouter()
