import { test } from 'node:test'
import assert from 'node:assert/strict'
import { eventDigest, eventIdFor, isSyncEvent, kindsForType, receiptToEvents, withStamp } from '../src/events.mjs'
import { ALL_TYPES, BASE_MS, HEAD_SHA, fixtureWebhook } from '../fixtures/receipts.mjs'
import { assertEnvelope, HOSTILE_INPUTS } from './helpers.mjs'

const eventsOf = (type, opts) => assertEnvelope(receiptToEvents(fixtureWebhook(type, opts).receipt), { status: 'ok' }).output.events
const withPayload = (type, payload) => fixtureWebhook(type, { payload, label: `${type}-custom` }).receipt

test('every type yields sync.clock first and the documented extra kinds', () => {
  for (const type of ALL_TYPES) {
    const events = eventsOf(type)
    assert.equal(events[0].kind, 'sync.clock')
    const kinds = events.map((e) => e.kind)
    for (const k of kindsForType(type)) assert.ok(kinds.includes(k), `${type} missing ${k}`)
    for (const e of events) {
      assert.ok(isSyncEvent(e), `${type}/${e.kind} invalid`)
      assert.ok(Object.isFrozen(e) && Object.isFrozen(e.data))
      assert.equal(e.stamp, null)
      assert.equal(e.tsMs, BASE_MS)
      assert.equal(e.api, 'nx-sync-event/v1')
    }
  }
})

test('event ids are deterministic per receipt and kind', () => {
  const a = eventsOf('nx.heartbeat')
  const b = eventsOf('nx.heartbeat')
  assert.deepEqual(a.map((e) => e.id), b.map((e) => e.id))
  assert.equal(a[0].id, eventIdFor(a[0].receiptId, 'sync.clock'))
  assert.notEqual(a[0].id, a[1].id)
  assert.equal(JSON.stringify(a), JSON.stringify(b))
})

test('github.push summary', () => {
  const [clock] = eventsOf('github.push')
  assert.deepEqual(clock.data.summary, { ref: 'refs/heads/feat/nx-bridge-sync-webhooks', before: '4a43a646b09febdda31808c5ead0efa6f4ae5939', after: HEAD_SHA, commitCount: 2, forced: false })
  assert.equal(clock.repo, '3XTRINITY-CORPORATION-AND-SOFTWARE/STEEL-AURA-ULTIMA')
  const listed = receiptToEvents(withPayload('github.push', { commits: [{}, {}, {}], before: 'nope' })).output.events[0]
  assert.equal(listed.data.summary.commitCount, 3)
  assert.equal(listed.data.summary.before, null)
})

test('github.pull_request summary and validation', () => {
  const [clock] = eventsOf('github.pull_request')
  assert.equal(clock.data.summary.number, 38)
  assert.equal(clock.data.summary.state, 'open')
  assert.equal(clock.data.summary.merged, false)
  assert.equal(clock.data.summary.baseRef, 'main')
  assertEnvelope(receiptToEvents(withPayload('github.pull_request', { number: 0 })), { status: 'fail_closed', reason: 'malformed_input' })
  assertEnvelope(receiptToEvents(withPayload('github.pull_request', {})), { status: 'fail_closed', reason: 'malformed_input' })
})

test('github.workflow_run summary computes duration', () => {
  const [clock] = eventsOf('github.workflow_run')
  assert.equal(clock.data.summary.durationMs, 150_000)
  assert.equal(clock.data.summary.conclusion, 'success')
  const neg = receiptToEvents(withPayload('github.workflow_run', { id: 1, run_started_at: '2026-11-29T04:12:00Z', updated_at: '2026-11-29T04:10:00Z' })).output.events[0]
  assert.equal(neg.data.summary.durationMs, null)
  assertEnvelope(receiptToEvents(withPayload('github.workflow_run', { name: 'CI' })), { status: 'fail_closed', reason: 'malformed_input' })
})

test('netlify deploys produce clock + build-time budget events', () => {
  const events = eventsOf('netlify.deploy_preview')
  assert.deepEqual(events.map((e) => e.kind), ['sync.clock', 'sync.budget'])
  assert.equal(events[0].data.summary.context, 'deploy-preview')
  assert.equal(events[1].data.resource, 'build_ms')
  assert.equal(events[1].data.used, 42_000)
  assert.equal(events[0].siteId, '1082c1a5-9e71-43ca-a70d-cf4c1c30c942')
  const prod = eventsOf('netlify.deploy')
  assert.equal(prod[0].data.summary.context, 'production')
  const noTime = receiptToEvents(withPayload('netlify.deploy', { state: 'building' })).output.events
  assert.deepEqual(noTime.map((e) => e.kind), ['sync.clock'])
})

test('deploy_preview with a contradicting context is malformed', () => {
  assertEnvelope(receiptToEvents(withPayload('netlify.deploy_preview', { context: 'production' })), { status: 'fail_closed', reason: 'malformed_input' })
})

test('openai.completion produces a token budget event; usage must add up', () => {
  const events = eventsOf('openai.completion')
  const budget = events.find((e) => e.kind === 'sync.budget')
  assert.deepEqual({ ...budget.data }, { resource: 'tokens', used: 200, limit: 32000, withinBudget: true, model: 'gpt-4o-mini', origin: 'mock' })
  const derived = receiptToEvents(withPayload('openai.completion', { model: 'gpt-4.1', source: 'mock', usage: { input: 5, output: 7 } })).output.events
  assert.equal(derived[0].data.summary.totalTokens, 12)
  assertEnvelope(receiptToEvents(withPayload('openai.completion', { usage: { input: 5, output: 7, total: 99 } })), { status: 'fail_closed', reason: 'malformed_input' })
  assertEnvelope(receiptToEvents(withPayload('openai.completion', { model: 'gpt-4o' })), { status: 'fail_closed', reason: 'malformed_input' })
})

test('openai model and origin are normalised, never trusted', () => {
  const e = receiptToEvents(withPayload('openai.completion', { model: 'gpt-9-ultra', source: 'live', usage: { total: 10 } })).output.events
  assert.equal(e[0].data.summary.model, 'unknown')
  assert.equal(e[0].data.summary.origin, 'unverified')
})

test('openai token budget honours a tighter envelope', () => {
  const r = receiptToEvents(fixtureWebhook('openai.completion').receipt, { budget: { maxTokens: 100 } })
  const budget = r.output.events.find((e) => e.kind === 'sync.budget')
  assert.equal(budget.data.withinBudget, false)
  assert.equal(budget.data.limit, 100)
})

test('nx.heartbeat produces a ping event with the sync-kernel formula', () => {
  const [clock, ping] = eventsOf('nx.heartbeat')
  assert.equal(clock.kind, 'sync.clock')
  assert.equal(ping.kind, 'sync.ping')
  assert.equal(ping.data.skewMs, 12)
  assert.equal(ping.data.withinBudget, true)
  assertEnvelope(receiptToEvents(withPayload('nx.heartbeat', { tClient: 1 })), { status: 'fail_closed', reason: 'malformed_input' })
})

test('nx.deny and non-ok receipts produce governor events that deny', () => {
  const events = eventsOf('nx.deny')
  const gov = events.find((e) => e.kind === 'sync.governor')
  assert.equal(gov.data.effect, 'deploy')
  assert.equal(gov.data.allowSideEffects, false)
  const rejectedPush = fixtureWebhook('github.push', { fields: { status: 'reject' }, label: 'rejected-push' }).receipt
  const kinds = receiptToEvents(rejectedPush).output.events.map((e) => e.kind)
  assert.deepEqual(kinds, ['sync.clock', 'sync.governor'])
})

test('receiptToEvents fails closed on invalid receipts', () => {
  for (const input of HOSTILE_INPUTS) assert.equal(receiptToEvents(input).status, 'fail_closed')
  const r = fixtureWebhook('github.push').receipt
  assertEnvelope(receiptToEvents({ ...r, type: 'github.release' }), { status: 'fail_closed', reason: 'unknown_type' })
  assertEnvelope(receiptToEvents({ ...r, signature: { alg: 'hmac-sha256', hex: '' } }), { status: 'fail_closed', reason: 'malformed_input' })
})

test('withStamp attaches a stamp and recomputes the digest', () => {
  const [e] = eventsOf('github.push')
  const s = withStamp(e, { lamport: 1, vector: { github: 1 }, hlc: { l: 1, c: 0 } })
  assert.equal(s.stamp.lamport, 1)
  assert.notEqual(s.digest, e.digest)
  assert.equal(s.digest, eventDigest(s))
  assert.ok(isSyncEvent(s))
  assert.equal(withStamp(e, null), null)
  assert.equal(withStamp(null, {}), null)
})

test('isSyncEvent detects tampering', () => {
  const [e] = eventsOf('github.push')
  assert.equal(isSyncEvent({ ...e, tsMs: e.tsMs + 1 }), false)
  assert.equal(isSyncEvent({ ...e, kind: 'sync.other' }), false)
  assert.equal(isSyncEvent(null), false)
})

test('kindsForType', () => {
  assert.deepEqual(kindsForType('github.push'), ['sync.clock'])
  assert.deepEqual(kindsForType('nx.heartbeat'), ['sync.clock', 'sync.ping'])
  assert.deepEqual(kindsForType('nx.deny'), ['sync.clock', 'sync.governor'])
})
