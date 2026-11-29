import assert from 'node:assert/strict';
import { test } from 'node:test';
import { audioMeta, bank, bytes, sha256, videoMeta } from '../testing/helpers.ts';

test('add returns a catalog entry with sha256 and bank binding', () => {
  const mb = bank({ bankId: 'studio', memoryBankId: 'mem-1' });
  const data = bytes('clip-a');
  const result = mb.add({ filename: 'clip-a.wav', metadata: audioMeta(), data });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'ok');
  if (!result.ok) return;
  const { entry, evicted } = result.value;
  assert.equal(evicted.length, 0);
  assert.equal(entry.bankId, 'studio');
  assert.equal(entry.memoryBankId, 'mem-1');
  assert.equal(entry.partitionId, 'default');
  assert.equal(entry.filename, 'clip-a.wav');
  assert.equal(entry.metadata.kind, 'audio');
  assert.equal(entry.metadata.format, 'wav');
  assert.equal(entry.size, data.byteLength);
  assert.equal(entry.sha256, sha256(data));
  assert.equal(entry.contentKey, `sha256:${entry.sha256}`);
  assert.equal(typeof entry.id, 'string');
  assert.ok(entry.id.length > 0);
});

test('get returns the catalog entry and does not throw', () => {
  const mb = bank();
  const added = mb.add({ filename: 'tone.mp3', metadata: audioMeta('mp3'), data: bytes('tone') });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const got = mb.get(added.value.entry.id);
  assert.equal(got.ok, true);
  if (!got.ok) return;
  assert.equal(got.value.id, added.value.entry.id);
  assert.equal(got.value.filename, 'tone.mp3');
  assert.equal(got.value.sha256, added.value.entry.sha256);
});

test('list returns entries in created order and can filter by partition', () => {
  const mb = bank();
  const a = mb.add({ filename: 'a.wav', metadata: audioMeta(), data: bytes('a') });
  const b = mb.add({
    filename: 'b.mp4',
    metadata: videoMeta(),
    data: bytes('b'),
    partitionId: 'reels',
  });
  assert.equal(a.ok && b.ok, true);
  const all = mb.list();
  assert.equal(all.ok, true);
  if (!all.ok) return;
  assert.equal(all.value.length, 2);
  assert.deepEqual(all.value.map((e) => e.filename), ['a.wav', 'b.mp4']);

  const defaultPart = mb.list({ partitionId: 'default' });
  assert.equal(defaultPart.ok, true);
  if (!defaultPart.ok) return;
  assert.equal(defaultPart.value.length, 1);
  assert.equal(defaultPart.value[0].filename, 'a.wav');

  const reels = mb.list({ partitionId: 'reels' });
  assert.equal(reels.ok, true);
  if (!reels.ok) return;
  assert.equal(reels.value.length, 1);
  assert.equal(reels.value[0].filename, 'b.mp4');
});

test('upload is an alias of add and download is an alias of read', () => {
  const mb = bank();
  const data = bytes('alias');
  const uploaded = mb.upload('alias.wav', audioMeta(), data);
  assert.equal(uploaded.ok, true);
  if (!uploaded.ok) return;
  const downloaded = mb.download(uploaded.value.entry.id);
  assert.equal(downloaded.ok, true);
  if (!downloaded.ok) return;
  assert.deepEqual(Buffer.from(downloaded.value.data), Buffer.from(data));
  assert.equal(downloaded.value.entry.metadata.format, 'wav');
});

test('createMediaBank and seeded ids are deterministic', async () => {
  const { createMediaBank } = await import('../src/media-bank.ts');
  const first = createMediaBank({ seed: 'same', now: () => 42 });
  const second = createMediaBank({ seed: 'same', now: () => 42 });
  assert.equal(first.ok && second.ok, true);
  if (!first.ok || !second.ok) return;
  const a = first.value.add({ filename: 'd.wav', metadata: audioMeta(), data: bytes('d') });
  const b = second.value.add({ filename: 'd.wav', metadata: audioMeta(), data: bytes('d') });
  assert.equal(a.ok && b.ok, true);
  if (!a.ok || !b.ok) return;
  assert.equal(a.value.entry.id, b.value.entry.id);
  assert.equal(a.value.entry.sha256, b.value.entry.sha256);
});

test('mutating returned entry or data does not change the catalog', () => {
  const mb = bank();
  const data = bytes('immut');
  const added = mb.add({ filename: 'immut.wav', metadata: audioMeta(), data });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  added.value.entry.filename = 'hacked.wav';
  data[0] = 0;
  const got = mb.get(added.value.entry.id);
  assert.equal(got.ok, true);
  if (!got.ok) return;
  assert.equal(got.value.filename, 'immut.wav');
  const read = mb.read(got.value.id);
  assert.equal(read.ok, true);
  if (!read.ok) return;
  assert.equal(read.value.data[0], bytes('immut')[0]);
});

test('list of an unknown partition is rejected, empty bank lists nothing', () => {
  const mb = bank();
  const empty = mb.list();
  assert.equal(empty.ok, true);
  if (!empty.ok) return;
  assert.deepEqual(empty.value, []);
  const missing = mb.list({ partitionId: 'nope' });
  assert.equal(missing.ok, false);
  if (missing.ok) return;
  assert.equal(missing.status, 'reject');
  assert.equal(missing.error.code, 'unknown_partition');
});
