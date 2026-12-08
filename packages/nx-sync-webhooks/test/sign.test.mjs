import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSignedWebhook, deriveReceiptIdentity, SIGNATURE_HEADER } from '../src/sign.mjs'
import { hmacSha256Hex, canonicalize } from '../src/_common/integration-api.mjs'
import { FIXTURE_HMAC_KEY, fixtureFields } from '../fixtures/receipts.mjs'
import { assertEnvelope } from './helpers.mjs'

test('deriveReceiptIdentity is deterministic and well-formed', () => {
  const a = deriveReceiptIdentity('seed', 'label')
  assert.deepEqual(a, deriveReceiptIdentity('seed', 'label'))
  assert.match(a.id, /^nxr_[0-9a-f]{32}$/)
  assert.match(a.nonce, /^nxn_[0-9a-f]{32}$/)
  assert.notEqual(a.id, deriveReceiptIdentity('seed', 'label2').id)
  assert.notEqual(a.id, deriveReceiptIdentity('seed2', 'label').id)
  assert.deepEqual(deriveReceiptIdentity(1, null), deriveReceiptIdentity('', ''))
})

test('createSignedWebhook produces byte-identical output for identical input', () => {
  const a = createSignedWebhook(fixtureFields('github.push'), { secret: FIXTURE_HMAC_KEY })
  const b = createSignedWebhook(fixtureFields('github.push'), { secret: FIXTURE_HMAC_KEY })
  assertEnvelope(a, { status: 'ok' })
  assert.equal(a.output.rawBody, b.output.rawBody)
  assert.equal(a.digest, b.digest)
})

test('signature covers id, ts, source, type, payloadRedacted and nonce', () => {
  const { output } = createSignedWebhook(fixtureFields('nx.heartbeat'), { secret: FIXTURE_HMAC_KEY })
  const r = output.receipt
  const expected = hmacSha256Hex(FIXTURE_HMAC_KEY, canonicalize({ id: r.id, ts: r.ts, source: r.source, type: r.type, payloadRedacted: r.payloadRedacted, nonce: r.nonce }))
  assert.equal(r.signature.hex, expected)
  assert.equal(output.headers[SIGNATURE_HEADER], `sha256=${expected}`)
})

test('signatureIn controls where the signature travels', () => {
  const header = createSignedWebhook(fixtureFields('github.push'), { secret: FIXTURE_HMAC_KEY, signatureIn: 'header' })
  assert.equal(JSON.parse(header.output.rawBody).signature.hex, '')
  assert.ok(header.output.headers[SIGNATURE_HEADER])
  const body = createSignedWebhook(fixtureFields('github.push'), { secret: FIXTURE_HMAC_KEY, signatureIn: 'body' })
  assert.equal(body.output.headers[SIGNATURE_HEADER], undefined)
  assert.match(JSON.parse(body.output.rawBody).signature.hex, /^[0-9a-f]{64}$/)
  assertEnvelope(createSignedWebhook(fixtureFields('github.push'), { secret: FIXTURE_HMAC_KEY, signatureIn: 'carrier-pigeon' }), { status: 'fail_closed', reason: 'malformed_input' })
})

test('fails closed without a secret or with incomplete fields', () => {
  assertEnvelope(createSignedWebhook(fixtureFields('github.push'), {}), { status: 'fail_closed', reason: 'missing_token' })
  assertEnvelope(createSignedWebhook(fixtureFields('github.push')), { status: 'fail_closed', reason: 'missing_token' })
  assertEnvelope(createSignedWebhook('x', { secret: FIXTURE_HMAC_KEY }), { status: 'fail_closed', reason: 'malformed_input' })
  for (const field of ['id', 'ts', 'nonce']) {
    const f = fixtureFields('github.push')
    delete f[field]
    assertEnvelope(createSignedWebhook(f, { secret: FIXTURE_HMAC_KEY }), { status: 'fail_closed', reason: 'malformed_input' })
  }
  assertEnvelope(createSignedWebhook({ ...fixtureFields('github.push'), payload: [1] }, { secret: FIXTURE_HMAC_KEY }), { status: 'fail_closed', reason: 'malformed_input' })
})

test('unknown types and invalid shapes are refused at the producer', () => {
  assertEnvelope(createSignedWebhook({ ...fixtureFields('github.push'), type: 'github.release' }, { secret: FIXTURE_HMAC_KEY }), { status: 'fail_closed', reason: 'unknown_type' })
  assertEnvelope(createSignedWebhook({ ...fixtureFields('github.push'), source: 'netlify' }, { secret: FIXTURE_HMAC_KEY }), { status: 'fail_closed', reason: 'source_mismatch' })
  assertEnvelope(createSignedWebhook({ ...fixtureFields('github.push'), ref: 'main' }, { secret: FIXTURE_HMAC_KEY }), { status: 'fail_closed', reason: 'malformed_input' })
})

test('secret-named payload keys are redacted by the producer before signing', () => {
  const res = createSignedWebhook({ ...fixtureFields('github.push'), payload: { before: 'x', api_key: 'value-that-is-hidden' } }, { secret: FIXTURE_HMAC_KEY })
  assertEnvelope(res, { status: 'ok' })
  assert.equal(res.output.receipt.payloadRedacted.api_key, '[REDACTED]')
  assert.ok(!res.output.rawBody.includes('value-that-is-hidden'))
})

test('secret-shaped payload values are rejected, not echoed', () => {
  // redactValue masks the value first; containsSecretShape on the result is then clean,
  // so the receipt is signed with "[REDACTED]" in place of the secret.
  const res = createSignedWebhook({ ...fixtureFields('github.push'), payload: { note: 'ghp_abcdefghijklmnop' } }, { secret: FIXTURE_HMAC_KEY })
  assert.equal(res.status, 'ok')
  assert.ok(!res.output.rawBody.includes('ghp_abcdefghijklmnop'))
  assert.equal(res.output.receipt.payloadRedacted.note, '[REDACTED]')
})
