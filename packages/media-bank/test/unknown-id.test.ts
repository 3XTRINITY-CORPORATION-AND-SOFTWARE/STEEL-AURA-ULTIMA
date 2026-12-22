import assert from 'node:assert/strict';
import { test } from 'node:test';
import { audioMeta, bank, bytes } from '../testing/helpers.ts';

test('get, read, verify, and evict reject an unknown id', () => {
  const mb = bank();
  for (const method of ['get', 'read', 'verify', 'evict'] as const) {
    const result = mb[method]('mb_does_not_exist_0001');
    assert.equal(result.ok, false, method);
    if (result.ok) return;
    assert.equal(result.status, 'reject', method);
    assert.equal(result.error.code, 'unknown_id', method);
  }
});

test('public id methods reject non-string and empty ids without throwing', () => {
  const mb = bank();
  const hostile = [null, undefined, 123, '', {}, [], true, Symbol('x')];
  for (const id of hostile) {
    for (const method of ['get', 'read', 'download', 'verify', 'evict'] as const) {
      assert.doesNotThrow(() => mb[method](id as never));
      const result = mb[method](id as never);
      assert.equal(result.ok, false, `${method} ${String(id)}`);
      if (result.ok) return;
      assert.ok(result.status === 'reject' || result.status === 'fail_closed');
      assert.ok(result.error.code === 'invalid_id' || result.error.code === 'internal');
    }
  }
});

test('path-like ids are rejected as traversal, not probed as paths', () => {
  const mb = bank();
  for (const id of ['../secret', 'a/b', 'a\\b', 'foo..bar', 'id\0x']) {
    const result = mb.get(id);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'path_traversal');
  }
});

test('an evicted id does not reappear in list', () => {
  const mb = bank();
  const added = mb.add({ filename: 'gone.wav', metadata: audioMeta(), data: bytes('gone') });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  assert.equal(mb.evict(added.value.entry.id).ok, true);
  const list = mb.list();
  assert.equal(list.ok, true);
  if (!list.ok) return;
  assert.equal(list.value.find((e) => e.id === added.value.entry.id), undefined);
  const again = mb.evict(added.value.entry.id);
  assert.equal(again.ok, false);
  if (again.ok) return;
  assert.equal(again.error.code, 'unknown_id');
});
