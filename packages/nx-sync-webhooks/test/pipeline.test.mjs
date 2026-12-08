import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSyncPipeline } from '../src/pipeline.mjs'
import { createNonceStore } from '../src/nonce-store.mjs'
import { ALL_TYPES, BASE_MS, FIXTURE_HMAC_KEY, OTHER_HMAC_KEY, SKEW_VECTORS, fixtureWebhook, heartbeatPayloadForSkew, mixedDeliveries } from '../fixtures/receipts.mjs'
import { assertEnvelope } from './helpers.mjs'

const NOW = BASE_MS + 90_000
const pipeline = (extra = {}) => createSyncPipeline({ secret: FIXTURE_HMAC_KEY, seed: 'pipe', ...extra })

test('end-to-end: every type ingests, flushes, and is audited', () => {
  const p = pipeline()
  for (const type of ALL_TYPES) {
    const d = fixtureWebhook(type)
    const r = p.ingest(d.rawBody, d.headers, { now: NOW })
    assertEnvelope(r, { status: 'ok' })
    assert.ok(r.output.events >= 1)
  }
  const f = assertEnvelope(p.flush({ now: NOW }), { status: 'ok' })
  assert.equal(f.output.seq, 1)
  assert.match(f.output.batchId, /^nxb_[0-9a-f]{24}$/)
  assert.equal(f.output.events.length, 13)
  assert.equal(f.output.governor.allowSideEffects, false)
  assert.equal(f.output.governor.mode, 'aligned')
  assert.equal(f.output.budget.withinBudget, true)
  assert.equal(f.output.metrics.pingSkew.count, 1)
  const audit = p.auditTrail()
  assert.equal(audit.length, ALL_TYPES.length + 1)
  assert.deepEqual(p.verifyAudit(), { ok: true, breakAt: 0, length: audit.length })
  const st = p.stats()
  assert.equal(st.operational, false)
  assert.equal(st.counters.ingested, ALL_TYPES.length)
  assert.equal(st.counters.emittedEvents, 13)
  assert.equal(st.pending, 0)
})

test('flush output is deterministic across arrival orders and pipeline instances', () => {
  const deliveries = mixedDeliveries('det', 30)
  const run = (order) => {
    const p = pipeline()
    for (const d of order) p.ingest(d.rawBody, d.headers, { now: NOW })
    return p.flush({ now: NOW })
  }
  const a = run(deliveries)
  const b = run([...deliveries].reverse())
  assert.equal(a.status, 'ok')
  assert.equal(JSON.stringify(a), JSON.stringify(b))
})

test('arrival-order diagnostics are kept in stats, not in the flush output', () => {
  const ds = [fixtureWebhook('github.push', { label: 'late', offsetMs: 5000 }), fixtureWebhook('github.push', { label: 'early' })]
  const p = pipeline()
  assert.equal(p.stats().lastArrival, null)
  for (const d of ds) p.ingest(d.rawBody, d.headers, { now: NOW })
  const f = p.flush({ now: NOW })
  assert.equal('inversions' in f.output, false)
  assert.equal(p.stats().lastArrival.inversions.github, 1)
  assert.equal(p.stats().lastArrival.duplicates, 0)
})

test('different seeds give the same events but may break ties differently', () => {
  const deliveries = ['a', 'b', 'c', 'd'].map((label) => fixtureWebhook('github.push', { label }))
  const run = (seed) => {
    const p = pipeline({ seed })
    for (const d of deliveries) p.ingest(d.rawBody, d.headers, { now: NOW })
    return p.flush({ now: NOW }).output
  }
  const x = run('s1')
  const y = run('s2')
  assert.deepEqual([...x.order].sort(), [...y.order].sort())
  assert.notEqual(x.batchId, y.batchId)
})

test('replayed delivery is rejected and audited without the body', () => {
  const p = pipeline()
  const d = fixtureWebhook('github.push')
  assertEnvelope(p.ingest(d.rawBody, d.headers, { now: NOW }), { status: 'ok' })
  assertEnvelope(p.ingest(d.rawBody, d.headers, { now: NOW + 1 }), { status: 'fail_closed', reason: 'replay' })
  const last = p.auditTrail().at(-1)
  assert.equal(last.kind, 'error')
  assert.equal(last.payloadRedacted.reason, 'replay')
  assert.ok(!JSON.stringify(p.auditTrail()).includes(d.rawBody))
  assert.equal(p.stats().rejectReasons.replay, 1)
})

test('forged signature is rejected and never queued', () => {
  const p = pipeline()
  const d = fixtureWebhook('github.push', { secret: OTHER_HMAC_KEY })
  assertEnvelope(p.ingest(d.rawBody, d.headers, { now: NOW }), { status: 'fail_closed', reason: 'signature_invalid' })
  assert.equal(p.stats().pending, 0)
  assertEnvelope(p.flush({ now: NOW }), { status: 'fail_closed', reason: 'batch_empty' })
})

test('missing secret fails closed for every delivery', () => {
  const p = createSyncPipeline({ seed: 'x' })
  const d = fixtureWebhook('github.push')
  assertEnvelope(p.ingest(d.rawBody, d.headers, { now: NOW }), { status: 'fail_closed', reason: 'missing_token' })
  assert.equal(p.stats().secret.present, false)
})

test('missing now fails closed', () => {
  const p = pipeline()
  const d = fixtureWebhook('github.push')
  assertEnvelope(p.ingest(d.rawBody, d.headers), { status: 'fail_closed', reason: 'malformed_input' })
  assertEnvelope(p.ingest(d.rawBody, d.headers, 'now'), { status: 'fail_closed', reason: 'malformed_input' })
  assertEnvelope(p.flush(), { status: 'fail_closed', reason: 'malformed_input' })
})

test('invalid budget config makes the pipeline fail closed', () => {
  const loose = createSyncPipeline({ secret: FIXTURE_HMAC_KEY, budget: { maxNormalizedSkew: 0.5 } })
  const d = fixtureWebhook('github.push')
  assertEnvelope(loose.ingest(d.rawBody, d.headers, { now: NOW }), { status: 'fail_closed', reason: 'over_budget' })
  assertEnvelope(loose.flush({ now: NOW }), { status: 'fail_closed', reason: 'over_budget' })
  assert.equal(loose.stats().configError, 'over_budget')
  assert.equal(loose.budget(), null)
  const junk = createSyncPipeline({ secret: FIXTURE_HMAC_KEY, budget: { maxEvents: -1 } })
  assertEnvelope(junk.ingest(d.rawBody, d.headers, { now: NOW }), { status: 'fail_closed', reason: 'malformed_input' })
})

test('over-budget batch fails closed, emits nothing, and is discarded', () => {
  const p = pipeline({ budget: { maxEvents: 4, maxPerSource: 4 } })
  for (const d of ['a', 'b', 'c', 'd', 'e'].map((label) => fixtureWebhook('github.push', { label }))) {
    assertEnvelope(p.ingest(d.rawBody, d.headers, { now: NOW }), { status: 'ok' })
  }
  assertEnvelope(p.flush({ now: NOW }), { status: 'fail_closed', reason: 'over_budget' })
  assert.equal(p.stats().pending, 0)
  assert.equal(p.stats().counters.droppedBatches, 1)
  const last = p.auditTrail().at(-1)
  assert.equal(last.kind, 'deny')
  assert.deepEqual(last.payloadRedacted.breaches, ['max_events', 'max_per_source'])
  assert.equal(p.verifyAudit().ok, true)
})

test('heartbeat skew beyond ±200ms makes the batch over budget', () => {
  const p = pipeline()
  const d = fixtureWebhook('nx.heartbeat', { payload: heartbeatPayloadForSkew(201), label: 'skew-201' })
  assertEnvelope(p.ingest(d.rawBody, d.headers, { now: NOW }), { status: 'ok' })
  assertEnvelope(p.flush({ now: NOW }), { status: 'fail_closed', reason: 'over_budget' })
})

test('heartbeats at the ±200ms edge pass and keep the governor aligned', () => {
  const p = pipeline()
  SKEW_VECTORS.filter((v) => v.withinBudget).forEach((v, i) => {
    const d = fixtureWebhook('nx.heartbeat', { payload: heartbeatPayloadForSkew(v.skewMs), label: `edge-${i}`, offsetMs: i })
    assertEnvelope(p.ingest(d.rawBody, d.headers, { now: NOW }), { status: 'ok' })
  })
  const f = assertEnvelope(p.flush({ now: NOW }), { status: 'ok' })
  assert.equal(f.output.metrics.pingSkew.count, 7)
  assert.equal(f.output.metrics.pingSkew.max, 200)
  assert.equal(f.output.metrics.pingSkew.min, -200)
  assert.equal(f.output.metrics.pingSkew.breaches, 0)
  assert.equal(f.output.governor.mode, 'aligned')
})

test('soft CPU limit degrades the governor without failing the batch', () => {
  const p = pipeline({ recoverAfter: 5 })
  const d = fixtureWebhook('nx.heartbeat', { payload: { ...heartbeatPayloadForSkew(0), cpuLoad: 0.95 }, label: 'hot' })
  p.ingest(d.rawBody, d.headers, { now: NOW })
  const f = assertEnvelope(p.flush({ now: NOW }), { status: 'ok' })
  assert.equal(f.output.governor.mode, 'safe_viz')
  assert.deepEqual([...f.output.governor.degraded[0].reasons], ['cpu_soft_limit'])
  assert.equal(p.stats().governor.mode, 'safe_viz')
})

test('lag beyond maxLagMs fails the batch closed', () => {
  const p = pipeline({ budget: { maxLagMs: 1000 } })
  const d = fixtureWebhook('github.push')
  p.ingest(d.rawBody, d.headers, { now: BASE_MS + 500 })
  assertEnvelope(p.flush({ now: BASE_MS + 5000 }), { status: 'fail_closed', reason: 'over_budget' })
})

test('token budget across openai receipts', () => {
  const p = pipeline({ budget: { maxTokens: 300 } })
  for (const label of ['o1', 'o2']) {
    const d = fixtureWebhook('openai.completion', { label })
    p.ingest(d.rawBody, d.headers, { now: NOW })
  }
  assertEnvelope(p.flush({ now: NOW }), { status: 'fail_closed', reason: 'over_budget' })
})

test('pending queue is hard-capped', () => {
  const p = pipeline({ budget: { maxEvents: 1, maxPerSource: 1 } })
  const ds = ['a', 'b', 'c', 'd', 'e'].map((label) => fixtureWebhook('github.push', { label }))
  const results = ds.map((d) => p.ingest(d.rawBody, d.headers, { now: NOW }).reason)
  assert.deepEqual(results, ['ok', 'ok', 'ok', 'ok', 'over_budget'])
})

test('sequential batches increment seq and keep the audit chain intact', () => {
  const p = pipeline()
  for (let i = 0; i < 3; i += 1) {
    const d = fixtureWebhook('github.push', { label: `seq-${i}`, offsetMs: i * 1000 })
    p.ingest(d.rawBody, d.headers, { now: NOW + i * 1000 })
    const f = assertEnvelope(p.flush({ now: NOW + i * 1000 }), { status: 'ok' })
    assert.equal(f.output.seq, i + 1)
  }
  assert.equal(p.verifyAudit().ok, true)
  assert.equal(p.auditTrail().length, 6)
})

test('processBatch ingests, flushes, and reports per-item rejections', () => {
  const p = pipeline()
  const good = fixtureWebhook('github.push', { label: 'pb-good' })
  const forged = fixtureWebhook('github.push', { label: 'pb-bad', secret: OTHER_HMAC_KEY })
  const res = assertEnvelope(p.processBatch([good, forged, 'junk', good], { now: NOW }), { status: 'ok' })
  assert.equal(res.output.accepted, 1)
  assert.deepEqual(res.output.rejected.map((r) => [r.index, r.reason]), [[1, 'signature_invalid'], [2, 'malformed_input'], [3, 'replay']])
  assertEnvelope(p.processBatch([], { now: NOW }), { status: 'fail_closed', reason: 'batch_empty' })
  assertEnvelope(p.processBatch('x', { now: NOW }), { status: 'fail_closed', reason: 'malformed_input' })
  assertEnvelope(p.processBatch([forged], { now: NOW }), { status: 'fail_closed', reason: 'batch_empty' })
})

test('side effects are always denied and audited', () => {
  const p = pipeline()
  for (const effect of ['deploy', 'merge', 'push_main', 'publish', 'enable_integration']) {
    assertEnvelope(p.requestSideEffect({ effect, humanApproved: true, now: NOW }), { status: 'fail_closed', reason: 'denied_side_effect', action: 'deny' })
  }
  assertEnvelope(p.requestSideEffect({ effect: 'teleport' }), { status: 'fail_closed', reason: 'malformed_input' })
  const denies = p.auditTrail().filter((e) => e.kind === 'deny')
  assert.equal(denies.length, 6)
  assert.equal(p.stats().counters.denials, 6)
  assert.equal(p.stats().governor.allowSideEffects, false)
})

test('injected audit sink and nonce store are used', () => {
  const entries = []
  const sink = { entries, append: (e) => entries.push(e), list: () => entries.slice() }
  const store = createNonceStore()
  const p = pipeline({ auditSink: sink, nonceStore: store })
  const d = fixtureWebhook('github.push')
  p.ingest(d.rawBody, d.headers, { now: NOW })
  assert.equal(entries.length, 1)
  assert.equal(store.size(), 1)
})

test('audit tampering is detected', () => {
  const entries = []
  const sink = { entries, append: (e) => entries.push(e), list: () => entries.slice() }
  const p = pipeline({ auditSink: sink })
  for (const label of ['t1', 't2', 't3']) {
    const d = fixtureWebhook('github.push', { label })
    p.ingest(d.rawBody, d.headers, { now: NOW })
  }
  entries[1] = { ...entries[1], payloadRedacted: { ...entries[1].payloadRedacted, events: 99 } }
  assert.deepEqual(p.verifyAudit(), { ok: false, breakAt: 2 })
})

test('fan-in drift failure discards the batch', () => {
  const p = pipeline({ maxDriftMs: 1000 })
  const d = fixtureWebhook('github.push', { offsetMs: 60_000, label: 'drift' })
  assertEnvelope(p.ingest(d.rawBody, d.headers, { now: BASE_MS + 60_000 }), { status: 'ok' })
  assertEnvelope(p.flush({ now: BASE_MS }), { status: 'fail_closed', reason: 'clock_drift' })
  assert.equal(p.stats().counters.droppedBatches, 1)
})

test('hostile config never throws', () => {
  for (const cfg of [undefined, null, 'x', 5, [], { secret: 5, seed: {} }]) {
    assert.doesNotThrow(() => createSyncPipeline(cfg))
    const p = createSyncPipeline(cfg)
    assert.equal(p.ingest('x', {}, { now: NOW }).status, 'fail_closed')
  }
})
