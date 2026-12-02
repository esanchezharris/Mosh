import { beforeEach, describe, expect, it } from "vitest";
import { __resetMockForTests, mockExecute, mockSnapshot } from "./bridge.mock";
import type { CommandResult, Snapshot, Track } from "./types";

// Mirrors MoshOps::cmdSetTrackInput on the vocal loop's Lead / Takes pair (planned by
// src/moshops/LoopRecordTarget.h planTrackInputPair). The owner: "the input ('In') setting
// on the vocal track doesn't actually change anything" -- the Lead's choice was stored on
// the Lead while every take was recorded by the Takes lane's input.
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

const track = async (id: string): Promise<Track> =>
  (await mockSnapshot<Snapshot>()).tracks.find((t) => t.id === id)!;
const inputOf = async (id: string) => (await track(id)).input;

describe("bridge mock: set_track_input on a Lead / Takes pair", () => {
  beforeEach(() => __resetMockForTests());

  it("a choice on the Lead is written on both lanes and applied to Takes", async () => {
    const { leadId, takesId } = await pairedVocal();
    const picked = await exec("set_track_input", { trackId: leadId, deviceID: "in-3-4" });
    expect(picked.ok).toBe(true);
    expect(data(picked)).toMatchObject({
      trackId: leadId, deviceID: "in-3-4", kind: "wave", applied: true, appliedTo: takesId, mirroredTo: takesId,
    });
    expect(data(picked).reason).toBeUndefined();
    expect(await inputOf(leadId)).toMatchObject({ deviceID: "in-3-4", name: "Input 3-4", applied: true });
    expect(await inputOf(takesId)).toMatchObject({ deviceID: "in-3-4", name: "Input 3-4", applied: true });
  });

  it("a choice on Takes is written on both lanes too", async () => {
    const { leadId, takesId } = await pairedVocal();
    const picked = await exec("set_track_input", { trackId: takesId, deviceID: "in-3-4" });
    expect(data(picked)).toMatchObject({ appliedTo: takesId, mirroredTo: leadId });
    expect((await inputOf(leadId))?.deviceID).toBe("in-3-4");
    expect((await inputOf(takesId))?.deviceID).toBe("in-3-4");
  });

  it("the Lead is the effective lane only when it is the armed one", async () => {
    const { leadId, takesId } = await pairedVocal();
    // loop_setup leaves Takes armed: Takes records.
    expect(data(await exec("set_track_input", { trackId: leadId, deviceID: "in-3-4" })).appliedTo).toBe(takesId);
    // Nothing armed (a reopened project): still Takes.
    await exec("arm_track", { trackId: takesId, armed: false });
    expect(data(await exec("set_track_input", { trackId: leadId, deviceID: "in-1-2" })).appliedTo).toBe(takesId);
    // The owner's state: the Lead armed by hand.
    await exec("arm_track", { trackId: leadId, armed: true });
    expect(data(await exec("set_track_input", { trackId: takesId, deviceID: "in-3-4" })).appliedTo).toBe(leadId);
    // Both armed: Takes.
    await exec("arm_track", { trackId: takesId, armed: true });
    expect(data(await exec("set_track_input", { trackId: leadId, deviceID: "in-1-2" })).appliedTo).toBe(takesId);
  });

  it("No Input on either lane clears both", async () => {
    const { leadId, takesId } = await pairedVocal();
    for (const clearOn of [leadId, takesId]) {
      await exec("set_track_input", { trackId: leadId, deviceID: "in-3-4" });
      const cleared = await exec("set_track_input", { trackId: clearOn, deviceID: "" });
      expect(data(cleared)).toMatchObject({ cleared: true, mirroredTo: clearOn === leadId ? takesId : leadId });
      expect(await inputOf(leadId)).toBeUndefined();
      expect(await inputOf(takesId)).toBeUndefined();
    }
  });

  it("is refused while recording, and the refusal writes nothing", async () => {
    const { leadId, takesId } = await pairedVocal();
    await exec("set_track_input", { trackId: leadId, deviceID: "in-3-4" });
    expect(data(await exec("loop_record")).applied).toBe(true);

    for (const deviceID of ["in-1-2", ""]) {
      const refused = await exec("set_track_input", { trackId: leadId, deviceID });
      expect(refused.ok).toBe(false);
      expect(refused.error).toBe("Stop recording before changing the input");
    }
    expect((await inputOf(leadId))?.deviceID).toBe("in-3-4");
    expect((await inputOf(takesId))?.deviceID).toBe("in-3-4");
    expect((await mockSnapshot<Snapshot>()).transport.recording).toBe(true);

    await exec("loop_stop");
    expect((await exec("set_track_input", { trackId: leadId, deviceID: "in-1-2" })).ok).toBe(true);
  });

  it("a choice that is not a live input is saved, not applied, and says why", async () => {
    const { leadId, takesId } = await pairedVocal();
    const off = await exec("set_track_input", { trackId: leadId, deviceID: "in-5" });   // listed, switched off
    expect(off.ok).toBe(true);
    expect(data(off)).toMatchObject({ applied: false, reason: "that input is switched off", appliedTo: takesId });
    expect(data(off).monitor).toBeUndefined();
    expect(await inputOf(leadId)).toMatchObject({ deviceID: "in-5", applied: false });
    expect(await inputOf(takesId)).toMatchObject({ deviceID: "in-5", applied: false });

    const gone = await exec("set_track_input", { trackId: leadId, deviceID: "in-unplugged" });
    expect(data(gone)).toMatchObject({ applied: false, reason: "that input is not connected" });
    expect(data(gone).kind).toBeUndefined();
    expect(await inputOf(takesId)).toMatchObject({ deviceID: "in-unplugged", applied: false });
  });

  it("a track outside the pair is literal, and so is a MIDI controller on the Lead", async () => {
    const { leadId, takesId } = await pairedVocal();
    const other = data(await exec("create_track", { name: "Ad-libs" })).trackId as string;
    await exec("set_track_input", { trackId: leadId, deviceID: "in-3-4" });

    const picked = await exec("set_track_input", { trackId: other, deviceID: "in-1-2" });
    expect(data(picked)).toMatchObject({ applied: true, appliedTo: other });
    expect(data(picked).mirroredTo).toBeUndefined();
    expect((await inputOf(leadId))?.deviceID).toBe("in-3-4");
    expect((await inputOf(takesId))?.deviceID).toBe("in-3-4");
    await exec("set_track_input", { trackId: other, deviceID: "" });
    expect(await inputOf(other)).toBeUndefined();
    expect((await inputOf(takesId))?.deviceID).toBe("in-3-4");

    const midi = await exec("set_track_input", { trackId: leadId, deviceID: "midi-akai" });
    expect(data(midi)).toMatchObject({ kind: "midi", appliedTo: leadId });
    expect(data(midi).mirroredTo).toBeUndefined();
    expect((await inputOf(leadId))?.deviceID).toBe("midi-akai");
    expect((await inputOf(takesId))?.deviceID, "the controller never reaches Takes").toBe("in-3-4");
  });

  it("a call with no deviceID is malformed and writes nothing", async () => {
    const { leadId } = await pairedVocal();
    await exec("set_track_input", { trackId: leadId, deviceID: "in-3-4" });
    const malformed = await exec("set_track_input", { trackId: leadId });
    expect(malformed.ok).toBe(false);
    expect((await inputOf(leadId))?.deviceID).toBe("in-3-4");
  });
});
