import { test } from 'node:test'
import assert from 'node:assert/strict'
import { countInversions, createHeap, fanIn, groupBySource, kWayMerge, makeEventComparator } from '../src/fanin.mjs'
import { receiptToEvents } from '../src/events.mjs'
import { hlcCompare, vcCompare } from '../src/clock.mjs'
import { createRng } from '../src/prng.mjs'
import { BASE_MS, mixedDeliveries, fixtureWebhook } from '../fixtures/receipts.mjs'
import { assertEnvelope } from './helpers.mjs'

const toEvents = (deliveries) => deliveries.flatMap((d) => receiptToEvents(d.receipt).output.events)

test('heap pops in comparator order', () => {
  const h = createHeap((a, b) => a - b)
  const rng = createRng('heap')
  const values = Array.from({ length: 200 }, () => rng.int(1000))
  values.forEach((v) => h.push(v))
  const out = []
  while (h.size()) out.push(h.pop())
  assert.deepEqual(out, [...values].sort((a, b) => a - b))
  assert.equal(h.pop(), undefined)
  assert.equal(h.peek(), undefined)
  const d = createHeap()
  ;['c', 'a', 'b'].forEach((x) => d.push(x))
  assert.equal(d.pop(), 'a')
})

test('kWayMerge merges sorted lists and tolerates junk', () => {
  assert.deepEqual(kWayMerge([[1, 4, 7], [2, 5], [3, 6, 8, 9]], (a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.deepEqual(kWayMerge([[1], 'x', null, [0]], (a, b) => a - b), [0, 1])
  assert.deepEqual(kWayMerge('x'), [])
  // equal keys keep list order
  const merged = kWayMerge([[{ k: 1, l: 'a' }], [{ k: 1, l: 'b' }]], (a, b) => a.k - b.k)
  assert.deepEqual(merged.map((m) => m.l), ['a', 'b'])
})

test('countInversions', () => {
  assert.equal(countInversions([1, 2, 3]), 0)
  assert.equal(countInversions([3, 2, 1]), 3)
  assert.equal(countInversions([2, 4, 1, 3, 5]), 3)
  assert.equal(countInversions('x'), 0)
  const rng = createRng('inv')
  for (let n = 0; n < 30; n += 1) {
    const arr = Array.from({ length: 25 }, () => rng.int(50))
    let brute = 0
    for (let i = 0; i < arr.length; i += 1) for (let j = i + 1; j < arr.length; j += 1) if (arr[i] > arr[j]) brute += 1
    assert.equal(countInversions(arr, (a, b) => a - b), brute)
  }
})

test('comparator orders by time, source rank, kind rank, then seeded key', () => {
  const cmp = makeEventComparator('s')
  const base = { id: 'x', source: 'github', kind: 'sync.clock', tsMs: 10 }
  assert.ok(cmp({ ...base, tsMs: 9 }, base) < 0)
  assert.ok(cmp({ ...base, source: 'netlify' }, base) > 0)
  assert.ok(cmp({ ...base, kind: 'sync.ping' }, base) > 0)
  const a = { ...base, id: 'a' }
  const b = { ...base, id: 'b' }
  assert.equal(Math.sign(cmp(a, b)), -Math.sign(cmp(b, a)))
  assert.equal(cmp(a, a), 0)
})

test('fanIn output is independent of arrival order (seeded permutations)', () => {
  const events = toEvents(mixedDeliveries('fan-seed', 40))
  const reference = fanIn(groupBySource(events), { seed: 'order', nowMs: BASE_MS + 120_000 })
  assertEnvelope(reference, { status: 'ok' })
  const rng = createRng('perm')
  for (let i = 0; i < 10; i += 1) {
    const shuffled = rng.shuffle(events)
    const res = fanIn(groupBySource(shuffled), { seed: 'order', nowMs: BASE_MS + 120_000 })
    assert.deepEqual(res.output.order, reference.output.order)
    assert.equal(res.output.digest, reference.output.digest)
    assert.equal(JSON.stringify(res.output.events), JSON.stringify(reference.output.events))
  }
})

test('fanIn ordering is non-decreasing in tsMs and stamps are monotone', () => {
  const res = fanIn(groupBySource(toEvents(mixedDeliveries('mono', 50))), { seed: 'm', nowMs: BASE_MS + 120_000 })
  const ev = res.output.events
  for (let i = 1; i < ev.length; i += 1) {
    assert.ok(ev[i - 1].tsMs <= ev[i].tsMs)
    assert.equal(ev[i].stamp.lamport, ev[i - 1].stamp.lamport + 1)
    assert.equal(hlcCompare(ev[i - 1].stamp.hlc, ev[i].stamp.hlc), -1)
    assert.ok(['before', 'equal'].includes(vcCompare(ev[i - 1].stamp.vector, ev[i].stamp.vector)))
  }
  const total = Object.values(res.output.perSource).reduce((a, b) => a + b, 0)
  assert.equal(total, ev.length)
})

test('seed only breaks exact ties', () => {
  const same = ['a', 'b', 'c', 'd', 'e'].map((label) => fixtureWebhook('github.push', { label, offsetMs: 0 }))
  const events = toEvents(same)
  const s1 = fanIn({ github: events }, { seed: 'one' }).output.order
  const s2 = fanIn({ github: events }, { seed: 'two' }).output.order
  assert.deepEqual([...s1].sort(), [...s2].sort())
  assert.notDeepEqual(s1, s2, 'different seeds should permute equal-timestamp events')
  const spaced = toEvents(['a', 'b', 'c'].map((label, i) => fixtureWebhook('github.push', { label, offsetMs: i * 1000 })))
  assert.deepEqual(fanIn({ github: spaced }, { seed: 'one' }).output.order, fanIn({ github: spaced }, { seed: 'two' }).output.order)
})

test('equal timestamps across sources follow SOURCE_RANK', () => {
  const ds = [fixtureWebhook('nx.deny', { label: 'n' }), fixtureWebhook('openai.completion', { label: 'o' }), fixtureWebhook('netlify.deploy', { label: 'l' }), fixtureWebhook('github.push', { label: 'g' })]
  const res = fanIn(groupBySource(toEvents(ds)), { seed: 'rank' })
  const clockSources = res.output.events.filter((e) => e.kind === 'sync.clock').map((e) => e.source)
  assert.deepEqual(clockSources, ['github', 'netlify', 'openai', 'nx'])
})

test('duplicates are dropped and counted; inversions reported per source', () => {
  const ds = [fixtureWebhook('github.push', { label: 'late', offsetMs: 5000 }), fixtureWebhook('github.push', { label: 'early', offsetMs: 0 })]
  const events = toEvents(ds)
  const res = fanIn({ github: [...events, events[0]] }, { seed: 'dup' })
  assertEnvelope(res, { status: 'ok' })
  assert.equal(res.output.duplicates, 1)
  assert.equal(res.output.events.length, 2)
  assert.equal(res.output.inversions.github, 1)
})

test('same event in two streams is a duplicate, not two events', () => {
  const events = toEvents([fixtureWebhook('github.push')])
  const res = fanIn([{ source: 'github', events }, { source: 'github', events }], { seed: 'x' })
  assert.equal(res.output.duplicates, 1)
  assert.equal(res.output.events.length, 1)
})

test('fails closed on malformed streams and foreign events', () => {
  const gh = toEvents([fixtureWebhook('github.push')])
  assertEnvelope(fanIn('x'), { status: 'fail_closed', reason: 'malformed_input' })
  assertEnvelope(fanIn({ github: 'x' }), { status: 'fail_closed', reason: 'malformed_input' })
  assertEnvelope(fanIn([{ source: 'github' }]), { status: 'fail_closed', reason: 'malformed_input' })
  assertEnvelope(fanIn({ gitlab: gh }), { status: 'fail_closed', reason: 'unknown_type' })
  assertEnvelope(fanIn({ netlify: gh }), { status: 'fail_closed', reason: 'source_mismatch' })
  assertEnvelope(fanIn({ github: [{ ...gh[0], tsMs: 1 }] }), { status: 'fail_closed', reason: 'malformed_input' })
  assertEnvelope(fanIn({ github: [null] }), { status: 'fail_closed', reason: 'malformed_input' })
})

test('nonce reuse across different receipts is a replay', () => {
  const a = fixtureWebhook('github.push', { label: 'a' })
  const b = fixtureWebhook('github.push', { label: 'b', fields: { nonce: a.receipt.nonce } })
  const res = fanIn({ github: toEvents([a, b]) }, { seed: 'r' })
  assertEnvelope(res, { status: 'fail_closed', reason: 'replay' })
})

test('same event id with different content is a replay', () => {
  const [e] = toEvents([fixtureWebhook('github.push')])
  const forged = receiptToEvents({ ...fixtureWebhook('github.push').receipt, requestId: 'other' }).output.events[0]
  assert.equal(forged.id, e.id)
  assertEnvelope(fanIn({ github: [e, forged] }, { seed: 'r' }), { status: 'fail_closed', reason: 'replay' })
})

test('events far in the future relative to nowMs fail closed with clock_drift', () => {
  const future = toEvents([fixtureWebhook('github.push', { offsetMs: 10 * 60 * 1000 })])
  assertEnvelope(fanIn({ github: future }, { nowMs: BASE_MS, maxDriftMs: 60_000 }), { status: 'fail_closed', reason: 'clock_drift' })
  assertEnvelope(fanIn({ github: future }, { nowMs: BASE_MS + 10 * 60 * 1000 }), { status: 'ok' })
})

test('empty streams produce an empty ok batch', () => {
  const res = assertEnvelope(fanIn({}), { status: 'ok' })
  assert.deepEqual(res.output.events, [])
  assert.equal(res.output.clock.lamport, 0)
})

test('groupBySource', () => {
  assert.deepEqual(groupBySource('x'), {})
  const g = groupBySource([{ source: 'a' }, { source: 'b' }, { source: 'a' }, null, { source: 5 }])
  assert.equal(g.a.length, 2)
  assert.equal(g.b.length, 1)
})
