/**
 * Lag and skew metrics. Pure functions over numbers and sync events; no clocks read,
 * no state kept, nothing thrown. Empty or invalid input yields null statistics.
 *
 * Definitions
 * - lagMs(event, observedMs)       = observedMs - event.tsMs (ingest lag; >= 0 normally)
 * - pairwise source skew           = lastTs[a] - lastTs[b] (how far source a's newest
 *                                    receipt is ahead of source b's newest receipt)
 * - ping skew                      = data.skewMs of sync.ping events (sync-kernel formula)
 * - jitter                         = mean absolute difference of consecutive values
 * - percentile                     = nearest-rank on a sorted copy (deterministic)
 */
import { NX_SOURCES, SYNC_BUDGET_MS } from './constants.mjs'
import { isFiniteNumber, isPlainObject } from './util.mjs'

function finiteValues(values) {
  return Array.isArray(values) ? values.filter(isFiniteNumber) : []
}

export function mean(values) {
  const v = finiteValues(values)
  if (!v.length) return null
  let s = 0
  for (const x of v) s += x
  return s / v.length
}

export function variance(values) {
  const v = finiteValues(values)
  if (!v.length) return null
  const m = mean(v)
  let s = 0
  for (const x of v) s += (x - m) * (x - m)
  return s / v.length
}

export function stddev(values) {
  const vr = variance(values)
  return vr === null ? null : Math.sqrt(vr)
}

/** Nearest-rank percentile, p in [0, 100]. */
export function percentile(values, p) {
  const v = finiteValues(values).sort((a, b) => a - b)
  if (!v.length || !isFiniteNumber(p) || p < 0 || p > 100) return null
  if (p === 0) return v[0]
  const rank = Math.ceil((p / 100) * v.length)
  return v[Math.min(v.length, Math.max(1, rank)) - 1]
}

export function median(values) {
  return percentile(values, 50)
}

/** Exponentially weighted moving average series; alpha in (0, 1]. */
export function ewma(values, alpha = 0.2) {
  const v = finiteValues(values)
  if (!v.length || !isFiniteNumber(alpha) || alpha <= 0 || alpha > 1) return []
  const out = [v[0]]
  for (let i = 1; i < v.length; i += 1) out.push(alpha * v[i] + (1 - alpha) * out[i - 1])
  return out
}

export function jitter(values) {
  const v = finiteValues(values)
  if (v.length < 2) return null
  let s = 0
  for (let i = 1; i < v.length; i += 1) s += Math.abs(v[i] - v[i - 1])
  return s / (v.length - 1)
}

/**
 * Histogram with explicit ascending upper bounds; values above the last bound go to +Inf.
 * @returns array of { le, count } (le = null for +Inf)
 */
export function histogram(values, bounds) {
  const b = finiteValues(bounds).slice().sort((x, y) => x - y)
  const counts = new Array(b.length + 1).fill(0)
  for (const x of finiteValues(values)) {
    let i = 0
    while (i < b.length && x > b[i]) i += 1
    counts[i] += 1
  }
  return counts.map((count, i) => Object.freeze({ le: i < b.length ? b[i] : null, count }))
}

/** Number of |values| strictly greater than limit. */
export function countBreaches(values, limit = SYNC_BUDGET_MS) {
  if (!isFiniteNumber(limit) || limit < 0) return finiteValues(values).length
  return finiteValues(values).filter((x) => Math.abs(x) > limit).length
}

/** Five-number style summary. */
export function summarize(values) {
  const v = finiteValues(values)
  if (!v.length) return Object.freeze({ count: 0, min: null, max: null, mean: null, p50: null, p90: null, p99: null, stddev: null })
  return Object.freeze({
    count: v.length,
    min: Math.min(...v),
    max: Math.max(...v),
    mean: mean(v),
    p50: percentile(v, 50),
    p90: percentile(v, 90),
    p99: percentile(v, 99),
    stddev: stddev(v),
  })
}

export function lagMs(event, observedMs) {
  if (!isPlainObject(event) || !isFiniteNumber(event.tsMs) || !isFiniteNumber(observedMs)) return null
  return observedMs - event.tsMs
}

/**
 * Lag summary for events observed at `observedMs` (single batch) or with a per-event
 * observation map { [eventId or receiptId]: ms }.
 */
export function lagSummary(events, observed, { limitMs = 5 * 60 * 1000 } = {}) {
  const list = Array.isArray(events) ? events : []
  const lags = []
  for (const e of list) {
    const at = isFiniteNumber(observed) ? observed : isPlainObject(observed) ? (observed[e?.id] ?? observed[e?.receiptId]) : undefined
    const l = lagMs(e, at)
    if (l !== null) lags.push(l)
  }
  const s = summarize(lags)
  return Object.freeze({ ...s, overLimit: countBreaches(lags, limitMs), negative: lags.filter((x) => x < 0).length })
}

/** Newest tsMs per source. Sources without events are null. */
export function lastSeenBySource(events) {
  const out = Object.fromEntries(NX_SOURCES.map((s) => [s, null]))
  for (const e of Array.isArray(events) ? events : []) {
    if (!isPlainObject(e) || !(e.source in out) || !isFiniteNumber(e.tsMs)) continue
    if (out[e.source] === null || e.tsMs > out[e.source]) out[e.source] = e.tsMs
  }
  return Object.freeze(out)
}

/**
 * Pairwise skew matrix between sources: matrix[a][b] = lastSeen[a] - lastSeen[b],
 * null when either side has no events.
 */
export function sourceSkewMatrix(events) {
  const last = lastSeenBySource(events)
  const matrix = {}
  for (const a of NX_SOURCES) {
    matrix[a] = {}
    for (const b of NX_SOURCES) {
      matrix[a][b] = last[a] === null || last[b] === null ? null : last[a] - last[b]
    }
    Object.freeze(matrix[a])
  }
  return Object.freeze(matrix)
}

/** Largest absolute pairwise source skew, or null with fewer than two active sources. */
export function maxSourceSkewMs(events) {
  const last = Object.values(lastSeenBySource(events)).filter(isFiniteNumber)
  if (last.length < 2) return null
  return Math.max(...last) - Math.min(...last)
}

/** Skew values of sync.ping events in order. */
export function pingSkews(events) {
  const out = []
  for (const e of Array.isArray(events) ? events : []) {
    if (isPlainObject(e) && e.kind === 'sync.ping' && isFiniteNumber(e.data?.skewMs)) out.push(e.data.skewMs)
  }
  return out
}

/**
 * Inter-arrival gaps (ms) per source, ordered by tsMs. Useful to spot stalled sources.
 */
export function interArrivalBySource(events) {
  const bySource = Object.fromEntries(NX_SOURCES.map((s) => [s, []]))
  for (const e of Array.isArray(events) ? events : []) {
    if (isPlainObject(e) && e.source in bySource && isFiniteNumber(e.tsMs) && e.kind === 'sync.clock') bySource[e.source].push(e.tsMs)
  }
  const out = {}
  for (const s of NX_SOURCES) {
    const ts = bySource[s].sort((a, b) => a - b)
    const gaps = []
    for (let i = 1; i < ts.length; i += 1) gaps.push(ts[i] - ts[i - 1])
    out[s] = Object.freeze(gaps)
  }
  return Object.freeze(out)
}

/** Sources whose newest event is older than `staleMs` at `nowMs`. */
export function staleSources(events, nowMs, staleMs) {
  if (!isFiniteNumber(nowMs) || !isFiniteNumber(staleMs) || staleMs < 0) return Object.freeze([])
  const last = lastSeenBySource(events)
  return Object.freeze(NX_SOURCES.filter((s) => last[s] !== null && nowMs - last[s] > staleMs))
}

/** One-shot batch metrics report used by the pipeline. */
export function batchMetrics(events, nowMs, { lagLimitMs, skewLimitMs = SYNC_BUDGET_MS } = {}) {
  const skews = pingSkews(events)
  return Object.freeze({
    lag: lagSummary(events, nowMs, lagLimitMs !== undefined ? { limitMs: lagLimitMs } : undefined),
    pingSkew: Object.freeze({ ...summarize(skews), breaches: countBreaches(skews, skewLimitMs), jitter: jitter(skews) }),
    sourceSkew: sourceSkewMatrix(events),
    maxSourceSkewMs: maxSourceSkewMs(events),
    lastSeen: lastSeenBySource(events),
  })
}
