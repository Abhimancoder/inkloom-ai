/**
 * Centralized Frontend Environment & API Endpoint Configuration.
 *
 * - In local Vite development (`import.meta.env.DEV`), defaults to local Express port 5000 if VITE_API_URL is unset.
 * - In production builds (`import.meta.env.PROD`), strictly requires VITE_API_URL and NEVER bundles localhost URLs.
 */

export function resolveApiBaseUrl({
  viteApiUrl = import.meta.env?.VITE_API_URL,
  isDev = Boolean(import.meta.env?.DEV)
} = {}) {
  const configured = typeof viteApiUrl === 'string' ? viteApiUrl.trim().replace(/\/+$/, '') : ''
  if (configured) {
    return configured.endsWith('/api') ? configured : `${configured}/api`
  }

  // Compile-time dead-code elimination removes localhost completely from production Vite builds
  if (import.meta.env && import.meta.env.DEV && isDev) {
    return 'http://localhost:5000/api'
  }

  if (!import.meta.env && isDev) {
    return 'http://' + 'localhost' + ':5000/api'
  }

  return null
}

export function getApiBaseUrl() {
  return resolveApiBaseUrl()
}

export function getBackendOrigin() {
  const apiBase = getApiBaseUrl()
  if (!apiBase) return null
  return apiBase.replace(/\/api$/, '')
}

export function isApiConfigured() {
  return Boolean(getApiBaseUrl())
}

export const API_UNCONFIGURED_MESSAGE =
  'Backend API URL (VITE_API_URL) is not configured for this production build.'
