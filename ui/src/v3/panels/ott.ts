// Mosh OTT: the view maths for its panel, pure so it is unit-tested.
//
// The engine (src/plugins/moshfx/MoshOTTDsp.cpp, MoshOTTPlugin.cpp) splits the signal into
// three bands with two FIXED one-pole crossovers (120 Hz and 3.5 kHz), follows each band
// with a peak envelope, and moves each band's gain with a fixed law scaled by Amount:
// downward 4:1 above -20 dBFS (weighted 0.35), an upward lift inside -76..-38 dBFS
// (weighted 0.25), nothing in between. Every parameter is linear in its normalised value.
import type { OttMeter, Plugin, PluginMeterReading } from "../../types";
import { fmtDb, fmtFreq, fmtMs, param, physOf, type Range } from "./params";

export const OTT_RANGES = {
  amount: { min: 0, max: 1 },
  time: { min: 5, max: 500 },
  trim: { min: -12, max: 12 },
  mix: { min: 0, max: 1 },
  output: { min: -18, max: 6 },
} satisfies Record<string, Range>;

/** Param indices (MoshOTTPlugin.cpp:45-51). */
export const OTT_PARAM = { amount: 0, time: 1, low: 2, mid: 3, high: 4, mix: 5, output: 6 } as const;

/** The engine's defaults in physical units (MoshOTTPlugin.cpp:37-43). */
export const OTT_DEFAULTS = { amount: 0.12, time: 120, trim: 0, mix: 1, output: -1 } as const;

/** The fixed crossovers (MoshOTTDsp.cpp:66-67). */
export const OTT_SPLIT_HZ = { low: 120, high: 3500 } as const;

export type OttBandDef = { key: "low" | "mid" | "high"; label: string; range: string; title: string; param: number };
const LO = fmtFreq(OTT_SPLIT_HZ.low), HI = fmtFreq(OTT_SPLIT_HZ.high);
export const OTT_BANDS: readonly OttBandDef[] = [
  { key: "low", label: "Low", range: `< ${LO}`, title: `Low band: below ${LO}`, param: OTT_PARAM.low },
  { key: "mid", label: "Mid", range: `${LO}–${HI}`, title: `Mid band: ${LO} to ${HI}`, param: OTT_PARAM.mid },
  { key: "high", label: "High", range: `> ${HI}`, title: `High band: above ${HI}`, param: OTT_PARAM.high },
];

/** The fixed gain law's landmarks (MoshOTTDsp.cpp:16-34). */
export const OTT_THRESHOLD_DB = -20;
export const OTT_LIFT_WINDOW_DB = { lo: -76, hi: -38 } as const;
/** Amount at or below this takes the output-only path (MoshOTTDsp.cpp:57-64). */
export const OTT_AMOUNT_EPS = 0.0001;

/** The axis the band level bar spans (dBFS) and the bipolar gain bar's half-scale (dB):
 *  the law's largest movement is 5.25 dB down (0 dBFS envelope) and 4.275 dB up. */
export const OTT_LEVEL_AXIS = { min: -80, max: 0 } as const;
export const OTT_GAIN_SCALE_DB = 6;

/** The band gain (dB) the engine applies for an envelope level `levelDb`, Amount `amount`
 *  (0-1) and the band's trim: the exact law of MoshOTTDsp.cpp ottGainDb with the fixed
 *  upward 0.25 and downward 0.35 weights (MoshFxDsp.h:13-14). */
export function ottGainDb(levelDb: number, amount: number, trimDb = 0): number {
  const a = Math.min(1, Math.max(0, amount));
  let g = trimDb;
  if (levelDb > -20) {
    const compressed = -20 + (levelDb + 20) / 4;
    g += (compressed - levelDb) * 0.35 * a;
  }
  if (levelDb > -76 && levelDb < -38) g += Math.min(18, (-38 - levelDb) * 0.45) * 0.25 * a;
  return g;
}

// ── The measured law (MoshFxDsp.h / MoshOTTDsp.cpp) ──────────────────────────────────
// The engine's DSP is held to measurements of the plugin it clones (tools/ott-measure,
// tests/fixtures/ott). These mirror its constants and its gain law; ott.test.ts pins the
// law to the same law-points.json the engine's tests read. The panel still draws the
// older picture above (ottGainDb, OTT_THRESHOLD_DB, the 120 Hz / 3.5 kHz labels) until it
// is rebuilt on these.
/** Bands are 0 low, 1 mid, 2 high. Thresholds are detector levels in dBFS. */
export const OTT_LAW = {
  crossoverHz: [88.31, 2500.18],
  preDb: 3.637,
  makeupDb: [10.3, 5.7, 10.3],
  upThresholdDb: [-40.8, -41.8, -40.8],
  downThresholdDb: [-33.8, -30.2, -35.5],
  upSlope: 0.75,
  downSlope: [0.999, 0.99, 0.99],
  ceilDb: 36,
  floorDb: -40,
  /** Mosh's Time (ms) that is the measured plugin's 100 %. */
  timeRefMs: 120,
} as const;

const clampTo = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The band's dynamic gain (dB) for a detector level: upward below the up threshold,
 *  downward above the down threshold, hard knees, the sum scaled by Depth and THEN held
 *  inside the floor and the ceiling. Without pre gain, makeup or the band gain: this is
 *  the meter's gainDb. `upward` is 0-2, `downward` 0-1 (more changes nothing), and
 *  `thresholdDb` moves both of the band's thresholds. */
export function ottDynamicGainDb(band: number, levelDb: number, depth: number, upward = 1, downward = 1, thresholdDb = 0): number {
  const b = clampTo(Math.trunc(band), 0, 2);
  const up = Math.max(0, upward) * OTT_LAW.upSlope * Math.max(0, OTT_LAW.upThresholdDb[b] + thresholdDb - levelDb);
  const down = clampTo(downward, 0, 1) * OTT_LAW.downSlope[b] * Math.max(0, levelDb - (OTT_LAW.downThresholdDb[b] + thresholdDb));
  return clampTo(clampTo(depth, 0, 1) * (up - down), OTT_LAW.floorDb, OTT_LAW.ceilDb);
}

/** The pre gain ahead of the detector at a Depth, in dB: an amplitude blend,
 *  1 + depth·(10^(3.637/20) − 1). */
export function ottPreGainDb(depth: number): number {
  return 20 * Math.log10(1 + clampTo(depth, 0, 1) * (10 ** (OTT_LAW.preDb / 20) - 1));
}

/** The band's makeup at a Depth, in dB (the same kind of blend). */
export function ottMakeupDb(band: number, depth: number): number {
  return 20 * Math.log10(1 + clampTo(depth, 0, 1) * (10 ** (OTT_LAW.makeupDb[clampTo(Math.trunc(band), 0, 2)] / 20) - 1));
}

/** The envelope's time constants (ms) for a Time setting: release = Time, attack =
 *  0.18 × Time, each at least 1 ms (MoshOTTDsp.cpp:68-70). */
export function ottTaus(timeMs: number): { attackMs: number; releaseMs: number } {
  const t = Math.max(0.001, timeMs / 1000);
  return { attackMs: Math.max(0.001, 0.18 * t) * 1000, releaseMs: t * 1000 };
}

export type OttSettings = { amount: number; time: number; low: number; mid: number; high: number; mix: number; output: number };

export function ottSettings(plugin: Plugin): OttSettings {
  const p = (i: number, r: Range) => physOf(param(plugin, i), r);
  return {
    amount: p(OTT_PARAM.amount, OTT_RANGES.amount),
    time: p(OTT_PARAM.time, OTT_RANGES.time),
    low: p(OTT_PARAM.low, OTT_RANGES.trim),
    mid: p(OTT_PARAM.mid, OTT_RANGES.trim),
    high: p(OTT_PARAM.high, OTT_RANGES.trim),
    mix: p(OTT_PARAM.mix, OTT_RANGES.mix),
    output: p(OTT_PARAM.output, OTT_RANGES.output),
  };
}

/** True when Amount is so low the engine skips the bands: only Output applies. */
export const ottOutputOnly = (amount: number): boolean => amount <= OTT_AMOUNT_EPS;

/** "12%"; a non-zero Amount that rounds to 0 reads "<1%" (it is still active). */
export function fmtAmount(amount: number): string {
  if (amount > OTT_AMOUNT_EPS && amount < 0.005) return "<1%";
  return `${Math.round(amount * 100)}%`;
}

/** The minimized row's summary budget: its slot measures 97 px at the 320 px inspector, and
 *  10 px monospace is about 6.02 px a character, so 16 fit whole. */
export const OTT_SUMMARY_CHARS = 16;

/** The minimized line, most telling first, within OTT_SUMMARY_CHARS: Amount, then what was
 *  moved off the engine's defaults (Time, band trims, Mix, Output, in that order), then the
 *  Time at its default; each later fact only if it still fits whole, so a fact is dropped,
 *  never cut ("12% · 120 ms", "12% · mix 50%"). At Amount 0 the bands are skipped:
 *  "0% · out -1.0 dB" or "0% · flat". Lowercase words, no single-letter abbreviations. */
export function ottSummary(plugin: Plugin): string {
  const s = ottSettings(plugin);
  const out = Math.abs(s.output) >= 0.05 ? `out ${fmtDb(s.output)}` : "";
  // At Amount 0 the engine skips the bands, the trims and Mix: only Output applies.
  if (ottOutputOnly(s.amount)) {
    if (!out) return "0% · flat";
    // "0% · out -18.0 dB" is one over: whole dB below -9.95
    return `0% · ${out}`.length <= OTT_SUMMARY_CHARS ? `0% · ${out}` : `0% · out ${fmtDb(s.output, 0)}`;
  }
  const moved = (v: number, d: number, eps: number) => Math.abs(v - d) >= eps;
  const time = fmtMs(s.time), timeMoved = moved(s.time, OTT_DEFAULTS.time, 0.5);
  const parts = [
    timeMoved ? time : "",
    ...(["low", "mid", "high"] as const).filter((k) => Math.abs(s[k]) >= 0.05).map((k) => `${k} ${fmtDb(s[k])}`),
    s.mix < 0.995 ? `mix ${Math.round(s.mix * 100)}%` : "",
    moved(s.output, OTT_DEFAULTS.output, 0.05) ? out || "out 0.0 dB" : "",
    timeMoved ? "" : time,
  ].filter(Boolean);
  return parts.reduce((line, p) => (`${line} · ${p}`.length <= OTT_SUMMARY_CHARS ? `${line} · ${p}` : line), fmtAmount(s.amount));
}

export type OttBandView = {
  /** 0-1 of the level bar (OTT_LEVEL_AXIS). */
  level: number;
  /** 0-1 of the gain bar's half: lift draws up, cut draws down; one of them is 0. */
  lift: number;
  cut: number;
  /** The gain is beyond the bar's ±6 dB half-scale. The scale is sized for the law's dynamic
   *  movement (5.25 dB down, 4.275 dB up at most), so it assumes the meter's gainDb is that
   *  movement WITHOUT the band trim (as the mock sends it; the trim is shown exactly by its
   *  slider). The contract does not yet say which; see the framework request to pin it. */
  over: boolean;
  gainText: string;
  levelText: string;
  levelDb: number;
  gainDb: number;
};

/** This plugin's frame, or undefined when the entry at its key belongs to another plugin
 *  (frames are keyed by track and index, so a delete or reorder can briefly leave another
 *  plugin's frame there) or is malformed. */
export function ottMeterOf(m: PluginMeterReading | undefined, itemId?: string): OttMeter | undefined {
  if (!m || m.type !== "moshOTT") return undefined;
  if (itemId && m.itemId && m.itemId !== itemId) return undefined;
  return Array.isArray((m as OttMeter).bands) ? (m as OttMeter) : undefined;
}

const frac = (v: number, lo: number, hi: number) => Math.min(1, Math.max(0, (v - lo) / (hi - lo)));

/** One band's live bars from a meter frame, or null when there is no frame or band. */
export function ottBandView(meter: OttMeter | undefined, band: number): OttBandView | null {
  const b = meter?.bands?.[band];
  if (!b || !Number.isFinite(b.levelDb) || !Number.isFinite(b.gainDb)) return null;
  const g = b.gainDb;
  return {
    level: frac(b.levelDb, OTT_LEVEL_AXIS.min, OTT_LEVEL_AXIS.max),
    lift: g > 0 ? Math.min(1, g / OTT_GAIN_SCALE_DB) : 0,
    cut: g < 0 ? Math.min(1, -g / OTT_GAIN_SCALE_DB) : 0,
    over: Math.abs(g) > OTT_GAIN_SCALE_DB,
    gainText: fmtDb(g),
    levelText: b.levelDb <= -99.5 ? "-∞ dBFS" : `${Math.round(b.levelDb)} dBFS`,
    levelDb: b.levelDb,
    gainDb: g,
  };
}
