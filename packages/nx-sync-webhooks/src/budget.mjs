/**
 * Budget envelopes.
 *
 * Two kinds of budget apply to receipt-derived events:
 *
 * 1. Skew budget (sync-kernel analogue): abs(skewMs / frameMs) <= maxNormalizedSkew.
 *    Defaults frameMs=1000 and maxNormalizedSkew=0.2 give the ±200ms ceiling.
 *    The ceiling may be tightened but never loosened: a requested
 *    maxNormalizedSkew > 0.2 is refused, not clamped.
 * 2. Batch budget: event count, canonical bytes, events per source, ingest lag,
 *    and OpenAI token usage. Any breach makes the whole batch over budget; the
 *    pipeline then fails closed without emitting a partial batch.
 *
 * Every function is pure and never throws.
 */
import { failClosed, ok } from './_common/integration-api.mjs'
import { DEFAULT_BATCH_BUDGET, MAX_NORMALIZED_SKEW, NX_SOURCES, REASONS } from './constants.mjs'
import { canonicalBytes, isFiniteNumber, isPlainObject } from './util.mjs'

const POSITIVE_INT_FIELDS = Object.freeze(['maxEvents', 'maxBytes', 'maxPerSource', 'maxTokens'])
const POSITIVE_NUM_FIELDS = Object.freeze(['frameMs', 'maxLagMs'])
const UNIT_FIELDS = Object.freeze(['cpuSoftLimit', 'glitchSoftLimit'])

/** skewMs / frameMs, or null when frameMs is not a positive finite number. */
export function normalizeSkew(skewMs, frameMs = DEFAULT_BATCH_BUDGET.frameMs) {
  if (!isFiniteNumber(skewMs) || !isFiniteNumber(frameMs) || frameMs <= 0) return null
  return skewMs / frameMs
}

/**
 * Check one skew sample. Invalid input is out of budget (fail closed).
 * @returns {{ skewMs, normalizedSkew, withinBudget, mode }}
 */
export function checkSkewBudget(skewMs, budget = DEFAULT_BATCH_BUDGET) {
  const cfg = isPlainObject(budget) ? { ...DEFAULT_BATCH_BUDGET, ...budget } : DEFAULT_BATCH_BUDGET
  const limit = isFiniteNumber(cfg.maxNormalizedSkew) ? Math.min(cfg.maxNormalizedSkew, MAX_NORMALIZED_SKEW) : MAX_NORMALIZED_SKEW
  const normalizedSkew = normalizeSkew(skewMs, cfg.frameMs)
  const withinBudget = normalizedSkew !== null && Math.abs(normalizedSkew) <= limit
  return Object.freeze({
    skewMs: isFiniteNumber(skewMs) ? skewMs : null,
    normalizedSkew,
    withinBudget,
    mode: withinBudget ? 'aligned' : 'safe_viz',
  })
}

/** The absolute skew ceiling in ms implied by an envelope. */
export function skewCeilingMs(budget = DEFAULT_BATCH_BUDGET) {
  const cfg = isPlainObject(budget) ? { ...DEFAULT_BATCH_BUDGET, ...budget } : DEFAULT_BATCH_BUDGET
  return cfg.frameMs * Math.min(cfg.maxNormalizedSkew, MAX_NORMALIZED_SKEW)
}

/**
 * Validate and freeze a budget envelope from a partial override.
 * @returns envelope with output = { budget } or fail_closed/malformed_input|over_budget.
 */
export function createBudgetEnvelope(partial = {}, { seed = '', requestId = '' } = {}) {
  if (partial !== undefined && partial !== null && !isPlainObject(partial)) return failClosed(REASONS.malformed_input, { seed, requestId })
  const cfg = { ...DEFAULT_BATCH_BUDGET, ...(partial ?? {}) }
  for (const key of Object.keys(partial ?? {})) {
    if (!(key in DEFAULT_BATCH_BUDGET)) return failClosed(REASONS.malformed_input, { seed, requestId })
  }
  for (const key of POSITIVE_INT_FIELDS) {
    if (!Number.isInteger(cfg[key]) || cfg[key] <= 0) return failClosed(REASONS.malformed_input, { seed, requestId })
  }
  for (const key of POSITIVE_NUM_FIELDS) {
    if (!isFiniteNumber(cfg[key]) || cfg[key] <= 0) return failClosed(REASONS.malformed_input, { seed, requestId })
  }
  for (const key of UNIT_FIELDS) {
    if (!isFiniteNumber(cfg[key]) || cfg[key] <= 0 || cfg[key] > 1) return failClosed(REASONS.malformed_input, { seed, requestId })
  }
  if (!isFiniteNumber(cfg.maxNormalizedSkew) || cfg.maxNormalizedSkew <= 0) return failClosed(REASONS.malformed_input, { seed, requestId })
  // Never loosen the sync gate.
  if (cfg.maxNormalizedSkew > MAX_NORMALIZED_SKEW) return failClosed(REASONS.over_budget, { seed, requestId })
  if (cfg.maxPerSource > cfg.maxEvents) return failClosed(REASONS.malformed_input, { seed, requestId })
  return ok('read', { budget: Object.freeze(cfg) }, { seed, requestId })
}

/**
 * Token usage carried by a `sync.budget` event with resource `tokens` (0 otherwise).
 * Only the budget event counts, so a completion is never double-counted through its
 * companion `sync.clock` event.
 */
export function tokenUsageOf(event) {
  if (!isPlainObject(event) || event.kind !== 'sync.budget' || event.data?.resource !== 'tokens') return 0
  const used = event.data.used
  return Number.isInteger(used) && used >= 0 ? used : 0
}

/**
 * Evaluate a batch of events against an envelope.
 * @param {Array<object>} events sync events (see events.mjs)
 * @param {object} budget frozen envelope (createBudgetEnvelope().output.budget)
 * @param {{ nowMs?: number }} [options] nowMs enables the lag check
 * @returns frozen { withinBudget, breaches: [{ code, limit, actual, source? }], totals }
 */
export function evaluateBatchBudget(events, budget = DEFAULT_BATCH_BUDGET, options = {}) {
  const cfg = isPlainObject(budget) ? { ...DEFAULT_BATCH_BUDGET, ...budget } : DEFAULT_BATCH_BUDGET
  const breaches = []
  if (!Array.isArray(events)) {
    breaches.push({ code: REASONS.malformed_input, limit: null, actual: null })
    return freezeReport(false, breaches, emptyTotals())
  }
  const perSource = Object.fromEntries(NX_SOURCES.map((s) => [s, 0]))
  let bytes = 0
  let tokens = 0
  let maxLagMs = 0
  let maxAbsSkewMs = 0
  const nowMs = options?.nowMs
  for (const event of events) {
    if (!isPlainObject(event) || !(event.source in perSource)) {
      breaches.push({ code: REASONS.malformed_input, limit: null, actual: null })
      continue
    }
    perSource[event.source] += 1
    bytes += canonicalBytes(event)
    tokens += tokenUsageOf(event)
    if (isFiniteNumber(nowMs) && isFiniteNumber(event.tsMs)) maxLagMs = Math.max(maxLagMs, nowMs - event.tsMs)
    if (event.kind === 'sync.ping' && isFiniteNumber(event.data?.skewMs)) maxAbsSkewMs = Math.max(maxAbsSkewMs, Math.abs(event.data.skewMs))
  }
  if (events.length > cfg.maxEvents) breaches.push({ code: 'max_events', limit: cfg.maxEvents, actual: events.length })
  if (bytes > cfg.maxBytes) breaches.push({ code: 'max_bytes', limit: cfg.maxBytes, actual: bytes })
  for (const source of NX_SOURCES) {
    if (perSource[source] > cfg.maxPerSource) breaches.push({ code: 'max_per_source', limit: cfg.maxPerSource, actual: perSource[source], source })
  }
  if (tokens > cfg.maxTokens) breaches.push({ code: 'max_tokens', limit: cfg.maxTokens, actual: tokens })
  if (isFiniteNumber(nowMs) && maxLagMs > cfg.maxLagMs) breaches.push({ code: 'max_lag_ms', limit: cfg.maxLagMs, actual: maxLagMs })
  const ceiling = skewCeilingMs(cfg)
  if (maxAbsSkewMs > ceiling) breaches.push({ code: 'max_skew_ms', limit: ceiling, actual: maxAbsSkewMs })
  const totals = { events: events.length, bytes, tokens, maxLagMs, maxAbsSkewMs, perSource }
  return freezeReport(breaches.length === 0, breaches, totals)
}

function emptyTotals() {
  return { events: 0, bytes: 0, tokens: 0, maxLagMs: 0, maxAbsSkewMs: 0, perSource: Object.fromEntries(NX_SOURCES.map((s) => [s, 0])) }
}

function freezeReport(withinBudget, breaches, totals) {
  return Object.freeze({
    withinBudget,
    breaches: Object.freeze(breaches.map((b) => Object.freeze({ ...b }))),
    totals: Object.freeze({ ...totals, perSource: Object.freeze({ ...totals.perSource }) }),
  })
}

/**
 * Remaining headroom per limit (negative when breached). Useful for back-pressure.
 */
export function budgetHeadroom(report, budget = DEFAULT_BATCH_BUDGET) {
  const cfg = isPlainObject(budget) ? { ...DEFAULT_BATCH_BUDGET, ...budget } : DEFAULT_BATCH_BUDGET
  const t = report?.totals ?? emptyTotals()
  const maxPer = Math.max(0, ...Object.values(t.perSource ?? {}))
  return Object.freeze({
    events: cfg.maxEvents - (t.events ?? 0),
    bytes: cfg.maxBytes - (t.bytes ?? 0),
    perSource: cfg.maxPerSource - maxPer,
    tokens: cfg.maxTokens - (t.tokens ?? 0),
    lagMs: cfg.maxLagMs - (t.maxLagMs ?? 0),
    skewMs: skewCeilingMs(cfg) - (t.maxAbsSkewMs ?? 0),
  })
}
