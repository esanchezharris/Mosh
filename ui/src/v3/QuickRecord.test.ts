import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuickRecord, quickLeadTrack, quickSelected, quickSetupLabel, quickStatusText } from "./QuickRecord";
import { describeLoopResult } from "./useLoopRunner";
import { PADS } from "./loopPads";
import { useV3 } from "./shellState";
import { useStartMemory } from "./startMemory";
import { useStore } from "../store";
import type { CommandResult, LoopContribution, LoopState, Snapshot, Track } from "../types";

const track = (id: string, name: string, over: Partial<Track> = {}): Track =>
  ({ id, index: 0, name, type: "audio", volumeDb: 0, pan: 0, mute: false, solo: false, clips: [], plugins: [], ...over }) as unknown as Track;
const drums = () => track("21", "Drums", { type: "drum", isInstrument: true });

const part = (id: string, label: string, over: Partial<LoopContribution> = {}): LoopContribution =>
  ({ id, label, keeper: false, rejected: false, clipId: `c-${id}`, trackId: "12", ...over });

function loopState(over: Partial<LoopState> = {}): LoopState {
  return {
    engaged: true, phase: "idle", leadTrackId: "11", takesTrackId: "12",
    transport: { recording: false, playing: false, positionSec: 0 },
    listening: { qn: 8, bar: 3, entryQn: 8, leadQn: 4 },
    currentId: null, lastId: null, reviewId: null, auditionedId: null,
    contributions: [], phoneConnected: false, phoneSeenMs: 0, blockReason: "",
    ...over,
  };
}
const rolling = (over: Partial<LoopState> = {}): LoopState =>
  loopState({ phase: "recording", transport: { recording: true, playing: true, positionSec: 4 }, currentId: "p9", ...over });

function snapshotWith(tracks: Track[], loop?: LoopState): Snapshot {
  return {
    schemaVersion: 1,
    session: { sampleRate: 48000, tempo: 120, length: 16 },
    tracks,
    transport: { playing: false, recording: false, position: 0, looping: false, loopStart: 0, loopEnd: 0 },
    ...(loop ? { loop } : {}),
  } as unknown as Snapshot;
}
const snapshot = (loop?: LoopState): Snapshot =>
  snapshotWith([track("11", "Lead vocal"), track("12", "Lead vocal · Takes")], loop);

const ACTIONS = ["record", "keep", "again", "hear", "play-all", "stop"] as const;

describe("quick record — pure rules", () => {
  it("acts on the take last reviewed, else the last one captured, and only while it exists", () => {
    const parts = [part("p1", "Part 1"), part("p2", "Part 2")];
    expect(quickSelected(loopState({ contributions: parts, lastId: "p2", reviewId: "p1" }))).toBe("p1");
    expect(quickSelected(loopState({ contributions: parts, lastId: "p2" }))).toBe("p2");
    expect(quickSelected(loopState({ contributions: [], lastId: "p2" })), "an undone pass is not a target").toBeNull();
    expect(quickSelected(loopState())).toBeNull();
    expect(quickSelected(undefined)).toBeNull();
  });

  it("names the selected track as the Lead, else the remembered one, never the beat", () => {
    const snap = snapshotWith([drums(), track("11", "Lead vocal"), track("14", "Ad-libs")]);
    expect(quickLeadTrack(snap, "14", "11")?.id).toBe("14");
    expect(quickLeadTrack(snap, "21", "11")?.id, "a selected drum track is not a Lead").toBe("11");
    expect(quickLeadTrack(snap, null, "gone")?.id).toBe("11");
    expect(quickLeadTrack(snapshotWith([drums()]), "21", null)).toBeUndefined();
    expect(quickSetupLabel(track("11", "Lead vocal"))).toBe("Set up takes on Lead vocal");
    expect(quickSetupLabel(undefined)).toBe("Add a vocal track");
  });

  it("the status line: a pad's answer first, then the block reason, the count-in, the take count", () => {
    expect(quickStatusText(undefined, null)).toContain("no recording lane");
    expect(quickStatusText(loopState(), null)).toBe("No takes yet");
    expect(quickStatusText(loopState({ contributions: [part("p1", "Part 1", { keeper: true })] }), null)).toBe("Take 1 · 1 kept");
    expect(quickStatusText(rolling({ phase: "count_in" }), null)).toBe("Counting in");
    expect(quickStatusText(loopState({ blockReason: "No input device" }), null)).toBe("No input device");
    expect(quickStatusText(loopState({ blockReason: "No input device" }), "Stopped")).toBe("Stopped");
  });

  it("reads a command's result: refused, not applied and not restarted are failures; deferred is not", () => {
    expect(describeLoopResult("loop_keep", { ok: false, command: "loop_keep", error: "Still counting in — wait for the downbeat" }))
      .toEqual({ text: "Still counting in — wait for the downbeat", rolling: false, failed: true });
    expect(describeLoopResult("loop_keep", { ok: false, command: "loop_keep" }))
      .toEqual({ text: "loop_keep failed", rolling: false, failed: true });
    expect(describeLoopResult("loop_record", { ok: true, command: "loop_record",
      data: { applied: false, detail: "Not recording: no input", reason: "no input", currentId: null } }))
      .toEqual({ text: "Not recording: no input", rolling: false, failed: true });
    expect(describeLoopResult("loop_record", { ok: true, command: "loop_record", data: { applied: false, reason: "no input" } }))
      .toEqual({ text: "no input", rolling: false, failed: true });
    expect(describeLoopResult("loop_keep", { ok: true, command: "loop_keep",
      data: { applied: true, restarted: false, detail: "Kept Part 1; recording did not restart: no input" } }).failed).toBe(true);
    expect(describeLoopResult("set_input_monitor", { ok: true, command: "set_input_monitor",
      data: { applied: false, deferred: true, detail: "After this take" } }).failed).toBe(false);
    expect(describeLoopResult("loop_record", { ok: true, command: "loop_record",
      data: { applied: true, detail: "Rolling from bar 3.0", currentId: "p1" } }))
      .toEqual({ text: "Rolling from bar 3.0", rolling: true, failed: false });
  });
});

describe("quick record — the strip", () => {
  let host: HTMLDivElement;
  let root: Root;
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  let answer: (command: string, args?: Record<string, unknown>) => CommandResult;

  const render = (snap: Snapshot) => act(() => root.render(React.createElement(QuickRecord, { snapshot: snap })));
  const el = <T extends HTMLElement = HTMLButtonElement>(testId: string) =>
    host.querySelector<T>(`[data-testid="${testId}"]`);
  const pad = (action: (typeof ACTIONS)[number]) => el(`v3-quick-pad-${action}`)!;
  const status = () => el<HTMLElement>("v3-quick-status")!;
  const enabled = () => ACTIONS.filter((a) => !pad(a).disabled);

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    calls.length = 0;
    answer = (command) => ({ ok: true, command });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    useV3.setState({ posture: "studio", quickRecordOpen: true });
    useStartMemory.setState({ ids: { ...useStartMemory.getState().ids, leadTrackId: null } });
    useStore.setState({
      snapshot: snapshot(),
      selectedTrackId: null,
      lastError: null,
      refresh: vi.fn(async () => {}),
      exec: vi.fn(async (command: string, args?: Record<string, unknown>): Promise<CommandResult> => {
        calls.push({ command, args });
        return answer(command, args);
      }),
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useV3.setState({ quickRecordOpen: false });
    useStore.setState({ lastError: null });
  });

  it("is one row of six pads in the order Record, Keep, Again, Review, Play all, Stop", () => {
    render(snapshot(loopState()));
    const pads = [...el<HTMLElement>("v3-quick-pads")!.querySelectorAll("button")];
    expect(pads.map((b) => b.textContent)).toEqual(["Record", "Keep", "Again", "Review", "Play all", "Stop"]);
    expect(pads.map((b) => b.dataset.testid)).toEqual(ACTIONS.map((a) => `v3-quick-pad-${a}`));
    expect(pad("record").className).toContain("recb");
    expect(status().getAttribute("aria-live")).toBe("polite");
    expect(calls, "showing the strip mutates nothing").toEqual([]);
  });

  it("stopped with no takes: Record, Play all and Stop are live", () => {
    render(snapshot(loopState()));
    expect(enabled()).toEqual(["record", "play-all", "stop"]);
    expect(status().textContent).toBe("No takes yet");
  });

  it("stopped with a captured take: every pad is live, and Keep / Again / Review name that take", async () => {
    render(snapshot(loopState({ contributions: [part("p1", "Part 1")], lastId: "p1" })));
    expect(enabled()).toEqual([...ACTIONS]);
    for (const action of ["keep", "again", "hear"] as const) await act(async () => { pad(action).click(); });
    expect(calls).toEqual([
      { command: "loop_keep", args: { targetId: "p1" } },
      { command: "loop_again", args: { targetId: "p1" } },
      { command: "loop_hear", args: { targetId: "p1" } },
    ]);
  });

  it("sends each pad's own loop command", async () => {
    render(snapshot(loopState()));
    for (const action of ["record", "play-all", "stop"] as const) await act(async () => { pad(action).click(); });
    expect(calls).toEqual([
      { command: "loop_record", args: {} },
      { command: "loop_play_all", args: {} },
      { command: "loop_stop", args: {} },
    ]);
    expect(PADS.map((p) => p.command)).toEqual(
      ["loop_record", "loop_keep", "loop_again", "loop_hear", "loop_play_all", "loop_stop"]);
  });

  it("while a take rolls: Record is dark and lit, Keep and Again act on the take being sung", async () => {
    render(snapshot(rolling({ contributions: [part("p1", "Part 1")], lastId: "p1" })));
    expect(enabled()).toEqual(["keep", "again", "hear", "play-all", "stop"]);
    expect(pad("record").className).toContain("on");
    expect(pad("record").getAttribute("aria-pressed")).toBe("true");
    expect(status().textContent).toBe("Take 2");
    await act(async () => { pad("keep").click(); });
    expect(calls).toEqual([{ command: "loop_keep", args: { targetId: "p9" } }]);
  });

  it("during the count-in only Stop is live", async () => {
    render(snapshot(rolling({ phase: "count_in", contributions: [part("p1", "Part 1")], lastId: "p1" })));
    expect(enabled()).toEqual(["stop"]);
    expect(status().textContent).toBe("Counting in");
    await act(async () => { pad("keep").click(); pad("again").click(); });
    expect(calls).toEqual([]);
  });

  it("a Mac that cannot record: the reason is the status, and only Stop is live", () => {
    render(snapshot(loopState({ blockReason: "No audio input device" })));
    expect(enabled()).toEqual(["stop"]);
    expect(status().textContent).toBe("No audio input device");
  });

  describe("a song with no Takes lane", () => {
    it("shows the setup button; every pad is dark and Record creates nothing", async () => {
      useStore.setState({ selectedTrackId: "11" });
      render(snapshot());
      expect(enabled()).toEqual([]);
      await act(async () => { pad("record").click(); });
      expect(calls, "Record must not set up or create anything").toEqual([]);
      const setup = el("v3-quick-setup")!;
      expect(setup.textContent).toBe("Set up takes on Lead vocal");
      expect(status().textContent).toContain("no recording lane");
      await act(async () => { setup.click(); });
      expect(calls[0]).toEqual({ command: "loop_setup", args: { trackId: "11" } });
      expect(calls.some((c) => c.command === "loop_record" || c.command === "create_track")).toBe(false);
    });

    it("sets up on the recording template's Lead when another kind of track is selected", async () => {
      useStore.setState({ selectedTrackId: "21" });
      useStartMemory.setState({ ids: { ...useStartMemory.getState().ids, leadTrackId: "14" } });
      render(snapshotWith([drums(), track("11", "Keys"), track("14", "Lead vocal")]));
      expect(el("v3-quick-setup")!.textContent).toBe("Set up takes on Lead vocal");
      await act(async () => { el("v3-quick-setup")!.click(); });
      expect(calls[0]).toEqual({ command: "loop_setup", args: { trackId: "14" } });
    });

    it("with only a beat: the button adds a vocal track, then sets it up, as two commands", async () => {
      answer = (command) => command === "create_track"
        ? { ok: true, command, data: { trackId: "31" } }
        : { ok: true, command };
      render(snapshotWith([drums()]));
      expect(el("v3-quick-setup")!.textContent).toBe("Add a vocal track");
      await act(async () => { el("v3-quick-setup")!.click(); });
      expect(calls.slice(0, 2)).toEqual([
        { command: "create_track", args: { name: "Lead vocal" } },
        { command: "loop_setup", args: { trackId: "31" } },
      ]);
      expect(calls.some((c) => c.command === "loop_record")).toBe(false);
    });

    it("a refused create_track stops there and says why", async () => {
      answer = (command) => ({ ok: false, command, error: "session is read-only" });
      render(snapshotWith([drums()]));
      await act(async () => { el("v3-quick-setup")!.click(); });
      expect(calls.map((c) => c.command)).toEqual(["create_track"]);
      expect(status().textContent).toBe("session is read-only");
      expect(useStore.getState().lastError).toBe("session is read-only");
    });

    it("the setup button goes once the loop is engaged", () => {
      render(snapshot(loopState()));
      expect(el("v3-quick-setup")).toBeNull();
    });
  });

  describe("a pad that did not do what it says", () => {
    it("ok:false goes to the status line and to lastError", async () => {
      answer = (command) => ({ ok: false, command, error: "Still counting in — wait for the downbeat" });
      render(snapshot(rolling()));
      await act(async () => { pad("keep").click(); });
      expect(status().textContent).toBe("Still counting in — wait for the downbeat");
      expect(useStore.getState().lastError).toBe("Still counting in — wait for the downbeat");
    });

    it("a start that did not roll (ok:true, applied:false) is an error, not a success", async () => {
      answer = (command) => ({ ok: true, command, data: {
        applied: false, currentId: null, reason: "Recording did not start on \"Recording\"",
        detail: "Not recording: Recording did not start on \"Recording\"",
      } });
      render(snapshot(loopState()));
      await act(async () => { pad("record").click(); });
      expect(status().textContent).toBe("Not recording: Recording did not start on \"Recording\"");
      expect(useStore.getState().lastError).toBe("Not recording: Recording did not start on \"Recording\"");
    });

    it("a Keep that kept but could not roll again says so in both places", async () => {
      answer = (command) => ({ ok: true, command, data: {
        applied: true, restarted: false, keptId: "p9", detail: "Kept Part 1; recording did not restart: no input",
      } });
      render(snapshot(rolling()));
      await act(async () => { pad("keep").click(); });
      expect(status().textContent).toBe("Kept Part 1; recording did not restart: no input");
      expect(useStore.getState().lastError).toBe("Kept Part 1; recording did not restart: no input");
    });

    it("a bridge that throws is reported, and the pads come back", async () => {
      useStore.setState({ exec: vi.fn(async () => { throw new Error("channel closed"); }) });
      render(snapshot(loopState()));
      await act(async () => { pad("record").click(); });
      expect(status().textContent).toBe("loop_record failed: channel closed");
      expect(useStore.getState().lastError).toBe("loop_record failed: channel closed");
      expect(pad("record").disabled).toBe(false);
    });

    it("a command that worked leaves lastError alone and shows its detail", async () => {
      answer = (command) => ({ ok: true, command, data: { applied: true, currentId: "p1", detail: "Rolling from bar 3.0" } });
      render(snapshot(loopState()));
      await act(async () => { pad("record").click(); });
      expect(status().textContent).toBe("Rolling from bar 3.0");
      expect(useStore.getState().lastError).toBeNull();
    });
  });

  it("a 'rolling' answer is dropped when the take ends from somewhere else", async () => {
    answer = (command) => ({ ok: true, command, data: { applied: true, currentId: "p9", detail: "Rolling from bar 3.0" } });
    render(snapshot(loopState()));
    await act(async () => { pad("record").click(); });
    render(snapshot(rolling()));
    expect(status().textContent).toBe("Rolling from bar 3.0");
    render(snapshot(loopState({ contributions: [part("p9", "Part 1")], lastId: "p9" })));
    expect(status().textContent).toBe("Take 1");
  });

  it("never leaves the workspace: no pad and no setup changes the posture", async () => {
    render(snapshot(loopState({ contributions: [part("p1", "Part 1")], lastId: "p1" })));
    for (const action of ACTIONS) await act(async () => { pad(action).click(); });
    render(snapshot());
    await act(async () => { el("v3-quick-setup")!.click(); });
    expect(useV3.getState().posture).toBe("studio");
    expect(document.querySelector('[data-testid="v3-booth"]')).toBeNull();
  });
});
