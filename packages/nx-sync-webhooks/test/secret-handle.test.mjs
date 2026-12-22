import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSecretHandle } from '../src/secret-handle.mjs'
import { createNonceStore } from '../src/nonce-store.mjs'
import { sha256Hex } from '../src/_common/integration-api.mjs'
import { BASE_MS, FIXTURE_HMAC_KEY, fixtureFields, fixtureWebhook } from '../fixtures/receipts.mjs'
import { assertEnvelope } from './helpers.mjs'

test('reads only the injected env object, exposes fingerprint not secret', () => {
  const env = { NX_WEBHOOK_SECRET: FIXTURE_HMAC_KEY }
  const h = createSecretHandle(env)
  assert.deepEqual(h.state, { present: true, name: 'NX_WEBHOOK_SECRET', fingerprint: sha256Hex(FIXTURE_HMAC_KEY).slice(0, 12) })
  const serialised = JSON.stringify(h) + String(h) + JSON.stringify(Object.keys(h))
  assert.ok(!serialised.includes(FIXTURE_HMAC_KEY))
  assert.ok(Object.isFrozen(h))
})

test('ignores process.env entirely', () => {
  const before = process.env.NX_WEBHOOK_SECRET
  process.env.NX_WEBHOOK_SECRET = 'process-env-value-must-be-ignored'
  try {
    const h = createSecretHandle({})
    assert.equal(h.state.present, false)
    assert.equal(createSecretHandle(undefined).state.present, false)
  } finally {
    if (before === undefined) delete process.env.NX_WEBHOOK_SECRET
    else process.env.NX_WEBHOOK_SECRET = before
  }
})

test('absent or blank secret => verify and sign fail closed with missing_token', () => {
  for (const env of [{}, { NX_WEBHOOK_SECRET: '' }, { NX_WEBHOOK_SECRET: '   ' }, null, 'x']) {
    const h = createSecretHandle(env)
    assert.equal(h.state.present, false)
    assert.equal(h.state.fingerprint, null)
    const d = fixtureWebhook('github.push')
    assertEnvelope(h.verify(d.rawBody, d.headers, { now: BASE_MS, nonceStore: createNonceStore() }), { status: 'fail_closed', reason: 'missing_token' })
    assertEnvelope(h.sign(fixtureFields('github.push')), { status: 'fail_closed', reason: 'missing_token' })
  }
})

test('sign and verify round-trip through the handle', () => {
  const h = createSecretHandle({ NX_WEBHOOK_SECRET: FIXTURE_HMAC_KEY })
  const signed = h.sign(fixtureFields('nx.heartbeat'))
  assertEnvelope(signed, { status: 'ok' })
  const res = h.verify(signed.output.rawBody, signed.output.headers, { now: BASE_MS, nonceStore: createNonceStore() })
  assertEnvelope(res, { status: 'ok' })
})

test('caller cannot override the handle secret through options', () => {
  const h = createSecretHandle({ NX_WEBHOOK_SECRET: FIXTURE_HMAC_KEY })
  const d = fixtureWebhook('github.push')
  const res = h.verify(d.rawBody, d.headers, { now: BASE_MS, nonceStore: createNonceStore(), secret: 'attacker-chosen' })
  assertEnvelope(res, { status: 'ok' })
})

test('hostile env objects never throw', () => {
  const hostile = new Proxy(
    {},
    {
      get() {
        throw new Error('boom')
      },
    },
  )
  assert.doesNotThrow(() => createSecretHandle(hostile))
  assert.equal(createSecretHandle(hostile).state.present, false)
})
