/**
 * Receipt -> sync-kernel-shaped events.
 *
 * Every verified receipt yields exactly one `sync.clock` event. Some types yield
 * additional events:
 *
 * | receipt type                         | extra events                     |
 * |--------------------------------------|----------------------------------|
 * | nx.heartbeat                         | sync.ping                        |
 * | openai.completion                    | sync.budget (tokens)             |
 * | netlify.deploy, netlify.deploy_preview | sync.budget (build time)       |
 * | nx.deny, or status != ok, or action == deny | sync.governor (denied)     |
 *
 * Events are frozen. Their `stamp` is null until the fan-in assigns logical clocks
 * (withStamp). `digest` = sha256(canonicalize(event without digest)).
 */
import { canonicalize, failClosed, ok, sha256Hex } from './_common/integration-api.mjs'
import { DEFAULT_BATCH_BUDGET, NETLIFY_CONTEXTS, REASONS, SUPPORTED_MODELS, SYNC_EVENT_API, SYNC_EVENT_KINDS } from './constants.mjs'
import { heartbeatToPing } from './ping.mjs'
import { deepFreeze, intOrNull, isPlainObject, isoToMs, jsonClone, numOrNull, strOrNull } from './util.mjs'
import { isCommitSha, isIsoTimestamp, validateReceipt } from './validate.mjs'

function shaOrNull(v) {
  return isCommitSha(v) ? v : null
}

function isoOrNull(v) {
  return isIsoTimestamp(v) ? v : null
}

function durationMs(startIso, endIso) {
  const a = isoToMs(startIso)
  const b = isoToMs(endIso)
  if (a === null || b === null || b < a) return null
  return b - a
}

/** Per-type summary extractors. Each returns { ok, data } or { ok: false, field }. */
const EXTRACTORS = Object.freeze({
  'github.push'(p, r) {
    const commits = Array.isArray(p.commits) ? p.commits.length : intOrNull(p.commits)
    return { ok: true, data: { ref: r.ref ?? strOrNull(p.ref, 255), before: shaOrNull(p.before), after: shaOrNull(p.after), commitCount: commits ?? 0, forced: p.forced === true } }
  },
  'github.pull_request'(p) {
    const number = intOrNull(p.number)
    if (number === null || number === 0) return { ok: false, field: 'number' }
    return {
      ok: true,
      data: {
        number,
        prAction: strOrNull(p.action, 64),
        state: p.state === 'open' || p.state === 'closed' ? p.state : null,
        merged: p.merged === true,
        draft: p.draft === true,
        headSha: shaOrNull(p.head?.sha),
        headRef: strOrNull(p.head?.ref, 255),
        baseRef: strOrNull(p.base?.ref, 255),
      },
    }
  },
  'github.workflow_run'(p) {
    const runId = intOrNull(p.id ?? p.runId)
    if (runId === null) return { ok: false, field: 'id' }
    return {
      ok: true,
      data: {
        runId,
        name: strOrNull(p.name, 255),
        runStatus: strOrNull(p.status, 64),
        conclusion: strOrNull(p.conclusion, 64),
        headSha: shaOrNull(p.head_sha),
        headBranch: strOrNull(p.head_branch, 255),
        durationMs: durationMs(p.run_started_at, p.updated_at),
      },
    }
  },
  'netlify.deploy_preview'(p) {
    return netlifyData(p, 'deploy-preview')
  },
  'netlify.deploy'(p) {
    return netlifyData(p, null)
  },
  'openai.completion'(p) {
    // Key names deliberately avoid the substring "token": the shared redactor masks any
    // key matching /token/i, so OpenAI's *_tokens names would arrive as "[REDACTED]".
    const usage = isPlainObject(p.usage) ? p.usage : {}
    const promptTokens = intOrNull(usage.input)
    const completionTokens = intOrNull(usage.output)
    let totalTokens = intOrNull(usage.total)
    if (totalTokens === null && promptTokens !== null && completionTokens !== null) totalTokens = promptTokens + completionTokens
    if (totalTokens === null) return { ok: false, field: 'usage' }
    if (promptTokens !== null && completionTokens !== null && promptTokens + completionTokens !== totalTokens) return { ok: false, field: 'usage' }
    const model = SUPPORTED_MODELS.includes(p.model) ? p.model : 'unknown'
    // This wave only mock completions are legitimate; anything else is recorded as such.
    const origin = p.source === 'mock' ? 'mock' : 'unverified'
    return { ok: true, data: { model, origin, promptTokens, completionTokens, totalTokens } }
  },
  'nx.heartbeat'(p) {
    const res = heartbeatToPing(p)
    if (!res.ok) return { ok: false, field: res.field }
    return { ok: true, data: { tClient: res.ping.tClient, tKernel: res.ping.tKernel, rttMs: res.ping.rttMs } }
  },
  'nx.deny'(p) {
    return { ok: true, data: { effect: strOrNull(p.effect, 64), reason: strOrNull(p.reason, 64) ?? REASONS.denied_side_effect } }
  },
})

function netlifyData(p, forcedContext) {
  const context = forcedContext ?? (NETLIFY_CONTEXTS.includes(p.context) ? p.context : null)
  if (forcedContext && p.context !== undefined && p.context !== forcedContext) return { ok: false, field: 'context' }
  const deployTimeS = numOrNull(p.deploy_time)
  return {
    ok: true,
    data: {
      state: strOrNull(p.state, 64),
      context,
      commitRef: shaOrNull(p.commit_ref),
      branch: strOrNull(p.branch, 255),
      publishedAt: isoOrNull(p.published_at),
      buildMs: deployTimeS !== null && deployTimeS >= 0 ? Math.round(deployTimeS * 1000) : null,
    },
  }
}

/** Deterministic event id from receipt id and kind. */
export function eventIdFor(receiptId, kind) {
  return `nxe_${sha256Hex(`${receiptId}\u0000${kind}`).slice(0, 32)}`
}

export function eventDigest(event) {
  const { digest, ...rest } = event ?? {}
  return sha256Hex(canonicalize(rest))
}

function makeEvent(receipt, kind, data) {
  const event = {
    api: SYNC_EVENT_API,
    id: eventIdFor(receipt.id, kind),
    kind,
    source: receipt.source,
    type: receipt.type,
    receiptId: receipt.id,
    nonce: receipt.nonce,
    ts: receipt.ts,
    tsMs: isoToMs(receipt.ts),
    status: receipt.status ?? 'ok',
    action: receipt.action ?? 'read',
    repo: receipt.repo ?? null,
    ref: receipt.ref ?? null,
    siteId: receipt.siteId ?? null,
    deployId: receipt.deployId ?? null,
    previewUrl: receipt.previewUrl ?? null,
    requestId: receipt.requestId ?? '',
    seed: receipt.seed ?? '',
    stamp: null,
    data: jsonClone(data),
  }
  event.digest = eventDigest(event)
  return deepFreeze(event)
}

/** Return a copy of `event` with logical-clock stamp attached and digest recomputed. */
export function withStamp(event, stamp) {
  if (!isPlainObject(event) || !isPlainObject(stamp)) return null
  const next = { ...event, stamp: jsonClone(stamp) }
  delete next.digest
  next.digest = eventDigest(next)
  return deepFreeze(next)
}

export function isSyncEvent(value) {
  return (
    isPlainObject(value) &&
    value.api === SYNC_EVENT_API &&
    SYNC_EVENT_KINDS.includes(value.kind) &&
    typeof value.id === 'string' &&
    typeof value.receiptId === 'string' &&
    typeof value.digest === 'string' &&
    value.digest === eventDigest(value)
  )
}

/**
 * Map one verified receipt to its sync events.
 * @param {object} receipt verified NxReceipt
 * @param {{ budget?: object }} [options]
 * @returns envelope; output = { events: SyncEvent[] }
 */
export function receiptToEvents(receipt, options = {}) {
  const seed = typeof receipt?.seed === 'string' ? receipt.seed : ''
  const requestId = typeof receipt?.requestId === 'string' ? receipt.requestId : ''
  const check = validateReceipt(receipt)
  if (!check.ok) return failClosed(check.reason, { seed, requestId })
  const extractor = EXTRACTORS[receipt.type]
  if (!extractor) return failClosed(REASONS.unknown_type, { seed, requestId })
  let extracted
  try {
    extracted = extractor(receipt.payloadRedacted, receipt)
  } catch {
    extracted = { ok: false, field: '$' }
  }
  if (!extracted?.ok) return failClosed(REASONS.malformed_input, { seed, requestId })

  const budget = isPlainObject(options?.budget) ? { ...DEFAULT_BATCH_BUDGET, ...options.budget } : DEFAULT_BATCH_BUDGET
  const events = [makeEvent(receipt, 'sync.clock', { summary: extracted.data })]

  if (receipt.type === 'nx.heartbeat') {
    const ping = heartbeatToPing(receipt.payloadRedacted, budget)
    if (ping.ok) events.push(makeEvent(receipt, 'sync.ping', ping.ping))
  }
  if (receipt.type === 'openai.completion') {
    const d = extracted.data
    events.push(makeEvent(receipt, 'sync.budget', { resource: 'tokens', used: d.totalTokens, limit: budget.maxTokens, withinBudget: d.totalTokens <= budget.maxTokens, model: d.model, origin: d.origin }))
  }
  if (receipt.type === 'netlify.deploy' || receipt.type === 'netlify.deploy_preview') {
    const d = extracted.data
    if (d.buildMs !== null) events.push(makeEvent(receipt, 'sync.budget', { resource: 'build_ms', used: d.buildMs, limit: null, withinBudget: true, context: d.context }))
  }
  const denied = receipt.type === 'nx.deny' || (receipt.status ?? 'ok') !== 'ok' || receipt.action === 'deny'
  if (denied) {
    const effect = receipt.type === 'nx.deny' ? extracted.data.effect : null
    const reason = receipt.type === 'nx.deny' ? extracted.data.reason : REASONS.denied_side_effect
    events.push(makeEvent(receipt, 'sync.governor', { effect, reason, receiptStatus: receipt.status ?? 'ok', allowSideEffects: false }))
  }
  return ok('read', { events: Object.freeze(events) }, { seed, requestId, receipt })
}

/** Kinds a receipt type can produce (documentation helper, used in tests). */
export function kindsForType(type) {
  const kinds = ['sync.clock']
  if (type === 'nx.heartbeat') kinds.push('sync.ping')
  if (type === 'openai.completion' || type === 'netlify.deploy' || type === 'netlify.deploy_preview') kinds.push('sync.budget')
  if (type === 'nx.deny') kinds.push('sync.governor')
  return Object.freeze(kinds)
}
