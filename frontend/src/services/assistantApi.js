import { apiClient } from './api'
import { getApiBaseUrl } from './config'
import { getAccessToken } from './authSession'
import { getLocalAssistantResponse } from './assistantKnowledge'

/**
 * Sends chat messages through the authenticated API client to the backend Groq endpoint,
 * transparently falling back to assistantKnowledge.js with explicit mode/source labels
 * whenever the backend or AI provider is unavailable.
 */
export async function sendAssistantMessage(messages) {
  const apiBase = getApiBaseUrl()
  const token = getAccessToken()

  if (!apiBase) {
    await new Promise((resolve) => setTimeout(resolve, 250))
    return {
      answer: getLocalAssistantResponse(messages),
      mode: 'fallback',
      source: 'client-offline-fallback',
      reason: 'Backend URL not configured in production build'
    }
  }

  if (!token) {
    await new Promise((resolve) => setTimeout(resolve, 250))
    return {
      answer: getLocalAssistantResponse(messages),
      mode: 'fallback',
      source: 'client-offline-fallback',
      reason: 'Sign in required for live server AI; showing offline guide'
    }
  }

  try {
    const response = await apiClient.post(
      '/assistant/chat',
      { messages },
      { timeout: 18000 }
    )

    const payload = response.data?.data
    if (payload?.answer) {
      return {
        answer: payload.answer,
        mode: payload.mode === 'live' ? 'live' : 'fallback',
        source: payload.source || (payload.mode === 'live' ? 'groq-llm' : 'backend-fallback'),
        model: payload.model,
        reason: payload.reason || null
      }
    }
  } catch (error) {
    const reason =
      error?.response?.data?.error ||
      error?.friendlyMessage ||
      'Backend AI endpoint unreachable'
    await new Promise((resolve) => setTimeout(resolve, 250))
    return {
      answer: getLocalAssistantResponse(messages),
      mode: 'fallback',
      source: 'client-offline-fallback',
      reason
    }
  }

  await new Promise((resolve) => setTimeout(resolve, 250))
  return {
    answer: getLocalAssistantResponse(messages),
    mode: 'fallback',
    source: 'client-offline-fallback',
    reason: 'Empty response from assistant API'
  }
}
