import dns from 'dns/promises'
import https from 'https'
import net from 'net'

/**
 * SSRF Guard for Outbound Integration Requests.
 * Enforces HTTPS, strict provider domain allowlists, private/link-local IP rejection,
 * DNS resolution checks, manual redirect blocking, and timeouts.
 */

export const APPROVED_PROVIDER_DOMAINS = Object.freeze({
  slack: Object.freeze(['hooks.slack.com']),
  hubspot: Object.freeze(['api.hubapi.com']),
  wordpress: Object.freeze([]) // Populated strictly via WORDPRESS_ALLOWED_HOSTS / WORDPRESS_ENDPOINT
})

function getApprovedHostsForProvider(provider, env = process.env) {
  if (provider === 'slack') return APPROVED_PROVIDER_DOMAINS.slack
  if (provider === 'hubspot') return APPROVED_PROVIDER_DOMAINS.hubspot
  if (provider === 'wordpress') {
    const hosts = []
    if (env.WORDPRESS_ALLOWED_HOSTS) {
      hosts.push(
        ...env.WORDPRESS_ALLOWED_HOSTS.split(',')
          .map((h) => h.trim().toLowerCase())
          .filter(Boolean)
      )
    }
    if (env.WORDPRESS_ENDPOINT) {
      try {
        hosts.push(new URL(env.WORDPRESS_ENDPOINT).hostname.toLowerCase())
      } catch {
        // Ignore invalid env endpoint
      }
    }
    return [...new Set(hosts)]
  }
  return []
}

/**
 * Parses IPv4 dotted quad to 32-bit unsigned integer.
 */
function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return null
  }
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0)
}

function inCidr4(ipInt, baseStr, maskBits) {
  const baseInt = ipv4ToInt(baseStr)
  if (baseInt === null) return false
  const mask = maskBits === 0 ? 0 : (~0 << (32 - maskBits)) >>> 0
  return (ipInt & mask) === (baseInt & mask)
}

/**
 * Returns true if IPv4 or IPv6 address belongs to loopback, private, link-local,
 * carrier-grade NAT, multicast, unspecified, or reserved internal ranges.
 */
export function isPrivateOrReservedIp(ip) {
  if (!ip || typeof ip !== 'string') return true
  let clean = ip.trim().toLowerCase()

  // Strip IPv6 zone ID if present (e.g., fe80::1%eth0)
  const zoneIdx = clean.indexOf('%')
  if (zoneIdx !== -1) clean = clean.slice(0, zoneIdx)

  if (net.isIPv4(clean)) {
    const ipInt = ipv4ToInt(clean)
    if (ipInt === null) return true

    return (
      inCidr4(ipInt, '0.0.0.0', 8) ||       // "This" network
      inCidr4(ipInt, '10.0.0.0', 8) ||      // Private RFC 1918
      inCidr4(ipInt, '100.64.0.0', 10) ||   // Carrier-grade NAT RFC 6598
      inCidr4(ipInt, '127.0.0.0', 8) ||     // Loopback
      inCidr4(ipInt, '169.254.0.0', 16) ||  // Link-local & cloud metadata (169.254.169.254)
      inCidr4(ipInt, '172.16.0.0', 12) ||   // Private RFC 1918
      inCidr4(ipInt, '192.0.0.0', 24) ||    // IETF Protocol Assignments
      inCidr4(ipInt, '192.0.2.0', 24) ||    // TEST-NET-1
      inCidr4(ipInt, '192.168.0.0', 16) ||  // Private RFC 1918
      inCidr4(ipInt, '198.18.0.0', 15) ||   // Benchmarking
      inCidr4(ipInt, '198.51.100.0', 24) || // TEST-NET-2
      inCidr4(ipInt, '203.0.113.0', 24) ||  // TEST-NET-3
      inCidr4(ipInt, '224.0.0.0', 4) ||     // Multicast
      inCidr4(ipInt, '240.0.0.0', 4)        // Reserved / broadcast
    )
  }

  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true

    // Handle IPv4-mapped IPv6 in dotted form ::ffff:127.0.0.1
    if (clean.startsWith('::ffff:')) {
      const suffix = clean.slice(7)
      if (net.isIPv4(suffix)) return isPrivateOrReservedIp(suffix)
      // Handle hex form ::ffff:7f00:0001
      const hexParts = suffix.split(':')
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0], 16)
        const lo = parseInt(hexParts[1], 16)
        if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
          const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`
          return isPrivateOrReservedIp(ipv4)
        }
      }
    }

    // ULA fc00::/7 (fc.. or fd..), Link-local fe80::/10 (fe80..febf), Multicast ff00::/8
    const firstHex = parseInt(clean.split(':')[0] || '0', 16)
    if ((firstHex & 0xfe00) === 0xfc00) return true // fc00::/7
    if ((firstHex & 0xffc0) === 0xfe80) return true // fe80::/10
    if ((firstHex & 0xff00) === 0xff00) return true // ff00::/8
    return false
  }

  return true
}

function isApprovedHostname(hostname, approvedHosts) {
  const lower = hostname.toLowerCase()
  return approvedHosts.some((allowed) => lower === allowed || lower.endsWith(`.${allowed}`))
}

/**
 * Validates and resolves an outbound integration URL against SSRF, protocol, domain, IP, and DNS rules.
 */
export async function resolveValidatedWebhookTarget(
  rawUrl,
  provider,
  { dnsLookup = (host) => dns.lookup(host, { all: true }), env = process.env } = {}
) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    const err = new Error('Webhook URL must be a non-empty string.')
    err.status = 400
    err.code = 'SSRF_INVALID_URL'
    throw err
  }

  let parsed
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    const err = new Error('Malformed webhook URL.')
    err.status = 400
    err.code = 'SSRF_INVALID_URL'
    throw err
  }

  // Reject embedded credentials in URL (e.g. https://user:pass@host)
  if (parsed.username || parsed.password) {
    const err = new Error('Credentials in webhook URLs are not permitted.')
    err.status = 400
    err.code = 'SSRF_CREDENTIALS_FORBIDDEN'
    throw err
  }

  // Strictly enforce HTTPS for all webhook destinations
  if (parsed.protocol !== 'https:') {
    const err = new Error('Only HTTPS protocol is permitted for outbound integration URLs.')
    err.status = 400
    err.code = 'SSRF_PROTOCOL_FORBIDDEN'
    throw err
  }

  const hostname = parsed.hostname.toLowerCase()

  // Explicitly block localhost, internal suffixes, and IP literals
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    net.isIP(hostname.replace(/^\[|\]$/g, '')) !== 0
  ) {
    const err = new Error('Destination host is not permitted.')
    err.status = 400
    err.code = 'SSRF_HOST_FORBIDDEN'
    throw err
  }

  // Reject non-standard ports (only default 443 / empty port permitted)
  if (parsed.port && parsed.port !== '443') {
    const err = new Error('Non-standard destination ports are not permitted.')
    err.status = 400
    err.code = 'SSRF_PORT_FORBIDDEN'
    throw err
  }

  // Restrict to approved provider domains
  const approvedHosts = getApprovedHostsForProvider(provider, env)
  if (approvedHosts.length === 0 || !isApprovedHostname(hostname, approvedHosts)) {
    const err = new Error(`Destination domain is not on the approved allowlist for provider "${provider}".`)
    err.status = 400
    err.code = 'SSRF_DOMAIN_NOT_APPROVED'
    throw err
  }

  // DNS resolution validation (blocks internal/loopback CNAME & DNS rebinding)
  let records
  try {
    records = await dnsLookup(hostname)
  } catch {
    const err = new Error('Destination domain could not be verified.')
    err.status = 400
    err.code = 'SSRF_DNS_FAILED'
    throw err
  }

  const recordList = Array.isArray(records) ? records : [records]
  if (recordList.length === 0) {
    const err = new Error('Destination domain resolved no network addresses.')
    err.status = 400
    err.code = 'SSRF_DNS_EMPTY'
    throw err
  }

  const resolvedAddresses = []
  for (const rec of recordList) {
    const addr = typeof rec === 'string' ? rec : rec?.address
    if (!addr || isPrivateOrReservedIp(addr)) {
      const err = new Error('Destination resolved to a restricted or non-public network address.')
      err.status = 400
      err.code = 'SSRF_PRIVATE_IP_BLOCKED'
      throw err
    }
    resolvedAddresses.push(addr)
  }

  return { safeUrl: parsed.toString(), resolvedAddresses }
}

/**
 * Validates and resolves an outbound webhook URL without returning internal address list.
 */
export async function validateOutboundWebhookUrl(
  rawUrl,
  provider,
  { dnsLookup, env = process.env } = {}
) {
  const { safeUrl } = await resolveValidatedWebhookTarget(rawUrl, provider, { dnsLookup, env })
  return safeUrl
}

/**
 * Creates a deterministic net.lookup function pinned strictly to pre-validated public IPs,
 * eliminating TOCTOU / DNS-rebinding windows between validation and socket connect.
 */
export function createPinnedLookup(resolvedAddresses) {
  const pinnedIp = Array.isArray(resolvedAddresses) ? resolvedAddresses[0] : null
  if (!pinnedIp || isPrivateOrReservedIp(pinnedIp)) {
    const err = new Error('Pinned IP address failed SSRF safety check.')
    err.status = 400
    err.code = 'SSRF_PRIVATE_IP_BLOCKED'
    throw err
  }
  const family = net.isIP(pinnedIp) === 6 ? 6 : 4
  return (_hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback
    if (options && typeof options === 'object' && options.all) {
      cb(null, [{ address: pinnedIp, family }])
      return
    }
    cb(null, pinnedIp, family)
  }
}

function pinnedHttpsPost(safeUrl, resolvedAddresses, { payload, headers = {}, timeoutMs = 4000, transport = https }) {
  const target = new URL(safeUrl)
  const body = JSON.stringify(payload)
  const pinnedLookup = createPinnedLookup(resolvedAddresses)

  return new Promise((resolve, reject) => {
    let settled = false
    const req = transport.request(
      {
        protocol: 'https:',
        hostname: target.hostname,
        port: target.port ? Number(target.port) : 443,
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        servername: target.hostname,
        lookup: pinnedLookup,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...headers
        }
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          if (settled) return
          settled = true
          const rawBody = Buffer.concat(chunks).toString('utf8')
          const status = res.statusCode || 500
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: res.headers,
            text: async () => rawBody,
            json: async () => JSON.parse(rawBody || '{}')
          })
        })
      }
    )

    req.setTimeout(timeoutMs, () => {
      if (settled) return
      settled = true
      req.destroy(new Error(`Outbound request timed out after ${timeoutMs}ms`))
    })

    req.on('error', (err) => {
      if (settled) return
      settled = true
      reject(err)
    })

    req.write(body)
    req.end()
  })
}

/**
 * Performs an SSRF-safe HTTP POST with pinned DNS lookup, redirect blocking, and bounded timeout.
 */
export async function safeOutboundPost(
  rawUrl,
  provider,
  payload,
  { timeoutMs = 4000, headers = {}, dnsLookup, fetchFn = null, transport = https, env = process.env } = {}
) {
  const { safeUrl, resolvedAddresses } = await resolveValidatedWebhookTarget(rawUrl, provider, {
    dnsLookup,
    env
  })

  const response = fetchFn
    ? await fetchFn(safeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs)
      })
    : await pinnedHttpsPost(safeUrl, resolvedAddresses, { payload, headers, timeoutMs, transport })

  // Block 3xx redirect bypass attempts
  if (response.status >= 300 && response.status < 400) {
    const err = new Error('Outbound redirect blocked by SSRF security policy.')
    err.status = 400
    err.code = 'SSRF_REDIRECT_BLOCKED'
    throw err
  }

  return response
}
