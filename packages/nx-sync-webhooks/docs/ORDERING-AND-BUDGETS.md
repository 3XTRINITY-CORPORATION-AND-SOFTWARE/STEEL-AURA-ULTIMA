# Ordering, replay, and budgets (normative)

## 1. Deterministic ordering

`fanIn` orders events with a total comparator. Earlier keys take precedence:

1. `tsMs` ascending (the receipt's own timestamp, never arrival time);
2. source rank: `github` (0) < `netlify` (1) < `openai` (2) < `nx` (3);
3. kind rank: `sync.clock` < `sync.budget` < `sync.governor` < `sync.ping`;
4. `seededKey(seed, event.id)` = `sha256(seed + '\0' + id)`, compared as a hex string.

Key 4 is reached only for exact ties on keys 1–3. The seed therefore changes only the
relative order of events from the same source, with the same kind and the same
millisecond. Because arrival order never takes part, every permutation of the same
deliveries gives the same `order`, the same stamps, and the same batch digest.

Each stream is sorted on its own and then k-way merged with a binary heap
(O(n log k)). `countInversions` reports, per stream, how far arrival order was from
canonical order. This is a diagnostic only. The pipeline exposes it in
`stats().lastArrival` and leaves it out of the flush output.

## 2. Logical clocks

Events are stamped in canonical order by a composite clock:

- **Lamport** increases by exactly 1 per event within a batch.
- **Vector** increments the event's `source` component, so consecutive events compare as
  `before` (or `equal` on unchanged components, which cannot happen within a batch).
- **HLC** treats the event's `tsMs` as a remote physical time observed at the flush `now`.
  The rules are the standard ones (Kulkarni et al., 2014):
  `l' = max(l, remote.l, now)`; `c'` is incremented when `l'` equals an input `l`, and
  reset to 0 otherwise. Stamps are strictly increasing.
- **Drift:** if `tsMs − now > maxDriftMs` (default 60 s), the clock refuses the stamp. The
  batch then fails closed with `clock_drift`. Future-dated receipts never drag the clock
  forward.

`hlcToString` gives `<15-digit l>.<6-digit c>`, which sorts the same way as `hlcCompare`.

## 3. Deduplication and replay

Replay is defended at two layers.

**Ingress (`nonce-store.mjs`).**

- A nonce is remembered until `max(firstSeenMs, receiptTsMs) + windowMs`.
- Ingress accepts a receipt only while `|now − ts| ≤ windowMs`. So a nonce cannot be
  forgotten while its receipt could still pass the window, including future-dated
  receipts.
- The store prunes against a high-water mark of every `now` it has seen. Ingress refuses
  (`timestamp_window`) any receipt with `ts + windowMs < highWater`, because its nonce may
  already have been pruned. A caller that moves `now` backwards therefore cannot get a
  pruned nonce accepted again.
- The store refuses to start with a memory shorter than the ingress window.
- When the store is full of live nonces it refuses new ones (`nonce_store_full`). It never
  evicts a live nonce.
- A delivery that fails the signature check never consumes a nonce.

**Fan-in.**

- The same event id with the same digest is a duplicate. It is dropped and counted.
- The same event id with a different digest is `replay`.
- The same nonce on two different receipt ids is `replay`.
- Either case fails the whole batch closed.

## 4. Budgets

### 4.1 Skew

`withinBudget ⇔ |skewMs / frameMs| ≤ min(maxNormalizedSkew, 0.2)`.

With the defaults this is |skew| ≤ 200 ms. The reference vectors are:

| skewMs | 0 | ±50 | ±199 | ±200 | ±201 |
|--------|---|-----|------|------|------|
| in budget | yes | yes | yes | yes | **no** |

At `frameMs = 1000 / 60` the ceiling is about 3.33 ms. An envelope may lower
`maxNormalizedSkew`. A value above 0.2 is rejected (`over_budget`), not clamped, so a
configuration error cannot silently weaken the gate. Invalid samples (non-finite numbers,
`frameMs ≤ 0`) are out of budget.

### 4.2 Batch

`evaluateBatchBudget` checks the stamped batch:

| Limit | Measured as |
|-------|-------------|
| `maxEvents` | Number of events. |
| `maxBytes` | Sum of `canonicalize(event)` UTF-8 lengths. |
| `maxPerSource` | Events per source. Each over-limit source is a separate breach. |
| `maxTokens` | Sum of `used` over `sync.budget` events with `resource: 'tokens'`. |
| `maxLagMs` | `max(now − tsMs)`. Checked only when `now` is given. |
| skew ceiling | `max(|data.skewMs|)` over `sync.ping` events must not exceed the ceiling in §4.1. |

Any breach fails the batch closed (`over_budget`). The pipeline then emits no events,
discards the batch, and writes a `deny` audit entry listing the breach codes. Partial
batches are never emitted, and the discarded batch cannot be retried in a loop.

Separately, the pipeline caps pending events at `4 × maxEvents`. An `ingest` past that cap
fails closed (`over_budget`) and its delivery is not queued.

## 5. Governor

Per sample: if the skew budget is breached → `safe_viz`; else if
`cpuLoad ≥ cpuSoftLimit` or `glitchScore ≥ glitchSoftLimit` → `safe_viz`; else
`aligned`. A sample with an invalid skew → `safe_viz`.

The stateful governor drops to `safe_viz` on the first bad sample. It returns to `aligned`
only after `recoverAfter` good samples in a row (default 3). Any bad sample resets that
count. Every transition is recorded with its sequence number, time, and reasons.

The side-effect gate is not configurable. Every effect in `SIDE_EFFECTS` is denied with
`denied_side_effect`, and unknown effects with `malformed_input`. This holds regardless of
`humanApproved`, tokens, or `mode: 'live'`. `allowSideEffects` and `operational` are always
`false`.

## 6. Metrics

All metrics are pure functions of the events and an explicit `now`:

- **Lag:** `now − tsMs` per event. The summary is count, min, max, mean, p50, p90, p99
  (nearest rank), stddev, `overLimit` (count of lag > `maxLagMs`), and `negative` (count of
  future-dated events).
- **Ping skew:** the same summary over `sync.ping` `skewMs`, plus `breaches` (|skew| over
  the ceiling) and `jitter` (mean absolute difference between consecutive samples).
- **Source skew:** `matrix[a][b] = lastTs[a] − lastTs[b]`, or `null` if either source has
  no events. `maxSourceSkewMs` is the spread between the newest and oldest active sources.
