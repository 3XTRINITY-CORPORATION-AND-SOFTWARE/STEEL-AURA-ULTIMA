import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createLogicalClock,
  hlcCompare,
  hlcParse,
  hlcReceive,
  hlcSend,
  hlcToString,
  hlcZero,
  isHlc,
  isNodeId,
  lamportMerge,
  lamportTick,
  lamportZero,
  vcCompare,
  vcEmpty,
  vcFrom,
  vcIncrement,
  vcMerge,
  vcWeight,
} from '../src/clock.mjs'
import { createRng } from '../src/prng.mjs'

test('lamport tick and merge', () => {
  assert.equal(lamportZero(), 0)
  assert.equal(lamportTick(0), 1)
  assert.equal(lamportTick(41), 42)
  assert.equal(lamportTick(-3), 1)
  assert.equal(lamportTick('x'), 1)
  assert.equal(lamportMerge(3, 7), 8)
  assert.equal(lamportMerge(9, 2), 10)
  assert.equal(lamportMerge('bad', null), 1)
})

test('node ids are lowercase identifiers', () => {
  assert.equal(isNodeId('github'), true)
  assert.equal(isNodeId('nx-sync.node_1'), true)
  assert.equal(isNodeId('GitHub'), false)
  assert.equal(isNodeId(''), false)
  assert.equal(isNodeId('__proto__'), false)
  assert.equal(isNodeId('a'.repeat(65)), false)
})

test('vcFrom sanitises and freezes', () => {
  const vc = vcFrom({ github: 2, netlify: 0, nx: -1, openai: 1.5, BAD: 3, __proto__: 4 })
  assert.deepEqual(vc, { github: 2 })
  assert.ok(Object.isFrozen(vc))
  assert.deepEqual(vcFrom('x'), {})
  assert.deepEqual(vcEmpty(), {})
})

test('vcIncrement and vcMerge are pure', () => {
  const a = vcIncrement(vcEmpty(), 'github')
  const b = vcIncrement(a, 'github')
  assert.deepEqual(a, { github: 1 })
  assert.deepEqual(b, { github: 2 })
  assert.deepEqual(vcIncrement(a, 'BAD'), a)
  const m = vcMerge({ github: 2, nx: 1 }, { github: 1, netlify: 3 })
  assert.deepEqual(m, { github: 2, netlify: 3, nx: 1 })
})

test('vcCompare classifies causality', () => {
  assert.equal(vcCompare({}, {}), 'equal')
  assert.equal(vcCompare({ github: 1 }, { github: 2 }), 'before')
  assert.equal(vcCompare({ github: 2 }, { github: 1 }), 'after')
  assert.equal(vcCompare({ github: 1 }, { netlify: 1 }), 'concurrent')
  assert.equal(vcCompare({ github: 1, nx: 1 }, { github: 1, nx: 1 }), 'equal')
  assert.equal(vcCompare({ github: 1 }, { github: 1, nx: 1 }), 'before')
})

test('vcMerge result dominates both inputs (property, seeded)', () => {
  const rng = createRng('vc-property')
  const nodes = ['github', 'netlify', 'openai', 'nx']
  for (let i = 0; i < 200; i += 1) {
    const a = {}
    const b = {}
    for (const n of nodes) {
      if (rng.next() < 0.7) a[n] = rng.range(1, 9)
      if (rng.next() < 0.7) b[n] = rng.range(1, 9)
    }
    const m = vcMerge(a, b)
    assert.ok(['after', 'equal'].includes(vcCompare(m, a)))
    assert.ok(['after', 'equal'].includes(vcCompare(m, b)))
    assert.deepEqual(vcMerge(a, b), vcMerge(b, a))
  }
})

test('vcWeight sums components', () => {
  assert.equal(vcWeight({ github: 2, nx: 3 }), 5)
  assert.equal(vcWeight(null), 0)
})

test('hlcSend never goes backwards', () => {
  let s = hlcZero()
  s = hlcSend(s, 1000)
  assert.deepEqual(s, { l: 1000, c: 0 })
  s = hlcSend(s, 1000)
  assert.deepEqual(s, { l: 1000, c: 1 })
  s = hlcSend(s, 900)
  assert.deepEqual(s, { l: 1000, c: 2 })
  s = hlcSend(s, 1200.7)
  assert.deepEqual(s, { l: 1200, c: 0 })
  assert.deepEqual(hlcSend('bad', Number.NaN), { l: 0, c: 1 })
})

test('hlcReceive follows the HLC merge rules', () => {
  const local = { l: 1000, c: 3 }
  assert.deepEqual(hlcReceive(local, { l: 1000, c: 5 }, 900).hlc, { l: 1000, c: 6 })
  assert.deepEqual(hlcReceive(local, { l: 990, c: 9 }, 900).hlc, { l: 1000, c: 4 })
  assert.deepEqual(hlcReceive(local, { l: 1100, c: 2 }, 900).hlc, { l: 1100, c: 3 })
  assert.deepEqual(hlcReceive(local, { l: 990, c: 2 }, 1500).hlc, { l: 1500, c: 0 })
})

test('hlcReceive refuses remote stamps beyond the drift limit', () => {
  const r = hlcReceive({ l: 0, c: 0 }, { l: 200_000, c: 0 }, 100_000, { maxDriftMs: 60_000 })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'clock_drift')
  assert.deepEqual(r.hlc, { l: 0, c: 0 })
  assert.equal(hlcReceive({ l: 0, c: 0 }, { l: 160_000, c: 0 }, 100_000, { maxDriftMs: 60_000 }).ok, true)
  assert.equal(hlcReceive({ l: 0, c: 0 }, 'bad', 0).reason, 'malformed_input')
})

test('hlc ordering, string form and parsing', () => {
  assert.equal(hlcCompare({ l: 1, c: 0 }, { l: 2, c: 0 }), -1)
  assert.equal(hlcCompare({ l: 2, c: 1 }, { l: 2, c: 0 }), 1)
  assert.equal(hlcCompare({ l: 2, c: 1 }, { l: 2, c: 1 }), 0)
  const a = hlcToString({ l: 1764389700000, c: 2 })
  const b = hlcToString({ l: 1764389700000, c: 10 })
  assert.ok(a < b, 'string form must sort like the stamp')
  assert.deepEqual(hlcParse(a), { l: 1764389700000, c: 2 })
  assert.equal(hlcParse('x.y'), null)
  assert.equal(hlcParse(5), null)
  assert.equal(isHlc({ l: 1, c: 0 }), true)
  assert.equal(isHlc({ l: -1, c: 0 }), false)
})

test('createLogicalClock stamps monotonically across sources', () => {
  const clock = createLogicalClock({ nodeId: 'test-node' })
  const s1 = clock.stamp('github', 1000)
  const s2 = clock.stamp('netlify', 1000)
  const s3 = clock.stamp('github', 900)
  assert.ok(s1.ok && s2.ok && s3.ok)
  assert.equal(s1.stamp.lamport, 1)
  assert.equal(s3.stamp.lamport, 3)
  assert.deepEqual(s3.stamp.vector, { github: 2, netlify: 1 })
  assert.equal(hlcCompare(s1.stamp.hlc, s2.stamp.hlc), -1)
  assert.equal(hlcCompare(s2.stamp.hlc, s3.stamp.hlc), -1, 'late event still gets a later HLC')
  assert.equal(s1.stamp.node, 'test-node')
  assert.equal(clock.snapshot().lamport, 3)
})

test('createLogicalClock refuses drift and bad input without advancing', () => {
  const clock = createLogicalClock({ maxDriftMs: 1000 })
  assert.equal(clock.stamp('github', 5000, 1000).reason, 'clock_drift')
  assert.equal(clock.stamp('GitHub', 1000).reason, 'malformed_input')
  assert.equal(clock.stamp('github', -1).reason, 'malformed_input')
  assert.equal(clock.stamp('github', Number.NaN).reason, 'malformed_input')
  const snap = clock.snapshot()
  assert.equal(snap.lamport, 0)
  assert.equal(snap.refused, 1)
  assert.equal(snap.nodeId, 'nx-sync')
})
