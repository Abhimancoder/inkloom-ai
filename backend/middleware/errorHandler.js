import multer from 'multer'

/**
 * Redacts potential secrets, MongoDB URIs, Bearer tokens, and keys from log/error text.
 */
export function redactSensitiveText(text) {
  if (!text || typeof text !== 'string') return ''
  return text
    .replace(/mongodb(?:\+srv)?:\/\/[^\s'"]+/gi, '[REDACTED_DB_URI]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/(gsk_|sk-|pat-[a-z0-9-]+|xox[baprs]-)[A-Za-z0-9_-]+/gi, '[REDACTED_TOKEN]')
    .replace(/https:\/\/hooks\.slack\.com\/services\/[^\s'"]+/gi, '[REDACTED_WEBHOOK_URL]')
    .replace(/https:\/\/[a-zA-Z0-9.-]+\.r2\.cloudflarestorage\.com[^\s'"]*/gi, '[REDACTED_R2_ENDPOINT]')
    .replace(/(X-Amz-(?:Credential|Signature|Security-Token)=)[^&\s'"]+/gi, '$1[REDACTED]')
}

/**
 * Centralized Express Error Handling Middleware.
 * Never exposes stack traces, DB URIs, or internal infrastructure details to clients.
 */
export function globalErrorHandler(err, req, res, _next) {
  const isProd = process.env.NODE_ENV === 'production'

  // 1. Multer upload errors
  if (err instanceof multer.MulterError) {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400
    const msg =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'Uploaded file exceeds the 10MB maximum limit.'
        : 'File upload validation failed.'
    return res.status(status).json({ success: false, error: msg })
  }

  // 2. Malformed JSON request body
  if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400 && 'body' in err)) {
    return res.status(400).json({ success: false, error: 'Malformed JSON request payload.' })
  }

  // 3. Mongoose Validation & Cast Errors
  if (err?.name === 'ValidationError') {
    const firstMsg = Object.values(err.errors || {})[0]?.message || 'Validation failed.'
    return res.status(400).json({ success: false, error: redactSensitiveText(firstMsg) })
  }
  if (err?.name === 'CastError') {
    return res.status(400).json({ success: false, error: 'Invalid identifier or field type provided.' })
  }

  // 4. Determine HTTP status
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600
    ? err.status
    : 500

  // Log diagnostic info safely without leaking secrets
  console.error(`[Inkloom Error] ${req.method} ${req.originalUrl} -> ${status}: ${redactSensitiveText(err?.message || 'Unknown error')}`)

  // Never leak 500 internals, storage endpoints, or stacks
  if (status >= 500) {
    const safeServerMessage =
      status === 502 || status === 503 || status === 504
        ? 'A required backend dependency or storage service is temporarily unavailable.'
        : isProd
          ? 'An internal server error occurred.'
          : 'An unexpected server error occurred while processing the request.'
    return res.status(status).json({
      success: false,
      error: safeServerMessage
    })
  }

  return res.status(status).json({
    success: false,
    error: redactSensitiveText(err?.message || 'Request could not be processed.')
  })
}

export function notFoundHandler(req, res) {
  res.status(404).json({ success: false, error: 'Route not found' })
}
