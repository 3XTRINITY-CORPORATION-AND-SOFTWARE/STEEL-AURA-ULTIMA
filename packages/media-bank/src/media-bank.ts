import { createHash, randomUUID } from 'node:crypto';
import { Catalog, cloneEntry } from './catalog.ts';
import { contentKeyFor, digestsEqual, sha256Hex } from './digest.ts';
import { PartitionRegistry } from './partition.ts';
import { normalizePolicy, pickVictim, wouldExceed } from './policy.ts';
import {
  failClosed,
  guard,
  ok,
  reject,
  type MediaResult,
} from './results.ts';
import { isMediaSink, MemorySink, type MediaSink } from './sink.ts';
import {
  DEFAULT_HARD_MAX_BYTES,
  DEFAULT_MAX_METADATA_BYTES,
  DEFAULT_PARTITION_ID,
  type CatalogEntry,
  type MediaMetadata,
  type PartitionInfo,
  type RetainPolicy,
} from './types.ts';
import {
  validateData,
  validateFilename,
  validateId,
  validateMetadata,
  validatePartitionId,
} from './validate.ts';

export type MediaBankOptions = {
  sink?: MediaSink;
  policy?: Partial<RetainPolicy>;
  now?: () => number;
  idFactory?: () => string;
  seed?: string;
  maxMetadataBytes?: number;
  hardMaxBytes?: number;
  bankId?: string;
  memoryBankId?: string;
  projectSampleRate?: number;
};

export type AddInput = {
  filename: string;
  metadata: MediaMetadata;
  data: Uint8Array | Buffer;
  partitionId?: string;
  memoryBankId?: string;
};

export type AddResult = {
  entry: CatalogEntry;
  evicted: CatalogEntry[];
};

export type ReadResult = {
  entry: CatalogEntry;
  data: Uint8Array;
};

export type VerifyResult = {
  entry: CatalogEntry;
  digest: string;
  matched: true;
};

export type EvictResult = {
  evicted: CatalogEntry;
};

export type ListFilter = {
  partitionId?: string;
};

function seededIdFactory(seed: string): () => string {
  let seq = 0;
  return () => {
    seq += 1;
    const digest = createHash('sha256').update(`${seed}:${seq}`).digest('hex');
    return `mb_${digest.slice(0, 24)}`;
  };
}

function randomIdFactory(): () => string {
  const prefix = randomUUID().replace(/-/g, '').slice(0, 16);
  let seq = 0;
  return () => {
    seq += 1;
    return `mb_${prefix}_${String(seq).padStart(6, '0')}`;
  };
}

function sanitizeBankId(value: unknown, fallback: string): string {
  const result = validatePartitionId(value, 'bankId');
  return result.ok ? result.value : fallback;
}

function asPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class MediaBank {
  readonly bankId: string;
  readonly memoryBankId: string;
  readonly projectSampleRate: number | undefined;
  readonly policy: RetainPolicy;

  #sink: MediaSink;
  #catalog = new Catalog();
  #partitions: PartitionRegistry;
  #now: () => number;
  #idFactory: () => string;
  #maxMetadataBytes: number;
  #hardMaxBytes: number;

  constructor(opts: MediaBankOptions = {}) {
    const bankId = sanitizeBankId(opts.bankId, 'default');
    const memoryBankId = sanitizeBankId(opts.memoryBankId, bankId);
    this.bankId = bankId;
    this.memoryBankId = memoryBankId;
    this.projectSampleRate =
      typeof opts.projectSampleRate === 'number' && Number.isInteger(opts.projectSampleRate)
        ? opts.projectSampleRate
        : undefined;
    this.policy = normalizePolicy(opts.policy);
    this.#sink = isMediaSink(opts.sink) ? opts.sink : new MemorySink();
    this.#now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    if (typeof opts.idFactory === 'function') this.#idFactory = opts.idFactory;
    else if (typeof opts.seed === 'string' && opts.seed.length > 0) this.#idFactory = seededIdFactory(opts.seed);
    else this.#idFactory = randomIdFactory();
    this.#maxMetadataBytes =
      typeof opts.maxMetadataBytes === 'number' && opts.maxMetadataBytes > 0
        ? Math.floor(opts.maxMetadataBytes)
        : DEFAULT_MAX_METADATA_BYTES;
    this.#hardMaxBytes =
      typeof opts.hardMaxBytes === 'number' && opts.hardMaxBytes > 0
        ? Math.floor(opts.hardMaxBytes)
        : DEFAULT_HARD_MAX_BYTES;
    const origin = this.#safeNow();
    this.#partitions = new PartitionRegistry(bankId, DEFAULT_PARTITION_ID, origin);
  }

  #safeNow(): number {
    try {
      const value = this.#now();
      return typeof value === 'number' && Number.isFinite(value) ? value : 0;
    } catch {
      return 0;
    }
  }

  #nextId(): string {
    try {
      const id = this.#idFactory();
      return typeof id === 'string' && id.length > 0 ? id : `mb_${randomUUID()}`;
    } catch {
      return `mb_${randomUUID()}`;
    }
  }

  inspectPolicy(): MediaResult<RetainPolicy> {
    return ok({ ...this.policy });
  }

  createPartition(id: unknown): MediaResult<PartitionInfo> {
    return guard(() => {
      const parsed = validatePartitionId(id);
      if (!parsed.ok) return parsed;
      const rec = this.#partitions.ensure(parsed.value, this.bankId, this.#safeNow());
      const info = this.#partitions.info(rec.id, this.#catalog);
      return info ? ok(info) : failClosed('internal', 'partition was not recorded');
    });
  }

  getPartition(id: unknown): MediaResult<PartitionInfo> {
    return guard(() => {
      const parsed = validatePartitionId(id);
      if (!parsed.ok) return parsed;
      const info = this.#partitions.info(parsed.value, this.#catalog);
      if (!info) return reject('unknown_partition', `unknown partition ${parsed.value}`);
      return ok(info);
    });
  }

  listPartitions(): MediaResult<PartitionInfo[]> {
    return guard(() => ok(this.#partitions.list(this.#catalog)));
  }

  add(input: unknown): MediaResult<AddResult> {
    return guard(() => this.#add(input));
  }

  upload(
    filename: unknown,
    metadata: unknown,
    data?: unknown,
    extra?: unknown,
  ): MediaResult<AddResult> {
    return guard(() => {
      const rest = asPlainObject(extra) ? extra : {};
      return this.#add({
        filename,
        metadata,
        data,
        partitionId: rest.partitionId,
        memoryBankId: rest.memoryBankId,
      });
    });
  }

  #add(input: unknown): MediaResult<AddResult> {
    if (!asPlainObject(input)) return reject('invalid_input', 'add() expects a plain object');
    const meta = validateMetadata(input.metadata, {
      maxMetadataBytes: this.#maxMetadataBytes,
      projectSampleRate: this.projectSampleRate,
    });
    if (!meta.ok) return meta;
    const filename = validateFilename(input.filename, meta.value.format);
    if (!filename.ok) return filename;
    const cap = Math.min(this.#hardMaxBytes, this.policy.maxBytes);
    const data = validateData(input.data, cap);
    if (!data.ok) return data;

    let partitionId = DEFAULT_PARTITION_ID;
    if (input.partitionId !== undefined) {
      const parsed = validatePartitionId(input.partitionId);
      if (!parsed.ok) return parsed;
      partitionId = parsed.value;
    }

    if (input.memoryBankId !== undefined) {
      const bound = validatePartitionId(input.memoryBankId, 'memoryBankId');
      if (!bound.ok) return bound;
      if (bound.value !== this.memoryBankId) {
        return reject(
          'invalid_input',
          `memoryBankId ${bound.value} does not match bank binding ${this.memoryBankId}`,
        );
      }
    }

    const bytes = data.value;
    if (bytes.byteLength > this.policy.maxBytes) {
      return reject('oversized_payload', `data exceeds policy maximum of ${this.policy.maxBytes} bytes`);
    }

    const digest = sha256Hex(bytes);
    const key = contentKeyFor(digest);
    const evicted: CatalogEntry[] = [];

    const room = wouldExceed(this.policy, this.#catalog.size, this.#catalog.totalBytes(), bytes.byteLength);
    if (room.entries || room.bytes) {
      if (this.policy.strategy === 'none') {
        return reject('policy_reject', 'retain policy would be exceeded and eviction is disabled');
      }
      while (wouldExceed(this.policy, this.#catalog.size, this.#catalog.totalBytes(), bytes.byteLength).entries
        || wouldExceed(this.policy, this.#catalog.size, this.#catalog.totalBytes(), bytes.byteLength).bytes) {
        const victim = pickVictim(this.#catalog.all(), this.policy.strategy);
        if (!victim) {
          return reject('policy_reject', 'retain policy would be exceeded and no victim is available');
        }
        const removed = this.#remove(victim.id);
        if (!removed.ok) return removed;
        evicted.push(removed.value.evicted);
      }
    }

    const existing = (() => {
      try {
        return this.#sink.get(key);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'sink get failed';
        return failClosed('internal', message);
      }
    })();
    if (existing && typeof existing === 'object' && 'ok' in existing && existing.ok === false) {
      return existing as MediaResult<AddResult>;
    }
    const storedBytes = existing as Uint8Array | undefined;
    if (storedBytes !== undefined) {
      if (!(storedBytes instanceof Uint8Array)) {
        return failClosed('internal', 'sink returned non-buffer data');
      }
      const existingDigest = sha256Hex(storedBytes);
      if (!digestsEqual(digest, existingDigest)) {
        return failClosed('digest_mismatch', `content key ${key} failed integrity check on write`);
      }
    } else {
      try {
        this.#sink.put(key, bytes);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'sink put failed';
        return failClosed('internal', message);
      }
    }

    this.#partitions.ensure(partitionId, this.bankId, this.#safeNow());
    const at = this.#safeNow();
    const entry: CatalogEntry = {
      id: this.#nextId(),
      bankId: this.bankId,
      partitionId,
      memoryBankId: this.memoryBankId,
      filename: filename.value,
      metadata: meta.value,
      sha256: digest,
      size: bytes.byteLength,
      contentKey: key,
      createdAt: at,
      lastAccessedAt: at,
    };
    const stored = this.#catalog.add(entry);
    return ok({ entry: stored, evicted });
  }

  get(id: unknown): MediaResult<CatalogEntry> {
    return guard(() => {
      const parsed = validateId(id);
      if (!parsed.ok) return parsed;
      const entry = this.#catalog.get(parsed.value);
      if (!entry) return reject('unknown_id', `unknown asset ${parsed.value}`);
      const touched = this.#catalog.touch(parsed.value, this.#safeNow()) ?? entry;
      return ok(touched);
    });
  }

  list(filter?: unknown): MediaResult<CatalogEntry[]> {
    return guard(() => {
      if (filter === undefined || filter === null) {
        return ok(sortEntries(this.#catalog.list()));
      }
      if (!asPlainObject(filter)) return reject('invalid_input', 'list filter must be a plain object');
      if (filter.partitionId === undefined) return ok(sortEntries(this.#catalog.list()));
      const parsed = validatePartitionId(filter.partitionId);
      if (!parsed.ok) return parsed;
      if (!this.#partitions.has(parsed.value)) {
        return reject('unknown_partition', `unknown partition ${parsed.value}`);
      }
      return ok(sortEntries(this.#catalog.list(parsed.value)));
    });
  }

  read(id: unknown): MediaResult<ReadResult> {
    return guard(() => this.#read(id));
  }

  download(id: unknown): MediaResult<ReadResult> {
    return guard(() => this.#read(id));
  }

  verify(id: unknown): MediaResult<VerifyResult> {
    return guard(() => {
      const read = this.#read(id, { touch: true });
      if (!read.ok) return read;
      return ok({ entry: read.value.entry, digest: read.value.entry.sha256, matched: true as const });
    });
  }

  evict(id: unknown): MediaResult<EvictResult> {
    return guard(() => {
      const parsed = validateId(id);
      if (!parsed.ok) return parsed;
      return this.#remove(parsed.value);
    });
  }

  #remove(id: string): MediaResult<EvictResult> {
    const evicted = this.#catalog.delete(id);
    if (!evicted) return reject('unknown_id', `unknown asset ${id}`);
    if (this.#catalog.refCount(evicted.contentKey) === 0) {
      try {
        this.#sink.delete(evicted.contentKey);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'sink delete failed';
        return failClosed('internal', message);
      }
    }
    return ok({ evicted });
  }

  #read(id: unknown, opts: { touch?: boolean } = {}): MediaResult<ReadResult> {
    const parsed = validateId(id);
    if (!parsed.ok) return parsed;
    const entry = this.#catalog.get(parsed.value);
    if (!entry) return reject('unknown_id', `unknown asset ${parsed.value}`);
    let bytes: Uint8Array | undefined;
    try {
      bytes = this.#sink.get(entry.contentKey);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'sink get failed';
      return failClosed('internal', message);
    }
    if (bytes === undefined) {
      return failClosed('missing_bytes', `bytes missing for ${entry.id}`);
    }
    if (!(bytes instanceof Uint8Array)) {
      return failClosed('internal', 'sink returned non-buffer data');
    }
    const actual = sha256Hex(bytes);
    if (!digestsEqual(entry.sha256, actual)) {
      return failClosed('digest_mismatch', `digest mismatch for ${entry.id}`);
    }
    const touch = opts.touch !== false;
    const current = touch ? this.#catalog.touch(entry.id, this.#safeNow()) ?? entry : entry;
    return ok({ entry: cloneEntry(current), data: Uint8Array.from(bytes) });
  }
}

function sortEntries(entries: CatalogEntry[]): CatalogEntry[] {
  // Stable sort: equal timestamps keep insertion order from the catalog.
  return [...entries].sort((a, b) => a.createdAt - b.createdAt);
}

export function createMediaBank(opts?: unknown): MediaResult<MediaBank> {
  return guard(() => {
    if (opts === undefined || opts === null) return ok(new MediaBank());
    if (!asPlainObject(opts)) return reject('invalid_input', 'options must be a plain object');
    if (opts.bankId !== undefined) {
      const bankId = validatePartitionId(opts.bankId, 'bankId');
      if (!bankId.ok) return bankId;
    }
    if (opts.memoryBankId !== undefined) {
      const memoryBankId = validatePartitionId(opts.memoryBankId, 'memoryBankId');
      if (!memoryBankId.ok) return memoryBankId;
    }
    if (opts.sink !== undefined && !isMediaSink(opts.sink)) {
      return reject('invalid_input', 'sink must implement put, get, and delete');
    }
    return ok(new MediaBank(opts as MediaBankOptions));
  });
}
