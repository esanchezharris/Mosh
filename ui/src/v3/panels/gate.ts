// Mosh Gate: the view maths for its panel, pure so it is unit-tested.
//
// The engine (src/plugins/moshfx/MoshGateDsp.cpp, MoshGatePlugin.cpp) reads the sample peak
// of the louder channel. The gate OPENS when that reaches Threshold and CLOSES once it has
// stayed 3 dB under Threshold (a fixed hysteresis) for 20 ms plus Hold. Its gain moves in a
// straight line in dB between 0 dB (open) and Range (closed): Attack is the time to open
// all the way, Release the time to close all the way. One gain for every channel, no
// lookahead, no latency. Every parameter is linear in its normalised value.
import type { GateMeter, Plugin, PluginMeterReading } from "../../types";
import { clamp, fmtDb, fmtMs, param, physOf, type Range } from "./params";
import { shortDb, SUMMARY_CHARS } from "./compressor";

/** Param indices (MoshGatePlugin.cpp, the order the parameters are added in). */
export const GATE_PARAM = { threshold: 0, attack: 1, hold: 2, release: 3, range: 4 } as const;

export const GATE_RANGES = {
  threshold: { min: -80, max: 0 },
  attack: { min: 0.1, max: 100 },
  hold: { min: 0, max: 1000 },
  release: { min: 5, max: 2000 },
  range: { min: -80, max: 0 },
} satisfies Record<string, Range>;

/** The engine's defaults in physical units (MoshFxDsp.h GateSettings). */
export const GATE_DEFAULTS = { threshold: -45, attack: 1, hold: 80, release: 150, range: -80 } as const;

/** Fixed in the engine (MoshFxDsp.h kGateHysteresisDb, kGateDetectorWindowMs). */
export const GATE_HYSTERESIS_DB = 3;
export const GATE_DETECTOR_WINDOW_MS = 20;

/** The axis the level bar and the gain bar span (dB). */
export const GATE_AXIS = { min: -80, max: 0 } as const;

export type GateSettings = { thresholdDb: number; attackMs: number; holdMs: number; releaseMs: number; rangeDb: number };

export function gateSettings(plugin: Plugin): GateSettings {
  const p = (i: number, r: Range) => physOf(param(plugin, i), r);
  return {
    thresholdDb: p(GATE_PARAM.threshold, GATE_RANGES.threshold),
    attackMs: p(GATE_PARAM.attack, GATE_RANGES.attack),
    holdMs: p(GATE_PARAM.hold, GATE_RANGES.hold),
    releaseMs: p(GATE_PARAM.release, GATE_RANGES.release),
    rangeDb: p(GATE_PARAM.range, GATE_RANGES.range),
  };
}

/** The level an open gate has to fall under before it starts to close. */
export const gateCloseDb = (thresholdDb: number): number => thresholdDb - GATE_HYSTERESIS_DB;

/** The gate's open/closed rule for one level reading, timing aside: at or over the
 *  threshold it is open; inside the 3 dB under it, it stays as it was; under that, closed. */
export function gateNextOpen(open: boolean, levelDb: number, thresholdDb: number): boolean {
  if (levelDb >= thresholdDb) return true;
  return open && levelDb >= gateCloseDb(thresholdDb);
}

/** How long an open gate waits after the level falls before it starts to close (ms). */
export const gateWaitMs = (holdMs: number): number => GATE_DETECTOR_WINDOW_MS + Math.max(0, holdMs);

/** True when Range is so near 0 dB that a closed gate turns nothing down. */
export const gateDoesNothing = (rangeDb: number): boolean => rangeDb > -0.05;

// The three times span 1:1000 and more, and the useful settings are at the short end
// (1 ms of 100, 80 ms of 1000). The parameters are linear, so the DIALS are not: a dial's
// position is the cube root of the normalised value. Half way round is an eighth of the range.
export const timeDialPos = (norm: number): number => Math.cbrt(clamp(Number.isFinite(norm) ? norm : 0, 0, 1));
export const timeNormFromDial = (pos: number): number => clamp(Number.isFinite(pos) ? pos : 0, 0, 1) ** 3;

/** 0-1 along GATE_AXIS. */
export const gateAxisPos = (db: number): number =>
  clamp((db - GATE_AXIS.min) / (GATE_AXIS.max - GATE_AXIS.min), 0, 1);

/** This plugin's frame, or undefined when the entry at its key belongs to another plugin
 *  (frames are keyed by track and index, so a delete or reorder can briefly leave another
 *  plugin's frame there) or is malformed. */
export function gateMeterOf(m: PluginMeterReading | undefined, itemId?: string): GateMeter | undefined {
  if (!m || m.type !== "moshGate") return undefined;
  if (itemId && m.itemId && m.itemId !== itemId) return undefined;
  const g = m as GateMeter;
  return Number.isFinite(g.levelDb) && Number.isFinite(g.gainDb) && typeof g.open === "boolean" ? g : undefined;
}

export type GateView = {
  /** 0-1 of the level bar. */
  level: number;
  /** How far the gate is turning the signal down, in dB (≥ 0) and as 0-1 of the gain bar. */
  reductionDb: number;
  reduction: number;
  open: boolean;
  gainText: string;
  levelText: string;
};

/** The live bars from a meter frame, or null when there is none. */
export function gateView(meter: GateMeter | undefined): GateView | null {
  if (!meter) return null;
  const reductionDb = Math.max(0, -meter.gainDb);
  return {
    level: gateAxisPos(meter.levelDb),
    reductionDb,
    reduction: clamp(reductionDb / (GATE_AXIS.max - GATE_AXIS.min), 0, 1),
    open: meter.open,
    gainText: fmtDb(-reductionDb),
    levelText: meter.levelDb <= -99.5 ? "-∞ dBFS" : `${Math.round(meter.levelDb)} dBFS`,
  };
}

/** What the level bar says in words: where the gate opens and where it closes. */
export function gateHint(s: GateSettings): string {
  return `Opens at ${shortDb(s.thresholdDb)}FS, closes ${GATE_HYSTERESIS_DB} dB lower after ${fmtMs(gateWaitMs(s.holdMs))}`;
}

/** The minimized line, at most SUMMARY_CHARS (the slot shows no more): the threshold and
 *  the closed gate's gain, "-45 dB · -80 dB"; both in whole dB when tenths do not fit. With
 *  Range at 0 the gate turns nothing down: "range 0: no cut". */
export function gateSummary(plugin: Plugin): string {
  const s = gateSettings(plugin);
  if (gateDoesNothing(s.rangeDb)) return "range 0: no cut";
  const exact = `${shortDb(s.thresholdDb)} · ${shortDb(s.rangeDb)}`;
  return exact.length <= SUMMARY_CHARS ? exact : `${shortDb(Math.round(s.thresholdDb))} · ${shortDb(Math.round(s.rangeDb))}`;
}
