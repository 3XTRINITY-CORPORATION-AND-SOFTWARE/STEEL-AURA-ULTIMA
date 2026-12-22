/**
 * Structural validation of NxReceipt objects and their optional fields.
 *
 * validateReceipt never throws. It returns a frozen report
 *   { ok, reason, errors: [{ field, code }] }
 * where `reason` is the most severe reason code (secret_in_payload beats
 * source_mismatch beats unknown_type beats malformed_input).
 */
import { NX_ACTIONS, NX_STATUSES, containsSecretShape } from './_common/integration-api.mjs'
import {
  MAX_PAYLOAD_DEPTH,
  MAX_PAYLOAD_KEYS,
  NX_RECEIPT_TYPES,
  NX_SOURCES,
  REASONS,
  TYPES_REQUIRING_DEPLOY,
  TYPES_REQUIRING_REPO,
  TYPE_SOURCE,
} from './constants.mjs'
import { isPlainObject, measureShape } from './util.mjs'

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const NXR_RE = /^nxr_[0-9a-f]{8,64}$/
const NONCE_RE = /^[A-Za-z0-9_.:-]{8,128}$/
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/
const NETLIFY_HEX_RE = /^[0-9a-f]{24}$/
const HEX64_RE = /^[0-9a-f]{64}$/
const SHA40_RE = /^[0-9a-f]{40}$/

const SEVERITY = Object.freeze({
  [REASONS.secret_in_payload]: 4,
  [REASONS.source_mismatch]: 3,
  [REASONS.unknown_type]: 2,
  [REASONS.malformed_input]: 1,
})

export function isIsoTimestamp(value) {
  return typeof value === 'string' && ISO_RE.test(value) && Number.isFinite(Date.parse(value))
}

export function isReceiptId(value) {
  return typeof value === 'string' && (NXR_RE.test(value) || UUID_RE.test(value))
}

export function isNonce(value) {
  return typeof value === 'string' && NONCE_RE.test(value)
}

export function isRepoSlug(value) {
  if (typeof value !== 'string' || !REPO_RE.test(value)) return false
  const name = value.split('/')[1]
  return name !== '.' && name !== '..'
}

/** Git ref: refs/<kind>/<name>, no spaces, no '..', no trailing '/' or '.lock'. */
export function isGitRef(value) {
  if (typeof value !== 'string' || value.length > 255 || !value.startsWith('refs/')) return false
  if (/[\s~^:?*[\\\x00-\x1f\x7f]/.test(value)) return false
  if (value.includes('..') || value.includes('//') || value.includes('@{')) return false
  if (value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock')) return false
  return value.split('/').length >= 3
}

export function isCommitSha(value) {
  return typeof value === 'string' && SHA40_RE.test(value)
}

/** Netlify site ids are UUIDs; deploy ids are 24 lowercase hex characters. */
export function isNetlifySiteId(value) {
  return typeof value === 'string' && UUID_RE.test(value)
}

export function isNetlifyDeployId(value) {
  return typeof value === 'string' && NETLIFY_HEX_RE.test(value)
}

/** http(s) URL with a host and no embedded credentials. */
export function isPreviewUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return false
  let url
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
  if (url.username || url.password) return false
  return url.hostname.length > 0
}

export function isSignatureObject(value, { allowEmptyHex = false } = {}) {
  if (!isPlainObject(value) || value.alg !== 'hmac-sha256') return false
  if (allowEmptyHex && value.hex === '') return true
  return typeof value.hex === 'string' && HEX64_RE.test(value.hex)
}

function report(errors) {
  let reason = REASONS.ok
  let best = 0
  for (const e of errors) {
    const sev = SEVERITY[e.code] ?? 1
    if (sev > best) {
      best = sev
      reason = e.code in SEVERITY ? e.code : REASONS.malformed_input
    }
  }
  return Object.freeze({
    ok: errors.length === 0,
    reason,
    errors: Object.freeze(errors.map((e) => Object.freeze({ field: e.field, code: e.code }))),
  })
}

/**
 * Validate a receipt-shaped object.
 * @param {unknown} receipt
 * @param {{ requireSignature?: boolean, allowEmptySignature?: boolean }} [options]
 */
export function validateReceipt(receipt, options = {}) {
  const errors = []
  const add = (field, code = REASONS.malformed_input) => errors.push({ field, code })
  const requireSignature = options?.requireSignature !== false
  const allowEmptySignature = options?.allowEmptySignature === true

  if (!isPlainObject(receipt)) {
    add('$')
    return report(errors)
  }

  if (!isReceiptId(receipt.id)) add('id')
  if (!isIsoTimestamp(receipt.ts)) add('ts')

  const sourceKnown = NX_SOURCES.includes(receipt.source)
  const typeKnown = NX_RECEIPT_TYPES.includes(receipt.type)
  if (!sourceKnown) add('source', REASONS.unknown_type)
  if (!typeKnown) add('type', REASONS.unknown_type)
  if (sourceKnown && typeKnown && TYPE_SOURCE[receipt.type] !== receipt.source) add('source', REASONS.source_mismatch)

  if (receipt.action !== undefined && !NX_ACTIONS.includes(receipt.action)) add('action')
  if (receipt.status !== undefined && !NX_STATUSES.includes(receipt.status)) add('status')
  if (receipt.requestId !== undefined && typeof receipt.requestId !== 'string') add('requestId')
  if (receipt.seed !== undefined && typeof receipt.seed !== 'string') add('seed')
  if (!isNonce(receipt.nonce)) add('nonce')

  if (receipt.repo != null && !isRepoSlug(receipt.repo)) add('repo')
  if (receipt.ref != null && !isGitRef(receipt.ref)) add('ref')
  if (receipt.siteId != null && !isNetlifySiteId(receipt.siteId)) add('siteId')
  if (receipt.deployId != null && !isNetlifyDeployId(receipt.deployId)) add('deployId')
  if (receipt.previewUrl != null && !isPreviewUrl(receipt.previewUrl)) add('previewUrl')

  if (typeKnown && TYPES_REQUIRING_REPO.includes(receipt.type) && receipt.repo == null) add('repo')
  if (typeKnown && TYPES_REQUIRING_DEPLOY.includes(receipt.type)) {
    if (receipt.siteId == null) add('siteId')
    if (receipt.deployId == null) add('deployId')
  }

  if (!isPlainObject(receipt.payloadRedacted)) {
    add('payloadRedacted')
  } else {
    const shape = measureShape(receipt.payloadRedacted, MAX_PAYLOAD_DEPTH, MAX_PAYLOAD_KEYS)
    if (!shape.ok) add('payloadRedacted')
  }

  if (requireSignature) {
    if (!isSignatureObject(receipt.signature, { allowEmptyHex: allowEmptySignature })) add('signature')
  } else if (receipt.signature !== undefined && !isSignatureObject(receipt.signature, { allowEmptyHex: true })) {
    add('signature')
  }

  // Secret-shaped values anywhere in the receipt (not only the payload) fail closed.
  let secretShaped = false
  try {
    secretShaped = containsSecretShape(receipt)
  } catch {
    secretShaped = true
  }
  if (secretShaped) add('$', REASONS.secret_in_payload)

  return report(errors)
}

/** Convenience boolean form. */
export function isValidReceipt(receipt, options) {
  return validateReceipt(receipt, options).ok
}

/** Validate a non-empty array of receipts; returns per-index reports. */
export function validateReceipts(receipts, options) {
  if (!Array.isArray(receipts)) return Object.freeze({ ok: false, reason: REASONS.malformed_input, reports: Object.freeze([]) })
  if (receipts.length === 0) return Object.freeze({ ok: false, reason: REASONS.batch_empty, reports: Object.freeze([]) })
  const reports = receipts.map((r) => validateReceipt(r, options))
  const firstBad = reports.find((r) => !r.ok)
  return Object.freeze({ ok: !firstBad, reason: firstBad ? firstBad.reason : REASONS.ok, reports: Object.freeze(reports) })
}
