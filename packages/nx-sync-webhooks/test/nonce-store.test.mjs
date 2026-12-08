import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createNonceStore } from '../src/nonce-store.mjs'

test('add / duplicate / has', () => {
  const s = createNonceStore({ windowMs: 1000, capacity: 10 })
  assert.equal(s.add('nxn_aaaaaaaa', 0), 'added')
  assert.equal(s.add('nxn_aaaaaaaa', 10), 'duplicate')
  assert.equal(s.has('nxn_aaaaaaaa', 20), true)
  assert.equal(s.has('nxn_bbbbbbbb', 20), false)
  assert.equal(s.size(), 1)
  assert.equal(s.stats().replays, 1)
})

test('entries expire after the window', () => {
  const s = createNonceStore({ windowMs: 1000, capacity: 10 })
  s.add('n1-xxxxxx', 0)
  s.add('n2-xxxxxx', 500)
  assert.equal(s.prune(1001), 1)
  assert.equal(s.has('n1-xxxxxx', 1001), false)
  assert.equal(s.has('n2-xxxxxx', 1001), true)
  assert.equal(s.has('n2-xxxxxx', 1501), false)
  assert.equal(s.size(), 0)
})

test('full store refuses instead of evicting live nonces', () => {
  const s = createNonceStore({ windowMs: 1000, capacity: 2 })
  assert.equal(s.add('a-xxxxxxx', 0), 'added')
  assert.equal(s.add('b-xxxxxxx', 1), 'added')
  assert.equal(s.canAdmit(2), false)
  assert.equal(s.add('c-xxxxxxx', 2), 'full')
  assert.equal(s.has('a-xxxxxxx', 2), true, 'oldest live nonce must still be remembered')
  assert.equal(s.stats().refused, 1)
  // after expiry, capacity frees up
  assert.equal(s.canAdmit(1002), true)
  assert.equal(s.add('c-xxxxxxx', 1002), 'added')
})

test('invalid inputs are rejected without throwing', () => {
  const s = createNonceStore()
  assert.equal(s.add('', 0), 'invalid')
  assert.equal(s.add(5, 0), 'invalid')
  assert.equal(s.add('nxn_abcdefgh', Number.NaN), 'invalid')
  assert.equal(s.has(undefined, 0), false)
  assert.equal(s.prune('x'), 0)
})

test('bad config falls back to safe defaults', () => {
  const s = createNonceStore({ windowMs: -5, capacity: 0 })
  const st = s.stats()
  assert.equal(st.windowMs, 5 * 60 * 1000)
  assert.equal(st.capacity, 4096)
})

test('at(now) gives a Set-like view bound to one instant', () => {
  const s = createNonceStore({ windowMs: 1000 })
  const view = s.at(100)
  assert.equal(view.has('nxn_zzzzzzzz'), false)
  view.add('nxn_zzzzzzzz')
  assert.equal(s.has('nxn_zzzzzzzz', 150), true)
  assert.deepEqual(s.snapshot(), [{ nonce: 'nxn_zzzzzzzz', firstSeenMs: 100, expiresAtMs: 1100 }])
  assert.ok(Object.isFrozen(s.snapshot()))
})

test('expiry is anchored on the later of first-seen and receipt time', () => {
  const s = createNonceStore({ windowMs: 1000 })
  s.add('future-nonce', 0, 800)
  assert.deepEqual(s.snapshot()[0], { nonce: 'future-nonce', firstSeenMs: 0, expiresAtMs: 1800 })
  assert.equal(s.has('future-nonce', 1500), true)
  assert.equal(s.has('future-nonce', 1801), false)
  s.add('past-nonce', 2000, 100)
  assert.equal(s.snapshot()[0].expiresAtMs, 3000)
})

test('high-water mark only moves forward and drives pruning', () => {
  const s = createNonceStore({ windowMs: 1000 })
  s.add('a-nonce-1', 0)
  s.prune(5000)
  assert.equal(s.highWaterMs(), 5000)
  s.prune(10)
  assert.equal(s.highWaterMs(), 5000)
  assert.equal(s.size(), 0)
  // adding at an earlier instant still prunes against the high-water mark
  s.add('b-nonce-1', 10)
  assert.equal(s.has('b-nonce-1', 10), false)
  assert.equal(s.stats().highWaterMs, 5000)
  assert.equal(s.windowMs(), 1000)
})

test('at(now, ts) binds the receipt time for expiry', () => {
  const s = createNonceStore({ windowMs: 1000 })
  s.at(0, 900).add('bound-nonce')
  assert.equal(s.snapshot()[0].expiresAtMs, 1900)
})
