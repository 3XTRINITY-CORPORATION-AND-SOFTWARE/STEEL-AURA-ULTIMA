import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isCommitSha,
  isGitRef,
  isIsoTimestamp,
  isNetlifyDeployId,
  isNetlifySiteId,
  isNonce,
  isPreviewUrl,
  isReceiptId,
  isRepoSlug,
  isSignatureObject,
  isValidReceipt,
  validateReceipt,
  validateReceipts,
} from '../src/validate.mjs'
import { ALL_TYPES, FIXTURE_SITES, fixtureWebhook } from '../fixtures/receipts.mjs'
import { HOSTILE_INPUTS } from './helpers.mjs'

const good = () => ({ ...fixtureWebhook('github.push').receipt })

test('field predicates', () => {
  assert.equal(isIsoTimestamp('2026-11-29T04:15:00Z'), true)
  assert.equal(isIsoTimestamp('2026-11-29T04:15:00.123+02:00'), true)
  assert.equal(isIsoTimestamp('2026-11-29 04:15:00'), false)
  assert.equal(isIsoTimestamp('2026-13-45T99:99:99Z'), false)
  assert.equal(isReceiptId('nxr_0123456789abcdef'), true)
  assert.equal(isReceiptId('7d444840-9dc0-41a2-b1d4-6d1a1e4f6b0a'), true)
  assert.equal(isReceiptId('nxr_XYZ'), false)
  assert.equal(isReceiptId(''), false)
  assert.equal(isNonce('nxn_abcdef12'), true)
  assert.equal(isNonce('short'), false)
  assert.equal(isNonce('has space in it'), false)
  assert.equal(isRepoSlug('3XTRINITY-CORPORATION-AND-SOFTWARE/STEEL-AURA-ULTIMA'), true)
  assert.equal(isRepoSlug('antonioportfelli-boop/FRAME.9'), true)
  assert.equal(isRepoSlug('owner/..'), false)
  assert.equal(isRepoSlug('-owner/repo'), false)
  assert.equal(isRepoSlug('owner/repo/extra'), false)
  assert.equal(isCommitSha('4a43a646b09febdda31808c5ead0efa6f4ae5939'), true)
  assert.equal(isCommitSha('4a43a64'), false)
})

test('git ref validation follows check-ref-format essentials', () => {
  for (const ok of ['refs/heads/main', 'refs/heads/Forge.-9', 'refs/heads/feat/nx-bridge-sync-webhooks', 'refs/tags/v1.0.0', 'refs/pull/38/head']) {
    assert.equal(isGitRef(ok), true, ok)
  }
  for (const bad of ['main', 'refs/heads', 'refs/heads/a..b', 'refs/heads/a b', 'refs/heads/x.lock', 'refs/heads/x/', 'refs/heads/a~1', 'refs/heads/a^', 'refs/heads/a:b', 'refs/heads/@{x}', 'refs//heads', `refs/heads/${'a'.repeat(300)}`]) {
    assert.equal(isGitRef(bad), false, bad)
  }
})

test('netlify ids and preview urls', () => {
  assert.equal(isNetlifySiteId(FIXTURE_SITES.krattFabric.siteId), true)
  assert.equal(isNetlifySiteId('kratt-fabric'), false)
  assert.equal(isNetlifyDeployId(FIXTURE_SITES.krattFabric.deployId), true)
  assert.equal(isNetlifyDeployId('6B09B607805084BF9FFA1A49'), false)
  assert.equal(isPreviewUrl('https://deploy-preview-38--kratt-fabric.netlify.app'), true)
  assert.equal(isPreviewUrl('http://kratt-fabric.netlify.app'), true)
  assert.equal(isPreviewUrl('ftp://x.netlify.app'), false)
  assert.equal(isPreviewUrl('https://user:pw@x.netlify.app'), false)
  assert.equal(isPreviewUrl('javascript:alert(1)'), false)
  assert.equal(isPreviewUrl('not a url'), false)
})

test('signature object validation', () => {
  assert.equal(isSignatureObject({ alg: 'hmac-sha256', hex: 'a'.repeat(64) }), true)
  assert.equal(isSignatureObject({ alg: 'hmac-sha256', hex: '' }), false)
  assert.equal(isSignatureObject({ alg: 'hmac-sha256', hex: '' }, { allowEmptyHex: true }), true)
  assert.equal(isSignatureObject({ alg: 'sha1', hex: 'a'.repeat(64) }), false)
  assert.equal(isSignatureObject({ alg: 'hmac-sha256', hex: 'A'.repeat(64) }), false)
})

test('every fixture type validates', () => {
  for (const type of ALL_TYPES) {
    const r = validateReceipt(fixtureWebhook(type).receipt)
    assert.equal(r.ok, true, `${type}: ${JSON.stringify(r.errors)}`)
    assert.equal(r.reason, 'ok')
    assert.ok(Object.isFrozen(r) && Object.isFrozen(r.errors))
  }
})

test('validateReceipt never throws on hostile input', () => {
  for (const input of HOSTILE_INPUTS) {
    const r = validateReceipt(input)
    assert.equal(r.ok, false)
    const objectLike = input !== null && typeof input === 'object' && !Array.isArray(input)
    // plain objects without source/type report the more specific unknown_type
    assert.equal(r.reason, objectLike ? 'unknown_type' : 'malformed_input', typeof input)
  }
})

test('missing and malformed core fields are reported by name', () => {
  const cases = [
    ['id', { id: 'bad' }],
    ['ts', { ts: 'yesterday' }],
    ['nonce', { nonce: '' }],
    ['action', { action: 'merge' }],
    ['status', { status: 'great' }],
    ['requestId', { requestId: 5 }],
    ['seed', { seed: {} }],
    ['ref', { ref: 'main' }],
    ['repo', { repo: 'not a repo' }],
    ['payloadRedacted', { payloadRedacted: [] }],
    ['signature', { signature: { alg: 'hmac-sha256', hex: 'zz' } }],
  ]
  for (const [field, patch] of cases) {
    const r = validateReceipt({ ...good(), ...patch })
    assert.equal(r.ok, false, field)
    assert.ok(r.errors.some((e) => e.field === field), `${field}: ${JSON.stringify(r.errors)}`)
  }
})

test('unknown source/type and mismatches have specific reasons', () => {
  assert.equal(validateReceipt({ ...good(), type: 'github.release' }).reason, 'unknown_type')
  assert.equal(validateReceipt({ ...good(), source: 'gitlab' }).reason, 'unknown_type')
  assert.equal(validateReceipt({ ...good(), source: 'netlify' }).reason, 'source_mismatch')
})

test('github types require repo, netlify types require site and deploy ids', () => {
  const push = good()
  delete push.repo
  assert.ok(validateReceipt(push).errors.some((e) => e.field === 'repo'))
  const deploy = { ...fixtureWebhook('netlify.deploy_preview').receipt, siteId: null, deployId: null }
  const r = validateReceipt(deploy)
  assert.ok(r.errors.some((e) => e.field === 'siteId'))
  assert.ok(r.errors.some((e) => e.field === 'deployId'))
})

test('secret-shaped values anywhere fail closed with secret_in_payload', () => {
  const samples = ['sk-abcdefghijklmnop', 'ghp_abcdefghijkl', 'github_pat_abcdefghijk', 'nfp_abcdefghijkl', 'Bearer abc.def']
  for (const s of samples) {
    assert.equal(validateReceipt({ ...good(), payloadRedacted: { note: s } }).reason, 'secret_in_payload', s)
    assert.equal(validateReceipt({ ...good(), requestId: `x ${s}` }).reason, 'secret_in_payload', s)
  }
})

test('payload depth and width limits', () => {
  let deep = {}
  const root = deep
  for (let i = 0; i < 10; i += 1) {
    deep.n = {}
    deep = deep.n
  }
  assert.ok(validateReceipt({ ...good(), payloadRedacted: root }).errors.some((e) => e.field === 'payloadRedacted'))
  const wide = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`k${i}`, i]))
  assert.ok(validateReceipt({ ...good(), payloadRedacted: wide }).errors.some((e) => e.field === 'payloadRedacted'))
})

test('signature requirement options', () => {
  const r = { ...good(), signature: { alg: 'hmac-sha256', hex: '' } }
  assert.equal(validateReceipt(r).ok, false)
  assert.equal(validateReceipt(r, { allowEmptySignature: true }).ok, true)
  const unsigned = good()
  delete unsigned.signature
  assert.equal(validateReceipt(unsigned, { requireSignature: false }).ok, true)
  assert.equal(validateReceipt({ ...unsigned, signature: 'x' }, { requireSignature: false }).ok, false)
})

test('isValidReceipt and validateReceipts', () => {
  assert.equal(isValidReceipt(good()), true)
  assert.equal(validateReceipts('x').reason, 'malformed_input')
  assert.equal(validateReceipts([]).reason, 'batch_empty')
  const res = validateReceipts([good(), { ...good(), id: 'bad' }])
  assert.equal(res.ok, false)
  assert.equal(res.reports.length, 2)
  assert.equal(res.reports[0].ok, true)
  assert.equal(validateReceipts([good()]).ok, true)
})
