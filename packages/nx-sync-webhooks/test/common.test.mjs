/**
 * Behaviour of the copied BUILD-NX shared kernels as this package relies on them.
 * Includes regression tests for the two kernel quirks that ingress works around.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  canonicalize,
  containsSecretShape,
  envelope,
  failClosed,
  fingerprint,
  publicTokenState,
  redactValue,
  resolveToken,
  safeEqualHex,
  sha256Hex,
} from '../src/_common/integration-api.mjs'
import { buildReceipt, verifyWebhook } from '../src/_common/webhook-receipt.mjs'
import { createAuditLog } from '../src/_common/audit-log.mjs'
import { BASE_MS, FIXTURE_HMAC_KEY, fixtureWebhook } from '../fixtures/receipts.mjs'

test('canonicalize sorts keys recursively', () => {
  assert.equal(canonicalize({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } }), '{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}')
  assert.equal(canonicalize(undefined), 'null')
})

test('redaction masks secret keys and values', () => {
  const r = redactValue({ Authorization: 'x', nested: { apiKey: 'y', note: 'Bearer abc' }, list: ['ghp_abcdefghijkl'] })
  assert.equal(r.Authorization, '[REDACTED]')
  assert.equal(r.nested.apiKey, '[REDACTED]')
  assert.equal(r.nested.note, '[REDACTED]')
  assert.equal(r.list[0], '[REDACTED]')
  assert.equal(containsSecretShape({ a: 'sk-abcdefghijk' }), true)
  assert.equal(containsSecretShape({ a: 'plain' }), false)
})

test('token resolver exposes a fingerprint, publicTokenState hides the token', () => {
  const r = resolveToken({ NX_WEBHOOK_SECRET: ` ${FIXTURE_HMAC_KEY} ` }, ['NX_WEBHOOK_SECRET'])
  assert.equal(r.present, true)
  assert.equal(r.fingerprint, fingerprint(FIXTURE_HMAC_KEY))
  const pub = publicTokenState(r)
  assert.deepEqual(Object.keys(pub).sort(), ['fingerprint', 'name', 'present'])
  assert.ok(!JSON.stringify(pub).includes(FIXTURE_HMAC_KEY))
  assert.equal(fingerprint(''), null)
})

test('safeEqualHex', () => {
  assert.equal(safeEqualHex('ab', 'ab'), true)
  assert.equal(safeEqualHex('ab', 'ac'), false)
  assert.equal(safeEqualHex('ab', 'abc'), false)
  assert.equal(safeEqualHex('', ''), false)
  assert.equal(safeEqualHex(1, 1), false)
})

test('envelope digest covers requestId, action, seed, output, reason', () => {
  const a = envelope({ status: 'ok', action: 'read', output: { x: 1 }, seed: 's', requestId: 'r' })
  const b = envelope({ status: 'ok', action: 'read', output: { x: 1 }, seed: 's', requestId: 'r2' })
  assert.notEqual(a.digest, b.digest)
  assert.equal(a.digest, sha256Hex(canonicalize({ requestId: 'r', action: 'read', seed: 's', output: { x: 1 }, reason: 'ok' })))
  assert.equal(failClosed('x').status, 'fail_closed')
})

test('buildReceipt rejects unknown source/type', () => {
  assert.equal(buildReceipt({ source: 'gitlab', type: 'github.push' }), null)
  assert.equal(buildReceipt({ source: 'github', type: 'github.release' }), null)
})

test('kernel quirk 1: verifyWebhook drops payloadRedacted on rebuild (ingress rebuilds instead)', () => {
  const d = fixtureWebhook('nx.heartbeat')
  const res = verifyWebhook(d.rawBody, d.headers, { secret: FIXTURE_HMAC_KEY, now: BASE_MS })
  assert.equal(res.status, 'ok')
  assert.deepEqual(res.output.receipt.payloadRedacted, {}, 'documented kernel behaviour; see src/ingress.mjs')
})

test('kernel quirk 2: verifyWebhook assumes an object body (ingress pre-validates)', () => {
  assert.throws(() => verifyWebhook('null', { 'x-nx-signature': 'a'.repeat(64) }, { secret: FIXTURE_HMAC_KEY, now: BASE_MS }))
})

test('audit log chains, redacts and detects tampering', () => {
  const entries = []
  const sink = { entries, append: (e) => entries.push(e), list: () => entries.slice() }
  const log = createAuditLog({ sink })
  log.append({ ts: '2026-11-29T04:15:00.000Z', kind: 'webhook', payload: { token: 'should-hide', note: 'ok' } })
  log.append({ ts: '2026-11-29T04:15:01.000Z', kind: 'deny', payload: { reason: 'denied_side_effect' } })
  assert.equal(entries[0].payloadRedacted.token, '[REDACTED]')
  assert.equal(entries[1].prevDigest, entries[0].digest)
  assert.deepEqual(log.verifyChain(), { ok: true, breakAt: 0, length: 2 })
  assert.equal(log.append({ kind: 'bogus' }).status, 'fail_closed')
  entries[0] = { ...entries[0], actor: 'mallory' }
  assert.deepEqual(log.verifyChain(), { ok: false, breakAt: 1 })
})
