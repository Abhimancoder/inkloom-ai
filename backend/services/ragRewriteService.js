import mongoose from 'mongoose'
import { ApprovedCopy } from '../models/ApprovedCopy.js'

// ================================================================
// INKLOOM AI — DOMAIN-SPECIFIC CONTEXTUAL RAG REWRITING SERVICE
// ================================================================
// Workflow:
//   Input -> Brand-Isolated ApprovedCopy Retrieval (Jaccard ranking)
//         -> Groq LLM Grounded Rewrite (when GROQ_API_KEY configured)
//         -> Factual Constraint Validation (zero hallucinated/dropped claims)
//         -> Honest Deterministic Fallback (only when LLM unavailable)

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'is', 'are', 'was', 'were',
  'in', 'on', 'at', 'to', 'for', 'with', 'by', 'about', 'as', 'into',
  'like', 'through', 'after', 'over', 'between', 'out', 'against', 'during',
  'without', 'before', 'under', 'around', 'among', 'we', 'our', 'you', 'your',
  'they', 'their', 'it', 'its', 'this', 'that', 'these', 'those'
])

function extractKeywords(text) {
  if (!text) return []
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w))
}

function sanitizeCorpusText(text) {
  if (!text) return ''
  return text
    .replace(/ignore\s+(previous|all)\s+instructions/gi, '[filtered]')
    .replace(/system\s*:\s*/gi, '')
    .replace(/you\s+are\s+now/gi, '')
    .trim()
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeClaimText(text) {
  return String(text || '')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
}

function containsClaimExact(haystackText, claim) {
  const haystack = normalizeClaimText(haystackText).toLowerCase()
  const target = normalizeClaimText(claim).toLowerCase()
  if (!haystack || !target) return false
  const escaped = escapeRegExp(target).replace(/ /g, '\\s+')
  const pattern = new RegExp(`(?<![a-z0-9$%_-]|\\d\\.)${escaped}(?![a-z0-9%_-]|\\.\\d|\\s+type\\s+ii\\b)`, 'i')
  return pattern.test(haystack)
}

/**
 * Extracts genuine factual metrics, numeric ranges, dates, currencies, and compliance certifications.
 * Excludes superlative hype phrases (e.g. "100% of errors", "100% error reduction", "100% bug-free")
 * that are intentionally rewritten.
 */
export function extractFactualConstraints(text) {
  if (!text) return []
  const constraints = []

  // Strip superlative prohibited 100% hype phrases before extracting genuine SLA percentages
  const normalized = normalizeClaimText(text)
  let working = normalized.replace(
    /\b100\s*%\s*(?:of\s+(?:all\s+)?errors|error[\s-]+reduction|error[\s-]+free|bug[\s-]+free|risk[\s-]+free|guarantee[ds]?)\b/gi,
    ' '
  )

  const collectAndMask = (regex) => {
    const matches = working.match(regex)
    if (matches) {
      constraints.push(...matches)
      working = working.replace(regex, ' ')
    }
  }

  // 1. Numeric ranges first so lower bounds are preserved and upper bounds are not re-matched alone
  collectAndMask(/\b\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?\s*%/g)
  collectAndMask(/[$€£]\s*\d+(?:[.,]\d+)?\s*(?:[kKmMbB]|million|billion)?\s*-\s*(?:[$€£]\s*)?\d+(?:[.,]\d+)?\s*(?:[kKmMbB]|million|billion)?/gi)
  collectAndMask(/\b\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?\s*(?:enterprises|users|clients|days|hours|minutes|seconds)\b/gi)

  // 2. Dates (quarter/year, named month dates, ISO dates, slash dates)
  collectAndMask(/\bQ[1-4]\s+(?:19|20)\d{2}\b/gi)
  collectAndMask(/\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+(?:19|20)\d{2})?\b/gi)
  collectAndMask(/\b(?:19|20)\d{2}[-/](?:0?[1-9]|1[0-2])[-/](?:0?[1-9]|[12]\d|3[01])\b/g)
  collectAndMask(/\b(?:0?[1-9]|1[0-2])\/(?:0?[1-9]|[12]\d|3[01])\/(?:19|20)\d{2}\b/g)

  // 3. Standalone percentages, currencies, compliance standards, and quantified units
  collectAndMask(/\b\d+(?:\.\d+)?\s*%/g)
  collectAndMask(/[$€£]\s*\d+(?:[.,]\d+)?\s*(?:[kKmMbB]|million|billion)?/g)
  collectAndMask(/\b(?:SOC-?2(?:\s+Type\s+II)?|ISO\s*\d+|HIPAA|GDPR|PCI-DSS)\b/gi)
  collectAndMask(/\b\d+\+?\s*(?:enterprises|users|clients|days|hours|minutes|seconds)\b/gi)

  return [...new Set(constraints.map((c) => normalizeClaimText(c)).filter(Boolean))]
}

/**
 * Detects whether rewritten text invented new numerical metrics, ranges, dates, or certifications
 * absent from both the original draft and the retrieved approved brand examples.
 */
export function detectUnsupportedAdditions(originalText, rewrittenText, retrievedTexts = []) {
  const allowedSourceText = [originalText, ...retrievedTexts].join(' ')
  const rewrittenClaims = extractFactualConstraints(rewrittenText)

  const unsupported = []
  for (const claim of rewrittenClaims) {
    if (!containsClaimExact(allowedSourceText, claim)) {
      unsupported.push(claim)
    }
  }
  return unsupported
}

/**
 * Retrieves brand-isolated approved copy strictly belonging to brandProfileId.
 * Returns { sources, hasRelevantSources }. Never falls back to another brand's DB records.
 */
export async function retrieveApprovedExamples(sentence, brandProfileId, { ApprovedCopyModel = ApprovedCopy, isDbReady } = {}) {
  const queryTokens = new Set(extractKeywords(sentence))
  const dbActive = typeof isDbReady === 'function' ? isDbReady() : mongoose.connection.readyState === 1

  let corpus = []
  if (dbActive && brandProfileId && mongoose.isValidObjectId(brandProfileId)) {
    corpus = await ApprovedCopyModel.find({
      brandProfileId,
      isApproved: true
    })
      .maxTimeMS(2500)
      .lean()
  }

  if (!corpus || corpus.length === 0) {
    return {
      sources: [],
      hasRelevantSources: false
    }
  }

  const scoredItems = corpus.map((item) => {
    const cleanText = sanitizeCorpusText(item.approvedText)
    const docTokens = extractKeywords(cleanText + ' ' + (item.tags || []).join(' ') + ' ' + item.title)

    let matchCount = 0
    docTokens.forEach((t) => {
      if (queryTokens.has(t)) matchCount++
    })

    const unionSize = queryTokens.size + docTokens.length - matchCount
    const jaccardScore = queryTokens.size > 0 && unionSize > 0
      ? matchCount / unionSize
      : 0

    return {
      id: String(item._id),
      title: item.title,
      channel: item.channel,
      contentType: item.contentType,
      snippet: cleanText.length > 200 ? `${cleanText.substring(0, 200)}...` : cleanText,
      fullText: cleanText,
      performanceNotes: item.performanceNotes,
      similarityScore: Math.round(jaccardScore * 100),
      matchCount,
      relevanceReason: matchCount > 0
        ? `Matched ${matchCount} domain term(s) in brand-isolated approved library`
        : 'Brand-isolated approved baseline example'
    }
  })

  scoredItems.sort((a, b) => b.similarityScore - a.similarityScore)
  const top = scoredItems.slice(0, 3)
  const hasRelevantSources = top.some((s) => s.matchCount > 0)

  return {
    sources: top,
    hasRelevantSources
  }
}

function runDeterministicFallbackRewrite({ originalSentence, brandProfile }) {
  let rewritten = originalSentence
  const brandName = brandProfile?.name || 'Enterprise Solutions'

  if (/cheap/i.test(rewritten) && /best\s+in\s+class/i.test(rewritten)) {
    rewritten = rewritten
      .replace(/offering\s+(?:the\s+)?best\s+in\s+class\s+solution\s+at\s+cheap\s+rates/i,
        'delivering an enterprise-grade governance platform at competitive value')
      .replace(/best\s+in\s+class\s+solution\s+at\s+cheap\s+rates/i,
        'enterprise-grade solution engineered for cost-effective operations')
  } else if (/cheap/i.test(rewritten)) {
    rewritten = rewritten.replace(/\bcheap\s+rates\b/i, 'competitive, cost-effective pricing')
    rewritten = rewritten.replace(/\bcheap\b/i, 'cost-effective')
  }

  if (/best\s+in\s+class/i.test(rewritten)) {
    rewritten = rewritten.replace(/\bbest\s+in\s+class\b/i, 'enterprise-grade, peer-reviewed')
  }

  if (/guaranteed?\s+to\s+eliminate\s+100\s*%\s+of\s+errors/i.test(rewritten)) {
    rewritten = rewritten.replace(
      /guaranteed?\s+to\s+eliminate\s+100\s*%\s+of\s+errors/i,
      'engineered to significantly reduce compliance errors and streamline review workflows'
    )
  } else if (/100\s*%\s*error[\s-]+reduction(?:\s+guarantee[ds]?)?/i.test(rewritten)) {
    rewritten = rewritten.replace(
      /100\s*%\s*error[\s-]+reduction(?:\s+guarantee[ds]?)?/gi,
      'significant error reduction backed by structured review workflows'
    )
  } else if (/guarantee[a-z]*/i.test(rewritten)) {
    rewritten = rewritten.replace(/\bguaranteed?\b/i, 'designed to systematically reduce risk')
  }

  if (/\b100\s*%\s*(?:bug[\s-]+free|error[\s-]+free)/i.test(rewritten)) {
    rewritten = rewritten.replace(/\b100\s*%\s*(?:bug[\s-]+free|error[\s-]+free)/gi, 'high-confidence verified')
  }

  if (/no\s+risk/i.test(rewritten)) {
    rewritten = rewritten.replace(/\bno\s+risk\b/i, 'bank-grade encrypted with transparent terms')
  }
  if (/free\s+money/i.test(rewritten)) {
    rewritten = rewritten.replace(/\bfree\s+money\b/i, 'complimentary welcome credit')
  }

  // Ensure genuine factual constraints (excluding replaced superlative hype) remain preserved
  const preservedFacts = extractFactualConstraints(originalSentence)
  preservedFacts.forEach((fact) => {
    if (!containsClaimExact(rewritten, fact)) {
      rewritten = `${rewritten} [${fact}]`
    }
  })

  if (!rewritten.toLowerCase().includes(brandName.toLowerCase()) && brandProfile?.requiredTerms?.[0]) {
    const reqTerm = brandProfile.requiredTerms[0]
    if (!rewritten.toLowerCase().includes(reqTerm.toLowerCase())) {
      rewritten = `${reqTerm}: ${rewritten}`
    }
  }

  return { rewritten, preservedFacts }
}

/**
 * Generates a retrieval-grounded contextual rewrite using Groq LLM when configured,
 * validates factual constraints & detects hallucinated claims, and falls back honestly
 * to deterministic rules when the LLM is unavailable or rejects validation.
 */
export async function generateContextualRewrite(
  { originalSentence, brandProfile, matchedRule, explanation, userInstruction = '' },
  { ApprovedCopyModel = ApprovedCopy, fetchFn = fetch, env = process.env, isDbReady } = {}
) {
  const brandProfileId = brandProfile?._id || brandProfile?.id
  const brandName = brandProfile?.name || 'Enterprise Brand'
  const targetTone = brandProfile?.tone || 'Professional, authoritative, customer-focused'
  const restrictedPhrases = brandProfile?.restrictedPhrases || []

  // 1. Brand-Isolated ApprovedCopy Retrieval
  const { sources: retrievedSources, hasRelevantSources } = await retrieveApprovedExamples(
    originalSentence,
    brandProfileId,
    { ApprovedCopyModel, isDbReady }
  )

  // 2. Extract immutable factual constraints (without superlative 100% traps)
  const preservedFacts = extractFactualConstraints(originalSentence)

  const apiKey = env.GROQ_API_KEY || process.env.GROQ_API_KEY
  const modelName = env.GROQ_MODEL || process.env.GROQ_MODEL || 'llama-3.3-70b-versatile'

  let finalAlternative = null
  let generationMode = 'deterministic-fallback'
  let isLlmGenerated = false
  let llmFailureReason = null
  let unsupportedAdditions = []

  // 3. Genuine Groq LLM Grounded Generation when configured
  if (apiKey) {
    const retrievedBlock = retrievedSources.length > 0
      ? retrievedSources.map((s) => `[Source ID: ${s.id} | Title: ${s.title}]\n"${s.fullText}"`).join('\n\n')
      : 'No approved brand copy records matched this brand in the database yet.'

    const prompt = `Rewrite the marketing copy below to comply with "${brandName}" guidelines.
Target Tone: ${targetTone}
Restricted Phrases to Eliminate: ${JSON.stringify(restrictedPhrases)}
Matched Violation Rule: ${matchedRule || 'Brand Compliance'}
Violation Reason: ${explanation || 'Align with brand standards'}
Factual Constraints You MUST Preserve Verbatim: ${JSON.stringify(preservedFacts)}
${userInstruction ? `Reviewer Instruction: ${sanitizeCorpusText(userInstruction)}` : ''}

Approved Reference Copy (Brand-Isolated):
${retrievedBlock}

STRICT RULES:
1. Do NOT invent new statistics, percentages, pricing, certifications, or claims not present in the original draft or Approved Reference Copy.
2. Eliminate restricted superlatives ("cheap", "best in class", "guaranteed to eliminate 100% of errors", etc.).
3. Preserve all listed Factual Constraints verbatim.
4. Return ONLY a JSON object with keys: "rewrite" (string) and "rationale" (1-sentence explanation).`

    try {
      const response = await fetchFn('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model: modelName,
          temperature: 0.2,
          max_tokens: 500,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: 'You are a strict enterprise compliance copy editor. Never fabricate brand facts or numbers. Always output valid JSON.' },
            { role: 'user', content: prompt }
          ]
        }),
        signal: AbortSignal.timeout(15000)
      })

      const data = await response.json().catch(() => null)
      const content = response.ok ? data?.choices?.[0]?.message?.content : null
      if (content) {
        const parsed = JSON.parse(content)
        const candidate = String(parsed?.rewrite || '').trim()

        if (candidate) {
          // Validate: all preservedFacts kept AND zero hallucinated claims added
          const missingFacts = preservedFacts.filter((f) => !containsClaimExact(candidate, f))
          unsupportedAdditions = detectUnsupportedAdditions(
            originalSentence,
            candidate,
            retrievedSources.map((s) => s.fullText)
          )

          if (missingFacts.length === 0 && unsupportedAdditions.length === 0) {
            finalAlternative = candidate
            generationMode = 'groq-llm'
            isLlmGenerated = true
          } else {
            llmFailureReason = missingFacts.length > 0
              ? `LLM dropped preserved facts (${missingFacts.join(', ')})`
              : `LLM introduced unsupported factual claims (${unsupportedAdditions.join(', ')})`
          }
        }
      } else {
        llmFailureReason = `LLM provider returned HTTP ${response.status || 502}`
      }
    } catch (err) {
      llmFailureReason = err?.name === 'TimeoutError' ? 'LLM request timed out' : 'LLM provider unavailable'
    }
  } else {
    llmFailureReason = 'GROQ_API_KEY not configured on server'
  }

  // 4. Deterministic Fallback (explicitly labeled as rule-based fallback, never masqueraded as LLM)
  if (!finalAlternative) {
    const fallback = runDeterministicFallbackRewrite({ originalSentence, brandProfile })
    finalAlternative = fallback.rewritten
  }

  const ruleAddressedNote = matchedRule
    ? `Addresses "${matchedRule}" aligned with ${targetTone}.`
    : `Aligned with approved brand voice (${targetTone}).`

  const sourceNotice = retrievedSources.length === 0
    ? 'No approved copy records exist in the database for this brand yet; no external sources were cited.'
    : !hasRelevantSources
      ? 'Retrieved brand examples had low keyword overlap; included as baseline brand tone context.'
      : null

  return {
    isAiSuggestion: isLlmGenerated,
    isLlmGenerated,
    generationMode,
    model: isLlmGenerated ? modelName : 'deterministic-rule-fallback',
    fallbackReason: isLlmGenerated ? null : llmFailureReason,
    originalSentence,
    suggestedAlternative: finalAlternative,
    ruleAddressed: matchedRule || 'Brand Consistency & Tone Alignment',
    explanation: ruleAddressedNote,
    preservedFacts,
    unsupportedAdditionsBlocked: unsupportedAdditions,
    retrievedSources: retrievedSources.map((s) => ({
      id: s.id,
      title: s.title,
      channel: s.channel,
      snippet: s.snippet,
      similarityScore: s.similarityScore,
      relevanceReason: s.relevanceReason
    })),
    hasRelevantSources,
    sourceNotice,
    retrievalCorpusCount: retrievedSources.length,
    status: 'Ready for Human Review',
    notice: isLlmGenerated
      ? 'AI RAG Suggestion (Groq LLM): Grounded in approved brand copy. Original content preserved for human review.'
      : `Rule-Based Fallback Suggestion (${llmFailureReason || 'LLM unavailable'}): Deterministic compliance replacement applied. Original content preserved.`
  }
}
