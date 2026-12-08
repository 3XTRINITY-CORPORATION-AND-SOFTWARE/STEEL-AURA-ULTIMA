/**
 * @steel-aura/nx-sync-webhooks — public API.
 *
 * Verified BUILD-NX integration receipts (github / netlify / openai / nx) as
 * sync-kernel-shaped events: logical clocks, budget envelopes, a side-effect-denying
 * governor, and ping analogues. operational=false; no network; no env reads.
 */
import { NX_API_VERSION, PACKAGE_NAME, REASONS, SIDE_EFFECTS, SYNC_EVENT_API, SYNC_EVENT_KINDS } from './constants.mjs'

export * from './constants.mjs'
export {
  canonicalize,
  sha256Hex,
  hmacSha256Hex,
  redactValue,
  containsSecretShape,
  fingerprint,
} from './_common/integration-api.mjs'
export { createAuditLog, AUDIT_KINDS } from './_common/audit-log.mjs'
export { buildReceipt, verifyWebhook, DEFAULT_WINDOW_MS } from './_common/webhook-receipt.mjs'
export * from './util.mjs'
export * from './prng.mjs'
export * from './validate.mjs'
export * from './nonce-store.mjs'
export * from './sign.mjs'
export * from './ingress.mjs'
export * from './secret-handle.mjs'
export * from './clock.mjs'
export * from './budget.mjs'
export * from './governor.mjs'
export * from './ping.mjs'
export * from './events.mjs'
export * from './fanin.mjs'
export * from './metrics.mjs'
export * from './pipeline.mjs'

/** Static description of the package; safe to log. */
export function describePackage() {
  return Object.freeze({
    name: PACKAGE_NAME,
    apiVersion: NX_API_VERSION,
    eventApi: SYNC_EVENT_API,
    operational: false,
    network: false,
    kinds: SYNC_EVENT_KINDS,
    reasons: Object.freeze(Object.values(REASONS)),
    deniedSideEffects: SIDE_EFFECTS,
  })
}
