import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  batchMetrics,
  countBreaches,
  ewma,
  histogram,
  interArrivalBySource,
  jitter,
  lagMs,
  lagSummary,
  lastSeenBySource,
  maxSourceSkewMs,
  mean,
  median,
  percentile,
  pingSkews,
  sourceSkewMatrix,
  staleSources,
  stddev,
  summarize,
  variance,
} from '../src/metrics.mjs'
import { SKEW_VECTORS } from '../fixtures/receipts.mjs'

const clock = (source, tsMs, id = `${source}-${tsMs}`) => ({ id, receiptId: `r-${id}`, source, kind: 'sync.clock', tsMs })
const ping = (skewMs, tsMs = 0) => ({ id: `p${skewMs}`, source: 'nx', kind: 'sync.ping', tsMs, data: { skewMs } })

test('basic statistics ignore non-finite values', () => {
  assert.equal(mean([1, 2, 3, Number.NaN, 'x']), 2)
  assert.equal(mean([]), null)
  assert.equal(variance([2, 4, 4, 4, 5, 5, 7, 9]), 4)
  assert.equal(stddev([2, 4, 4, 4, 5, 5, 7, 9]), 2)
  assert.equal(stddev('x'), null)
})

test('nearest-rank percentiles', () => {
  const v = [15, 20, 35, 40, 50]
  assert.equal(percentile(v, 0), 15)
  assert.equal(percentile(v, 30), 20)
  assert.equal(percentile(v, 40), 20)
  assert.equal(percentile(v, 50), 35)
  assert.equal(percentile(v, 100), 50)
  assert.equal(percentile(v, 101), null)
  assert.equal(percentile([], 50), null)
  assert.equal(median([3, 1, 2]), 2)
})

test('ewma and jitter', () => {
  assert.deepEqual(ewma([10, 20], 0.5), [10, 15])
  assert.deepEqual(ewma([1, 2], 0), [])
  assert.deepEqual(ewma([], 0.5), [])
  assert.equal(jitter([0, 10, 0, 10]), 10)
  assert.equal(jitter([5]), null)
})

test('histogram with +Inf bucket', () => {
  const h = histogram([0, 50, 199, 200, 201, -300], [0, 100, 200])
  assert.deepEqual(h.map((b) => [b.le, b.count]), [[0, 2], [100, 1], [200, 2], [null, 1]])
  assert.deepEqual(histogram([1, 2], []).map((b) => b.count), [2])
})

test('countBreaches uses the ±200ms ceiling by default', () => {
  assert.equal(countBreaches(SKEW_VECTORS.map((v) => v.skewMs)), 2)
  assert.equal(countBreaches([5, 10], 7), 1)
  assert.equal(countBreaches([5, 10], -1), 2, 'invalid limit counts everything as a breach')
})

test('summarize', () => {
  const s = summarize([1, 2, 3, 4, 100])
  assert.equal(s.count, 5)
  assert.equal(s.min, 1)
  assert.equal(s.max, 100)
  assert.equal(s.p50, 3)
  assert.equal(s.p99, 100)
  assert.equal(summarize([]).mean, null)
})

test('lag functions', () => {
  assert.equal(lagMs({ tsMs: 100 }, 250), 150)
  assert.equal(lagMs(null, 1), null)
  assert.equal(lagMs({ tsMs: 1 }, 'x'), null)
  const events = [clock('github', 0), clock('nx', 900, 'n1')]
  const s = lagSummary(events, 1000, { limitMs: 500 })
  assert.equal(s.count, 2)
  assert.equal(s.max, 1000)
  assert.equal(s.overLimit, 1)
  const perEvent = lagSummary(events, { 'github-0': 10, 'r-n1': 800 })
  assert.equal(perEvent.negative, 1)
  assert.equal(lagSummary('x', 0).count, 0)
})

test('last seen and pairwise source skew', () => {
  const events = [clock('github', 100), clock('github', 300), clock('netlify', 250), clock('nx', 50)]
  assert.deepEqual({ ...lastSeenBySource(events) }, { github: 300, netlify: 250, openai: null, nx: 50 })
  const m = sourceSkewMatrix(events)
  assert.equal(m.github.netlify, 50)
  assert.equal(m.netlify.github, -50)
  assert.equal(m.github.openai, null)
  assert.equal(m.nx.nx, 0)
  assert.equal(maxSourceSkewMs(events), 250)
  assert.equal(maxSourceSkewMs([clock('github', 1)]), null)
})

test('pingSkews, inter-arrival and stale sources', () => {
  const events = [ping(10), ping(-20), clock('github', 0), clock('github', 1000), clock('github', 1500), clock('nx', 0)]
  assert.deepEqual(pingSkews(events), [10, -20])
  const gaps = interArrivalBySource(events)
  assert.deepEqual([...gaps.github], [1000, 500])
  assert.deepEqual([...gaps.netlify], [])
  assert.deepEqual([...staleSources(events, 2000, 1000)], ['nx'])
  assert.deepEqual([...staleSources(events, 'x', 1)], [])
})

test('batchMetrics aggregates everything', () => {
  const events = [...SKEW_VECTORS.map((v, i) => ping(v.skewMs, i)), clock('github', 5)]
  const m = batchMetrics(events, 100)
  assert.equal(m.pingSkew.count, 9)
  assert.equal(m.pingSkew.breaches, 2)
  assert.equal(m.lag.count, 10)
  assert.equal(m.lastSeen.github, 5)
  assert.ok(Object.isFrozen(m))
  assert.equal(batchMetrics([], 0).pingSkew.count, 0)
})
