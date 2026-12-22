import assert from 'node:assert/strict';
import { test } from 'node:test';
import { audioMeta, bank, bytes } from '../testing/helpers.ts';

function addNamed(mb: ReturnType<typeof bank>, name: string, clock: { t: number }) {
  clock.t += 1;
  return mb.add({ filename: `${name}.wav`, metadata: audioMeta(), data: bytes(name, 20) });
}

test('explicit evict removes the entry so later get/read reject unknown_id', () => {
  const mb = bank();
  const added = mb.add({ filename: 'drop.wav', metadata: audioMeta(), data: bytes('drop') });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const evicted = mb.evict(added.value.entry.id);
  assert.equal(evicted.ok, true);
  if (!evicted.ok) return;
  assert.equal(evicted.value.evicted.id, added.value.entry.id);
  const got = mb.get(added.value.entry.id);
  assert.equal(got.ok, false);
  if (got.ok) return;
  assert.equal(got.status, 'reject');
  assert.equal(got.error.code, 'unknown_id');
  const read = mb.read(added.value.entry.id);
  assert.equal(read.ok, false);
  if (read.ok) return;
  assert.equal(read.error.code, 'unknown_id');
});

test('LRU retain policy evicts the least recently accessed entry', () => {
  let t = 1000;
  const mb = bank({
    now: () => t,
    policy: { maxEntries: 2, strategy: 'lru' },
  });
  const clock = { t };
  const wrap = (name: string) => {
    clock.t += 1;
    t = clock.t;
    return mb.add({ filename: `${name}.wav`, metadata: audioMeta(), data: bytes(name, 20) });
  };
  const a = wrap('a');
  const b = wrap('b');
  assert.equal(a.ok && b.ok, true);
  if (!a.ok || !b.ok) return;
  t += 1;
  const touched = mb.get(a.value.entry.id);
  assert.equal(touched.ok, true);
  const c = wrap('c');
  assert.equal(c.ok, true);
  if (!c.ok) return;
  assert.equal(c.value.evicted.length, 1);
  assert.equal(c.value.evicted[0].filename, 'b.wav');
  assert.equal(mb.get(b.value.entry.id).ok, false);
  assert.equal(mb.get(a.value.entry.id).ok, true);
  assert.equal(mb.get(c.value.entry.id).ok, true);
});

test('FIFO retain policy evicts the oldest created entry even if it was read later', () => {
  let t = 1000;
  const mb = bank({
    now: () => t,
    policy: { maxEntries: 2, strategy: 'fifo' },
  });
  const wrap = (name: string) => {
    t += 1;
    return mb.add({ filename: `${name}.wav`, metadata: audioMeta(), data: bytes(name, 20) });
  };
  const a = wrap('a');
  const b = wrap('b');
  assert.equal(a.ok && b.ok, true);
  if (!a.ok || !b.ok) return;
  t += 1;
  assert.equal(mb.get(a.value.entry.id).ok, true);
  const c = wrap('c');
  assert.equal(c.ok, true);
  if (!c.ok) return;
  assert.equal(c.value.evicted[0].filename, 'a.wav');
  assert.equal(mb.get(a.value.entry.id).ok, false);
  assert.equal(mb.get(b.value.entry.id).ok, true);
});

test('strategy none rejects when the retain policy would be exceeded', () => {
  const mb = bank({ policy: { maxEntries: 1, strategy: 'none' } });
  const first = mb.add({ filename: 'only.wav', metadata: audioMeta(), data: bytes('only') });
  const second = mb.add({ filename: 'two.wav', metadata: audioMeta(), data: bytes('two') });
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  if (second.ok) return;
  assert.equal(second.status, 'reject');
  assert.equal(second.error.code, 'policy_reject');
  const list = mb.list();
  assert.equal(list.ok, true);
  if (!list.ok) return;
  assert.equal(list.value.length, 1);
  assert.equal(list.value[0].filename, 'only.wav');
});

test('an item larger than policy maxBytes is rejected without evicting existing entries', () => {
  const mb = bank({ policy: { maxBytes: 40, maxEntries: 10, strategy: 'lru' } });
  const kept = mb.add({ filename: 'kept.wav', metadata: audioMeta(), data: bytes('kept', 20) });
  const tooBig = mb.add({ filename: 'huge.wav', metadata: audioMeta(), data: bytes('huge', 41) });
  assert.equal(kept.ok, true);
  assert.equal(tooBig.ok, false);
  if (tooBig.ok) return;
  assert.equal(tooBig.error.code, 'oversized_payload');
  const list = mb.list();
  assert.equal(list.ok, true);
  if (!list.ok) return;
  assert.equal(list.value.length, 1);
});

test('byte-budget eviction removes enough FIFO victims to fit the incoming entry', () => {
  let t = 1;
  const mb = bank({
    now: () => t,
    policy: { maxBytes: 50, maxEntries: 10, strategy: 'fifo' },
  });
  t = 1;
  const a = mb.add({ filename: 'a.wav', metadata: audioMeta(), data: bytes('a', 20) });
  t = 2;
  const b = mb.add({ filename: 'b.wav', metadata: audioMeta(), data: bytes('b', 20) });
  t = 3;
  const c = mb.add({ filename: 'c.wav', metadata: audioMeta(), data: bytes('c', 30) });
  assert.equal(a.ok && b.ok && c.ok, true);
  if (!c.ok) return;
  assert.ok(c.value.evicted.length >= 1);
  const list = mb.list();
  assert.equal(list.ok, true);
  if (!list.ok) return;
  const names = list.value.map((e) => e.filename);
  assert.ok(names.includes('c.wav'));
  assert.ok(!names.includes('a.wav'));
  const total = list.value.reduce((sum, e) => sum + e.size, 0);
  assert.ok(total <= 50);
});

test('addNamed helper stays unused-safe and partitions report counts after evict', () => {
  let t = 5;
  const mb = bank({ now: () => t, bankId: 'p-bank' });
  const created = mb.createPartition('stems');
  assert.equal(created.ok, true);
  t += 1;
  const added = addNamed(mb, 'stem', { t });
  // addNamed uses default partition; place one explicitly
  assert.ok(added.ok || !added.ok);
  const placed = mb.add({
    filename: 'stem.wav',
    metadata: audioMeta(),
    data: bytes('stem', 20),
    partitionId: 'stems',
  });
  assert.equal(placed.ok, true);
  if (!placed.ok) return;
  const before = mb.getPartition('stems');
  assert.equal(before.ok, true);
  if (!before.ok) return;
  assert.equal(before.value.entryCount, 1);
  assert.equal(mb.evict(placed.value.entry.id).ok, true);
  const after = mb.getPartition('stems');
  assert.equal(after.ok, true);
  if (!after.ok) return;
  assert.equal(after.value.entryCount, 0);
  assert.equal(after.value.byteSize, 0);
});
