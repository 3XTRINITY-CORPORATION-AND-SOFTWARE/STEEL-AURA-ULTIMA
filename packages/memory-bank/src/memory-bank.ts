/**
 * MemoryBank — per-program MemoryBankV1 store (docs/NORTH-STAR.md §1, contracts/MEMORY.md).
 *
 * - live: hot, volatile, bounded (cursor + recentOps). Never persisted, never in history.
 * - long (bank): cold, durable, versioned. Every accepted op is appended to a
 *   hash-chained history and mirrored to an optional injected sink.
 * - Conflicts: last-write-wins on provenance.atMs; ties break deterministically
 *   (delete beats put, then greater actorId, then greater op digest), so the
 *   winner per key depends only on the ops, never on their arrival order.
 * - Optional sync-budget gate rejects writes stamped ahead of `nowMs() + budgetMs`.
 * - Public methods never throw; failures return { ok: false, reason }.
 */
import { digestOf, toCanonical, type Json } from './canonical.ts';
import {
  chainEntry, verifyChain, type DeleteReason, type HistoryEntry, type HistoryOp, type VerifyResult,
} from './history.ts';
import {
  MEMORY_SCHEMA, READ_ONLY_PROGRAMS, isId, isLongKind, isProgram, storageKeyFor, validateLongValue,
  validateProvenance, type LongKind, type LongValue, type Program, type Provenance,
} from './records.ts';
import type { MediaRef, ProjectRef } from './long-memory.ts';

export type Result<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Synchronous append-only sink (e.g. IndexedDB/localStorage/file mirror). Throwing = write refused. */
export type MemorySink = { append: (entry: HistoryEntry) => void };

export type MemoryBankOptions = {
  program: Program;
  /** Max recentOps kept in live memory (≤N). Default 64. */
  liveCapacity?: number;
  /** Per-kind retention: records older than ttlMs (by provenance.atMs) are removed by sweep(). */
  retention?: Partial<Record<LongKind, { ttlMs: number }>>;
  sink?: MemorySink;
  /** Sync-budget gate (module 3). Off unless provided. */
  syncGate?: { nowMs: () => number; budgetMs: number };
};

export type StoredRecord = {
  kind: LongKind; id: string; value: Json | null; deleted: boolean;
  provenance: Provenance; seq: number; opDigest: string;
};

export type MemoryBankV1 = {
  program: Program;
  schema: 1;
  live: { cursor: string; recentOps: string[] };
  bank: { projects: ProjectRef[]; soundbanks: string[]; media: MediaRef[]; updatedAt: string };
};

export type WriteOutcome = { seq: number; applied: boolean };

const fail = <T>(reason: string): Result<T> => ({ ok: false, reason });

/** Positive when op `a` beats current record `b`. */
function compare(a: { prov: Provenance; del: boolean; digest: string }, b: StoredRecord): number {
  if (a.prov.atMs !== b.provenance.atMs) return a.prov.atMs - b.provenance.atMs;
  if (a.del !== b.deleted) return a.del ? 1 : -1;
  if (a.prov.actorId !== b.provenance.actorId) return a.prov.actorId > b.provenance.actorId ? 1 : -1;
  if (a.digest !== b.opDigest) return a.digest > b.opDigest ? 1 : -1;
  return 0;
}

function copy<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export class MemoryBank {
  readonly program: Program;
  readonly liveCapacity: number;
  private readonly retention: Partial<Record<LongKind, { ttlMs: number }>>;
  private readonly sink?: MemorySink;
  private readonly syncGate?: { nowMs: () => number; budgetMs: number };
  private cursor = '';
  private recentOps: string[] = [];
  private records = new Map<string, StoredRecord>();
  private log: HistoryEntry[] = [];

  constructor(opts: MemoryBankOptions) {
    const o = (typeof opts === 'object' && opts !== null ? opts : {}) as Partial<MemoryBankOptions>;
    // Unknown program fails closed to the read-only cache program.
    this.program = isProgram(o.program) ? o.program : 'tw';
    const cap = o.liveCapacity;
    this.liveCapacity = typeof cap === 'number' && Number.isInteger(cap) && cap > 0 && cap <= 4096 ? cap : 64;
    const ret: Partial<Record<LongKind, { ttlMs: number }>> = {};
    for (const [k, v] of Object.entries(o.retention ?? {})) {
      const ttl = (v as { ttlMs?: unknown } | undefined)?.ttlMs;
      if (isLongKind(k) && typeof ttl === 'number' && Number.isFinite(ttl) && ttl >= 0) ret[k] = { ttlMs: ttl };
    }
    this.retention = ret;
    if (o.sink && typeof o.sink.append === 'function') this.sink = o.sink;
    const g = o.syncGate;
    if (g && typeof g.nowMs === 'function' && typeof g.budgetMs === 'number' && Number.isFinite(g.budgetMs) && g.budgetMs >= 0) {
      this.syncGate = { nowMs: g.nowMs, budgetMs: g.budgetMs };
    }
  }

  get storageKey(): string | null { return storageKeyFor(this.program); }
  get readOnly(): boolean { return READ_ONLY_PROGRAMS.includes(this.program); }

  // ---------- live (hot, volatile, ≤N) ----------

  setCursor(cursor: unknown): Result<string> {
    if (this.readOnly) return fail('read_only_program');
    if (typeof cursor !== 'string' || cursor.length > 1024) return fail('cursor_invalid');
    this.cursor = cursor;
    return { ok: true, value: cursor };
  }

  pushOp(opId: unknown): Result<number> {
    if (this.readOnly) return fail('read_only_program');
    if (!isId(opId)) return fail('op_id_invalid');
    this.recentOps.push(opId);
    if (this.recentOps.length > this.liveCapacity) this.recentOps.splice(0, this.recentOps.length - this.liveCapacity);
    return { ok: true, value: this.recentOps.length };
  }

  live(): { cursor: string; recentOps: string[] } {
    return { cursor: this.cursor, recentOps: this.recentOps.slice() };
  }

  /** Drop live memory (crash / soft reset). Long memory and history are untouched. */
  clearLive(): void { this.cursor = ''; this.recentOps = []; }

  // ---------- long (cold, durable, versioned) ----------

  put<K extends LongKind>(kind: K, value: LongValue<K>, provenance: Provenance): Result<WriteOutcome>;
  put(kind: unknown, value: unknown, provenance: unknown): Result<WriteOutcome>;
  put(kind: unknown, value: unknown, provenance: unknown): Result<WriteOutcome> {
    try {
      if (this.readOnly) return fail('read_only_program');
      const v = validateLongValue(kind, value);
      if (!v.ok) return fail(v.reason);
      const p = this.checkProvenance(provenance);
      if (!p.ok) return p;
      const id = (v.value as Record<string, Json>).id as string;
      return this.commit({ type: 'put', program: this.program, kind: kind as LongKind, id, provenance: p.value, value: v.value });
    } catch {
      return fail('internal_error');
    }
  }

  delete(kind: unknown, id: unknown, provenance: unknown, reason: DeleteReason = 'user'): Result<WriteOutcome> {
    try {
      if (this.readOnly) return fail('read_only_program');
      if (!isLongKind(kind)) return fail('unknown_kind');
      if (!isId(id)) return fail('value_id_invalid');
      if (reason !== 'user' && reason !== 'retention') return fail('delete_reason_invalid');
      const cur = this.records.get(`${kind}:${id}`);
      if (!cur || cur.deleted) return fail('not_found');
      const p = this.checkProvenance(provenance);
      if (!p.ok) return p;
      return this.commit({ type: 'delete', program: this.program, kind, id, provenance: p.value, reason });
    } catch {
      return fail('internal_error');
    }
  }

  /** Apply retention: delete every record whose age (nowMs - provenance.atMs) >= ttlMs. */
  sweep(nowMs: unknown): Result<string[]> {
    if (this.readOnly) return fail('read_only_program');
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || nowMs < 0) return fail('now_invalid');
    const removed: string[] = [];
    for (const key of [...this.records.keys()].sort()) {
      const r = this.records.get(key)!;
      const rule = this.retention[r.kind];
      if (r.deleted || !rule || nowMs - r.provenance.atMs < rule.ttlMs) continue;
      const res = this.delete(r.kind, r.id, { actorId: 'memory-bank', source: 'retention', atMs: nowMs }, 'retention');
      if (!res.ok) return fail(res.reason);
      if (res.value.applied) removed.push(key);
    }
    return { ok: true, value: removed };
  }

  get<K extends LongKind>(kind: K, id: string): LongValue<K> | null;
  get(kind: unknown, id: unknown): unknown;
  get(kind: unknown, id: unknown): unknown {
    if (!isLongKind(kind) || !isId(id)) return null;
    const r = this.records.get(`${kind}:${id}`);
    return r && !r.deleted ? copy(r.value) : null;
  }

  /** Record with provenance (including tombstones), or null. */
  getRecord(kind: unknown, id: unknown): StoredRecord | null {
    if (!isLongKind(kind) || !isId(id)) return null;
    const r = this.records.get(`${kind}:${id}`);
    return r ? copy(r) : null;
  }

  list<K extends LongKind>(kind: K): LongValue<K>[];
  list(kind: unknown): unknown[];
  list(kind: unknown): unknown[] {
    if (!isLongKind(kind)) return [];
    const out = [...this.records.values()].filter((r) => r.kind === kind && !r.deleted)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((r) => copy(r.value));
    if (kind === 'project') {
      (out as ProjectRef[]).sort((a, b) => b.openedAt - a.openedAt || (a.id < b.id ? -1 : 1));
    }
    return out;
  }

  history(): HistoryEntry[] { return copy(this.log); }

  /** Chain integrity plus a replay cross-check of the in-memory state. */
  verify(): VerifyResult {
    const chain = verifyChain(this.log, this.program);
    if (!chain.ok) return chain;
    const rebuilt = MemoryBank.replay(this.log, { program: this.program });
    if (!rebuilt.ok) return { ok: false, badSeq: this.log.length, reason: rebuilt.reason };
    if (rebuilt.value.stateDigest() !== this.stateDigest()) {
      return { ok: false, badSeq: this.log.length, reason: 'state_diverges_from_history' };
    }
    return chain;
  }

  /** Digest of the long state (records incl. tombstones), independent of arrival order and seq. */
  stateDigest(): string {
    const rows = [...this.records.keys()].sort().map((k) => ({ ...this.records.get(k)!, seq: undefined }));
    return digestOf(rows) ?? '';
  }

  toV1(): MemoryBankV1 {
    let latest = 0;
    for (const e of this.log) latest = Math.max(latest, e.op.provenance.atMs);
    return {
      program: this.program,
      schema: MEMORY_SCHEMA,
      live: this.live(),
      bank: {
        projects: this.list('project'),
        soundbanks: this.list('soundbank').map((s) => s.id),
        media: this.list('media'),
        updatedAt: new Date(Math.min(latest, 8.64e15)).toISOString(),
      },
    };
  }

  /**
   * Rebuild a bank from history (restore / crash recovery). Fails closed on any
   * integrity or program mismatch. Live memory starts empty. The sink is not
   * re-written during replay.
   */
  static replay(entries: unknown, opts: MemoryBankOptions): Result<MemoryBank> {
    try {
      const bank = new MemoryBank(opts);
      if (!isProgram((opts as Partial<MemoryBankOptions> | null)?.program)) return fail('program_invalid');
      const chain = verifyChain(entries, bank.program);
      if (!chain.ok) return fail(`integrity:${chain.reason}@${chain.badSeq}`);
      for (const e of toCanonical(entries) as unknown as HistoryEntry[]) {
        bank.log.push(e);
        bank.apply(e.op, e.seq);
      }
      return { ok: true, value: bank };
    } catch {
      return fail('internal_error');
    }
  }

  // ---------- internals ----------

  private checkProvenance(input: unknown): Result<Provenance> {
    const p = validateProvenance(input);
    if (!p.ok) return p;
    if (this.syncGate) {
      let now: number;
      try { now = this.syncGate.nowMs(); } catch { return fail('sync_clock_unavailable'); }
      if (typeof now !== 'number' || !Number.isFinite(now)) return fail('sync_clock_unavailable');
      if (p.value.atMs > now + this.syncGate.budgetMs) return fail('outside_sync_budget');
    }
    return p;
  }

  private commit(op: HistoryOp): Result<WriteOutcome> {
    const cur = this.records.get(`${op.kind}:${op.id}`);
    const digest = digestOf(op);
    if (digest === null) return fail('op_not_canonical');
    if (cur && cur.opDigest === digest) return { ok: true, value: { seq: cur.seq, applied: false } };
    const entry = chainEntry(this.log[this.log.length - 1] ?? null, op);
    if (!entry) return fail('op_invalid');
    if (this.sink) {
      try { this.sink.append(copy(entry)); } catch { return fail('sink_rejected'); }
    }
    this.log.push(entry);
    return { ok: true, value: { seq: entry.seq, applied: this.apply(entry.op, entry.seq) } };
  }

  /** LWW reducer shared by live writes and replay. Returns whether the op won. */
  private apply(op: HistoryOp, seq: number): boolean {
    const key = `${op.kind}:${op.id}`;
    const digest = digestOf(op) ?? '';
    const del = op.type === 'delete';
    const cur = this.records.get(key);
    if (cur && compare({ prov: op.provenance, del, digest }, cur) <= 0) return false;
    this.records.set(key, {
      kind: op.kind, id: op.id, value: del ? null : copy((op as { value: Json }).value), deleted: del,
      provenance: copy(op.provenance), seq, opDigest: digest,
    });
    return true;
  }
}
