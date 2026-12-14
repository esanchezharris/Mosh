import { beforeEach, describe, expect, it } from "vitest";
import { __resetMockForTests, mockExecute, mockOnEvent, mockSnapshot } from "./bridge.mock";
import type { CommandResult, Snapshot, Transport } from "./types";

// Friends round 2: the start marker. Mirrors MoshOps.TempoProject.cpp cmdSetTransport
// (`marker`, `keepMarker`) and MoshOps.cpp transportToVar (`startMarker` is the insert
// marker while playing or recording, the playhead when stopped).
const exec = (command: string, args: Record<string, unknown> = {}) =>
  mockExecute<CommandResult>({ command, args });
const transport = async () => (await mockSnapshot<Snapshot>()).transport;

describe("mock set_transport — the start marker", () => {
  beforeEach(() => __resetMockForTests());

  it("stopped, the marker is the playhead; a seek moves both", async () => {
    await exec("set_transport", { position: 3 });
    expect(await transport()).toMatchObject({ position: 3, startMarker: 3 });
  });

  it("a keepMarker seek moves the playhead only: stop returns to the old marker", async () => {
    await exec("set_transport", { position: 2 });
    await exec("set_transport", { action: "play" });
    await exec("set_transport", { position: 6, keepMarker: true });
    const t = await transport();
    expect(t.position).toBe(6);
    expect(t.startMarker).toBe(2);
    await exec("set_transport", { action: "stop" });
    expect((await transport()).position).toBe(2);
  });

  it("{marker} moves only the return point, clamped at 0, and reports it on the transport event", async () => {
    await exec("set_transport", { position: 1 });
    await exec("set_transport", { action: "play" });
    const seen: Transport[] = [];
    const off = mockOnEvent("mosh_event", (e) => {
      const ev = e as { type: string; payload?: Transport };
      if (ev.type === "transport" && ev.payload) seen.push({ ...ev.payload });
    });
    await exec("set_transport", { marker: 5 });
    off();
    expect(seen.at(-1)?.startMarker).toBe(5);
    expect((await transport()).startMarker).toBe(5);
    await exec("set_transport", { marker: -3 });
    expect((await transport()).startMarker).toBe(0);
    await exec("set_transport", { marker: 5 });
    await exec("set_transport", { action: "stop" });
    expect(await transport()).toMatchObject({ position: 5, startMarker: 5 });
  });

  it("a marker move is not an undo step", async () => {
    await exec("set_transport", { marker: 4 });
    const r = await exec("undo");
    expect((r.data as { undone?: boolean }).undone).toBe(false);
  });

  it("a new project forgets where play started", async () => {
    await exec("set_transport", { position: 2 });
    await exec("set_transport", { action: "play" });
    await exec("new_project");
    // Observed WITHOUT re-stamping the marker (a play would set it to the playhead, 0,
    // whether or not the reset ran): a Stop returns to it.
    await exec("set_transport", { action: "stop" });
    expect((await transport()).position).toBe(0);
  });
});

// The loop's follow-seek goes where native's goes: the NEW marker (MoshOps::loopFollowSeek
// (insertMarkerSec) after the position / to_start blocks), in the stop branch and after a
// finalize too.
describe("mock set_transport — the loop follows the new marker", () => {
  beforeEach(() => __resetMockForTests());
  const loop = async () => (await mockSnapshot<Snapshot>()).loop!;
  const secToQn = (sec: number, bpm = 120) => sec * bpm / 60;

  it("{action:'stop', position} while playing (the drum grid's shape) moves the listening start there", async () => {
    await exec("new_project", { template: "vocal" });
    await exec("set_transport", { position: 2 });
    await exec("set_transport", { action: "play" });
    await exec("set_transport", { action: "stop", position: 8 });
    expect((await transport()).position).toBe(8);
    expect((await loop()).listening.qn).toBeCloseTo(secToQn(8));
  });

  it("to_start while recording: the take lands, then the listening start follows to 0", async () => {
    await exec("new_project", { template: "vocal" });
    await exec("set_transport", { position: 4 });
    await exec("loop_record");
    expect((await transport()).recording).toBe(true);
    await exec("set_transport", { action: "to_start" });
    expect((await transport()).recording).toBe(false);
    expect((await loop()).listening.qn).toBe(0);
  });
});
