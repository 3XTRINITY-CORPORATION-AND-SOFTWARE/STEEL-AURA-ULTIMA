import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkBudget, computeSkewMs } from "./budget.ts";
import { recommendMode } from "./governor.ts";
import {
  SYNC_CONTRACT_DEFAULT_FRAME_MS,
  SYNC_CONTRACT_DEFAULT_LIMIT_MS,
  SYNC_CONTRACT_MAX_NORMALIZED_SKEW,
  SYNC_BUDGET_MS,
  accountEwmaRtt,
  accountPingBudget,
  canonicalJson,
  evaluateGovernor,
  evaluateSkewBudget,
  InjectedClock,
  isFiniteNumber,
  measureInjectedPing,
  replayTicks,
  safeNormalizeSkew,
} from "./sync-contract.ts";

/**
 * Unit under test: milliseconds.
 * Contract: abs(skewMs / frameMs) ≤ 0.2
 * Default frameMs = 1000 → ±200ms hard ceiling.
 */
const FRAME_MS = SYNC_CONTRACT_DEFAULT_FRAME_MS;
const LIMIT_MS = SYNC_CONTRACT_DEFAULT_LIMIT_MS;

const SEED_IN = [0, 50, -50, 199, -199, 200, -200];
const SEED_OUT = [201, -201, 200.1, -200.1];

describe("sync-contract unit + ±0.2 rule", () => {
  it("states the unit as milliseconds and default frameMs=1000 → ±200ms", () => {
    assert.equal(FRAME_MS, 1000);
    assert.equal(SYNC_CONTRACT_MAX_NORMALIZED_SKEW, 0.2);
    assert.equal(LIMIT_MS, 200);
    assert.equal(SYNC_BUDGET_MS, 200);
    assert.equal(0.2 * 1000, 200);
  });

  it("safeNormalizeSkew: 200/1000 = 0.2, -200/1000 = -0.2", () => {
    assert.equal(safeNormalizeSkew(200), 0.2);
    assert.equal(safeNormalizeSkew(-200), -0.2);
    assert.equal(safeNormalizeSkew(0), 0);
  });
});

describe("seed vectors (default frameMs=1000)", () => {
  for (const skew of SEED_IN) {
    it(`in-budget skewMs=${skew}`, () => {
      const v = evaluateSkewBudget(skew);
      assert.equal(v.status, "ok");
      assert.equal(v.withinBudget, true);
      assert.equal(v.mode, "aligned");
      assert.equal(v.normalizedSkew, skew / FRAME_MS);
      assert.ok(Math.abs(v.normalizedSkew ?? 99) <= 0.2);
      // Delegates to existing checkBudget on valid input.
      const existing = checkBudget(skew);
      assert.equal(v.withinBudget, existing.withinBudget);
      assert.equal(v.mode, existing.mode);
    });
  }

  for (const skew of SEED_OUT) {
    it(`over-budget skewMs=${skew}`, () => {
      const v = evaluateSkewBudget(skew);
      assert.equal(v.status, "ok");
      assert.equal(v.withinBudget, false);
      assert.equal(v.mode, "safe_viz");
      assert.ok(Math.abs(skew / FRAME_MS) > 0.2);
      assert.equal(v.normalizedSkew, skew / FRAME_MS);
    });
  }

  it("ratio rule is not hard-coded to 200ms (frameMs=500 → ±100)", () => {
    assert.equal(evaluateSkewBudget(100, 500).withinBudget, true);
    assert.equal(evaluateSkewBudget(-100, 500).withinBudget, true);
    assert.equal(evaluateSkewBudget(100.1, 500).withinBudget, false);
    assert.equal(evaluateSkewBudget(-100.1, 500).mode, "safe_viz");
  });
});

describe("governor → safe_viz on budget breach", () => {
  it("breach with low cpu/glitch still yields safe_viz", () => {
    for (const skew of SEED_OUT) {
      const v = evaluateGovernor({
        skewMs: skew,
        cpuLoad: 0,
        glitchScore: 0,
      });
      assert.equal(v.mode, "safe_viz");
      assert.equal(v.withinBudget, false);
      assert.equal(v.status, "ok");
      assert.equal(
        recommendMode({ skewMs: skew, cpuLoad: 0, glitchScore: 0 }),
        "safe_viz",
      );
    }
  });

  it("in-budget seed vectors with nominal load stay aligned", () => {
    for (const skew of SEED_IN) {
      const v = evaluateGovernor({
        skewMs: skew,
        cpuLoad: 0.1,
        glitchScore: 0.1,
      });
      assert.equal(v.mode, "aligned");
      assert.equal(v.withinBudget, true);
    }
  });

  it("high cpu or glitch degrades to safe_viz even when skew is in budget", () => {
    assert.equal(
      evaluateGovernor({ skewMs: 0, cpuLoad: 0.9, glitchScore: 0 }).mode,
      "safe_viz",
    );
    assert.equal(
      evaluateGovernor({ skewMs: 50, cpuLoad: 0.1, glitchScore: 0.6 }).mode,
      "safe_viz",
    );
  });
});

describe("deterministic injected clock ticks", () => {
  it("scripted advances yield exact tick counts", () => {
    const clock = new InjectedClock({
      tickMs: 10,
      origin: { monoMs: 0, wallMs: 1_000_000 },
    });
    assert.equal(clock.ticks(), 0);
    clock.advance(9);
    assert.equal(clock.ticks(), 0);
    clock.advance(1);
    assert.equal(clock.ticks(), 1);
    clock.set({ monoMs: 99, wallMs: 1_000_000 });
    assert.deepEqual(clock.snapshot(), {
      monoMs: 99,
      wallMs: 1_000_000,
      ticks: 9,
      uptimeMs: 99,
    });
  });

  it("replayTicks is deterministic across two independent runs", () => {
    const seq = [0, 9, 10, 25, 100];
    const a = replayTicks(seq, 10, 0);
    const b = replayTicks(seq, 10, 0);
    assert.equal(a.status, "ok");
    assert.deepEqual(a.ticks, [0, 0, 1, 2, 10]);
    assert.equal(canonicalJson(a), canonicalJson(b));
  });

  it("ignores non-finite set/advance and stays put", () => {
    const clock = new InjectedClock({ origin: { monoMs: 40, wallMs: 8 } });
    clock.set({ monoMs: NaN, wallMs: 1 });
    clock.advance(Infinity);
    clock.advance(Number.NaN, 4);
    assert.equal(clock.now(), 0);
    assert.equal(clock.wallNow(), 8);
    assert.equal(clock.ticks(), 0);
  });
});

describe("reproducible ping/budget accounting", () => {
  it("known fixture: tClient=1000, tKernel=1100, rtt=20 → skew=90, in-budget", () => {
    // oneWay=10, skew=1100-(1000+10)=90
    assert.equal(computeSkewMs(1000, 1100, 20), 90);
    const a = accountPingBudget({
      tClient: 1000,
      tKernel: 1100,
      rttMs: 20,
      cpuLoad: 0.1,
      glitchScore: 0,
    });
    assert.equal(a.status, "ok");
    assert.equal(a.skewMs, 90);
    assert.equal(a.oneWayMs, 10);
    assert.equal(a.withinBudget, true);
    assert.equal(a.mode, "aligned");
    assert.equal(a.compensationDelayMs, -45);
  });

  it("same inputs produce byte-identical canonical JSON", () => {
    const input = {
      tClient: 50_000,
      tKernel: 50_180,
      rttMs: 40,
      cpuLoad: 0.2,
      glitchScore: 0.1,
    };
    const first = accountPingBudget(input);
    const second = accountPingBudget({ ...input });
    assert.equal(canonicalJson(first), canonicalJson(second));
    // skew = 50180 - (50000 + 20) = 160, in budget
    assert.equal(first.skewMs, 160);
    assert.equal(first.withinBudget, true);
  });

  it("kernel 250ms ahead after rtt/2 is over budget and safe_viz", () => {
    // tClient=0, rtt=10, oneWay=5, tKernel=256 → skew=251 > 200
    const v = accountPingBudget({ tClient: 0, tKernel: 256, rttMs: 10 });
    assert.equal(v.skewMs, 251);
    assert.equal(v.withinBudget, false);
    assert.equal(v.mode, "safe_viz");
    assert.equal(v.compensationDelayMs, null);
  });

  it("measureInjectedPing is deterministic for a scripted clock", () => {
    const make = () => {
      const clock = new InjectedClock({
        origin: { monoMs: 0, wallMs: 10_000 },
      });
      return measureInjectedPing(clock, {
        simulatedOneWayMs: 15,
        tKernel: 10_040,
        cpuLoad: 0,
        glitchScore: 0,
      });
    };
    const a = make();
    const b = make();
    assert.equal(canonicalJson(a), canonicalJson(b));
    // rtt=30, oneWay=15, skew=10040-(10000+15)=25
    assert.equal(a.rttMs, 30);
    assert.equal(a.skewMs, 25);
    assert.equal(a.mode, "aligned");
  });

  it("accountEwmaRtt matches PingClock and is reproducible", () => {
    const a = accountEwmaRtt([100, 50], 0.5);
    const b = accountEwmaRtt([100, 50], 0.5);
    assert.equal(a.status, "ok");
    assert.equal(a.ewmaRttMs, 75);
    assert.equal(canonicalJson(a), canonicalJson(b));
  });
});

describe("fail-closed on NaN / Infinity / non-number (no throw)", () => {
  const badValues: unknown[] = [
    NaN,
    Infinity,
    -Infinity,
    "200",
    null,
    undefined,
    {},
    [],
    true,
    false,
  ];

  it("evaluateSkewBudget never throws and fail-closes on hostile skewMs", () => {
    for (const value of badValues) {
      let verdict;
      assert.doesNotThrow(() => {
        verdict = evaluateSkewBudget(value);
      });
      assert.equal(verdict.status, "fail_closed");
      assert.equal(verdict.withinBudget, false);
      assert.equal(verdict.mode, "safe_viz");
      assert.equal(verdict.normalizedSkew, null);
      assert.ok(verdict.reason);
    }
  });

  it("evaluateSkewBudget fail-closes on bad frameMs (including 0 and negative)", () => {
    for (const frameMs of [...badValues, 0, -1000]) {
      let verdict;
      assert.doesNotThrow(() => {
        verdict = evaluateSkewBudget(0, frameMs);
      });
      // undefined frameMs is the default 1000, which is valid
      if (frameMs === undefined) {
        assert.equal(verdict.status, "ok");
        assert.equal(verdict.withinBudget, true);
        continue;
      }
      assert.equal(verdict.status, "fail_closed");
      assert.equal(verdict.mode, "safe_viz");
    }
  });

  it("accountPingBudget fail-closes without throwing on bad stamps / rtt", () => {
    const bases = [
      { tClient: NaN, tKernel: 1, rttMs: 1 },
      { tClient: 1, tKernel: Infinity, rttMs: 1 },
      { tClient: 1, tKernel: 1, rttMs: -4 },
      { tClient: "1", tKernel: 1, rttMs: 1 },
      { tClient: 1, tKernel: null, rttMs: 1 },
      { tClient: 1, tKernel: 1, rttMs: {} },
      { tClient: 1, tKernel: 1, rttMs: 1, cpuLoad: NaN },
      { tClient: 1, tKernel: 1, rttMs: 1, glitchScore: "high" },
    ];
    for (const input of bases) {
      let v;
      assert.doesNotThrow(() => {
        v = accountPingBudget(input);
      });
      assert.equal(v.status, "fail_closed");
      assert.equal(v.mode, "safe_viz");
      assert.equal(v.withinBudget, false);
    }
  });

  it("evaluateGovernor fail-closes on invalid load / skew without throwing", () => {
    const cases = [
      { skewMs: NaN, cpuLoad: 0, glitchScore: 0 },
      { skewMs: 0, cpuLoad: Infinity, glitchScore: 0 },
      { skewMs: 0, cpuLoad: 0, glitchScore: true },
      { skewMs: "0", cpuLoad: 0, glitchScore: 0 },
    ];
    for (const input of cases) {
      let v;
      assert.doesNotThrow(() => {
        v = evaluateGovernor(input);
      });
      assert.equal(v.status, "fail_closed");
      assert.equal(v.mode, "safe_viz");
    }
  });

  it("accountEwmaRtt fail-closes instead of throwing on bad samples", () => {
    let nan;
    let neg;
    let typ;
    assert.doesNotThrow(() => {
      nan = accountEwmaRtt([10, NaN], 0.2);
      neg = accountEwmaRtt([-1], 0.2);
      typ = accountEwmaRtt("nope", 0.2);
    });
    assert.equal(nan.status, "fail_closed");
    assert.equal(neg.status, "fail_closed");
    assert.equal(typ.status, "fail_closed");
  });

  it("replayTicks fail-closes on hostile sequences", () => {
    let v;
    assert.doesNotThrow(() => {
      v = replayTicks([0, Infinity], 1);
    });
    assert.equal(v.status, "fail_closed");
    assert.deepEqual(v.ticks, []);
  });

  it("isFiniteNumber rejects the hostile set", () => {
    for (const value of badValues) {
      assert.equal(isFiniteNumber(value), false);
    }
    assert.equal(isFiniteNumber(0), true);
    assert.equal(isFiniteNumber(200.1), true);
  });
});
