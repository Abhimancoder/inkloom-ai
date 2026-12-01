import express from 'express'
import { Alert } from '../models/Alert.js'
import { PERMISSIONS } from '../constants/roles.js'
import {
  authenticate,
  authorize,
  isBrandAuthorized,
  applyBrandScopeFilter
} from '../middleware/auth.js'
import { requireDbReady } from '../middleware/dbReady.js'
import { validateObjectIdParam } from '../middleware/validate.js'

export function createAlertRouter({
  rateLimiters,
  dbReadyMiddleware = requireDbReady,
  authMiddleware = authenticate
} = {}) {
  const router = express.Router()
  const readLim = rateLimiters?.readLimiter || ((_req, _res, next) => next())
  const writeLim = rateLimiters?.writeLimiter || ((_req, _res, next) => next())

  router.get(
    '/',
    authMiddleware,
    readLim,
    authorize(PERMISSIONS.ALERT_READ),
    dbReadyMiddleware,
    async (req, res, next) => {
      try {
        const filter = applyBrandScopeFilter(req.user, {})
        const alerts = await Alert.find(filter).sort({ createdAt: -1 }).limit(20)
        res.status(200).json({ success: true, count: alerts.length, data: alerts })
      } catch (error) {
        next(error)
      }
    }
  )

  router.put(
    '/:id/read',
    authMiddleware,
    writeLim,
    authorize(PERMISSIONS.ALERT_UPDATE),
    dbReadyMiddleware,
    validateObjectIdParam('id'),
    async (req, res, next) => {
      try {
        const existing = await Alert.findById(req.params.id)
        if (!existing) {
          return res.status(404).json({ success: false, error: 'Alert not found' })
        }

        if (!isBrandAuthorized(req.user, existing.brandProfileId)) {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: access denied for this brand alert.'
          })
        }

        const updated = await Alert.findByIdAndUpdate(
          req.params.id,
          { $set: { read: true } },
          { new: true }
        )
        res.status(200).json({ success: true, data: updated || { ...existing, read: true } })
      } catch (error) {
        next(error)
      }
    }
  )

  return router
}

export default createAlertRouter()
