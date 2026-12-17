// store.masterSelected: V3's Master row. View state (never a command), cleared by any
// track selection and by a project replace, and it leaves selectedTrackId alone.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { useStore } from "./store";
import { __resetMockForTests } from "./bridge.mock";

describe("master selection", () => {
  beforeAll(() => { useStore.getState().init(); });
  beforeEach(async () => {
    __resetMockForTests();
    useStore.setState({ masterSelected: false, selectedTrackId: null });
    await useStore.getState().refresh();
  });

  it("starts off; selectMaster turns it on without touching the selected track or the session", async () => {
    const s = useStore.getState();
    expect(s.masterSelected).toBe(false);
    const before = s.selectedTrackId;
    expect(before).not.toBeNull();                                  // refresh auto-selects the first track
    const head = ((await s.exec("get_command_log", { limit: 1 })).data as { entries: unknown[] }).entries;
    s.selectMaster();
    expect(useStore.getState().masterSelected).toBe(true);
    expect(useStore.getState().selectedTrackId).toBe(before);
    expect(((await s.exec("get_command_log", { limit: 1 })).data as { entries: unknown[] }).entries).toEqual(head);
  });

  it("any track selection clears it: another track, the same track, or none", () => {
    const tracks = useStore.getState().snapshot!.tracks;
    for (const id of [tracks[1]!.id, tracks[1]!.id, null]) {
      useStore.getState().selectMaster();
      useStore.getState().setSelectedTrack(id);
      expect(useStore.getState().masterSelected).toBe(false);
      expect(useStore.getState().selectedTrackId).toBe(id);
    }
  });

  it("a snapshot refresh (an ordinary edit) keeps it", async () => {
    useStore.getState().selectMaster();
    expect((await useStore.getState().exec("load_master_builtin", { type: "compressor" })).ok).toBe(true);
    await useStore.getState().refresh();
    expect(useStore.getState().masterSelected).toBe(true);
    expect(useStore.getState().snapshot!.master!.plugins!.map((p) => p.type)).toEqual(["compressor"]);
  });

  it("replacing the project clears it", async () => {
    useStore.getState().selectMaster();
    expect((await useStore.getState().exec("new_project", {})).ok).toBe(true);
    expect(useStore.getState().masterSelected).toBe(false);
  });
});
