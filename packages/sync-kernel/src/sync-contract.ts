/**
 * Sync-kernel budget contract facade (L15).
 *
 * Unit: milliseconds. The published rule is
 *   abs(skewMs / frameMs) ≤ 0.2
 * with default frameMs = 1000, i.e. a ±200ms hard ceiling
 * (see contracts/SYNC.md and docs/contracts/sync-budget.v1.md).
 *
 * This module imports existing clock / budget / governor / ping helpers
 * and does not rewrite them. Public functions fail closed on
 * NaN / Infinity / non-number input and never throw to callers.
 */

import {
  checkBudget,
  computeSkewMs,
  normalizeSkew,
} from "./budget.ts";
import { recommendMode } from "./governor.ts";
import { PingClock } from "./ping-clock.ts";
import {
  compensationDelayMs,
  SYNC_BUDGET_MS,
  withinBudget,
} from "./sync-budget.ts";
import {
  DEFAULT_BUDGET,
  DEFAULT_FRAME_MS,
  type SyncBudgetConfig,
  type SyncMode,
} from "./types.ts";
import type { SyncClockSnapshot } from "./clock.ts";

/** Contract max |skewMs / frameMs|. Spec: 0.2 */
export const SYNC_CONTRACT_MAX_NORMALIZED_SKEW = 0.2;

/** Default frame length used to normalize skew (ms). Spec: 1000. */
export const SYNC_CONTRACT_DEFAULT_FRAME_MS = DEFAULT_FRAME_MS;

/**
 * Default absolute ceiling in milliseconds when frameMs is the default 1000.
 * 0.2 * 1000 = 200. Named so tests can state the unit explicitly.
 */
export const SYNC_CONTRACT_DEFAULT_LIMIT_MS =
  SYNC_CONTRACT_MAX_NORMALIZED_SKEW * SYNC_CONTRACT_DEFAULT_FRAME_MS;

export type ContractStatus = "ok" | "fail_closed";

export type SyncContractVerdict = {
  status: ContractStatus;
  reason: string | null;
  skewMs: number | null;
  frameMs: number | null;
  maxNormalizedSkew: number;
  normalizedSkew: number | null;
  withinBudget: boolean;
  mode: SyncMode;
};

export type ContractPingInput = {
  tClient?: unknown;
  tKernel?: unknown;
  rttMs?: unknown;
  cpuLoad?: unknown;
  glitchScore?: unknown;
  frameMs?: unknown;
  maxNormalizedSkew?: unknown;
};

export type ContractPingAccount = SyncContractVerdict & {
  tClient: number | null;
  tKernel: number | null;
  rttMs: number | null;
  oneWayMs: number | null;
  cpuLoad: number | null;
  glitchScore: number | null;
  compensationDelayMs: number | null;
};

export type GovernorContractInput = {
  skewMs?: unknown;
  cpuLoad?: unknown;
  glitchScore?: unknown;
  frameMs?: unknown;
  maxNormalizedSkew?: unknown;
  cpuSoftLimit?: unknown;
  glitchSoftLimit?: unknown;
};

export type GovernorContractVerdict = SyncContractVerdict & {
  cpuLoad: number | null;
  glitchScore: number | null;
};

export type EwmaAccount = {
  status: ContractStatus;
  reason: string | null;
  alpha: number | null;
  count: number;
  ewmaRttMs: number | null;
  samples: number[];
};

export type InjectedTime = {
  monoMs: number;
  wallMs: number;
};

const FAIL_MODE: SyncMode = "safe_viz";

function failVerdict(
  reason: string,
  extras: Partial<SyncContractVerdict> = {},
): SyncContractVerdict {
  return Object.freeze({
    status: "fail_closed",
    reason,
    skewMs: extras.skewMs ?? null,
    frameMs: extras.frameMs ?? null,
    maxNormalizedSkew:
      extras.maxNormalizedSkew ?? SYNC_CONTRACT_MAX_NORMALIZED_SKEW,
    normalizedSkew: extras.normalizedSkew ?? null,
    withinBudget: false,
    mode: FAIL_MODE,
  });
}

/** True only for a finite JS number (rejects NaN, Infinity, and non-numbers). */
export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}

function invalidNumberReason(label: string, value: unknown): string {
  if (typeof value !== "number") return `invalid_type_${label}`;
  if (Number.isNaN(value)) return `nan_${label}`;
  if (value === Infinity || value === -Infinity) return `non_finite_${label}`;
  return `invalid_${label}`;
}

function readNumber(
  value: unknown,
  label: string,
): { ok: true; value: number } | { ok: false; reason: string } {
  if (!isFiniteNumber(value)) {
    return { ok: false, reason: invalidNumberReason(label, value) };
  }
  return { ok: true, value };
}

function readOptionalNumber(
  value: unknown,
  label: string,
  fallback: number,
): { ok: true; value: number } | { ok: false; reason: string } {
  if (value === undefined) return { ok: true, value: fallback };
  return readNumber(value, label);
}

/**
 * Normalize skew against frameMs without throwing.
 * Invalid input yields null rather than NaN or a thrown error.
 */
export function safeNormalizeSkew(
  skewMs: unknown,
  frameMs: unknown = SYNC_CONTRACT_DEFAULT_FRAME_MS,
): number | null {
  if (!isFiniteNumber(skewMs)) return null;
  if (!isPositiveFinite(frameMs)) return null;
  return normalizeSkew(skewMs, frameMs);
}

/**
 * Evaluate the ±0.2 budget for an already-computed skew.
 * Default frameMs=1000 → |skewMs| ≤ 200 is in-budget; 200.1 and ±201 are out.
 * Delegates the comparison to existing `checkBudget` once inputs are valid.
 */
export function evaluateSkewBudget(
  skewMs: unknown,
  frameMs: unknown = SYNC_CONTRACT_DEFAULT_FRAME_MS,
  maxNormalizedSkew: unknown = SYNC_CONTRACT_MAX_NORMALIZED_SKEW,
): SyncContractVerdict {
  const skew = readNumber(skewMs, "skewMs");
  if (!skew.ok) return failVerdict(skew.reason);

  const frame = readOptionalNumber(
    frameMs,
    "frameMs",
    SYNC_CONTRACT_DEFAULT_FRAME_MS,
  );
  if (!frame.ok) return failVerdict(frame.reason);
  if (!(frame.value > 0)) {
    return failVerdict("frameMs_not_positive", { frameMs: frame.value });
  }

  const maxN = readOptionalNumber(
    maxNormalizedSkew,
    "maxNormalizedSkew",
    SYNC_CONTRACT_MAX_NORMALIZED_SKEW,
  );
  if (!maxN.ok) return failVerdict(maxN.reason, { frameMs: frame.value });
  if (!(maxN.value >= 0)) {
    return failVerdict("maxNormalizedSkew_negative", {
      frameMs: frame.value,
      maxNormalizedSkew: maxN.value,
    });
  }

  const budget: SyncBudgetConfig = {
    ...DEFAULT_BUDGET,
    frameMs: frame.value,
    maxNormalizedSkew: maxN.value,
  };
  const check = checkBudget(skew.value, budget);
  return Object.freeze({
    status: "ok" as const,
    reason: null,
    skewMs: check.skewMs,
    frameMs: frame.value,
    maxNormalizedSkew: maxN.value,
    normalizedSkew: check.normalizedSkew,
    withinBudget: check.withinBudget,
    mode: check.mode,
  });
}

/**
 * Compute official-contract skew
 *   skewMs = tKernel - (tClient + rttMs / 2)
 * then apply the ±0.2 budget. Never throws.
 */
export function accountPingBudget(input: ContractPingInput = {}): ContractPingAccount {
  const tClient = readNumber(input.tClient, "tClient");
  const tKernel = readNumber(input.tKernel, "tKernel");
  const rtt = readNumber(input.rttMs, "rttMs");

  const failPing = (reason: string): ContractPingAccount =>
    Object.freeze({
      ...failVerdict(reason),
      tClient: tClient.ok ? tClient.value : null,
      tKernel: tKernel.ok ? tKernel.value : null,
      rttMs: rtt.ok ? rtt.value : null,
      oneWayMs: null,
      cpuLoad: null,
      glitchScore: null,
      compensationDelayMs: null,
    });

  if (!tClient.ok) return failPing(tClient.reason);
  if (!tKernel.ok) return failPing(tKernel.reason);
  if (!rtt.ok) return failPing(rtt.reason);
  if (rtt.value < 0) return failPing("rttMs_negative");

  const cpu = readOptionalNumber(input.cpuLoad, "cpuLoad", 0);
  if (!cpu.ok) return failPing(cpu.reason);
  const glitch = readOptionalNumber(input.glitchScore, "glitchScore", 0);
  if (!glitch.ok) return failPing(glitch.reason);

  const skewMs = computeSkewMs(tClient.value, tKernel.value, rtt.value);
  const verdict = evaluateSkewBudget(
    skewMs,
    input.frameMs,
    input.maxNormalizedSkew,
  );
  if (verdict.status === "fail_closed") {
    return Object.freeze({
      ...verdict,
      tClient: tClient.value,
      tKernel: tKernel.value,
      rttMs: rtt.value,
      oneWayMs: rtt.value / 2,
      cpuLoad: cpu.value,
      glitchScore: glitch.value,
      compensationDelayMs: null,
    });
  }

  const mode = recommendMode({
    skewMs,
    cpuLoad: cpu.value,
    glitchScore: glitch.value,
    budget: {
      frameMs: verdict.frameMs ?? SYNC_CONTRACT_DEFAULT_FRAME_MS,
      maxNormalizedSkew: verdict.maxNormalizedSkew,
    },
  });

  const ceilingMs =
    (verdict.frameMs ?? SYNC_CONTRACT_DEFAULT_FRAME_MS) *
    verdict.maxNormalizedSkew;
  const delay = compensationDelayMs(skewMs, ceilingMs);

  return Object.freeze({
    ...verdict,
    withinBudget: verdict.withinBudget,
    mode,
    tClient: tClient.value,
    tKernel: tKernel.value,
    rttMs: rtt.value,
    oneWayMs: rtt.value / 2,
    cpuLoad: cpu.value,
    glitchScore: glitch.value,
    compensationDelayMs: delay,
  });
}

/**
 * Governor recommendation with fail-closed validation.
 * Budget breach (or invalid input) → safe_viz. Kernel stays audio SoT.
 */
export function evaluateGovernor(
  input: GovernorContractInput = {},
): GovernorContractVerdict {
  const failGov = (
    reason: string,
    extras: Partial<GovernorContractVerdict> = {},
  ): GovernorContractVerdict =>
    Object.freeze({
      ...failVerdict(reason, extras),
      cpuLoad: extras.cpuLoad ?? null,
      glitchScore: extras.glitchScore ?? null,
    });

  const skew = readNumber(input.skewMs, "skewMs");
  if (!skew.ok) return failGov(skew.reason);

  const cpu = readOptionalNumber(input.cpuLoad, "cpuLoad", 0);
  if (!cpu.ok) return failGov(cpu.reason);
  const glitch = readOptionalNumber(input.glitchScore, "glitchScore", 0);
  if (!glitch.ok) return failGov(glitch.reason);

  const verdict = evaluateSkewBudget(
    skew.value,
    input.frameMs,
    input.maxNormalizedSkew,
  );
  if (verdict.status === "fail_closed") {
    return Object.freeze({
      ...verdict,
      cpuLoad: cpu.value,
      glitchScore: glitch.value,
    });
  }

  const cpuSoft = readOptionalNumber(
    input.cpuSoftLimit,
    "cpuSoftLimit",
    DEFAULT_BUDGET.cpuSoftLimit,
  );
  if (!cpuSoft.ok) return failGov(cpuSoft.reason, { ...verdict, cpuLoad: cpu.value, glitchScore: glitch.value });
  const glitchSoft = readOptionalNumber(
    input.glitchSoftLimit,
    "glitchSoftLimit",
    DEFAULT_BUDGET.glitchSoftLimit,
  );
  if (!glitchSoft.ok) {
    return failGov(glitchSoft.reason, {
      ...verdict,
      cpuLoad: cpu.value,
      glitchScore: glitch.value,
    });
  }

  const mode = recommendMode({
    skewMs: skew.value,
    cpuLoad: cpu.value,
    glitchScore: glitch.value,
    budget: {
      frameMs: verdict.frameMs ?? SYNC_CONTRACT_DEFAULT_FRAME_MS,
      maxNormalizedSkew: verdict.maxNormalizedSkew,
      cpuSoftLimit: cpuSoft.value,
      glitchSoftLimit: glitchSoft.value,
    },
  });

  return Object.freeze({
    ...verdict,
    mode,
    withinBudget: verdict.withinBudget,
    cpuLoad: cpu.value,
    glitchScore: glitch.value,
  });
}

/**
 * Reproducible EWMA RTT accounting via existing PingClock.
 * Same (alpha, samples) → identical ewmaRttMs. Invalid input fail-closes
 * instead of throwing (PingClock.recordRtt throws on non-finite / negative).
 */
export function accountEwmaRtt(
  samples: unknown,
  alpha: unknown = 0.2,
): EwmaAccount {
  const fail = (reason: string, extra: Partial<EwmaAccount> = {}): EwmaAccount =>
    Object.freeze({
      status: "fail_closed",
      reason,
      alpha: extra.alpha ?? null,
      count: extra.count ?? 0,
      ewmaRttMs: null,
      samples: extra.samples ?? [],
    });

  const a = readNumber(alpha, "alpha");
  if (!a.ok) return fail(a.reason);
  if (a.value < 0 || a.value > 1) return fail("alpha_out_of_range", { alpha: a.value });
  if (!Array.isArray(samples)) return fail("invalid_type_samples", { alpha: a.value });

  const nums: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    const s = readNumber(samples[i], `sample_${i}`);
    if (!s.ok) return fail(s.reason, { alpha: a.value, samples: nums, count: nums.length });
    if (s.value < 0) {
      return fail("rttMs_negative", { alpha: a.value, samples: nums, count: nums.length });
    }
    nums.push(s.value);
  }

  const clock = new PingClock({ alpha: a.value });
  for (const rtt of nums) clock.recordRtt(rtt, 0);
  return Object.freeze({
    status: "ok" as const,
    reason: null,
    alpha: a.value,
    count: clock.count,
    ewmaRttMs: clock.ewmaRttMs,
    samples: nums.slice(),
  });
}

/**
 * Deep-canonical JSON: key-sorted objects, no whitespace variance.
 * Used to prove same inputs → identical outputs.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src).sort()) {
    out[key] = canonicalize(src[key]);
  }
  return out;
}

/**
 * Injected dual clock for deterministic ticks.
 * Time only moves when `set` / `advance` is called — no Date.now / performance.now.
 * Snapshot shape matches existing SyncClockSnapshot.
 */
export class InjectedClock {
  readonly tickMs: number;
  private readonly originMono: number;
  private readonly originWall: number;
  private monoMs: number;
  private wallMs: number;

  constructor(opts: { tickMs?: number; origin?: InjectedTime } = {}) {
    const tick = opts.tickMs;
    this.tickMs = tick === undefined ? 1 : isPositiveFinite(tick) ? tick : 1;
    const origin = opts.origin ?? { monoMs: 0, wallMs: 0 };
    const mono = isFiniteNumber(origin.monoMs) ? origin.monoMs : 0;
    const wall = isFiniteNumber(origin.wallMs) ? origin.wallMs : 0;
    this.originMono = mono;
    this.originWall = wall;
    this.monoMs = mono;
    this.wallMs = wall;
  }

  /** Absolute injected times. Invalid values are ignored (clock unchanged). */
  set(time: InjectedTime): this {
    if (!isFiniteNumber(time.monoMs) || !isFiniteNumber(time.wallMs)) return this;
    this.monoMs = time.monoMs;
    this.wallMs = time.wallMs;
    return this;
  }

  /**
   * Advance monotonic time by deltaMonoMs.
   * Wall advances by the same amount unless deltaWallMs is supplied.
   * Invalid / non-finite deltas are ignored.
   */
  advance(deltaMonoMs: number, deltaWallMs?: number): this {
    if (!isFiniteNumber(deltaMonoMs)) return this;
    const wallDelta =
      deltaWallMs === undefined ? deltaMonoMs : deltaWallMs;
    if (!isFiniteNumber(wallDelta)) return this;
    this.monoMs += deltaMonoMs;
    this.wallMs += wallDelta;
    return this;
  }

  /** Monotonic ms since origin (SyncClock.now semantics). */
  now(): number {
    return this.monoMs - this.originMono;
  }

  /** Injected wall ms epoch. */
  wallNow(): number {
    return this.wallMs;
  }

  ticks(): number {
    const period = this.tickMs > 0 ? this.tickMs : 1;
    return Math.floor(this.now() / period);
  }

  uptime(): number {
    return this.now();
  }

  snapshot(): SyncClockSnapshot {
    const monoNow = this.now();
    const period = this.tickMs > 0 ? this.tickMs : 1;
    return {
      monoMs: monoNow,
      wallMs: this.wallNow(),
      ticks: Math.floor(monoNow / period),
      uptimeMs: monoNow,
    };
  }

  get originWallMs(): number {
    return this.originWall;
  }
}

/**
 * Replay a monotonic sequence on a fresh InjectedClock and return tick counts.
 * Same sequence + tickMs always yields the same tick array.
 */
export function replayTicks(
  monoSequence: unknown,
  tickMs: unknown = 1,
  originMono: unknown = 0,
): { status: ContractStatus; reason: string | null; ticks: number[]; snapshots: SyncClockSnapshot[] } {
  const fail = (reason: string) =>
    Object.freeze({
      status: "fail_closed" as const,
      reason,
      ticks: [] as number[],
      snapshots: [] as SyncClockSnapshot[],
    });

  const period = readOptionalNumber(tickMs, "tickMs", 1);
  if (!period.ok) return fail(period.reason);
  if (!(period.value > 0)) return fail("tickMs_not_positive");
  const origin = readOptionalNumber(originMono, "originMono", 0);
  if (!origin.ok) return fail(origin.reason);
  if (!Array.isArray(monoSequence)) return fail("invalid_type_monoSequence");

  const clock = new InjectedClock({
    tickMs: period.value,
    origin: { monoMs: origin.value, wallMs: 0 },
  });
  const ticks: number[] = [];
  const snapshots: SyncClockSnapshot[] = [];
  for (let i = 0; i < monoSequence.length; i++) {
    const mono = readNumber(monoSequence[i], `mono_${i}`);
    if (!mono.ok) return fail(mono.reason);
    clock.set({ monoMs: mono.value, wallMs: 0 });
    ticks.push(clock.ticks());
    snapshots.push(clock.snapshot());
  }
  return Object.freeze({
    status: "ok" as const,
    reason: null,
    ticks,
    snapshots,
  });
}

/**
 * Deterministic ping measurement driven solely by an InjectedClock.
 * Optional one-way delay is applied with `clock.advance` (no real-time spin).
 */
export function measureInjectedPing(
  clock: InjectedClock,
  opts: {
    tKernel?: unknown;
    simulatedOneWayMs?: unknown;
    cpuLoad?: unknown;
    glitchScore?: unknown;
    frameMs?: unknown;
    maxNormalizedSkew?: unknown;
  } = {},
): ContractPingAccount {
  const failPing = (reason: string, tClient: number | null = null): ContractPingAccount =>
    Object.freeze({
      ...failVerdict(reason),
      tClient,
      tKernel: null,
      rttMs: null,
      oneWayMs: null,
      cpuLoad: null,
      glitchScore: null,
      compensationDelayMs: null,
    });

  if (!(clock instanceof InjectedClock)) return failPing("invalid_type_clock");

  const tSendMono = clock.now();
  const tClient = clock.wallNow();

  if (opts.simulatedOneWayMs !== undefined) {
    const delay = readNumber(opts.simulatedOneWayMs, "simulatedOneWayMs");
    if (!delay.ok) return failPing(delay.reason, tClient);
    if (delay.value < 0) return failPing("simulatedOneWayMs_negative", tClient);
    // Out and back: two one-way legs so rttMs = 2 * oneWay, as in measurePing.
    clock.advance(delay.value * 2, 0);
  }

  const tKernel = opts.tKernel === undefined ? clock.wallNow() : opts.tKernel;
  const rttMs = Math.max(0, clock.now() - tSendMono);

  return accountPingBudget({
    tClient,
    tKernel,
    rttMs,
    cpuLoad: opts.cpuLoad,
    glitchScore: opts.glitchScore,
    frameMs: opts.frameMs,
    maxNormalizedSkew: opts.maxNormalizedSkew,
  });
}

/** Re-export the existing 200ms helper so tests can compare units side by side. */
export { SYNC_BUDGET_MS, withinBudget };
