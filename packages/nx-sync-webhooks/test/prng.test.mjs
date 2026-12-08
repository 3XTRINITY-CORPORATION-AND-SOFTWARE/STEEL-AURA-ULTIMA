import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRng, mulberry32Step, seedToUint32, seededKey } from '../src/prng.mjs'

test('seedToUint32 is stable and 32-bit', () => {
  const a = seedToUint32('alpha')
  assert.equal(a, seedToUint32('alpha'))
  assert.notEqual(a, seedToUint32('beta'))
  assert.ok(Number.isInteger(a) && a >= 0 && a < 2 ** 32)
  assert.equal(seedToUint32(undefined), seedToUint32(''))
})

test('mulberry32Step is pure and yields values in [0, 1)', () => {
  const [s1, v1] = mulberry32Step(1)
  const [s2, v2] = mulberry32Step(1)
  assert.equal(s1, s2)
  assert.equal(v1, v2)
  let state = 12345
  for (let i = 0; i < 1000; i += 1) {
    const [next, v] = mulberry32Step(state)
    assert.ok(v >= 0 && v < 1)
    state = next
  }
})

test('same seed => same sequence; different seed => different sequence', () => {
  const a = createRng('seed-1')
  const b = createRng('seed-1')
  const c = createRng('seed-2')
  const sa = Array.from({ length: 20 }, () => a.next())
  const sb = Array.from({ length: 20 }, () => b.next())
  const sc = Array.from({ length: 20 }, () => c.next())
  assert.deepEqual(sa, sb)
  assert.notDeepEqual(sa, sc)
  assert.equal(a.draws, 20)
})

test('int and range stay within bounds and handle bad args', () => {
  const r = createRng('bounds')
  for (let i = 0; i < 500; i += 1) {
    const n = r.int(7)
    assert.ok(Number.isInteger(n) && n >= 0 && n < 7)
    const m = r.range(-3, 3)
    assert.ok(m >= -3 && m <= 3)
  }
  assert.equal(r.int(0), 0)
  assert.equal(r.int(-2), 0)
  assert.equal(r.int(1.5), 0)
  assert.equal(r.range(5, 1), 5)
  assert.equal(r.range('a', 1), 0)
})

test('int covers the whole range over many draws', () => {
  const r = createRng('coverage')
  const seen = new Set()
  for (let i = 0; i < 400; i += 1) seen.add(r.int(10))
  assert.equal(seen.size, 10)
})

test('shuffle returns a permutation without mutating input', () => {
  const r = createRng('shuffle')
  const input = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8])
  const out = r.shuffle(input)
  assert.deepEqual([...out].sort((x, y) => x - y), [...input])
  assert.notEqual(out, input)
  assert.deepEqual(createRng('shuffle').shuffle(input), out)
  assert.deepEqual(r.shuffle('nope'), [])
})

test('pick and hex', () => {
  const r = createRng('pick')
  assert.equal(r.pick([]), undefined)
  assert.equal(r.pick('x'), undefined)
  assert.ok(['a', 'b'].includes(r.pick(['a', 'b'])))
  const h = r.hex(32)
  assert.match(h, /^[0-9a-f]{32}$/)
  assert.equal(r.hex(0), '')
})

test('seededKey depends on both seed and id', () => {
  assert.match(seededKey('s', 'id'), /^[0-9a-f]{64}$/)
  assert.equal(seededKey('s', 'id'), seededKey('s', 'id'))
  assert.notEqual(seededKey('s', 'id'), seededKey('t', 'id'))
  assert.notEqual(seededKey('s', 'id'), seededKey('s', 'id2'))
  assert.equal(seededKey(5, null), seededKey('', ''))
})
