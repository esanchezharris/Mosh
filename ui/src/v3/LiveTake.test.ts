import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveTakeWave, Snapshot } from "../types";

// The growing take and the recording indicator. The last block mounts the real Arrangement
// and counts how often a clip that is NOT being recorded is drawn while the take grows.

vi.mock("../bridge", async (original) => ({ ...await original<typeof import("../bridge")>(), onEvent: vi.fn(() => () => {}) }));
const drawn = vi.hoisted(() => ({ idle: 0, live: 0 }));
vi.mock("./waves/SilhouetteWave", () => ({
  SilhouetteWave: (props: { live?: boolean; peaks?: readonly unknown[] }) => {
    if (props.live) drawn.live += 1; else drawn.idle += 1;
    return React.createElement("div", { "data-testid": "v3-silhouette", "data-live": props.live || undefined, "data-columns": props.peaks?.length ?? 0 });
  },
}));

import { Arrangement } from "./Arrangement";
import { LIVE_COLUMNS, LiveTake, RecPill, liveTakeBox, recClock, recPillText, recStatus } from "./LiveTake";
import { useStore } from "../store";

const bin = (a: number): [number, number] => [-a, a];
const take = (over: Partial<LiveTakeWave> = {}): LiveTakeWave =>
  ({ trackId: "takes", key: "1", file: "/takes/a.wav", startSec: 4, punchInSec: 4, secPerBin: 0.04, bins: [], ...over });

describe("liveTakeBox", () => {
  it("starts at the punch-in and its right edge follows the playhead", () => {
    const box = liveTakeBox(take({ bins: Array.from({ length: 25 }, () => bin(0.2)) }), 0, 5.1, 100);
    expect(box.left).toBe(400);
    expect(box.width).toBeCloseTo(110);
    expect(box.wavePx).toBeCloseTo(100);        // 25 bins of 40 ms: the audio received so far
    expect(box.columns.length).toBe(25);
  });

  it("marks the punch-in during the count-in instead of growing backwards", () => {
    const box = liveTakeBox(take(), 0, 2.5, 100);   // the playhead is still before bar 2
    expect(box.left).toBe(400);
    expect(box.width).toBe(2);
    expect(box.columns).toEqual([]);
  });

  it("hides bins before the punch-in and pools a long take to the column budget", () => {
    const withPreRoll = take({ startSec: 3.92, punchInSec: 4, bins: [bin(0.9), bin(0.9), bin(0.1), bin(0.2)] });
    expect(liveTakeBox(withPreRoll, 0, 4.1, 100).columns).toEqual([bin(0.1), bin(0.2)]);
    const long = take({ bins: Array.from({ length: 5000 }, () => bin(0.3)) });
    expect(liveTakeBox(long, 0, 204, 10).columns.length).toBe(LIVE_COLUMNS);
  });

  it("with no waveform (a MIDI take) it is a plain block from where recording was first seen", () => {
    const box = liveTakeBox(undefined, 8, 9.5, 100);
    expect(box).toMatchObject({ left: 800, width: 150, wavePx: 0, columns: [] });
  });
});

describe("recStatus / recPillText", () => {
  const tracks = [{ id: "lead", name: "Lead vocal", armed: false }, { id: "takes", name: "Lead vocal · Takes", armed: true }, { id: "keys", name: "Keys", armed: true }];

  it("is nothing while not recording", () => {
    expect(recStatus({ recording: false, position: 9 }, tracks, { takes: take() })).toBeNull();
  });

  it("counts in until the playhead reaches the punch-in, then runs a clock from it", () => {
    const counting = recStatus({ recording: true, position: 2.5 }, tracks, { takes: take() })!;
    expect(counting.countIn).toBe(true);
    expect(recPillText(counting)).toBe("COUNT IN");
    const rolling = recStatus({ recording: true, position: 11.9 }, tracks, { takes: take() })!;
    expect(rolling.countIn).toBe(false);
    expect(recPillText(rolling)).toBe("REC 0:07 · Lead vocal · Takes");
  });

  it("names the lane with a take on the rail, not every armed track", () => {
    expect(recStatus({ recording: true, position: 5 }, tracks, { takes: take() })!.trackNames).toEqual(["Lead vocal · Takes"]);
  });

  it("before the first frame it falls back to the armed tracks and counts the extra lanes", () => {
    const s = recStatus({ recording: true, position: 5 }, tracks, {})!;
    expect(s.trackNames).toEqual(["Lead vocal · Takes", "Keys"]);
    expect(recPillText(s)).toBe("REC 0:00 · Lead vocal · Takes +1");
  });

  it("formats the clock as m:ss and never goes negative", () => {
    expect([recClock(0), recClock(7.9), recClock(65), recClock(600), recClock(-3)]).toEqual(["0:00", "0:07", "1:05", "10:00", "0:00"]);
  });
});

const snapshot: Snapshot = {
  schemaVersion: 1,
  session: { key: { tonic: "A", mode: "minor" }, tempo: 120, timeSigNumerator: 4, timeSigDenominator: 4, sampleRate: 48000, length: 16, editFile: "live.mosh", countInBars: 0 },
  tracks: [
    { id: "lead", index: 0, name: "Lead vocal", type: "audio", armed: false, monitor: "off",
      clips: [{ id: "kept", name: "kept", type: "wave", start: 0, offset: 0, length: 2, hasRenderLayer: false, sourceFile: "/takes/kept.wav" }] },
    { id: "takes", index: 1, name: "Lead vocal · Takes", type: "audio", armed: true, monitor: "off",
      clips: [{ id: "old", name: "old", type: "wave", start: 0, offset: 0, length: 2, hasRenderLayer: false, sourceFile: "/takes/old.wav" }] },
  ],
  transport: { playing: false, recording: false, looping: false, position: 0, loopStart: 0, loopEnd: 4 },
} as Snapshot;

describe("LiveTake in the arrangement", () => {
  let host: HTMLDivElement;
  let root: Root;
  const original = useStore.getState();
  const transport = (over: Partial<Snapshot["transport"]>) => ({ ...snapshot.transport, ...over });
  const q = (sel: string) => host.querySelector<HTMLElement>(sel);
  const row = (id: string) => q(`[data-testid="v3-track"][data-track-id="${id}"]`)!;

  beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    useStore.setState({ snapshot, selection: new Set(), selectedTrackId: "lead", editingClipId: null, ensurePeaks: vi.fn(),
      agentBusy: false, pxPerSec: 100, recWave: {}, recWaveDone: [], transport: transport({}) });
    drawn.idle = 0; drawn.live = 0;
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); useStore.setState(original); });

  it("draws nothing while not recording, even on an armed lane", () => {
    act(() => root.render(React.createElement(Arrangement, { snapshot })));
    expect(q('[data-testid="v3-live-take"]')).toBeNull();
    expect(q('[data-testid="v3-track-rec"]')).toBeNull();
    expect(row("takes").className).not.toMatch(/recording/);
  });

  it("grows the take on its lane with the real bins, and only that take is drawn live", () => {
    act(() => root.render(React.createElement(Arrangement, { snapshot })));
    act(() => useStore.setState({ transport: transport({ recording: true, playing: true, position: 4 }), recWave: { takes: take() } }));
    const live = () => row("takes").querySelector<HTMLElement>('[data-testid="v3-live-take"]')!;
    expect(live()).not.toBeNull();
    expect(live().getAttribute("data-live")).toBe("true");
    expect(live().style.left).toBe("400px");
    expect(row("lead").querySelector('[data-testid="v3-live-take"]')).toBeNull();

    act(() => useStore.setState({ transport: transport({ recording: true, playing: true, position: 5 }),
      recWave: { takes: take({ bins: Array.from({ length: 24 }, (_, i) => bin(i / 30)) }) } }));
    expect(live().style.width).toBe("100px");
    expect(live().getAttribute("data-bins")).toBe("24");
    expect(live().querySelector('[data-testid="v3-silhouette"]')!.getAttribute("data-columns")).toBe("24");
    expect(live().querySelector<HTMLElement>(".rec-wave")!.style.width).toBe("96px");

    // The clips already on the armed lane and on the Lead keep their own colour.
    for (const clip of Array.from(host.querySelectorAll('[data-testid="v3-clip"]')))
      expect(clip.querySelector("[data-live]"), clip.getAttribute("data-clip-id") ?? "").toBeNull();
    expect(host.querySelectorAll('[data-testid="v3-clip"]').length).toBe(2);   // anti-vacuity
  });

  it("marks the recording lane's header, and only that lane", () => {
    act(() => root.render(React.createElement(Arrangement, { snapshot })));
    act(() => useStore.setState({ transport: transport({ recording: true, playing: true, position: 4.2 }), recWave: { takes: take({ bins: [bin(0.2)] }) } }));
    expect(row("takes").className).toMatch(/\brecording\b/);
    expect(row("takes").querySelector('[data-testid="v3-track-rec"]')!.textContent).toBe("REC");
    expect(row("lead").className).not.toMatch(/\brecording\b/);
    expect(row("lead").querySelector('[data-testid="v3-track-rec"]')).toBeNull();
  });

  it("a growing take does not re-draw the rest of the arrangement", () => {
    act(() => root.render(React.createElement(Arrangement, { snapshot })));
    act(() => useStore.setState({ transport: transport({ recording: true, playing: true, position: 4 }), recWave: { takes: take({ bins: [bin(0.1), bin(0.2)] }) } }));
    const idleBefore = drawn.idle, liveBefore = drawn.live;
    expect(idleBefore).toBeGreaterThan(0);                 // the two landed clips were drawn
    // 30 ticks of a take: the playhead moves and bins arrive, exactly as the rail delivers them.
    for (let i = 1; i <= 30; i++) {
      act(() => useStore.setState((s) => ({
        transport: { ...s.transport, position: 4 + i / 30 },
        recWave: { takes: { ...s.recWave.takes, bins: [...s.recWave.takes.bins, bin(0.3)] } },
      })));
    }
    expect(drawn.live - liveBefore).toBe(30);              // the take itself did follow every tick
    expect(drawn.idle).toBe(idleBefore);                   // and no landed clip was drawn again
  });

  it("LiveTake alone: an unarmed lane with no take draws nothing; an armed MIDI lane grows a plain block", () => {
    useStore.setState({ transport: transport({ recording: true, playing: true, position: 8 }) });
    act(() => root.render(React.createElement("div", null,
      React.createElement(LiveTake, { trackId: "lead", armed: false, pxPerSec: 100 }),
      React.createElement(LiveTake, { trackId: "keys", armed: true, pxPerSec: 100 }))));
    expect(host.querySelectorAll('[data-testid="v3-live-take"]').length).toBe(1);
    act(() => useStore.setState({ transport: transport({ recording: true, playing: true, position: 9.5 }) }));
    const block = q('[data-testid="v3-live-take"]')!;
    expect(block.style.left).toBe("800px");
    expect(block.style.width).toBe("150px");
    expect(block.querySelector('[data-testid="v3-silhouette"]')).toBeNull();
  });

  it("the pill reads COUNT IN, then REC m:ss and the lane, and is gone when recording stops", () => {
    act(() => root.render(React.createElement(RecPill, { snapshot })));
    expect(q('[data-testid="v3-rec-pill"]')).toBeNull();
    act(() => useStore.setState({ transport: transport({ recording: true, playing: true, position: 2.5 }), recWave: { takes: take() } }));
    expect(q('[data-testid="v3-rec-pill"]')!.textContent).toBe("COUNT IN");
    expect(q('[data-testid="v3-rec-pill"]')!.getAttribute("data-state")).toBe("count-in");
    act(() => useStore.setState({ transport: transport({ recording: true, playing: true, position: 71.2 }) }));
    expect(q('[data-testid="v3-rec-pill"]')!.textContent).toBe("REC 1:07 · Lead vocal · Takes");
    act(() => useStore.setState({ transport: transport({ recording: false, playing: false, position: 71.2 }), recWave: {} }));
    expect(q('[data-testid="v3-rec-pill"]')).toBeNull();
  });
});
