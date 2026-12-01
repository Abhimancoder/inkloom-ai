import mongoose from 'mongoose'

/**
 * Centralized Request Input Validation & Mass-Assignment Protection.
 */

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

function validationError(res, message, details = null) {
  const payload = { success: false, error: message }
  if (details) payload.details = details
  return res.status(400).json(payload)
}

export function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val)
}

/**
 * Finds any property on input not present in allowedFields (including __proto__/constructor guards).
 */
export function findUnexpectedFields(obj, allowedFields) {
  if (!isPlainObject(obj)) return []
  const allowed = new Set(allowedFields)
  return Object.keys(obj).filter((k) => !allowed.has(k))
}

/**
 * Extracts ONLY explicitly allowlisted keys from input.
 */
export function pickAllowedFields(obj, allowedFields) {
  const result = {}
  if (!isPlainObject(obj)) return result
  for (const key of allowedFields) {
    if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined) {
      result[key] = obj[key]
    }
  }
  return result
}

function normalizeStringArray(arr, { maxItems = 100, maxItemLength = 200, fieldName = 'items' } = {}) {
  if (!Array.isArray(arr)) {
    throw new Error(`${fieldName} must be an array of strings`)
  }
  if (arr.length > maxItems) {
    throw new Error(`${fieldName} exceeds maximum allowed count (${maxItems})`)
  }
  return arr.map((item) => {
    if (typeof item !== 'string') {
      throw new Error(`${fieldName} must contain only strings`)
    }
    const clean = item.trim()
    if (clean.length > maxItemLength) {
      throw new Error(`${fieldName} entry exceeds ${maxItemLength} characters`)
    }
    return clean
  }).filter(Boolean)
}

/**
 * Validates that a route parameter is a valid MongoDB ObjectId.
 */
export function validateObjectIdParam(paramName = 'id') {
  return (req, res, next) => {
    const val = req.params?.[paramName]
    if (!val || !mongoose.isValidObjectId(val)) {
      return validationError(res, `Invalid ${paramName} identifier format`)
    }
    return next()
  }
}

/**
 * Validates optional brandProfileId query parameter.
 */
export function validateQueryBrandProfileId(req, res, next) {
  const { brandProfileId } = req.query || {}
  if (brandProfileId !== undefined && brandProfileId !== '') {
    if (typeof brandProfileId !== 'string' || !mongoose.isValidObjectId(brandProfileId)) {
      return validationError(res, 'Invalid brandProfileId query parameter')
    }
  }
  return next()
}

/**
 * Parses and bounds pagination query parameters (`page`, `limit`).
 */
export function parsePaginationParams(req, { defaultLimit = 25, maxLimit = 100 } = {}) {
  const rawPage = req.query?.page
  const rawLimit = req.query?.limit

  let page = 1
  if (rawPage !== undefined && rawPage !== '') {
    const parsedPage = Number(rawPage)
    if (!Number.isInteger(parsedPage) || parsedPage < 1 || parsedPage > 10000) {
      return { error: 'page query parameter must be an integer between 1 and 10000' }
    }
    page = parsedPage
  }

  let limit = defaultLimit
  if (rawLimit !== undefined && rawLimit !== '') {
    const parsedLimit = Number(rawLimit)
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > maxLimit) {
      return { error: `limit query parameter must be an integer between 1 and ${maxLimit}` }
    }
    limit = parsedLimit
  }

  return { page, limit, skip: (page - 1) * limit }
}

/**
 * Applies DB-level skip/limit on Mongoose queries with safe array slicing fallback for mocks.
 */
export async function applyPaginatedQuery(queryOrPromise, { skip = 0, limit = 25 } = {}) {
  if (queryOrPromise && typeof queryOrPromise.skip === 'function' && typeof queryOrPromise.limit === 'function') {
    return queryOrPromise.skip(skip).limit(limit)
  }
  const rows = await queryOrPromise
  return Array.isArray(rows) ? rows.slice(skip, skip + limit) : []
}

// ----------------------------------------------------------------
// BRAND PROFILES VALIDATION & MASS-ASSIGNMENT ALLOWLISTS
// ----------------------------------------------------------------
export const PROFILE_MUTABLE_FIELDS = Object.freeze([
  'name',
  'industry',
  'status',
  'tone',
  'restrictedPhrases',
  'requiredTerms',
  'approvedClaims',
  'visualGuidance',
  'brandColors',
  'typography',
  'logoGuidance',
  'imageryGuidelines',
  'approvedPalette',
  'primaryColor',
  'secondaryColor',
  'backgroundColor',
  'contrastTarget',
  'contrastLevel',
  'logoReferenceUrl',
  'clearSpaceRule'
])

export function validateProfilePayload(isCreate = false) {
  return (req, res, next) => {
    if (!isPlainObject(req.body)) {
      return validationError(res, 'Request body must be a JSON object')
    }

    const unexpected = findUnexpectedFields(req.body, PROFILE_MUTABLE_FIELDS)
    if (unexpected.length > 0) {
      return validationError(res, `Unexpected fields are not permitted: ${unexpected.join(', ')}`)
    }

    const safe = pickAllowedFields(req.body, PROFILE_MUTABLE_FIELDS)

    try {
      if (isCreate && (!safe.name || typeof safe.name !== 'string' || !safe.name.trim())) {
        return validationError(res, 'Brand profile name is required')
      }
      if (safe.name !== undefined) {
        if (typeof safe.name !== 'string' || safe.name.trim().length < 2 || safe.name.trim().length > 120) {
          return validationError(res, 'Brand profile name must be between 2 and 120 characters')
        }
        safe.name = safe.name.trim()
      }
      if (safe.industry !== undefined) {
        if (typeof safe.industry !== 'string' || safe.industry.trim().length > 120) {
          return validationError(res, 'Industry must be a string up to 120 characters')
        }
        safe.industry = safe.industry.trim()
      }
      if (safe.status !== undefined && !['Active', 'Draft', 'Archived'].includes(safe.status)) {
        return validationError(res, 'Status must be Active, Draft, or Archived')
      }
      if (safe.tone !== undefined) {
        if (typeof safe.tone !== 'string' || safe.tone.trim().length > 300) {
          return validationError(res, 'Tone must be a string up to 300 characters')
        }
        safe.tone = safe.tone.trim()
      }
      if (safe.visualGuidance !== undefined) {
        if (typeof safe.visualGuidance !== 'string' || safe.visualGuidance.trim().length > 1000) {
          return validationError(res, 'visualGuidance must be a string up to 1000 characters')
        }
        safe.visualGuidance = safe.visualGuidance.trim()
      }
      if (safe.restrictedPhrases !== undefined) {
        safe.restrictedPhrases = normalizeStringArray(safe.restrictedPhrases, { fieldName: 'restrictedPhrases' })
      }
      if (safe.requiredTerms !== undefined) {
        safe.requiredTerms = normalizeStringArray(safe.requiredTerms, { fieldName: 'requiredTerms' })
      }
      if (safe.approvedClaims !== undefined) {
        safe.approvedClaims = normalizeStringArray(safe.approvedClaims, { maxItemLength: 400, fieldName: 'approvedClaims' })
      }
      if (safe.approvedPalette !== undefined) {
        const pal = normalizeStringArray(safe.approvedPalette, { maxItems: 30, maxItemLength: 10, fieldName: 'approvedPalette' })
        if (pal.some((h) => !HEX_COLOR_RE.test(h))) {
          return validationError(res, 'approvedPalette entries must be valid HEX colors (e.g. #142B4A)')
        }
        safe.approvedPalette = pal.map((h) => h.toUpperCase())
      }
      if (safe.brandColors !== undefined) {
        if (!Array.isArray(safe.brandColors) || safe.brandColors.length > 30) {
          return validationError(res, 'brandColors must be an array of at most 30 entries')
        }
        safe.brandColors = safe.brandColors.map((entry) => {
          if (!isPlainObject(entry) || typeof entry.hex !== 'string' || !HEX_COLOR_RE.test(entry.hex.trim())) {
            throw new Error('Each brandColors item must contain a valid hex string')
          }
          return {
            name: typeof entry.name === 'string' ? entry.name.trim().slice(0, 60) : 'Primary',
            hex: entry.hex.trim().toUpperCase(),
            role: typeof entry.role === 'string' ? entry.role.trim().slice(0, 40) : 'Primary'
          }
        })
      }
      for (const colorKey of ['primaryColor', 'secondaryColor', 'backgroundColor']) {
        if (safe[colorKey] !== undefined) {
          if (typeof safe[colorKey] !== 'string' || !HEX_COLOR_RE.test(safe[colorKey].trim())) {
            return validationError(res, `${colorKey} must be a valid HEX color`)
          }
          safe[colorKey] = safe[colorKey].trim().toUpperCase()
        }
      }
      if (safe.contrastTarget !== undefined) {
        const ct = Number(safe.contrastTarget)
        if (!Number.isFinite(ct) || ct < 1 || ct > 21) {
          return validationError(res, 'contrastTarget must be a number between 1 and 21')
        }
        safe.contrastTarget = ct
      }
      if (safe.contrastLevel !== undefined && !['AA', 'AAA'].includes(safe.contrastLevel)) {
        return validationError(res, 'contrastLevel must be AA or AAA')
      }
      if (safe.clearSpaceRule !== undefined) {
        if (typeof safe.clearSpaceRule !== 'string' || safe.clearSpaceRule.trim().length > 200) {
          return validationError(res, 'clearSpaceRule must be a string up to 200 characters')
        }
        safe.clearSpaceRule = safe.clearSpaceRule.trim()
      }
      if (safe.logoReferenceUrl !== undefined) {
        if (typeof safe.logoReferenceUrl !== 'string' || safe.logoReferenceUrl.length > 500) {
          return validationError(res, 'logoReferenceUrl must be a string up to 500 characters')
        }
      }

      req.validatedBody = safe
      return next()
    } catch (err) {
      return validationError(res, err.message)
    }
  }
}

// ----------------------------------------------------------------
// CONTENT CHECK VALIDATION
// ----------------------------------------------------------------
const CHECK_ALLOWED_FIELDS = ['title', 'channel', 'brandProfileId', 'submittedBy', 'draftText']

export function validateCheckPayload(req, res, next) {
  const body = req.body || {}
  const unexpected = findUnexpectedFields(body, CHECK_ALLOWED_FIELDS)
  if (unexpected.length > 0) {
    return validationError(res, `Unexpected fields are not permitted: ${unexpected.join(', ')}`)
  }

  const { title, channel, brandProfileId, draftText } = body

  if (!draftText || typeof draftText !== 'string' || !draftText.trim()) {
    return validationError(res, 'Draft content text cannot be empty')
  }
  if (draftText.length > 25000) {
    return validationError(res, 'Draft content exceeds the 25,000 character maximum limit')
  }
  if (title !== undefined && (typeof title !== 'string' || title.trim().length > 200)) {
    return validationError(res, 'Title must be a string up to 200 characters')
  }
  if (channel !== undefined && (typeof channel !== 'string' || channel.trim().length > 80)) {
    return validationError(res, 'Channel must be a string up to 80 characters')
  }
  if (brandProfileId !== undefined && brandProfileId !== '') {
    if (typeof brandProfileId !== 'string' || !mongoose.isValidObjectId(brandProfileId)) {
      return validationError(res, 'Invalid brandProfileId format')
    }
  }

  req.validatedBody = {
    title: typeof title === 'string' && title.trim() ? title.trim() : 'Untitled Content Check',
    channel: typeof channel === 'string' && channel.trim() ? channel.trim() : 'Email Marketing',
    brandProfileId: brandProfileId || undefined,
    draftText: draftText.trim()
  }
  return next()
}

// ----------------------------------------------------------------
// REVIEW DECISION VALIDATION
// ----------------------------------------------------------------
const REVIEW_ALLOWED_FIELDS = ['checkId', 'decision', 'reviewerName', 'reviewerRole', 'reviewerNotes']

export function validateReviewPayload(req, res, next) {
  if (!isPlainObject(req.body)) {
    return validationError(res, 'Request body must be a JSON object')
  }
  const unexpected = findUnexpectedFields(req.body, REVIEW_ALLOWED_FIELDS)
  if (unexpected.length > 0) {
    return validationError(res, `Unexpected fields are not permitted: ${unexpected.join(', ')}`)
  }

  const { checkId, decision, reviewerNotes } = req.body
  if (!checkId || typeof checkId !== 'string' || !mongoose.isValidObjectId(checkId)) {
    return validationError(res, 'Valid checkId (ObjectId) is required')
  }
  if (!['Approved', 'Changes Requested', 'Dismissed'].includes(decision)) {
    return validationError(res, 'decision must be Approved, Changes Requested, or Dismissed')
  }
  if (reviewerNotes !== undefined && (typeof reviewerNotes !== 'string' || reviewerNotes.length > 1000)) {
    return validationError(res, 'reviewerNotes must be a string up to 1000 characters')
  }

  req.validatedBody = {
    checkId,
    decision,
    reviewerNotes: typeof reviewerNotes === 'string' ? reviewerNotes.trim() : ''
  }
  return next()
}

// ----------------------------------------------------------------
// APPROVED COPY VALIDATION
// ----------------------------------------------------------------
const APPROVED_COPY_ALLOWED_FIELDS = ['title', 'brandProfileId', 'channel', 'contentType', 'approvedText', 'tags', 'performanceNotes']
const APPROVED_COPY_CHANNELS = ['Email Marketing', 'Social Media', 'Blog Post', 'Press Release', 'Ad Copy', 'Executive Speech', 'General', 'Newsletter', 'Website']
const APPROVED_COPY_TYPES = ['Headline', 'Body Copy', 'Value Proposition', 'Call to Action', 'Disclaimer']

export function validateApprovedCopyPayload(req, res, next) {
  if (!isPlainObject(req.body)) {
    return validationError(res, 'Request body must be a JSON object')
  }
  const unexpected = findUnexpectedFields(req.body, APPROVED_COPY_ALLOWED_FIELDS)
  if (unexpected.length > 0) {
    return validationError(res, `Unexpected fields are not permitted: ${unexpected.join(', ')}`)
  }

  const { title, brandProfileId, channel, contentType, approvedText, tags, performanceNotes } = req.body

  if (!title || typeof title !== 'string' || title.trim().length < 2 || title.trim().length > 160) {
    return validationError(res, 'Title is required (2-160 characters)')
  }
  if (!approvedText || typeof approvedText !== 'string' || approvedText.trim().length < 5 || approvedText.trim().length > 10000) {
    return validationError(res, 'approvedText is required (5-10,000 characters)')
  }
  if (brandProfileId !== undefined && brandProfileId !== '' && !mongoose.isValidObjectId(brandProfileId)) {
    return validationError(res, 'Invalid brandProfileId format')
  }
  if (channel !== undefined && !APPROVED_COPY_CHANNELS.includes(channel)) {
    return validationError(res, 'Invalid channel value')
  }
  if (contentType !== undefined && !APPROVED_COPY_TYPES.includes(contentType)) {
    return validationError(res, 'Invalid contentType value')
  }

  let cleanTags = []
  try {
    if (Array.isArray(tags)) {
      cleanTags = normalizeStringArray(tags, { maxItems: 20, maxItemLength: 40, fieldName: 'tags' })
    } else if (typeof tags === 'string' && tags.trim()) {
      cleanTags = normalizeStringArray(tags.split(','), { maxItems: 20, maxItemLength: 40, fieldName: 'tags' })
    }
  } catch (err) {
    return validationError(res, err.message)
  }

  if (performanceNotes !== undefined && (typeof performanceNotes !== 'string' || performanceNotes.length > 500)) {
    return validationError(res, 'performanceNotes must be a string up to 500 characters')
  }

  req.validatedBody = {
    title: title.trim(),
    brandProfileId: brandProfileId || undefined,
    channel: channel || 'General',
    contentType: contentType || 'Body Copy',
    approvedText: approvedText.trim(),
    tags: cleanTags,
    performanceNotes: typeof performanceNotes === 'string' && performanceNotes.trim() ? performanceNotes.trim() : 'Verified brand messaging'
  }
  return next()
}

// ----------------------------------------------------------------
// RAG REWRITE VALIDATION
// ----------------------------------------------------------------
const REWRITE_ALLOWED_FIELDS = ['originalSentence', 'brandProfileId', 'matchedRule', 'explanation', 'userInstruction']

export function validateRewritePayload(req, res, next) {
  if (!isPlainObject(req.body)) {
    return validationError(res, 'Request body must be a JSON object')
  }
  const unexpected = findUnexpectedFields(req.body, REWRITE_ALLOWED_FIELDS)
  if (unexpected.length > 0) {
    return validationError(res, `Unexpected fields are not permitted: ${unexpected.join(', ')}`)
  }

  const { originalSentence, brandProfileId, matchedRule, explanation, userInstruction } = req.body
  if (!originalSentence || typeof originalSentence !== 'string' || !originalSentence.trim()) {
    return validationError(res, 'Original sentence or excerpt is required for rewrite')
  }
  if (originalSentence.length > 10000) {
    return validationError(res, 'originalSentence exceeds 10,000 characters')
  }
  if (brandProfileId !== undefined && brandProfileId !== '' && !mongoose.isValidObjectId(brandProfileId)) {
    return validationError(res, 'Invalid brandProfileId format')
  }

  req.validatedBody = {
    originalSentence: originalSentence.trim(),
    brandProfileId: brandProfileId || undefined,
    matchedRule: typeof matchedRule === 'string' ? matchedRule.trim().slice(0, 300) : '',
    explanation: typeof explanation === 'string' ? explanation.trim().slice(0, 600) : '',
    userInstruction: typeof userInstruction === 'string' ? userInstruction.trim().slice(0, 500) : ''
  }
  return next()
}

// ----------------------------------------------------------------
// INTEGRATION CONFIG VALIDATION
// ----------------------------------------------------------------
const INTEGRATION_ALLOWED_FIELDS = ['enabled', 'mode', 'webhookUrl', 'targetChannelOrEndpoint', 'brandProfileId']
const ALLOWED_PROVIDERS = ['slack', 'hubspot', 'wordpress']

export function validateIntegrationPayload(req, res, next) {
  const { provider } = req.params
  if (!ALLOWED_PROVIDERS.includes(provider)) {
    return validationError(res, 'Unsupported integration provider. Must be slack, hubspot, or wordpress.')
  }
  if (!isPlainObject(req.body)) {
    return validationError(res, 'Request body must be a JSON object')
  }
  const unexpected = findUnexpectedFields(req.body, INTEGRATION_ALLOWED_FIELDS)
  if (unexpected.length > 0) {
    return validationError(res, `Unexpected fields are not permitted: ${unexpected.join(', ')}`)
  }

  const { enabled, mode, webhookUrl, targetChannelOrEndpoint, brandProfileId } = req.body
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    return validationError(res, 'enabled must be a boolean')
  }
  if (mode !== undefined && !['live', 'simulation'].includes(mode)) {
    return validationError(res, 'mode must be live or simulation')
  }
  if (webhookUrl !== undefined && typeof webhookUrl !== 'string') {
    return validationError(res, 'webhookUrl must be a string')
  }
  if (targetChannelOrEndpoint !== undefined && (typeof targetChannelOrEndpoint !== 'string' || targetChannelOrEndpoint.length > 200)) {
    return validationError(res, 'targetChannelOrEndpoint must be a string up to 200 characters')
  }
  if (brandProfileId !== undefined && brandProfileId !== '' && brandProfileId !== null && !mongoose.isValidObjectId(brandProfileId)) {
    return validationError(res, 'Invalid brandProfileId format')
  }

  req.validatedBody = pickAllowedFields(req.body, INTEGRATION_ALLOWED_FIELDS)
  return next()
}

// ----------------------------------------------------------------
// MONITORING TRIGGER SCAN VALIDATION
// ----------------------------------------------------------------
const MONITORING_ALLOWED_FIELDS = ['assetName', 'channel', 'urlOrIdentifier', 'brandProfileId', 'brandProfileName', 'contentSnapshot']
const MONITORING_CHANNELS = ['Website Landing Page', 'Instagram Ads', 'LinkedIn Post', 'Email Campaign', 'Display Ad Banner', 'PDF Whitepaper']

export function validateMonitoringPayload(req, res, next) {
  if (!isPlainObject(req.body)) {
    return validationError(res, 'Request body must be a JSON object')
  }
  const unexpected = findUnexpectedFields(req.body, MONITORING_ALLOWED_FIELDS)
  if (unexpected.length > 0) {
    return validationError(res, `Unexpected fields are not permitted: ${unexpected.join(', ')}`)
  }

  const { assetName, channel, urlOrIdentifier, brandProfileId, brandProfileName, contentSnapshot } = req.body
  if (assetName !== undefined && (typeof assetName !== 'string' || assetName.trim().length > 160)) {
    return validationError(res, 'assetName must be a string up to 160 characters')
  }
  if (channel !== undefined && !MONITORING_CHANNELS.includes(channel)) {
    return validationError(res, 'Invalid monitoring channel')
  }
  if (urlOrIdentifier !== undefined && (typeof urlOrIdentifier !== 'string' || urlOrIdentifier.length > 300)) {
    return validationError(res, 'urlOrIdentifier must be a string up to 300 characters')
  }
  if (brandProfileId !== undefined && brandProfileId !== '' && (typeof brandProfileId !== 'string' || !mongoose.isValidObjectId(brandProfileId))) {
    return validationError(res, 'Invalid brandProfileId format')
  }
  if (brandProfileName !== undefined && (typeof brandProfileName !== 'string' || brandProfileName.length > 120)) {
    return validationError(res, 'brandProfileName must be a string up to 120 characters')
  }
  if (contentSnapshot !== undefined && (typeof contentSnapshot !== 'string' || contentSnapshot.length > 25000)) {
    return validationError(res, 'contentSnapshot must be a string up to 25,000 characters')
  }

  req.validatedBody = {
    assetName: typeof assetName === 'string' && assetName.trim() ? assetName.trim() : 'Marketing Campaign Page Scan',
    channel: channel || 'Website Landing Page',
    urlOrIdentifier: typeof urlOrIdentifier === 'string' ? urlOrIdentifier.trim() : '',
    brandProfileId: brandProfileId || undefined,
    brandProfileName: typeof brandProfileName === 'string' && brandProfileName.trim() ? brandProfileName.trim() : undefined,
    contentSnapshot: typeof contentSnapshot === 'string' ? contentSnapshot.trim() : ''
  }
  return next()
}
