/**
 * Constants for @steel-aura/nx-sync-webhooks.
 *
 * Mirrors the sync-kernel budget (abs(normalizedSkew) <= 0.2, frameMs 1000 => ±200ms)
 * without importing or editing packages/sync-kernel. All values are frozen.
 */
import { NX_ACTIONS, NX_API_VERSION, NX_RECEIPT_TYPES, NX_SOURCES, NX_STATUSES, DENIED_SIDE_EFFECTS } from './_common/integration-api.mjs'

export { NX_ACTIONS, NX_API_VERSION, NX_RECEIPT_TYPES, NX_SOURCES, NX_STATUSES }

export const PACKAGE_NAME = '@steel-aura/nx-sync-webhooks'
export const SYNC_EVENT_API = 'nx-sync-event/v1'

/** Sync budget, identical numbers to packages/sync-kernel (read-only lineage). */
export const DEFAULT_FRAME_MS = 1000
export const FRAME_MS_60FPS = 1000 / 60
export const MAX_NORMALIZED_SKEW = 0.2
export const SYNC_BUDGET_MS = 200

/** Event kinds emitted by this package, analogues of sync-kernel concepts. */
export const SYNC_EVENT_KINDS = Object.freeze(['sync.clock', 'sync.budget', 'sync.governor', 'sync.ping'])

/** UI alignment modes, same vocabulary as sync-kernel SyncMode. */
export const SYNC_MODES = Object.freeze(['aligned', 'safe_viz'])

/** Deterministic tie-break rank between sources when timestamps are equal. */
export const SOURCE_RANK = Object.freeze({ github: 0, netlify: 1, openai: 2, nx: 3 })

/** Receipt type -> owning source. A receipt whose source disagrees is malformed. */
export const TYPE_SOURCE = Object.freeze({
  'github.push': 'github',
  'github.pull_request': 'github',
  'github.workflow_run': 'github',
  'netlify.deploy_preview': 'netlify',
  'netlify.deploy': 'netlify',
  'openai.completion': 'openai',
  'nx.heartbeat': 'nx',
  'nx.deny': 'nx',
})

/** Types that must carry `repo` (owner/name). */
export const TYPES_REQUIRING_REPO = Object.freeze(['github.push', 'github.pull_request', 'github.workflow_run'])

/** Types that must carry Netlify `siteId` and `deployId`. */
export const TYPES_REQUIRING_DEPLOY = Object.freeze(['netlify.deploy_preview', 'netlify.deploy'])

/** OpenAI mock model ids accepted by the contract (names only; never called). */
export const SUPPORTED_MODELS = Object.freeze(['gpt-4.1', 'gpt-4o', 'gpt-4o-mini', 'o4-mini'])

/** Netlify deploy contexts accepted as metadata. */
export const NETLIFY_CONTEXTS = Object.freeze(['deploy-preview', 'production', 'branch'])

/** Side effects this package will ever be asked about. All are denied this wave. */
export const SIDE_EFFECTS = Object.freeze([
  ...DENIED_SIDE_EFFECTS,
  'send',
  'charge',
  'enable',
  'redeliver_webhook',
  'write_kernel_clock',
])

/**
 * Reason codes. The first group is the frozen nx-integration/v1 set; the second group
 * is lane-specific and documented in README.md ("Reason codes").
 */
export const REASONS = Object.freeze({
  ok: 'ok',
  mock: 'mock',
  missing_token: 'missing_token',
  denied_side_effect: 'denied_side_effect',
  malformed_input: 'malformed_input',
  transport_forbidden: 'transport_forbidden',
  http_403: 'http_403',
  signature_invalid: 'signature_invalid',
  replay: 'replay',
  timeout: 'timeout',
  timestamp_window: 'timestamp_window',
  over_budget: 'over_budget',
  secret_in_payload: 'secret_in_payload',
  source_mismatch: 'source_mismatch',
  unknown_type: 'unknown_type',
  duplicate: 'duplicate',
  nonce_store_full: 'nonce_store_full',
  clock_drift: 'clock_drift',
  batch_empty: 'batch_empty',
})

/** Default batch budget envelope. Callers may tighten every limit, never loosen skew. */
export const DEFAULT_BATCH_BUDGET = Object.freeze({
  frameMs: DEFAULT_FRAME_MS,
  maxNormalizedSkew: MAX_NORMALIZED_SKEW,
  maxEvents: 256,
  maxBytes: 256 * 1024,
  maxPerSource: 128,
  maxLagMs: 5 * 60 * 1000,
  maxTokens: 32000,
  cpuSoftLimit: 0.85,
  glitchSoftLimit: 0.5,
})

/** Ingress limits. */
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024
export const DEFAULT_REPLAY_WINDOW_MS = 5 * 60 * 1000
export const DEFAULT_NONCE_CAPACITY = 4096
export const MAX_PAYLOAD_DEPTH = 8
export const MAX_PAYLOAD_KEYS = 512

/** Hybrid logical clock: maximum tolerated forward drift of a remote stamp. */
export const DEFAULT_MAX_DRIFT_MS = 60 * 1000
