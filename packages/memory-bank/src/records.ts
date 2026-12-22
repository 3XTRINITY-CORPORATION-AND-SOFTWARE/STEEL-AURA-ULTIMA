/**
 * Typed records + validation for MemoryBankV1 (docs/NORTH-STAR.md §1, contracts/MEMORY.md).
 * Validators never throw; they return a plain-JSON copy or a reason string.
 */
import { toCanonical, type Json } from './canonical.ts';
import type { ProjectRef, SoundbankEntry, MediaRef, JournalRef } from './long-memory.ts';

export const MEMORY_SCHEMA = 1;
export type Program = 'steel' | 'aura' | 'tw';
export const PROGRAMS: readonly Program[] = ['steel', 'aura', 'tw'];
/** `tw` is a read-only deep-link cache: it can be hydrated by replay, never written. */
export const READ_ONLY_PROGRAMS: readonly Program[] = ['tw'];

/** Long (cold, durable, versioned) record kinds. Live (hot, volatile) data never uses these. */
export type LongKind = 'project' | 'soundbank' | 'media' | 'journal';
export const LONG_KINDS: readonly LongKind[] = ['project', 'soundbank', 'media', 'journal'];
export type LongValue<K extends LongKind> = K extends 'project' ? ProjectRef
  : K extends 'soundbank' ? SoundbankEntry : K extends 'media' ? MediaRef : JournalRef;

export const MEDIA_KINDS: readonly MediaRef['kind'][] = ['wav', 'mp3', 'mp4', 'other'];

/** Who wrote a record, from where, and when (caller clock, ms since epoch). */
export type Provenance = { actorId: string; source: string; atMs: number; note?: string };

export type Validated<T> = { ok: true; value: T } | { ok: false; reason: string };

const MAX_ID = 256;
const MAX_TEXT = 4096;

export function isProgram(p: unknown): p is Program {
  return typeof p === 'string' && (PROGRAMS as readonly string[]).includes(p);
}
export function isLongKind(k: unknown): k is LongKind {
  return typeof k === 'string' && (LONG_KINDS as readonly string[]).includes(k);
}

/** Per-program persist key (NORTH-STAR §1). `tw` has no durable key of its own. */
export function storageKeyFor(program: Program): string | null {
  if (program === 'steel') return 'ultima-steel-memory-v1';
  if (program === 'aura') return 'ultima-aura-memory-v1';
  return null;
}

export function isId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_ID && v.trim() === v;
}
function isText(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_TEXT;
}
function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}
function isTime(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}
function isPlain(v: Json | undefined): v is { [key: string]: Json } {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function onlyKeys(o: { [key: string]: Json }, allowed: string[]): boolean {
  return Object.keys(o).every((k) => allowed.includes(k));
}

export function validateProvenance(input: unknown): Validated<Provenance> {
  const c = toCanonical(input);
  if (!isPlain(c)) return { ok: false, reason: 'provenance_not_object' };
  if (!onlyKeys(c, ['actorId', 'source', 'atMs', 'note'])) return { ok: false, reason: 'provenance_unknown_field' };
  if (!isId(c.actorId)) return { ok: false, reason: 'provenance_actor_invalid' };
  if (!isId(c.source)) return { ok: false, reason: 'provenance_source_invalid' };
  if (!isTime(c.atMs)) return { ok: false, reason: 'provenance_time_invalid' };
  if (c.note !== undefined && !isText(c.note)) return { ok: false, reason: 'provenance_note_invalid' };
  return { ok: true, value: c as unknown as Provenance };
}

/** Validate a long record value; returns a canonical deep copy. */
export function validateLongValue(kind: unknown, value: unknown): Validated<Json> {
  if (!isLongKind(kind)) return { ok: false, reason: 'unknown_kind' };
  const c = toCanonical(value);
  if (!isPlain(c)) return { ok: false, reason: 'value_not_object' };
  if (!isId(c.id)) return { ok: false, reason: 'value_id_invalid' };
  const bad = (field: string): Validated<Json> => ({ ok: false, reason: `${kind}_${field}_invalid` });
  switch (kind) {
    case 'project':
      if (!onlyKeys(c, ['id', 'name', 'openedAt', 'mediaBankId'])) return bad('fields');
      if (!isText(c.name)) return bad('name');
      if (!isTime(c.openedAt)) return bad('openedAt');
      if (c.mediaBankId !== undefined && !isId(c.mediaBankId)) return bad('mediaBankId');
      break;
    case 'soundbank': {
      if (!onlyKeys(c, ['id', 'name', 'samples'])) return bad('fields');
      if (!isText(c.name)) return bad('name');
      const s = c.samples;
      if (!isPlain(s) || !Object.entries(s).every(([k, v]) => isId(k) && isText(v))) return bad('samples');
      break;
    }
    case 'media':
      if (!onlyKeys(c, ['id', 'kind', 'pathOrKey', 'bankId'])) return bad('fields');
      if (typeof c.kind !== 'string' || !(MEDIA_KINDS as readonly string[]).includes(c.kind)) return bad('kind');
      if (!isText(c.pathOrKey)) return bad('pathOrKey');
      if (!isId(c.bankId)) return bad('bankId');
      break;
    case 'journal':
      if (!onlyKeys(c, ['id', 'projectId', 'storageKey', 'hopCount'])) return bad('fields');
      if (!isId(c.projectId)) return bad('projectId');
      if (!isText(c.storageKey)) return bad('storageKey');
      if (!isCount(c.hopCount)) return bad('hopCount');
      break;
  }
  return { ok: true, value: c };
}
