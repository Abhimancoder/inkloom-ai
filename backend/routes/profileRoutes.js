import express from 'express'
import { BrandProfile } from '../models/BrandProfile.js'
import { User } from '../models/User.js'
import { PERMISSIONS, ROLES } from '../constants/roles.js'
import {
  authenticate,
  authorize,
  requireBrandAccess,
  applyBrandScopeFilter
} from '../middleware/auth.js'
import { requireDbReady } from '../middleware/dbReady.js'
import {
  validateObjectIdParam,
  validateProfilePayload
} from '../middleware/validate.js'

export function createProfileRouter({
  rateLimiters,
  dbReadyMiddleware = requireDbReady,
  UserModel = User,
  authMiddleware = authenticate
} = {}) {
  const router = express.Router()
  const readLim = rateLimiters?.readLimiter || ((_req, _res, next) => next())
  const writeLim = rateLimiters?.writeLimiter || ((_req, _res, next) => next())

  // GET /api/profiles - List authorized brand profiles
  router.get(
    '/',
    authMiddleware,
    readLim,
    authorize(PERMISSIONS.PROFILE_READ),
    dbReadyMiddleware,
    async (req, res, next) => {
      try {
        const filter = applyBrandScopeFilter(req.user, {}, '_id')
        let profiles = await BrandProfile.find(filter).sort({ createdAt: -1 })

        // Auto-seed defaults ONLY when database is empty and caller is Admin
        if (profiles.length === 0 && req.user.role === ROLES.ADMIN) {
          const totalProfiles = await BrandProfile.countDocuments()
          if (totalProfiles === 0) {
            const defaultProfile = await BrandProfile.create({
              name: 'TechCorp Enterprise',
              industry: 'Enterprise Software & Cloud',
              status: 'Active',
              tone: 'Professional, authoritative, customer-focused, innovative',
              restrictedPhrases: ['cheap', 'guarantee', 'best in class', 'miracle', '100% bug-free', 'revolutionary'],
              requiredTerms: ['TechCorp Solutions', 'enterprise-grade', 'governance platform'],
              approvedClaims: [
                'Trusted by 500+ enterprises worldwide',
                'SOC-2 Type II and ISO 27001 compliant',
                'Reduces review turnaround time by up to 60%'
              ],
              visualGuidance: 'Use dark navy (#142B4A) for primary surfaces. Always pair logo with clear minimum spacing.'
            })

            const startupProfile = await BrandProfile.create({
              name: 'StartupXYZ',
              industry: 'Fintech & Payments',
              status: 'Draft',
              tone: 'Friendly, transparent, empowering, simple',
              restrictedPhrases: ['no risk', 'free money', 'get rich', 'foolproof'],
              requiredTerms: ['StartupXYZ Pay', 'bank-grade encryption'],
              approvedClaims: ['Over $50M in secure transactions processed'],
              visualGuidance: 'Minimalist white cards, clean typography.'
            })

            profiles = [defaultProfile, startupProfile]
          }
        }

        res.status(200).json({ success: true, data: profiles })
      } catch (error) {
        next(error)
      }
    }
  )

  // POST /api/profiles - Create a brand profile (strictly validated allowlist)
  router.post(
    '/',
    authMiddleware,
    writeLim,
    authorize(PERMISSIONS.PROFILE_CREATE),
    dbReadyMiddleware,
    validateProfilePayload(true),
    async (req, res, next) => {
      try {
        const newProfile = await BrandProfile.create(req.validatedBody)

        // Associate newly created brand with non-admin creator so subsequent reads/updates work immediately
        if (req.user.role !== ROLES.ADMIN && UserModel) {
          if (typeof UserModel.findByIdAndUpdate === 'function') {
            await UserModel.findByIdAndUpdate(req.user.id, { $addToSet: { brandIds: newProfile._id } })
          } else if (typeof UserModel.findById === 'function') {
            const creator = await UserModel.findById(req.user.id)
            if (creator && Array.isArray(creator.brandIds)) {
              const newIdStr = String(newProfile._id)
              if (!creator.brandIds.map((b) => String(b)).includes(newIdStr)) {
                creator.brandIds.push(newProfile._id)
                if (typeof creator.save === 'function') await creator.save()
              }
            }
          }
        }

        res.status(201).json({ success: true, data: newProfile })
      } catch (error) {
        next(error)
      }
    }
  )

  // PUT /api/profiles/:id - Update an existing brand profile (Protected against mass assignment & cross-brand IDOR)
  router.put(
    '/:id',
    authMiddleware,
    writeLim,
    authorize(PERMISSIONS.PROFILE_UPDATE),
    dbReadyMiddleware,
    validateObjectIdParam('id'),
    requireBrandAccess((req) => req.params.id),
    validateProfilePayload(false),
    async (req, res, next) => {
      try {
        const updated = await BrandProfile.findByIdAndUpdate(
          req.params.id,
          { $set: req.validatedBody },
          { new: true, runValidators: true }
        )

        if (!updated) {
          return res.status(404).json({ success: false, error: 'Profile not found' })
        }

        res.status(200).json({ success: true, data: updated })
      } catch (error) {
        next(error)
      }
    }
  )

  return router
}

export default createProfileRouter()
