/**
 * Sync pipeline: ingress -> events -> fan-in -> budget -> governor -> metrics,
 * with every decision appended to a hash-chained, redacted audit log.
 *
 * Lifecycle
 *   const p = createSyncPipeline({ secret, seed })
 *   p.ingest(rawBody, headers, { now })   // verify + map, queue events
 *   p.flush({ now })                      // order, stamp, budget-check, govern
 *
 * Policies
 * - Time is injected on every call (`now`, ms epoch). Missing/invalid -> malformed_input.
 * - A batch that breaches any budget limit fails closed (`over_budget`): no events are
 *   emitted and the pending queue is discarded (recorded in the audit log), so a poison
 *   batch cannot be retried forever.
 * - Pending events are hard-capped at 4 x maxEvents; past that, ingest fails closed.
 * - Side effects are always denied (`denied_side_effect`); `operational` is false.
 * - The raw body and the secret are never written to the audit log; only ids, types,
 *   reasons and counts.
 */
import { canonicalize, failClosed, ok, sha256Hex } from './_common/integration-api.mjs'
import { createAuditLog } from './_common/audit-log.mjs'
import { DEFAULT_REPLAY_WINDOW_MS, NX_API_VERSION, REASONS } from './constants.mjs'
import { createBudgetEnvelope, evaluateBatchBudget } from './budget.mjs'
import { receiptToEvents } from './events.mjs'
import { fanIn, groupBySource } from './fanin.mjs'
import { createGovernor, governBatch } from './governor.mjs'
import { ingestWebhook } from './ingress.mjs'
import { batchMetrics } from './metrics.mjs'
import { createNonceStore } from './nonce-store.mjs'
import { isFiniteNumber, isPlainObject, msToIso } from './util.mjs'

const PENDING_FACTOR = 4

/**
 * @param {{
 *   secret?: string, seed?: string, budget?: object, windowMs?: number,
 *   nonceCapacity?: number, nonceStore?: object, auditSink?: object,
 *   nodeId?: string, maxDriftMs?: number, recoverAfter?: number, maxBodyBytes?: number,
 *   actor?: string
 * }} [config]
 */
export function createSyncPipeline(config = {}) {
  const cfg = isPlainObject(config) ? config : {}
  const seed = typeof cfg.seed === 'string' ? cfg.seed : ''
  const secret = typeof cfg.secret === 'string' && cfg.secret.length > 0 ? cfg.secret : null
  const actor = typeof cfg.actor === 'string' && cfg.actor ? cfg.actor : 'nx-sync-webhooks'
  const budgetResult = createBudgetEnvelope(cfg.budget ?? {}, { seed })
  const configError = budgetResult.status === 'ok' ? null : budgetResult.reason
  const budget = budgetResult.output?.budget ?? null
  const windowMs = isFiniteNumber(cfg.windowMs) && cfg.windowMs > 0 ? cfg.windowMs : DEFAULT_REPLAY_WINDOW_MS
  const nonceStore = cfg.nonceStore ?? createNonceStore({ windowMs, capacity: cfg.nonceCapacity })
  const audit = createAuditLog({ sink: cfg.auditSink })
  const governor = createGovernor({ budget: budget ?? undefined, recoverAfter: cfg.recoverAfter })

  let pending = []
  let batchSeq = 0
  let lastArrival = null
  const counters = { ingested: 0, rejected: 0, flushed: 0, droppedBatches: 0, emittedEvents: 0, denials: 0 }
  const rejectReasons = {}

  function record(kind, now, payload, requestId = '') {
    audit.append({ ts: msToIso(now) ?? '1970-01-01T00:00:00.000Z', actor, kind, payload, requestId, seed })
  }

  function reject(envelope, now, context) {
    counters.rejected += 1
    rejectReasons[envelope.reason] = (rejectReasons[envelope.reason] ?? 0) + 1
    if (isFiniteNumber(now)) record(envelope.reason === REASONS.denied_side_effect ? 'deny' : 'error', now, { stage: context, reason: envelope.reason, status: envelope.status })
    return envelope
  }

  /**
   * Verify one delivery and queue its events.
   * @returns envelope; output = { receiptId, events: number, pending: number }
   */
  function ingest(rawBody, headers, options = {}) {
    const now = options?.now
    if (configError) return failClosed(configError, { seed })
    if (!isFiniteNumber(now)) return reject(failClosed(REASONS.malformed_input, { seed }), undefined, 'ingest')
    if (!secret) return reject(failClosed(REASONS.missing_token, { seed }), now, 'ingest')
    if (pending.length >= budget.maxEvents * PENDING_FACTOR) return reject(failClosed(REASONS.over_budget, { seed }), now, 'ingest')

    const verified = ingestWebhook(rawBody, headers, { secret, now, nonceStore, windowMs, maxBodyBytes: cfg.maxBodyBytes })
    if (verified.status !== 'ok') return reject(verified, now, 'verify')
    const receipt = verified.output.receipt
    const mapped = receiptToEvents(receipt, { budget })
    if (mapped.status !== 'ok') return reject(mapped, now, 'map')

    const events = mapped.output.events
    pending = pending.concat(events)
    counters.ingested += 1
    record('webhook', now, { receiptId: receipt.id, source: receipt.source, type: receipt.type, events: events.length }, receipt.requestId)
    return ok('read', { receiptId: receipt.id, events: events.length, pending: pending.length }, { seed, requestId: receipt.requestId, receipt })
  }

  /**
   * Order, stamp and check the pending batch.
   * @returns envelope; output = { batchId, seq, events, order, duplicates, governor, metrics, budget }
   */
  function flush(options = {}) {
    const now = options?.now
    if (configError) return failClosed(configError, { seed })
    if (!isFiniteNumber(now)) return reject(failClosed(REASONS.malformed_input, { seed }), undefined, 'flush')
    if (pending.length === 0) return reject(failClosed(REASONS.batch_empty, { seed }), now, 'flush')

    const batch = pending
    pending = []
    const fanned = fanIn(groupBySource(batch), { seed, nowMs: now, maxDriftMs: cfg.maxDriftMs, nodeId: cfg.nodeId })
    if (fanned.status !== 'ok') {
      counters.droppedBatches += 1
      return reject(fanned, now, 'fan_in')
    }
    const events = fanned.output.events
    // Arrival-order diagnostics stay out of the flush output so that the output (and
    // its digest) depends only on the set of deliveries, the seed and `now`.
    lastArrival = Object.freeze({ inversions: fanned.output.inversions, duplicates: fanned.output.duplicates })
    const report = evaluateBatchBudget(events, budget, { nowMs: now })
    if (!report.withinBudget) {
      counters.droppedBatches += 1
      counters.rejected += 1
      rejectReasons[REASONS.over_budget] = (rejectReasons[REASONS.over_budget] ?? 0) + 1
      record('deny', now, { stage: 'budget', reason: REASONS.over_budget, breaches: report.breaches.map((b) => b.code), dropped: events.length })
      return failClosed(REASONS.over_budget, { seed })
    }

    const governed = governBatch(events, { seed, budget, recoverAfter: cfg.recoverAfter })
    for (const e of events) {
      if (e.kind === 'sync.ping') governor.observe({ skewMs: e.data.skewMs, cpuLoad: e.data.cpuLoad, glitchScore: e.data.glitchScore, atMs: e.tsMs })
    }
    const metrics = batchMetrics(events, now, { lagLimitMs: budget.maxLagMs, skewLimitMs: budget.frameMs * budget.maxNormalizedSkew })
    batchSeq += 1
    counters.flushed += 1
    counters.emittedEvents += events.length
    const batchId = `nxb_${sha256Hex(canonicalize({ seed, seq: batchSeq, digest: fanned.output.digest })).slice(0, 24)}`
    record('client_call', now, { stage: 'flush', batchId, events: events.length, mode: governed.output.mode, digest: fanned.output.digest })
    return ok(
      'read',
      {
        batchId,
        seq: batchSeq,
        events,
        order: fanned.output.order,
        duplicates: fanned.output.duplicates,
        governor: governed.output,
        metrics,
        budget: report,
      },
      { seed },
    )
  }

  /** Ingest every item then flush once. Items: { rawBody, headers, now? }. */
  function processBatch(items, options = {}) {
    const now = options?.now
    if (!Array.isArray(items)) return failClosed(REASONS.malformed_input, { seed })
    if (items.length === 0) return failClosed(REASONS.batch_empty, { seed })
    const results = items.map((item) =>
      isPlainObject(item) ? ingest(item.rawBody, item.headers, { now: isFiniteNumber(item.now) ? item.now : now }) : failClosed(REASONS.malformed_input, { seed }),
    )
    const flushed = flush({ now })
    if (flushed.status !== 'ok') return flushed
    return ok(
      'read',
      {
        ...flushed.output,
        accepted: results.filter((r) => r.status === 'ok').length,
        rejected: Object.freeze(results.map((r, index) => ({ index, reason: r.reason, status: r.status })).filter((r) => r.status !== 'ok').map(Object.freeze)),
      },
      { seed },
    )
  }

  /** Always denied; recorded in the audit log. */
  function requestSideEffect(request = {}) {
    counters.denials += 1
    const result = governor.gate(request)
    const now = isFiniteNumber(request?.now) ? request.now : 0
    record('deny', now, { stage: 'side_effect', effect: typeof request?.effect === 'string' ? request.effect : null, reason: result.reason })
    return result
  }

  function stats() {
    return Object.freeze({
      apiVersion: NX_API_VERSION,
      operational: false,
      configError,
      pending: pending.length,
      batchSeq,
      lastArrival,
      counters: Object.freeze({ ...counters }),
      rejectReasons: Object.freeze({ ...rejectReasons }),
      nonces: nonceStore.stats?.() ?? null,
      governor: governor.state(),
      auditLength: audit.length(),
      secret: Object.freeze({ present: Boolean(secret) }),
    })
  }

  return Object.freeze({
    ingest,
    flush,
    processBatch,
    requestSideEffect,
    stats,
    budget: () => budget,
    auditTrail: () => audit.list(),
    verifyAudit: () => audit.verifyChain(),
  })
}
