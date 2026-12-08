import { test } from 'node:test'
import assert from 'node:assert/strict'
import { budgetHeadroom, checkSkewBudget, createBudgetEnvelope, evaluateBatchBudget, normalizeSkew, skewCeilingMs, tokenUsageOf } from '../src/budget.mjs'
import { DEFAULT_BATCH_BUDGET, FRAME_MS_60FPS } from '../src/constants.mjs'
import { SKEW_VECTORS } from '../fixtures/receipts.mjs'
import { assertEnvelope } from './helpers.mjs'

const ev = (source, extra = {}) => ({ source, kind: 'sync.clock', type: 'nx.heartbeat', tsMs: 1000, data: {}, ...extra })

test('normalizeSkew', () => {
  assert.equal(normalizeSkew(200), 0.2)
  assert.equal(normalizeSkew(-100, 500), -0.2)
  assert.equal(normalizeSkew(1, 0), null)
  assert.equal(normalizeSkew(Number.NaN), null)
  assert.equal(normalizeSkew(1, -5), null)
})

test('±0.2 seed vectors: in budget through ±200ms, out at ±201ms', () => {
  for (const { skewMs, withinBudget } of SKEW_VECTORS) {
    const r = checkSkewBudget(skewMs)
    assert.equal(r.withinBudget, withinBudget, `skew ${skewMs}`)
    assert.equal(r.mode, withinBudget ? 'aligned' : 'safe_viz')
    assert.equal(r.normalizedSkew, skewMs / 1000)
  }
})

test('60fps frame shrinks the ceiling to ~3.33ms', () => {
  assert.equal(checkSkewBudget(3, { frameMs: FRAME_MS_60FPS }).withinBudget, true)
  assert.equal(checkSkewBudget(4, { frameMs: FRAME_MS_60FPS }).withinBudget, false)
  assert.ok(Math.abs(skewCeilingMs({ frameMs: FRAME_MS_60FPS }) - 10 / 3) < 1e-9)
})

test('checkSkewBudget fails closed on invalid input and never loosens', () => {
  assert.equal(checkSkewBudget(Number.NaN).withinBudget, false)
  assert.equal(checkSkewBudget('5').mode, 'safe_viz')
  assert.equal(checkSkewBudget(0, { frameMs: 0 }).withinBudget, false)
  assert.equal(checkSkewBudget(300, { maxNormalizedSkew: 0.5 }).withinBudget, false, 'limit above 0.2 must be ignored')
  assert.equal(checkSkewBudget(150, { maxNormalizedSkew: 0.1 }).withinBudget, false, 'tightening is honoured')
  assert.equal(skewCeilingMs({ maxNormalizedSkew: 0.9 }), 200)
  assert.equal(checkSkewBudget(10, 'garbage').withinBudget, true)
})

test('createBudgetEnvelope validates and freezes', () => {
  const ok = assertEnvelope(createBudgetEnvelope({ maxEvents: 10, maxPerSource: 5 }), { status: 'ok' })
  assert.equal(ok.output.budget.maxEvents, 10)
  assert.ok(Object.isFrozen(ok.output.budget))
  assert.deepEqual(createBudgetEnvelope().output.budget, DEFAULT_BATCH_BUDGET)
  assert.equal(createBudgetEnvelope(null).status, 'ok')
})

test('createBudgetEnvelope rejects bad fields', () => {
  const bad = [
    'x',
    [],
    { maxEvents: 0 },
    { maxEvents: 1.5 },
    { maxBytes: -1 },
    { frameMs: 0 },
    { maxLagMs: Number.NaN },
    { cpuSoftLimit: 0 },
    { glitchSoftLimit: 1.5 },
    { maxNormalizedSkew: 0 },
    { unknownKey: 1 },
    { maxEvents: 5, maxPerSource: 6 },
  ]
  for (const b of bad) assertEnvelope(createBudgetEnvelope(b), { status: 'fail_closed', reason: 'malformed_input' })
})

test('createBudgetEnvelope refuses to loosen the skew gate', () => {
  assertEnvelope(createBudgetEnvelope({ maxNormalizedSkew: 0.21 }), { status: 'fail_closed', reason: 'over_budget' })
  assertEnvelope(createBudgetEnvelope({ maxNormalizedSkew: 0.2 }), { status: 'ok' })
  assertEnvelope(createBudgetEnvelope({ maxNormalizedSkew: 0.05 }), { status: 'ok' })
})

test('tokenUsageOf reads token budget events only', () => {
  assert.equal(tokenUsageOf({ kind: 'sync.budget', data: { resource: 'tokens', used: 300 } }), 300)
  assert.equal(tokenUsageOf({ kind: 'sync.budget', data: { resource: 'tokens', used: -1 } }), 0)
  assert.equal(tokenUsageOf({ kind: 'sync.budget', data: { resource: 'build_ms', used: 300 } }), 0)
  assert.equal(tokenUsageOf({ kind: 'sync.clock', type: 'openai.completion', data: { summary: { totalTokens: 300 } } }), 0)
  assert.equal(tokenUsageOf(null), 0)
})

test('evaluateBatchBudget passes a small batch and reports totals', () => {
  const r = evaluateBatchBudget([ev('github'), ev('nx')], DEFAULT_BATCH_BUDGET, { nowMs: 2000 })
  assert.equal(r.withinBudget, true)
  assert.equal(r.totals.events, 2)
  assert.equal(r.totals.perSource.github, 1)
  assert.equal(r.totals.maxLagMs, 1000)
  assert.ok(r.totals.bytes > 0)
  assert.ok(Object.isFrozen(r.totals.perSource))
})

test('evaluateBatchBudget flags each breach kind', () => {
  const cfg = { ...DEFAULT_BATCH_BUDGET, maxEvents: 3, maxPerSource: 2, maxTokens: 100, maxLagMs: 500, maxBytes: 100000 }
  const events = [
    ev('github'),
    ev('github'),
    ev('github'),
    ev('openai', { kind: 'sync.budget', type: 'openai.completion', data: { resource: 'tokens', used: 150 } }),
    ev('nx', { kind: 'sync.ping', data: { skewMs: -250 } }),
  ]
  const r = evaluateBatchBudget(events, cfg, { nowMs: 5000 })
  const codes = r.breaches.map((b) => b.code).sort()
  assert.deepEqual(codes, ['max_events', 'max_lag_ms', 'max_per_source', 'max_skew_ms', 'max_tokens'])
  assert.equal(r.withinBudget, false)
  assert.equal(r.breaches.find((b) => b.code === 'max_per_source').source, 'github')
  assert.equal(r.breaches.find((b) => b.code === 'max_skew_ms').actual, 250)
})

test('evaluateBatchBudget byte limit', () => {
  const r = evaluateBatchBudget([ev('github', { data: { blob: 'x'.repeat(500) } })], { ...DEFAULT_BATCH_BUDGET, maxBytes: 100 })
  assert.deepEqual(r.breaches.map((b) => b.code), ['max_bytes'])
})

test('evaluateBatchBudget without nowMs skips the lag check', () => {
  const r = evaluateBatchBudget([ev('github', { tsMs: 0 })], { ...DEFAULT_BATCH_BUDGET, maxLagMs: 1 })
  assert.equal(r.withinBudget, true)
})

test('evaluateBatchBudget fails closed on malformed input', () => {
  assert.equal(evaluateBatchBudget('x').withinBudget, false)
  assert.equal(evaluateBatchBudget([null]).withinBudget, false)
  assert.equal(evaluateBatchBudget([ev('gitlab')]).breaches[0].code, 'malformed_input')
})

test('budgetHeadroom reports remaining capacity', () => {
  const r = evaluateBatchBudget([ev('github'), ev('github')], DEFAULT_BATCH_BUDGET, { nowMs: 1000 })
  const h = budgetHeadroom(r)
  assert.equal(h.events, DEFAULT_BATCH_BUDGET.maxEvents - 2)
  assert.equal(h.perSource, DEFAULT_BATCH_BUDGET.maxPerSource - 2)
  assert.equal(h.skewMs, 200)
  assert.equal(budgetHeadroom(undefined).events, DEFAULT_BATCH_BUDGET.maxEvents)
})
