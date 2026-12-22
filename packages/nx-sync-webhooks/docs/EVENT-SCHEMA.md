# nx-sync-event/v1: event and payload schema (normative)

This document specifies the receipts that `@steel-aura/nx-sync-webhooks` accepts and the
events it emits. The code in `src/validate.mjs` and `src/events.mjs` implements this
document. If the two disagree, the disagreement is a bug.

## 1. Accepted receipts (`NxReceipt`, from `nx-integration/v1`)

| Field | Required | Rule |
|-------|----------|------|
| `id` | yes | `nxr_` followed by 8–64 lowercase hex characters, or a UUID (versions 1–8). |
| `ts` | yes | ISO-8601 with seconds and a zone: `YYYY-MM-DDTHH:MM:SS[.fraction](Z\|±HH:MM)`. |
| `source` | yes | `github`, `netlify`, `openai`, or `nx`. |
| `type` | yes | One of the eight types in §2. Must belong to `source`. |
| `action` | no | `read`, `preview_meta`, `complete`, or `deny`. |
| `status` | no | `ok`, `reject`, or `fail_closed`. Defaults to `ok`. |
| `repo` | github types | `owner/name`. Owner: 1–39 characters, `[A-Za-z0-9-]`, not starting with `-`. Name: 1–100 characters, `[A-Za-z0-9._-]`, not `.` or `..`. |
| `ref` | no | `refs/<kind>/<name>`, at most 255 characters. No whitespace, `~ ^ : ? * [ \`, `..`, `//`, or `@{`. Must not end in `/`, `.`, or `.lock`. |
| `siteId` | netlify types | UUID. |
| `deployId` | netlify types | 24 lowercase hex characters. |
| `previewUrl` | no | `http:` or `https:` URL with a host and no embedded credentials. |
| `requestId`, `seed` | no | Strings. |
| `nonce` | yes | 8–128 characters from `[A-Za-z0-9_.:-]`. |
| `payloadRedacted` | yes | Plain object. Nesting depth ≤ 8. Total keys and array items ≤ 512. |
| `signature` | yes | `{ alg: 'hmac-sha256', hex: <64 lowercase hex> }`. `hex` may be `''` when the `x-nx-signature` header carries the signature. |

The HMAC-SHA256 signature is computed over
`canonicalize({ id, ts, source, type, payloadRedacted, nonce })` with the webhook secret.
`canonicalize` sorts keys recursively and has no whitespace.

A receipt that contains a secret-shaped string anywhere is refused with
`secret_in_payload`. That means `sk-…`, `ghp_…`, `gho_…`, `github_pat_…`, `nfp_…`,
`nf_…`, or `Bearer …`. Producers must redact before signing. Keys matching
`/token|secret|authorization|password|api[_-]?key|cookie|set-cookie/i` must already hold
`"[REDACTED]"`. If they do not, the rebuilt signature differs from the presented one and
the receipt is refused with `secret_in_payload`.

## 2. Type-specific payloads

Payload fields that are not listed here are ignored. Fields that are listed but have the
wrong type become `null` in the event summary, except the **required** fields: if one of
those is invalid, the receipt is refused with `malformed_input`.

### `github.push` (source `github`)

| Payload field | Type | Summary field |
|---------------|------|---------------|
| `before`, `after` | 40-hex commit SHA | `before`, `after` |
| `commits` | array (its length is used) or non-negative integer | `commitCount` (default 0) |
| `forced` | boolean | `forced` |
| `ref` | string (used when the receipt has no `ref`) | `ref` |

### `github.pull_request` (source `github`)

| Payload field | Type | Summary field |
|---------------|------|---------------|
| `number` | **required**, positive integer | `number` |
| `action` | string ≤ 64 characters | `prAction` |
| `state` | `open` or `closed` | `state` |
| `merged`, `draft` | boolean | `merged`, `draft` |
| `head.sha`, `head.ref`, `base.ref` | SHA, string, string | `headSha`, `headRef`, `baseRef` |

A merged PR is observed as data only. This package never merges.

### `github.workflow_run` (source `github`)

| Payload field | Type | Summary field |
|---------------|------|---------------|
| `id` (or `runId`) | **required**, non-negative integer | `runId` |
| `name`, `status`, `conclusion`, `head_branch` | strings | `name`, `runStatus`, `conclusion`, `headBranch` |
| `head_sha` | SHA | `headSha` |
| `run_started_at`, `updated_at` | ISO | `durationMs` = updated − started, or `null` if negative or invalid |

### `netlify.deploy_preview` and `netlify.deploy` (source `netlify`)

| Payload field | Type | Summary field |
|---------------|------|---------------|
| `state` | string | `state` |
| `context` | `deploy-preview`, `production`, or `branch` | `context`. Always `deploy-preview` for `netlify.deploy_preview`; a different value is `malformed_input`. |
| `commit_ref` | SHA | `commitRef` |
| `branch` | string | `branch` |
| `published_at` | ISO | `publishedAt` |
| `deploy_time` | seconds, ≥ 0 | `buildMs` = round(seconds × 1000) |

These receipts describe deploy metadata only. This package never deploys, publishes, rolls
back, or writes env vars.

### `openai.completion` (source `openai`)

| Payload field | Type | Summary field |
|---------------|------|---------------|
| `model` | string | `model`. One of `gpt-4.1`, `gpt-4o`, `gpt-4o-mini`, `o4-mini`; anything else becomes `unknown`. |
| `source` | string | `origin`: `mock` if `source === 'mock'`, otherwise `unverified`. |
| `usage.input`, `usage.output` | non-negative integers | `promptTokens`, `completionTokens` |
| `usage.total` | non-negative integer | `totalTokens`. **Required**, unless both `input` and `output` are present, in which case it is their sum. If all three are present, they must add up. |

The usage keys avoid the substring `token` because the shared redactor masks such keys
(see README, "Known kernel quirks").

### `nx.heartbeat` (source `nx`)

| Payload field | Type | Rule |
|---------------|------|------|
| `tClient` | **required**, ms epoch ≥ 0 | Client send stamp. |
| `tKernel` | **required**, ms epoch ≥ 0 | Kernel reply stamp. |
| `rttMs` | **required**, ≥ 0 | Round trip. |
| `cpuLoad`, `glitchScore` | optional, finite | Clamped to [0, 1]. |

### `nx.deny` (source `nx`)

| Payload field | Type | Summary field |
|---------------|------|---------------|
| `effect` | string ≤ 64 characters | `effect` |
| `reason` | string ≤ 64 characters | `reason` (default `denied_side_effect`) |

## 3. Emitted events

Every event has this shape and is deep-frozen:

```
{
  api: 'nx-sync-event/v1',
  id: 'nxe_' + sha256(receiptId + '\0' + kind)[0..32],
  kind: 'sync.clock' | 'sync.budget' | 'sync.governor' | 'sync.ping',
  source, type, receiptId, nonce, ts, tsMs,
  status, action, repo, ref, siteId, deployId, previewUrl, requestId, seed,
  stamp: null | { lamport, vector, hlc: { l, c }, hlcText, node },
  data: { ... },                     // per kind, below
  digest: sha256(canonicalize(event without digest))
}
```

`stamp` is `null` until the fan-in assigns it. Assigning it recomputes `digest`.
`isSyncEvent` checks the digest, so any modification after emission can be detected.

### Mapping

| Receipt | Events, in order |
|---------|------------------|
| any valid receipt | `sync.clock` with `data = { summary }` (§2) |
| `nx.heartbeat` | adds `sync.ping` |
| `openai.completion` | adds `sync.budget` with `resource: 'tokens'` |
| `netlify.deploy*` with `deploy_time` | adds `sync.budget` with `resource: 'build_ms'` |
| `nx.deny`, or `status ≠ ok`, or `action = deny` | adds `sync.governor` |

### `data` by kind

- `sync.clock`: `{ summary }`.
- `sync.ping`: `{ tClient, tKernel, rttMs, oneWayMs, skewMs, normalizedSkew, withinBudget,
  cpuLoad, glitchScore, mode }`, where `skewMs = tKernel − (tClient + rttMs / 2)`.
- `sync.budget` for tokens: `{ resource: 'tokens', used, limit: maxTokens, withinBudget,
  model, origin }`.
- `sync.budget` for build time: `{ resource: 'build_ms', used, limit: null,
  withinBudget: true, context }`.
- `sync.governor`: `{ effect, reason, receiptStatus, allowSideEffects: false }`.

## 4. Versioning

A change to any rule in this document requires a new `api` value. Adding a new optional
summary field does not, as long as existing fields keep their meaning.
