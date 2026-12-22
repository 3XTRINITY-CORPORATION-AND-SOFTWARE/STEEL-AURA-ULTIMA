import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  GENESIS_HASH, LiveMemoryRing, LongMemoryBank, MemoryBank, canonicalJson, chainEntry, sha256Hex,
  storageKeyFor, verifyChain, type HistoryEntry, type Provenance,
} from '../src/index.ts';

const at = (atMs: number, actorId = 'alice', source = 'web'): Provenance => ({ actorId, source, atMs });
const project = (id: string, openedAt = 1, name = `Project ${id}`) => ({ id, name, openedAt });
const steel = (extra = {}) => new MemoryBank({ program: 'steel', ...extra });

function mustPut(bank: MemoryBank, kind: string, value: unknown, prov: Provenance) {
  const r = bank.put(kind, value, prov);
  assert.equal(r.ok, true, r.ok ? '' : r.reason);
  return r.ok ? r.value : { seq: -1, applied: false };
}

// ---------- primitives ----------

test('sha256Hex matches node:crypto across block boundaries and UTF-8', () => {
  for (const s of ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'õäöü😀'.repeat(33)]) {
    assert.equal(sha256Hex(s), createHash('sha256').update(s).digest('hex'));
  }
});

test('canonicalJson sorts keys and rejects non-JSON input without throwing', () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null, 'x'], c: undefined }), '{"a":[true,null,"x"],"b":1}');
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const hostile = Object.defineProperty({}, 'x', { enumerable: true, get() { throw new Error('boom'); } });
  for (const bad of [NaN, Infinity, 1n, () => 1, Symbol('s'), new Date(0), new Float32Array(1), cyclic, hostile]) {
    assert.equal(canonicalJson(bad), null);
  }
});

// ---------- append ----------

test('append: accepted writes are hash-chained from genesis with provenance', () => {
  const bank = steel();
  mustPut(bank, 'project', project('p1'), at(10));
  mustPut(bank, 'soundbank', { id: 'sb1', name: 'Curves', samples: { kick: 'k.wav' } }, at(11, 'bob'));
  const h = bank.history();
  assert.equal(h.length, 2);
  assert.equal(h[0].prevHash, GENESIS_HASH);
  assert.equal(h[1].prevHash, h[0].hash);
  assert.deepEqual(h[1].op.provenance, { actorId: 'bob', source: 'web', atMs: 11 });
  assert.deepEqual(bank.getRecord('project', 'p1')?.provenance, at(10));
  assert.deepEqual(bank.verify(), { ok: true, length: 2, headHash: h[1].hash });
});

test('append: history is append-only — returned copies cannot mutate the bank', () => {
  const bank = steel();
  mustPut(bank, 'project', project('p1'), at(1));
  const h = bank.history();
  h[0].op.id = 'evil';
  h.push(h[0]);
  (bank.get('project', 'p1') as { name: string }).name = 'mutated';
  assert.equal(bank.history().length, 1);
  assert.equal(bank.get('project', 'p1')?.name, 'Project p1');
  assert.equal(bank.verify().ok, true);
});

test('append: invalid records and provenance fail closed, never throw, never log', () => {
  const bank = steel();
  const cases: Array<[unknown, unknown, unknown, string]> = [
    ['project', { id: 'p', name: 'x' }, at(1), 'project_openedAt_invalid'],
    ['project', { ...project('p'), extra: 1 }, at(1), 'project_fields_invalid'],
    ['media', { id: 'm', kind: 'flac', pathOrKey: 'a', bankId: 'b' }, at(1), 'media_kind_invalid'],
    ['journal', { id: 'j', projectId: 'p', storageKey: 'k', hopCount: 1.5 }, at(1), 'journal_hopCount_invalid'],
    ['soundbank', { id: 's', name: 'n', samples: { k: 42 } }, at(1), 'soundbank_samples_invalid'],
    ['vector', project('p'), at(1), 'unknown_kind'],
    ['project', null, at(1), 'value_not_object'],
    ['project', project(' padded'), at(1), 'value_id_invalid'],
    ['project', project('p'), { actorId: '', source: 'web', atMs: 1 }, 'provenance_actor_invalid'],
    ['project', project('p'), { actorId: 'a', source: 'web', atMs: -1 }, 'provenance_time_invalid'],
    ['project', project('p'), { actorId: 'a', source: 'web', atMs: 1, role: 'admin' }, 'provenance_unknown_field'],
    ['project', project('p'), undefined, 'provenance_not_object'],
  ];
  for (const [kind, value, prov, reason] of cases) {
    assert.deepEqual(bank.put(kind, value, prov), { ok: false, reason }, reason);
  }
  assert.equal(bank.history().length, 0);
});

test('append: a refusing sink aborts the write (fail closed); an accepting sink mirrors the chain', () => {
  const mirrored: HistoryEntry[] = [];
  const ok = steel({ sink: { append: (e: HistoryEntry) => mirrored.push(e) } });
  mustPut(ok, 'project', project('p1'), at(1));
  mustPut(ok, 'project', project('p2'), at(2));
  assert.deepEqual(mirrored, ok.history());
  assert.equal(verifyChain(mirrored, 'steel').ok, true);

  const refusing = steel({ sink: { append: () => { throw new Error('quota'); } } });
  assert.deepEqual(refusing.put('project', project('p1'), at(1)), { ok: false, reason: 'sink_rejected' });
  assert.equal(refusing.get('project', 'p1'), null);
  assert.equal(refusing.history().length, 0);
});

// ---------- replay ----------

test('replay: rebuilding from history yields identical long state and V1 bank', () => {
  const bank = steel();
  mustPut(bank, 'project', project('p1', 5), at(1));
  mustPut(bank, 'media', { id: 'm1', kind: 'wav', pathOrKey: 'banks/a/kick.wav', bankId: 'a' }, at(2));
  mustPut(bank, 'project', project('p1', 9, 'Renamed'), at(3));
  mustPut(bank, 'journal', { id: 'j1', projectId: 'p1', storageKey: 'aura/j1', hopCount: 1000 }, at(4));
  assert.equal(bank.delete('media', 'm1', at(5)).ok, true);
  const r = MemoryBank.replay(bank.history(), { program: 'steel' });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.value.stateDigest(), bank.stateDigest());
  assert.deepEqual(r.value.toV1().bank, bank.toV1().bank);
  assert.deepEqual(r.value.history(), bank.history());
  assert.equal(r.value.get('project', 'p1')?.name, 'Renamed');
  assert.equal(r.value.get('media', 'm1'), null);
});

test('replay: deterministic — same ops produce byte-identical history and state', () => {
  const build = () => {
    const b = steel();
    mustPut(b, 'project', project('p1'), at(1));
    mustPut(b, 'soundbank', { id: 's', name: 'S', samples: {} }, at(2, 'zed'));
    return b;
  };
  const a = build(), b = build();
  assert.equal(JSON.stringify(a.history()), JSON.stringify(b.history()));
  assert.equal(a.stateDigest(), b.stateDigest());
});

test('replay: refuses foreign-program history and invalid options', () => {
  const aura = new MemoryBank({ program: 'aura' });
  mustPut(aura, 'project', project('p1'), at(1));
  const r = MemoryBank.replay(aura.history(), { program: 'steel' });
  assert.deepEqual(r, { ok: false, reason: 'integrity:program_mismatch@0' });
  assert.deepEqual(MemoryBank.replay([], { program: 'nope' } as never), { ok: false, reason: 'program_invalid' });
  assert.deepEqual(MemoryBank.replay('x', { program: 'steel' }), { ok: false, reason: 'integrity:history_not_array@0' });
});

// ---------- conflict ----------

test('conflict: "last-write-wins" — later atMs wins regardless of arrival order', () => {
  const bank = steel();
  mustPut(bank, 'project', project('p1', 1, 'new'), at(200, 'alice'));
  const late = mustPut(bank, 'project', project('p1', 1, 'old'), at(100, 'bob'));
  assert.equal(late.applied, false);
  assert.equal(bank.get('project', 'p1')?.name, 'new');
  assert.equal(bank.history().length, 2, 'losing write is still recorded for provenance');
});

test('conflict: equal timestamps break deterministically (delete > actorId > digest), order-independent', () => {
  const ops: Array<[unknown, Provenance]> = [
    [project('p1', 1, 'from-amy'), at(50, 'amy')],
    [project('p1', 1, 'from-zoe'), at(50, 'zoe')],
    [project('p1', 1, 'zoe-other'), at(50, 'zoe')],
  ];
  const winners = new Set<string>();
  const digests = new Set<string>();
  for (const order of [[0, 1, 2], [2, 1, 0], [1, 0, 2], [2, 0, 1]]) {
    const b = steel();
    for (const i of order) mustPut(b, 'project', ops[i][0], ops[i][1]);
    winners.add(b.get('project', 'p1')!.name);
    digests.add(b.stateDigest());
  }
  assert.equal(winners.size, 1);
  assert.equal(digests.size, 1);
  assert.match([...winners][0], /^zoe/);

  const b = steel();
  mustPut(b, 'project', project('p1'), at(70, 'zz-top'));
  assert.equal(b.delete('project', 'p1', at(70, 'aa'))?.ok, true);
  assert.equal(b.get('project', 'p1'), null, 'delete wins a same-timestamp tie');
});

test('conflict: re-sending the current winning write is idempotent (not re-logged)', () => {
  const bank = steel();
  const first = mustPut(bank, 'project', project('p1'), at(1));
  const again = mustPut(bank, 'project', project('p1'), at(1));
  assert.deepEqual(again, { seq: first.seq, applied: false });
  assert.equal(bank.history().length, 1);
});

test('conflict: "last-write-wins with sync-budget gate" — writes stamped beyond now+budget are rejected', () => {
  let now = 1000;
  const bank = steel({ syncGate: { nowMs: () => now, budgetMs: 0.2 } });
  assert.equal(bank.put('project', project('p1'), at(1000.2)).ok, true);
  assert.deepEqual(bank.put('project', project('p1', 1, 'skewed'), at(1000.3)), { ok: false, reason: 'outside_sync_budget' });
  now = 2000;
  assert.equal(bank.put('project', project('p1', 1, 'skewed'), at(1000.3)).ok, true);
  const broken = steel({ syncGate: { nowMs: () => { throw new Error('x'); }, budgetMs: 0 } });
  assert.deepEqual(broken.put('project', project('p1'), at(1)), { ok: false, reason: 'sync_clock_unavailable' });
});

// ---------- retention / delete ----------

test('delete: tombstones hide the record, keep provenance, and block older late writes', () => {
  const bank = steel();
  mustPut(bank, 'project', project('p1'), at(10));
  assert.equal(bank.delete('project', 'p1', at(20, 'bob')).ok, true);
  assert.equal(bank.get('project', 'p1'), null);
  assert.deepEqual(bank.list('project'), []);
  const rec = bank.getRecord('project', 'p1');
  assert.equal(rec?.deleted, true);
  assert.equal(rec?.provenance.actorId, 'bob');
  assert.equal(mustPut(bank, 'project', project('p1'), at(15)).applied, false);
  assert.equal(bank.get('project', 'p1'), null);
  assert.equal(mustPut(bank, 'project', project('p1', 2, 'revived'), at(30)).applied, true);
  assert.equal(bank.get('project', 'p1')?.name, 'revived');
});

test('delete: missing or invalid targets fail closed without logging', () => {
  const bank = steel();
  assert.deepEqual(bank.delete('project', 'ghost', at(1)), { ok: false, reason: 'not_found' });
  assert.deepEqual(bank.delete('nope', 'x', at(1)), { ok: false, reason: 'unknown_kind' });
  assert.deepEqual(bank.delete('project', '', at(1)), { ok: false, reason: 'value_id_invalid' });
  mustPut(bank, 'project', project('p1'), at(1));
  assert.deepEqual(bank.delete('project', 'p1', at(2), 'purge' as never), { ok: false, reason: 'delete_reason_invalid' });
  assert.equal(bank.history().length, 1);
});

test('retention: sweep deletes only expired records of kinds with a ttl, recorded in history', () => {
  const bank = steel({ retention: { media: { ttlMs: 100 }, bogus: { ttlMs: 1 } } as never });
  mustPut(bank, 'media', { id: 'old', kind: 'mp3', pathOrKey: 'a.mp3', bankId: 'b' }, at(0));
  mustPut(bank, 'media', { id: 'new', kind: 'mp4', pathOrKey: 'b.mp4', bankId: 'b' }, at(60));
  mustPut(bank, 'project', project('p1'), at(0));
  assert.deepEqual(bank.sweep(100), { ok: true, value: ['media:old'] });
  assert.deepEqual(bank.list('media').map((m) => m.id), ['new']);
  assert.equal(bank.get('project', 'p1')?.id, 'p1');
  const last = bank.history().at(-1)!;
  assert.equal(last.op.type, 'delete');
  assert.deepEqual(last.op.provenance, { actorId: 'memory-bank', source: 'retention', atMs: 100 });
  assert.deepEqual(bank.sweep(100), { ok: true, value: [] });
  assert.deepEqual(bank.sweep(Number.NaN), { ok: false, reason: 'now_invalid' });
  assert.equal(bank.verify().ok, true);
});

// ---------- tamper detection ----------

function sampleHistory(): HistoryEntry[] {
  const bank = steel();
  mustPut(bank, 'project', project('p1'), at(1));
  mustPut(bank, 'project', project('p2'), at(2));
  mustPut(bank, 'media', { id: 'm', kind: 'wav', pathOrKey: 'x.wav', bankId: 'b' }, at(3));
  return bank.history();
}

test('tamper: editing a value, provenance, or hash is detected at the exact entry', () => {
  const edits: Array<[(h: HistoryEntry[]) => void, number, string]> = [
    [(h) => { (h[1].op as unknown as { value: { name: string } }).value.name = 'evil'; }, 1, 'hash_mismatch'],
    [(h) => { h[0].op.provenance.actorId = 'mallory'; }, 0, 'hash_mismatch'],
    [(h) => { h[2].hash = 'f'.repeat(64); }, 2, 'hash_mismatch'],
    [(h) => { h[2].hash = 'zz'; }, 2, 'hash_malformed'],
    [(h) => { h[1].prevHash = GENESIS_HASH; }, 1, 'prev_hash_mismatch'],
    [(h) => { (h[0] as unknown as Record<string, unknown>).extra = 1; }, 0, 'entry_shape_invalid'],
  ];
  for (const [edit, badSeq, reason] of edits) {
    const h = sampleHistory();
    edit(h);
    assert.deepEqual(verifyChain(h), { ok: false, badSeq, reason });
    assert.equal(MemoryBank.replay(h, { program: 'steel' }).ok, false);
  }
});

test('tamper: dropping, reordering, or truncating-from-front entries is detected', () => {
  const dropped = sampleHistory();
  dropped.splice(1, 1);
  assert.deepEqual(verifyChain(dropped), { ok: false, badSeq: 1, reason: 'seq_gap_or_reorder' });
  const swapped = sampleHistory();
  [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
  assert.equal(verifyChain(swapped).ok, false);
  assert.equal(verifyChain(sampleHistory().slice(1)).ok, false);
});

test('tamper: a re-hashed forged entry still breaks the link to its successor', () => {
  const h = sampleHistory();
  const forged = chainEntry(h[0], { ...h[1].op, value: project('p2', 1, 'forged') })!;
  h[1] = forged;
  assert.deepEqual(verifyChain(h), { ok: false, badSeq: 2, reason: 'prev_hash_mismatch' });
});

test('tamper: verify() catches in-memory state diverging from history', () => {
  const bank = steel();
  mustPut(bank, 'project', project('p1'), at(1));
  (bank as unknown as { records: Map<string, { value: { name: string } }> }).records.get('project:p1')!.value.name = 'x';
  assert.deepEqual(bank.verify(), { ok: false, badSeq: 1, reason: 'state_diverges_from_history' });
});

// ---------- live vs long separation ----------

test('live: "hot, volatile, ≤N entries" — recentOps is bounded by liveCapacity', () => {
  const bank = steel({ liveCapacity: 3 });
  for (const op of ['o1', 'o2', 'o3', 'o4', 'o5']) assert.equal(bank.pushOp(op).ok, true);
  assert.deepEqual(bank.live().recentOps, ['o3', 'o4', 'o5']);
  assert.deepEqual(bank.pushOp(''), { ok: false, reason: 'op_id_invalid' });
  assert.deepEqual(bank.setCursor(42), { ok: false, reason: 'cursor_invalid' });
  assert.equal(new MemoryBank({ program: 'steel', liveCapacity: -1 }).liveCapacity, 64);
});

test('live: "lost OK on crash" — live writes never reach history or sink; replay restores long only', () => {
  const sunk: HistoryEntry[] = [];
  const bank = steel({ sink: { append: (e: HistoryEntry) => sunk.push(e) } });
  bank.setCursor('bar:12');
  bank.pushOp('op-1');
  mustPut(bank, 'project', project('p1'), at(1));
  assert.equal(bank.history().length, 1);
  assert.equal(sunk.length, 1);
  const restored = MemoryBank.replay(sunk, { program: 'steel' });
  assert.equal(restored.ok, true);
  if (!restored.ok) return;
  assert.deepEqual(restored.value.live(), { cursor: '', recentOps: [] });
  assert.equal(restored.value.get('project', 'p1')?.id, 'p1');
  bank.clearLive();
  assert.deepEqual(bank.live(), { cursor: '', recentOps: [] });
  assert.equal(bank.get('project', 'p1')?.id, 'p1');
});

test('long: "bank: cold, durable, versioned" — every long write gets a monotonically increasing seq', () => {
  const bank = steel();
  const seqs = [
    mustPut(bank, 'project', project('p1'), at(1)).seq,
    mustPut(bank, 'project', project('p1', 2), at(2)).seq,
    mustPut(bank, 'soundbank', { id: 's', name: 'S', samples: {} }, at(3)).seq,
  ];
  assert.deepEqual(seqs, [0, 1, 2]);
  assert.equal(bank.getRecord('project', 'p1')?.seq, 1);
});

// ---------- contract invariants (NORTH-STAR §1, contracts/MEMORY.md) ----------

test('invariant: "program: steel | aura | tw — tw read-only deep-link cache only"', () => {
  const tw = new MemoryBank({ program: 'tw' });
  assert.deepEqual(tw.put('project', project('p1'), at(1)), { ok: false, reason: 'read_only_program' });
  assert.deepEqual(tw.setCursor('x'), { ok: false, reason: 'read_only_program' });
  assert.deepEqual(tw.pushOp('x'), { ok: false, reason: 'read_only_program' });
  assert.deepEqual(tw.sweep(1), { ok: false, reason: 'read_only_program' });
  const unknown = new MemoryBank({ program: 'hacker' } as never);
  assert.equal(unknown.program, 'tw', 'unknown program fails closed to read-only');
  // tw may only be hydrated from an existing chain (deep-link cache).
  const entry = chainEntry(null, { type: 'put', program: 'tw', kind: 'project', id: 'p1', provenance: at(1), value: project('p1') })!;
  const cache = MemoryBank.replay([entry], { program: 'tw' });
  assert.equal(cache.ok && cache.value.get('project', 'p1')?.id, 'p1');
});

test('invariant: "Per-program keys: STEEL ultima-steel-memory-v1, AURA ultima-aura-memory-v1"', () => {
  assert.equal(storageKeyFor('steel'), 'ultima-steel-memory-v1');
  assert.equal(storageKeyFor('aura'), 'ultima-aura-memory-v1');
  assert.equal(storageKeyFor('tw'), null);
  assert.equal(steel().storageKey, 'ultima-steel-memory-v1');
});

test('invariant: "MemoryBankV1 { program, schema: 1, live { cursor, recentOps }, bank { projects, soundbanks, media, updatedAt: iso8601 } }"', () => {
  const bank = new MemoryBank({ program: 'aura' });
  assert.deepEqual(bank.toV1(), {
    program: 'aura', schema: 1, live: { cursor: '', recentOps: [] },
    bank: { projects: [], soundbanks: [], media: [], updatedAt: '1970-01-01T00:00:00.000Z' },
  });
  bank.setCursor('c');
  bank.pushOp('op');
  mustPut(bank, 'soundbank', { id: 'curves', name: 'Curves', samples: {} }, at(Date.UTC(2026, 10, 29)));
  mustPut(bank, 'media', { id: 'v', kind: 'mp4', pathOrKey: 'v.mp4', bankId: 'b' }, at(5));
  const v1 = bank.toV1();
  assert.deepEqual(Object.keys(v1), ['program', 'schema', 'live', 'bank']);
  assert.deepEqual(v1.bank.soundbanks, ['curves']);
  assert.equal(v1.bank.media[0].id, 'v');
  assert.equal(v1.bank.updatedAt, '2026-11-29T00:00:00.000Z');
  assert.deepEqual(v1.live, { cursor: 'c', recentOps: ['op'] });
});

test('invariant: "Per project + global: soundbanks, previous projects (open list), media bank refs (wav/mp3/mp4), AURA frequency pattern journals"', () => {
  const bank = steel();
  mustPut(bank, 'project', project('a', 100), at(1));
  mustPut(bank, 'project', project('b', 300), at(1));
  mustPut(bank, 'project', project('c', 200), at(1));
  assert.deepEqual(bank.list('project').map((p) => p.id), ['b', 'c', 'a'], 'open list = most recently opened first');
  for (const kind of ['wav', 'mp3', 'mp4']) {
    assert.equal(bank.put('media', { id: kind, kind, pathOrKey: `x.${kind}`, bankId: 'b' }, at(1)).ok, true);
  }
  assert.equal(bank.put('journal', { id: 'j', projectId: 'a', storageKey: 'aura/j', hopCount: 0 }, at(1)).ok, true);
  assert.equal(bank.put('soundbank', { id: 's', name: 'S', samples: { kick: 'kick.wav' } }, at(1)).ok, true);
  assert.equal(bank.list('journal').length, 1);
});

test('invariant: "In-session ring … Survives soft reloads" — existing LiveMemoryRing still bounds and restores', async () => {
  let saved: unknown = null;
  const ring = new LiveMemoryRing({ capacity: 2, persist: { save: (s) => { saved = s; }, load: () => saved as never } });
  ring.setPlayhead(-5);
  for (let i = 0; i < 3; i++) ring.pushPing({ rttMs: i, atMs: i });
  assert.equal(ring.getPlayhead(), 0);
  assert.equal(ring.snapshot().pingSamples.length, 2);
  await ring.persistNow();
  const reloaded = new LiveMemoryRing({ capacity: 2, persist: { load: () => saved as never } });
  assert.equal(await reloaded.restore(), true);
  assert.deepEqual(reloaded.snapshot().pingSamples.map((p) => p.rttMs), [1, 2]);
  const long = new LongMemoryBank();
  long.upsertProject({ id: 'p', name: 'P', openedAt: 1 });
  assert.equal(long.listProjects().length, 1);
});
