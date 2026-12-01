import express from 'express'
import axios from 'axios'
import { ContentCheck } from '../models/ContentCheck.js'
import { Finding } from '../models/Finding.js'
import { ReviewDecision } from '../models/ReviewDecision.js'
import { PERMISSIONS, ROLES } from '../constants/roles.js'
import {
  authenticate,
  authorize,
  isBrandAuthorized,
  applyBrandScopeFilter
} from '../middleware/auth.js'
import { requireDbReady } from '../middleware/dbReady.js'
import { validateObjectIdParam } from '../middleware/validate.js'

export function createReportRouter({ rateLimiters, dbReadyMiddleware = requireDbReady, authMiddleware = authenticate } = {}) {
  const router = express.Router()
  const readLim = rateLimiters?.readLimiter || ((_req, _res, next) => next())

  router.get(
    '/charts',
    authMiddleware,
    readLim,
    authorize(PERMISSIONS.REPORT_READ),
    dbReadyMiddleware,
    async (req, res) => {
      if (process.env.PYTHON_ML_URL || process.env.NODE_ENV !== 'production') {
        const mlBase = process.env.PYTHON_ML_URL || 'http://localhost:8000'
        const mlHeaders = process.env.INTERNAL_ML_SECRET
          ? { 'X-Internal-Secret': process.env.INTERNAL_ML_SECRET }
          : {}
        try {
          const mlChartsResponse = await axios.get(`${mlBase.replace(/\/+$/, '')}/visualize/charts`, {
            timeout: 3000,
            headers: mlHeaders
          })
          return res.status(200).json({ success: true, data: mlChartsResponse.data })
        } catch {
          // Optional ML service offline
        }
      }

      return res.status(200).json({
        success: true,
        data: {
          trendChart: null,
          violationDonutChart: null,
          channelMetrics: [],
          fallback: true
        }
      })
    }
  )

  router.get(
    '/summary',
    authMiddleware,
    readLim,
    authorize(PERMISSIONS.REPORT_READ),
    dbReadyMiddleware,
    async (req, res, next) => {
      try {
        const checkFilter = applyBrandScopeFilter(req.user, {})
        const scopedChecks = await ContentCheck.find(checkFilter).select('_id status')
        const checkIds = scopedChecks.map((c) => c._id)

        const totalChecks = scopedChecks.length
        const approvedChecks = scopedChecks.filter((c) => c.status === 'Approved').length
        const pendingChecks = scopedChecks.filter((c) => ['Pending Review', 'Issues Found'].includes(c.status)).length

        const findingBase = req.user.role === ROLES.ADMIN ? {} : { checkId: { $in: checkIds } }
        const [totalFindings, criticalFindings, warningFindings, passedFindings] = await Promise.all([
          Finding.countDocuments(findingBase),
          Finding.countDocuments({ ...findingBase, severityType: 'critical' }),
          Finding.countDocuments({ ...findingBase, severityType: 'warning' }),
          Finding.countDocuments({ ...findingBase, severityType: 'passed' })
        ])

        res.status(200).json({
          success: true,
          data: {
            summary: {
              totalAudits: totalChecks,
              approvedCount: approvedChecks,
              pendingCount: pendingChecks,
              complianceRate: totalChecks > 0 ? Math.round((approvedChecks / totalChecks) * 100) : 0
            },
            findingsBreakdown: {
              total: totalFindings,
              critical: criticalFindings,
              warning: warningFindings,
              passed: passedFindings
            }
          }
        })
      } catch (error) {
        next(error)
      }
    }
  )

  router.get(
    '/:checkId',
    authMiddleware,
    readLim,
    authorize(PERMISSIONS.REPORT_READ),
    dbReadyMiddleware,
    validateObjectIdParam('checkId'),
    async (req, res, next) => {
      try {
        const check = await ContentCheck.findById(req.params.checkId)
        if (!check) {
          return res.status(404).json({ success: false, error: 'Check not found' })
        }

        if (!isBrandAuthorized(req.user, check.brandProfileId)) {
          return res.status(403).json({ success: false, error: 'Forbidden: access denied for this brand report.' })
        }

        const findings = await Finding.find({ checkId: check._id })
        const review = await ReviewDecision.findOne({ checkId: check._id }).sort({ decidedAt: -1 })

        res.status(200).json({
          success: true,
          data: {
            reportId: `RPT-${check._id.toString().substring(18).toUpperCase()}`,
            generatedAt: new Date().toISOString(),
            title: check.title,
            brandProfile: check.brandProfileName,
            channel: check.channel,
            governanceScore: check.governanceScore || 90,
            status: check.status,
            author: check.submittedBy,
            originalDraft: check.draftText,
            categoryScores: check.categoryScores,
            evidence: check.evidence,
            readabilityMetrics: check.readabilityMetrics,
            mlInsights: check.mlInsights,
            visualAnalytics: check.visualAnalytics,
            findings,
            reviewDecision: review
          }
        })
      } catch (error) {
        next(error)
      }
    }
  )

  return router
}

export default createReportRouter()
