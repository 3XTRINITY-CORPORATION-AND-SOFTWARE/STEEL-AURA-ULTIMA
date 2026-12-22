/**
 * Producer-side helpers: build and sign NxReceipts deterministically.
 *
 * The shared buildReceipt falls back to random ids/nonces and the wall clock when
 * fields are missing. This module refuses that: id, ts and nonce must be supplied
 * or derived from a seed with deriveReceiptIdentity, so the same input always
 * produces byte-identical raw bodies.
 */
import { failClosed, ok, sha256Hex } from './_common/integration-api.mjs'
import { buildReceipt } from './_common/webhook-receipt.mjs'
import { REASONS } from './constants.mjs'
import { isPlainObject } from './util.mjs'
import { validateReceipt } from './validate.mjs'

export const SIGNATURE_HEADER = 'x-nx-signature'

/** Derive a stable receipt id and nonce from a seed and a label. */
export function deriveReceiptIdentity(seed, label) {
  const s = typeof seed === 'string' ? seed : ''
  const l = typeof label === 'string' ? label : ''
  const h = sha256Hex(`nx-sync-webhooks\u0000${s}\u0000${l}`)
  return Object.freeze({ id: `nxr_${h.slice(0, 32)}`, nonce: `nxn_${h.slice(32, 64)}` })
}

/**
 * Build, sign and serialise a receipt.
 * @param {object} fields receipt fields (id, ts, nonce, source, type, payload, ...)
 * @param {{ secret: string, signatureIn?: 'header' | 'body' | 'both' }} options
 * @returns frozen envelope; output = { rawBody, headers, receipt }
 */
export function createSignedWebhook(fields, options = {}) {
  const secret = options?.secret
  const signatureIn = options?.signatureIn ?? 'both'
  const seed = typeof fields?.seed === 'string' ? fields.seed : ''
  const requestId = typeof fields?.requestId === 'string' ? fields.requestId : ''
  if (typeof secret !== 'string' || secret.length === 0) return failClosed(REASONS.missing_token, { seed, requestId })
  if (!isPlainObject(fields)) return failClosed(REASONS.malformed_input, { seed, requestId })
  if (!['header', 'body', 'both'].includes(signatureIn)) return failClosed(REASONS.malformed_input, { seed, requestId })
  if (!fields.id || !fields.ts || !fields.nonce) return failClosed(REASONS.malformed_input, { seed, requestId })
  if (fields.payload !== undefined && !isPlainObject(fields.payload)) return failClosed(REASONS.malformed_input, { seed, requestId })

  let receipt
  try {
    receipt = buildReceipt({ ...fields, secret })
  } catch {
    receipt = null
  }
  if (!receipt) return failClosed(REASONS.unknown_type, { seed, requestId })

  const check = validateReceipt(receipt)
  if (!check.ok) return failClosed(check.reason, { seed, requestId })

  const body = signatureIn === 'header' ? { ...receipt, signature: { alg: 'hmac-sha256', hex: '' } } : receipt
  const rawBody = JSON.stringify(body)
  const headers = { 'content-type': 'application/json' }
  if (signatureIn !== 'body') headers[SIGNATURE_HEADER] = `sha256=${receipt.signature.hex}`
  return ok('read', { rawBody, headers: Object.freeze(headers), receipt }, { seed, requestId, receipt })
}
