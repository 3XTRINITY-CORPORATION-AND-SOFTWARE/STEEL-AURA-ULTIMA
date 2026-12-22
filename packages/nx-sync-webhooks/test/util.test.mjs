import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  canonicalBytes,
  clamp,
  clamp01,
  deepFreeze,
  finiteOr,
  intOrNull,
  isFiniteNumber,
  isNonEmptyString,
  isPlainObject,
  isoToMs,
  jsonClone,
  measureShape,
  msToIso,
  nonNegativeIntOr,
  normalizeHeaders,
  numOrNull,
  pick,
  safeJsonParse,
  strOrNull,
  utf8Bytes,
} from '../src/util.mjs'

test('isPlainObject accepts only plain objects', () => {
  assert.equal(isPlainObject({}), true)
  assert.equal(isPlainObject(Object.create(null)), true)
  assert.equal(isPlainObject([]), false)
  assert.equal(isPlainObject(null), false)
  assert.equal(isPlainObject(new Date()), false)
  assert.equal(isPlainObject(new Map()), false)
  assert.equal(isPlainObject('x'), false)
})

test('string and number predicates', () => {
  assert.equal(isNonEmptyString('a'), true)
  assert.equal(isNonEmptyString(''), false)
  assert.equal(isNonEmptyString('abc', 2), false)
  assert.equal(isFiniteNumber(1.5), true)
  assert.equal(isFiniteNumber(Number.NaN), false)
  assert.equal(isFiniteNumber('1'), false)
  assert.equal(finiteOr(Infinity, 7), 7)
  assert.equal(finiteOr(3, 7), 3)
  assert.equal(nonNegativeIntOr(-1, 9), 9)
  assert.equal(nonNegativeIntOr(4, 9), 4)
  assert.equal(nonNegativeIntOr(1.5, 9), 9)
})

test('clamp and clamp01 handle bad numbers conservatively', () => {
  assert.equal(clamp(5, 0, 3), 3)
  assert.equal(clamp(-5, 0, 3), 0)
  assert.equal(clamp(Number.NaN, 2, 3), 2)
  assert.equal(clamp01(0.4), 0.4)
  assert.equal(clamp01(2), 1)
  assert.equal(clamp01(-2), 0)
  assert.equal(clamp01(undefined), 0)
})

test('deepFreeze freezes nested structures and returns the input', () => {
  const v = { a: { b: [1, { c: 2 }] } }
  const out = deepFreeze(v)
  assert.equal(out, v)
  assert.ok(Object.isFrozen(v.a.b[1]))
  assert.equal(deepFreeze(5), 5)
})

test('jsonClone drops non-JSON values and copies deeply', () => {
  const src = { a: 1, b: [Infinity, 'x', true, null], c: { d: undefined, e: () => 1 } }
  const out = jsonClone(src)
  assert.deepEqual(out, { a: 1, b: [null, 'x', true, null], c: { d: null, e: null } })
  assert.notEqual(out.b, src.b)
})

test('safeJsonParse never throws', () => {
  assert.deepEqual(safeJsonParse('{"a":1}'), { ok: true, value: { a: 1 } })
  assert.equal(safeJsonParse('{').ok, false)
  assert.equal(safeJsonParse(undefined).ok, false)
  assert.equal(safeJsonParse(42).ok, false)
})

test('utf8Bytes and canonicalBytes count bytes, not code units', () => {
  assert.equal(utf8Bytes('abc'), 3)
  assert.equal(utf8Bytes('±'), 2)
  assert.equal(utf8Bytes(5), 0)
  assert.equal(canonicalBytes({ b: 1, a: 2 }), '{"a":2,"b":1}'.length)
})

test('isoToMs and msToIso round-trip and reject garbage', () => {
  const ms = Date.parse('2026-11-29T04:15:00.000Z')
  assert.equal(isoToMs('2026-11-29T04:15:00.000Z'), ms)
  assert.equal(msToIso(ms), '2026-11-29T04:15:00.000Z')
  assert.equal(isoToMs('not a date'), null)
  assert.equal(isoToMs(5), null)
  assert.equal(msToIso(Number.NaN), null)
  assert.equal(msToIso(8.64e15 + 1), null)
})

test('measureShape enforces depth and key limits', () => {
  assert.deepEqual(measureShape({ a: { b: 1 } }, 8, 10), { depth: 2, keys: 2, ok: true })
  let deep = {}
  const root = deep
  for (let i = 0; i < 12; i += 1) {
    deep.x = {}
    deep = deep.x
  }
  assert.equal(measureShape(root, 8, 1000).ok, false)
  const wide = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, i]))
  assert.equal(measureShape(wide, 8, 10).ok, false)
  assert.equal(measureShape(7, 8, 10).ok, true)
})

test('pick reads nested paths safely', () => {
  assert.equal(pick({ a: { b: { c: 3 } } }, ['a', 'b', 'c']), 3)
  assert.equal(pick({ a: 1 }, ['a', 'b']), undefined)
  assert.equal(pick(null, ['a']), undefined)
})

test('coercions return null for invalid values', () => {
  assert.equal(strOrNull('ok'), 'ok')
  assert.equal(strOrNull(''), null)
  assert.equal(strOrNull('abcdef', 3), null)
  assert.equal(numOrNull(1), 1)
  assert.equal(numOrNull(Number.NaN), null)
  assert.equal(intOrNull(3), 3)
  assert.equal(intOrNull(-3), null)
  assert.equal(intOrNull(3.2), null)
})

test('normalizeHeaders lowercases keys and keeps first array value', () => {
  assert.deepEqual(normalizeHeaders({ 'X-Nx-Signature': 'a', Accept: ['b', 'c'], n: 5 }), { 'x-nx-signature': 'a', accept: 'b' })
  assert.deepEqual(normalizeHeaders(null), {})
  assert.deepEqual(normalizeHeaders('x'), {})
  const hostile = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('boom')
      },
    },
  )
  assert.deepEqual(normalizeHeaders(hostile), {})
})
