import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ingestWebhook, ingestWebhooks } from '../src/ingress.mjs'
import { createNonceStore } from '../src/nonce-store.mjs'
import { canonicalize, hmacSha256Hex } from '../src/_common/integration-api.mjs'
import { ALL_TYPES, BASE_MS, FIXTURE_HMAC_KEY, OTHER_HMAC_KEY, fixtureFields, fixtureWebhook } from '../fixtures/receipts.mjs'
import { assertEnvelope, HOSTILE_INPUTS } from './helpers.mjs'

const NOW = BASE_MS + 1000
const opts = (extra = {}) => ({ secret: FIXTURE_HMAC_KEY, now: NOW, nonceStore: createNonceStore(), ...extra })

function signRaw(body, secret = FIXTURE_HMAC_KEY) {
  return hmacSha256Hex(secret, canonicalize({ id: body.id, ts: body.ts, source: body.source, type: body.type, payloadRedacted: body.payloadRedacted, nonce: body.nonce }))
}

test('accepts every fixture type with header + body signature', () => {
  for (const type of ALL_TYPES) {
    const d = fixtureWebhook(type)
    const res = ingestWebhook(d.rawBody, d.headers, opts())
    assertEnvelope(res, { status: 'ok', reason: 'ok', action: 'read' })
    assert.equal(res.output.receipt.id, d.receipt.id)
    assert.deepEqual(res.output.receipt.payloadRedacted, d.receipt.payloadRedacted, `${type} payload must survive verification`)
    assert.equal(res.output.ingestedAtMs, NOW)
    assert.equal(res.receipt, res.output.receipt)
  }
})

test('accepts header-only and body-only signatures', () => {
  const h = fixtureWebhook('github.push', { signatureIn: 'header' })
  assertEnvelope(ingestWebhook(h.rawBody, h.headers, opts()), { status: 'ok' })
  const b = fixtureWebhook('github.push', { signatureIn: 'body', label: 'body-only' })
  assertEnvelope(ingestWebhook(b.rawBody, b.headers, opts()), { status: 'ok' })
})

test('header names are case-insensitive and sha256= prefix is optional', () => {
  const d = fixtureWebhook('github.push', { signatureIn: 'header' })
  const hex = d.headers['x-nx-signature'].replace('sha256=', '')
  assertEnvelope(ingestWebhook(d.rawBody, { 'X-NX-SIGNATURE': hex }, opts()), { status: 'ok' })
})

test('wrong key => signature_invalid', () => {
  const d = fixtureWebhook('github.push', { secret: OTHER_HMAC_KEY })
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts()), { status: 'fail_closed', reason: 'signature_invalid' })
})

test('tampered payload => signature_invalid', () => {
  const d = fixtureWebhook('nx.heartbeat')
  const body = JSON.parse(d.rawBody)
  body.payloadRedacted.tKernel += 500
  assertEnvelope(ingestWebhook(JSON.stringify(body), d.headers, opts()), { status: 'fail_closed', reason: 'signature_invalid' })
})

test('tampered nonce or id => signature_invalid', () => {
  const d = fixtureWebhook('github.push')
  for (const patch of [{ nonce: 'nxn_ffffffffffffffff' }, { id: 'nxr_ffffffffffffffff' }]) {
    const body = { ...JSON.parse(d.rawBody), ...patch }
    assertEnvelope(ingestWebhook(JSON.stringify(body), d.headers, opts()), { status: 'fail_closed', reason: 'signature_invalid' })
  }
})

test('tampered signature header => signature_invalid', () => {
  const d = fixtureWebhook('github.push', { signatureIn: 'header' })
  assertEnvelope(ingestWebhook(d.rawBody, { 'x-nx-signature': `sha256=${'0'.repeat(64)}` }, opts()), { status: 'fail_closed', reason: 'signature_invalid' })
  assertEnvelope(ingestWebhook(d.rawBody, { 'x-nx-signature': 'short' }, opts()), { status: 'fail_closed', reason: 'signature_invalid' })
})

test('missing signature everywhere => signature_invalid', () => {
  const d = fixtureWebhook('github.push', { signatureIn: 'header' })
  assertEnvelope(ingestWebhook(d.rawBody, {}, opts()), { status: 'fail_closed', reason: 'signature_invalid' })
  const body = JSON.parse(d.rawBody)
  delete body.signature
  assertEnvelope(ingestWebhook(JSON.stringify(body), {}, opts()), { status: 'fail_closed', reason: 'signature_invalid' })
})

test('replay of the same delivery => replay', () => {
  const store = createNonceStore()
  const d = fixtureWebhook('github.push')
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ nonceStore: store })), { status: 'ok' })
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ nonceStore: store, now: NOW + 5 })), { status: 'fail_closed', reason: 'replay' })
  assert.equal(store.size(), 1)
})

test('replay with a different signature transport is still a replay', () => {
  const store = createNonceStore()
  const a = fixtureWebhook('github.push', { signatureIn: 'body' })
  const b = fixtureWebhook('github.push', { signatureIn: 'header' })
  assertEnvelope(ingestWebhook(a.rawBody, a.headers, opts({ nonceStore: store })), { status: 'ok' })
  assertEnvelope(ingestWebhook(b.rawBody, b.headers, opts({ nonceStore: store })), { status: 'fail_closed', reason: 'replay' })
})

test('a failed signature does not consume the nonce', () => {
  const store = createNonceStore()
  const good = fixtureWebhook('github.push')
  const forged = fixtureWebhook('github.push', { secret: OTHER_HMAC_KEY })
  assertEnvelope(ingestWebhook(forged.rawBody, forged.headers, opts({ nonceStore: store })), { reason: 'signature_invalid' })
  assertEnvelope(ingestWebhook(good.rawBody, good.headers, opts({ nonceStore: store })), { status: 'ok' })
})

test('timestamp outside the window => reject/timestamp_window (old and future)', () => {
  const d = fixtureWebhook('github.push')
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ now: BASE_MS + 5 * 60 * 1000 + 1 })), { status: 'reject', reason: 'timestamp_window' })
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ now: BASE_MS - 5 * 60 * 1000 - 1 })), { status: 'reject', reason: 'timestamp_window' })
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ now: BASE_MS + 5 * 60 * 1000 })), { status: 'ok' })
})

test('custom window is honoured', () => {
  const d = fixtureWebhook('github.push')
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ now: BASE_MS + 2000, windowMs: 1000 })), { status: 'reject', reason: 'timestamp_window' })
})

test('a nonce store with a shorter memory than the window is refused', () => {
  const d = fixtureWebhook('github.push')
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ nonceStore: createNonceStore({ windowMs: 1000 }) })), { status: 'fail_closed', reason: 'malformed_input' })
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ windowMs: 1000, nonceStore: createNonceStore({ windowMs: 1000 }) })), { status: 'ok' })
})

test('future-dated receipt cannot be replayed after its first-seen time expires', () => {
  const store = createNonceStore()
  const window = 5 * 60 * 1000
  // receipt stamped BASE+window, first seen at BASE (allowed: exactly at the window edge)
  const d = fixtureWebhook('github.push', { offsetMs: window, label: 'future' })
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ nonceStore: store, now: BASE_MS })), { status: 'ok' })
  // a time-only expiry would forget the nonce after BASE+window; ts-anchored expiry keeps it
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ nonceStore: store, now: BASE_MS + window + 10 })), { status: 'fail_closed', reason: 'replay' })
})

test('going back in time cannot resurrect a pruned nonce', () => {
  const store = createNonceStore()
  const d = fixtureWebhook('github.push', { label: 'rewind' })
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ nonceStore: store, now: BASE_MS })), { status: 'ok' })
  store.prune(BASE_MS + 20 * 60 * 1000)
  assert.equal(store.size(), 0)
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ nonceStore: store, now: BASE_MS })), { status: 'reject', reason: 'timestamp_window' })
})

test('missing secret, now, or nonce store fail closed', () => {
  const d = fixtureWebhook('github.push')
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ secret: '' })), { status: 'fail_closed', reason: 'missing_token' })
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ secret: undefined })), { status: 'fail_closed', reason: 'missing_token' })
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ now: undefined })), { status: 'fail_closed', reason: 'malformed_input' })
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ nonceStore: undefined })), { status: 'fail_closed', reason: 'malformed_input' })
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ nonceStore: new Set() })), { status: 'fail_closed', reason: 'malformed_input' })
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, 'options'), { status: 'fail_closed' })
})

test('oversized body => over_budget before parsing', () => {
  const d = fixtureWebhook('github.push')
  assertEnvelope(ingestWebhook(d.rawBody, d.headers, opts({ maxBodyBytes: 64 })), { status: 'fail_closed', reason: 'over_budget' })
  assertEnvelope(ingestWebhook(`${' '.repeat(70 * 1024)}{}`, {}, opts()), { status: 'fail_closed', reason: 'over_budget' })
})

test('non-object JSON bodies never reach the shared verifier', () => {
  for (const body of ['null', '[]', '1', '"x"', 'true', '{', '']) {
    assertEnvelope(ingestWebhook(body, { 'x-nx-signature': 'a'.repeat(64) }, opts()), { status: 'fail_closed' })
  }
})

test('hostile raw bodies and headers never throw', () => {
  for (const input of HOSTILE_INPUTS) {
    assert.doesNotThrow(() => ingestWebhook(input, input, opts()))
    const d = fixtureWebhook('github.push', { signatureIn: 'body' })
    assert.doesNotThrow(() => ingestWebhook(d.rawBody, input, opts()))
  }
})

test('structural problems are reported before the HMAC check', () => {
  const d = fixtureWebhook('github.push')
  const body = { ...JSON.parse(d.rawBody), type: 'github.release' }
  assertEnvelope(ingestWebhook(JSON.stringify(body), d.headers, opts()), { status: 'fail_closed', reason: 'unknown_type' })
  const mismatch = { ...JSON.parse(d.rawBody), source: 'nx' }
  assertEnvelope(ingestWebhook(JSON.stringify(mismatch), d.headers, opts()), { status: 'fail_closed', reason: 'source_mismatch' })
})

test('secret-shaped values in the raw body fail closed and are not echoed', () => {
  const fields = fixtureFields('github.push')
  const body = {
    id: fields.id,
    ts: fields.ts,
    source: 'github',
    type: 'github.push',
    action: 'read',
    status: 'ok',
    repo: fields.repo,
    ref: fields.ref,
    requestId: 'r',
    seed: 's',
    nonce: fields.nonce,
    payloadRedacted: { leaked: 'sk-abcdefghijklmnopqrstuvwx' },
  }
  body.signature = { alg: 'hmac-sha256', hex: signRaw(body) }
  const res = assertEnvelope(ingestWebhook(JSON.stringify(body), {}, opts()), { status: 'fail_closed', reason: 'secret_in_payload' })
  assert.ok(!JSON.stringify(res).includes('sk-abcdefghijklmnopqrstuvwx'))
})

test('unredacted secret-named keys signed by a sloppy producer fail closed', () => {
  const fields = fixtureFields('github.push')
  const body = {
    id: fields.id,
    ts: fields.ts,
    source: 'github',
    type: 'github.push',
    repo: fields.repo,
    nonce: fields.nonce,
    payloadRedacted: { authorization: 'opaque-value', before: 'x' },
  }
  body.signature = { alg: 'hmac-sha256', hex: signRaw(body) }
  const res = assertEnvelope(ingestWebhook(JSON.stringify(body), {}, opts()), { status: 'fail_closed', reason: 'secret_in_payload' })
  assert.ok(!JSON.stringify(res).includes('opaque-value'))
})

test('nonce store full => nonce_store_full, existing nonce still reported as replay', () => {
  const store = createNonceStore({ capacity: 1 })
  const a = fixtureWebhook('github.push', { label: 'a' })
  const b = fixtureWebhook('github.push', { label: 'b' })
  assertEnvelope(ingestWebhook(a.rawBody, a.headers, opts({ nonceStore: store })), { status: 'ok' })
  assertEnvelope(ingestWebhook(b.rawBody, b.headers, opts({ nonceStore: store })), { status: 'fail_closed', reason: 'nonce_store_full' })
  assertEnvelope(ingestWebhook(a.rawBody, a.headers, opts({ nonceStore: store })), { status: 'fail_closed', reason: 'replay' })
})

test('envelope digest is deterministic for identical deliveries', () => {
  const d = fixtureWebhook('openai.completion')
  const r1 = ingestWebhook(d.rawBody, d.headers, opts())
  const r2 = ingestWebhook(d.rawBody, d.headers, opts())
  assert.equal(r1.digest, r2.digest)
  assert.equal(JSON.stringify(r1), JSON.stringify(r2))
})

test('ingestWebhooks processes items in order with per-item now', () => {
  const store = createNonceStore()
  const a = fixtureWebhook('github.push', { label: 'x1' })
  const b = fixtureWebhook('github.push', { label: 'x2' })
  const out = ingestWebhooks([{ ...a }, { ...b, now: BASE_MS + 10 * 60 * 1000 }, 'bad', { ...a }], opts({ nonceStore: store }))
  assert.equal(out.length, 4)
  assert.equal(out[0].status, 'ok')
  assert.equal(out[1].reason, 'timestamp_window')
  assert.equal(out[2].reason, 'malformed_input')
  // item 1 advanced the store's high-water mark past a's memory, so the late copy of a is
  // refused by age rather than by nonce lookup; either way it is not admitted.
  assert.equal(out[3].status, 'reject')
  assert.equal(out[3].reason, 'timestamp_window')
  assert.deepEqual(ingestWebhooks('nope'), [])
})
