import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  MIN_CHANNELS,
  OUTPUT_CHANNELS,
  GAIN_MIN,
  GAIN_MAX,
  PAN_MIN,
  PAN_MAX,
  PEAK_MIN,
  PEAK_MAX,
  RMS_MIN,
  RMS_MAX,
  CLIP_MIN,
  CLIP_MAX,
  runMixContract,
  digestMixOutput,
} from "./mix-contract.ts";
import { DEFAULT_CHANNEL_IDS } from "./types.ts";

const FRAMES = 8;

function samples(values: number[]): Float32Array {
  return Float32Array.from(values);
}

function constant(n: number, value: number): Float32Array {
  return new Float32Array(n).fill(value);
}

function ten(overrides: Array<Record<string, unknown> | undefined> = []) {
  return Array.from({ length: MIN_CHANNELS }, (_, i) => {
    const base: Record<string, unknown> = {
      id: DEFAULT_CHANNEL_IDS[i],
      buffer: constant(FRAMES, 0),
      gain: 1,
      pan: 0,
    };
    return { ...base, ...(overrides[i] ?? {}) };
  });
}

function assertOk(result: ReturnType<typeof runMixContract>) {
  assert.equal(result.status, "ok", result.reason ?? "expected ok");
  assert.equal(result.reason, null);
  assert.ok(result.output instanceof Float32Array);
  assert.equal(result.output!.length, result.frameCount * OUTPUT_CHANNELS);
  assert.equal(result.outputChannels, OUTPUT_CHANNELS);
  assert.ok(result.digest !== null && /^[0-9a-f]{64}$/.test(result.digest));
  assert.ok(result.meters);
  assert.ok(result.meters!.peak >= PEAK_MIN && result.meters!.peak <= PEAK_MAX);
  assert.ok(result.meters!.rms >= RMS_MIN && result.meters!.rms <= RMS_MAX);
  for (const x of result.output!) {
    assert.ok(x >= CLIP_MIN && x <= CLIP_MAX);
  }
}

describe("mix-10ch contract: channel count", () => {
  it("mixes 10 channels and reports ok", () => {
    const result = runMixContract({
      channels: ten([
        { buffer: constant(FRAMES, 0.2) },
        { buffer: constant(FRAMES, 0.1) },
      ]),
    });
    assertOk(result);
    assert.equal(result.channelCount, 10);
    assert.equal(result.frameCount, FRAMES);
    assert.equal(result.silent, false);
    assert.equal(result.clippedSampleCount, 0);
  });

  it("accepts more than 10 channels", () => {
    const channels = ten();
    channels.push({ id: "extra", buffer: constant(FRAMES, 0.05), gain: 1, pan: 0 });
    const result = runMixContract({ channels });
    assertOk(result);
    assert.equal(result.channelCount, 11);
  });

  it("fails closed when fewer than 10 channels", () => {
    const result = runMixContract({
      channels: ten().slice(0, 9),
    });
    assert.equal(result.status, "fail_closed");
    assert.match(result.reason ?? "", /≥10/);
    assert.equal(result.output, null);
    assert.equal(result.digest, null);
    assert.equal(result.channelCount, 9);
  });
});

describe("mix-10ch contract: bound violations fail closed", () => {
  it("rejects gain and pan outside their ranges", () => {
    const lowGain = runMixContract({ channels: ten([{ gain: GAIN_MIN - 0.01 }]) });
    const highGain = runMixContract({ channels: ten([{ gain: GAIN_MAX + 0.01 }]) });
    const lowPan = runMixContract({ channels: ten([{ pan: PAN_MIN - 0.01 }]) });
    const highPan = runMixContract({ channels: ten([{ pan: PAN_MAX + 0.01 }]) });
    const highMaster = runMixContract({
      channels: ten(),
      masterGain: 1.5,
    });
    for (const r of [lowGain, highGain, lowPan, highPan, highMaster]) {
      assert.equal(r.status, "fail_closed");
      assert.match(r.reason ?? "", /outside/);
      assert.equal(r.output, null);
      assert.equal(r.digest, null);
    }
  });

  it("rejects NaN, Infinity, and wrong types without throwing", () => {
    const hostile = [
      undefined,
      null,
      42,
      "mix",
      [],
      { channels: null },
      { channels: ten([{ gain: Number.NaN }]) },
      { channels: ten([{ gain: Number.POSITIVE_INFINITY }]) },
      { channels: ten([{ pan: Number.NEGATIVE_INFINITY }]) },
      { channels: ten([{ buffer: samples([0, Number.NaN, 0, 0, 0, 0, 0, 0]) }]) },
      { channels: ten([{ buffer: samples([Number.POSITIVE_INFINITY, 0, 0, 0, 0, 0, 0, 0]) }]) },
      { channels: ten([{ gain: "1" as unknown as number }]) },
      { channels: ten([{ mute: "yes" as unknown as boolean }]) },
      { channels: ten([{ buffer: "wav" as unknown as number[] }]) },
      { channels: ten([{ id: 1 as unknown as string }]) },
      { channels: ["kick"] },
    ];
    for (const input of hostile) {
      const result = runMixContract(input);
      assert.equal(result.status, "fail_closed", `expected fail_closed for ${String(input)}`);
      assert.equal(result.output, null);
      assert.equal(result.digest, null);
    }
  });

  it("rejects mismatched buffer lengths", () => {
    const result = runMixContract({
      channels: ten([{ buffer: constant(FRAMES, 0) }, { buffer: constant(FRAMES + 2, 0) }]),
    });
    assert.equal(result.status, "fail_closed");
    assert.match(result.reason ?? "", /mismatched buffer length/);
    assert.equal(result.output, null);
  });
});

describe("mix-10ch contract: reproducibility", () => {
  it("same input yields the same digest; different input yields a different digest", () => {
    const mk = (kick: number) =>
      runMixContract({
        channels: ten([
          { buffer: samples([kick, 0.1, -0.2, 0.3, 0, 0, 0.05, -0.05]) },
          { buffer: samples([0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05]), pan: -0.25 },
        ]),
      });
    const a = mk(0.4);
    const b = mk(0.4);
    const c = mk(0.41);
    assertOk(a);
    assertOk(b);
    assertOk(c);
    assert.equal(a.digest, b.digest);
    assert.notEqual(a.digest, c.digest);
    assert.deepEqual(Array.from(a.output!), Array.from(b.output!));
    assert.equal(a.digest, digestMixOutput(a.output!, a.frameCount));
  });
});

describe("mix-10ch contract: silence", () => {
  it("all-zero buffers are silent with a stable zero digest", () => {
    const a = runMixContract({ channels: ten() });
    const b = runMixContract({ channels: ten() });
    assertOk(a);
    assertOk(b);
    assert.equal(a.silent, true);
    assert.equal(a.clippedSampleCount, 0);
    assert.equal(a.meters!.peak, 0);
    assert.equal(a.meters!.rms, 0);
    assert.ok(a.output!.every((x) => x === 0 && !Object.is(x, -0)));
    assert.equal(a.digest, b.digest);
  });

  it("master mute and all-muted channels yield silence", () => {
    const live = ten([{ buffer: constant(FRAMES, 0.5) }]);
    const mutedMaster = runMixContract({ channels: live, masterMute: true });
    const allMuted = runMixContract({
      channels: ten().map((ch) => ({ ...ch, mute: true, buffer: constant(FRAMES, 0.5) })),
    });
    assertOk(mutedMaster);
    assertOk(allMuted);
    assert.equal(mutedMaster.silent, true);
    assert.equal(allMuted.silent, true);
    assert.ok(mutedMaster.output!.every((x) => x === 0));
    assert.equal(mutedMaster.digest, allMuted.digest);
  });
});

describe("mix-10ch contract: clipping", () => {
  it("hard-clips the sum to [-1, 1] and counts clipped samples", () => {
    // Two channels at 0.8, pan center: each side gets 0.8*0.5 + 0.8*0.5 = 0.8 (no clip).
    // Push past 1: two channels at 1.0 with values 1.0 → each side sums to 1.0 (boundary, no clip).
    // Three channels at 1.0, value 1.0 → each side sums to 1.5 and clips.
    const channels = ten([
      { buffer: constant(FRAMES, 1), gain: 1, pan: 0 },
      { buffer: constant(FRAMES, 1), gain: 1, pan: 0 },
      { buffer: constant(FRAMES, 1), gain: 1, pan: 0 },
    ]);
    const result = runMixContract({ channels });
    assertOk(result);
    assert.equal(result.silent, false);
    // 8 frames * 2 sides all exceed 1
    assert.equal(result.clippedSampleCount, FRAMES * OUTPUT_CHANNELS);
    assert.ok(result.output!.every((x) => x === 1));
    assert.equal(result.meters!.peak, 1);
    assert.ok(result.meters!.peakPreClip > 1);
    assert.equal(result.meters!.peakPreClip, 1.5);
  });

  it("does not count samples that sit exactly on the clip boundary", () => {
    // One channel, pan hard left: left = 1 * 0.5 * (1 - (-1)) * 1 = 1, right = 0.
    const result = runMixContract({
      channels: ten([{ buffer: constant(FRAMES, 1), pan: -1 }]),
    });
    assertOk(result);
    assert.equal(result.clippedSampleCount, 0);
    for (let i = 0; i < FRAMES; i++) {
      assert.equal(result.output![i * 2], 1);
      assert.equal(result.output![i * 2 + 1], 0);
    }
  });
});

describe("mix-10ch contract: mute / solo", () => {
  it("solo isolates a channel; mute on a soloed channel silences the mix", () => {
    const kickBuf = samples([0.4, -0.4, 0.2, -0.2, 0.1, -0.1, 0.05, -0.05]);
    const snareBuf = samples([0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9]);

    const soloKick = runMixContract({
      channels: ten([
        { buffer: kickBuf, solo: true, pan: 0 },
        { buffer: snareBuf, pan: 0 },
      ]),
    });
    const kickOnly = runMixContract({
      channels: ten([{ buffer: kickBuf, pan: 0 }]),
    });
    const soloMutedKick = runMixContract({
      channels: ten([
        { buffer: kickBuf, solo: true, mute: true },
        { buffer: snareBuf },
      ]),
    });

    assertOk(soloKick);
    assertOk(kickOnly);
    assertOk(soloMutedKick);
    assert.equal(soloKick.digest, kickOnly.digest);
    assert.deepEqual(Array.from(soloKick.output!), Array.from(kickOnly.output!));
    assert.equal(soloMutedKick.silent, true);
    assert.notEqual(soloKick.digest, soloMutedKick.digest);

    // Expected pan-center: L=R = sample * 0.5
    for (let i = 0; i < FRAMES; i++) {
      assert.equal(soloKick.output![i * 2], kickBuf[i]! * 0.5);
      assert.equal(soloKick.output![i * 2 + 1], kickBuf[i]! * 0.5);
    }
  });
});

describe("mix-10ch contract: never throws", () => {
  it("returns a result object for hostile callers", () => {
    assert.doesNotThrow(() => runMixContract(undefined));
    assert.doesNotThrow(() => runMixContract({ channels: ten().slice(0, 2) }));
    const r = runMixContract({ channels: ten([{ gain: Number.NaN }]) });
    assert.equal(r.status, "fail_closed");
  });
});
