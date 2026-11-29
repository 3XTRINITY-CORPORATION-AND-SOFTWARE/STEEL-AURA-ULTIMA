import { createHash } from 'node:crypto';
import { MediaBank, type MediaBankOptions } from '../src/media-bank.ts';
import type { AudioMetadata, VideoMetadata } from '../src/types.ts';
import type { MediaSink } from '../src/sink.ts';

export function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function audioMeta(format: 'wav' | 'mp3' = 'wav', extra: Partial<AudioMetadata> = {}): AudioMetadata {
  return { kind: 'audio', format, sampleRate: 48000, channels: 2, ...extra };
}

export function videoMeta(
  extra: Partial<VideoMetadata> = {},
): VideoMetadata {
  return { kind: 'video', format: 'mp4', width: 1920, height: 1080, fps: 30, ...extra };
}

export function bytes(label: string, size = 16): Uint8Array {
  const out = new Uint8Array(size);
  const seed = Buffer.from(label, 'utf8');
  for (let i = 0; i < size; i++) out[i] = seed[i % seed.length] ^ (i * 13 + 7);
  return out;
}

export function bank(opts: MediaBankOptions = {}): MediaBank {
  return new MediaBank({ seed: 'test-seed', now: () => 1_700_000_000_000, ...opts });
}

/** Sink that exposes its map so tests can tamper with stored bytes. */
export class TamperSink implements MediaSink {
  store = new Map<string, Uint8Array>();

  put(key: string, data: Uint8Array): void {
    this.store.set(key, Uint8Array.from(data));
  }

  get(key: string): Uint8Array | undefined {
    return this.store.get(key);
  }

  delete(key: string): boolean {
    return this.store.delete(key);
  }

  tamper(key: string): void {
    const current = this.store.get(key);
    if (!current) throw new Error(`no bytes at ${key}`);
    const mutated = Uint8Array.from(current);
    mutated[0] = (mutated[0] + 1) & 0xff;
    this.store.set(key, mutated);
  }
}
