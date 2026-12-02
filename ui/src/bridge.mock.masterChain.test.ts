// The master chain as the engine guards it (MoshOps.Plugins.cpp, selftest MASTER-GESTURE):
// a drag on set_master_plugin_param that shares one `gesture` id is one undo step; a full
// master bus (four visible plugins) is refused before any undo step; reorder_master_plugin
// clamps toIndex to the chain and a move that changes nothing is ok {moved:false} with no
// undo step.
import { beforeEach, describe, expect, it } from "vitest";
import { __resetMockForTests, mockExecute, mockSnapshot } from "./bridge.mock";
import type { CommandResult, Snapshot } from "./types";

const run = (command: string, args: Record<string, unknown> = {}) => mockExecute<CommandResult>({ command, args });
const chain = async () => ((await mockSnapshot<Snapshot>()).master?.plugins ?? []).map((p) => p.type);
const param0 = async () => (await mockSnapshot<Snapshot>()).master!.plugins![0]!.params[0]!.value;
const setParam = (value: number, gesture?: unknown) =>
  run("set_master_plugin_param", { index: 0, paramIndex: 0, value, ...(gesture === undefined ? {} : { gesture }) });
const undone = async () => ((await run("undo")).data as { undone: boolean }).undone;
const load = (type: string) => run("load_master_builtin", { type });

beforeEach(async () => {
  __resetMockForTests();
  expect(await chain()).toEqual([]);
  expect((await load("compressor")).ok).toBe(true);
});

describe("set_master_plugin_param undo, as the engine makes it", () => {
  it("one drag with one gesture id is one undo step", async () => {
    const start = await param0();
    for (const v of [0.4, 0.6, 0.8]) expect((await setParam(v, "ui-master-1")).ok).toBe(true);
    expect(await param0()).toBeCloseTo(0.8, 6);
    expect(await undone()).toBe(true);
    expect(await param0()).toBe(start);                 // the whole drag in one step
    expect(await undone()).toBe(true);
    expect(await chain()).toEqual([]);                  // the next step back is the load
  });

  it("without a gesture every call is its own step; another gesture id is another step", async () => {
    const start = await param0();
    await setParam(0.4); await setParam(0.6);
    expect(await undone()).toBe(true);
    expect(await param0()).toBeCloseTo(0.4, 6);
    expect(await undone()).toBe(true);
    expect(await param0()).toBe(start);
    await setParam(0.3, "ui-a"); await setParam(0.5, "ui-b");
    expect(await undone()).toBe(true);
    expect(await param0()).toBeCloseTo(0.3, 6);
  });

  it("refuses a malformed gesture and changes nothing", async () => {
    const start = await param0();
    for (const bad of ["no spaces!", "", 7]) {
      const r = await setParam(0.9, bad);
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/^bad gesture/);
    }
    expect(await param0()).toBe(start);
    expect(await undone()).toBe(true);
    expect(await chain()).toEqual([]);                  // the only step was the load
  });
});

describe("master bus capacity and reorder, as the engine makes them", () => {
  it("a fifth plugin is refused with no undo step", async () => {
    for (const type of ["reverb", "delay", "4bandEq"]) expect((await load(type)).ok).toBe(true);
    const full = await load("chorus");
    expect(full).toMatchObject({ ok: false, error: "master bus is full" });
    expect(await chain()).toEqual(["compressor", "reverb", "delay", "4bandEq"]);
    expect(await undone()).toBe(true);                  // undoes the FOURTH load, not a phantom step
    expect(await chain()).toEqual(["compressor", "reverb", "delay"]);
  });

  it("reorder clamps toIndex to the chain; a move that changes nothing is moved:false with no undo step", async () => {
    for (const type of ["reverb", "delay"]) expect((await load(type)).ok).toBe(true);
    const end = await run("reorder_master_plugin", { index: 0, toIndex: 99 });
    expect(end).toMatchObject({ ok: true, data: { moved: true, toIndex: 2 } });
    expect(await chain()).toEqual(["reverb", "delay", "compressor"]);
    expect(await undone()).toBe(true);
    expect(await chain()).toEqual(["compressor", "reverb", "delay"]);

    for (const [index, toIndex] of [[0, 0], [0, -1], [2, 2], [2, 99]] as const) {
      const same = await run("reorder_master_plugin", { index, toIndex });
      expect(same).toMatchObject({ ok: true, data: { moved: false, toIndex: index } });
      const log = (await run("get_command_log", { limit: 1 })).data as { entries: { command: string; undoable: boolean }[] };
      expect(log.entries[0]).toMatchObject({ command: "reorder_master_plugin", undoable: false });
    }
    expect(await chain()).toEqual(["compressor", "reverb", "delay"]);
    expect(await undone()).toBe(true);                  // the delay load: none of those opened a step
    expect(await chain()).toEqual(["compressor", "reverb"]);
    expect((await run("reorder_master_plugin", { index: 9, toIndex: 0 })).ok).toBe(false);
  });
});
