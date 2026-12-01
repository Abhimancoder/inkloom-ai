import express from 'express'
import { MonitoringScan } from '../models/MonitoringScan.js'
import { BrandProfile } from '../models/BrandProfile.js'
import { Alert } from '../models/Alert.js'
import { PERMISSIONS, ROLES } from '../constants/roles.js'
import {
  authenticate,
  authorize,
  isBrandAuthorized,
  applyBrandScopeFilter
} from '../middleware/auth.js'
import { requireDbReady } from '../middleware/dbReady.js'
import { validateMonitoringPayload } from '../middleware/validate.js'
import { runDeterministicAudit } from '../services/auditService.js'

export function createMonitoringRouter({
  rateLimiters,
  dbReadyMiddleware = requireDbReady,
  authMiddleware = authenticate
} = {}) {
  const router = express.Router()
  const readLim = rateLimiters?.readLimiter || ((_req, _res, next) => next())
  const writeLim = rateLimiters?.writeLimiter || ((_req, _res, next) => next())

  router.get(
    '/stats',
    authMiddleware,
    readLim,
    authorize(PERMISSIONS.MONITORING_READ),
    dbReadyMiddleware,
    async (req, res, next) => {
      try {
        const scopedFilter = applyBrandScopeFilter(req.user, {})
        const totalScans = await MonitoringScan.countDocuments(scopedFilter)
        const auditedCount = await MonitoringScan.countDocuments({
          ...scopedFilter,
          status: { $in: ['Audit Complete', 'Issues Found', 'Compliant', 'Warning', 'Flagged Violation'] }
        })
        const issuesCount = await MonitoringScan.countDocuments({
          ...scopedFilter,
          status: { $in: ['Issues Found', 'Warning', 'Flagged Violation'] }
        })
        const compliantCount = await MonitoringScan.countDocuments({
          ...scopedFilter,
          status: { $in: ['Audit Complete', 'Compliant'] }
        })

        const approvalRate = auditedCount > 0 ? Math.round((compliantCount / auditedCount) * 100) : null

        res.status(200).json({
          success: true,
          data: {
            scansToday: totalScans,
            auditedScans: auditedCount,
            issuesDetected: issuesCount,
            approvalRate: approvalRate ?? 0,
            complianceScore: approvalRate,
            assetsMonitored: totalScans
          }
        })
      } catch (error) {
        next(error)
      }
    }
  )

  router.get(
    '/assets',
    authMiddleware,
    readLim,
    authorize(PERMISSIONS.MONITORING_READ),
    dbReadyMiddleware,
    async (req, res, next) => {
      try {
        const scopedFilter = applyBrandScopeFilter(req.user, {})
        const assets = await MonitoringScan.find(scopedFilter).sort({ lastScannedAt: -1 })
        res.status(200).json({ success: true, count: assets.length, data: assets })
      } catch (error) {
        next(error)
      }
    }
  )

  router.get(
    '/activity',
    authMiddleware,
    readLim,
    authorize(PERMISSIONS.MONITORING_READ),
    dbReadyMiddleware,
    async (req, res, next) => {
      try {
        const scopedFilter = applyBrandScopeFilter(req.user, {})
        const recentScans = await MonitoringScan.find(scopedFilter).sort({ lastScannedAt: -1 }).limit(10)
        const feed = recentScans.map((s) => ({
          id: s._id,
          brandProfileId: s.brandProfileId,
          title: `${s.channel}: ${s.assetName}`,
          timestamp: s.lastScannedAt,
          status: s.status,
          complianceScore: s.complianceScore,
          details: s.details
        }))
        res.status(200).json({ success: true, data: feed })
      } catch (error) {
        next(error)
      }
    }
  )

  router.post(
    '/trigger-scan',
    authMiddleware,
    writeLim,
    authorize(PERMISSIONS.MONITORING_TRIGGER),
    dbReadyMiddleware,
    validateMonitoringPayload,
    async (req, res, next) => {
      try {
        const { assetName, channel, urlOrIdentifier, brandProfileId, contentSnapshot } = req.validatedBody

        // Enforce strict brand resolution & authorization before creating scan/alert records
        if (req.user.role !== ROLES.ADMIN) {
          const requestedBrand = brandProfileId || req.user.brandIds[0]
          if (!requestedBrand || !isBrandAuthorized(req.user, requestedBrand)) {
            return res.status(403).json({
              success: false,
              error: 'Forbidden: access to the specified brand profile is denied.'
            })
          }
        }

        let profile = null
        if (brandProfileId) {
          profile = await BrandProfile.findById(brandProfileId)
        } else if (req.user.role === ROLES.ADMIN) {
          profile = await BrandProfile.findOne()
        } else if (req.user.brandIds.length > 0) {
          profile = await BrandProfile.findById(req.user.brandIds[0])
        }

        if (!profile) {
          return res.status(404).json({ success: false, error: 'Target brand profile not found.' })
        }

        if (!isBrandAuthorized(req.user, profile._id)) {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: access to the specified brand profile is denied.'
          })
        }

        // F-02: Compute real deterministic score ONLY when contentSnapshot is supplied; NEVER fabricate 100 / Compliant
        let complianceScore = null
        let issuesDetected = 0
        let status = urlOrIdentifier ? 'Scan Unavailable' : 'Pending Scan'
        let details = urlOrIdentifier
          ? 'External URL crawling is disabled; no compliance score was calculated. Provide contentSnapshot or run a Content Check for deterministic auditing.'
          : 'Monitoring entry queued without auditable text payload.'
        let audited = false

        if (contentSnapshot) {
          const auditResult = runDeterministicAudit(contentSnapshot, profile)
          complianceScore = auditResult.governanceScore
          issuesDetected = auditResult.criticalCount + auditResult.warningCount
          audited = true
          if (auditResult.criticalCount > 0) {
            status = 'Issues Found'
          } else if (auditResult.warningCount > 0) {
            status = 'Warning'
          } else {
            status = 'Audit Complete'
          }
          details = `Deterministic audit evaluated ${auditResult.readabilityMetrics.wordCount} words: ${auditResult.criticalCount} critical, ${auditResult.warningCount} warning, ${auditResult.passedCount} passed.`
        }

        const scan = await MonitoringScan.create({
          brandProfileId: profile._id,
          assetName,
          channel,
          urlOrIdentifier,
          brandProfileName: profile.name,
          complianceScore,
          issuesDetected,
          status,
          lastScannedAt: new Date(),
          details
        })

        await Alert.create({
          brandProfileId: profile._id,
          brandProfileName: profile.name,
          title: audited ? 'Monitoring Audit Completed' : 'Monitoring Scan Queued (Unverified)',
          message: audited
            ? `Audited "${scan.assetName}" (${scan.channel}) — Score: ${complianceScore}%, Issues: ${issuesDetected}.`
            : `Monitoring record created for "${scan.assetName}" (${scan.channel}) with status "${status}".`,
          type: issuesDetected > 0 ? 'warning' : 'info',
          channel: scan.channel
        })

        res.status(201).json({ success: true, audited, data: scan })
      } catch (error) {
        next(error)
      }
    }
  )

  return router
}

export default createMonitoringRouter()
