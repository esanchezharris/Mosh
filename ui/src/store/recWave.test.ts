import { describe, it, expect } from "vitest";
import { adoptLiveTakes, binsFromPunchIn, onRecWave, poolBins, REC_WAVE_DONE_CAP } from "./events";
import type { LiveTakeWave, Snapshot } from "../types";

// The "rec_wave" rail: the take being recorded, growing (MoshOps.RecWave.cpp sends each
// 40 ms bin once), and the hand-off of its picture to the clip it becomes.

type Slice = { recWave: Record<string, LiveTakeWave>; recWaveDone: LiveTakeWave[] };
const empty = (): Slice => ({ recWave: {}, recWaveDone: [] });

function apply(payload: unknown, before: Slice = empty()): Slice {
  let state = before;
  const set = (patch: (s: Slice) => Partial<Slice>) => { state = { ...state, ...patch(state) }; };
  onRecWave({ type: "rec_wave", payload } as never, set as never);
  return state;
}

const frame = (over: Record<string, unknown> = {}) => ({
  trackId: "1013", key: "1", file: "/takes/a.wav", startSec: 4, punchInSec: 4, secPerBin: 0.04, from: 0, bins: [], ...over,
});
const bin = (a: number): [number, number] => [-a, a];

describe("onRecWave", () => {
  it("announces a take before its first bin: the lane exists with no bins", () => {
    const s = apply({ takes: [frame()] });
    expect(s.recWave["1013"]).toEqual({ trackId: "1013", key: "1", file: "/takes/a.wav", startSec: 4, punchInSec: 4, secPerBin: 0.04, bins: [] });
    expect(s.recWaveDone).toEqual([]);
  });

  it("accumulates: each frame's bins are appended where `from` says", () => {
    let s = apply({ takes: [frame({ bins: [bin(0.1), bin(0.2)] })] });
    s = apply({ takes: [frame({ from: 2, bins: [bin(0.3)] })] }, s);
    s = apply({ takes: [frame({ from: 3, bins: [bin(0.4), bin(0.5)] })] }, s);
    expect(s.recWave["1013"].bins).toEqual([bin(0.1), bin(0.2), bin(0.3), bin(0.4), bin(0.5)]);
  });

  it("a missed frame leaves silence, so later bins keep their own time", () => {
    let s = apply({ takes: [frame({ bins: [bin(0.1)] })] });
    s = apply({ takes: [frame({ from: 4, bins: [bin(0.9)] })] }, s);
    expect(s.recWave["1013"].bins).toEqual([bin(0.1), [0, 0], [0, 0], [0, 0], bin(0.9)]);
  });

  it("a frame that overlaps replaces what it covers instead of doubling it", () => {
    let s = apply({ takes: [frame({ bins: [bin(0.1), bin(0.2), bin(0.3)] })] });
    s = apply({ takes: [frame({ from: 1, bins: [bin(0.7), bin(0.8)] })] }, s);
    expect(s.recWave["1013"].bins).toEqual([bin(0.1), bin(0.7), bin(0.8)]);
  });

  it("a new key on the lane is a new take: the buffer restarts and the old take waits for its clip", () => {
    let s = apply({ takes: [frame({ bins: [bin(0.1), bin(0.2)] })] });
    s = apply({ takes: [frame({ key: "2", file: "/takes/b.wav", startSec: 9, punchInSec: 9, bins: [bin(0.6)] })] }, s);
    expect(s.recWave["1013"]).toMatchObject({ key: "2", file: "/takes/b.wav", startSec: 9, bins: [bin(0.6)] });
    expect(s.recWaveDone.map((t) => [t.key, t.file, t.bins.length])).toEqual([["1", "/takes/a.wav", 2]]);
  });

  it("`ended` clears every lane and keeps each take for the hand-off", () => {
    let s = apply({ takes: [frame({ bins: [bin(0.1)] }), frame({ trackId: "1020", key: "2", file: "/takes/b.wav", bins: [bin(0.2)] })] });
    s = apply({ takes: [], ended: true }, s);
    expect(s.recWave).toEqual({});
    expect(s.recWaveDone.map((t) => t.file).sort()).toEqual(["/takes/a.wav", "/takes/b.wav"]);
  });

  it("a take that never got a bin is not kept for a hand-off", () => {
    const s = apply({ takes: [], ended: true }, apply({ takes: [frame()] }));
    expect(s).toEqual(empty());
  });

  it("one lane's frame leaves the other lanes alone", () => {
    let s = apply({ takes: [frame({ bins: [bin(0.1)] }), frame({ trackId: "1020", key: "2", file: "/takes/b.wav", bins: [bin(0.2)] })] });
    s = apply({ takes: [frame({ from: 1, bins: [bin(0.3)] })] }, s);
    expect(s.recWave["1020"].bins).toEqual([bin(0.2)]);
    expect(s.recWave["1013"].bins).toEqual([bin(0.1), bin(0.3)]);
  });

  it("orders a bin's pair and ignores entries that name no lane or no take", () => {
    const s = apply({ takes: [frame({ bins: [[0.5, -0.25]] }), { key: "9" }, { trackId: "x" }, null] });
    expect(Object.keys(s.recWave)).toEqual(["1013"]);
    expect(s.recWave["1013"].bins).toEqual([[-0.25, 0.5]]);
    expect(apply(undefined)).toEqual(empty());
  });

  it("finished takes that never land are capped, oldest out first", () => {
    let s = empty();
    for (let i = 1; i <= REC_WAVE_DONE_CAP + 3; i++)
      s = apply({ takes: [frame({ key: String(i), file: `/takes/${i}.wav`, bins: [bin(0.1)] })] }, s);
    expect(s.recWaveDone.length).toBe(REC_WAVE_DONE_CAP);
    expect(s.recWaveDone[0].file).toBe("/takes/3.wav");
  });
});

describe("poolBins / binsFromPunchIn", () => {
  it("leaves a short take alone and pools a long one without losing a peak", () => {
    expect(poolBins([bin(0.1), bin(0.2)], 640)).toEqual([bin(0.1), bin(0.2)]);
    const long = Array.from({ length: 1000 }, (_, i) => bin(i === 777 ? 0.95 : 0.1));
    const pooled = poolBins(long, 100);
    expect(pooled.length).toBe(100);
    expect(Math.max(...pooled.map((p) => p[1]))).toBe(0.95);
    expect(pooled[77]).toEqual(bin(0.95));   // and it stays at its own time
  });

  it("drops the bins before the punch-in", () => {
    const take = { startSec: 2, punchInSec: 2.08, secPerBin: 0.04, bins: [bin(0.1), bin(0.2), bin(0.3)] };
    expect(binsFromPunchIn(take)).toEqual([bin(0.3)]);
    expect(binsFromPunchIn({ ...take, punchInSec: 2 })).toEqual(take.bins);
  });
});

describe("adoptLiveTakes", () => {
  const take = (file: string, n = 3): LiveTakeWave =>
    ({ trackId: "takes", key: file, file, startSec: 0, punchInSec: 0, secPerBin: 0.04, bins: Array.from({ length: n }, (_, i) => bin((i + 1) / 10)) });
  const snap = (clips: Record<string, { id: string; sourceFile?: string; type?: string }[]>): Pick<Snapshot, "tracks"> => ({
    tracks: Object.entries(clips).map(([id, list], index) => ({
      id, index, name: id,
      clips: list.map((c) => ({ name: c.id, type: "wave", start: 0, offset: 0, length: 1, hasRenderLayer: false, ...c })),
    })) as Snapshot["tracks"],
  });
  const state = (over: Partial<Parameters<typeof adoptLiveTakes>[1]> = {}) =>
    ({ recWave: {}, recWaveDone: [], peaks: {}, peaksSourceKey: {}, ...over });

  it("seeds the landed clip's peaks from a finished take with the same source file, on whatever track", () => {
    // Keep: the clip is on the Lead, the take was recorded on Takes.
    const out = adoptLiveTakes(snap({ lead: [{ id: "c1", sourceFile: "/takes/a.wav" }], takes: [] }), state({ recWaveDone: [take("/takes/a.wav")] }));
    expect(out?.peaks.c1).toEqual([bin(0.1), bin(0.2), bin(0.3)]);
    expect(out?.recWaveDone).toEqual([]);
  });

  it("does not claim the source key, so the real peaks are still fetched", () => {
    const out = adoptLiveTakes(snap({ takes: [{ id: "c1", sourceFile: "/takes/a.wav" }] }), state({ recWaveDone: [take("/takes/a.wav")] }));
    expect(out).not.toBeNull();
    expect(out).not.toHaveProperty("peaksSourceKey");
  });

  it("works when the clip's snapshot arrives BEFORE the take is known to have ended", () => {
    const out = adoptLiveTakes(snap({ lead: [{ id: "c1", sourceFile: "/takes/a.wav" }] }),
      state({ recWave: { takes: take("/takes/a.wav") } }));
    expect(out?.peaks.c1?.length).toBe(3);
    expect(out?.recWave).toEqual({});          // its clip exists: the take is over
  });

  it("leaves a take whose clip has not landed, and other clips, untouched", () => {
    const s = state({ recWave: { takes: take("/takes/b.wav") }, recWaveDone: [take("/takes/a.wav")] });
    expect(adoptLiveTakes(snap({ takes: [{ id: "old", sourceFile: "/takes/old.wav" }] }), s)).toBeNull();
    const out = adoptLiveTakes(snap({ takes: [{ id: "old", sourceFile: "/takes/old.wav" }, { id: "c1", sourceFile: "/takes/a.wav" }] }), s);
    expect(Object.keys(out!.peaks)).toEqual(["c1"]);
    expect(out!.recWave.takes.file).toBe("/takes/b.wav");   // still growing
  });

  it("never overwrites real peaks already fetched for that file", () => {
    const real: [number, number][] = [[-1, 1]];
    const out = adoptLiveTakes(snap({ takes: [{ id: "c1", sourceFile: "/takes/a.wav" }] }),
      state({ recWaveDone: [take("/takes/a.wav")], peaks: { c1: real }, peaksSourceKey: { c1: "/takes/a.wav" } }));
    expect(out?.peaks.c1).toBe(real);
    expect(out?.recWaveDone).toEqual([]);
  });

  it("hands over only the take, not a count-in recorded before it", () => {
    const withPreRoll = { ...take("/takes/a.wav", 4), startSec: 0, punchInSec: 0.08 };
    const out = adoptLiveTakes(snap({ takes: [{ id: "c1", sourceFile: "/takes/a.wav" }] }), state({ recWaveDone: [withPreRoll] }));
    expect(out?.peaks.c1).toEqual([bin(0.3), bin(0.4)]);
  });
});
