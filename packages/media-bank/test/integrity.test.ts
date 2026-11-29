import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contentKeyFor, sha256Hex } from '../src/digest.ts';
import { audioMeta, bank, bytes, sha256, TamperSink } from '../testing/helpers.ts';

test('catalog sha256 matches an independent digest of the stored bytes', () => {
  const mb = bank();
  const data = bytes('digest-me', 64);
  const added = mb.add({ filename: 'digest-me.wav', metadata: audioMeta(), data });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  assert.equal(added.value.entry.sha256, sha256(data));
  assert.equal(added.value.entry.sha256, sha256Hex(data));
  const verified = mb.verify(added.value.entry.id);
  assert.equal(verified.ok, true);
  if (!verified.ok) return;
  assert.equal(verified.value.matched, true);
  assert.equal(verified.value.digest, added.value.entry.sha256);
});

test('verify-on-read fails closed on a digest mismatch and does not return bytes', () => {
  const sink = new TamperSink();
  const mb = bank({ sink });
  const data = bytes('tamper-target', 32);
  const added = mb.add({ filename: 'target.wav', metadata: audioMeta(), data });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const key = added.value.entry.contentKey;
  assert.equal(key, contentKeyFor(added.value.entry.sha256));
  sink.tamper(key);

  const read = mb.read(added.value.entry.id);
  assert.equal(read.ok, false);
  assert.equal(read.status, 'fail_closed');
  if (read.ok) return;
  assert.equal(read.error.code, 'digest_mismatch');
  assert.equal('data' in read, false);
  assert.equal('value' in read && read.value !== undefined, false);

  const downloaded = mb.download(added.value.entry.id);
  assert.equal(downloaded.ok, false);
  if (downloaded.ok) return;
  assert.equal(downloaded.status, 'fail_closed');
  assert.equal(downloaded.error.code, 'digest_mismatch');

  const verified = mb.verify(added.value.entry.id);
  assert.equal(verified.ok, false);
  if (verified.ok) return;
  assert.equal(verified.status, 'fail_closed');
  assert.equal(verified.error.code, 'digest_mismatch');
});

test('missing bytes fail closed and do not throw', () => {
  const sink = new TamperSink();
  const mb = bank({ sink });
  const added = mb.add({ filename: 'gone.wav', metadata: audioMeta(), data: bytes('gone') });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  sink.delete(added.value.entry.contentKey);
  const read = mb.read(added.value.entry.id);
  assert.equal(read.ok, false);
  if (read.ok) return;
  assert.equal(read.status, 'fail_closed');
  assert.equal(read.error.code, 'missing_bytes');
});

test('same content shares a content key; evicting one entry keeps the other readable', () => {
  const mb = bank();
  const data = bytes('shared');
  const first = mb.add({ filename: 'one.wav', metadata: audioMeta(), data, partitionId: 'a' });
  const second = mb.add({ filename: 'two.wav', metadata: audioMeta(), data, partitionId: 'b' });
  assert.equal(first.ok && second.ok, true);
  if (!first.ok || !second.ok) return;
  assert.equal(first.value.entry.sha256, second.value.entry.sha256);
  assert.equal(first.value.entry.contentKey, second.value.entry.contentKey);
  assert.notEqual(first.value.entry.id, second.value.entry.id);

  const evicted = mb.evict(first.value.entry.id);
  assert.equal(evicted.ok, true);
  const still = mb.read(second.value.entry.id);
  assert.equal(still.ok, true);
  if (!still.ok) return;
  assert.deepEqual(Buffer.from(still.value.data), Buffer.from(data));
});

test('adding the same content over a tampered sink key fails closed', () => {
  const sink = new TamperSink();
  const mb = bank({ sink });
  const data = bytes('collide');
  const first = mb.add({ filename: 'c1.wav', metadata: audioMeta(), data });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  sink.tamper(first.value.entry.contentKey);
  const second = mb.add({ filename: 'c2.wav', metadata: audioMeta(), data });
  assert.equal(second.ok, false);
  if (second.ok) return;
  assert.equal(second.status, 'fail_closed');
  assert.equal(second.error.code, 'digest_mismatch');
});

test('read returns a copy so later sink mutations cannot leak through a prior result', () => {
  const sink = new TamperSink();
  const mb = bank({ sink });
  const data = bytes('copy');
  const added = mb.add({ filename: 'copy.wav', metadata: audioMeta(), data });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const read = mb.read(added.value.entry.id);
  assert.equal(read.ok, true);
  if (!read.ok) return;
  const snapshot = Buffer.from(read.value.data);
  sink.tamper(added.value.entry.contentKey);
  assert.deepEqual(Buffer.from(read.value.data), snapshot);
  const again = mb.read(added.value.entry.id);
  assert.equal(again.ok, false);
});
