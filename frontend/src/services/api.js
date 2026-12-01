import axios from 'axios'
import { API_UNCONFIGURED_MESSAGE, getApiBaseUrl } from './config.js'
import {
  getAccessToken,
  getCsrfToken,
  setAuthSession,
  clearAuthSession,
  notifyAuthExpired
} from './authSession.js'

// ================================================================
// INKLOOM CENTRALIZED API CLIENT (AUTH + COOKIE REFRESH INTERCEPTORS)
// ================================================================

const baseURL = getApiBaseUrl()

export const apiClient = axios.create({
  baseURL: baseURL || undefined,
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json'
  },
  timeout: 10000
})

let refreshInFlight = null

// Attach short-lived Bearer token & anti-CSRF header on outgoing requests
apiClient.interceptors.request.use((config) => {
  if (!getApiBaseUrl()) {
    const err = new Error(API_UNCONFIGURED_MESSAGE)
    err.code = 'ERR_API_UNCONFIGURED'
    return Promise.reject(err)
  }

  config.baseURL = getApiBaseUrl()
  config.withCredentials = true
  config.headers = config.headers || {}
  const token = getAccessToken()
  if (token) {
    config.headers.Authorization = `Bearer ${token}`
  }
  const csrf = getCsrfToken()
  if (csrf && (config.url?.includes('/auth/refresh') || config.url?.includes('/auth/logout'))) {
    config.headers['X-CSRF-Token'] = csrf
  }
  return config
})

// Single-flight 401 token refresh using HttpOnly refresh cookie + X-CSRF-Token header
apiClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest = error?.config
    const status = error?.response?.status
    const url = originalRequest?.url || ''

    const isAuthRoute = url.includes('/auth/login') || url.includes('/auth/refresh')

    if (status === 401 && originalRequest && !originalRequest._retry && !isAuthRoute) {
      const csrfToken = getCsrfToken()
      if (csrfToken) {
        originalRequest._retry = true
        try {
          if (!refreshInFlight) {
            refreshInFlight = axios
              .post(
                `${getApiBaseUrl()}/auth/refresh`,
                {},
                {
                  withCredentials: true,
                  headers: {
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': csrfToken
                  },
                  timeout: 8000
                }
              )
              .finally(() => {
                refreshInFlight = null
              })
          }

          const refreshRes = await refreshInFlight
          const session = refreshRes?.data?.data
          if (session?.accessToken) {
            setAuthSession(session)
            originalRequest.headers = originalRequest.headers || {}
            originalRequest.headers.Authorization = `Bearer ${session.accessToken}`
            return apiClient(originalRequest)
          }
        } catch {
          notifyAuthExpired('Your session has expired. Please sign in again.')
          return Promise.reject(error)
        }
      }

      if (getAccessToken()) {
        notifyAuthExpired('Authentication expired or rejected. Please sign in again.')
      }
    }

    if (status === 403 && !error.friendlyMessage) {
      error.friendlyMessage =
        error?.response?.data?.error ||
        'Access denied: your account role or brand permissions do not permit this action.'
    }

    return Promise.reject(error)
  }
)

function ensureConfigured() {
  if (!getApiBaseUrl()) {
    const err = new Error(API_UNCONFIGURED_MESSAGE)
    err.code = 'ERR_API_UNCONFIGURED'
    throw err
  }
}

// 0. Authentication
export const loginUser = async ({ email, password }) => {
  ensureConfigured()
  const response = await apiClient.post('/auth/login', { email, password })
  const session = response.data?.data
  if (session?.accessToken) {
    setAuthSession(session)
  }
  return session
}

export const logoutUser = async () => {
  try {
    if (getApiBaseUrl() && getAccessToken()) {
      await apiClient.post('/auth/logout')
    }
  } finally {
    clearAuthSession()
  }
}

export const restoreAuthSession = async () => {
  const csrfToken = getCsrfToken()
  if (!csrfToken || !getApiBaseUrl()) return null

  try {
    const refreshRes = await axios.post(
      `${getApiBaseUrl()}/auth/refresh`,
      {},
      {
        withCredentials: true,
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken
        },
        timeout: 8000
      }
    )
    const session = refreshRes?.data?.data
    if (!session?.accessToken) {
      clearAuthSession()
      return null
    }
    setAuthSession(session)

    const meRes = await apiClient.get('/auth/me')
    const verifiedUser = meRes?.data?.data?.user || session.user
    setAuthSession({ ...session, user: verifiedUser })
    return { ...session, user: verifiedUser }
  } catch {
    clearAuthSession()
    return null
  }
}

// 1. Health & Readiness
export const checkBackendHealth = async () => {
  if (!getApiBaseUrl()) {
    return {
      status: 'unconfigured',
      ready: false,
      database: { connected: false, status: 'unconfigured' },
      error: API_UNCONFIGURED_MESSAGE
    }
  }
  try {
    const response = await apiClient.get('/health')
    return response.data
  } catch (error) {
    return {
      status: 'offline',
      ready: false,
      database: { connected: false, status: 'offline' },
      error: error.message
    }
  }
}

// 2. Brand Profiles
export const getBrandProfiles = async () => {
  ensureConfigured()
  const response = await apiClient.get('/profiles')
  return response.data?.data || []
}

export const createBrandProfile = async (profileData) => {
  ensureConfigured()
  const response = await apiClient.post('/profiles', profileData)
  return response.data?.data
}

export const updateBrandProfile = async (id, profileData) => {
  ensureConfigured()
  const response = await apiClient.put(`/profiles/${id}`, profileData)
  return response.data?.data
}

// 3. Content Checks & Audit
export const getContentChecks = async () => {
  ensureConfigured()
  const response = await apiClient.get('/checks')
  return response.data?.data || []
}

export const submitContentCheck = async (checkData) => {
  ensureConfigured()
  const isFormData = typeof FormData !== 'undefined' && checkData instanceof FormData
  const headers = isFormData ? { 'Content-Type': 'multipart/form-data' } : { 'Content-Type': 'application/json' }
  const response = await apiClient.post('/checks', checkData, { headers, timeout: 25000 })
  return response.data?.data
}

export const getContentCheckDetail = async (id) => {
  ensureConfigured()
  const response = await apiClient.get(`/checks/${id}`)
  return response.data?.data
}

export const fetchCheckAssetBlob = async (assetUrlOrCheckId) => {
  ensureConfigured()
  const raw = String(assetUrlOrCheckId || '').trim()
  if (!raw) return null
  const normalizedPath = raw.startsWith('/api/')
    ? raw.slice(4)
    : raw.startsWith('/')
      ? raw
      : `/checks/${raw}/asset`
  const response = await apiClient.get(normalizedPath, { responseType: 'blob' })
  return response.data
}

// 4. Human Review Decisions
export const submitReviewDecision = async ({ checkId, decision, reviewerNotes }) => {
  ensureConfigured()
  const response = await apiClient.post('/reviews', {
    checkId,
    decision,
    reviewerNotes
  })
  return response.data
}

export const getReviewDecisions = async () => {
  ensureConfigured()
  const response = await apiClient.get('/reviews')
  return response.data?.data || []
}

// 5. Approved Copy Library & Contextual RAG Rewriting
export const getApprovedCopy = async (brandProfileId) => {
  ensureConfigured()
  const params = brandProfileId ? { brandProfileId } : {}
  const response = await apiClient.get('/approved-copy', { params })
  return response.data?.data || []
}

export const createApprovedCopy = async (copyData) => {
  ensureConfigured()
  const response = await apiClient.post('/approved-copy', copyData)
  return response.data?.data
}

export const deleteApprovedCopy = async (id) => {
  ensureConfigured()
  const response = await apiClient.delete(`/approved-copy/${id}`)
  return response.data
}

export const generateRagRewrite = async ({
  originalSentence,
  brandProfileId,
  matchedRule,
  explanation,
  userInstruction
}) => {
  try {
    ensureConfigured()
    const response = await apiClient.post('/rewrites/generate', {
      originalSentence,
      brandProfileId,
      matchedRule,
      explanation,
      userInstruction
    }, { timeout: 20000 })
    return response.data?.data
  } catch (error) {
    const reason = error?.response?.data?.error || error?.friendlyMessage || error.message
    // Honest offline deterministic client fallback — explicitly labeled as fallback, never LLM
    return {
      isAiSuggestion: false,
      isLlmGenerated: false,
      generationMode: 'client-offline-fallback',
      fallbackReason: reason,
      originalSentence,
      suggestedAlternative: originalSentence
        .replace(/best\s+in\s+class\s+solution\s+at\s+cheap\s+rates/i, 'enterprise-grade governance solution at competitive value')
        .replace(/guaranteed?\s+to\s+eliminate\s+100\s*%\s+of\s+errors/i, 'engineered to significantly reduce review workflow risk')
        .replace(/\bcheap\b/i, 'cost-effective')
        .replace(/\bbest\s+in\s+class\b/i, 'enterprise-grade'),
      ruleAddressed: matchedRule || 'Brand Guidelines Alignment',
      explanation: 'Backend RAG service unavailable; deterministic rule-based client substitution applied.',
      preservedFacts: [],
      retrievedSources: [],
      hasRelevantSources: false,
      sourceNotice: 'Offline mode: approved copy database retrieval unavailable.',
      notice: `Offline Rule-Based Fallback (${reason}): Original draft preserved.`
    }
  }
}

// 6. Headless CMS & Collaboration Webhooks
export const getIntegrations = async (brandProfileId) => {
  ensureConfigured()
  const params = brandProfileId !== undefined && brandProfileId !== '' ? { brandProfileId } : {}
  const response = await apiClient.get('/integrations', { params })
  return response.data?.data || []
}

export const updateIntegration = async (provider, updateData) => {
  ensureConfigured()
  const response = await apiClient.put(`/integrations/${provider}`, updateData)
  return response.data?.data
}

export const getIntegrationEvents = async (brandProfileId) => {
  ensureConfigured()
  const params = brandProfileId ? { brandProfileId } : {}
  const response = await apiClient.get('/integrations/events', { params })
  return response.data?.data || []
}

// 7. Continuous Channel Monitoring
export const getMonitoringStats = async () => {
  ensureConfigured()
  const response = await apiClient.get('/monitoring/stats')
  return response.data?.data
}

export const getMonitoringAssets = async () => {
  ensureConfigured()
  const response = await apiClient.get('/monitoring/assets')
  return response.data?.data || []
}

export const getMonitoringActivity = async () => {
  ensureConfigured()
  const response = await apiClient.get('/monitoring/activity')
  return response.data?.data || []
}

export const triggerChannelScan = async (scanData) => {
  ensureConfigured()
  const response = await apiClient.post('/monitoring/trigger-scan', scanData)
  return response.data?.data
}

// 8. Governance & Compliance Reports
export const getReportsSummary = async () => {
  ensureConfigured()
  const response = await apiClient.get('/reports/summary')
  return response.data?.data
}

export const getReportCertificate = async (checkId) => {
  ensureConfigured()
  const response = await apiClient.get(`/reports/${checkId}`)
  return response.data?.data
}

export const getVisualAnalyticsCharts = async () => {
  ensureConfigured()
  const response = await apiClient.get('/reports/charts')
  return response.data?.data
}

// 9. Alerts
export const getAlerts = async () => {
  ensureConfigured()
  const response = await apiClient.get('/alerts')
  return response.data?.data || []
}

export const markAlertRead = async (id) => {
  ensureConfigured()
  const response = await apiClient.put(`/alerts/${id}/read`)
  return response.data?.data
}
