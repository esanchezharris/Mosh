import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { builtinPlugin } from "../../mock/builtins";
import { useStore } from "../../store";
import type { GateMeter, Plugin } from "../../types";
import { SUMMARY_CHARS } from "./compressor";
import { gatePanelDef } from "./GatePanel";
import {
  GATE_DEFAULTS, GATE_DETECTOR_WINDOW_MS, GATE_HYSTERESIS_DB, GATE_PARAM, GATE_RANGES, gateAxisPos, gateCloseDb,
  gateDoesNothing, gateHint, gateMeterOf, gateNextOpen, gateSettings, gateSummary, gateView, gateWaitMs, timeDialPos,
  timeNormFromDial,
} from "./gate";
import { normOf } from "./params";
import { PANELS } from "./registry";
import type { PanelProps } from "./types";

/** A native-default Mosh Gate (exactly what the engine and the mock send), with overrides
 *  in physical units by control name. */
function gate(phys: Partial<Record<keyof typeof GATE_PARAM, number>> = {}, enabled = true): Plugin {
  const p = builtinPlugin("moshGate", 0)!;
  const at = new Map<number, { k: keyof typeof GATE_RANGES; v: number }>(
    (Object.keys(phys) as (keyof typeof GATE_PARAM)[]).map((k) => [GATE_PARAM[k], { k, v: phys[k]! }]));
  return {
    ...p, enabled,
    params: p.params.map((q) => {
      const o = at.get(q.index);
      return o ? { ...q, value: normOf(undefined, o.v, GATE_RANGES[o.k]) } : q;
    }),
  };
}

describe("Mosh Gate maths (MoshGateDsp.cpp)", () => {
  it("mirrors the engine's five parameters, their order, ranges and defaults", () => {
    // MoshGatePlugin.cpp addParam order and MoshFxDsp.h GateSettings.
    expect(GATE_PARAM).toEqual({ threshold: 0, attack: 1, hold: 2, release: 3, range: 4 });
    expect(GATE_RANGES).toEqual({
      threshold: { min: -80, max: 0 }, attack: { min: 0.1, max: 100 }, hold: { min: 0, max: 1000 },
      release: { min: 5, max: 2000 }, range: { min: -80, max: 0 },
    });
    expect(GATE_DEFAULTS).toEqual({ threshold: -45, attack: 1, hold: 80, release: 150, range: -80 });
    expect(GATE_HYSTERESIS_DB).toBe(3);
    expect(GATE_DETECTOR_WINDOW_MS).toBe(20);
  });

  it("reads the mock's (the engine's) defaults in physical units", () => {
    const p = builtinPlugin("moshGate", 0)!;
    expect(p.name).toBe("Mosh Gate");
    expect(p.params.map((q) => q.name)).toEqual(["Threshold", "Attack", "Hold", "Release", "Range"]);
    expect(p.params.every((q) => typeof q.min === "number" && typeof q.max === "number")).toBe(true);
    const s = gateSettings(p);
    expect(s.thresholdDb).toBeCloseTo(-45, 9);
    expect(s.attackMs).toBeCloseTo(1, 9);
    expect(s.holdMs).toBeCloseTo(80, 9);
    expect(s.releaseMs).toBeCloseTo(150, 9);
    expect(s.rangeDb).toBeCloseTo(-80, 9);
    expect(p.moshFx).toEqual({ kind: "gate", thresholdDb: -45, rangeDb: -80 });
  });

  it("opens at the threshold, closes 3 dB under it, and holds its state in between", () => {
    expect(gateCloseDb(-45)).toBe(-48);
    expect(gateNextOpen(false, -45, -45)).toBe(true);        // at the threshold: opens
    expect(gateNextOpen(false, -45.1, -45)).toBe(false);     // just under: a closed gate stays closed
    expect(gateNextOpen(false, -46.5, -45)).toBe(false);     // inside the band: still closed
    expect(gateNextOpen(true, -46.5, -45)).toBe(true);       // inside the band: an open gate stays open
    expect(gateNextOpen(true, -48, -45)).toBe(true);         // at the close level: still open
    expect(gateNextOpen(true, -48.1, -45)).toBe(false);      // under it: closes
    expect(gateNextOpen(true, -100, -45)).toBe(false);
  });

  it("waits the fixed 20 ms plus Hold before closing", () => {
    expect(gateWaitMs(0)).toBe(20);
    expect(gateWaitMs(80)).toBe(100);
    expect(gateWaitMs(-5)).toBe(20);
  });

  it("maps the time dials through a cube root, exactly invertible", () => {
    expect(timeDialPos(0)).toBe(0);
    expect(timeDialPos(1)).toBe(1);
    expect(timeNormFromDial(0.5)).toBe(0.125);               // half way round is an eighth of the range
    for (const n of [0, 0.001, 0.009, 0.0376, 0.25, 0.7, 1]) expect(timeNormFromDial(timeDialPos(n))).toBeCloseTo(n, 12);
    // the default attack (1 ms of 0.1..100) is a fifth of the way round, not 1 % of it
    expect(timeDialPos(normOf(undefined, 1, GATE_RANGES.attack))).toBeCloseTo(0.208, 3);
    expect(timeDialPos(-1)).toBe(0);
    expect(timeNormFromDial(2)).toBe(1);
    expect(timeDialPos(Number.NaN)).toBe(0);
  });

  it("places levels on the -80..0 dB axis", () => {
    expect(gateAxisPos(-80)).toBe(0);
    expect(gateAxisPos(0)).toBe(1);
    expect(gateAxisPos(-45)).toBeCloseTo(35 / 80, 12);
    expect(gateAxisPos(-100)).toBe(0);
    expect(gateAxisPos(6)).toBe(1);
  });

  it("turns a meter frame into the bars", () => {
    const frame = (levelDb: number, gainDb: number, open: boolean): GateMeter => ({ trackId: "t1", index: 0, type: "moshGate", levelDb, gainDb, open });
    expect(gateView(undefined)).toBeNull();
    expect(gateView(frame(-20, 0, true))).toEqual({ level: 0.75, reductionDb: 0, reduction: 0, open: true, gainText: "0.0 dB", levelText: "-20 dBFS" });
    const closed = gateView(frame(-60, -40, false))!;
    expect(closed).toMatchObject({ level: 0.25, reductionDb: 40, reduction: 0.5, open: false, gainText: "-40.0 dB" });
    expect(gateView(frame(-100, -80, false))).toMatchObject({ level: 0, reduction: 1, levelText: "-∞ dBFS", gainText: "-80.0 dB" });
    // a gain above 0 dB cannot happen; it must not draw as a negative reduction
    expect(gateView(frame(-20, 3, true))).toMatchObject({ reductionDb: 0, reduction: 0, gainText: "0.0 dB" });
  });

  it("accepts only its own frame type (a delete/reorder can leave another plugin's frame at its key)", () => {
    const own: GateMeter = { trackId: "t1", index: 0, itemId: "a", type: "moshGate", levelDb: -30, gainDb: 0, open: true };
    expect(gateMeterOf(own)).toBe(own);
    expect(gateMeterOf(own, "a")).toBe(own);
    expect(gateMeterOf(own, "b")).toBeUndefined();
    expect(gateMeterOf(undefined)).toBeUndefined();
    expect(gateMeterOf({ trackId: "t1", index: 0, type: "compressor", grDb: 3, inDb: -3, outDb: -6 })).toBeUndefined();
    expect(gateMeterOf({ ...own, gainDb: Number.NaN })).toBeUndefined();
    expect(gateMeterOf({ trackId: "t1", index: 0, type: "moshGate", levelDb: -30, gainDb: 0 } as unknown as GateMeter)).toBeUndefined();
  });

  it("summarises the threshold and the closed gain within the row's 16 characters", () => {
    expect(gateSummary(gate())).toBe("-45 dB · -80 dB");
    expect(gateSummary(gate({ threshold: -30, range: -20 }))).toBe("-30 dB · -20 dB");
    expect(gateSummary(gate({ threshold: -6.5, range: -12 }))).toBe("-6.5 dB · -12 dB");
    // tenths on both do not fit: whole dB
    expect(gateSummary(gate({ threshold: -45.5, range: -72.5 }))).toBe("-45 dB · -72 dB");
    expect(gateSummary(gate({ range: 0 }))).toBe("range 0: no cut");
    for (const t of [-80, -45.5, -12.3, 0]) for (const r of [-80, -72.5, -6.1, -0.1, 0])
      expect(gateSummary(gate({ threshold: t, range: r })).length).toBeLessThanOrEqual(SUMMARY_CHARS);
    expect(gateDoesNothing(-0.04)).toBe(true);
    expect(gateDoesNothing(-0.06)).toBe(false);
  });

  it("says in words where it opens and closes", () => {
    expect(gateHint(gateSettings(gate()))).toBe("Opens at -45 dBFS, closes 3 dB lower after 100 ms");
    expect(gateHint(gateSettings(gate({ threshold: -30.5, hold: 0 })))).toBe("Opens at -30.5 dBFS, closes 3 dB lower after 20 ms");
  });
});

describe("Mosh Gate panel", () => {
  let host: HTMLDivElement;
  let root: Root;
  let setParam: ReturnType<typeof vi.fn>;

  const render = (plugin: Plugin, which: "Panel" | "Mini" = "Panel") => {
    const props: PanelProps = { plugin, trackId: "t1", sampleRate: 48000, setParam: setParam as PanelProps["setParam"], setState: vi.fn() };
    const C = which === "Panel" ? gatePanelDef.Panel : gatePanelDef.Mini!;
    act(() => root.render(React.createElement(C, props)));
  };
  const key = (el: Element, k: string, init: KeyboardEventInit = {}) =>
    act(() => { el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, ...init })); });
  const meter = (levelDb: number, gainDb: number, open: boolean) =>
    act(() => useStore.setState({ pluginMeters: { "t1:0": { trackId: "t1", index: 0, type: "moshGate", levelDb, gainDb, open } } }));
  const q = (id: string) => host.querySelector(`[data-testid="${id}"]`);
  const slider = (id: string) => host.querySelector(`[data-testid="${id}"] [role="slider"]`)!;
  /** An inline percentage as a number (jsdom rewrites "40.0%" as "40%"). */
  const pct = (el: Element | null, prop: "left" | "width") => {
    const text = (el as HTMLElement).style[prop];
    expect(text).toMatch(/^[\d.]+%$/);
    return Number.parseFloat(text);
  };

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

  it("is the panel for moshGate, titled Gate, and marked as needing a track (its live meter)", () => {
    expect(PANELS.moshGate).toBe(gatePanelDef);
    expect(gatePanelDef.title).toBe("Gate");
    expect(gatePanelDef.needsTrack).toBe(true);
  });

  it("shows all five controls with their values, and no more", () => {
    render(gate());
    const dials = [...host.querySelectorAll(".pp-gate-dials .pp-dial")];
    expect(dials.map((d) => d.querySelector(".nm")!.textContent)).toEqual(["Threshold", "Attack", "Hold", "Release", "Range"]);
    expect(dials.map((d) => d.querySelector(".v")!.textContent)).toEqual(["-45.0 dB", "1.0 ms", "80 ms", "150 ms", "-80.0 dB"]);
    expect(host.querySelectorAll('[role="slider"]')).toHaveLength(5);
    expect(slider("v3-gate-threshold").getAttribute("aria-valuetext")).toBe("-45.0 dBFS");
    expect(q("v3-gate-note")).toBeNull();
  });

  it("is idle with no meter frame (one muted 'no signal'), and draws the live strip from one", () => {
    render(gate());
    expect(q("v3-gate-live")!.hasAttribute("data-live")).toBe(false);
    expect(host.textContent!.match(/no signal/g)).toHaveLength(1);
    expect(q("v3-gate-status")!.textContent).toBe("no signalGate");
    expect(q("v3-gate-open")).toBeNull();
    expect(q("v3-gate-level")).toBeNull();
    expect(q("v3-gate-gain")!.textContent).toBe("–");
    // the ticks are settings, not meter data: drawn with or without a frame
    expect(pct(q("v3-gate-thr-tick"), "left")).toBeCloseTo(43.8, 1);     // -45 of -80..0
    expect(pct(q("v3-gate-close-tick"), "left")).toBeCloseTo(40, 1);   // 3 dB under it

    meter(-60, -80, false);
    expect(q("v3-gate-live")!.hasAttribute("data-live")).toBe(true);
    expect(q("v3-gate-live")!.hasAttribute("data-open")).toBe(false);
    expect(q("v3-gate-open")!.hasAttribute("data-on")).toBe(false);
    expect(q("v3-gate-open")!.getAttribute("aria-label")).toBe("Gate closed");
    expect(q("v3-gate-status")!.textContent).toBe("Closed");
    expect(pct(q("v3-gate-level"), "width")).toBeCloseTo(25, 1);
    expect(q("v3-gate-gain")!.textContent).toBe("-80.0 dB");
    expect(q("v3-gate-gr")!.getAttribute("aria-valuenow")).toBe("80");
    expect(pct(q("v3-gate-gr")!.querySelector(".fill"), "width")).toBeCloseTo(100, 1);
    expect(host.textContent).not.toMatch(/no signal/);

    meter(-20, 0, true);
    expect(q("v3-gate-live")!.hasAttribute("data-open")).toBe(true);
    expect(q("v3-gate-open")!.hasAttribute("data-on")).toBe(true);
    expect(q("v3-gate-open")!.getAttribute("aria-label")).toBe("Gate open");
    expect(q("v3-gate-status")!.textContent).toBe("Open");
    expect(pct(q("v3-gate-level"), "width")).toBeCloseTo(75, 1);
    expect(q("v3-gate-gain")!.textContent).toBe("0.0 dB");
    expect(pct(q("v3-gate-gr")!.querySelector(".fill"), "width")).toBeCloseTo(0, 1);
    expect(host.querySelector(".pp-gate-bars")!.getAttribute("title"))
      .toBe("Open: level -20 dBFS, gain 0.0 dB. Opens at -45 dBFS, closes 3 dB lower after 100 ms");
  });

  it("moves the ticks with the threshold", () => {
    render(gate({ threshold: -20 }));
    expect(pct(q("v3-gate-thr-tick"), "left")).toBeCloseTo(75, 1);
    expect(pct(q("v3-gate-close-tick"), "left")).toBeCloseTo(71.3, 1);
  });

  it("stays idle (and does not throw) on another plugin's frame at its key", () => {
    act(() => useStore.setState({ pluginMeters: { "t1:0": { trackId: "t1", index: 0, type: "compressor", grDb: 6, inDb: -3, outDb: -9 } } }));
    render(gate());
    expect(q("v3-gate-live")!.hasAttribute("data-live")).toBe(false);
    expect(q("v3-gate-open")).toBeNull();
    render(gate(), "Mini");
    expect(q("v3-gate-mini")!.hasAttribute("data-live")).toBe(false);
  });

  it("sends the exact normalised value, to the right parameter, for each control", () => {
    render(gate());
    key(slider("v3-gate-threshold"), "End");
    expect(setParam).toHaveBeenLastCalledWith(0, 1, { gesture: expect.any(String) });
    key(slider("v3-gate-threshold"), "ArrowUp");               // linear: +1 % of the range
    expect(setParam.mock.lastCall![0]).toBe(0);
    expect(setParam.mock.lastCall![1]).toBeCloseTo(35 / 80 + 0.01, 9);
    key(slider("v3-gate-range"), "End");
    expect(setParam).toHaveBeenLastCalledWith(4, 1, { gesture: expect.any(String) });
    key(slider("v3-gate-range"), "Home");
    expect(setParam).toHaveBeenLastCalledWith(4, 0, { gesture: expect.any(String) });

    // The time dials: the key moves the DIAL 1 %, and the value sent is its cube.
    const attackPos = Math.cbrt(0.9 / 99.9);
    key(slider("v3-gate-attack"), "ArrowUp");
    expect(setParam.mock.lastCall![0]).toBe(1);
    expect(setParam.mock.lastCall![1]).toBeCloseTo((attackPos + 0.01) ** 3, 9);
    key(slider("v3-gate-hold"), "Home");
    expect(setParam).toHaveBeenLastCalledWith(2, 0, { gesture: expect.any(String) });
    key(slider("v3-gate-release"), "End");
    expect(setParam).toHaveBeenLastCalledWith(3, 1, { gesture: expect.any(String) });
    key(slider("v3-gate-release"), "PageUp");                  // +10 % of the dial
    expect(setParam.mock.lastCall![0]).toBe(3);
    expect(setParam.mock.lastCall![1]).toBeCloseTo((Math.cbrt(145 / 1995) + 0.1) ** 3, 9);
  });

  it("double-click returns a control to the engine's default", () => {
    render(gate({ threshold: -10, attack: 50, range: -6 }));
    const dbl = (id: string) => act(() => { slider(id).dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    dbl("v3-gate-threshold");
    expect(setParam.mock.lastCall![0]).toBe(0);
    expect(setParam.mock.lastCall![1]).toBeCloseTo(35 / 80, 9);
    dbl("v3-gate-attack");
    expect(setParam.mock.lastCall![0]).toBe(1);
    expect(setParam.mock.lastCall![1]).toBeCloseTo(0.9 / 99.9, 9);
    dbl("v3-gate-range");
    expect(setParam).toHaveBeenLastCalledWith(4, 0, { gesture: expect.any(String) });
  });

  it("draws Range from 0 dB (no cut): no arc at 0 dB, and a note that the gate changes nothing", () => {
    render(gate({ range: 0 }));
    expect(q("v3-gate-range")!.querySelector(".unity")).not.toBeNull();
    expect(q("v3-gate-range")!.querySelector(".value")!.getAttribute("d")).toBe("");
    expect(q("v3-gate-note")!.textContent).toBe("Range 0 dB: the gate changes nothing.");
    render(gate({ range: -40 }));
    expect(q("v3-gate-range")!.querySelector(".value")!.getAttribute("d")).not.toBe("");
    expect(q("v3-gate-note")).toBeNull();
  });

  it("dims its bars when bypassed", () => {
    render(gate({}, false));
    expect(q("v3-gate")!.classList.contains("off")).toBe(true);
    render(gate());
    expect(q("v3-gate")!.classList.contains("off")).toBe(false);
  });

  it("minimized: an idle bar without a frame, the reduction with one", () => {
    render(gate(), "Mini");
    const mini = () => q("v3-gate-mini")!;
    expect(mini().hasAttribute("data-live")).toBe(false);
    expect(mini().querySelector('[role="meter"]')!.getAttribute("aria-valuetext")).toBe("No signal");
    meter(-60, -40, false);
    expect(mini().hasAttribute("data-live")).toBe(true);
    expect(mini().querySelector('[role="meter"]')!.getAttribute("aria-valuetext")).toBe("Closed, -40.0 dB of gain");
    expect(pct(mini().querySelector(".fill"), "width")).toBeCloseTo(50, 1);
  });
});
