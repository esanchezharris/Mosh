// TopBar Record with nothing armed (PR2 decision 5).
//
// Record used to arm the selected track. With the vocal template that is usually the Lead,
// and arming the Lead takes the only microphone off its Takes lane (the engine moves an
// input, it does not share it) -- the first step of the owner's "hitting keep just stops
// the recording". A paired Lead now records to its Takes lane.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordLaneFor, useStore } from "./store";
import { __resetMockForTests, mockExecute, mockSnapshot } from "./bridge.mock";
import type { CommandResult, Snapshot } from "./types";

const exec = (command: string, args: Record<string, unknown> = {}) =>
  mockExecute<CommandResult>({ command, args });
const data = (result: CommandResult) => (result.data ?? {}) as Record<string, unknown>;

describe("recordLaneFor", () => {
  const snap = (loop?: Snapshot["loop"]) =>
    ({ tracks: [{ id: "beat" }, { id: "lead" }, { id: "takes" }], loop }) as unknown as Snapshot;
  const pair = { engaged: true, leadTrackId: "lead", takesTrackId: "takes" } as Snapshot["loop"];

  it("a paired Lead records to its Takes lane", () => {
    expect(recordLaneFor(snap(pair), "lead")).toBe("takes");
  });
  it("every other track records onto itself", () => {
    expect(recordLaneFor(snap(pair), "takes")).toBe("takes");
    expect(recordLaneFor(snap(pair), "beat")).toBe("beat");
    expect(recordLaneFor(snap(undefined), "lead")).toBe("lead");
  });
  it("a Lead whose Takes lane is gone records onto itself", () => {
    expect(recordLaneFor(snap({ ...pair!, takesTrackId: undefined }), "lead")).toBe("lead");
    expect(recordLaneFor(snap({ ...pair!, takesTrackId: "deleted" }), "lead")).toBe("lead");
  });
  it("no track, no lane", () => {
    expect(recordLaneFor(snap(pair), null)).toBeUndefined();
    expect(recordLaneFor(null, "lead")).toBe("lead");
  });
});

describe("enterRecord with nothing armed", () => {
  let leadId = "";
  let takesId = "";
  let otherId = "";

  beforeEach(async () => {
    __resetMockForTests();
    leadId = data(await exec("create_track", { name: "Lead vocal" })).trackId as string;
    takesId = data(await exec("loop_setup", { trackId: leadId })).takesTrackId as string;
    otherId = data(await exec("create_track", { name: "Ad-libs" })).trackId as string;
    // Nothing armed: a reopened project, or the owner after disarming by hand.
    for (const track of (await mockSnapshot<Snapshot>()).tracks)
      if (track.armed) await exec("arm_track", { trackId: track.id, armed: false });
    await useStore.getState().refresh();
    useStore.setState({ selectedTrackId: leadId, masterSelected: false, lastError: null });
    expect(useStore.getState().snapshot!.tracks.some((track) => track.armed)).toBe(false);
  });

  const armCalls = async (run: () => Promise<unknown>) => {
    const orig = useStore.getState().exec;
    const armed: unknown[] = [];
    const spy = vi.spyOn(useStore.getState(), "exec").mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        if (command === "arm_track") armed.push(args);
        return orig(command, args);
      });
    await run();
    spy.mockRestore();
    return armed;
  };

  it("the selected paired Lead: Record arms the Takes lane, and the take lands there", async () => {
    const armed = await armCalls(() => useStore.getState().enterRecord());
    expect(armed).toEqual([{ trackId: takesId, armed: true }]);

    let snap = (await mockSnapshot<Snapshot>());
    expect(snap.transport.recording).toBe(true);
    expect(snap.tracks.filter((track) => track.armed).map((track) => track.id)).toEqual([takesId]);

    const before = { lead: snap.tracks.find((t) => t.id === leadId)!.clips.length,
                     takes: snap.tracks.find((t) => t.id === takesId)!.clips.length };
    await exec("stop_recording");
    snap = await mockSnapshot<Snapshot>();
    expect(snap.tracks.find((t) => t.id === takesId)!.clips.length).toBe(before.takes + 1);
    expect(snap.tracks.find((t) => t.id === leadId)!.clips.length).toBe(before.lead);
  });

  it("a selected track outside the pair still records onto itself", async () => {
    useStore.setState({ selectedTrackId: otherId });
    const armed = await armCalls(() => useStore.getState().enterRecord());
    expect(armed).toEqual([{ trackId: otherId, armed: true }]);
  });

  it("a track that is already armed is left alone, even with the Lead selected", async () => {
    await exec("arm_track", { trackId: otherId, armed: true });
    await useStore.getState().refresh();
    const armed = await armCalls(() => useStore.getState().enterRecord());
    expect(armed).toEqual([]);
    expect((await mockSnapshot<Snapshot>()).transport.recording).toBe(true);
  });

  it("with the Master row selected the hidden selection is not the target", async () => {
    useStore.setState({ selectedTrackId: otherId, masterSelected: true });
    const armed = await armCalls(() => useStore.getState().enterRecord());
    const firstAudio = useStore.getState().snapshot!.tracks.find((track) => track.type === "audio")!.id;
    const expected = recordLaneFor(useStore.getState().snapshot, firstAudio);
    expect(armed).toEqual([{ trackId: expected, armed: true }]);
    if (firstAudio !== otherId) expect(armed).not.toEqual([{ trackId: otherId, armed: true }]);
  });
});
