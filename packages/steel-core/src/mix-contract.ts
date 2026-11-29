/**
 * mix-10ch.v1 contract layer over MixEngine.
 *
 * Mixes inline fixture buffers (≥10 channels) into interleaved stereo,
 * applies mute/solo/gain/pan/master via MixEngine, hard-clips, meters,
 * and returns a stable SHA-256 digest. Never throws to callers on bad
 * input — bound, type, length, and finiteness violations fail closed.
 *
 * Policies (locked for this module):
 * - Silence: output is silent iff every sample is IEEE +0. Master mute,
 *   or every channel inaudible under mute/solo, yields a zero-filled
 *   buffer of the input frame length. Exact zeros only; no epsilon.
 * - Clipping: after the sum, each sample with |x| > 1 is hard-clipped
 *   to [-1, 1]. clippedSampleCount is the number of pre-clip samples
 *   (L and R counted separately) that were outside that range.
 *   −0 is normalized to +0 so digests stay stable.
 * - Pan (linear constant-gain): left = 0.5*(1-pan), right = 0.5*(1+pan).
 * - Digest: SHA-256 hex of little-endian bytes
 *   u32le frameCount || u32le outputChannelCount (2) ||
 *   float32le interleaved post-clip L,R samples.
 */

import { createHash } from "node:crypto";
import {
  MixEngine,
  MIN_CHANNELS,
} from "./mix-engine.ts";
import { DEFAULT_CHANNEL_IDS, type ChannelId } from "./types.ts";

export { MIN_CHANNELS };

export const MIX_CONTRACT_ID = "mix-10ch.v1" as const;
export const OUTPUT_CHANNELS = 2 as const;
export const GAIN_MIN = 0;
export const GAIN_MAX = 1;
export const PAN_MIN = -1;
export const PAN_MAX = 1;
export const CLIP_MIN = -1;
export const CLIP_MAX = 1;
export const PEAK_MIN = 0;
export const PEAK_MAX = 1;
export const RMS_MIN = 0;
export const RMS_MAX = 1;

export const SILENCE_POLICY =
  "Silent iff every post-clip output sample is IEEE +0. Master mute or all channels inaudible (mute/solo) yields zeros of the input frame length. No amplitude epsilon.";
export const CLIP_POLICY =
  "Hard clip each summed sample with |x| > 1 to [-1, 1]. clippedSampleCount counts pre-clip L/R samples outside that range. −0 is stored as +0.";
export const PAN_LAW =
  "Linear constant-gain: leftCoeff = 0.5 * (1 - pan), rightCoeff = 0.5 * (1 + pan).";
export const DIGEST_ENCODING =
  "SHA-256 hex of little-endian u32 frameCount || u32 outputChannelCount (2) || float32 interleaved post-clip L,R samples.";

export type MixContractChannelIn = {
  id?: string;
  buffer: Float32Array | number[];
  gain?: number;
  pan?: number;
  mute?: boolean;
  solo?: boolean;
};

export type MixContractRequest = {
  channels: MixContractChannelIn[];
  masterGain?: number;
  masterMute?: boolean;
};

export type MixMeters = {
  /** Max |sample| of the wet stereo sum, before clip (may exceed 1). */
  peakPreClip: number;
  /** Max |sample| after hard clip; on ok this is in [PEAK_MIN, PEAK_MAX]. */
  peak: number;
  /** RMS of post-clip interleaved samples; on ok this is in [RMS_MIN, RMS_MAX]. */
  rms: number;
};

export type MixContractResult = {
  status: "ok" | "fail_closed";
  reason: string | null;
  output: Float32Array | null;
  frameCount: number;
  outputChannels: typeof OUTPUT_CHANNELS;
  clippedSampleCount: number;
  silent: boolean;
  meters: MixMeters | null;
  digest: string | null;
  channelCount: number;
};

type ParsedChannel = {
  id: ChannelId;
  samples: Float32Array;
  gain: number;
  pan: number;
  mute: boolean;
  solo: boolean;
};

function fail(
  reason: string,
  channelCount = 0,
  frameCount = 0,
): MixContractResult {
  return Object.freeze({
    status: "fail_closed",
    reason,
    output: null,
    frameCount,
    outputChannels: OUTPUT_CHANNELS,
    clippedSampleCount: 0,
    silent: false,
    meters: null,
    digest: null,
    channelCount,
  });
}

function readBounded(
  value: unknown,
  min: number,
  max: number,
  name: string,
  fallback: number,
): { ok: true; value: number } | { ok: false; reason: string } {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return { ok: false, reason: `${name} must be a finite number` };
  }
  if (value < min || value > max) {
    return { ok: false, reason: `${name} ${value} outside [${min}, ${max}]` };
  }
  return { ok: true, value };
}

function readBoolean(
  value: unknown,
  name: string,
  fallback: boolean,
): { ok: true; value: boolean } | { ok: false; reason: string } {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value !== "boolean") {
    return { ok: false, reason: `${name} must be a boolean` };
  }
  return { ok: true, value };
}

function readBuffer(
  value: unknown,
  label: string,
): { ok: true; samples: Float32Array } | { ok: false; reason: string } {
  if (value instanceof Float32Array) {
    for (let i = 0; i < value.length; i++) {
      if (!Number.isFinite(value[i])) {
        return {
          ok: false,
          reason: `${label} contains a non-finite sample at index ${i}`,
        };
      }
    }
    return { ok: true, samples: value };
  }
  if (Array.isArray(value)) {
    const samples = new Float32Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const x = value[i];
      if (typeof x !== "number" || !Number.isFinite(x)) {
        return {
          ok: false,
          reason: `${label} contains a non-finite or non-number sample at index ${i}`,
        };
      }
      samples[i] = x;
    }
    return { ok: true, samples };
  }
  return {
    ok: false,
    reason: `${label} buffer must be a Float32Array or an array of numbers`,
  };
}

function parseRequest(
  input: unknown,
): { ok: true; channels: ParsedChannel[]; masterGain: number; masterMute: boolean } | { ok: false; reason: string; channelCount: number } {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, reason: "request must be a plain object", channelCount: 0 };
  }
  const req = input as Record<string, unknown>;
  if (!Array.isArray(req.channels)) {
    return { ok: false, reason: "channels must be an array", channelCount: 0 };
  }
  const n = req.channels.length;
  if (n < MIN_CHANNELS) {
    return {
      ok: false,
      reason: `expected ≥${MIN_CHANNELS} channels (got ${n})`,
      channelCount: n,
    };
  }

  const masterGain = readBounded(req.masterGain, GAIN_MIN, GAIN_MAX, "masterGain", 1);
  if (!masterGain.ok) return { ok: false, reason: masterGain.reason, channelCount: n };
  const masterMute = readBoolean(req.masterMute, "masterMute", false);
  if (!masterMute.ok) return { ok: false, reason: masterMute.reason, channelCount: n };

  const channels: ParsedChannel[] = [];
  const seen = new Set<string>();
  let frameCount: number | null = null;

  for (let i = 0; i < n; i++) {
    const row = req.channels[i];
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      return { ok: false, reason: `channel ${i} must be an object`, channelCount: n };
    }
    const ch = row as Record<string, unknown>;
    let id: string;
    if (ch.id === undefined) {
      id = (DEFAULT_CHANNEL_IDS[i] as string | undefined) ?? `ch-${i + 1}`;
    } else if (typeof ch.id !== "string" || ch.id.length === 0) {
      return { ok: false, reason: `channel ${i} id must be a non-empty string`, channelCount: n };
    } else {
      id = ch.id;
    }
    if (seen.has(id)) {
      return { ok: false, reason: `duplicate channel id: ${id}`, channelCount: n };
    }
    seen.add(id);

    const buf = readBuffer(ch.buffer, `channel ${i}`);
    if (!buf.ok) return { ok: false, reason: buf.reason, channelCount: n };
    if (frameCount === null) frameCount = buf.samples.length;
    else if (buf.samples.length !== frameCount) {
      return {
        ok: false,
        reason: `mismatched buffer length at channel ${i} (got ${buf.samples.length}, expected ${frameCount})`,
        channelCount: n,
      };
    }

    const gain = readBounded(ch.gain, GAIN_MIN, GAIN_MAX, `channel ${i} gain`, 1);
    if (!gain.ok) return { ok: false, reason: gain.reason, channelCount: n };
    const pan = readBounded(ch.pan, PAN_MIN, PAN_MAX, `channel ${i} pan`, 0);
    if (!pan.ok) return { ok: false, reason: pan.reason, channelCount: n };
    const mute = readBoolean(ch.mute, `channel ${i} mute`, false);
    if (!mute.ok) return { ok: false, reason: mute.reason, channelCount: n };
    const solo = readBoolean(ch.solo, `channel ${i} solo`, false);
    if (!solo.ok) return { ok: false, reason: solo.reason, channelCount: n };

    channels.push({
      id,
      samples: buf.samples,
      gain: gain.value,
      pan: pan.value,
      mute: mute.value,
      solo: solo.value,
    });
  }

  return {
    ok: true,
    channels,
    masterGain: masterGain.value,
    masterMute: masterMute.value,
  };
}

function hardClip(x: number): { y: number; clipped: boolean } {
  if (x > CLIP_MAX) return { y: CLIP_MAX, clipped: true };
  if (x < CLIP_MIN) return { y: CLIP_MIN, clipped: true };
  return { y: x === 0 ? 0 : x, clipped: false };
}

/** Canonical little-endian encoding used by {@link digestMixOutput}. */
export function encodeMixDigestBytes(
  output: Float32Array,
  frameCount: number,
): Uint8Array {
  const bytes = new Uint8Array(8 + output.length * 4);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, frameCount, true);
  view.setUint32(4, OUTPUT_CHANNELS, true);
  for (let i = 0; i < output.length; i++) {
    view.setFloat32(8 + i * 4, output[i]!, true);
  }
  return bytes;
}

export function digestMixOutput(
  output: Float32Array,
  frameCount: number,
): string {
  return createHash("sha256")
    .update(encodeMixDigestBytes(output, frameCount))
    .digest("hex");
}

function mixParsed(
  channels: ParsedChannel[],
  masterGain: number,
  masterMute: boolean,
): MixContractResult {
  const ids = channels.map((c) => c.id);
  const engine = new MixEngine({ channelIds: ids, masterGain });
  engine.setMasterMute(masterMute);
  for (const ch of channels) {
    engine.setGain(ch.id, ch.gain);
    engine.setPan(ch.id, ch.pan);
    engine.setMute(ch.id, ch.mute);
    engine.setSolo(ch.id, ch.solo);
  }

  const frames = channels[0]!.samples.length;
  const contribs = channels.map((ch) => {
    const gain = engine.effectiveGain(ch.id);
    const pan = engine.getChannel(ch.id).pan;
    return {
      samples: ch.samples,
      left: gain * 0.5 * (1 - pan),
      right: gain * 0.5 * (1 + pan),
    };
  });

  const output = new Float32Array(frames * OUTPUT_CHANNELS);
  let clippedSampleCount = 0;
  let peakPreClip = 0;
  let peak = 0;
  let sumSq = 0;
  let silent = true;

  for (let i = 0; i < frames; i++) {
    let left = 0;
    let right = 0;
    for (const c of contribs) {
      const s = c.samples[i]!;
      left += s * c.left;
      right += s * c.right;
    }
    const absL = Math.abs(left);
    const absR = Math.abs(right);
    if (absL > peakPreClip) peakPreClip = absL;
    if (absR > peakPreClip) peakPreClip = absR;

    const cl = hardClip(left);
    const cr = hardClip(right);
    if (cl.clipped) clippedSampleCount += 1;
    if (cr.clipped) clippedSampleCount += 1;
    output[i * 2] = cl.y;
    output[i * 2 + 1] = cr.y;
    const pl = Math.abs(cl.y);
    const pr = Math.abs(cr.y);
    if (pl > peak) peak = pl;
    if (pr > peak) peak = pr;
    sumSq += cl.y * cl.y + cr.y * cr.y;
    if (cl.y !== 0 || cr.y !== 0) silent = false;
  }

  const rms = frames === 0 ? 0 : Math.sqrt(sumSq / (frames * OUTPUT_CHANNELS));
  if (frames === 0) silent = true;

  if (
    !Number.isFinite(peak) ||
    !Number.isFinite(rms) ||
    peak < PEAK_MIN ||
    peak > PEAK_MAX ||
    rms < RMS_MIN ||
    rms > RMS_MAX
  ) {
    return fail("post-clip peak/rms outside [0, 1]", channels.length, frames);
  }

  const meters: MixMeters = Object.freeze({ peakPreClip, peak, rms });
  const digest = digestMixOutput(output, frames);
  return Object.freeze({
    status: "ok",
    reason: null,
    output,
    frameCount: frames,
    outputChannels: OUTPUT_CHANNELS,
    clippedSampleCount,
    silent,
    meters,
    digest,
    channelCount: channels.length,
  });
}

/**
 * Run the mix-10ch contract. Accepts unknown input and never throws
 * on malformed, hostile, or out-of-range values — returns fail_closed.
 */
export function runMixContract(input: unknown): MixContractResult {
  try {
    const parsed = parseRequest(input);
    if (!parsed.ok) {
      return fail(parsed.reason, parsed.channelCount);
    }
    return mixParsed(parsed.channels, parsed.masterGain, parsed.masterMute);
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    return fail(`fail closed: ${message}`);
  }
}
