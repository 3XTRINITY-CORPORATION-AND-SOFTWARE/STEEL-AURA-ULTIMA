# @steel-aura/nx-sync-webhooks

**Status: IMPLEMENTED (in-process, mock / fail-closed). `operational: false`.**

Turns verified BUILD-NX integration receipts (GitHub, Netlify, OpenAI/ChatGPT, nx) into
sync-kernel-shaped events: logical clocks, budget envelopes, a governor that denies side
effects, and ping analogues. It is a standalone package. It does **not** import or modify
`packages/sync-kernel`; it reuses the same numbers (±0.2 normalised skew, `frameMs = 1000`,
so a ±200 ms ceiling) and the same skew formula.

- No network. All input arrives as raw webhook bodies handed to `ingest`. There is no HTTP
  server, no `fetch`, and no client for GitHub, Netlify, or OpenAI in this package.
- No environment reads. The webhook secret is passed in directly, or through
  `createSecretHandle(env)` with an env-shaped object the caller supplies.
- No wall clock. Every time-dependent call takes `now` (ms since the Unix epoch).
- Deterministic. The same deliveries, seed, and `now` give byte-identical output.
- Never throws. Every public function returns a frozen value. Envelope-returning functions
  use the `nx-integration/v1` result envelope.

Contract sources: `/workspace/command/build-nx/INTEGRATION-API.md` (frozen for this wave)
and the shared kernels copied into `src/_common/`.

## Layout

| Path | Role |
|------|------|
| `src/_common/` | Copied BUILD-NX kernels: `integration-api.mjs`, `webhook-receipt.mjs`, `audit-log.mjs`. Not edited locally. |
| `src/constants.mjs` | API versions, budgets, source ranks, type→source map, reason codes. |
| `src/util.mjs` | Pure helpers (shape checks, safe JSON, ISO/ms conversion, header normalisation). |
| `src/prng.mjs` | Seeded mulberry32 generator and the `seededKey` tie-breaker. |
| `src/validate.mjs` | Structural validation of `NxReceipt` objects. |
| `src/nonce-store.mjs` | Bounded replay store with ts-anchored expiry and a high-water mark. |
| `src/sign.mjs` | Deterministic producer-side signing (`createSignedWebhook`). |
| `src/ingress.mjs` | `ingestWebhook`: the only ingress. Wraps the shared `verifyWebhook`. |
| `src/secret-handle.mjs` | Secret kept in a closure. Callers see only `{ present, name, fingerprint }`. |
| `src/clock.mjs` | Lamport, vector, and hybrid logical clocks, plus a composite stamping clock. |
| `src/budget.mjs` | Skew budget and batch budget envelopes. |
| `src/governor.mjs` | Mode recommendation, hysteresis governor, and the side-effect gate (always denies). |
| `src/ping.mjs` | `nx.heartbeat` → SyncPingV1-shaped samples. |
| `src/events.mjs` | Receipt → `nx-sync-event/v1` events. |
| `src/fanin.mjs` | Deterministic multi-source fan-in, k-way merge, dedupe, and stamping. |
| `src/metrics.mjs` | Lag and skew metrics as pure functions. |
| `src/pipeline.mjs` | `createSyncPipeline`: ingest → events → fan-in → budget → governor → metrics → audit. |
| `fixtures/receipts.mjs` | Deterministic fixtures, including the ±0.2 skew vectors. |
| `docs/EVENT-SCHEMA.md` | Normative event and payload schema. |
| `docs/ORDERING-AND-BUDGETS.md` | Normative ordering, replay, and budget rules. |

## Quick start

```js
import { createSyncPipeline } from '@steel-aura/nx-sync-webhooks'

const pipeline = createSyncPipeline({ secret: webhookSecret, seed: 'run-42' })

// for each delivery received by your HTTP layer (outside this package):
const res = pipeline.ingest(rawBody, headers, { now: receivedAtMs })
if (res.status !== 'ok') log(res.reason) // never contains the body or the secret

// periodically:
const batch = pipeline.flush({ now: Date.now() })
if (batch.status === 'ok') {
  for (const event of batch.output.events) render(event)
  setMode(batch.output.governor.mode) // 'aligned' | 'safe_viz'
}
```

Signing (producer side, also used by the fixtures):

```js
import { createSignedWebhook, deriveReceiptIdentity } from '@steel-aura/nx-sync-webhooks'

const { id, nonce } = deriveReceiptIdentity(seed, 'heartbeat#17')
const signed = createSignedWebhook(
  { id, nonce, ts: '2026-11-29T04:15:00.000Z', source: 'nx', type: 'nx.heartbeat',
    payload: { tClient, tKernel, rttMs, cpuLoad, glitchScore } },
  { secret: webhookSecret, signatureIn: 'header' },
)
// signed.output = { rawBody, headers: { 'x-nx-signature': 'sha256=<hex>', ... }, receipt }
```

## Result envelope

Every function below that returns an envelope returns this frozen object
(`nx-integration/v1`):

| Field | Meaning |
|-------|---------|
| `operational` | Always `false`. |
| `status` | `ok`, `reject` (well-formed but refused, e.g. timestamp window), or `fail_closed`. |
| `action` | `read` for every successful call here; `deny` for refusals and side-effect requests. |
| `output` | Payload, or `null`. Always `null` when `status` is `fail_closed`. |
| `receipt` | The verified receipt when there is one, else `null`. |
| `reason` | Machine code, listed below. |
| `repro` | `{ seed, apiVersion: 'nx-integration/v1' }`. |
| `digest` | `sha256(canonicalize({ requestId, action, seed, output, reason }))`. |

## Public API

### Ingress and signing

- `ingestWebhook(rawBody, headers, { secret, now, nonceStore, windowMs?, maxBodyBytes? })`
  verifies one delivery. On success `output = { receipt, ingestedAtMs, bytes }`. The checks
  run in this order. Each one fails closed and stops the rest:
  1. `rawBody` is a non-empty string (`malformed_input`) of at most `maxBodyBytes`
     (default 64 KiB) (`over_budget`).
  2. `secret` is a non-empty string (`missing_token`).
  3. `now` is finite and `nonceStore` looks like a store (`malformed_input`). The store's
     memory must be at least `windowMs` (`malformed_input`).
  4. The body parses to a plain JSON object (`malformed_input`).
  5. A signature is present in `x-nx-signature` (any case, optional `sha256=` prefix) or
     in `signature.hex` (`signature_invalid`).
  6. `validateReceipt` passes (`malformed_input`, `unknown_type`, `source_mismatch`,
     `secret_in_payload`).
  7. The receipt is not older than the store's memory (`reject` / `timestamp_window`), and
     the store can take a new nonce (`nonce_store_full`).
  8. The shared `verifyWebhook` checks the HMAC (`signature_invalid`), the timestamp window
     (`reject` / `timestamp_window`), and replay (`replay`).
  9. The receipt is rebuilt from the verified body and its signature must come out the
     same (`secret_in_payload`). Then it is validated again.
- `ingestWebhooks(items, options)` runs `ingestWebhook` per `{ rawBody, headers, now? }`
  and returns one envelope per item.
- `createSignedWebhook(fields, { secret, signatureIn? })` builds, redacts, validates, and
  signs. `signatureIn` is `'header' | 'body' | 'both'` (default `'both'`). `id`, `ts`, and
  `nonce` are required: this function never invents random ids or reads the clock.
- `deriveReceiptIdentity(seed, label)` returns `{ id: 'nxr_<32 hex>', nonce: 'nxn_<32 hex>' }`.
- `createSecretHandle(env)` resolves `NX_WEBHOOK_SECRET` from the given object and returns
  `{ state, verify, sign }`. `state` is `{ present, name, fingerprint }`, where
  `fingerprint = sha256(secret).slice(0, 12)`. The secret cannot be read back and cannot be
  overridden through `options.secret`.
- `createNonceStore({ windowMs?, capacity? })` returns `has`, `add`, `canAdmit`, `prune`,
  `at`, `stats`, `snapshot`, `size`, `windowMs`, and `highWaterMs`.

### Validation

- `validateReceipt(receipt, { requireSignature?, allowEmptySignature? })` returns
  `{ ok, reason, errors: [{ field, code }] }`. When several problems exist, `reason` is the
  most severe: `secret_in_payload` > `source_mismatch` > `unknown_type` > `malformed_input`.
- Field predicates: `isIsoTimestamp`, `isReceiptId`, `isNonce`, `isRepoSlug`, `isGitRef`,
  `isCommitSha`, `isNetlifySiteId`, `isNetlifyDeployId`, `isPreviewUrl`, `isSignatureObject`.
- `validateReceipts(list)` returns per-index reports. An empty list is `batch_empty`.

### Events

- `receiptToEvents(receipt, { budget? })` returns `output = { events }`. The mapping is in
  `docs/EVENT-SCHEMA.md`.
- `withStamp(event, stamp)`, `isSyncEvent(value)`, `eventIdFor(receiptId, kind)`,
  `eventDigest(event)`, `kindsForType(type)`.

### Clocks

- Lamport: `lamportZero`, `lamportTick`, `lamportMerge`.
- Vector: `vcEmpty`, `vcFrom`, `vcIncrement`, `vcMerge`, `vcCompare` (returns `equal`,
  `before`, `after`, or `concurrent`), `vcWeight`, `isNodeId`.
- HLC: `hlcZero`, `hlcSend`, `hlcReceive` (refuses remote stamps more than `maxDriftMs`
  ahead with `clock_drift`), `hlcCompare`, `hlcToString`, `hlcParse`, `isHlc`.
- `createLogicalClock({ nodeId?, maxDriftMs? })` returns `{ stamp(source, eventMs, observedMs?), snapshot() }`.

### Budgets

- `checkSkewBudget(skewMs, budget?)` returns `{ skewMs, normalizedSkew, withinBudget, mode }`.
  Invalid input is out of budget.
- `normalizeSkew`, `skewCeilingMs`.
- `createBudgetEnvelope(partial)` validates the fields below. It rejects unknown keys and
  `maxPerSource > maxEvents` (`malformed_input`), and it rejects
  `maxNormalizedSkew > 0.2` (`over_budget`), because the sync gate can be tightened but
  never loosened.

  | Field | Default |
  |-------|---------|
  | `frameMs` | 1000 |
  | `maxNormalizedSkew` | 0.2 |
  | `maxEvents` | 256 |
  | `maxBytes` | 262144 |
  | `maxPerSource` | 128 |
  | `maxLagMs` | 300000 |
  | `maxTokens` | 32000 |
  | `cpuSoftLimit` | 0.85 |
  | `glitchSoftLimit` | 0.5 |

- `evaluateBatchBudget(events, budget, { nowMs? })` returns `{ withinBudget, breaches, totals }`.
  Breach codes: `max_events`, `max_bytes`, `max_per_source`, `max_tokens`, `max_lag_ms`,
  `max_skew_ms`, `malformed_input`.
- `budgetHeadroom(report, budget)`, `tokenUsageOf(event)`.

### Governor

- `recommendMode({ skewMs, cpuLoad?, glitchScore?, budget? })` uses the sync-kernel
  priority: a skew breach gives `safe_viz`; otherwise hitting the CPU or glitch soft limit
  gives `safe_viz`; otherwise `aligned`.
- `modeReasons(sample)` returns any of `skew_budget`, `cpu_soft_limit`,
  `glitch_soft_limit`, `invalid_sample`.
- `createGovernor({ budget?, recoverAfter? })` returns `observe`, `gate`, and `state`. It
  degrades on the first bad sample and recovers only after `recoverAfter` good samples in
  a row (default 3).
- `requestSideEffect({ effect, ... })` **always** returns `fail_closed` /
  `denied_side_effect` / `action: 'deny'`, including when `humanApproved`, a token, or
  `mode: 'live'` is supplied. An unknown effect name gives `malformed_input`.
- `governBatch(events, options)` returns `output = { mode, allowSideEffects: false,
  deniedEffects, degraded, samples, transitions }`.

### Ping analogue

- `computeSkewMs(tClient, tKernel, rttMs)` computes `tKernel - (tClient + rttMs / 2)`.
- `heartbeatToPing(payload, budget?)` returns `{ ok, ping }` or `{ ok: false, field }`.
- `summarizePings(pings)`, `compensationDelayMs(skewMs, budget?)`.

### Fan-in

- `fanIn(streams, { seed?, nowMs?, maxDriftMs?, nodeId? })` takes either
  `{ [source]: SyncEvent[] }` or `[{ source, events }]`. It returns
  `output = { events, order, duplicates, inversions, perSource, clock, digest }`.
- `kWayMerge(lists, compare)`, `createHeap(compare)`, `makeEventComparator(seed)`,
  `countInversions(values, compare)`, `groupBySource(events)`.

### Metrics

Pure functions: `mean`, `variance`, `stddev`, `percentile` (nearest rank), `median`,
`ewma`, `jitter`, `histogram`, `countBreaches`, `summarize`, `lagMs`, `lagSummary`,
`lastSeenBySource`, `sourceSkewMatrix`, `maxSourceSkewMs`, `pingSkews`,
`interArrivalBySource`, `staleSources`, `batchMetrics`.

### Pipeline

`createSyncPipeline(config)`:

| Config | Meaning |
|--------|---------|
| `secret` | Webhook HMAC key. If it is missing, every `ingest` fails with `missing_token`. |
| `seed` | Tie-break seed, copied into `repro.seed`. |
| `budget` | Partial budget envelope. If it is invalid, the pipeline fails closed with the envelope's reason. |
| `windowMs` | Replay and timestamp window. Default 5 minutes. |
| `nonceStore`, `nonceCapacity` | Injected store, or the capacity of the default store. |
| `auditSink` | `{ append(entry), list() }`. Defaults to an in-memory sink. |
| `maxDriftMs`, `nodeId` | Passed to the fan-in clock. |
| `recoverAfter` | Governor hysteresis. |
| `maxBodyBytes` | Ingress body limit. |

Methods:

- `ingest(rawBody, headers, { now })` verifies a delivery, maps it to events, and queues
  them. If `4 × maxEvents` events are already pending, it fails with `over_budget`.
- `flush({ now })` runs fan-in, the budget check, the governor, and metrics. It returns
  `output = { batchId, seq, events, order, duplicates, governor, metrics, budget }`. An
  empty queue gives `batch_empty`. If the batch breaches any limit, the result is
  `fail_closed` / `over_budget`: no events are emitted and the batch is discarded and
  audited. Arrival-order diagnostics (`inversions`) are reported only in
  `stats().lastArrival`, so the flush output does not depend on arrival order.
- `processBatch(items, { now })` ingests every item, flushes once, and adds
  `accepted` and `rejected: [{ index, reason, status }]`.
- `requestSideEffect(request)` always denies and records the request in the audit log.
- `stats()`, `budget()`, `auditTrail()`, `verifyAudit()`.

Audit entries come from the shared hash-chained log. Kinds: `webhook` (accepted delivery),
`error` (rejected delivery or flush), `deny` (side effect or over-budget batch), and
`client_call` (successful flush). Entries contain ids, types, reasons, and counts. They
never contain raw bodies or secrets.

## Reason codes

| Code | Source | Status | When |
|------|--------|--------|------|
| `ok` | contract | `ok` | Success. |
| `missing_token` | contract | `fail_closed` | No webhook secret (ingress, signing, pipeline, secret handle). |
| `denied_side_effect` | contract | `fail_closed` | Any side-effect request. Always. |
| `malformed_input` | contract | `fail_closed` | Bad arguments, a non-object body, a failed structural check, an invalid budget field, a bad type-specific payload. |
| `signature_invalid` | contract | `fail_closed` | Missing, wrong, or tampered HMAC. |
| `replay` | contract | `fail_closed` | A nonce already seen; the same nonce on two receipts in a fan-in; the same event id with different content. |
| `timestamp_window` | lane | `reject` | Receipt `ts` is outside `now ± windowMs`, or older than the nonce store's memory. |
| `over_budget` | lane | `fail_closed` | Oversized body, a batch over budget, a full pending queue, or an attempt to loosen the skew gate. |
| `secret_in_payload` | lane | `fail_closed` | A secret-shaped value anywhere in the receipt, or unredacted secret-named keys (the rebuilt signature differs). |
| `source_mismatch` | lane | `fail_closed` | `source` disagrees with `type`, or an event sits in another source's stream. |
| `unknown_type` | lane | `fail_closed` | Unknown `source`, `type`, or stream name. |
| `nonce_store_full` | lane | `fail_closed` | The replay store is at capacity with live nonces. |
| `clock_drift` | lane | `fail_closed` | A receipt timestamp is more than `maxDriftMs` ahead of the flush `now`. |
| `batch_empty` | lane | `fail_closed` | `flush` with nothing pending; an empty `processBatch`. |
| `duplicate` | lane | — | Reserved. Duplicates inside a fan-in are counted (`output.duplicates`), not rejected. |
| `mock`, `transport_forbidden`, `http_403`, `timeout` | contract | — | Not produced by this package because it has no transport. Exported for vocabulary parity. |

## Testing

```bash
node --test packages/nx-sync-webhooks/test/*.test.mjs
```

The tests use only `node:test`, the fixtures, and an injected HMAC key
(`FIXTURE_HMAC_KEY`, test-only). `test/helpers.mjs` replaces `fetch` with a tripwire.
`test/contract.test.mjs` checks the following:

- No network, process, env, or eval usage in `src/`.
- No `Date.now` or `Math.random` outside the copied kernels.
- No secret-shaped literals in the tree.
- Output does not change when `GITHUB_TOKEN`, `NETLIFY_AUTH_TOKEN`, `OPENAI_API_KEY`, or
  `NX_WEBHOOK_SECRET` are set in the process environment.
- A golden batch built from the ±0.2 vectors is byte-stable.

## Known kernel quirks (worked around, not edited)

1. The shared `verifyWebhook` rebuilds its receipt from `payload`, but a serialised receipt
   carries `payloadRedacted`. Its returned receipt therefore has an empty payload. Ingress
   rebuilds from the verified body and requires the signature to come out the same.
2. The shared `verifyWebhook` throws on a JSON `null` body when a signature header is
   present. Ingress only passes it plain objects that have already been validated.
3. The shared signature covers `nonce` in addition to the fields listed in
   INTEGRATION-API.md. This package keeps the kernel behaviour, so nonces are
   tamper-evident.
4. The shared redactor masks any key matching `/token/i`. For that reason,
   `openai.completion` payloads report usage as `usage: { input, output, total }`, not
   OpenAI's `*_tokens` names.
