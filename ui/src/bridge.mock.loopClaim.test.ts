import { beforeEach, describe, expect, it } from "vitest";
import { __resetMockForTests, mockExecute, mockSnapshot } from "./bridge.mock";
import type { CommandResult, Snapshot } from "./types";

// Mirrors the engine's root fix for "hitting keep just stops the recording" (MoshOps.Loop.cpp
// loopClaimRecordTarget, planned by src/moshops/LoopRecordTarget.h): every loop start makes
// the Takes lane the sole wave record target, and Keep / Again are refused inside the
// count-in instead of ending the pass with "Nothing was captured".
const exec = (command: string, args: Record<string, unknown> = {}) =>
  mockExecute<CommandResult>({ command, args });
const data = (result: CommandResult) => (result.data ?? {}) as Record<string, unknown>;

async function pairedVocal(): Promise<{ leadId: string; takesId: string }> {
  const created = await exec("create_track", { name: "Vocal" });
  const leadId = data(created).trackId as string;
  const setup = await exec("loop_setup", { trackId: leadId });
  const takesId = data(setup).takesTrackId as string;
  if (!leadId || !takesId) throw new Error("the Lead / Takes pair was not set up");
  return { leadId, takesId };
}

const armedIds = async (): Promise<string[]> =>
  (await mockSnapshot<Snapshot>()).tracks.filter((track) => track.armed).map((track) => track.id);

describe("bridge mock: a loop start claims the Takes lane", () => {
  beforeEach(() => __resetMockForTests());

  it("the owner case: the Lead armed by hand, then Record / Keep / Again", async () => {
    const { leadId, takesId } = await pairedVocal();
    await exec("arm_track", { trackId: takesId, armed: false });
    await exec("arm_track", { trackId: leadId, armed: true });
    expect(await armedIds()).toEqual([leadId]);

    const rec = await exec("loop_record");
    expect(rec.ok).toBe(true);
    expect(data(rec).applied).toBe(true);
    expect(data(rec).disarmed).toEqual([leadId]);
    expect((data(rec).recordTarget as { trackId: string }).trackId).toBe(takesId);
    expect((data(rec).recordTarget as { deviceID: string }).deviceID).toBeTruthy();
    expect(await armedIds()).toEqual([takesId]);
    const first = data(rec).currentId as string;

    const kept = await exec("loop_keep", { targetId: first });
    expect(kept.ok).toBe(true);
    expect(data(kept).restarted).toBe(true);
    expect((data(kept).recordTarget as { trackId: string }).trackId).toBe(takesId);
    expect(data(kept).disarmed, "the restart found Takes already claimed").toBeUndefined();
    let snap = await mockSnapshot<Snapshot>();
    expect(snap.transport.recording).toBe(true);
    expect(snap.tracks.find((track) => track.id === leadId)!.clips.map((clip) => clip.id))
      .toContain(data(kept).clipId);
    const second = data(kept).currentId as string;
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);

    const again = await exec("loop_again", { targetId: second });
    expect(again.ok).toBe(true);
    expect(data(again).restarted).toBe(true);
    snap = await mockSnapshot<Snapshot>();
    expect(snap.transport.recording).toBe(true);
    const rejected = snap.loop!.contributions.find((part) => part.id === second)!;
    expect(rejected.rejected).toBe(true);
    expect(rejected.trackId).toBe(takesId);
    expect(await armedIds()).toEqual([takesId]);
  });

  it("nothing armed: Record arms Takes and rolls", async () => {
    const { takesId } = await pairedVocal();
    await exec("arm_track", { trackId: takesId, armed: false });
    expect(await armedIds()).toEqual([]);

    const rec = await exec("loop_record");
    expect(data(rec).applied).toBe(true);
    expect(data(rec).disarmed, "nothing was armed, so nothing was disarmed").toBeUndefined();
    expect((data(rec).recordTarget as { trackId: string }).trackId).toBe(takesId);
    expect(await armedIds()).toEqual([takesId]);
  });

  it("the input follows the pair's choice, and ignores one that is not live", async () => {
    const { leadId, takesId } = await pairedVocal();
    const target = async () => {
      const rec = await exec("loop_record");
      await exec("loop_stop");
      return (data(rec).recordTarget as { deviceID: string }).deviceID;
    };
    expect(await target()).toBe("in-1-2");                       // no choice: the first live input

    // An In choice on either lane is the pair's (set_track_input mirrors it), so the claim
    // finds it on Takes whichever lane it was made on.
    await exec("set_track_input", { trackId: leadId, deviceID: "in-3-4" });
    expect(await target()).toBe("in-3-4");

    await exec("set_track_input", { trackId: takesId, deviceID: "in-5" });   // listed, not enabled
    expect(await target()).toBe("in-1-2");                       // a dead choice is no choice

    await exec("set_track_input", { trackId: takesId, deviceID: "in-3-4" });
    await exec("set_track_input", { trackId: leadId, deviceID: "" });        // No Input, on both
    expect(await target()).toBe("in-1-2");
  });

  it("an armed instrument track keeps its arm; another armed audio lane does not", async () => {
    const { takesId } = await pairedVocal();
    const adlibs = await exec("create_track", { name: "Ad-libs" });
    const adlibsId = data(adlibs).trackId as string;
    const instrument = (await mockSnapshot<Snapshot>()).tracks.find((track) => track.isInstrument);
    if (!instrument) throw new Error("the mock's default project has no instrument track");
    await exec("arm_track", { trackId: instrument.id, armed: true });
    await exec("arm_track", { trackId: adlibsId, armed: true });

    const rec = await exec("loop_record");
    // A second armed audio lane would capture the same voice twice; a MIDI arm is a keyboard
    // the producer is playing and is not the loop's to take.
    expect(data(rec).disarmed).toEqual([adlibsId]);
    expect((await armedIds()).sort()).toEqual([instrument.id, takesId].sort());
  });

  it("Keep and Again during the count-in are refused with the transport untouched", async () => {
    await pairedVocal();
    await exec("loop_navigate", { bar: 3 });
    const rec = await exec("loop_record");
    const passId = data(rec).currentId as string;
    // The pre-roll: the playhead is still before the pass's entry (the engine parks it there).
    await exec("set_transport", { position: 0 });
    expect((await mockSnapshot<Snapshot>()).loop!.phase).toBe("count_in");

    for (const command of ["loop_keep", "loop_again"]) {
      const refused = await exec(command, { targetId: passId });
      expect(refused.ok, command).toBe(false);
      expect(refused.error, command).toBe("Still counting in — wait for the downbeat");
      const snap = await mockSnapshot<Snapshot>();
      expect(snap.transport.recording, `${command} left the transport recording`).toBe(true);
      expect(snap.loop!.currentId, `${command} left the same pass in flight`).toBe(passId);
      expect(snap.loop!.contributions, `${command} landed nothing`).toEqual([]);
    }

    // Past the downbeat the same press works.
    await exec("set_transport", { position: 6 });
    const kept = await exec("loop_keep", { targetId: passId });
    expect(kept.ok).toBe(true);
    expect(data(kept).keptId).toBe(passId);
  });

  it("set_transport record still answers with data.recording", async () => {
    await pairedVocal();
    const started = await exec("set_transport", { action: "record" });
    expect(started.ok).toBe(true);
    expect(data(started).recording).toBe(true);
  });
});
