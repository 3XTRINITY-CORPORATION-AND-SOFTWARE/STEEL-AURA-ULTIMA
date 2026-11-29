/** Injected byte sink. The default is in-memory; callers may supply their own. */

export type MediaSink = {
  put(key: string, bytes: Uint8Array): void;
  get(key: string): Uint8Array | undefined;
  delete(key: string): boolean;
};

export function isMediaSink(value: unknown): value is MediaSink {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as { put?: unknown; get?: unknown; delete?: unknown };
  return (
    typeof candidate.put === 'function' &&
    typeof candidate.get === 'function' &&
    typeof candidate.delete === 'function'
  );
}

export class MemorySink implements MediaSink {
  #store = new Map<string, Uint8Array>();

  put(key: string, bytes: Uint8Array): void {
    this.#store.set(key, Uint8Array.from(bytes));
  }

  get(key: string): Uint8Array | undefined {
    const found = this.#store.get(key);
    return found === undefined ? undefined : Uint8Array.from(found);
  }

  delete(key: string): boolean {
    return this.#store.delete(key);
  }

  get size(): number {
    return this.#store.size;
  }

  has(key: string): boolean {
    return this.#store.has(key);
  }
}
