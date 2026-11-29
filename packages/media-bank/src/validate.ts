import { failClosed, ok, reject, type MediaResult } from './results.ts';
import {
  ALLOWED_AUDIO,
  ALLOWED_VIDEO,
  DEFAULT_MAX_METADATA_BYTES,
  MAX_CHANNELS,
  MAX_FILENAME_LENGTH,
  MAX_FPS,
  MAX_HEIGHT,
  MAX_ID_LENGTH,
  MAX_SAMPLE_RATE,
  MAX_WIDTH,
  MIN_CHANNELS,
  MIN_FPS,
  MIN_HEIGHT,
  MIN_SAMPLE_RATE,
  type AudioFormat,
  type AudioMetadata,
  type MediaFormat,
  type MediaMetadata,
  type VideoFormat,
  type VideoMetadata,
} from './types.ts';

const FORBIDDEN_META_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_ID = /^[A-Za-z0-9._-]+$/;
const SAFE_FILENAME = /^[A-Za-z0-9._-]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenKeys(value: Record<string, unknown>): boolean {
  return Object.getOwnPropertyNames(value).some((key) => FORBIDDEN_META_KEYS.has(key));
}

export function validateId(value: unknown, label = 'id'): MediaResult<string> {
  if (typeof value !== 'string') return reject('invalid_id', `${label} must be a string`);
  if (value.length === 0) return reject('invalid_id', `${label} is empty`);
  if (value.length > MAX_ID_LENGTH) return reject('invalid_id', `${label} exceeds ${MAX_ID_LENGTH} characters`);
  if (value.includes('/') || value.includes('\\') || value.includes('..') || value.includes('\0')) {
    return reject('path_traversal', `${label} must not contain path segments`);
  }
  if (!SAFE_ID.test(value)) return reject('invalid_id', `${label} contains unsupported characters`);
  return ok(value);
}

export function validatePartitionId(value: unknown, label = 'partitionId'): MediaResult<string> {
  const result = validateId(value, label);
  if (!result.ok) {
    if (result.error.code === 'invalid_id') {
      return reject('invalid_partition', result.error.message);
    }
    return result;
  }
  return result;
}

export function validateFilename(filename: unknown, format?: MediaFormat): MediaResult<string> {
  if (typeof filename !== 'string') return reject('invalid_filename', 'filename must be a string');
  if (filename.length === 0) return reject('invalid_filename', 'filename is empty');
  if (filename.length > MAX_FILENAME_LENGTH) {
    return reject('invalid_filename', `filename exceeds ${MAX_FILENAME_LENGTH} characters`);
  }
  if (filename !== filename.trim()) {
    return reject('invalid_filename', 'filename has leading or trailing whitespace');
  }
  if (/[\u0000-\u001f\u007f]/.test(filename)) {
    return reject('invalid_filename', 'filename contains control characters');
  }
  if (
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes(':') ||
    filename.includes('~')
  ) {
    return reject('path_traversal', 'filename must not contain path separators');
  }
  if (filename === '.' || filename === '..' || filename.includes('..')) {
    return reject('path_traversal', 'filename must not contain parent path segments');
  }
  if (!SAFE_FILENAME.test(filename)) {
    return reject('invalid_filename', 'filename contains unsupported characters');
  }
  const dot = filename.lastIndexOf('.');
  if (dot <= 0 || dot === filename.length - 1) {
    return reject('invalid_filename', 'filename must have a regular name and extension');
  }
  if (format) {
    const ext = filename.slice(dot + 1).toLowerCase();
    if (ext !== format) {
      return reject('invalid_filename', `filename extension .${ext} does not match format ${format}`);
    }
  }
  return ok(filename);
}

export function validateData(data: unknown, hardMaxBytes: number): MediaResult<Uint8Array> {
  if (data == null) return reject('invalid_data', 'data is required');
  if (!(data instanceof Uint8Array)) {
    return reject('invalid_data', 'data must be a Uint8Array or Buffer');
  }
  if (data.byteLength === 0) return reject('invalid_data', 'data is empty');
  if (!Number.isFinite(hardMaxBytes) || hardMaxBytes <= 0) {
    return failClosed('internal', 'invalid hard maximum size');
  }
  if (data.byteLength > hardMaxBytes) {
    return reject('oversized_payload', `data exceeds hard maximum of ${hardMaxBytes} bytes`);
  }
  return ok(Uint8Array.from(data));
}

function optionalNumber(
  value: unknown,
  field: string,
  opts: { min: number; max: number; integer?: boolean },
): MediaResult<number | undefined> {
  if (value === undefined) return ok(undefined);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return reject('invalid_metadata', `${field} must be a finite number`);
  }
  if (opts.integer && !Number.isInteger(value)) {
    return reject('invalid_metadata', `${field} must be an integer`);
  }
  if (value < opts.min || value > opts.max) {
    return reject('invalid_metadata', `${field} is out of range`);
  }
  return ok(value);
}

export function validateAudioMetadata(
  rec: Record<string, unknown>,
  projectSampleRate?: number,
): MediaResult<AudioMetadata> {
  if (typeof rec.format !== 'string') {
    return reject('invalid_metadata', 'audio format must be a string');
  }
  const format = rec.format.toLowerCase() as AudioFormat;
  if (!ALLOWED_AUDIO.has(format)) {
    return reject('unsupported_format', `unsupported audio format: ${rec.format}`);
  }
  const sampleRate = optionalNumber(rec.sampleRate, 'sampleRate', {
    min: MIN_SAMPLE_RATE,
    max: MAX_SAMPLE_RATE,
    integer: true,
  });
  if (!sampleRate.ok) return sampleRate;
  if (
    sampleRate.value !== undefined &&
    projectSampleRate !== undefined &&
    sampleRate.value !== projectSampleRate
  ) {
    return reject(
      'sample_rate_mismatch',
      `sampleRate ${sampleRate.value} does not match project sample rate ${projectSampleRate}`,
    );
  }
  const channels = optionalNumber(rec.channels, 'channels', {
    min: MIN_CHANNELS,
    max: MAX_CHANNELS,
    integer: true,
  });
  if (!channels.ok) return channels;
  const durationMs = optionalNumber(rec.durationMs, 'durationMs', {
    min: 0,
    max: 24 * 60 * 60 * 1000,
  });
  if (!durationMs.ok) return durationMs;
  const meta: AudioMetadata = { kind: 'audio', format };
  if (sampleRate.value !== undefined) meta.sampleRate = sampleRate.value;
  else if (projectSampleRate !== undefined) meta.sampleRate = projectSampleRate;
  if (channels.value !== undefined) meta.channels = channels.value;
  if (durationMs.value !== undefined) meta.durationMs = durationMs.value;
  return ok(meta);
}

export function validateVideoMetadata(rec: Record<string, unknown>): MediaResult<VideoMetadata> {
  if (typeof rec.format !== 'string') {
    return reject('invalid_metadata', 'video format must be a string');
  }
  const format = rec.format.toLowerCase() as VideoFormat;
  if (!ALLOWED_VIDEO.has(format)) {
    return reject('unsupported_format', `unsupported video format: ${rec.format}`);
  }
  if (typeof rec.width !== 'number' || !Number.isInteger(rec.width) || rec.width < 1 || rec.width > MAX_WIDTH) {
    return reject('invalid_resolution', `video width must be an integer in 1–${MAX_WIDTH}`);
  }
  if (typeof rec.height !== 'number' || !Number.isInteger(rec.height)) {
    return reject('invalid_resolution', 'video height must be an integer');
  }
  if (rec.height < MIN_HEIGHT || rec.height > MAX_HEIGHT) {
    return reject('invalid_resolution', `video height ${rec.height} is outside 480p–4K`);
  }
  if (typeof rec.fps !== 'number' || !Number.isFinite(rec.fps)) {
    return reject('invalid_fps', 'video fps must be a finite number');
  }
  if (rec.fps < MIN_FPS || rec.fps > MAX_FPS) {
    return reject('invalid_fps', `video fps ${rec.fps} is outside 25–60`);
  }
  const durationMs = optionalNumber(rec.durationMs, 'durationMs', {
    min: 0,
    max: 24 * 60 * 60 * 1000,
  });
  if (!durationMs.ok) return durationMs;
  const meta: VideoMetadata = {
    kind: 'video',
    format,
    width: rec.width,
    height: rec.height,
    fps: rec.fps,
  };
  if (durationMs.value !== undefined) meta.durationMs = durationMs.value;
  return ok(meta);
}

export function validateMetadata(
  metadata: unknown,
  opts: { maxMetadataBytes?: number; projectSampleRate?: number } = {},
): MediaResult<MediaMetadata> {
  const maxBytes = opts.maxMetadataBytes ?? DEFAULT_MAX_METADATA_BYTES;
  if (!isPlainObject(metadata)) {
    return reject('invalid_metadata', 'metadata must be a plain object');
  }
  if (hasForbiddenKeys(metadata)) {
    return reject('invalid_metadata', 'metadata contains forbidden keys');
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(metadata);
  } catch {
    return reject('invalid_metadata', 'metadata is not serializable');
  }
  if (typeof encoded !== 'string') {
    return reject('invalid_metadata', 'metadata is not serializable');
  }
  if (Buffer.byteLength(encoded, 'utf8') > maxBytes) {
    return reject('oversized_metadata', `metadata exceeds ${maxBytes} bytes`);
  }
  if (metadata.kind === 'audio') return validateAudioMetadata(metadata, opts.projectSampleRate);
  if (metadata.kind === 'video') return validateVideoMetadata(metadata);
  return reject('invalid_metadata', 'metadata.kind must be audio or video');
}

export function validateAudioConstraints(meta: unknown): MediaResult<AudioMetadata> {
  const result = validateMetadata(meta);
  if (!result.ok) return result;
  if (result.value.kind !== 'audio') {
    return reject('invalid_metadata', 'expected audio metadata');
  }
  return ok(result.value);
}

export function validateVideoConstraints(meta: unknown): MediaResult<VideoMetadata> {
  const result = validateMetadata(meta);
  if (!result.ok) return result;
  if (result.value.kind !== 'video') {
    return reject('invalid_metadata', 'expected video metadata');
  }
  return ok(result.value);
}

export function extensionFor(format: MediaFormat): string {
  return format;
}
