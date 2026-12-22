import { createHash, timingSafeEqual } from 'node:crypto';

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function contentKeyFor(digest: string): string {
  return `sha256:${digest}`;
}

export function digestsEqual(expected: string, actual: string): boolean {
  if (!isSha256Hex(expected) || !isSha256Hex(actual)) return false;
  const left = Buffer.from(expected, 'hex');
  const right = Buffer.from(actual, 'hex');
  if (left.length !== 32 || right.length !== 32) return false;
  return timingSafeEqual(left, right);
}
