import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OTT_NEW_INSERT_DEPTH, applyNewInsertDefaults, builtinPlugin } from "../../mock/builtins";
import { useStore } from "../../store";
import type { OttMeter, Plugin } from "../../types";
import { OTT_CLIP_HOLD_MS, ottPanelDef } from "./OttPanel";
import {
  OTT_BANDS, OTT_DEFAULTS, OTT_GAIN_SCALE_DB, OTT_LAW, OTT_LEVEL_AXIS, OTT_PARAM, OTT_RANGES, OTT_SPLIT_HZ, fmtDepth, ottBandView,
  ottDynamicGainDb, ottDynamicsOff, ottGainDb, ottMakeupDb, ottMeterOf, ottPreGainDb, ottSettings, ottSummary, ottThresholdsDb,
  ottTimePct, OTT_SUMMARY_CHARS,
} from "./ott";
import type { PanelProps } from "./types";

/** A native-default Mosh OTT (exactly what the engine and the mock send), with overrides
 *  as normalised values by param index. */
function ott(norms: Record<number, number> = {}): Plugin {
  const p = builtinPlugin("moshOTT", 0)!;
  return { ...p, params: p.params.map((q) => (q.index in norms ? { ...q, value: norms[q.index] } : q)) };
}

// The measured law. Both languages are held to the same committed points: MoshTests reads
// tests/fixtures/ott/law-points.json ([moshfx][ott][reference]) and so does this.
describe("Mosh OTT measured law (MoshOTTDsp.cpp ottDynamicGainDb)", () => {
  type LawFile = { model: Record<string, number | number[] | string>; points: { columns: string[]; rows: number[][] } };
  const file = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../tests/fixtures/ott/law-points.json");
  const law = JSON.parse(readFileSync(file, "utf8")) as LawFile;

  it("equals every committed law point", () => {
    expect(law.points.columns).toEqual(["band", "depthPct", "upPct", "dnPct", "threshPct", "detectorLevelDb", "dynamicGainDb"]);
    expect(law.points.rows.length).toBe(690);
    let worst = 0;
    for (const [band, depthPct, upPct, dnPct, threshPct, level, want] of law.points.rows) {
      // The measured plugin's Thresh knob moves both thresholds 0.24 dB per % from 100.
      const got = ottDynamicGainDb(band, level, depthPct / 100, upPct / 100, dnPct / 100, 0.24 * (threshPct - 100));
      worst = Math.max(worst, Math.abs(got - want));
    }
    expect(worst).toBeLessThan(0.01);
  });

  it("ottGainDb reads the same points off a plugin's parameters (the panel's path)", () => {
    // Each committed point as a plugin row: Depth, Upward, Downward and that band's
    // Threshold as normalised parameter values, the way a snapshot carries them.
    let worst = 0, checked = 0;
    for (const [band, depthPct, upPct, dnPct, threshPct, level, want] of law.points.rows) {
      const settings = ottSettings(ott({
        [OTT_PARAM.amount]: depthPct / 100, [OTT_PARAM.upward]: upPct / 200, [OTT_PARAM.downward]: dnPct / 100,
        [OTT_PARAM.lowThreshold + band]: (0.24 * (threshPct - 100) + 24) / 48,
      }));
      worst = Math.max(worst, Math.abs(ottGainDb(level, settings, band) - want));
      ++checked;
    }
    expect(checked).toBe(690);
    expect(worst).toBeLessThan(0.01);
    // another band's threshold does not move this band
    const other = ottSettings(ott({ [OTT_PARAM.amount]: 1, [OTT_PARAM.highThreshold]: 1 }));
    expect(ottGainDb(-51.8, other, 1)).toBeCloseTo(7.5, 6);
    expect(ottGainDb(-51.8, other, 2)).toBeCloseTo(0.75 * (-40.8 + 24 + 51.8), 6);
  });

  it("carries the fitted model's constants", () => {
    const m = law.model as Record<string, number & number[]>;
    expect(OTT_LAW.crossoverHz[0]).toBeCloseTo(m.f1, 1);
    expect(OTT_LAW.crossoverHz[1]).toBeCloseTo(m.f2, 1);
    expect(OTT_LAW.preDb).toBeCloseTo(m.preDb, 2);
    for (const b of [0, 1, 2]) {
      expect(OTT_LAW.makeupDb[b]).toBeCloseTo(m.makeupDb[b], 2);
      expect(OTT_LAW.upThresholdDb[b]).toBeCloseTo(m.upThr[b], 2);
      expect(OTT_LAW.downThresholdDb[b]).toBeCloseTo(m.dnThr[b], 2);
      expect(OTT_LAW.downSlope[b]).toBeCloseTo(m.dnSlope[b], 3);
      expect(OTT_LAW.upSlope).toBeCloseTo(m.upSlope[b], 3);
    }
    expect(OTT_LAW.ceilDb).toBe(m.ceilDb);
    expect(OTT_LAW.floorDb).toBe(m.floorDb);
  });

  it("has hard knees, a dead zone between the thresholds, and a ceiling applied after Depth", () => {
    expect(ottDynamicGainDb(1, -36, 1)).toBe(0);                      // between -41.8 and -30.2
    expect(ottDynamicGainDb(1, -51.8, 1)).toBeCloseTo(7.5, 6);        // 10 dB under: 0.75 dB per dB
    expect(ottDynamicGainDb(1, -20.2, 1)).toBeCloseTo(-9.9, 6);       // 10 dB over: 0.99 dB per dB
    expect(ottDynamicGainDb(1, -51.8, 1, 2)).toBeCloseTo(15, 6);      // Upward 200 %
    expect(ottDynamicGainDb(1, -20.2, 1, 1, 2)).toBeCloseTo(-9.9, 6); // Downward past 100 % adds nothing
    expect(ottDynamicGainDb(1, -51.8, 0.5)).toBeCloseTo(3.75, 6);     // Depth scales the dB
    expect(ottDynamicGainDb(1, -200, 1)).toBe(36);
    expect(ottDynamicGainDb(1, 40, 1)).toBe(-40);
    expect(ottDynamicGainDb(1, -200, 0.25)).toBeCloseTo(0.25 * 0.75 * 158.2, 6);
    expect(ottDynamicGainDb(1, -46.8, 1, 1, 1, 5)).toBeCloseTo(7.5, 6); // a threshold offset moves both knees
    expect(ottDynamicGainDb(1, -31, 1, 1, 1, 5)).toBe(0);
    expect(ottDynamicGainDb(1, -50, 0)).toBe(0);
  });

  it("blends the pre gain and the makeup in amplitude with Depth", () => {
    expect(ottPreGainDb(0)).toBe(0);
    expect(ottPreGainDb(1)).toBeCloseTo(3.637, 6);
    expect(ottPreGainDb(0.12)).toBeCloseTo(0.526, 3);
    expect(ottMakeupDb(1, 1)).toBeCloseTo(5.7, 6);
    expect(ottMakeupDb(0, 0.12)).toBeCloseTo(2.095, 3);
    expect(ottMakeupDb(2, 0)).toBe(0);
  });

  it("the mock sends a new insert at Depth 100 % with thirteen ranged parameters", () => {
    const fresh = builtinPlugin("moshOTT", 0)!;
    expect(fresh.params.map((p) => p.name)).toEqual(["Depth", "Time", "Low Gain", "Mid Gain", "High Gain", "Mix", "Output",
      "In Gain", "Upward", "Downward", "Low Threshold", "Mid Threshold", "High Threshold"]);
    expect(fresh.params.every((p) => typeof p.min === "number" && typeof p.max === "number")).toBe(true);
    expect(fresh.params[0].value).toBeCloseTo(0.12, 6);                // the state-less default
    expect(fresh.params[8]).toMatchObject({ min: 0, max: 2, value: 0.5 });
    expect(fresh.moshFx).toMatchObject({ kind: "ott", amount: 0.12, timeMs: 120, depth: 0.12, timePct: 100, upward: 1, downward: 1 });
    const inserted = applyNewInsertDefaults(builtinPlugin("moshOTT", 0)!);
    expect(inserted.params[0].value).toBe(OTT_NEW_INSERT_DEPTH);
    expect(inserted.moshFx).toMatchObject({ amount: 1, depth: 1 });
    expect(OTT_NEW_INSERT_DEPTH).toBe(1);
    // nothing else is a new-insert special case
    const gate = builtinPlugin("moshGate", 0)!;
    expect(applyNewInsertDefaults(structuredClone(gate))).toEqual(gate);
  });
});

describe("Mosh OTT view maths", () => {
  it("mirrors the plugin's parameter table: thirteen, the first seven where they always were", () => {
    expect(OTT_PARAM).toEqual({ amount: 0, time: 1, low: 2, mid: 3, high: 4, mix: 5, output: 6,
      inGain: 7, upward: 8, downward: 9, lowThreshold: 10, midThreshold: 11, highThreshold: 12 });
    // The mock's table is the engine's (MoshOTTPlugin.cpp); each range here must be its range.
    const rows = builtinPlugin("moshOTT", 0)!.params;
    const range = (i: number) => ({ min: rows[i].min, max: rows[i].max });
    expect(range(OTT_PARAM.amount)).toEqual(OTT_RANGES.amount);
    expect(range(OTT_PARAM.time)).toEqual(OTT_RANGES.time);
    for (const i of [OTT_PARAM.low, OTT_PARAM.mid, OTT_PARAM.high]) expect(range(i)).toEqual(OTT_RANGES.trim);
    expect(range(OTT_PARAM.mix)).toEqual(OTT_RANGES.mix);
    expect(range(OTT_PARAM.output)).toEqual(OTT_RANGES.output);
    expect(range(OTT_PARAM.inGain)).toEqual(OTT_RANGES.inGain);
    expect(range(OTT_PARAM.upward)).toEqual(OTT_RANGES.upward);
    expect(range(OTT_PARAM.downward)).toEqual(OTT_RANGES.downward);
    for (const i of [OTT_PARAM.lowThreshold, OTT_PARAM.midThreshold, OTT_PARAM.highThreshold]) expect(range(i)).toEqual(OTT_RANGES.threshold);
    expect(OTT_BANDS.map((b) => [b.param, b.thresholdParam])).toEqual([[2, 10], [3, 11], [4, 12]]);
  });

  it("labels the bands by the measured crossover", () => {
    expect(OTT_SPLIT_HZ).toEqual({ low: 88, high: 2500 });
    expect(OTT_BANDS.map((b) => b.range)).toEqual(["< 88 Hz", "88 Hz–2.50 kHz", "> 2.50 kHz"]);
  });

  it("puts each band's two thresholds on the detector axis, moved together by its offset", () => {
    expect(ottThresholdsDb(0)).toEqual({ up: -40.8, down: -33.8 });
    expect(ottThresholdsDb(1)).toEqual({ up: -41.8, down: -30.2 });
    expect(ottThresholdsDb(2)).toEqual({ up: -40.8, down: -35.5 });
    const moved = ottThresholdsDb(1, 6);
    expect(moved.up).toBeCloseTo(-35.8, 9);
    expect(moved.down).toBeCloseTo(-24.2, 9);
    // the ticks are where the law's knees are: no gain between them, some just outside
    const s = ottSettings(ott({ [OTT_PARAM.amount]: 1, [OTT_PARAM.midThreshold]: 30 / 48 }));   // +6 dB
    expect(ottGainDb(moved.up + 0.01, s, 1)).toBe(0);
    expect(ottGainDb(moved.down - 0.01, s, 1)).toBe(0);
    expect(ottGainDb(moved.up - 1, s, 1)).toBeCloseTo(0.75, 6);
    expect(ottGainDb(moved.down + 1, s, 1)).toBeCloseTo(-0.99, 6);
  });

  it("shows Time as a percentage of the 120 ms setting", () => {
    expect(ottTimePct(120)).toBe(100);
    expect(ottTimePct(60)).toBe(50);
    expect(ottTimePct(5)).toBeCloseTo(4.1667, 3);
    expect(ottTimePct(500)).toBeCloseTo(416.667, 2);
  });

  it("reads native defaults in physical units", () => {
    const s = ottSettings(ott());
    expect(s.amount).toBeCloseTo(0.12, 6);
    expect(s.time).toBeCloseTo(120, 6);
    expect(s.output).toBeCloseTo(-1, 6);
    expect(s.mix).toBe(1);
    expect([s.low, s.mid, s.high]).toEqual([0, 0, 0]);
    expect(s.inGain).toBeCloseTo(0, 9);
    expect(s.upward).toBeCloseTo(1, 9);
    expect(s.downward).toBe(1);
    expect(s.thresholds.map((t) => Math.abs(t))).toEqual([0, 0, 0]);
    expect(OTT_DEFAULTS).toMatchObject({ amount: 0.12, time: 120, output: -1, upward: 1, downward: 1, inGain: 0, threshold: 0 });
    expect(ottDynamicsOff(0.0001)).toBe(true);
    expect(ottDynamicsOff(0.0002)).toBe(false);
    expect(fmtDepth(0.003)).toBe("<1%");
    expect(fmtDepth(0)).toBe("0%");
    expect(fmtDepth(1)).toBe("100%");
  });

  it("reads a seven-parameter row (a snapshot from before the measured OTT) at the new defaults", () => {
    const old = ott();
    const s = ottSettings({ ...old, params: old.params.slice(0, 7) });
    expect(s).toMatchObject({ inGain: 0, upward: 1, downward: 1, thresholds: [0, 0, 0] });
    expect(s.amount).toBeCloseTo(0.12, 6);
  });

  it("summarises what the OTT is doing", () => {
    // the minimized row fits 16 characters: Depth, then what moved off the defaults
    expect(ottSummary(ott())).toBe("12% · time 100%");
    expect(ottSummary(ott({ 0: 1 }))).toBe("100% · time 100%");
    // Low +2 dB (14/24), High -1.5 dB (10.5/24), mix 50%, output 0 dB (18/24): each moved fact
    // only if it fits whole ("12% · low +2.0 dB" is one over), never cut mid-fact
    expect(ottSummary(ott({ 2: 14 / 24, 4: 10.5 / 24, 5: 0.5, 6: 0.75 }))).toBe("12% · mix 50%");
    expect(ottSummary(ott({ 0: 0.003, 2: 14 / 24 }))).toBe("<1% · time 100%");
    expect(ottSummary(ott({ 5: 0.5 }))).toBe("12% · mix 50%");
    expect(ottSummary(ott({ 1: 1 }))).toBe("12% · time 417%");
    expect(ottSummary(ott({ 0: 1, 1: 55 / 495 }))).toBe("100% · time 50%");
    expect(ottSummary(ott({ 6: 0.75 }))).toBe("12% · out 0.0 dB");
    expect(ottSummary(ott({ 8: 0.75 }))).toBe("12% · up 150%");
    expect(ottSummary(ott({ 9: 0.5 }))).toBe("12% · down 50%");
    expect(ottSummary(ott({ 7: 27 / 48 }))).toBe("12% · in +3.0 dB");
    expect(ottSummary(ott({ 11: 0.25 }))).toBe("12% · thr moved");
    expect(ottSummary(ott({ 0: 1, 8: 0.75, 9: 0.5 }))).toBe("100% · up 150%");            // the next fact does not fit
    // At Depth 0 nothing is compressed: the dynamics' facts are left out, the rest still apply.
    expect(ottSummary(ott({ 0: 0 }))).toBe("0% · out -1.0 dB");
    expect(ottSummary(ott({ 0: 0, 6: 0 }))).toBe("0% · out -18 dB");
    expect(ottSummary(ott({ 0: 0, 6: 0.75 }))).toBe("0% · flat");
    expect(ottSummary(ott({ 0: 0, 6: 0.75, 8: 0, 11: 1, 1: 1 }))).toBe("0% · flat");
    expect(ottSummary(ott({ 0: 0, 6: 0.75, 2: 1 }))).toBe("0% · low +12 dB");   // "+12.0 dB" is one over: whole dB
    expect(ottSummary(ott({ 0: 0, 6: 0.75, 5: 0.5 }))).toBe("0% · mix 50%");
    for (const a of [0, 0.003, 0.12, 1]) for (const t of [0, 1]) for (const tr of [0, 0.5, 1]) for (const m of [0, 1])
      for (const o of [0, 0.75, 1]) for (const u of [0, 0.5]) {
        const txt = ottSummary(ott({ 0: a, 1: t, 2: tr, 3: tr, 4: 1 - tr, 5: m, 6: o, 7: u, 8: u, 9: u, 10: tr }));
        expect(txt.length, txt).toBeLessThanOrEqual(OTT_SUMMARY_CHARS);
        expect(txt).toMatch(/^(<1|\d+)% · /);
      }
    expect(OTT_SUMMARY_CHARS).toBe(16);
  });

  it("maps a meter band onto the bars", () => {
    const m = { trackId: "t", index: 0, type: "moshOTT", clipped: false,
      bands: [{ levelDb: -23, gainDb: 6 }, { levelDb: -100, gainDb: -30 }, { levelDb: 3, gainDb: 0 }] } as OttMeter;
    expect(OTT_LEVEL_AXIS).toEqual({ min: -72, max: 0 });
    expect(OTT_GAIN_SCALE_DB).toBe(24);
    const lo = ottBandView(m, 0)!;
    expect(lo.level).toBeCloseTo((-23 + 72) / 72, 6);
    expect(lo.lift).toBeCloseTo(0.25, 6);
    expect(lo.over).toBe(false);
    expect(lo.cut).toBe(0);
    expect(lo.gainText).toBe("+6.0 dB");
    expect(lo.levelText).toBe("-23 dBFS");
    const mid = ottBandView(m, 1)!;
    expect(mid).toMatchObject({ level: 0, lift: 0, cut: 1, over: true, levelText: "-∞ dBFS", gainText: "-30.0 dB" });
    expect(ottBandView(m, 2)!.level).toBe(1);
    expect(ottBandView(undefined, 0)).toBeNull();
    expect(ottBandView(m, 3)).toBeNull();
  });

  it("accepts only its own frame type (a delete/reorder can leave another plugin's frame at its key)", () => {
    const own = { trackId: "t", index: 0, type: "moshOTT", clipped: false, bands: [] } as OttMeter;
    expect(ottMeterOf(own)).toBe(own);
    expect(ottMeterOf({ trackId: "t", index: 0, type: "compressor", grDb: 3, inDb: -6, outDb: -9 })).toBeUndefined();
    expect(ottMeterOf({ ...own, itemId: "a" }, "b")).toBeUndefined();
    expect(ottMeterOf({ ...own, itemId: "a" }, "a")).toBeDefined();
    expect(ottMeterOf({ trackId: "t", index: 0, type: "moshOTT" } as unknown as OttMeter)).toBeUndefined();
  });
});

describe("Mosh OTT panel", () => {
  let host: HTMLDivElement;
  let root: Root;
  let setParam: ReturnType<typeof vi.fn>;

  const render = (plugin: Plugin, which: "Panel" | "Mini" = "Panel") => {
    const props: PanelProps = { plugin, trackId: "t1", sampleRate: 48000, setParam: setParam as PanelProps["setParam"], setState: vi.fn() };
    const C = which === "Panel" ? ottPanelDef.Panel : ottPanelDef.Mini!;
    act(() => root.render(React.createElement(C, props)));
  };
  const key = (el: Element, k: string, init: KeyboardEventInit = {}) =>
    act(() => { el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, ...init })); });
  const meter = (bands: OttMeter["bands"], clipped = false) =>
    act(() => useStore.setState({ pluginMeters: { "t1:0": { trackId: "t1", index: 0, type: "moshOTT", bands, clipped } } }));

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    setParam = vi.fn();
    useStore.setState({ pluginMeters: {} });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useStore.setState({ pluginMeters: {} });
  });

  it("is idle with no meter frame (one muted 'no signal'), and draws the live bars from one", () => {
    render(ott());
    const live = () => [...host.querySelectorAll('[data-testid="v3-ott-band-live"]')];
    expect(live()).toHaveLength(3);
    expect(live().every((el) => !el.hasAttribute("data-live"))).toBe(true);
    expect([...host.querySelectorAll('[data-testid="v3-ott-gain"]')].map((e) => e.textContent)).toEqual(["–", "–", "–"]);
    // one "no signal" for the whole panel, never a second "idle" per band; no clip light without a frame
    expect(host.textContent!.match(/no signal/g)).toHaveLength(1);
    expect(host.textContent).not.toMatch(/idle|listening/);
    // the column's caption is always "Clip"; idle, the words sit in its value slot
    expect(host.querySelector('[data-testid="v3-ott-status"]')!.textContent).toBe("no signalClip");
    expect(host.querySelector('[data-testid="v3-ott-status"] .nm')!.textContent).toBe("Clip");
    expect(host.querySelector('[data-testid="v3-ott-clip"]')).toBeNull();
    expect([...host.querySelectorAll(".pp-ott-bh")].map((e) => e.textContent)).toEqual(["< 88 Hz", "88 Hz–2.50 kHz", "> 2.50 kHz"]);

    meter([{ levelDb: -50, gainDb: 6 }, { levelDb: -12, gainDb: -12 }, { levelDb: -30, gainDb: 0 }], true);
    expect(live().every((el) => el.hasAttribute("data-live"))).toBe(true);
    expect([...host.querySelectorAll('[data-testid="v3-ott-gain"]')].map((e) => e.textContent)).toEqual(["+6.0 dB", "-12.0 dB", "0.0 dB"]);
    // lift = 6/24 of the 13-unit half bar, cut = 12/24 of it
    expect(Number(host.querySelector('[data-testid="v3-ott-lift"]')!.getAttribute("height"))).toBeCloseTo(3.25, 6);
    expect(Number(host.querySelector('[data-testid="v3-ott-cut"]')!.getAttribute("height"))).toBeCloseTo(6.5, 6);
    expect(host.querySelectorAll('[data-testid="v3-ott-lift"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="v3-ott-clip"]')!.hasAttribute("data-on")).toBe(true);
    expect(host.querySelector('[data-testid="v3-ott-clip"]')!.getAttribute("aria-label")).toBe("Output over 0 dBFS");
    expect(host.querySelector('[data-testid="v3-ott-status"]')!.textContent).toBe("Clip");
    expect(host.textContent).not.toMatch(/no signal/);
    // the level is in the band's tooltip, not on a second line
    expect(live()[0].getAttribute("title")).toBe("Low band: below 88 Hz: level -50 dBFS, gain +6.0 dB; lifts below -41 dBFS, cuts above -34 dBFS");
    // a gain past the bar's ±24 dB is marked, and the bar is full
    meter([{ levelDb: -70, gainDb: 30 }, { levelDb: -12, gainDb: -12 }, { levelDb: -30, gainDb: 0 }]);
    expect(host.querySelector('[data-testid="v3-ott-gain"]')!.textContent).toBe("+30.0 dB!");
    expect(Number(host.querySelector('[data-testid="v3-ott-lift"]')!.getAttribute("height"))).toBe(13);
  });

  it("draws each band's two thresholds as ticks on its level bar, and the Threshold slider moves both", () => {
    const y = (db: number) => (1 - (db + 72) / 72) * 26;
    const ticks = (id: string) => [...host.querySelectorAll(`[data-testid="${id}"]`)];
    render(ott());
    expect(ticks("v3-ott-thr-up").map((t) => t.getAttribute("data-db"))).toEqual(["-40.8", "-41.8", "-40.8"]);
    expect(ticks("v3-ott-thr-down").map((t) => t.getAttribute("data-db"))).toEqual(["-33.8", "-30.2", "-35.5"]);
    expect(Number(ticks("v3-ott-thr-up")[1].getAttribute("y1"))).toBeCloseTo(y(-41.8), 6);
    expect(Number(ticks("v3-ott-thr-down")[1].getAttribute("y1"))).toBeCloseTo(y(-30.2), 6);
    // the lower (lift) tick is drawn below the upper (cut) tick
    expect(Number(ticks("v3-ott-thr-up")[1].getAttribute("y1"))).toBeGreaterThan(Number(ticks("v3-ott-thr-down")[1].getAttribute("y1")));
    // Mid Threshold +6 dB: only the mid band's ticks move, both by 6 dB
    render(ott({ [OTT_PARAM.midThreshold]: 30 / 48 }));
    expect(ticks("v3-ott-thr-up").map((t) => t.getAttribute("data-db"))).toEqual(["-40.8", "-35.8", "-40.8"]);
    expect(ticks("v3-ott-thr-down").map((t) => t.getAttribute("data-db"))).toEqual(["-33.8", "-24.2", "-35.5"]);
    expect(Number(ticks("v3-ott-thr-down")[1].getAttribute("y1"))).toBeCloseTo(y(-24.2), 6);
    // pushed past the top of the axis, a tick stops at the bar's edge
    render(ott({ [OTT_PARAM.highThreshold]: 1 }));
    expect(ticks("v3-ott-thr-up")[2].getAttribute("data-db")).toBe("-16.8");
    render(ott({ [OTT_PARAM.lowThreshold]: 0 }));                // -24 dB: down threshold -57.8, up -64.8
    expect(Number(ticks("v3-ott-thr-up")[0].getAttribute("y1"))).toBeCloseTo(y(-64.8), 6);

    render(ott());
    const thr = [...host.querySelectorAll('[data-testid="v3-ott-thr"]')];
    expect(thr.map((t) => t.getAttribute("aria-label"))).toEqual(["Low Threshold", "Mid Threshold", "High Threshold"]);
    expect(thr.map((t) => [t.getAttribute("aria-valuemin"), t.getAttribute("aria-valuemax")])).toEqual([["-24", "24"], ["-24", "24"], ["-24", "24"]]);
    key(thr[1], "ArrowUp");                                      // +0.5 dB
    expect(setParam).toHaveBeenLastCalledWith(11, 24.5 / 48, { gesture: expect.any(String) });
    key(thr[2], "Home");
    expect(setParam).toHaveBeenLastCalledWith(12, 0, { gesture: expect.any(String) });
    key(thr[0], "PageUp");                                       // +3 dB
    expect(setParam.mock.lastCall![0]).toBe(10);
    expect(setParam.mock.lastCall![1]).toBeCloseTo(27 / 48, 9);
  });

  it("holds the clip light for 1 s after the LAST clipped frame, then releases it", () => {
    vi.useFakeTimers();
    try {
      render(ott());
      const clip = () => host.querySelector('[data-testid="v3-ott-clip"]')!;
      const b = [{ levelDb: -12, gainDb: -2 }, { levelDb: -12, gainDb: -2 }, { levelDb: -12, gainDb: -2 }];
      // a one-frame burst
      meter(b, true);
      expect(clip().hasAttribute("data-on")).toBe(true);
      meter(b.map((x) => ({ ...x })), false);
      act(() => { vi.advanceTimersByTime(OTT_CLIP_HOLD_MS - 1); });
      expect(clip().hasAttribute("data-on")).toBe(true);
      act(() => { vi.advanceTimersByTime(2); });
      expect(clip().hasAttribute("data-on")).toBe(false);
      expect(clip().getAttribute("aria-label")).toBe("Output under 0 dBFS");
      // a long clip: still held 1 s past its last clipped frame
      meter(b.map((x) => ({ ...x })), true);
      act(() => { vi.advanceTimersByTime(2000); });
      meter(b.map((x) => ({ ...x })), false);
      expect(clip().hasAttribute("data-on")).toBe(true);
      act(() => { vi.advanceTimersByTime(OTT_CLIP_HOLD_MS - 1); });
      expect(clip().hasAttribute("data-on")).toBe(true);
      act(() => { vi.advanceTimersByTime(2); });
      expect(clip().hasAttribute("data-on")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays idle (and does not throw) on another plugin's frame at its key", () => {
    act(() => useStore.setState({ pluginMeters: { "t1:0": { trackId: "t1", index: 0, type: "compressor", grDb: 6, inDb: -3, outDb: -9 } } }));
    render(ott());
    expect([...host.querySelectorAll('[data-testid="v3-ott-band-live"]')].some((el) => el.hasAttribute("data-live"))).toBe(false);
    expect(host.querySelector('[data-testid="v3-ott-clip"]')).toBeNull();
    expect(host.querySelector('[data-testid="v3-ott-status"]')!.textContent).toContain("no signal");
    render(ott(), "Mini");
    expect(host.querySelector('[data-testid="v3-ott-mini"]')!.classList.contains("idle")).toBe(true);
  });

  it("has two rows of dials (Depth, Time, Up, Down / In, Mix, Output, Clip) and sends each one's exact value", () => {
    render(ott());
    const rows = [...host.querySelectorAll(".pp-ott-dials")];
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => [...r.children].map((c) => c.getAttribute("data-testid")))).toEqual([
      ["v3-ott-amount", "v3-ott-time", "v3-ott-up", "v3-ott-down"],
      ["v3-ott-in", "v3-ott-mix", "v3-ott-output", "v3-ott-status"],
    ]);
    expect(rows.map((r) => [...r.querySelectorAll(".nm")].map((c) => c.textContent))).toEqual([
      ["Depth", "Time", "Up", "Down"], ["In", "Mix", "Output", "Clip"],
    ]);
    const shown = (id: string) => host.querySelector(`[data-testid="${id}"] .v`)!.textContent;
    expect(["v3-ott-amount", "v3-ott-time", "v3-ott-up", "v3-ott-down", "v3-ott-in", "v3-ott-mix", "v3-ott-output"].map(shown))
      .toEqual(["12%", "100%", "100%", "100%", "0.0 dB", "100%", "-1.0 dB"]);

    const slider = (id: string) => host.querySelector(`[data-testid="${id}"] [role="slider"]`)!;
    expect(slider("v3-ott-time").getAttribute("aria-valuetext")).toBe("100% (120 ms)");
    key(slider("v3-ott-amount"), "End");
    expect(setParam).toHaveBeenLastCalledWith(0, 1, { gesture: expect.any(String) });
    key(slider("v3-ott-output"), "Home");
    expect(setParam).toHaveBeenLastCalledWith(6, 0, { gesture: expect.any(String) });
    key(slider("v3-ott-time"), "ArrowUp");
    expect(setParam.mock.lastCall![0]).toBe(1);
    expect(setParam.mock.lastCall![1]).toBeCloseTo(115 / 495 + 0.01, 9);
    key(slider("v3-ott-up"), "End");                           // Upward 200 %
    expect(setParam).toHaveBeenLastCalledWith(8, 1, { gesture: expect.any(String) });
    key(slider("v3-ott-down"), "Home");
    expect(setParam).toHaveBeenLastCalledWith(9, 0, { gesture: expect.any(String) });
    key(slider("v3-ott-in"), "End");                           // +24 dB
    expect(setParam).toHaveBeenLastCalledWith(7, 1, { gesture: expect.any(String) });
    key(slider("v3-ott-mix"), "Home");
    expect(setParam).toHaveBeenLastCalledWith(5, 0, { gesture: expect.any(String) });

    // Time reads as a percentage of 120 ms; Up runs to 200 %
    render(ott({ 1: 55 / 495, 8: 0.75, 9: 0.5, 7: 27 / 48 }));
    expect(["v3-ott-time", "v3-ott-up", "v3-ott-down", "v3-ott-in"].map(shown)).toEqual(["50%", "150%", "50%", "+3.0 dB"]);

    render(ott());
    const trims = [...host.querySelectorAll('[data-testid="v3-ott-trim"]')];
    expect(trims.map((t) => t.getAttribute("aria-label"))).toEqual(["Low Gain", "Mid Gain", "High Gain"]);
    expect(trims[0].getAttribute("aria-valuetext")).toBe("0.0 dB");
    key(trims[0], "ArrowUp");                                  // +0.5 dB
    expect(setParam).toHaveBeenLastCalledWith(2, 12.5 / 24, { gesture: expect.any(String) });
    key(trims[2], "End");
    expect(setParam).toHaveBeenLastCalledWith(4, 1, { gesture: expect.any(String) });
    key(trims[1], "PageDown");                                 // -3 dB
    expect(setParam.mock.lastCall![0]).toBe(3);
    expect(setParam.mock.lastCall![1]).toBeCloseTo(9 / 24, 9);
  });

  it("draws a seven-parameter row (an old snapshot) without the newer controls, not with dead ones", () => {
    const old = ott();
    render({ ...old, params: old.params.slice(0, 7) });
    for (const id of ["v3-ott-up", "v3-ott-down", "v3-ott-in", "v3-ott-thr"]) expect(host.querySelector(`[data-testid="${id}"]`), id).toBeNull();
    for (const id of ["v3-ott-amount", "v3-ott-time", "v3-ott-mix", "v3-ott-output"]) expect(host.querySelector(`[data-testid="${id}"]`), id).not.toBeNull();
    expect(host.querySelectorAll('[data-testid="v3-ott-trim"]')).toHaveLength(3);
    expect(host.querySelectorAll('[data-testid="v3-ott-thr-up"]')).toHaveLength(3);    // the fixed thresholds still show
  });

  it("makes one band-slider drag one gesture, sideways across the full range", async () => {
    render(ott());
    const trim = host.querySelector('[data-testid="v3-ott-trim"]')!;
    const frame = () => act(async () => { await new Promise((r) => setTimeout(r, 40)); });   // let the per-frame send flush
    act(() => { trim.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 100, pointerId: 1 })); });
    act(() => { trim.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 110, pointerId: 1 })); });
    await frame();
    act(() => { trim.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 120, pointerId: 1 })); });
    await frame();
    act(() => { trim.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 120, pointerId: 1 })); });
    // jsdom has no layout: the drag span falls back to 80 px for the full 24 dB, so 10 px = +3 dB, 20 px = +6 dB
    const values = setParam.mock.calls.map((c) => c[1] as number);
    expect(values[0]).toBeCloseTo(15 / 24, 9);
    expect(setParam).toHaveBeenLastCalledWith(2, 18 / 24, { gesture: expect.any(String) });
    // several sends during the drag, all under the one gesture (one undo step)
    expect(setParam.mock.calls.length).toBeGreaterThanOrEqual(2);
    const gestures = new Set(setParam.mock.calls.map((c) => (c[2] as { gesture: string }).gesture));
    expect(gestures.size).toBe(1);
    // the next drag is a new gesture
    act(() => { trim.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 100, pointerId: 1 })); });
    act(() => { trim.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 90, pointerId: 1 })); });
    act(() => { trim.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 90, pointerId: 1 })); });
    expect(new Set(setParam.mock.calls.map((c) => (c[2] as { gesture: string }).gesture)).size).toBe(2);
    // a threshold slider spans its own 48 dB over the same 80 px: 10 px = +6 dB
    setParam.mockClear();
    const thr = host.querySelector('[data-testid="v3-ott-thr"]')!;
    act(() => { thr.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 100, pointerId: 2 })); });
    act(() => { thr.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 110, pointerId: 2 })); });
    await frame();
    act(() => { thr.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 110, pointerId: 2 })); });
    expect(setParam).toHaveBeenLastCalledWith(10, 30 / 48, { gesture: expect.any(String) });
    expect(new Set(setParam.mock.calls.map((c) => (c[2] as { gesture: string }).gesture)).size).toBe(1);
  });

  it("says when Depth 0 means no compression, and leaves every control live (nothing is skipped)", () => {
    render(ott({ 0: 0 }));
    const note = host.querySelector('[data-testid="v3-ott-note"]')!;
    expect(note.textContent).toBe("Depth 0: no compression.");
    expect(note.getAttribute("title")).toContain("band gains, Mix and Output still apply");
    // the band gains and Mix still do something at Depth 0, so none of them is drawn inert
    expect(host.querySelector(".inert")).toBeNull();
    const mix = host.querySelector('[data-testid="v3-ott-mix"] [role="slider"]')!;
    expect(mix.getAttribute("aria-valuetext")).not.toContain("skipped");
    expect(host.querySelector('[data-testid="v3-ott-trim"]')!.getAttribute("aria-valuetext")).toBe("0.0 dB");
    key(mix, "Home");
    expect(setParam).toHaveBeenLastCalledWith(5, 0, { gesture: expect.any(String) });
    render(ott());
    expect(host.querySelector('[data-testid="v3-ott-note"]')).toBeNull();
  });

  it("draws Output from unity: a tick at 0 dB, and no arc at 0 dB", () => {
    render(ott({ 6: 0.75 }));                                  // Output 0 dB
    const out = host.querySelector('[data-testid="v3-ott-output"]')!;
    expect(out.querySelector("line.unity")).not.toBeNull();
    expect(out.querySelector("path.value")!.getAttribute("d")).toBe("");
    render(ott());                                             // -1 dB: a short arc down from unity
    expect(out.querySelector("path.value")!.getAttribute("d")).not.toBe("");
  });

  it("is titled OTT and fits its thumbnail in the 44×14 slot", () => {
    expect(ottPanelDef.title).toBe("OTT");
    render(ott(), "Mini");
    const mini = host.querySelector('[data-testid="v3-ott-mini"]')!;
    expect([mini.getAttribute("width"), mini.getAttribute("height")]).toEqual(["44", "14"]);
  });

  it("minimized ticks are idle without a frame and follow the bands with one", () => {
    render(ott(), "Mini");
    const mini = () => host.querySelector('[data-testid="v3-ott-mini"]')!;
    expect(mini().classList.contains("idle")).toBe(true);
    expect(mini().querySelectorAll("rect")).toHaveLength(0);
    meter([{ levelDb: -50, gainDb: 12 }, { levelDb: -10, gainDb: -24 }, { levelDb: -30, gainDb: 0 }]);
    expect(mini().classList.contains("idle")).toBe(false);
    const rects = [...mini().querySelectorAll("rect")];
    // half-height 7: +12 dB is half the ±24 dB scale, -24 dB all of it
    expect(rects.map((r) => Number(r.getAttribute("height")))).toEqual([3.5, 7]);
  });
});
