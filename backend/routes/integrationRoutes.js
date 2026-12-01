import express from 'express'
import { IntegrationConfig } from '../models/IntegrationConfig.js'
import { WebhookEvent } from '../models/WebhookEvent.js'
import { ensureDefaultIntegrationConfigs } from '../services/webhookService.js'
import { validateOutboundWebhookUrl } from '../utils/ssrfGuard.js'
import { PERMISSIONS, ROLES } from '../constants/roles.js'
import {
  authenticate,
  authorize,
  isBrandAuthorized,
  applyBrandScopeFilter
} from '../middleware/auth.js'
import { requireDbReady } from '../middleware/dbReady.js'
import {
  validateIntegrationPayload,
  validateQueryBrandProfileId
} from '../middleware/validate.js'

function resolveScopedBrandId(user, requestedBrandId) {
  if (requestedBrandId === null) {
    if (user.role !== ROLES.ADMIN) {
      return { error: 'Forbidden: only administrators may modify global integration settings.' }
    }
    return { brandProfileId: null }
  }

  if (requestedBrandId) {
    if (!isBrandAuthorized(user, requestedBrandId)) {
      return { error: 'Forbidden: access to the specified brand integration settings is denied.' }
    }
    return { brandProfileId: requestedBrandId }
  }

  if (user.role === ROLES.ADMIN) {
    return { brandProfileId: null }
  }

  if (!user.brandIds || user.brandIds.length === 0) {
    return { error: 'Forbidden: no authorized brand profile is assigned to your account.' }
  }

  return { brandProfileId: user.brandIds[0] }
}

export function createIntegrationRouter({
  rateLimiters,
  dbReadyMiddleware = requireDbReady,
  validateWebhookUrl = validateOutboundWebhookUrl,
  env = process.env,
  authMiddleware = authenticate
} = {}) {
  const router = express.Router()
  const readLim = rateLimiters?.readLimiter || ((_req, _res, next) => next())
  const intLim = rateLimiters?.integrationLimiter || ((_req, _res, next) => next())

  // GET /api/integrations - List brand-scoped sanitized connector configs (never returns raw secret URLs)
  router.get(
    '/',
    authMiddleware,
    readLim,
    authorize(PERMISSIONS.INTEGRATION_READ),
    dbReadyMiddleware,
    validateQueryBrandProfileId,
    async (req, res, next) => {
      try {
        const resolved = resolveScopedBrandId(req.user, req.query?.brandProfileId || undefined)
        if (resolved.error) {
          return res.status(403).json({ success: false, error: resolved.error })
        }

        await ensureDefaultIntegrationConfigs(resolved.brandProfileId)
        const configs = await IntegrationConfig.find({ brandProfileId: resolved.brandProfileId }).sort({ provider: 1 })

        const safeConfigs = configs.map((c) => ({
          brandProfileId: c.brandProfileId || null,
          provider: c.provider,
          displayName: c.displayName,
          enabled: c.enabled,
          mode: c.mode,
          status: c.status,
          targetChannelOrEndpoint: c.targetChannelOrEndpoint,
          publishAsDraftOnly: c.publishAsDraftOnly,
          lastDispatchedAt: c.lastDispatchedAt,
          lastStatusMessage: c.lastStatusMessage,
          hasWebhookUrl: Boolean(c.webhookUrl)
        }))

        res.status(200).json({ success: true, data: safeConfigs })
      } catch (error) {
        next(error)
      }
    }
  )

  // GET /api/integrations/events - Brand-scoped audit trail of webhook dispatch events
  router.get(
    '/events',
    authMiddleware,
    readLim,
    authorize(PERMISSIONS.INTEGRATION_READ),
    dbReadyMiddleware,
    validateQueryBrandProfileId,
    async (req, res, next) => {
      try {
        const baseQuery = {}
        if (req.query?.brandProfileId) {
          if (!isBrandAuthorized(req.user, req.query.brandProfileId)) {
            return res.status(403).json({ success: false, error: 'Forbidden: access denied for this brand audit trail.' })
          }
          baseQuery.brandProfileId = req.query.brandProfileId
        }

        const scopedQuery = applyBrandScopeFilter(req.user, baseQuery)
        const events = await WebhookEvent.find(scopedQuery).sort({ dispatchedAt: -1 }).limit(20)
        res.status(200).json({ success: true, count: events.length, data: events })
      } catch (error) {
        next(error)
      }
    }
  )

  // PUT /api/integrations/:provider - Brand-scoped update with strict SSRF URL validation
  router.put(
    '/:provider',
    authMiddleware,
    intLim,
    authorize(PERMISSIONS.INTEGRATION_MANAGE),
    dbReadyMiddleware,
    validateIntegrationPayload,
    async (req, res, next) => {
      try {
        const { provider } = req.params
        const { enabled, mode, webhookUrl, targetChannelOrEndpoint, brandProfileId } = req.validatedBody

        const explicitBrand = Object.prototype.hasOwnProperty.call(req.body || {}, 'brandProfileId')
          ? brandProfileId
          : undefined

        const resolved = resolveScopedBrandId(req.user, explicitBrand)
        if (resolved.error) {
          return res.status(403).json({ success: false, error: resolved.error })
        }

        // Reject enabling live mode unless server-side credentials are present
        if (provider === 'hubspot' && mode === 'live' && !env.HUBSPOT_ACCESS_TOKEN) {
          return res.status(400).json({
            success: false,
            error: 'Cannot enable HubSpot live mode: HUBSPOT_ACCESS_TOKEN is not configured on the server.'
          })
        }
        if (provider === 'wordpress' && mode === 'live' && (!env.WORDPRESS_ENDPOINT || !env.WORDPRESS_USERNAME || !env.WORDPRESS_APP_PASSWORD)) {
          return res.status(400).json({
            success: false,
            error: 'Cannot enable WordPress live mode: WORDPRESS_ENDPOINT, WORDPRESS_USERNAME, or WORDPRESS_APP_PASSWORD missing.'
          })
        }

        const updateFields = {}
        if (typeof enabled === 'boolean') updateFields.enabled = enabled
        if (mode) {
          updateFields.mode = mode
          updateFields.status = mode === 'live' ? 'Connected' : 'Test Mode'
        }

        if (typeof webhookUrl === 'string') {
          if (webhookUrl.trim() === '') {
            updateFields.webhookUrl = ''
            updateFields.status = 'Test Mode'
            updateFields.mode = 'simulation'
          } else {
            const safeUrl = await validateWebhookUrl(webhookUrl, provider)
            updateFields.webhookUrl = safeUrl
            updateFields.status = 'Connected'
          }
        }

        if (targetChannelOrEndpoint) {
          updateFields.targetChannelOrEndpoint = targetChannelOrEndpoint
        }

        await ensureDefaultIntegrationConfigs(resolved.brandProfileId)
        const updated = await IntegrationConfig.findOneAndUpdate(
          { provider, brandProfileId: resolved.brandProfileId },
          { $set: updateFields },
          { new: true, runValidators: true }
        )

        if (!updated) {
          return res.status(404).json({ success: false, error: 'Integration provider not found' })
        }

        res.status(200).json({
          success: true,
          data: {
            brandProfileId: updated.brandProfileId || null,
            provider: updated.provider,
            displayName: updated.displayName,
            enabled: updated.enabled,
            mode: updated.mode,
            status: updated.status,
            targetChannelOrEndpoint: updated.targetChannelOrEndpoint,
            publishAsDraftOnly: updated.publishAsDraftOnly,
            hasWebhookUrl: Boolean(updated.webhookUrl)
          }
        })
      } catch (error) {
        next(error)
      }
    }
  )

  return router
}

export default createIntegrationRouter()
