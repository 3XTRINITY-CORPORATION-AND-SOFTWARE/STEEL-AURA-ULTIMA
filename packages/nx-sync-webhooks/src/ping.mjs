/**
 * Ping analogue: nx.heartbeat receipts -> SyncPingV1-shaped samples.
 *
 * Same formula as packages/sync-kernel (read-only lineage, not imported):
 *   oneWayMs = rttMs / 2
 *   skewMs   = tKernel - (tClient + oneWayMs)
 * tClient / tKernel are ms epoch. cpuLoad and glitchScore are clamped to [0, 1].
 */
import { DEFAULT_BATCH_BUDGET } from './constants.mjs'
import { checkSkewBudget } from './budget.mjs'
import { recommendMode } from './governor.mjs'
import { clamp01, isFiniteNumber, isPlainObject } from './util.mjs'

/** Returns null for non-finite input or negative RTT. */
export function computeSkewMs(tClient, tKernel, rttMs) {
  if (!isFiniteNumber(tClient) || !isFiniteNumber(tKernel) || !isFiniteNumber(rttMs) || rttMs < 0) return null
  return tKernel - (tClient + rttMs / 2)
}

/**
 * Convert a heartbeat payload into a ping sample.
 * Payload: { tClient, tKernel, rttMs, cpuLoad?, glitchScore? }
 * @returns frozen { ok: true, ping } | { ok: false, field }
 */
export function heartbeatToPing(payload, budget = DEFAULT_BATCH_BUDGET) {
  if (!isPlainObject(payload)) return Object.freeze({ ok: false, field: '$' })
  const { tClient, tKernel, rttMs } = payload
  if (!isFiniteNumber(tClient) || tClient < 0) return Object.freeze({ ok: false, field: 'tClient' })
  if (!isFiniteNumber(tKernel) || tKernel < 0) return Object.freeze({ ok: false, field: 'tKernel' })
  if (!isFiniteNumber(rttMs) || rttMs < 0) return Object.freeze({ ok: false, field: 'rttMs' })
  if (payload.cpuLoad !== undefined && !isFiniteNumber(payload.cpuLoad)) return Object.freeze({ ok: false, field: 'cpuLoad' })
  if (payload.glitchScore !== undefined && !isFiniteNumber(payload.glitchScore)) return Object.freeze({ ok: false, field: 'glitchScore' })
  const skewMs = computeSkewMs(tClient, tKernel, rttMs)
  const cpuLoad = clamp01(payload.cpuLoad ?? 0)
  const glitchScore = clamp01(payload.glitchScore ?? 0)
  const check = checkSkewBudget(skewMs, budget)
  const mode = recommendMode({ skewMs, cpuLoad, glitchScore, budget })
  return Object.freeze({
    ok: true,
    ping: Object.freeze({
      tClient,
      tKernel,
      rttMs,
      oneWayMs: rttMs / 2,
      skewMs,
      normalizedSkew: check.normalizedSkew,
      withinBudget: check.withinBudget,
      cpuLoad,
      glitchScore,
      mode,
    }),
  })
}

/**
 * Summarise ping samples (objects with skewMs, rttMs, withinBudget, mode).
 * @returns frozen { count, breaches, meanSkewMs, maxAbsSkewMs, meanRttMs, safeVizCount, mode }
 */
export function summarizePings(pings) {
  const list = Array.isArray(pings) ? pings.filter((p) => isPlainObject(p) && isFiniteNumber(p.skewMs)) : []
  if (list.length === 0) {
    return Object.freeze({ count: 0, breaches: 0, meanSkewMs: null, maxAbsSkewMs: null, meanRttMs: null, safeVizCount: 0, mode: 'safe_viz' })
  }
  let sumSkew = 0
  let sumRtt = 0
  let rttCount = 0
  let maxAbs = 0
  let breaches = 0
  let safe = 0
  for (const p of list) {
    sumSkew += p.skewMs
    maxAbs = Math.max(maxAbs, Math.abs(p.skewMs))
    if (isFiniteNumber(p.rttMs)) {
      sumRtt += p.rttMs
      rttCount += 1
    }
    if (p.withinBudget === false) breaches += 1
    if (p.mode === 'safe_viz') safe += 1
  }
  const last = list[list.length - 1]
  return Object.freeze({
    count: list.length,
    breaches,
    meanSkewMs: sumSkew / list.length,
    maxAbsSkewMs: maxAbs,
    meanRttMs: rttCount ? sumRtt / rttCount : null,
    safeVizCount: safe,
    mode: last.mode === 'aligned' ? 'aligned' : 'safe_viz',
  })
}

/** Compensation delay inside budget (-skew/2), null when out of budget. Mirrors sync-budget.ts. */
export function compensationDelayMs(skewMs, budget = DEFAULT_BATCH_BUDGET) {
  const check = checkSkewBudget(skewMs, budget)
  if (!check.withinBudget) return null
  return skewMs === 0 ? 0 : -skewMs / 2
}
