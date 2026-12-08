/**
 * Logical clocks for receipt-derived sync events.
 *
 * Three complementary clocks, all pure (inputs are never mutated, outputs are frozen):
 *
 * - Lamport scalar clock: total order consistent with causality.
 * - Vector clock keyed by source (github, netlify, openai, nx, or any node id):
 *   detects concurrency between sources.
 * - Hybrid logical clock (HLC, Kulkarni et al.): wall-clock-like timestamps that never
 *   go backwards. Remote stamps further ahead than `maxDriftMs` are refused
 *   (`clock_drift`) instead of dragging the local clock forward.
 *
 * None of these read a real clock. Wall time is always passed in.
 *
 * This is the analogue of sync-kernel's SyncClock (monotonic + wall + ticks), but
 * deterministic: receipts carry their own ISO timestamps and we never call Date.now.
 */
import { DEFAULT_MAX_DRIFT_MS, REASONS } from './constants.mjs'
import { isFiniteNumber, isPlainObject } from './util.mjs'

// ---------------------------------------------------------------- Lamport

export function lamportZero() {
  return 0
}

/** Local event: counter + 1. Invalid input restarts from 0. */
export function lamportTick(counter) {
  return Number.isInteger(counter) && counter >= 0 ? counter + 1 : 1
}

/** Receive: max(local, remote) + 1. */
export function lamportMerge(local, remote) {
  const l = Number.isInteger(local) && local >= 0 ? local : 0
  const r = Number.isInteger(remote) && remote >= 0 ? remote : 0
  return Math.max(l, r) + 1
}

// ----------------------------------------------------------- Vector clock

const NODE_RE = /^[a-z][a-z0-9_.-]{0,63}$/

export function isNodeId(value) {
  return typeof value === 'string' && NODE_RE.test(value)
}

/** Sanitise an arbitrary value into a vector clock (drops bad entries). */
export function vcFrom(value) {
  const out = {}
  if (!isPlainObject(value)) return Object.freeze(out)
  for (const key of Object.keys(value).sort()) {
    const n = value[key]
    if (isNodeId(key) && Number.isInteger(n) && n > 0) out[key] = n
  }
  return Object.freeze(out)
}

export function vcEmpty() {
  return Object.freeze({})
}

export function vcIncrement(vc, node) {
  const base = vcFrom(vc)
  if (!isNodeId(node)) return base
  const out = { ...base, [node]: (base[node] ?? 0) + 1 }
  return vcFrom(out)
}

export function vcMerge(a, b) {
  const x = vcFrom(a)
  const y = vcFrom(b)
  const out = { ...x }
  for (const [k, v] of Object.entries(y)) out[k] = Math.max(out[k] ?? 0, v)
  return vcFrom(out)
}

/**
 * Compare two vector clocks.
 * @returns 'equal' | 'before' | 'after' | 'concurrent'
 */
export function vcCompare(a, b) {
  const x = vcFrom(a)
  const y = vcFrom(b)
  let less = false
  let greater = false
  for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
    const xv = x[k] ?? 0
    const yv = y[k] ?? 0
    if (xv < yv) less = true
    if (xv > yv) greater = true
  }
  if (less && greater) return 'concurrent'
  if (less) return 'before'
  if (greater) return 'after'
  return 'equal'
}

/** Sum of all components; a cheap monotone summary used in metrics. */
export function vcWeight(vc) {
  return Object.values(vcFrom(vc)).reduce((acc, n) => acc + n, 0)
}

// --------------------------------------------------- Hybrid logical clock

/** HLC timestamp { l: wall-ish ms, c: logical counter }. */
export function hlcZero() {
  return Object.freeze({ l: 0, c: 0 })
}

export function isHlc(value) {
  return isPlainObject(value) && Number.isInteger(value.l) && value.l >= 0 && Number.isInteger(value.c) && value.c >= 0
}

function hlcOf(value) {
  return isHlc(value) ? value : hlcZero()
}

/**
 * Local or send event at physical time `wallMs`.
 * l' = max(l, wall); c' = (l' == l) ? c + 1 : 0
 */
export function hlcSend(state, wallMs) {
  const s = hlcOf(state)
  const pt = isFiniteNumber(wallMs) && wallMs >= 0 ? Math.floor(wallMs) : s.l
  const l = Math.max(s.l, pt)
  const c = l === s.l ? s.c + 1 : 0
  return Object.freeze({ l, c })
}

/**
 * Receive a remote stamp at physical time `wallMs`.
 * Returns { ok: true, hlc } or { ok: false, reason: 'clock_drift' | 'malformed_input', hlc: state }.
 */
export function hlcReceive(state, remote, wallMs, { maxDriftMs = DEFAULT_MAX_DRIFT_MS } = {}) {
  const s = hlcOf(state)
  if (!isHlc(remote)) return Object.freeze({ ok: false, reason: REASONS.malformed_input, hlc: s })
  const pt = isFiniteNumber(wallMs) && wallMs >= 0 ? Math.floor(wallMs) : s.l
  const drift = isFiniteNumber(maxDriftMs) && maxDriftMs >= 0 ? maxDriftMs : DEFAULT_MAX_DRIFT_MS
  if (remote.l - pt > drift) return Object.freeze({ ok: false, reason: REASONS.clock_drift, hlc: s })
  const l = Math.max(s.l, remote.l, pt)
  let c
  if (l === s.l && l === remote.l) c = Math.max(s.c, remote.c) + 1
  else if (l === s.l) c = s.c + 1
  else if (l === remote.l) c = remote.c + 1
  else c = 0
  return Object.freeze({ ok: true, hlc: Object.freeze({ l, c }) })
}

/** Total order on HLC stamps: -1, 0, 1. */
export function hlcCompare(a, b) {
  const x = hlcOf(a)
  const y = hlcOf(b)
  if (x.l !== y.l) return x.l < y.l ? -1 : 1
  if (x.c !== y.c) return x.c < y.c ? -1 : 1
  return 0
}

/** Fixed-width string form that sorts lexicographically in HLC order. */
export function hlcToString(value) {
  const h = hlcOf(value)
  return `${String(h.l).padStart(15, '0')}.${String(h.c).padStart(6, '0')}`
}

export function hlcParse(text) {
  if (typeof text !== 'string') return null
  const m = /^(\d{1,15})\.(\d{1,6})$/.exec(text)
  if (!m) return null
  return Object.freeze({ l: Number(m[1]), c: Number(m[2]) })
}

// --------------------------------------------------------- Composite clock

/**
 * Stateful composite clock used by the fan-in. Each call to `stamp` advances all
 * three clocks for one event from `source` that carries physical time `eventMs`.
 *
 * @param {{ nodeId?: string, maxDriftMs?: number }} [options]
 */
export function createLogicalClock(options = {}) {
  const nodeId = isNodeId(options?.nodeId) ? options.nodeId : 'nx-sync'
  const maxDriftMs = isFiniteNumber(options?.maxDriftMs) && options.maxDriftMs >= 0 ? options.maxDriftMs : DEFAULT_MAX_DRIFT_MS
  let lamport = lamportZero()
  let vector = vcEmpty()
  let hlc = hlcZero()
  let refused = 0

  /**
   * Stamp an event.
   * @param {string} source vector-clock node of the producer
   * @param {number} eventMs physical time carried by the receipt
   * @param {number} [observedMs] local observation time (defaults to eventMs)
   */
  function stamp(source, eventMs, observedMs) {
    if (!isNodeId(source) || !isFiniteNumber(eventMs) || eventMs < 0) {
      return Object.freeze({ ok: false, reason: REASONS.malformed_input })
    }
    const observed = isFiniteNumber(observedMs) ? observedMs : eventMs
    const remote = Object.freeze({ l: Math.floor(eventMs), c: 0 })
    const received = hlcReceive(hlc, remote, observed, { maxDriftMs })
    if (!received.ok) {
      refused += 1
      return Object.freeze({ ok: false, reason: received.reason })
    }
    hlc = received.hlc
    lamport = lamportTick(lamport)
    vector = vcIncrement(vector, source)
    return Object.freeze({
      ok: true,
      stamp: Object.freeze({ lamport, vector, hlc, hlcText: hlcToString(hlc), node: nodeId }),
    })
  }

  function snapshot() {
    return Object.freeze({ nodeId, lamport, vector, hlc, refused })
  }

  return Object.freeze({ stamp, snapshot })
}
