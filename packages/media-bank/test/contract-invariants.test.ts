import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ALLOWED_AUDIO,
  ALLOWED_VIDEO,
  MAX_FPS,
  MAX_HEIGHT,
  MIN_FPS,
  MIN_HEIGHT,
  STANDARD_FPS,
  STANDARD_HEIGHTS,
} from '../src/types.ts';
import { validateAudioConstraints, validateVideoConstraints } from '../src/validate.ts';
import { audioMeta, bank, bytes, videoMeta } from '../testing/helpers.ts';

test('MEDIA.md audio matrix: wav and mp3 upload/download round-trips preserve format and bytes', () => {
  const mb = bank({ memoryBankId: 'memory-7' });
  for (const format of ALLOWED_AUDIO) {
    const data = bytes(`audio-${format}`, 48);
    const added = mb.add({
      filename: `track.${format}`,
      metadata: audioMeta(format, { sampleRate: 48000, channels: 2, durationMs: 1000 }),
      data,
    });
    assert.equal(added.ok, true, format);
    if (!added.ok) return;
    assert.equal(added.value.entry.metadata.format, format);
    assert.equal(added.value.entry.memoryBankId, 'memory-7');
    const read = mb.download(added.value.entry.id);
    assert.equal(read.ok, true, format);
    if (!read.ok) return;
    assert.equal(read.value.entry.metadata.kind, 'audio');
    assert.equal(read.value.entry.metadata.format, format);
    assert.deepEqual(Buffer.from(read.value.data), Buffer.from(data));
  }
});

test('MEDIA.md video matrix: mp4 stays in the declared 480p–4K and 25–60 fps class on round-trip', () => {
  const mb = bank();
  const classes: Array<{ height: number; fps: number; width: number }> = [
    { height: 480, fps: 25, width: 854 },
    { height: 720, fps: 30, width: 1280 },
    { height: 1080, fps: 50, width: 1920 },
    { height: 1440, fps: 60, width: 2560 },
    { height: 2160, fps: 25, width: 3840 },
  ];
  for (const klass of classes) {
    const data = bytes(`vid-${klass.height}-${klass.fps}`, 24);
    const added = mb.upload(
      `clip-${klass.height}.mp4`,
      videoMeta(klass),
      data,
    );
    assert.equal(added.ok, true, JSON.stringify(klass));
    if (!added.ok) return;
    const meta = added.value.entry.metadata;
    assert.equal(meta.kind, 'video');
    if (meta.kind !== 'video') return;
    assert.equal(meta.format, 'mp4');
    assert.equal(meta.height, klass.height);
    assert.equal(meta.fps, klass.fps);
    assert.ok(meta.height >= MIN_HEIGHT && meta.height <= MAX_HEIGHT);
    assert.ok(meta.fps >= MIN_FPS && meta.fps <= MAX_FPS);
    const read = mb.download(added.value.entry.id);
    assert.equal(read.ok, true);
    if (!read.ok) return;
    const back = read.value.entry.metadata;
    assert.equal(back.kind, 'video');
    if (back.kind !== 'video') return;
    assert.equal(back.format, 'mp4');
    assert.equal(back.height, klass.height);
    assert.equal(back.fps, klass.fps);
    assert.deepEqual(Buffer.from(read.value.data), Buffer.from(data));
  }
});

test('standard height and fps tables match the published 480p–4K / 25–60 contract', () => {
  assert.deepEqual([...STANDARD_HEIGHTS], [480, 720, 1080, 1440, 2160]);
  assert.deepEqual([...STANDARD_FPS], [25, 30, 50, 60]);
  assert.equal(MIN_HEIGHT, 480);
  assert.equal(MAX_HEIGHT, 2160);
  assert.equal(MIN_FPS, 25);
  assert.equal(MAX_FPS, 60);
  assert.deepEqual([...ALLOWED_VIDEO], ['mp4']);
  assert.deepEqual([...ALLOWED_AUDIO].sort(), ['mp3', 'wav']);
});

test('in-range non-standard height is accepted and preserved (contract is a range class)', () => {
  const mb = bank();
  const added = mb.add({
    filename: 'mid.mp4',
    metadata: videoMeta({ height: 900, fps: 29.97, width: 1600 }),
    data: bytes('mid'),
  });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const meta = added.value.entry.metadata;
  assert.equal(meta.kind, 'video');
  if (meta.kind !== 'video') return;
  assert.equal(meta.height, 900);
  assert.equal(meta.fps, 29.97);
});

test('assets are bound to the memory bank id declared on the bank', () => {
  const mb = bank({ bankId: 'media-a', memoryBankId: 'memory-a' });
  const added = mb.add({
    filename: 'bound.wav',
    metadata: audioMeta(),
    data: bytes('bound'),
    memoryBankId: 'memory-a',
  });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  assert.equal(added.value.entry.bankId, 'media-a');
  assert.equal(added.value.entry.memoryBankId, 'memory-a');
  const list = mb.list();
  assert.equal(list.ok, true);
  if (!list.ok) return;
  assert.ok(list.value.every((e) => e.memoryBankId === 'memory-a'));
});

test('project sample rate is declared on audio open and mismatches fail soft', () => {
  const mb = bank({ projectSampleRate: 48000 });
  const okRate = mb.add({
    filename: 'ok.wav',
    metadata: audioMeta('wav', { sampleRate: 48000 }),
    data: bytes('ok'),
  });
  assert.equal(okRate.ok, true);
  if (!okRate.ok) return;
  assert.equal(okRate.value.entry.metadata.kind, 'audio');
  if (okRate.value.entry.metadata.kind !== 'audio') return;
  assert.equal(okRate.value.entry.metadata.sampleRate, 48000);

  const inherited = mb.add({
    filename: 'inherit.wav',
    metadata: { kind: 'audio', format: 'wav' },
    data: bytes('inherit'),
  });
  assert.equal(inherited.ok, true);
  if (!inherited.ok) return;
  assert.equal(inherited.value.entry.metadata.kind, 'audio');
  if (inherited.value.entry.metadata.kind !== 'audio') return;
  assert.equal(inherited.value.entry.metadata.sampleRate, 48000);

  const mismatch = mb.add({
    filename: 'bad.wav',
    metadata: audioMeta('wav', { sampleRate: 44100 }),
    data: bytes('bad'),
  });
  assert.equal(mismatch.ok, false);
  if (mismatch.ok) return;
  assert.equal(mismatch.error.code, 'sample_rate_mismatch');
});

test('validate helpers fail soft for contract violations', () => {
  const audio = validateAudioConstraints({ kind: 'audio', format: 'ogg' });
  assert.equal(audio.ok, false);
  if (audio.ok) return;
  assert.equal(audio.error.code, 'unsupported_format');
  const video = validateVideoConstraints({
    kind: 'video',
    format: 'mp4',
    width: 1920,
    height: 200,
    fps: 30,
  });
  assert.equal(video.ok, false);
  if (video.ok) return;
  assert.equal(video.error.code, 'invalid_resolution');
});

test('partitions isolate catalog listings inside one bank', () => {
  const mb = bank({ bankId: 'studio' });
  assert.equal(mb.createPartition('beds').ok, true);
  assert.equal(mb.createPartition('vocals').ok, true);
  const bed = mb.add({
    filename: 'bed.wav',
    metadata: audioMeta(),
    data: bytes('bed'),
    partitionId: 'beds',
  });
  const vocal = mb.add({
    filename: 'vox.mp3',
    metadata: audioMeta('mp3'),
    data: bytes('vox'),
    partitionId: 'vocals',
  });
  assert.equal(bed.ok && vocal.ok, true);
  const beds = mb.list({ partitionId: 'beds' });
  const vocals = mb.list({ partitionId: 'vocals' });
  assert.equal(beds.ok && vocals.ok, true);
  if (!beds.ok || !vocals.ok) return;
  assert.deepEqual(beds.value.map((e) => e.filename), ['bed.wav']);
  assert.deepEqual(vocals.value.map((e) => e.filename), ['vox.mp3']);
  const parts = mb.listPartitions();
  assert.equal(parts.ok, true);
  if (!parts.ok) return;
  const byId = Object.fromEntries(parts.value.map((p) => [p.id, p]));
  assert.equal(byId.beds.entryCount, 1);
  assert.equal(byId.vocals.entryCount, 1);
  assert.equal(byId.beds.bankId, 'studio');
});
