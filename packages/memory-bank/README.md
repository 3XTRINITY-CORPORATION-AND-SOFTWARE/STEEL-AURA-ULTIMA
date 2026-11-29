# memory-bank

Implements `MemoryBankV1` from `docs/NORTH-STAR.md` §1 and `contracts/MEMORY.md`.
(`docs/contracts/memory-bank.v1.md` is still a stub that points at NORTH-STAR; it was not edited.)

## Model
- **Programs:** `steel` (`ultima-steel-memory-v1`), `aura` (`ultima-aura-memory-v1`), `tw` (read-only
  deep-link cache: hydrate via `MemoryBank.replay`, every write is rejected). Unknown programs fail closed to `tw`.
- **Live** (`setCursor`, `pushOp`, `live()`): hot, volatile, bounded by `liveCapacity`. Never logged or persisted.
- **Long** (`put`, `delete`, `get`, `list`): typed `project | soundbank | media | journal` records, each
  carrying `provenance { actorId, source, atMs, note? }`.
- **History:** every accepted long op is appended to a SHA-256 hash chain
  (`hash = sha256(canonical({ seq, prevHash, op }))`, genesis `0×64`) and mirrored to an optional synchronous
  `sink.append(entry)`. A throwing sink refuses the write (nothing is applied).
- **Conflicts:** last-write-wins on `provenance.atMs`; ties break as delete > put, then greater `actorId`,
  then greater op digest. Losing writes are still logged for provenance. Optional `syncGate { nowMs, budgetMs }`
  rejects writes stamped beyond `now + budget`.
- **Retention / deletion:** `delete` writes a tombstone (blocks older late writes); `sweep(nowMs)` deletes
  records older than the per-kind `retention[kind].ttlMs`, logged with `reason: 'retention'`.
  Tombstoned values stay in history (hard erasure would require re-chaining and is out of scope).
- **Integrity:** `verifyChain(entries)` reports the first bad `seq` for edits, drops, reorders, or forged
  links; `bank.verify()` also replays and checks the in-memory state; `MemoryBank.replay` refuses bad chains.

Pure TypeScript (erasable syntax only), no dependencies, no network, no `node:` imports in `src/`.
Public methods return `{ ok: false, reason }` instead of throwing. Semantic/vector retrieval is out of scope.
`LiveMemoryRing` and `LongMemoryBank` are unchanged.

## Test
```
cd packages/memory-bank && node --test      # Node >= 22.18 / 23.6 strip types by default
npm test -w @steel-aura/memory-bank         # adds --experimental-strip-types for older Node 22
```
