export type AudioFormat = 'wav' | 'mp3';
export type VideoFormat = 'mp4';
export type MediaFormat = AudioFormat | VideoFormat;
export type VideoResolution = 480 | 720 | 1080 | 1440 | 2160;
export type VideoFps = 25 | 30 | 50 | 60;

export type AudioMetadata = {
  kind: 'audio';
  format: AudioFormat;
  sampleRate?: number;
  channels?: number;
  durationMs?: number;
};

export type VideoMetadata = {
  kind: 'video';
  format: VideoFormat;
  width: number;
  height: VideoResolution | number;
  fps: VideoFps | number;
  durationMs?: number;
};

export type MediaMetadata = AudioMetadata | VideoMetadata;

export type CatalogEntry = {
  id: string;
  bankId: string;
  partitionId: string;
  memoryBankId: string;
  filename: string;
  metadata: MediaMetadata;
  sha256: string;
  size: number;
  contentKey: string;
  createdAt: number;
  lastAccessedAt: number;
};

/** Alias used by the original scaffold; catalog entries are the canonical record. */
export type MediaAsset = CatalogEntry;

export type PartitionInfo = {
  id: string;
  bankId: string;
  createdAt: number;
  entryCount: number;
  byteSize: number;
};

export type EvictStrategy = 'lru' | 'fifo' | 'none';

export type RetainPolicy = {
  maxEntries: number;
  maxBytes: number;
  strategy: EvictStrategy;
};

export const ALLOWED_AUDIO = new Set<AudioFormat>(['wav', 'mp3']);
export const ALLOWED_VIDEO = new Set<VideoFormat>(['mp4']);
export const MIN_HEIGHT = 480;
export const MAX_HEIGHT = 2160;
export const MIN_FPS = 25;
export const MAX_FPS = 60;
export const STANDARD_HEIGHTS: readonly VideoResolution[] = [480, 720, 1080, 1440, 2160];
export const STANDARD_FPS: readonly VideoFps[] = [25, 30, 50, 60];
export const MAX_FILENAME_LENGTH = 255;
export const DEFAULT_MAX_METADATA_BYTES = 8192;
export const DEFAULT_HARD_MAX_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_ENTRIES = 10_000;
export const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
export const DEFAULT_PARTITION_ID = 'default';
export const MAX_WIDTH = 7680;
export const MIN_SAMPLE_RATE = 8000;
export const MAX_SAMPLE_RATE = 192000;
export const MIN_CHANNELS = 1;
export const MAX_CHANNELS = 32;
export const MAX_ID_LENGTH = 128;
