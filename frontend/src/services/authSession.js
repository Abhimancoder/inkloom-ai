/**
 * Secure In-Memory Authentication Session Manager.
 *
 * - Short-lived JWT accessToken and user profile are kept strictly in JS memory.
 * - Opaque refresh tokens are managed exclusively via server HttpOnly cookies (never JS storage).
 * - Only a non-credential anti-CSRF double-submit nonce is retained across tab reloads in sessionStorage.
 */

const CSRF_STORAGE_KEY = 'inkloom_csrf_nonce'
const LEGACY_REFRESH_STORAGE_KEY = 'inkloom_session_refresh'

let inMemoryAccessToken = null
let inMemoryCsrfToken = null
let inMemoryUser = null
const unauthorizedListeners = new Set()

function getSafeSessionStorage() {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage
    }
  } catch {
    // Restricted storage environment
  }
  return null
}

export function getAccessToken() {
  return inMemoryAccessToken
}

export function getStoredUser() {
  return inMemoryUser
}

export function getCsrfToken() {
  if (inMemoryCsrfToken) return inMemoryCsrfToken
  const storage = getSafeSessionStorage()
  return storage ? storage.getItem(CSRF_STORAGE_KEY) : null
}

export function setAuthSession({ accessToken, csrfToken, user }) {
  inMemoryAccessToken = accessToken || null
  inMemoryUser = user || null
  if (csrfToken !== undefined) {
    inMemoryCsrfToken = csrfToken || null
  }
  const storage = getSafeSessionStorage()
  if (storage) {
    storage.removeItem(LEGACY_REFRESH_STORAGE_KEY)
    if (csrfToken) {
      storage.setItem(CSRF_STORAGE_KEY, csrfToken)
    } else if (csrfToken === null) {
      storage.removeItem(CSRF_STORAGE_KEY)
    }
  }
}

export function clearAuthSession() {
  inMemoryAccessToken = null
  inMemoryCsrfToken = null
  inMemoryUser = null
  const storage = getSafeSessionStorage()
  if (storage) {
    storage.removeItem(CSRF_STORAGE_KEY)
    storage.removeItem(LEGACY_REFRESH_STORAGE_KEY)
  }
}

export function subscribeAuthExpired(listener) {
  unauthorizedListeners.add(listener)
  return () => unauthorizedListeners.delete(listener)
}

export function notifyAuthExpired(reason) {
  clearAuthSession()
  unauthorizedListeners.forEach((fn) => {
    try {
      fn(reason)
    } catch {
      // Ignore listener failure
    }
  })
}
