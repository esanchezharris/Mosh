import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetMockForTests, mockExecute, mockOnEvent, mockSnapshot } from "./bridge.mock";
import type { CommandResult, RecWaveFrame, Snapshot } from "./types";

// The mock's "rec_wave" rail keeps the engine's contract (src/moshops/MoshOps.RecWave.cpp):
// frames only while recording, each bin once and in order, a new key per take (Keep and
// Again restart with no `ended` between), the take's file on the clip that lands, and one
// `ended` on stop.
const exec = (command: string, args: Record<string, unknown> = {}) => mockExecute<CommandResult>({ command, args });
const data = (result: CommandResult) => (result.data ?? {}) as Record<string, unknown>;

type Payload = { takes: RecWaveFrame[]; ended?: boolean };
let events: Payload[] = [];
let off = () => {};
const frames = () => events.flatMap((e) => e.takes);
const ended = () => events.filter((e) => e.ended).length;
const clipsOn = async (trackId: string) => (await mockSnapshot<Snapshot>()).tracks.find((t) => t.id === trackId)?.clips ?? [];

async function pairedVocal(): Promise<{ leadId: string; takesId: string }> {
  const leadId = data(await exec("create_track", { name: "Vocal" })).trackId as string;
  const takesId = data(await exec("loop_setup", { trackId: leadId })).takesTrackId as string;
  return { leadId, takesId };
}

describe("bridge mock: the rec_wave rail", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __resetMockForTests();
    events = [];
    off = mockOnEvent("mosh_event", (raw) => {
      const ev = raw as { type: string; payload: Payload };
      if (ev.type === "rec_wave") events.push(ev.payload);
    });
  });
  afterEach(async () => {
    await exec("set_transport", { action: "stop" });
    off();
    vi.useRealTimers();
  });

  it("is silent while only playing", async () => {
    await exec("set_transport", { action: "play" });
    vi.advanceTimersByTime(500);
    await exec("set_transport", { action: "stop" });
    expect(events).toEqual([]);
  });

  it("sends a loop pass's bins once each, in order, on the Takes lane, then one `ended`", async () => {
    const { takesId } = await pairedVocal();
    await exec("loop_record");
    expect(frames().length).toBe(1);                       // announced at once, before any bin
    expect(frames()[0]).toMatchObject({ trackId: takesId, from: 0, bins: [], secPerBin: 0.04 });
    vi.advanceTimersByTime(1000);
    const all = frames();
    expect(new Set(all.map((f) => f.trackId))).toEqual(new Set([takesId]));
    expect(new Set(all.map((f) => f.key)).size).toBe(1);
    let next = 0;
    for (const f of all) { expect(f.from).toBe(next); next += f.bins.length; }
    expect(next).toBeGreaterThanOrEqual(20);
    expect(next).toBeLessThanOrEqual(26);
    expect(Math.max(...all.flatMap((f) => f.bins.map((b) => b[1])))).toBeGreaterThan(0.1);
    expect(ended()).toBe(0);

    await exec("loop_stop");
    expect(ended()).toBe(1);
    const landed = await clipsOn(takesId);
    expect(landed.map((c) => c.sourceFile)).toEqual([all[0].file]);   // the hand-off's key
    const count = events.length;
    vi.advanceTimersByTime(500);
    expect(events.length).toBe(count);                     // silent again
  });

  it("Keep and Again restart under a new key with no `ended`, and each landed clip carries its take's file", async () => {
    const { leadId, takesId } = await pairedVocal();
    const first = data(await exec("loop_record")).currentId as string;
    vi.advanceTimersByTime(400);
    const fileA = frames()[0].file, keyA = frames()[0].key;

    const kept = await exec("loop_keep", { targetId: first });
    expect(data(kept).restarted).toBe(true);
    vi.advanceTimersByTime(400);
    const afterKeep = frames().filter((f) => f.key !== keyA);
    expect(afterKeep.length).toBeGreaterThan(0);
    expect(afterKeep[0]).toMatchObject({ trackId: takesId, from: 0 });
    const fileB = afterKeep[0].file, keyB = afterKeep[0].key;
    expect(fileB).not.toBe(fileA);
    expect(ended()).toBe(0);
    expect((await clipsOn(leadId)).map((c) => c.sourceFile)).toEqual([fileA]);   // kept: on the Lead

    const again = await exec("loop_again", { targetId: data(kept).currentId as string });
    expect(data(again).restarted).toBe(true);
    vi.advanceTimersByTime(400);
    const afterAgain = frames().filter((f) => f.key !== keyA && f.key !== keyB);
    expect(afterAgain.length).toBeGreaterThan(0);
    expect(afterAgain[0].from).toBe(0);
    expect(ended()).toBe(0);
    // Again deleted the redone pass from the song; its file is named in the result (kept
    // on disk for Undo) and an Undo would bring the clip back with it.
    expect((await clipsOn(takesId)).map((c) => c.sourceFile)).toEqual([]);
    expect(data(again).file).toBe(fileB);

    await exec("loop_stop");
    expect(ended()).toBe(1);
  });

  it("a TopBar take records on the armed audio lanes and ends once", async () => {
    const { takesId } = await pairedVocal();
    await exec("set_transport", { action: "record" });
    vi.advanceTimersByTime(300);
    expect(new Set(frames().map((f) => f.trackId))).toEqual(new Set([takesId]));
    const file = frames()[0].file;
    await exec("stop_recording");
    expect(ended()).toBe(1);
    expect((await clipsOn(takesId)).map((c) => c.sourceFile)).toEqual([file]);
  });
});
