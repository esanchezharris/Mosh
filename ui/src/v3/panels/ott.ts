// Mosh OTT: the view maths for its panel, pure so it is unit-tested.
//
// The engine (src/plugins/moshfx/MoshFxDsp.h, MoshOTTDsp.cpp, MoshOTTPlugin.cpp) splits
// the signal into three bands with a 4th-order Linkwitz-Riley crossover at 88 Hz and
// 2.5 kHz, follows each band with one detector for all channels, and moves each band's
// gain with a hard-knee law: upward below the band's up threshold, downward above its
// down threshold, nothing in between, the sum scaled by Depth. Its constants are
// measurements (tools/ott-measure, tests/fixtures/ott); OTT_LAW below mirrors them and
// ott.test.ts pins the law to the same law-points.json the engine's tests read. Every
// parameter is linear in its normalised value.
import type { OttMeter, Plugin, PluginMeterReading } from "../../types";
import { fmtDb, fmtFreq, param, physOf, type Range } from "./params";

export const OTT_RANGES = {
  amount: { min: 0, max: 1 },
  time: { min: 5, max: 500 },
  trim: { min: -12, max: 12 },
  mix: { min: 0, max: 1 },
  output: { min: -18, max: 6 },
  inGain: { min: -24, max: 24 },
  upward: { min: 0, max: 2 },
  downward: { min: 0, max: 1 },
  threshold: { min: -24, max: 24 },
} satisfies Record<string, Range>;

/** Param indices (MoshOTTPlugin.cpp addParam order). 0-6 are the original seven and never
 *  move; index 0 is Depth, whose paramID is still "amount". */
export const OTT_PARAM = {
  amount: 0, time: 1, low: 2, mid: 3, high: 4, mix: 5, output: 6,
  inGain: 7, upward: 8, downward: 9, lowThreshold: 10, midThreshold: 11, highThreshold: 12,
} as const;

/** The plugin's state-less defaults in physical units (MoshFxDsp.h OTTSettings). A NEW
 *  insert's Depth is 100 % (load_builtin sets it); a stored project keeps its own. */
export const OTT_DEFAULTS = {
  amount: 0.12, time: 120, trim: 0, mix: 1, output: -1, inGain: 0, upward: 1, downward: 1, threshold: 0,
} as const;

// ── The measured law (MoshFxDsp.h / MoshOTTDsp.cpp) ──────────────────────────────────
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

/** The crossovers as the panel labels them (OTT_LAW.crossoverHz, to the Hz). */
export const OTT_SPLIT_HZ = { low: Math.round(OTT_LAW.crossoverHz[0]), high: Math.round(OTT_LAW.crossoverHz[1]) } as const;

export type OttBandDef = {
  key: "low" | "mid" | "high"; label: string; range: string; title: string;
  /** The band gain's and the band threshold's param index. */
  param: number; thresholdParam: number;
};
const LO = fmtFreq(OTT_SPLIT_HZ.low), HI = fmtFreq(OTT_SPLIT_HZ.high);
export const OTT_BANDS: readonly OttBandDef[] = [
  { key: "low", label: "Low", range: `< ${LO}`, title: `Low band: below ${LO}`, param: OTT_PARAM.low, thresholdParam: OTT_PARAM.lowThreshold },
  { key: "mid", label: "Mid", range: `${LO}–${HI}`, title: `Mid band: ${LO} to ${HI}`, param: OTT_PARAM.mid, thresholdParam: OTT_PARAM.midThreshold },
  { key: "high", label: "High", range: `> ${HI}`, title: `High band: above ${HI}`, param: OTT_PARAM.high, thresholdParam: OTT_PARAM.highThreshold },
];

/** Depth at or below this runs no dynamics (MoshOTTDsp.cpp: the meter's dynamicsRan). The
 *  crossover, In, the band gains, Mix and Output still apply. */
export const OTT_AMOUNT_EPS = 0.0001;

/** The axis the band level bar spans (detector dBFS) and the bipolar gain bar's half-scale
 *  (dB). The law itself reaches +36 / -40 dB; past the half-scale the read-out is marked. */
export const OTT_LEVEL_AXIS = { min: -72, max: 0 } as const;
export const OTT_GAIN_SCALE_DB = 24;

export type OttSettings = {
  amount: number; time: number; low: number; mid: number; high: number; mix: number; output: number;
  inGain: number; upward: number; downward: number;
  /** Each band's threshold offset in dB (low, mid, high): it moves both of the band's thresholds. */
  thresholds: [number, number, number];
};

export function ottSettings(plugin: Plugin): OttSettings {
  // A plugin row that predates a parameter (an old snapshot) reads that parameter's default.
  const p = (i: number, r: Range, fallback: number) => (param(plugin, i) ? physOf(param(plugin, i), r) : fallback);
  const thr = (i: number) => p(i, OTT_RANGES.threshold, OTT_DEFAULTS.threshold);
  return {
    amount: p(OTT_PARAM.amount, OTT_RANGES.amount, OTT_DEFAULTS.amount),
    time: p(OTT_PARAM.time, OTT_RANGES.time, OTT_DEFAULTS.time),
    low: p(OTT_PARAM.low, OTT_RANGES.trim, OTT_DEFAULTS.trim),
    mid: p(OTT_PARAM.mid, OTT_RANGES.trim, OTT_DEFAULTS.trim),
    high: p(OTT_PARAM.high, OTT_RANGES.trim, OTT_DEFAULTS.trim),
    mix: p(OTT_PARAM.mix, OTT_RANGES.mix, OTT_DEFAULTS.mix),
    output: p(OTT_PARAM.output, OTT_RANGES.output, OTT_DEFAULTS.output),
    inGain: p(OTT_PARAM.inGain, OTT_RANGES.inGain, OTT_DEFAULTS.inGain),
    upward: p(OTT_PARAM.upward, OTT_RANGES.upward, OTT_DEFAULTS.upward),
    downward: p(OTT_PARAM.downward, OTT_RANGES.downward, OTT_DEFAULTS.downward),
    thresholds: [thr(OTT_PARAM.lowThreshold), thr(OTT_PARAM.midThreshold), thr(OTT_PARAM.highThreshold)],
  };
}

/** The gain change (dB) the engine's law gives band `band` (0 low, 1 mid, 2 high) at a
 *  detector level, for these settings: ottDynamicGainDb with the plugin's Depth, Upward,
 *  Downward and that band's threshold. This is what the meter's gainDb settles at. */
export function ottGainDb(levelDb: number, settings: OttSettings, band: number): number {
  const b = clampTo(Math.trunc(band), 0, 2);
  return ottDynamicGainDb(b, levelDb, settings.amount, settings.upward, settings.downward, settings.thresholds[b]);
}

/** Where band `band`'s two thresholds sit on the detector axis (dBFS) for a threshold
 *  offset: it lifts below `up`, cuts above `down`, and leaves the level alone in between. */
export function ottThresholdsDb(band: number, offsetDb = 0): { up: number; down: number } {
  const b = clampTo(Math.trunc(band), 0, 2);
  return { up: OTT_LAW.upThresholdDb[b] + offsetDb, down: OTT_LAW.downThresholdDb[b] + offsetDb };
}

/** Time as the panel shows it: a percentage, 100 % at the engine's 120 ms (the engine's
 *  describe read-out sends the same number as timePct). Release speed is 100 / this. */
export const ottTimePct = (timeMs: number): number => (100 * timeMs) / OTT_LAW.timeRefMs;

/** True when Depth is so low the engine runs no dynamics (the bands are not compressed). */
export const ottDynamicsOff = (amount: number): boolean => amount <= OTT_AMOUNT_EPS;

/** "12%"; a non-zero Depth that rounds to 0 reads "<1%" (it is still active). */
export function fmtDepth(amount: number): string {
  if (amount > OTT_AMOUNT_EPS && amount < 0.005) return "<1%";
  return `${Math.round(amount * 100)}%`;
}
const fmtPct = (fraction: number) => `${Math.round(fraction * 100)}%`;

/** The minimized row's summary budget: its slot measures 97 px at the 320 px inspector, and
 *  10 px monospace is about 6.02 px a character, so 16 fit whole. */
export const OTT_SUMMARY_CHARS = 16;

/** The minimized line, most telling first, within OTT_SUMMARY_CHARS: Depth, then what was
 *  moved off the plugin's defaults (Time, Up, Down, In, band gains, thresholds, Mix, Output,
 *  in that order), then the Time at its default; each later fact only if it still fits
 *  whole, so a fact is dropped, never cut ("100% · time 100%", "12% · mix 50%"). At Depth 0
 *  nothing is compressed, so the dynamics' facts are left out: "0% · out -1.0 dB" or
 *  "0% · flat". Lowercase words, no single-letter abbreviations. */
export function ottSummary(plugin: Plugin): string {
  const s = ottSettings(plugin);
  const moved = (v: number, d: number, eps: number) => Math.abs(v - d) >= eps;
  const off = ottDynamicsOff(s.amount);
  const time = `time ${Math.round(ottTimePct(s.time))}%`, timeMoved = moved(s.time, OTT_DEFAULTS.time, 0.5);
  const outAt = (decimals: number) => (Math.abs(s.output) >= 0.05 ? `out ${fmtDb(s.output, decimals)}` : "");
  const sharedAt = (decimals: number) => [
    moved(s.inGain, 0, 0.05) ? `in ${fmtDb(s.inGain, decimals)}` : "",
    ...(["low", "mid", "high"] as const).filter((k) => Math.abs(s[k]) >= 0.05).map((k) => `${k} ${fmtDb(s[k], decimals)}`),
  ];
  const out = outAt(1), shared = sharedAt(1);
  const mix = s.mix < 0.995 ? `mix ${fmtPct(s.mix)}` : "";
  const fit = (head: string, parts: string[]) =>
    parts.filter(Boolean).reduce((line, p) => (`${line} · ${p}`.length <= OTT_SUMMARY_CHARS ? `${line} · ${p}` : line), head);
  if (off) {
    const line = fit("0%", [...shared, mix, out]);
    if (line !== "0%") return line;
    // Nothing fitted whole ("0% · out -18.0 dB" is one over): whole dB always does.
    const whole = fit("0%", [...sharedAt(0), outAt(0)]);
    return whole !== "0%" ? whole : "0% · flat";
  }
  return fit(fmtDepth(s.amount), [
    timeMoved ? time : "",
    moved(s.upward, OTT_DEFAULTS.upward, 0.005) ? `up ${fmtPct(s.upward)}` : "",
    moved(s.downward, OTT_DEFAULTS.downward, 0.005) ? `down ${fmtPct(s.downward)}` : "",
    ...shared,
    s.thresholds.some((t) => Math.abs(t) >= 0.05) ? "thr moved" : "",
    mix,
    moved(s.output, OTT_DEFAULTS.output, 0.05) ? out || "out 0.0 dB" : "",
    timeMoved ? "" : time,
  ]);
}

export type OttBandView = {
  /** 0-1 of the level bar (OTT_LEVEL_AXIS). */
  level: number;
  /** 0-1 of the gain bar's half: lift draws up, cut draws down; one of them is 0. */
  lift: number;
  cut: number;
  /** The gain is beyond the bar's half-scale (OTT_GAIN_SCALE_DB). The meter's gainDb is the
   *  dynamic movement only, after Depth, without pre gain, makeup or the band gain
   *  (contract); the band gain is shown exactly by its slider. */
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
