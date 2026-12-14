// reorder_plugin as the engine guards it (MoshOps::cmdReorderPlugin, selftest
// PLG-REORDER-GUARD): toIndex is required, an out-of-range one is clamped to the rack, and
// a move that changes nothing is ok {moved:false} with no undo step. The engine also
// refuses its hidden mixer elements; the mock keeps none in `plugins`, so that rule has
// nothing to mirror here.
import { beforeEach, describe, expect, it } from "vitest";
import { __resetMockForTests, mockExecute, mockSnapshot } from "./bridge.mock";
import type { CommandResult, Snapshot } from "./types";

const run = (command: string, args: Record<string, unknown> = {}) => mockExecute<CommandResult>({ command, args });
let trackId = "";
const rack = async () => (await mockSnapshot<Snapshot>()).tracks.find((t) => t.id === trackId)!.plugins!.map((p) => p.type);
const indexOf = async (type: string) =>
  (await mockSnapshot<Snapshot>()).tracks.find((t) => t.id === trackId)!.plugins!.find((p) => p.type === type)!.index;
const reorder = (index: number, toIndex?: number) => run("reorder_plugin", { trackId, index, ...(toIndex === undefined ? {} : { toIndex }) });
const undone = async () => ((await run("undo")).data as { undone: boolean }).undone;

beforeEach(async () => {
  __resetMockForTests();
  trackId = String(((await run("create_track", { name: "Reorder Guard" })).data as { trackId: string }).trackId);
  for (const type of ["compressor", "reverb", "delay"]) expect((await run("load_builtin", { trackId, type })).ok).toBe(true);
  expect(await rack()).toEqual(["compressor", "reverb", "delay"]);
});

describe("reorder_plugin guard, as the engine makes it", () => {
  it("clamps a too-large toIndex to the end of the rack and a negative one to the front; each is one undo step", async () => {
    const end = await reorder(await indexOf("compressor"), 99);
    expect(end.ok).toBe(true);
    expect(end.data).toEqual({ moved: true, toIndex: await indexOf("compressor") });
    expect(await rack()).toEqual(["reverb", "delay", "compressor"]);
    expect(await undone()).toBe(true);
    expect(await rack()).toEqual(["compressor", "reverb", "delay"]);

    expect((await reorder(await indexOf("delay"), -5)).ok).toBe(true);
    expect(await rack()).toEqual(["delay", "compressor", "reverb"]);
    expect(await undone()).toBe(true);
    expect(await rack()).toEqual(["compressor", "reverb", "delay"]);
  });

  it("refuses a missing toIndex and changes nothing", async () => {
    const r = await reorder(await indexOf("compressor"));
    expect(r.ok).toBe(false);
    expect(r.error).toBe("missing 'toIndex'");
    expect(await rack()).toEqual(["compressor", "reverb", "delay"]);
  });

  it("a move that changes nothing is ok {moved:false} and adds no undo step", async () => {
    const at = await indexOf("reverb");
    for (const r of [await reorder(at, at), await reorder(await indexOf("delay"), 99), await reorder(await indexOf("compressor"), -1)]) {
      expect(r.ok).toBe(true);
      expect((r.data as { moved: boolean }).moved).toBe(false);
      // As the engine logs it (PLG-REORDER-GUARD): no transaction, so not undoable.
      const log = (await run("get_command_log", { limit: 1 })).data as { entries: { command: string; undoable: boolean }[] };
      expect(log.entries).toHaveLength(1);
      expect(log.entries[0]).toMatchObject({ command: "reorder_plugin", undoable: false });
    }
    // ...while a real move is logged undoable.
    expect((await reorder(await indexOf("compressor"), 99)).ok).toBe(true);
    const moved = (await run("get_command_log", { limit: 1 })).data as { entries: { command: string; undoable: boolean }[] };
    expect(moved.entries[0]).toMatchObject({ command: "reorder_plugin", undoable: true });
    expect(await undone()).toBe(true);
    expect(await rack()).toEqual(["compressor", "reverb", "delay"]);
    // The newest undo step is still the last load_builtin: one undo removes the delay.
    expect(await undone()).toBe(true);
    expect(await rack()).toEqual(["compressor", "reverb"]);
  });
});
