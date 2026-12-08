/**
 * Fan-in: merge event streams from several sources into one deterministic order,
 * then assign logical-clock stamps.
 *
 * Ordering key (total, seed-dependent only for exact ties):
 *   1. tsMs ascending (receipt time, not arrival time)
 *   2. SOURCE_RANK (github < netlify < openai < nx)
 *   3. kind rank (sync.clock < sync.budget < sync.governor < sync.ping)
 *   4. seededKey(seed, event.id) ascending
 *
 * Because arrival order never participates, any permutation of the same inputs with
 * the same seed produces byte-identical output.
 *
 * Fails closed (whole batch) on: non-array streams, unknown stream names, events whose
 * source disagrees with their stream, the same nonce on two different receipts
 * (replay), and remote stamps beyond the drift limit.
 */
import { canonicalize, failClosed, ok, sha256Hex } from './_common/integration-api.mjs'
import { NX_SOURCES, REASONS, SOURCE_RANK, SYNC_EVENT_KINDS } from './constants.mjs'
import { createLogicalClock } from './clock.mjs'
import { isSyncEvent, withStamp } from './events.mjs'
import { seededKey } from './prng.mjs'
import { isFiniteNumber, isPlainObject } from './util.mjs'

/** Minimal binary min-heap keyed by a comparator. */
export function createHeap(compare) {
  const items = []
  const cmp = typeof compare === 'function' ? compare : (a, b) => (a < b ? -1 : a > b ? 1 : 0)

  function swap(i, j) {
    const t = items[i]
    items[i] = items[j]
    items[j] = t
  }

  function up(i) {
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (cmp(items[i], items[parent]) >= 0) break
      swap(i, parent)
      i = parent
    }
  }

  function down(i) {
    const n = items.length
    for (;;) {
      const l = 2 * i + 1
      const r = l + 1
      let m = i
      if (l < n && cmp(items[l], items[m]) < 0) m = l
      if (r < n && cmp(items[r], items[m]) < 0) m = r
      if (m === i) break
      swap(i, m)
      i = m
    }
  }

  return Object.freeze({
    push(item) {
      items.push(item)
      up(items.length - 1)
    },
    pop() {
      if (items.length === 0) return undefined
      const top = items[0]
      const last = items.pop()
      if (items.length) {
        items[0] = last
        down(0)
      }
      return top
    },
    peek: () => items[0],
    size: () => items.length,
  })
}

/**
 * Merge already-sorted lists into one sorted list (stable across lists by list index).
 * Lists that are not arrays are treated as empty.
 */
export function kWayMerge(lists, compare) {
  const cmp = typeof compare === 'function' ? compare : (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  const safe = Array.isArray(lists) ? lists.map((l) => (Array.isArray(l) ? l : [])) : []
  const heap = createHeap((a, b) => cmp(a.item, b.item) || a.list - b.list)
  safe.forEach((list, idx) => {
    if (list.length) heap.push({ item: list[0], list: idx, pos: 0 })
  })
  const out = []
  while (heap.size()) {
    const top = heap.pop()
    out.push(top.item)
    const nextPos = top.pos + 1
    if (nextPos < safe[top.list].length) heap.push({ item: safe[top.list][nextPos], list: top.list, pos: nextPos })
  }
  return out
}

/** Build the ordering comparator for a seed. Keys are memoised per event id. */
export function makeEventComparator(seed) {
  const cache = new Map()
  const keyOf = (id) => {
    let k = cache.get(id)
    if (k === undefined) {
      k = seededKey(seed, id)
      cache.set(id, k)
    }
    return k
  }
  return function compareEvents(a, b) {
    if (a.tsMs !== b.tsMs) return a.tsMs < b.tsMs ? -1 : 1
    const sa = SOURCE_RANK[a.source] ?? 99
    const sb = SOURCE_RANK[b.source] ?? 99
    if (sa !== sb) return sa - sb
    const ka = SYNC_EVENT_KINDS.indexOf(a.kind)
    const kb = SYNC_EVENT_KINDS.indexOf(b.kind)
    if (ka !== kb) return ka - kb
    const ha = keyOf(a.id)
    const hb = keyOf(b.id)
    if (ha !== hb) return ha < hb ? -1 : 1
    return 0
  }
}

/** Count pairs (i < j) where arrival order disagrees with canonical order. O(n log n). */
export function countInversions(values, compare) {
  const cmp = typeof compare === 'function' ? compare : (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  const arr = Array.isArray(values) ? values.slice() : []
  function sortCount(a) {
    if (a.length < 2) return [a, 0]
    const mid = a.length >> 1
    const [left, il] = sortCount(a.slice(0, mid))
    const [right, ir] = sortCount(a.slice(mid))
    const merged = []
    let i = 0
    let j = 0
    let inv = il + ir
    while (i < left.length && j < right.length) {
      if (cmp(right[j], left[i]) < 0) {
        merged.push(right[j++])
        inv += left.length - i
      } else {
        merged.push(left[i++])
      }
    }
    while (i < left.length) merged.push(left[i++])
    while (j < right.length) merged.push(right[j++])
    return [merged, inv]
  }
  return sortCount(arr)[1]
}

function normaliseStreams(streams) {
  if (Array.isArray(streams)) {
    const out = []
    for (const s of streams) {
      if (!isPlainObject(s) || typeof s.source !== 'string' || !Array.isArray(s.events)) return null
      out.push([s.source, s.events])
    }
    return out
  }
  if (isPlainObject(streams)) {
    const out = []
    for (const key of Object.keys(streams).sort()) {
      if (!Array.isArray(streams[key])) return null
      out.push([key, streams[key]])
    }
    return out
  }
  return null
}

/**
 * Fan in event streams.
 * @param {Record<string, SyncEvent[]> | Array<{ source: string, events: SyncEvent[] }>} streams
 * @param {{ seed?: string, requestId?: string, nowMs?: number, maxDriftMs?: number, nodeId?: string }} [options]
 * @returns envelope; output = { events, order, duplicates, inversions, perSource, digest }
 */
export function fanIn(streams, options = {}) {
  const seed = typeof options?.seed === 'string' ? options.seed : ''
  const requestId = typeof options?.requestId === 'string' ? options.requestId : ''
  const extra = { seed, requestId }
  const list = normaliseStreams(streams)
  if (!list) return failClosed(REASONS.malformed_input, extra)

  const compare = makeEventComparator(seed)
  const byId = new Map()
  const nonceOwner = new Map()
  const inversions = {}
  const perSource = Object.fromEntries(NX_SOURCES.map((s) => [s, 0]))
  let duplicates = 0
  const sortedStreams = []

  for (const [name, events] of list) {
    if (!NX_SOURCES.includes(name)) return failClosed(REASONS.unknown_type, extra)
    const kept = []
    for (const event of events) {
      if (!isSyncEvent(event) || !isFiniteNumber(event.tsMs)) return failClosed(REASONS.malformed_input, extra)
      if (event.source !== name) return failClosed(REASONS.source_mismatch, extra)
      const owner = nonceOwner.get(event.nonce)
      if (owner !== undefined && owner !== event.receiptId) return failClosed(REASONS.replay, extra)
      nonceOwner.set(event.nonce, event.receiptId)
      const prior = byId.get(event.id)
      if (prior) {
        if (prior.digest !== event.digest) return failClosed(REASONS.replay, extra)
        duplicates += 1
        continue
      }
      byId.set(event.id, event)
      kept.push(event)
    }
    inversions[name] = countInversions(kept, compare)
    sortedStreams.push(kept.slice().sort(compare))
  }

  const merged = kWayMerge(sortedStreams, compare)
  const clock = createLogicalClock({ nodeId: options?.nodeId, maxDriftMs: options?.maxDriftMs })
  const observed = isFiniteNumber(options?.nowMs) ? options.nowMs : undefined
  const stamped = []
  for (const event of merged) {
    const res = clock.stamp(event.source, event.tsMs, observed ?? event.tsMs)
    if (!res.ok) return failClosed(res.reason, extra)
    const next = withStamp(event, res.stamp)
    if (!next) return failClosed(REASONS.malformed_input, extra)
    perSource[event.source] += 1
    stamped.push(next)
  }
  const order = stamped.map((e) => e.id)
  const digest = sha256Hex(canonicalize(stamped.map((e) => e.digest)))
  return ok(
    'read',
    {
      events: Object.freeze(stamped),
      order: Object.freeze(order),
      duplicates,
      inversions: Object.freeze(inversions),
      perSource: Object.freeze(perSource),
      clock: clock.snapshot(),
      digest,
    },
    extra,
  )
}

/** Group a flat event list into per-source streams (helper for callers). */
export function groupBySource(events) {
  const out = {}
  if (!Array.isArray(events)) return out
  for (const e of events) {
    if (!isPlainObject(e) || typeof e.source !== 'string') continue
    ;(out[e.source] ??= []).push(e)
  }
  return out
}
