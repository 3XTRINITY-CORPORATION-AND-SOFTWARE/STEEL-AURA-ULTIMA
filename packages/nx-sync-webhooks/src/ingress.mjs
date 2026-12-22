/**
 * Webhook ingress: the only way receipts enter this package.
 *
 * Order of checks (each step fails closed and never throws):
 *   1. body is a non-empty string within maxBodyBytes          -> malformed_input / over_budget
 *   2. secret present                                           -> missing_token
 *   3. `now` finite and nonce store present                     -> malformed_input
 *   4. body parses to a plain object                            -> malformed_input
 *   5. a signature exists (header or body)                      -> signature_invalid
 *   6. structural validation (validateReceipt), incl. secrets   -> malformed_input / unknown_type /
 *                                                                  source_mismatch / secret_in_payload
 *   7. receipt not older than the nonce store's memory          -> timestamp_window (reject)
 *      nonce store can admit                                    -> nonce_store_full
 *   8. HMAC + timestamp window + replay (shared verifyWebhook)  -> signature_invalid / timestamp_window / replay
 *   9. rebuild from the verified body; signature must reproduce -> secret_in_payload
 *  10. post-verify validation of the rebuilt receipt            -> malformed_input
 *
 * Step 6 runs before the HMAC check so that malformed JSON shapes never reach the
 * shared verifier (which assumes an object) and so secret-shaped content is
 * rejected without being echoed.
 */
import { failClosed, ok, rejected, safeEqualHex } from './_common/integration-api.mjs'
import { buildReceipt, verifyWebhook } from './_common/webhook-receipt.mjs'
import { DEFAULT_MAX_BODY_BYTES, DEFAULT_REPLAY_WINDOW_MS, REASONS } from './constants.mjs'
import { isFiniteNumber, isPlainObject, normalizeHeaders, safeJsonParse, utf8Bytes } from './util.mjs'
import { validateReceipt } from './validate.mjs'
import { SIGNATURE_HEADER } from './sign.mjs'

function idsOf(parsed) {
  return {
    seed: typeof parsed?.seed === 'string' ? parsed.seed : '',
    requestId: typeof parsed?.requestId === 'string' ? parsed.requestId : '',
  }
}

/**
 * Verify and admit one webhook delivery.
 * @param {string} rawBody exact bytes received (as UTF-8 string)
 * @param {Record<string, string>} headers request headers (any case)
 * @param {{ secret: string, now: number, nonceStore: object, windowMs?: number, maxBodyBytes?: number }} options
 * @returns frozen nx-integration/v1 envelope; on success output = { receipt, ingestedAtMs, bytes }
 */
export function ingestWebhook(rawBody, headers, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const maxBodyBytes = Number.isInteger(opts.maxBodyBytes) && opts.maxBodyBytes > 0 ? opts.maxBodyBytes : DEFAULT_MAX_BODY_BYTES
  const windowMs = isFiniteNumber(opts.windowMs) && opts.windowMs > 0 ? opts.windowMs : DEFAULT_REPLAY_WINDOW_MS

  if (typeof rawBody !== 'string' || rawBody.length === 0) return failClosed(REASONS.malformed_input)
  const bytes = utf8Bytes(rawBody)
  if (bytes > maxBodyBytes) return failClosed(REASONS.over_budget)
  if (typeof opts.secret !== 'string' || opts.secret.length === 0) return failClosed(REASONS.missing_token)
  if (!isFiniteNumber(opts.now)) return failClosed(REASONS.malformed_input)
  const store = opts.nonceStore
  if (!store || typeof store.at !== 'function' || typeof store.canAdmit !== 'function') return failClosed(REASONS.malformed_input)
  // A store that forgets nonces sooner than the timestamp window would allow replays.
  if (typeof store.windowMs === 'function' && !(store.windowMs() >= windowMs)) return failClosed(REASONS.malformed_input)

  const parsed = safeJsonParse(rawBody)
  if (!parsed.ok || !isPlainObject(parsed.value)) return failClosed(REASONS.malformed_input)
  const ids = idsOf(parsed.value)

  const hdrs = normalizeHeaders(headers)
  const headerSig = hdrs[SIGNATURE_HEADER]
  const bodySigHex = parsed.value.signature?.hex
  if (typeof headerSig !== 'string' && (typeof bodySigHex !== 'string' || bodySigHex === '')) {
    return failClosed(REASONS.signature_invalid, ids)
  }

  const shape = validateReceipt(parsed.value, { allowEmptySignature: typeof headerSig === 'string' })
  if (!shape.ok) return failClosed(shape.reason, ids)

  // A receipt older than the store's memory could carry a pruned nonce: refuse it.
  const tsMs = Date.parse(parsed.value.ts)
  const highWater = typeof store.highWaterMs === 'function' ? store.highWaterMs() : null
  if (isFiniteNumber(highWater) && tsMs + windowMs < highWater) return rejected(REASONS.timestamp_window, ids)

  // Replay itself is detected by the shared verifier; a full store must not admit new nonces.
  if (!store.canAdmit(opts.now) && !store.has(parsed.value.nonce, opts.now)) return failClosed(REASONS.nonce_store_full, ids)

  let verified
  try {
    verified = verifyWebhook(rawBody, hdrs, { secret: opts.secret, now: opts.now, seenNonces: store.at(opts.now, tsMs), windowMs })
  } catch {
    return failClosed(REASONS.malformed_input, ids)
  }
  if (!verified || verified.status !== 'ok') {
    const reason = verified?.reason ?? REASONS.malformed_input
    return verified?.status === 'reject' ? rejected(reason, ids) : failClosed(reason, ids)
  }

  // The shared verifier rebuilds its receipt from `payload`, which a serialised receipt
  // does not carry (it has `payloadRedacted`), so its output loses the payload. Rebuild
  // from the verified body instead and require the signature to be reproducible: a
  // producer that sent unredacted secret-named keys changes the digest and fails closed.
  let receipt
  try {
    receipt = buildReceipt({ ...parsed.value, payload: parsed.value.payloadRedacted, secret: opts.secret })
  } catch {
    receipt = null
  }
  if (!receipt) return failClosed(REASONS.malformed_input, ids)
  const presented = typeof headerSig === 'string' ? headerSig.replace(/^sha256=/i, '') : bodySigHex
  if (!safeEqualHex(receipt.signature.hex, presented)) return failClosed(REASONS.secret_in_payload, ids)
  const post = validateReceipt(receipt)
  if (!post.ok) return failClosed(post.reason, ids)

  return ok('read', { receipt, ingestedAtMs: opts.now, bytes }, { ...ids, receipt })
}

/**
 * Verify many deliveries. Each item is { rawBody, headers, now? }.
 * Never throws; returns one envelope per item in input order.
 */
export function ingestWebhooks(items, options = {}) {
  if (!Array.isArray(items)) return Object.freeze([])
  const base = isPlainObject(options) ? options : {}
  return Object.freeze(
    items.map((item) => {
      if (!isPlainObject(item)) return failClosed(REASONS.malformed_input)
      const now = isFiniteNumber(item.now) ? item.now : base.now
      return ingestWebhook(item.rawBody, item.headers, { ...base, now })
    }),
  )
}
