/**
 * Shared test helpers. No network, no env reads: fetch is replaced with a tripwire
 * for the duration of every test file that imports this module.
 */
import assert from 'node:assert/strict'
import { NX_API_VERSION } from '../src/constants.mjs'

const realFetch = globalThis.fetch
export const networkCalls = []

/** Install a fetch tripwire; any call is recorded and rejected. */
export function installNetworkTripwire() {
  globalThis.fetch = async (...args) => {
    networkCalls.push(String(args[0]))
    throw new Error('network access is forbidden in nx-sync-webhooks tests')
  }
  return () => {
    globalThis.fetch = realFetch
  }
}

/** Assert the nx-integration/v1 envelope invariants. */
export function assertEnvelope(env, { status, reason, action } = {}) {
  assert.ok(env && typeof env === 'object', 'envelope must be an object')
  assert.ok(Object.isFrozen(env), 'envelope must be frozen')
  assert.equal(env.operational, false)
  assert.ok(['ok', 'reject', 'fail_closed'].includes(env.status), `bad status ${env.status}`)
  assert.ok(['read', 'preview_meta', 'complete', 'deny'].includes(env.action), `bad action ${env.action}`)
  assert.equal(typeof env.reason, 'string')
  assert.equal(env.repro.apiVersion, NX_API_VERSION)
  assert.match(env.digest, /^[0-9a-f]{64}$/)
  assert.deepEqual(Object.keys(env).sort(), ['action', 'digest', 'operational', 'output', 'reason', 'receipt', 'repro', 'status'])
  if (status !== undefined) assert.equal(env.status, status, `expected status ${status}, got ${env.status} (${env.reason})`)
  if (reason !== undefined) assert.equal(env.reason, reason, `expected reason ${reason}, got ${env.reason}`)
  if (action !== undefined) assert.equal(env.action, action)
  if (env.status === 'fail_closed') assert.equal(env.output, null)
  return env
}

/** Assert a value is not thrown on and returns an envelope for every input in `inputs`. */
export function assertNeverThrows(fn, inputs) {
  for (const input of inputs) {
    let result
    assert.doesNotThrow(() => {
      result = fn(input)
    }, `threw on input of type ${typeof input}`)
    assert.ok(result !== undefined)
  }
}

export const HOSTILE_INPUTS = Object.freeze([
  undefined,
  null,
  0,
  -1,
  Number.NaN,
  Infinity,
  '',
  'x',
  '{',
  'null',
  '[]',
  '"str"',
  true,
  [],
  [1, 2],
  {},
  { id: 1 },
  Object.create(null),
  () => 1,
  Symbol('s'),
  10n,
])
