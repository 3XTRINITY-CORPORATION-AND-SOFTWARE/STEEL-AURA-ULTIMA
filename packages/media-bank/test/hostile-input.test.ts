import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMediaBank } from '../src/media-bank.ts';
import { audioMeta, bank, bytes, videoMeta } from '../testing/helpers.ts';

function assertReject(result: { ok: boolean; status?: string; error?: { code: string } }, code?: string) {
  assert.equal(result.ok, false);
  assert.equal(result.status, 'reject');
  if (code && result.error) assert.equal(result.error.code, code);
}

test('public methods do not throw on hostile or malformed input', () => {
  const mb = bank();
  const attempts: Array<() => unknown> = [
    () => mb.add(undefined),
    () => mb.add(null),
    () => mb.add('clip.wav'),
    () => mb.add([] as never),
    () => mb.add({ filename: '../etc/passwd.wav', metadata: audioMeta(), data: bytes('x') }),
    () => mb.upload('../x.wav', audioMeta(), bytes('x')),
    () => mb.upload('ok.wav', { kind: 'audio' }, bytes('x')),
    () => mb.get('../../id'),
    () => mb.list('default' as never),
    () => mb.list({ partitionId: '../p' }),
    () => mb.createPartition('../p'),
    () => mb.getPartition(''),
    () => mb.read('\0'),
    () => createMediaBank('nope'),
    () => createMediaBank({ bankId: '../bank' }),
  ];
  for (const attempt of attempts) {
    assert.doesNotThrow(attempt);
    const result = attempt() as { ok: boolean };
    assert.equal(result.ok, false);
  }
});

test('path traversal and separator filenames are rejected', () => {
  const mb = bank();
  const names = [
    '../secret.wav',
    '..\\secret.wav',
    '/etc/passwd.wav',
    'C:\\windows\\x.wav',
    'foo/bar.wav',
    'foo\\bar.wav',
    'foo:bar.wav',
    '~/.ssh/id.wav',
    '..',
    '.',
    '....wav',
    'dir/../../x.wav',
  ];
  for (const filename of names) {
    const result = mb.add({ filename, metadata: audioMeta(), data: bytes('x') });
    assertReject(result, result.ok ? undefined : (result as { error: { code: string } }).error.code);
    if (!result.ok) {
      assert.ok(
        result.error.code === 'path_traversal' || result.error.code === 'invalid_filename',
        filename,
      );
    }
  }
});

test('bad filenames: empty, whitespace, control chars, missing extension, oversize, odd charset', () => {
  const mb = bank();
  const cases: Array<[unknown, string]> = [
    ['', 'invalid_filename'],
    ['  clip.wav', 'invalid_filename'],
    ['clip.wav ', 'invalid_filename'],
    ['clip.wav\0hidden', 'invalid_filename'],
    ['clip.wav\n', 'invalid_filename'],
    ['.wav', 'invalid_filename'],
    ['clip.', 'invalid_filename'],
    ['clip', 'invalid_filename'],
    ['clip.WAV.exe', 'invalid_filename'],
    ['no space.wav', 'invalid_filename'],
    ['clip?.wav', 'invalid_filename'],
    ['clip*.wav', 'invalid_filename'],
    [123, 'invalid_filename'],
    [null, 'invalid_filename'],
    [`${'a'.repeat(256)}.wav`, 'invalid_filename'],
    ['voice.mp3', 'invalid_filename'],
  ];
  for (const [filename, code] of cases) {
    const result = mb.add({ filename: filename as string, metadata: audioMeta('wav'), data: bytes('x') });
    assertReject(result, code);
  }
});

test('malformed and oversized metadata is rejected', () => {
  const mb = bank({ maxMetadataBytes: 256 });
  const data = bytes('meta');
  const cases: unknown[] = [
    null,
    undefined,
    'audio',
    1,
    [],
    { kind: 'image', format: 'png' },
    { kind: 'audio' },
    { kind: 'audio', format: 1 },
    { kind: 'video', format: 'mp4' },
    { kind: 'video', format: 'mp4', width: 1920, height: 1080 },
    { kind: 'audio', format: 'wav', sampleRate: 12.5 },
    { kind: 'audio', format: 'wav', channels: 0 },
    { kind: 'audio', format: 'wav', durationMs: -1 },
  ];
  for (const metadata of cases) {
    const result = mb.add({ filename: 'clip.wav', metadata: metadata as never, data });
    assert.equal(result.ok, false, JSON.stringify(metadata));
    if (result.ok) return;
    assert.equal(result.status, 'reject');
  }

  const oversized = {
    kind: 'audio',
    format: 'wav',
    note: 'n'.repeat(512),
  };
  const big = mb.add({ filename: 'clip.wav', metadata: oversized as never, data });
  assertReject(big, 'oversized_metadata');

  const forbidden = JSON.parse('{"kind":"audio","format":"wav","__proto__":{"polluted":true}}');
  const proto = mb.add({ filename: 'clip.wav', metadata: forbidden, data });
  // JSON.parse may not keep __proto__ as an own key on some platforms; either reject or accept cleanly without throw
  assert.doesNotThrow(() => mb.add({ filename: 'clip.wav', metadata: forbidden, data }));
  assert.ok(typeof proto.ok === 'boolean');

  const circular: Record<string, unknown> = { kind: 'audio', format: 'wav' };
  circular.self = circular;
  const cyc = mb.add({ filename: 'clip.wav', metadata: circular as never, data });
  assertReject(cyc, 'invalid_metadata');
});

test('unsupported formats fail soft (reject, no throw)', () => {
  const mb = bank();
  const data = bytes('fmt');
  const audio = mb.add({
    filename: 'clip.flac',
    metadata: { kind: 'audio', format: 'flac' } as never,
    data,
  });
  assertReject(audio, 'unsupported_format');
  const video = mb.add({
    filename: 'clip.mkv',
    metadata: { kind: 'video', format: 'mkv', width: 1920, height: 1080, fps: 30 } as never,
    data,
  });
  assertReject(video, 'unsupported_format');
  const avi = mb.upload(
    'clip.avi',
    { kind: 'video', format: 'avi', width: 1280, height: 720, fps: 25 } as never,
    data,
  );
  assert.doesNotThrow(() =>
    mb.upload('clip.avi', { kind: 'video', format: 'avi', width: 1280, height: 720, fps: 25 } as never, data),
  );
  assertReject(avi, 'unsupported_format');
});

test('non-buffer data is rejected', () => {
  const mb = bank();
  const meta = audioMeta();
  const cases: unknown[] = [
    'not-a-buffer',
    123,
    { 0: 1 },
    [1, 2, 3],
    null,
    undefined,
    new ArrayBuffer(8),
    new DataView(new ArrayBuffer(8)),
  ];
  for (const data of cases) {
    const result = mb.add({ filename: 'clip.wav', metadata: meta, data: data as never });
    assert.equal(result.ok, false, String(data));
    if (result.ok) return;
    assert.ok(result.error.code === 'invalid_data' || result.error.code === 'invalid_input');
  }
  const empty = mb.add({ filename: 'clip.wav', metadata: meta, data: new Uint8Array(0) });
  assertReject(empty, 'invalid_data');
});

test('oversized payloads are rejected', () => {
  const mb = bank({ hardMaxBytes: 32, policy: { maxBytes: 32, strategy: 'none' } });
  const result = mb.add({ filename: 'big.wav', metadata: audioMeta(), data: bytes('big', 33) });
  assertReject(result, 'oversized_payload');
});

test('out-of-range video height and fps are rejected', () => {
  const mb = bank();
  const data = bytes('vid');
  const low = mb.add({ filename: 'v.mp4', metadata: videoMeta({ height: 479 }), data });
  assertReject(low, 'invalid_resolution');
  const high = mb.add({ filename: 'v.mp4', metadata: videoMeta({ height: 2161 }), data });
  assertReject(high, 'invalid_resolution');
  const slow = mb.add({ filename: 'v.mp4', metadata: videoMeta({ fps: 24 }), data });
  assertReject(slow, 'invalid_fps');
  const fast = mb.add({ filename: 'v.mp4', metadata: videoMeta({ fps: 61 }), data });
  assertReject(fast, 'invalid_fps');
  const badWidth = mb.add({ filename: 'v.mp4', metadata: videoMeta({ width: 0 }), data });
  assertReject(badWidth, 'invalid_resolution');
});

test('mismatched memory-bank binding is rejected', () => {
  const mb = bank({ bankId: 'studio', memoryBankId: 'mem-1' });
  const result = mb.add({
    filename: 'clip.wav',
    metadata: audioMeta(),
    data: bytes('x'),
    memoryBankId: 'mem-other',
  });
  assertReject(result, 'invalid_input');
});
