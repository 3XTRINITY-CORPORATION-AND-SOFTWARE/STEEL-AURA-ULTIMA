import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compensationDelayMs, computeSkewMs, heartbeatToPing, summarizePings } from '../src/ping.mjs'
import { SKEW_VECTORS, heartbeatPayloadForSkew } from '../fixtures/receipts.mjs'

test('computeSkewMs uses the RTT/2 one-way estimate', () => {
  assert.equal(computeSkewMs(1000, 1070, 40), 50)
  assert.equal(computeSkewMs(1000, 1000, 0), 0)
  assert.equal(computeSkewMs(1000, 900, 0), -100)
  assert.equal(computeSkewMs(1000, 1000, -1), null)
  assert.equal(computeSkewMs('1000', 1000, 0), null)
})

test('heartbeat payloads reproduce every ±0.2 seed vector exactly', () => {
  for (const { skewMs, withinBudget } of SKEW_VECTORS) {
    const res = heartbeatToPing(heartbeatPayloadForSkew(skewMs))
    assert.equal(res.ok, true)
    assert.equal(res.ping.skewMs, skewMs)
    assert.equal(res.ping.withinBudget, withinBudget, `skew ${skewMs}`)
    assert.equal(res.ping.mode, withinBudget ? 'aligned' : 'safe_viz')
    assert.equal(res.ping.oneWayMs, 20)
  }
})

test('heartbeatToPing clamps load scores and degrades on soft limits', () => {
  const r = heartbeatToPing({ ...heartbeatPayloadForSkew(0), cpuLoad: 3, glitchScore: -1 })
  assert.equal(r.ping.cpuLoad, 1)
  assert.equal(r.ping.glitchScore, 0)
  assert.equal(r.ping.mode, 'safe_viz')
  const defaults = heartbeatToPing({ tClient: 1, tKernel: 1, rttMs: 0 })
  assert.equal(defaults.ping.cpuLoad, 0)
  assert.equal(defaults.ping.mode, 'aligned')
})

test('heartbeatToPing names the first bad field', () => {
  const base = heartbeatPayloadForSkew(0)
  assert.deepEqual(heartbeatToPing(null), { ok: false, field: '$' })
  assert.equal(heartbeatToPing({ ...base, tClient: -1 }).field, 'tClient')
  assert.equal(heartbeatToPing({ ...base, tKernel: 'x' }).field, 'tKernel')
  assert.equal(heartbeatToPing({ ...base, rttMs: -5 }).field, 'rttMs')
  assert.equal(heartbeatToPing({ ...base, cpuLoad: 'high' }).field, 'cpuLoad')
  assert.equal(heartbeatToPing({ ...base, glitchScore: Number.NaN }).field, 'glitchScore')
})

test('heartbeatToPing honours a tighter budget', () => {
  const r = heartbeatToPing(heartbeatPayloadForSkew(150), { maxNormalizedSkew: 0.1 })
  assert.equal(r.ping.withinBudget, false)
  assert.equal(r.ping.mode, 'safe_viz')
})

test('summarizePings', () => {
  const pings = SKEW_VECTORS.map(({ skewMs }) => heartbeatToPing(heartbeatPayloadForSkew(skewMs)).ping)
  const s = summarizePings(pings)
  assert.equal(s.count, 9)
  assert.equal(s.breaches, 2)
  assert.equal(s.maxAbsSkewMs, 201)
  assert.equal(s.meanSkewMs, 0)
  assert.equal(s.meanRttMs, 40)
  assert.equal(s.safeVizCount, 2)
  assert.equal(s.mode, 'safe_viz', 'last vector is -201')
  const empty = summarizePings([])
  assert.equal(empty.count, 0)
  assert.equal(empty.mode, 'safe_viz')
  assert.equal(summarizePings('x').count, 0)
  assert.equal(summarizePings([{ skewMs: 1, mode: 'aligned' }]).meanRttMs, null)
})

test('compensationDelayMs mirrors sync-budget.ts', () => {
  assert.equal(compensationDelayMs(100), -50)
  assert.equal(compensationDelayMs(-200), 100)
  assert.equal(compensationDelayMs(0), 0)
  assert.equal(compensationDelayMs(201), null)
  assert.equal(compensationDelayMs(Number.NaN), null)
})
