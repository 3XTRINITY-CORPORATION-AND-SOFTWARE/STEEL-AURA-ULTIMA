import type { CatalogEntry, EvictStrategy, RetainPolicy } from './types.ts';
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_ENTRIES } from './types.ts';

const STRATEGIES = new Set<EvictStrategy>(['lru', 'fifo', 'none']);

export function normalizePolicy(input?: Partial<RetainPolicy>): RetainPolicy {
  const maxEntries = Number.isFinite(input?.maxEntries)
    ? Math.max(1, Math.floor(input!.maxEntries as number))
    : DEFAULT_MAX_ENTRIES;
  const maxBytes = Number.isFinite(input?.maxBytes)
    ? Math.max(1, Math.floor(input!.maxBytes as number))
    : DEFAULT_MAX_BYTES;
  const strategy: EvictStrategy =
    input?.strategy && STRATEGIES.has(input.strategy) ? input.strategy : 'lru';
  return { maxEntries, maxBytes, strategy };
}

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Pick the next eviction victim. Ties break on createdAt, then id. */
export function pickVictim(entries: CatalogEntry[], strategy: EvictStrategy): CatalogEntry | undefined {
  if (strategy === 'none' || entries.length === 0) return undefined;
  let chosen = entries[0];
  for (let i = 1; i < entries.length; i++) {
    const candidate = entries[i];
    if (isBetterVictim(candidate, chosen, strategy)) chosen = candidate;
  }
  return chosen;
}

function isBetterVictim(candidate: CatalogEntry, current: CatalogEntry, strategy: EvictStrategy): boolean {
  if (strategy === 'lru') {
    if (candidate.lastAccessedAt !== current.lastAccessedAt) {
      return candidate.lastAccessedAt < current.lastAccessedAt;
    }
  }
  if (candidate.createdAt !== current.createdAt) {
    return candidate.createdAt < current.createdAt;
  }
  return compareId(candidate.id, current.id) < 0;
}

export function wouldExceed(
  policy: RetainPolicy,
  currentCount: number,
  currentBytes: number,
  incomingSize: number,
): { entries: boolean; bytes: boolean } {
  return {
    entries: currentCount + 1 > policy.maxEntries,
    bytes: currentBytes + incomingSize > policy.maxBytes,
  };
}
