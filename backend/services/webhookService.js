import mongoose from 'mongoose'
import { IntegrationConfig } from '../models/IntegrationConfig.js'
import { WebhookEvent } from '../models/WebhookEvent.js'
import { safeOutboundPost } from '../utils/ssrfGuard.js'

// ================================================================
// INKLOOM AI — HEADLESS CMS & COLLABORATION WEBHOOK DISPATCHER
// ================================================================
// STRICT HUMAN APPROVAL GATE:
// Webhook events are ONLY dispatched upon explicit human APPROVAL.
// Pending, Changes Requested, and Dismissed decisions NEVER trigger events.

// Track active in-flight dispatches per idempotencyKey within a process
const inFlightIdempotencyKeys = new Set()

export async function ensureDefaultIntegrationConfigs(brandProfileId = null) {
  if (mongoose.connection.readyState !== 1) return

  const defaultConfigs = [
    {
      brandProfileId,
      provider: 'slack',
      displayName: 'Slack Brand Alerts',
      enabled: true,
      mode: 'simulation',
      status: 'Test Mode',
      webhookUrl: '',
      targetChannelOrEndpoint: '#brand-governance-alerts',
      publishAsDraftOnly: true,
      lastStatusMessage: 'Ready to notify marketing team on approval'
    },
    {
      brandProfileId,
      provider: 'hubspot',
      displayName: 'HubSpot Marketing Hub',
      enabled: true,
      mode: 'simulation',
      status: 'Test Mode',
      webhookUrl: '',
      targetChannelOrEndpoint: 'https://api.hubapi.com/cms/v3/blogs/posts',
      publishAsDraftOnly: true,
      lastStatusMessage: 'Creates HubSpot CMS Draft (Simulation until HUBSPOT_ACCESS_TOKEN is configured)'
    },
    {
      brandProfileId,
      provider: 'wordpress',
      displayName: 'WordPress Headless CMS',
      enabled: true,
      mode: 'simulation',
      status: 'Test Mode',
      webhookUrl: '',
      targetChannelOrEndpoint: '/wp-json/wp/v2/posts (status=draft)',
      publishAsDraftOnly: true,
      lastStatusMessage: 'Creates WordPress Draft Post (Simulation until WORDPRESS_ENDPOINT & credentials are configured)'
    }
  ]

  for (const cfg of defaultConfigs) {
    const exists = await IntegrationConfig.findOne({ provider: cfg.provider, brandProfileId })
    if (!exists) {
      await IntegrationConfig.create(cfg)
    }
  }
}

function classifyOutboundError(provider, err) {
  const isSsrf = typeof err?.code === 'string' && err.code.startsWith('SSRF_')
  const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError'
  return {
    status: 'Failed',
    errorCategory: isSsrf ? 'SSRF_BLOCKED' : isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
    retryable: !isSsrf,
    responseSummary: isSsrf
      ? `${provider} delivery blocked by SSRF security policy.`
      : isTimeout
        ? `${provider} delivery timed out after 4000ms.`
        : `${provider} delivery failed due to outbound network error.`
  }
}

async function dispatchSlack({ check, reviewerName, reviewerNotes, config }, { safePostFn = safeOutboundPost } = {}) {
  const payload = {
    text: `Content Approved: "${check.title}"`,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'Content Approved for Publication' } },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*Content Title:*\n${check.title}` },
          { type: 'mrkdwn', text: `*Brand Profile:*\n${check.brandProfileName || 'Enterprise'}` },
          { type: 'mrkdwn', text: `*Channel:*\n${check.channel}` },
          { type: 'mrkdwn', text: `*Reviewer:*\n${reviewerName}` }
        ]
      },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `*Reviewer Notes:* ${reviewerNotes || 'Approved with full brand guideline compliance.'}` }
      }
    ]
  }

  if (config.mode !== 'live') {
    return {
      status: 'Simulated',
      errorCategory: null,
      retryable: false,
      responseSummary: `[Simulation Mode] Formatted Slack Block Kit payload generated for ${config.targetChannelOrEndpoint}`
    }
  }

  if (!config.webhookUrl) {
    return {
      status: 'Failed',
      errorCategory: 'CREDENTIALS_MISSING',
      retryable: false,
      responseSummary: 'Live Slack mode enabled without configured webhook URL.'
    }
  }

  try {
    const res = await safePostFn(config.webhookUrl, 'slack', payload, { timeoutMs: 4000 })
    if (res && res.ok) {
      return {
        status: 'Delivered',
        errorCategory: null,
        retryable: false,
        responseSummary: `Live Slack alert delivered to ${config.targetChannelOrEndpoint} (HTTP ${res.status})`
      }
    }
    const code = res?.status || 502
    return {
      status: 'Failed',
      errorCategory: code >= 500 || code === 429 ? 'PROVIDER_TRANSIENT' : 'PROVIDER_REJECTED',
      retryable: code >= 500 || code === 429,
      responseSummary: `Slack delivery rejected with HTTP ${code}`
    }
  } catch (err) {
    return classifyOutboundError('Slack', err)
  }
}

async function dispatchHubSpot(
  { check, reviewerName, config },
  { safePostFn = safeOutboundPost, env = process.env } = {}
) {
  if (config.mode !== 'live') {
    return {
      status: 'Simulated',
      errorCategory: null,
      retryable: false,
      responseSummary: `[Simulation Mode] Simulated HubSpot CMS draft record for "${check.title}" (Status: DRAFT).`
    }
  }

  const token = env.HUBSPOT_ACCESS_TOKEN
  if (!token) {
    return {
      status: 'Failed',
      errorCategory: 'CREDENTIALS_MISSING',
      retryable: false,
      responseSummary: 'HubSpot live delivery failed: HUBSPOT_ACCESS_TOKEN is not configured on server.'
    }
  }

  const endpoint = 'https://api.hubapi.com/cms/v3/blogs/posts'
  const draftPayload = {
    name: check.title,
    postBody: check.draftText || check.title,
    state: 'DRAFT',
    metaDescription: `Approved by ${reviewerName} via Inkloom AI governance workflow.`
  }

  try {
    const res = await safePostFn(endpoint, 'hubspot', draftPayload, {
      timeoutMs: 5000,
      headers: { Authorization: `Bearer ${token}` }
    })
    if (res && res.ok) {
      return {
        status: 'Delivered',
        errorCategory: null,
        retryable: false,
        responseSummary: `HubSpot draft post created cleanly (HTTP ${res.status}, state=DRAFT).`
      }
    }
    const code = res?.status || 502
    return {
      status: 'Failed',
      errorCategory: code >= 500 || code === 429 ? 'PROVIDER_TRANSIENT' : 'PROVIDER_REJECTED',
      retryable: code >= 500 || code === 429,
      responseSummary: `HubSpot API rejected draft creation with HTTP ${code}`
    }
  } catch (err) {
    return classifyOutboundError('HubSpot', err)
  }
}

async function dispatchWordPress(
  { check, config },
  { safePostFn = safeOutboundPost, env = process.env } = {}
) {
  if (config.mode !== 'live') {
    return {
      status: 'Simulated',
      errorCategory: null,
      retryable: false,
      responseSummary: `[Simulation Mode] Simulated WordPress draft post for "${check.title}" (post_status="draft").`
    }
  }

  const baseEndpoint = env.WORDPRESS_ENDPOINT
  const wpUser = env.WORDPRESS_USERNAME
  const wpPass = env.WORDPRESS_APP_PASSWORD

  if (!baseEndpoint || !wpUser || !wpPass) {
    return {
      status: 'Failed',
      errorCategory: 'CREDENTIALS_MISSING',
      retryable: false,
      responseSummary: 'WordPress live delivery failed: WORDPRESS_ENDPOINT, WORDPRESS_USERNAME, or WORDPRESS_APP_PASSWORD missing.'
    }
  }

  const targetUrl = `${baseEndpoint.replace(/\/+$/, '')}/wp/v2/posts`
  const basicAuth = Buffer.from(`${wpUser}:${wpPass}`).toString('base64')
  const draftPayload = {
    title: check.title,
    content: check.draftText || check.title,
    status: 'draft' // Strictly enforce draft — never publish publicly
  }

  try {
    const res = await safePostFn(targetUrl, 'wordpress', draftPayload, {
      timeoutMs: 5000,
      headers: { Authorization: `Basic ${basicAuth}` }
    })
    if (res && res.ok) {
      return {
        status: 'Delivered',
        errorCategory: null,
        retryable: false,
        responseSummary: `WordPress draft post created via /wp/v2/posts (HTTP ${res.status}, status="draft").`
      }
    }
    const code = res?.status || 502
    return {
      status: 'Failed',
      errorCategory: code >= 500 || code === 429 ? 'PROVIDER_TRANSIENT' : 'PROVIDER_REJECTED',
      retryable: code >= 500 || code === 429,
      responseSummary: `WordPress API rejected draft creation with HTTP ${code}`
    }
  } catch (err) {
    return classifyOutboundError('WordPress', err)
  }
}

/**
 * Main Webhook Dispatcher with Human Approval Gate and Compound Idempotency Protection.
 */
export async function triggerApprovalWebhooks(
  { check, decision, reviewerName = 'Human Reviewer', reviewerNotes = '' },
  {
    safePostFn = safeOutboundPost,
    IntegrationConfigModel = IntegrationConfig,
    WebhookEventModel = WebhookEvent,
    isDbReady = () => mongoose.connection.readyState === 1,
    env = process.env
  } = {}
) {
  if (decision !== 'Approved') {
    return {
      dispatched: false,
      reason: `Webhooks are strictly gated to human 'Approved' decisions. Decision was '${decision}'. No external events fired.`
    }
  }

  const checkId = check._id || check.id || `chk_${Date.now()}`
  const checkTitle = check.title || 'Brand Content Draft'
  const brandName = check.brandProfileName || 'Enterprise Brand'
  const targetBrandId = check.brandProfileId || null

  let configs = []
  if (isDbReady()) {
    if (IntegrationConfigModel === IntegrationConfig) {
      await ensureDefaultIntegrationConfigs(targetBrandId)
    }
    configs = await IntegrationConfigModel.find({ enabled: true, brandProfileId: targetBrandId })
  }

  if (!configs || configs.length === 0) {
    return {
      dispatched: true,
      triggerAction: 'Approved',
      results: []
    }
  }

  const dispatchResults = []

  for (const config of configs) {
    const provider = config.provider
    const idempotencyKey = `idem_${checkId}_${provider}_approved`

    if (inFlightIdempotencyKeys.has(idempotencyKey)) {
      dispatchResults.push({
        provider,
        status: 'Duplicate',
        duplicate: true,
        message: 'Concurrent duplicate delivery blocked while dispatch is in flight.'
      })
      continue
    }

    if (isDbReady()) {
      const existingEvent = await WebhookEventModel.findOne({
        idempotencyKey,
        status: { $in: ['Pending', 'Delivered', 'Simulated'] }
      })

      if (existingEvent) {
        dispatchResults.push({
          provider,
          status: existingEvent.status,
          duplicate: true,
          eventId: existingEvent.eventId,
          message: 'Event already recorded for this check (Idempotency prevented duplicate delivery)'
        })
        continue
      }
    }

    inFlightIdempotencyKeys.add(idempotencyKey)
    const eventId = `evt_${provider}_${Date.now()}_${Math.floor(Math.random() * 1000)}`
    let claimedEventDoc = null

    try {
      // Reserve DB idempotency claim BEFORE invoking any outbound provider request
      if (isDbReady() && (typeof checkId === 'string' || mongoose.isValidObjectId(checkId))) {
        try {
          claimedEventDoc = await WebhookEventModel.create({
            eventId,
            idempotencyKey,
            brandProfileId: mongoose.isValidObjectId(targetBrandId) ? targetBrandId : undefined,
            checkId: mongoose.isValidObjectId(checkId) ? checkId : undefined,
            checkTitle,
            brandProfileName: brandName,
            provider,
            triggerAction: 'Approved',
            status: 'Pending',
            reviewerName,
            reviewerNotes,
            responseSummary: 'Delivery in progress',
            dispatchedAt: new Date()
          })
        } catch (claimErr) {
          if (claimErr?.code === 11000) {
            dispatchResults.push({
              provider,
              status: 'Duplicate',
              duplicate: true,
              eventId,
              message: 'Concurrent duplicate delivery blocked by database idempotency guard.'
            })
            continue
          }
          throw claimErr
        }
      }

      let result = null
      if (provider === 'slack') {
        result = await dispatchSlack({ check, reviewerName, reviewerNotes, config }, { safePostFn })
      } else if (provider === 'hubspot') {
        result = await dispatchHubSpot({ check, reviewerName, config }, { safePostFn, env })
      } else if (provider === 'wordpress') {
        result = await dispatchWordPress({ check, config }, { safePostFn, env })
      }

      const finalStatus = result?.status || 'Failed'
      const finalSummary = result?.responseSummary || ''

      if (claimedEventDoc) {
        claimedEventDoc.status = finalStatus
        claimedEventDoc.responseSummary = finalSummary
        if (typeof claimedEventDoc.save === 'function') {
          await claimedEventDoc.save()
        } else if (typeof WebhookEventModel.findOneAndUpdate === 'function') {
          await WebhookEventModel.findOneAndUpdate(
            { eventId },
            { $set: { status: finalStatus, responseSummary: finalSummary } }
          )
        }
      }

      if (isDbReady() && IntegrationConfigModel.findOneAndUpdate) {
        await IntegrationConfigModel.findOneAndUpdate(
          { provider, brandProfileId: targetBrandId },
          { lastDispatchedAt: new Date(), lastStatusMessage: finalSummary || 'Dispatched' }
        )
      }

      dispatchResults.push({
        provider,
        eventId,
        status: finalStatus,
        errorCategory: result?.errorCategory || null,
        retryable: Boolean(result?.retryable),
        responseSummary: result?.responseSummary
      })
    } finally {
      inFlightIdempotencyKeys.delete(idempotencyKey)
    }
  }

  return {
    dispatched: true,
    triggerAction: 'Approved',
    results: dispatchResults
  }
}
