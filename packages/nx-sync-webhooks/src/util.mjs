/**
 * Small pure helpers shared by every module. None of them throw on bad input.
 */
import { canonicalize } from './_common/integration-api.mjs'

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function isNonEmptyString(value, maxLength = Infinity) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength
}

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/** Return `value` when it is a finite number, else `fallback`. */
export function finiteOr(value, fallback) {
  return isFiniteNumber(value) ? value : fallback
}

/** Return a non-negative integer or `fallback`. */
export function nonNegativeIntOr(value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

export function clamp(n, lo, hi) {
  if (!isFiniteNumber(n)) return lo
  return Math.min(hi, Math.max(lo, n))
}

export function clamp01(n) {
  return clamp(n, 0, 1)
}

/** Recursively freeze plain objects and arrays. Returns the same value. */
export function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

/** Deep copy of JSON-compatible data. Non-JSON values become null. */
export function jsonClone(value) {
  if (value === null) return null
  if (Array.isArray(value)) return value.map(jsonClone)
  if (typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value)) out[key] = jsonClone(value[key])
    return out
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  return null
}

/** JSON.parse that never throws. */
export function safeJsonParse(text) {
  if (typeof text !== 'string') return { ok: false, value: undefined }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, value: undefined }
  }
}

/** UTF-8 byte length of a string (0 for non-strings). */
export function utf8Bytes(text) {
  return typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : 0
}

/** Byte length of the canonical JSON form of a value. */
export function canonicalBytes(value) {
  try {
    return utf8Bytes(canonicalize(value))
  } catch {
    return Infinity
  }
}

/** Parse an ISO timestamp to ms epoch, or null. */
export function isoToMs(ts) {
  if (typeof ts !== 'string') return null
  const ms = Date.parse(ts)
  return Number.isFinite(ms) ? ms : null
}

/** Format ms epoch as ISO-8601 UTC, or null for invalid input. */
export function msToIso(ms) {
  if (!isFiniteNumber(ms)) return null
  const d = new Date(ms)
  return Number.isFinite(d.getTime()) ? d.toISOString() : null
}

/** Measure nesting depth and total key count; stops early past the limits. */
export function measureShape(value, maxDepth, maxKeys) {
  let keys = 0
  let depth = 0
  const stack = [[value, 1]]
  while (stack.length) {
    const [node, level] = stack.pop()
    if (node === null || typeof node !== 'object') continue
    if (level > depth) depth = level
    if (depth > maxDepth) return { depth, keys, ok: false }
    const children = Array.isArray(node) ? node : Object.values(node)
    keys += Array.isArray(node) ? node.length : Object.keys(node).length
    if (keys > maxKeys) return { depth, keys, ok: false }
    for (const child of children) stack.push([child, level + 1])
  }
  return { depth, keys, ok: true }
}

/** Read a nested property path without throwing. */
export function pick(obj, path) {
  let cur = obj
  for (const key of path) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = cur[key]
  }
  return cur
}

/** Coerce to a bounded string or null. */
export function strOrNull(value, maxLength = 512) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength ? value : null
}

/** Coerce to a finite number or null. */
export function numOrNull(value) {
  return isFiniteNumber(value) ? value : null
}

/** Coerce to a non-negative integer or null. */
export function intOrNull(value) {
  return Number.isInteger(value) && value >= 0 ? value : null
}

/** Lowercase header keys; drop non-string values. Never throws. */
export function normalizeHeaders(headers) {
  const out = {}
  if (headers === null || typeof headers !== 'object') return out
  try {
    for (const [key, value] of Object.entries(headers)) {
      if (typeof value === 'string') out[key.toLowerCase()] = value
      else if (Array.isArray(value) && typeof value[0] === 'string') out[key.toLowerCase()] = value[0]
    }
  } catch {
    return {}
  }
  return out
}
