/**
 * Append-only, hash-chained history of long-memory operations.
 * hash(n) = sha256(canonical({ seq, prevHash, op })), prevHash(0) = GENESIS_HASH.
 * Editing, dropping, inserting or reordering any entry breaks verification.
 */
import { digestOf, toCanonical, type Json } from './canonical.ts';
import {
  isId, isLongKind, isProgram, validateLongValue, validateProvenance,
  type LongKind, type Program, type Provenance,
} from './records.ts';

export const GENESIS_HASH = '0'.repeat(64);
export type DeleteReason = 'user' | 'retention';

type OpBase = { program: Program; kind: LongKind; id: string; provenance: Provenance };
export type PutOp = OpBase & { type: 'put'; value: Json };
export type DeleteOp = OpBase & { type: 'delete'; reason: DeleteReason };
export type HistoryOp = PutOp | DeleteOp;
export type HistoryEntry = { seq: number; prevHash: string; op: HistoryOp; hash: string };

export type VerifyResult =
  | { ok: true; length: number; headHash: string }
  | { ok: false; badSeq: number; reason: string };

const HEX64 = /^[0-9a-f]{64}$/;

/** Structural validation of an op; returns a canonical copy or a reason. */
export function validateOp(input: unknown): { ok: true; op: HistoryOp } | { ok: false; reason: string } {
  const c = toCanonical(input) as Record<string, Json> | undefined;
  if (typeof c !== 'object' || c === null || Array.isArray(c)) return { ok: false, reason: 'op_not_object' };
  if (!isProgram(c.program)) return { ok: false, reason: 'op_program_invalid' };
  if (!isLongKind(c.kind)) return { ok: false, reason: 'op_kind_invalid' };
  if (!isId(c.id)) return { ok: false, reason: 'op_id_invalid' };
  const prov = validateProvenance(c.provenance);
  if (!prov.ok) return { ok: false, reason: prov.reason };
  if (c.type === 'put') {
    if (Object.keys(c).length !== 6) return { ok: false, reason: 'op_fields_invalid' };
    const v = validateLongValue(c.kind, c.value);
    if (!v.ok) return { ok: false, reason: v.reason };
    if ((v.value as Record<string, Json>).id !== c.id) return { ok: false, reason: 'op_id_mismatch' };
    return { ok: true, op: c as unknown as PutOp };
  }
  if (c.type === 'delete') {
    if (Object.keys(c).length !== 6) return { ok: false, reason: 'op_fields_invalid' };
    if (c.reason !== 'user' && c.reason !== 'retention') return { ok: false, reason: 'op_delete_reason_invalid' };
    return { ok: true, op: c as unknown as DeleteOp };
  }
  return { ok: false, reason: 'op_type_invalid' };
}

export function entryHash(seq: number, prevHash: string, op: HistoryOp): string | null {
  return digestOf({ seq, prevHash, op });
}

/** Build the next chained entry (null if the op is invalid). */
export function chainEntry(prev: HistoryEntry | null, op: unknown): HistoryEntry | null {
  const v = validateOp(op);
  if (!v.ok) return null;
  const seq = prev ? prev.seq + 1 : 0;
  const prevHash = prev ? prev.hash : GENESIS_HASH;
  const hash = entryHash(seq, prevHash, v.op);
  return hash === null ? null : { seq, prevHash, op: v.op, hash };
}

/** Verify a whole chain. Never throws; reports the first bad sequence number. */
export function verifyChain(entries: unknown, program?: Program): VerifyResult {
  const list = toCanonical(entries);
  if (!Array.isArray(list)) return { ok: false, badSeq: 0, reason: 'history_not_array' };
  let prevHash = GENESIS_HASH;
  for (let i = 0; i < list.length; i++) {
    const e = list[i] as Record<string, Json>;
    if (typeof e !== 'object' || e === null || Array.isArray(e) || Object.keys(e).length !== 4) {
      return { ok: false, badSeq: i, reason: 'entry_shape_invalid' };
    }
    if (e.seq !== i) return { ok: false, badSeq: i, reason: 'seq_gap_or_reorder' };
    if (e.prevHash !== prevHash) return { ok: false, badSeq: i, reason: 'prev_hash_mismatch' };
    if (typeof e.hash !== 'string' || !HEX64.test(e.hash)) return { ok: false, badSeq: i, reason: 'hash_malformed' };
    const v = validateOp(e.op);
    if (!v.ok) return { ok: false, badSeq: i, reason: v.reason };
    if (program !== undefined && v.op.program !== program) return { ok: false, badSeq: i, reason: 'program_mismatch' };
    if (entryHash(i, prevHash, v.op) !== e.hash) return { ok: false, badSeq: i, reason: 'hash_mismatch' };
    prevHash = e.hash;
  }
  return { ok: true, length: list.length, headHash: prevHash };
}
