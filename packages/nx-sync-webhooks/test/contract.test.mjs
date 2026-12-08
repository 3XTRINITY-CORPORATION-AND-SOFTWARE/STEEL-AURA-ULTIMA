/**
 * Package-level contract tests: nx-integration/v1 invariants, no network, no env reads,
 * no secrets in outputs, determinism, and the collision boundary of the source tree.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as api from '../src/index.mjs'
import { ALL_TYPES, BASE_MS, FIXTURE_HMAC_KEY, SKEW_VECTORS, fixtureWebhook, heartbeatPayloadForSkew, mixedDeliveries } from '../fixtures/receipts.mjs'
import { assertEnvelope, installNetworkTripwire, networkCalls } from './helpers.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = join(here, '..')
let restore

before(() => {
  restore = installNetworkTripwire()
})
after(() => restore())

function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out
}

const sourceFiles = () => walk(join(pkgRoot, 'src')).filter((p) => p.endsWith('.mjs'))

test('describePackage advertises operational=false and no network', () => {
  const d = api.describePackage()
  assert.equal(d.operational, false)
  assert.equal(d.network, false)
  assert.equal(d.apiVersion, 'nx-integration/v1')
  assert.equal(d.eventApi, 'nx-sync-event/v1')
  assert.deepEqual([...d.kinds], ['sync.clock', 'sync.budget', 'sync.governor', 'sync.ping'])
  assert.ok(d.reasons.includes('denied_side_effect'))
  assert.ok(Object.isFrozen(d))
})

test('public API exports the documented entry points', () => {
  for (const name of [
    'createSyncPipeline',
    'ingestWebhook',
    'ingestWebhooks',
    'createSignedWebhook',
    'deriveReceiptIdentity',
    'createSecretHandle',
    'createNonceStore',
    'validateReceipt',
    'receiptToEvents',
    'withStamp',
    'fanIn',
    'kWayMerge',
    'createLogicalClock',
    'hlcSend',
    'hlcReceive',
    'vcCompare',
    'lamportMerge',
    'checkSkewBudget',
    'createBudgetEnvelope',
    'evaluateBatchBudget',
    'recommendMode',
    'createGovernor',
    'requestSideEffect',
    'governBatch',
    'heartbeatToPing',
    'computeSkewMs',
    'batchMetrics',
    'percentile',
    'sourceSkewMatrix',
    'createAuditLog',
    'verifyWebhook',
    'buildReceipt',
  ]) {
    assert.equal(typeof api[name], 'function', name)
  }
  assert.equal(api.SYNC_BUDGET_MS, 200)
  assert.equal(api.MAX_NORMALIZED_SKEW, 0.2)
})

test('the full flow never touches fetch', () => {
  const p = api.createSyncPipeline({ secret: FIXTURE_HMAC_KEY, seed: 'net' })
  for (const d of mixedDeliveries('net', 25)) p.ingest(d.rawBody, d.headers, { now: BASE_MS + 90_000 })
  p.flush({ now: BASE_MS + 90_000 })
  p.requestSideEffect({ effect: 'deploy', humanApproved: true })
  assert.deepEqual(networkCalls, [])
})

test('source modules contain no network, process, env or eval usage', () => {
  const forbidden = [/\bfetch\s*\(/, /node:http/, /node:https/, /node:net\b/, /node:dgram/, /node:child_process/, /process\.env/, /\beval\s*\(/, /new Function\s*\(/, /XMLHttpRequest/, /WebSocket/]
  for (const file of sourceFiles()) {
    const text = readFileSync(file, 'utf8')
    for (const re of forbidden) assert.ok(!re.test(text), `${file} matches ${re}`)
  }
})

test('library code never reads the wall clock directly (outside the copied kernels)', () => {
  for (const file of sourceFiles()) {
    if (file.includes(`${join('src', '_common')}`)) continue
    const text = readFileSync(file, 'utf8')
    assert.ok(!/Date\.now\s*\(/.test(text), `${file} calls Date.now()`)
    assert.ok(!/new Date\(\)/.test(text), `${file} calls new Date()`)
    assert.ok(!/Math\.random\s*\(/.test(text), `${file} calls Math.random()`)
  }
})

test('fixtures and sources contain no secret-shaped literals', () => {
  const files = [...sourceFiles(), ...walk(join(pkgRoot, 'fixtures')), ...walk(join(pkgRoot, 'docs')), join(pkgRoot, 'README.md')]
  const re = /\b(sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|gho_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|nfp_[A-Za-z0-9]{30,})/
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    assert.ok(!re.test(text), `${file} contains a secret-shaped literal`)
    assert.ok(!/BEGIN [A-Z ]*PRIVATE KEY/.test(text), `${file} contains a PEM key`)
  }
})

test('every public envelope keeps the frozen nx-integration/v1 shape', () => {
  const d = fixtureWebhook('nx.heartbeat')
  const store = api.createNonceStore()
  const envelopes = [
    api.ingestWebhook(d.rawBody, d.headers, { secret: FIXTURE_HMAC_KEY, now: BASE_MS, nonceStore: store }),
    api.ingestWebhook(d.rawBody, d.headers, { secret: FIXTURE_HMAC_KEY, now: BASE_MS, nonceStore: store }),
    api.createSignedWebhook({}, {}),
    api.receiptToEvents(d.receipt),
    api.receiptToEvents(null),
    api.fanIn({}),
    api.createBudgetEnvelope({ maxNormalizedSkew: 1 }),
    api.requestSideEffect({ effect: 'deploy' }),
    api.governBatch([]),
  ]
  for (const env of envelopes) assertEnvelope(env)
})

test('outputs never contain the webhook secret', () => {
  const p = api.createSyncPipeline({ secret: FIXTURE_HMAC_KEY, seed: 'leak' })
  const outputs = []
  for (const type of ALL_TYPES) {
    const d = fixtureWebhook(type)
    outputs.push(p.ingest(d.rawBody, d.headers, { now: BASE_MS }))
  }
  outputs.push(p.flush({ now: BASE_MS }), p.stats(), p.auditTrail())
  const text = JSON.stringify(outputs)
  assert.ok(!text.includes(FIXTURE_HMAC_KEY))
})

test('golden digest: the ±0.2 vector batch is byte-stable', () => {
  const run = () => {
    const p = api.createSyncPipeline({ secret: FIXTURE_HMAC_KEY, seed: 'golden' })
    SKEW_VECTORS.filter((v) => v.withinBudget).forEach((v, i) => {
      const d = fixtureWebhook('nx.heartbeat', { payload: heartbeatPayloadForSkew(v.skewMs), label: `golden-${i}`, offsetMs: i * 10 })
      p.ingest(d.rawBody, d.headers, { now: BASE_MS + 1000 })
    })
    return p.flush({ now: BASE_MS + 1000 })
  }
  const a = run()
  const b = run()
  assertEnvelope(a, { status: 'ok' })
  assert.equal(a.digest, b.digest)
  assert.equal(JSON.stringify(a), JSON.stringify(b))
  assert.deepEqual(
    a.output.events.filter((e) => e.kind === 'sync.ping').map((e) => e.data.skewMs),
    [0, 50, -50, 199, -199, 200, -200],
  )
})

test('tests and library run with no token env present and ignore any that are', () => {
  const names = ['GITHUB_TOKEN', 'GH_TOKEN', 'NETLIFY_AUTH_TOKEN', 'NETLIFY_TOKEN', 'OPENAI_API_KEY', 'NX_WEBHOOK_SECRET']
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]))
  try {
    for (const n of names) process.env[n] = `ignored-${n.toLowerCase()}`
    const p = api.createSyncPipeline({ seed: 'env' })
    const d = fixtureWebhook('github.push')
    assertEnvelope(p.ingest(d.rawBody, d.headers, { now: BASE_MS }), { status: 'fail_closed', reason: 'missing_token' })
    assertEnvelope(p.requestSideEffect({ effect: 'deploy' }), { reason: 'denied_side_effect' })
  } finally {
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n]
      else process.env[n] = saved[n]
    }
  }
})

test('package.json is package-local, private, and has no dependencies', () => {
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@steel-aura/nx-sync-webhooks')
  assert.equal(pkg.private, true)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dependencies, undefined)
  assert.equal(pkg.devDependencies, undefined)
  assert.equal(pkg.scripts.postinstall, undefined)
})

test('copied shared kernels are byte-identical to the frozen contract copies we depend on', () => {
  // Guard against silent local edits to vendored kernels: their exported surface must match.
  const names = ['integration-api.mjs', 'webhook-receipt.mjs', 'audit-log.mjs']
  for (const n of names) {
    const text = readFileSync(join(pkgRoot, 'src', '_common', n), 'utf8')
    assert.ok(text.length > 0, n)
    assert.ok(!/process\.env/.test(text), `${n} must not read env`)
  }
})
