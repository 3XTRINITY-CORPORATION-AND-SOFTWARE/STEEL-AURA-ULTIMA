/**
 * Governor: the sync-kernel anti-glitch governor analogue, plus the side-effect gate.
 *
 * - recommendMode mirrors sync-kernel priority: skew breach -> safe_viz; else CPU or
 *   glitch soft limit -> safe_viz; else aligned. Invalid input -> safe_viz.
 * - createGovernor adds hysteresis: it degrades immediately on a bad sample and only
 *   returns to `aligned` after `recoverAfter` consecutive good samples.
 * - requestSideEffect ALWAYS denies this wave (`denied_side_effect`), whatever the
 *   flags say (`humanApproved`, a token, `mode: 'live'`). `operational` stays false.
 */
import { failClosed, ok } from './_common/integration-api.mjs'
import { DEFAULT_BATCH_BUDGET, REASONS, SIDE_EFFECTS } from './constants.mjs'
import { checkSkewBudget } from './budget.mjs'
import { clamp01, isFiniteNumber, isPlainObject } from './util.mjs'

/**
 * @param {{ skewMs: number, cpuLoad?: number, glitchScore?: number, budget?: object }} input
 * @returns {'aligned' | 'safe_viz'}
 */
export function recommendMode(input) {
  if (!isPlainObject(input) || !isFiniteNumber(input.skewMs)) return 'safe_viz'
  const budget = isPlainObject(input.budget) ? { ...DEFAULT_BATCH_BUDGET, ...input.budget } : DEFAULT_BATCH_BUDGET
  if (!checkSkewBudget(input.skewMs, budget).withinBudget) return 'safe_viz'
  const cpu = clamp01(input.cpuLoad ?? 0)
  const glitch = clamp01(input.glitchScore ?? 0)
  if (cpu >= budget.cpuSoftLimit) return 'safe_viz'
  if (glitch >= budget.glitchSoftLimit) return 'safe_viz'
  return 'aligned'
}

/** Explain why a sample is degraded; empty list means aligned. */
export function modeReasons(input) {
  const reasons = []
  if (!isPlainObject(input) || !isFiniteNumber(input.skewMs)) return Object.freeze(['invalid_sample'])
  const budget = isPlainObject(input.budget) ? { ...DEFAULT_BATCH_BUDGET, ...input.budget } : DEFAULT_BATCH_BUDGET
  if (!checkSkewBudget(input.skewMs, budget).withinBudget) reasons.push('skew_budget')
  if (clamp01(input.cpuLoad ?? 0) >= budget.cpuSoftLimit) reasons.push('cpu_soft_limit')
  if (clamp01(input.glitchScore ?? 0) >= budget.glitchSoftLimit) reasons.push('glitch_soft_limit')
  return Object.freeze(reasons)
}

export function isSideEffect(name) {
  return typeof name === 'string' && SIDE_EFFECTS.includes(name)
}

/**
 * Side-effect gate. Always denies. Unknown effect names are malformed input
 * (still denied, still fail_closed).
 */
export function requestSideEffect(request = {}) {
  const r = isPlainObject(request) ? request : {}
  const seed = typeof r.seed === 'string' ? r.seed : ''
  const requestId = typeof r.requestId === 'string' ? r.requestId : ''
  if (!isSideEffect(r.effect)) return failClosed(REASONS.malformed_input, { seed, requestId, action: 'deny' })
  return failClosed(REASONS.denied_side_effect, { seed, requestId, action: 'deny' })
}

/**
 * Stateful governor with hysteresis.
 * @param {{ budget?: object, recoverAfter?: number }} [options]
 */
export function createGovernor(options = {}) {
  const budget = isPlainObject(options?.budget) ? { ...DEFAULT_BATCH_BUDGET, ...options.budget } : DEFAULT_BATCH_BUDGET
  const recoverAfter = Number.isInteger(options?.recoverAfter) && options.recoverAfter > 0 ? options.recoverAfter : 3
  let mode = 'aligned'
  let goodStreak = 0
  let samples = 0
  let degradations = 0
  let denials = 0
  const transitions = []

  /**
   * Feed one sample { skewMs, cpuLoad, glitchScore, atMs? }.
   * @returns frozen { mode, changed, reasons }
   */
  function observe(sample) {
    samples += 1
    const reasons = modeReasons({ ...(isPlainObject(sample) ? sample : {}), budget })
    const recommended = reasons.length === 0 ? 'aligned' : 'safe_viz'
    const prev = mode
    if (recommended === 'safe_viz') {
      goodStreak = 0
      mode = 'safe_viz'
    } else {
      goodStreak += 1
      if (mode === 'safe_viz' && goodStreak >= recoverAfter) mode = 'aligned'
    }
    const changed = prev !== mode
    if (changed) {
      if (mode === 'safe_viz') degradations += 1
      transitions.push(Object.freeze({ seq: samples, from: prev, to: mode, atMs: isFiniteNumber(sample?.atMs) ? sample.atMs : null, reasons }))
    }
    return Object.freeze({ mode, changed, reasons })
  }

  /** Gate a side effect through this governor. Always denied; counted. */
  function gate(request) {
    denials += 1
    return requestSideEffect(request)
  }

  function state() {
    return Object.freeze({
      mode,
      goodStreak,
      samples,
      degradations,
      denials,
      recoverAfter,
      allowSideEffects: false,
      operational: false,
      transitions: Object.freeze(transitions.slice()),
    })
  }

  return Object.freeze({ observe, gate, state })
}

/**
 * Summarise governor decisions over a batch of sync events.
 * Ping events drive the mode; deny receipts and non-ok receipts are listed.
 * @returns ok envelope with output = { mode, allowSideEffects: false, deniedEffects, degraded, samples }
 */
export function governBatch(events, options = {}) {
  const seed = typeof options?.seed === 'string' ? options.seed : ''
  const requestId = typeof options?.requestId === 'string' ? options.requestId : ''
  if (!Array.isArray(events)) return failClosed(REASONS.malformed_input, { seed, requestId })
  const governor = createGovernor(options)
  const deniedEffects = []
  const degraded = []
  for (const event of events) {
    if (!isPlainObject(event)) continue
    if (event.kind === 'sync.ping') {
      const d = event.data ?? {}
      const result = governor.observe({ skewMs: d.skewMs, cpuLoad: d.cpuLoad, glitchScore: d.glitchScore, atMs: event.tsMs })
      if (result.mode === 'safe_viz') degraded.push(Object.freeze({ eventId: event.id, reasons: result.reasons }))
    } else if (event.kind === 'sync.governor') {
      deniedEffects.push(Object.freeze({ eventId: event.id, effect: event.data?.effect ?? null, reason: event.data?.reason ?? REASONS.denied_side_effect }))
    }
  }
  const st = governor.state()
  return ok(
    'read',
    {
      mode: st.mode,
      allowSideEffects: false,
      deniedEffects: Object.freeze(deniedEffects),
      degraded: Object.freeze(degraded),
      samples: st.samples,
      transitions: st.transitions,
    },
    { seed, requestId },
  )
}
