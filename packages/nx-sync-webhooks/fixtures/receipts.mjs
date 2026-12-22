/**
 * Deterministic fixtures for tests and local demos.
 *
 * - FIXTURE_HMAC_KEY is a test-only HMAC key. It is not a credential for any
 *   service; production secrets come from NX_WEBHOOK_SECRET via an injected env.
 * - Repos and Netlify sites are the BUILD-NX survey fixtures (2026-11-29), used as
 *   data only; nothing here talks to GitHub, Netlify, or OpenAI.
 * - Every id, nonce and timestamp is derived from (seed, label), so fixtures are
 *   byte-identical across runs.
 */
import { createSignedWebhook, deriveReceiptIdentity } from '../src/sign.mjs'
import { createRng } from '../src/prng.mjs'
import { msToIso } from '../src/util.mjs'

export const FIXTURE_HMAC_KEY = 'fixture-hmac-key-for-tests-only-0001'
export const OTHER_HMAC_KEY = 'fixture-hmac-key-for-tests-only-0002'
export const BASE_MS = Date.parse('2026-11-29T04:15:00.000Z')
export const BASE_ISO = msToIso(BASE_MS)

export const FIXTURE_REPOS = Object.freeze({
  ultima: '3XTRINITY-CORPORATION-AND-SOFTWARE/STEEL-AURA-ULTIMA',
  frame9: 'antonioportfelli-boop/FRAME.9',
  apex: '3XTRINITY-CORPORATION-AND-SOFTWARE/APEX-OFFER-DESK',
})

export const FIXTURE_SITES = Object.freeze({
  krattFabric: Object.freeze({ siteId: '1082c1a5-9e71-43ca-a70d-cf4c1c30c942', deployId: '6b09b607805084bf9ffa1a49', url: 'http://kratt-fabric.netlify.app' }),
  architect: Object.freeze({ siteId: '31e7cbc9-76e4-41c0-bc7b-0c089947e2a5', deployId: '6acaf6dbb69e967e39629c62', url: 'http://architect-3xtrinity.netlify.app' }),
  apexOfferDesk: Object.freeze({ siteId: 'f07f0144-9ba2-40b2-a151-840932c4142f', deployId: '6ab86a657189d8ae2f4df66f', url: 'http://apex-offer-desk.netlify.app' }),
})

export const BASE_SHA = '4a43a646b09febdda31808c5ead0efa6f4ae5939'
export const HEAD_SHA = '1ca4dcb99a5823253bb34a09db3c82607c3ce1ed'

/** The ±0.2 seed vectors: skewMs and expected in-budget verdict at frameMs=1000. */
export const SKEW_VECTORS = Object.freeze(
  [0, 50, -50, 199, -199, 200, -200, 201, -201].map((skewMs) => Object.freeze({ skewMs, withinBudget: Math.abs(skewMs) <= 200 })),
)

/** Heartbeat payload whose computed skew equals `skewMs` exactly. */
export function heartbeatPayloadForSkew(skewMs, { tClient = BASE_MS, rttMs = 40, cpuLoad = 0.2, glitchScore = 0 } = {}) {
  return { tClient, tKernel: tClient + rttMs / 2 + skewMs, rttMs, cpuLoad, glitchScore }
}

/** Default payloads per receipt type. */
export function defaultPayload(type) {
  switch (type) {
    case 'github.push':
      return { before: BASE_SHA, after: HEAD_SHA, commits: 2, forced: false }
    case 'github.pull_request':
      return { number: 38, action: 'opened', state: 'open', merged: false, draft: false, head: { sha: HEAD_SHA, ref: 'feat/nx-bridge-sync-webhooks' }, base: { ref: 'main' } }
    case 'github.workflow_run':
      return { id: 9100001, name: 'CI', status: 'completed', conclusion: 'success', head_sha: HEAD_SHA, head_branch: 'feat/nx-bridge-sync-webhooks', run_started_at: '2026-11-29T04:10:00Z', updated_at: '2026-11-29T04:12:30Z' }
    case 'netlify.deploy_preview':
      return { state: 'ready', context: 'deploy-preview', commit_ref: HEAD_SHA, branch: 'feat/nx-bridge-sync-webhooks', published_at: '2026-11-29T04:14:00.000Z', deploy_time: 42 }
    case 'netlify.deploy':
      return { state: 'ready', context: 'production', commit_ref: BASE_SHA, branch: 'main', published_at: '2026-11-29T04:00:00.000Z', deploy_time: 51 }
    case 'openai.completion':
      return { model: 'gpt-4o-mini', source: 'mock', usage: { input: 120, output: 80, total: 200 } }
    case 'nx.heartbeat':
      return heartbeatPayloadForSkew(12)
    case 'nx.deny':
      return { effect: 'deploy', reason: 'denied_side_effect' }
    default:
      return {}
  }
}

const SOURCE_OF = Object.freeze({
  'github.push': 'github',
  'github.pull_request': 'github',
  'github.workflow_run': 'github',
  'netlify.deploy_preview': 'netlify',
  'netlify.deploy': 'netlify',
  'openai.completion': 'openai',
  'nx.heartbeat': 'nx',
  'nx.deny': 'nx',
})

/** Default receipt location fields per type. */
export function defaultLocation(type) {
  if (type.startsWith('github.')) return { repo: FIXTURE_REPOS.ultima, ref: 'refs/heads/feat/nx-bridge-sync-webhooks' }
  if (type === 'netlify.deploy_preview') return { siteId: FIXTURE_SITES.krattFabric.siteId, deployId: FIXTURE_SITES.krattFabric.deployId, previewUrl: FIXTURE_SITES.krattFabric.url }
  if (type === 'netlify.deploy') return { siteId: FIXTURE_SITES.apexOfferDesk.siteId, deployId: FIXTURE_SITES.apexOfferDesk.deployId, previewUrl: FIXTURE_SITES.apexOfferDesk.url }
  return {}
}

/**
 * Receipt fields for `type`, deterministic in (seed, label).
 * @param {string} type receipt type
 * @param {{ seed?: string, label?: string, offsetMs?: number, payload?: object, fields?: object }} [opts]
 */
export function fixtureFields(type, { seed = 'fixture-seed', label = type, offsetMs = 0, payload, fields = {} } = {}) {
  const { id, nonce } = deriveReceiptIdentity(seed, label)
  return {
    id,
    nonce,
    ts: msToIso(BASE_MS + offsetMs),
    source: SOURCE_OF[type] ?? 'nx',
    type,
    action: type === 'nx.deny' ? 'deny' : type.startsWith('netlify.') ? 'preview_meta' : type === 'openai.completion' ? 'complete' : 'read',
    status: type === 'nx.deny' ? 'fail_closed' : 'ok',
    requestId: `req-${label}`,
    seed,
    payload: payload ?? defaultPayload(type),
    ...defaultLocation(type),
    ...fields,
  }
}

/**
 * Signed delivery { rawBody, headers, receipt } for `type`.
 * Throws only if the fixture itself is invalid (a test bug), never in library code.
 */
export function fixtureWebhook(type, opts = {}) {
  const res = createSignedWebhook(fixtureFields(type, opts), { secret: opts.secret ?? FIXTURE_HMAC_KEY, signatureIn: opts.signatureIn ?? 'both' })
  if (res.status !== 'ok') throw new Error(`fixture ${type} invalid: ${res.reason}`)
  return res.output
}

export const ALL_TYPES = Object.freeze(Object.keys(SOURCE_OF))

/**
 * A deterministic mixed batch of `count` deliveries spread over `spanMs`,
 * types chosen by a seeded RNG. Labels are unique, so ids and nonces are unique.
 */
export function mixedDeliveries(seed, count, { spanMs = 60_000, types = ALL_TYPES } = {}) {
  const rng = createRng(seed)
  const out = []
  for (let i = 0; i < count; i += 1) {
    const type = rng.pick(types)
    const offsetMs = rng.int(spanMs)
    out.push(fixtureWebhook(type, { seed, label: `${type}#${i}`, offsetMs }))
  }
  return out
}
