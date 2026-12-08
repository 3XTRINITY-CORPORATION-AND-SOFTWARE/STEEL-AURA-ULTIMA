/**
 * Bounded replay-protection store.
 *
 * Each nonce is remembered until `max(firstSeenMs, receiptTsMs) + windowMs`. Because a
 * receipt is only accepted while |now - ts| <= windowMs, a nonce is never forgotten
 * while its receipt could still pass the timestamp check.
 *
 * Time is always injected; the store never reads a clock. It keeps a high-water mark
 * of every `now` it has seen and prunes against that mark only, so a caller that goes
 * back in time cannot resurrect pruned nonces. Callers must refuse receipts with
 * `ts + windowMs < highWaterMs()` (ingress does) because their nonces may already be
 * pruned.
 *
 * The store is capacity-bounded; when it is full it refuses new nonces (fail closed)
 * rather than evicting a nonce that could then be replayed.
 */
import { DEFAULT_NONCE_CAPACITY, DEFAULT_REPLAY_WINDOW_MS } from './constants.mjs'
import { isFiniteNumber } from './util.mjs'

export function createNonceStore({ windowMs = DEFAULT_REPLAY_WINDOW_MS, capacity = DEFAULT_NONCE_CAPACITY } = {}) {
  const win = isFiniteNumber(windowMs) && windowMs > 0 ? windowMs : DEFAULT_REPLAY_WINDOW_MS
  const cap = Number.isInteger(capacity) && capacity > 0 ? capacity : DEFAULT_NONCE_CAPACITY
  /** nonce -> { firstSeenMs, expiresAtMs } */
  const seen = new Map()
  let highWater = null
  let refused = 0
  let replays = 0

  function advance(nowMs) {
    if (isFiniteNumber(nowMs) && (highWater === null || nowMs > highWater)) highWater = nowMs
  }

  /** Drop nonces whose expiry is before the high-water mark. Returns the count removed. */
  function prune(nowMs) {
    advance(nowMs)
    if (highWater === null) return 0
    let removed = 0
    for (const [nonce, entry] of seen) {
      if (entry.expiresAtMs < highWater) {
        seen.delete(nonce)
        removed += 1
      }
    }
    return removed
  }

  function has(nonce, nowMs) {
    if (typeof nonce !== 'string') return false
    prune(nowMs)
    const hit = seen.has(nonce)
    if (hit) replays += 1
    return hit
  }

  /** True when a new nonce can be admitted at `nowMs` without evicting a live one. */
  function canAdmit(nowMs) {
    prune(nowMs)
    return seen.size < cap
  }

  /**
   * Record a nonce seen at `nowMs` for a receipt stamped `tsMs` (optional).
   * Returns 'added', 'duplicate', 'full', or 'invalid'. A duplicate does not refresh expiry.
   */
  function add(nonce, nowMs, tsMs) {
    if (typeof nonce !== 'string' || nonce.length === 0 || !isFiniteNumber(nowMs)) return 'invalid'
    prune(nowMs)
    if (seen.has(nonce)) return 'duplicate'
    if (seen.size >= cap) {
      refused += 1
      return 'full'
    }
    const anchor = isFiniteNumber(tsMs) ? Math.max(nowMs, tsMs) : nowMs
    seen.set(nonce, Object.freeze({ firstSeenMs: nowMs, expiresAtMs: anchor + win }))
    return 'added'
  }

  /**
   * A Set-like view bound to one instant (and optionally the receipt timestamp),
   * matching the `seenNonces` contract of the shared verifyWebhook (has/add(nonce)).
   */
  function at(nowMs, tsMs) {
    return Object.freeze({
      has: (nonce) => has(nonce, nowMs),
      add: (nonce) => add(nonce, nowMs, tsMs),
    })
  }

  function stats() {
    return Object.freeze({ size: seen.size, capacity: cap, windowMs: win, refused, replays, highWaterMs: highWater })
  }

  function snapshot() {
    return Object.freeze(
      [...seen.entries()].map(([nonce, e]) => Object.freeze({ nonce, firstSeenMs: e.firstSeenMs, expiresAtMs: e.expiresAtMs })),
    )
  }

  return Object.freeze({
    has,
    add,
    canAdmit,
    prune,
    at,
    stats,
    snapshot,
    size: () => seen.size,
    windowMs: () => win,
    highWaterMs: () => highWater,
  })
}
