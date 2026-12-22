import type { CatalogEntry } from './types.ts';

export function cloneEntry(entry: CatalogEntry): CatalogEntry {
  return {
    id: entry.id,
    bankId: entry.bankId,
    partitionId: entry.partitionId,
    memoryBankId: entry.memoryBankId,
    filename: entry.filename,
    metadata: { ...entry.metadata },
    sha256: entry.sha256,
    size: entry.size,
    contentKey: entry.contentKey,
    createdAt: entry.createdAt,
    lastAccessedAt: entry.lastAccessedAt,
  };
}

/** In-memory catalog of media entries, with content-key reference counts. */
export class Catalog {
  #byId = new Map<string, CatalogEntry>();
  #byPartition = new Map<string, Set<string>>();
  #refs = new Map<string, number>();

  get size(): number {
    return this.#byId.size;
  }

  totalBytes(): number {
    let sum = 0;
    for (const entry of this.#byId.values()) sum += entry.size;
    return sum;
  }

  refCount(contentKey: string): number {
    return this.#refs.get(contentKey) ?? 0;
  }

  get(id: string): CatalogEntry | undefined {
    const found = this.#byId.get(id);
    return found ? cloneEntry(found) : undefined;
  }

  has(id: string): boolean {
    return this.#byId.has(id);
  }

  add(entry: CatalogEntry): CatalogEntry {
    const stored = cloneEntry(entry);
    this.#byId.set(stored.id, stored);
    let bucket = this.#byPartition.get(stored.partitionId);
    if (!bucket) {
      bucket = new Set();
      this.#byPartition.set(stored.partitionId, bucket);
    }
    bucket.add(stored.id);
    this.#refs.set(stored.contentKey, (this.#refs.get(stored.contentKey) ?? 0) + 1);
    return cloneEntry(stored);
  }

  delete(id: string): CatalogEntry | undefined {
    const stored = this.#byId.get(id);
    if (!stored) return undefined;
    this.#byId.delete(id);
    const bucket = this.#byPartition.get(stored.partitionId);
    if (bucket) {
      bucket.delete(id);
      if (bucket.size === 0) this.#byPartition.delete(stored.partitionId);
    }
    const next = (this.#refs.get(stored.contentKey) ?? 1) - 1;
    if (next <= 0) this.#refs.delete(stored.contentKey);
    else this.#refs.set(stored.contentKey, next);
    return cloneEntry(stored);
  }

  touch(id: string, at: number): CatalogEntry | undefined {
    const stored = this.#byId.get(id);
    if (!stored) return undefined;
    stored.lastAccessedAt = at;
    return cloneEntry(stored);
  }

  list(partitionId?: string): CatalogEntry[] {
    if (partitionId === undefined) {
      return [...this.#byId.values()].map(cloneEntry);
    }
    const bucket = this.#byPartition.get(partitionId);
    if (!bucket) return [];
    const out: CatalogEntry[] = [];
    for (const id of bucket) {
      const entry = this.#byId.get(id);
      if (entry) out.push(cloneEntry(entry));
    }
    return out;
  }

  all(): CatalogEntry[] {
    return this.list();
  }

  partitionStats(partitionId: string): { entryCount: number; byteSize: number } {
    const bucket = this.#byPartition.get(partitionId);
    if (!bucket) return { entryCount: 0, byteSize: 0 };
    let byteSize = 0;
    for (const id of bucket) {
      const entry = this.#byId.get(id);
      if (entry) byteSize += entry.size;
    }
    return { entryCount: bucket.size, byteSize };
  }
}
