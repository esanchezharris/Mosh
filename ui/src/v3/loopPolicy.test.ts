import { describe, expect, it } from "vitest";
import {
  contributionLabel, loopActionTarget, loopAvailable, loopPlaying, loopRecording,
  loopTarget, loopTargetLabel, LOOP_ACTIONS, takeCountLabel, type LoopAction,
} from "./loopPolicy";
import type { LoopContribution, LoopState } from "../types";

const part = (id: string, over: Partial<LoopContribution> = {}): LoopContribution =>
  ({ id, label: `Part ${id}`, keeper: false, rejected: false, ...over });

function loop(over: Partial<LoopState> = {}): LoopState {
  return {
    engaged: true,
    phase: "idle",
    leadTrackId: "11",
    takesTrackId: "12",
    transport: { recording: false, playing: false, positionSec: 0 },
    listening: { qn: 0, bar: 1, entryQn: null, leadQn: 8 },
    currentId: null,
    lastId: null,
    reviewId: null,
    auditionedId: null,
    contributions: [],
    phoneConnected: false,
    phoneSeenMs: 0,
    blockReason: "",
    ...over,
  };
}

describe("loopTarget", () => {
  it("is the current pass while recording, whatever is selected", () => {
    const state = loop({
      transport: { recording: true, playing: true, positionSec: 4 },
      currentId: "p3", lastId: "p2", contributions: [part("p1"), part("p2")],
    });
    expect(loopTarget(state, "p1")).toBe("p3");
  });

  it("falls back selection → auditioned → last when stopped", () => {
    const parts = [part("p1"), part("p2")];
    expect(loopTarget(loop({ contributions: parts, auditionedId: "p2", lastId: "p1" }), "p1")).toBe("p1");
    expect(loopTarget(loop({ contributions: parts, auditionedId: "p2", lastId: "p1" }), null)).toBe("p2");
    expect(loopTarget(loop({ contributions: parts, auditionedId: null, lastId: "p1" }), null)).toBe("p1");
    expect(loopTarget(loop({ contributions: parts }), null)).toBeNull();
    // a selection that is not a contribution is not a target
    expect(loopTarget(loop({ contributions: parts }), "gone")).toBeNull();
  });

  it("has no target at all without a loop", () => {
    expect(loopTarget(null, "p1")).toBeNull();
    expect(loopTarget(undefined, "p1")).toBeNull();
  });
});

describe("loopAvailable", () => {
  const ctx = (over: Partial<{ loop: LoopState | null; selected: string | null; pending: boolean }> = {}) =>
    ({ loop: loop(), selected: null, pending: false, ...over });

  it("disables EVERY action, including stop, when the loop is not engaged", () => {
    const off = ctx({ loop: loop({ engaged: false }) });
    for (const action of LOOP_ACTIONS) expect(loopAvailable(action, off), action).toBe(false);
    const none = ctx({ loop: null });
    for (const action of LOOP_ACTIONS) expect(loopAvailable(action, none), action).toBe(false);
  });

  it("disables everything EXCEPT stop while the Mac says it cannot record", () => {
    const blocked = ctx({ loop: loop({ blockReason: "No audio device — recording is unavailable on this Mac" }) });
    // Stop is the one button that must never be dark on an engaged loop. The interface
    // can vanish mid-take (a bus-powered box unplugged, a driver falling over), which is
    // exactly when blockReason appears and exactly when the producer needs to stop the
    // transport that is still rolling. The phone pad already works this way — its
    // policy.ts returns true for stop the moment it is connected and engaged — so a
    // disabled Stop here was also a divergence between the two surfaces.
    expect(loopAvailable("stop", blocked)).toBe(true);
    for (const action of LOOP_ACTIONS.filter((a) => a !== "stop")) {
      expect(loopAvailable(action, blocked), action).toBe(false);
    }
  });

  it("keeps stop available while every other action is held by a pending request", () => {
    const busy = ctx({ pending: true, loop: loop({ lastId: "p1", contributions: [part("p1")] }) });
    expect(loopAvailable("stop", busy)).toBe(true);
    for (const action of LOOP_ACTIONS.filter((a) => a !== "stop")) {
      expect(loopAvailable(action, busy), action).toBe(false);
    }
  });

  it("during the count-in only stop is available, even with a pass and a selection in hand", () => {
    const countingIn = loop({
      phase: "count_in", transport: { recording: true, playing: true, positionSec: 0 },
      currentId: "p2", lastId: "p1", contributions: [part("p1")],
    });
    for (const action of LOOP_ACTIONS)
      expect(loopAvailable(action, ctx({ loop: countingIn, selected: "p1" })), action).toBe(action === "stop");
    // the same loop one moment later, past the downbeat: Keep and Again are live again
    const rolling = { ...countingIn, phase: "recording" as const };
    expect(loopAvailable("keep", ctx({ loop: rolling }))).toBe(true);
    expect(loopAvailable("again", ctx({ loop: rolling }))).toBe(true);
  });

  it("gates record on not already recording, and play_all never", () => {
    expect(loopAvailable("record", ctx())).toBe(true);
    expect(loopAvailable("play_all", ctx())).toBe(true);
    const rec = ctx({ loop: loop({ transport: { recording: true, playing: true, positionSec: 1 } }) });
    expect(loopAvailable("record", rec)).toBe(false);
    expect(loopAvailable("play_all", rec)).toBe(true);
  });

  it("gates the cursor actions on a stopped transport", () => {
    const cursor: LoopAction[] = ["navigate", "home", "lead_in"];
    for (const action of cursor) expect(loopAvailable(action, ctx()), action).toBe(true);
    const playing = ctx({ loop: loop({ transport: { recording: false, playing: true, positionSec: 1 } }) });
    for (const action of cursor) expect(loopAvailable(action, playing), action).toBe(false);
    const rec = ctx({ loop: loop({ transport: { recording: true, playing: true, positionSec: 1 } }) });
    for (const action of cursor) expect(loopAvailable(action, rec), action).toBe(false);
  });

  it("gates hear on the current pass while recording and on an explicit selection otherwise", () => {
    const recNoPass = ctx({ loop: loop({ transport: { recording: true, playing: true, positionSec: 1 }, currentId: null }) });
    expect(loopAvailable("hear", recNoPass)).toBe(false);
    const recPass = ctx({ loop: loop({ transport: { recording: true, playing: true, positionSec: 1 }, currentId: "p9" }) });
    expect(loopAvailable("hear", recPass)).toBe(true);
    // stopped: an auditioned/last fallback is NOT enough — hear needs a pick
    const fallback = ctx({ loop: loop({ lastId: "p1", contributions: [part("p1")] }) });
    expect(loopAvailable("hear", fallback)).toBe(false);
    expect(loopAvailable("hear", { ...fallback, selected: "p1" })).toBe(true);
  });

  it("gates keep and again on having a target at all", () => {
    expect(loopAvailable("keep", ctx())).toBe(false);
    expect(loopAvailable("again", ctx())).toBe(false);
    const withTarget = ctx({ loop: loop({ lastId: "p1", contributions: [part("p1")] }) });
    expect(loopAvailable("keep", withTarget)).toBe(true);
    expect(loopAvailable("again", withTarget)).toBe(true);
  });
});

describe("loopActionTarget", () => {
  it("sends the selection for a stopped hear, the loop target for keep/again, nothing else", () => {
    const state = loop({ contributions: [part("p1"), part("p2")], lastId: "p2" });
    expect(loopActionTarget("hear", { loop: state, selected: "p1", pending: false })).toBe("p1");
    expect(loopActionTarget("keep", { loop: state, selected: null, pending: false })).toBe("p2");
    expect(loopActionTarget("again", { loop: state, selected: "p1", pending: false })).toBe("p1");
    expect(loopActionTarget("record", { loop: state, selected: "p1", pending: false })).toBeNull();
    expect(loopActionTarget("stop", { loop: state, selected: "p1", pending: false })).toBeNull();
    const rec = loop({ transport: { recording: true, playing: true, positionSec: 1 }, currentId: "p9" });
    expect(loopActionTarget("hear", { loop: rec, selected: "p1", pending: false })).toBe("p9");
  });
});

describe("labels", () => {
  it("names a part by what happened to it", () => {
    expect(contributionLabel(part("a", { label: "Part 1" }))).toBe("Part 1 · preserved");
    expect(contributionLabel(part("a", { label: "Part 1", keeper: true }))).toBe("Part 1 · kept");
    expect(contributionLabel(part("a", { label: "Part 1", rejected: true }))).toBe("Part 1 · preserved redo");
    // rejected wins over keeper, exactly as the pad renders it
    expect(contributionLabel(part("a", { label: "Part 1", keeper: true, rejected: true }))).toBe("Part 1 · preserved redo");
  });

  it("describes the target the buttons will act on", () => {
    expect(loopTargetLabel(loop({ transport: { recording: true, playing: true, positionSec: 1 } }), null))
      .toBe("current recording");
    expect(loopTargetLabel(loop({ contributions: [part("p1", { label: "Part 1", keeper: true })], lastId: "p1" }), null))
      .toBe("Part 1 · kept");
    expect(loopTargetLabel(loop(), null)).toBe("no part selected");
    expect(loopTargetLabel(null, null)).toBe("no part selected");
  });
});

describe("transport readers", () => {
  it("read the nested transport block the engine writes", () => {
    expect(loopRecording(loop({ transport: { recording: true, playing: true, positionSec: 0 } }))).toBe(true);
    expect(loopPlaying(loop({ transport: { recording: false, playing: true, positionSec: 0 } }))).toBe(true);
    expect(loopRecording(null)).toBe(false);
    expect(loopPlaying(undefined)).toBe(false);
  });
});

describe("takeCountLabel (the Booth's take counter)", () => {
  const rec = { recording: true, playing: true, positionSec: 0 };
  it("reads No takes yet, then Take 1 while the first pass records", () => {
    expect(takeCountLabel(loop())).toBe("No takes yet");
    expect(takeCountLabel(loop({ transport: rec, phase: "recording", currentId: "p1" }))).toBe("Take 1");
  });
  it("counts landed passes and kept ones", () => {
    expect(takeCountLabel(loop({ contributions: [part("1"), part("2", { keeper: true }), part("3")] }))).toBe("Take 3 · 1 kept");
    expect(takeCountLabel(loop({ contributions: [part("1"), part("2")] }))).toBe("Take 2");
  });
  it("counts the pass in flight: the engine lists a pass only once it lands (review finding)", () => {
    const recording = loop({ transport: rec, phase: "recording", currentId: "p3",
      contributions: [part("1"), part("2", { keeper: true })] });
    expect(takeCountLabel(recording)).toBe("Take 3 · 1 kept");
  });
});
