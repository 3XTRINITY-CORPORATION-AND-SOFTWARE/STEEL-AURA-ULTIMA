import type { Catalog } from './catalog.ts';
import type { PartitionInfo } from './types.ts';

type PartitionRecord = {
  id: string;
  bankId: string;
  createdAt: number;
};

export class PartitionRegistry {
  #parts = new Map<string, PartitionRecord>();

  constructor(bankId: string, defaultId: string, createdAt: number) {
    this.#parts.set(defaultId, { id: defaultId, bankId, createdAt });
  }

  has(id: string): boolean {
    return this.#parts.has(id);
  }

  ensure(id: string, bankId: string, createdAt: number): PartitionRecord {
    const existing = this.#parts.get(id);
    if (existing) return { ...existing };
    const created = { id, bankId, createdAt };
    this.#parts.set(id, created);
    return { ...created };
  }

  get(id: string): PartitionRecord | undefined {
    const found = this.#parts.get(id);
    return found ? { ...found } : undefined;
  }

  list(catalog: Catalog): PartitionInfo[] {
    const out: PartitionInfo[] = [];
    for (const rec of this.#parts.values()) {
      const stats = catalog.partitionStats(rec.id);
      out.push({
        id: rec.id,
        bankId: rec.bankId,
        createdAt: rec.createdAt,
        entryCount: stats.entryCount,
        byteSize: stats.byteSize,
      });
    }
    return out;
  }

  info(id: string, catalog: Catalog): PartitionInfo | undefined {
    const rec = this.#parts.get(id);
    if (!rec) return undefined;
    const stats = catalog.partitionStats(id);
    return {
      id: rec.id,
      bankId: rec.bankId,
      createdAt: rec.createdAt,
      entryCount: stats.entryCount,
      byteSize: stats.byteSize,
    };
  }
}
