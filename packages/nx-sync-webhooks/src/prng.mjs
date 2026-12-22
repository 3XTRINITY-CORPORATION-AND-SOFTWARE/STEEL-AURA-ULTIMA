/**
 * Seeded deterministic randomness for ordering tie-breaks and fixtures.
 *
 * The seed (any string) is hashed with SHA-256; the first 32 bits seed a
 * mulberry32 generator. Same seed => same sequence on every platform.
 */
import { sha256Hex } from './_common/integration-api.mjs'

/** Derive a 32-bit unsigned integer from a seed string. */
export function seedToUint32(seed) {
  const hex = sha256Hex(typeof seed === 'string' ? seed : String(seed ?? ''))
  return Number.parseInt(hex.slice(0, 8), 16) >>> 0
}

/** mulberry32 step: returns [nextState, floatIn01]. Pure. */
export function mulberry32Step(state) {
  const next = (state + 0x6d2b79f5) >>> 0
  let t = next
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  const out = ((t ^ (t >>> 14)) >>> 0) / 4294967296
  return [next, out]
}

/**
 * Create a stateful generator. Methods never throw; bad arguments yield
 * conservative results (0, empty arrays, the input unchanged).
 */
export function createRng(seed) {
  let state = seedToUint32(seed)
  let draws = 0

  function next() {
    const [s, out] = mulberry32Step(state)
    state = s
    draws += 1
    return out
  }

  function int(maxExclusive) {
    if (!Number.isInteger(maxExclusive) || maxExclusive <= 0) return 0
    return Math.floor(next() * maxExclusive)
  }

  function range(minInclusive, maxInclusive) {
    if (!Number.isInteger(minInclusive) || !Number.isInteger(maxInclusive) || maxInclusive < minInclusive) {
      return Number.isInteger(minInclusive) ? minInclusive : 0
    }
    return minInclusive + int(maxInclusive - minInclusive + 1)
  }

  function pickOne(items) {
    if (!Array.isArray(items) || items.length === 0) return undefined
    return items[int(items.length)]
  }

  /** Fisher–Yates on a copy. */
  function shuffle(items) {
    if (!Array.isArray(items)) return []
    const out = items.slice()
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = int(i + 1)
      const tmp = out[i]
      out[i] = out[j]
      out[j] = tmp
    }
    return out
  }

  /** Lowercase hex string of `length` characters. */
  function hex(length) {
    if (!Number.isInteger(length) || length <= 0) return ''
    let s = ''
    while (s.length < length) s += int(16).toString(16)
    return s
  }

  return Object.freeze({
    next,
    int,
    range,
    pick: pickOne,
    shuffle,
    hex,
    get draws() {
      return draws
    },
  })
}

/**
 * Stable seeded sort key for an identifier: sha256(seed NUL id).
 * Used as the final tie-break so equal timestamps never fall back to arrival order.
 */
export function seededKey(seed, id) {
  return sha256Hex(`${typeof seed === 'string' ? seed : ''}\u0000${typeof id === 'string' ? id : ''}`)
}
