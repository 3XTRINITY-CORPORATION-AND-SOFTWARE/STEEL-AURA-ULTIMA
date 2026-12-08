import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGovernor, governBatch, isSideEffect, modeReasons, recommendMode, requestSideEffect } from '../src/governor.mjs'
import { SIDE_EFFECTS } from '../src/constants.mjs'
import { assertEnvelope, HOSTILE_INPUTS } from './helpers.mjs'

test('recommendMode priority mirrors sync-kernel', () => {
  assert.equal(recommendMode({ skewMs: 0, cpuLoad: 0.1, glitchScore: 0 }), 'aligned')
  assert.equal(recommendMode({ skewMs: 201, cpuLoad: 0, glitchScore: 0 }), 'safe_viz')
  assert.equal(recommendMode({ skewMs: 0, cpuLoad: 0.85, glitchScore: 0 }), 'safe_viz')
  assert.equal(recommendMode({ skewMs: 0, cpuLoad: 0, glitchScore: 0.5 }), 'safe_viz')
  assert.equal(recommendMode({ skewMs: 200 }), 'aligned')
  assert.equal(recommendMode({ skewMs: 0, cpuLoad: 0.5, budget: { cpuSoftLimit: 0.4 } }), 'safe_viz')
})

test('recommendMode fails closed to safe_viz on invalid samples', () => {
  for (const input of HOSTILE_INPUTS) assert.equal(recommendMode(input), 'safe_viz')
  assert.equal(recommendMode({ skewMs: Number.NaN }), 'safe_viz')
})

test('modeReasons explains degradation', () => {
  assert.deepEqual(modeReasons({ skewMs: 0 }), [])
  assert.deepEqual(modeReasons({ skewMs: 500, cpuLoad: 0.9, glitchScore: 0.9 }), ['skew_budget', 'cpu_soft_limit', 'glitch_soft_limit'])
  assert.deepEqual(modeReasons(null), ['invalid_sample'])
})

test('every side effect is denied, whatever the flags say', () => {
  for (const effect of SIDE_EFFECTS) {
    for (const flags of [{}, { humanApproved: true }, { token: 'present' }, { mode: 'live' }, { humanApproved: true, mode: 'live', force: true }]) {
      const res = requestSideEffect({ effect, requestId: 'r1', seed: 's', ...flags })
      assertEnvelope(res, { status: 'fail_closed', reason: 'denied_side_effect', action: 'deny' })
      assert.equal(res.operational, false)
      assert.equal(res.repro.seed, 's')
    }
  }
})

test('unknown or malformed side-effect requests are denied as malformed', () => {
  for (const req of [undefined, null, 'deploy', {}, { effect: 'teleport' }, { effect: 5 }]) {
    assertEnvelope(requestSideEffect(req), { status: 'fail_closed', reason: 'malformed_input', action: 'deny' })
  }
  assert.equal(isSideEffect('deploy'), true)
  assert.equal(isSideEffect('merge'), true)
  assert.equal(isSideEffect('read'), false)
})

test('governor degrades immediately and recovers with hysteresis', () => {
  const g = createGovernor({ recoverAfter: 2 })
  assert.equal(g.observe({ skewMs: 10 }).mode, 'aligned')
  const bad = g.observe({ skewMs: 300, atMs: 5 })
  assert.equal(bad.mode, 'safe_viz')
  assert.equal(bad.changed, true)
  assert.deepEqual(bad.reasons, ['skew_budget'])
  assert.equal(g.observe({ skewMs: 10 }).mode, 'safe_viz')
  const back = g.observe({ skewMs: 10, atMs: 9 })
  assert.equal(back.mode, 'aligned')
  assert.equal(back.changed, true)
  const st = g.state()
  assert.equal(st.degradations, 1)
  assert.equal(st.transitions.length, 2)
  assert.deepEqual(st.transitions.map((t) => [t.from, t.to, t.atMs]), [['aligned', 'safe_viz', 5], ['safe_viz', 'aligned', 9]])
  assert.equal(st.allowSideEffects, false)
  assert.equal(st.operational, false)
})

test('a bad sample resets the recovery streak', () => {
  const g = createGovernor({ recoverAfter: 3 })
  g.observe({ skewMs: 999 })
  g.observe({ skewMs: 0 })
  g.observe({ skewMs: 0 })
  g.observe({ skewMs: 0, glitchScore: 0.9 })
  g.observe({ skewMs: 0 })
  g.observe({ skewMs: 0 })
  assert.equal(g.state().mode, 'safe_viz')
  g.observe({ skewMs: 0 })
  assert.equal(g.state().mode, 'aligned')
})

test('governor gate counts and denies', () => {
  const g = createGovernor()
  assertEnvelope(g.gate({ effect: 'deploy', humanApproved: true }), { reason: 'denied_side_effect' })
  assertEnvelope(g.gate({ effect: 'merge' }), { reason: 'denied_side_effect' })
  assert.equal(g.state().denials, 2)
})

test('governor with hostile samples stays safe', () => {
  const g = createGovernor({ recoverAfter: 'x' })
  for (const s of HOSTILE_INPUTS) g.observe(s)
  assert.equal(g.state().mode, 'safe_viz')
  assert.equal(g.state().recoverAfter, 3)
})

test('governBatch summarises ping and governor events', () => {
  const events = [
    { id: 'e1', kind: 'sync.ping', tsMs: 1, data: { skewMs: 10, cpuLoad: 0, glitchScore: 0 } },
    { id: 'e2', kind: 'sync.ping', tsMs: 2, data: { skewMs: 250, cpuLoad: 0, glitchScore: 0 } },
    { id: 'e3', kind: 'sync.governor', tsMs: 3, data: { effect: 'deploy', reason: 'denied_side_effect' } },
    { id: 'e4', kind: 'sync.clock', tsMs: 4, data: {} },
    null,
  ]
  const res = assertEnvelope(governBatch(events, { seed: 'g' }), { status: 'ok' })
  assert.equal(res.output.mode, 'safe_viz')
  assert.equal(res.output.allowSideEffects, false)
  assert.equal(res.output.samples, 2)
  assert.deepEqual(res.output.deniedEffects.map((d) => d.effect), ['deploy'])
  assert.deepEqual(res.output.degraded.map((d) => d.eventId), ['e2'])
  assertEnvelope(governBatch('x'), { status: 'fail_closed', reason: 'malformed_input' })
})
