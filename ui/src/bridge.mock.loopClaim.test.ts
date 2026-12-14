import { beforeEach, describe, expect, it } from "vitest";
import { __resetMockForTests, mockExecute, mockOnEvent, mockSnapshot } from "./bridge.mock";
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
    // Friends round 2: Again DELETES the pass it names; its clip is gone from Takes.
    expect(data(again).deletedId).toBe(second);
    expect(snap.loop!.contributions.some((part) => part.id === second)).toBe(false);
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
    await exec("set_count_in", { bars: 1 });
    const rec = await exec("loop_record");
    const passId = data(rec).currentId as string;
    // The pre-roll: the start itself parks the playhead one bar before the pass's entry.
    const rolling = await mockSnapshot<Snapshot>();
    expect(rolling.loop!.phase).toBe("count_in");
    const entrySec = (rolling.loop!.listening.entryQn! * 60) / rolling.session.tempo;
    expect(entrySec).toBeGreaterThan(0);
    expect(rolling.transport.position).toBeLessThan(entrySec);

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

  it("a count-in start announces a take whose punch-in is the entry, not the pre-roll", async () => {
    await pairedVocal();
    await exec("loop_navigate", { bar: 3 });
    await exec("set_count_in", { bars: 1 });
    const frames: { startSec: number; punchInSec: number }[] = [];
    const off = mockOnEvent("mosh_event", (e) => {
      const event = e as { type?: string; payload?: { takes?: { startSec: number; punchInSec: number }[] } };
      if (event.type === "rec_wave") frames.push(...(event.payload?.takes ?? []));
    });
    await exec("loop_record");
    off();
    const snap = await mockSnapshot<Snapshot>();
    const entrySec = (snap.loop!.listening.entryQn! * 60) / snap.session.tempo;
    const barSec = (4 * 60) / snap.session.tempo;
    expect(frames).toHaveLength(1);
    expect(frames[0].punchInSec).toBeCloseTo(entrySec, 6);
    expect(frames[0].startSec).toBeCloseTo(entrySec - barSec, 6);
    await exec("loop_stop");

    // Keep and Again restart with no count-in: the singer never stopped.
    await exec("set_count_in", { bars: 0 });
    const rec = await exec("loop_record");
    await exec("set_count_in", { bars: 2 });
    await exec("set_transport", { position: 9 });
    const kept = await exec("loop_keep", { targetId: data(rec).currentId as string });
    expect(data(kept).restarted).toBe(true);
    expect((await mockSnapshot<Snapshot>()).loop!.phase).toBe("recording");
  });

  it("set_transport record still answers with data.recording", async () => {
    await pairedVocal();
    const started = await exec("set_transport", { action: "record" });
    expect(started.ok).toBe(true);
    expect(data(started).recording).toBe(true);
  });

  // One input feeds one track (the engine's setTarget with move = true), so `input.applied`
  // follows the microphone -- the mock used to leave it true on every track that chose it.
  it("input.applied follows the input when another track is armed on it", async () => {
    const a = data(await exec("create_track", { name: "A" })).trackId as string;
    const b = data(await exec("create_track", { name: "B" })).trackId as string;
    const appliedOn = async (id: string) => (await mockSnapshot<Snapshot>()).tracks.find((track) => track.id === id)!.input?.applied;
    await exec("set_track_input", { trackId: a, deviceID: "in-3-4" });
    expect(await appliedOn(a)).toBe(true);
    await exec("set_track_input", { trackId: b, deviceID: "in-3-4" });
    expect(await appliedOn(b)).toBe(true);
    expect(await appliedOn(a), "the choice on A is stored, but the input is on B now").toBe(false);
    await exec("arm_track", { trackId: a, armed: true });
    expect(await appliedOn(a)).toBe(true);
    expect(await appliedOn(b)).toBe(false);
  });

  it("the loop's claim takes the input from an unpaired track, and the pair's lanes stay applied", async () => {
    const { leadId, takesId } = await pairedVocal();
    const other = data(await exec("create_track", { name: "Guitar" })).trackId as string;
    await exec("set_track_input", { trackId: leadId, deviceID: "in-3-4" });       // written on both lanes
    await exec("set_track_input", { trackId: other, deviceID: "in-3-4" });
    const applied = async () => Object.fromEntries((await mockSnapshot<Snapshot>()).tracks
      .filter((track) => [leadId, takesId, other].includes(track.id)).map((track) => [track.id, track.input?.applied]));
    expect(await applied()).toEqual({ [leadId]: false, [takesId]: false, [other]: true });
    const rec = await exec("loop_record");
    expect((data(rec).recordTarget as { deviceID: string }).deviceID).toBe("in-3-4");
    // The Lead's choice is applied THROUGH the Takes lane (the engine's snapshot rule).
    expect(await applied()).toEqual({ [leadId]: true, [takesId]: true, [other]: false });
  });

  // One voice, one microphone: the engine's monitor mode belongs to the device, and the
  // claim moves that device between the lanes. A mode set through either lane is both's.
  it("the pair's two lanes share one monitor mode", async () => {
    const { leadId, takesId } = await pairedVocal();
    const other = data(await exec("create_track", { name: "Guitar" })).trackId as string;
    const monitors = async () => {
      const snap = await mockSnapshot<Snapshot>();
      return [leadId, takesId, other].map((id) => snap.tracks.find((track) => track.id === id)!.monitor ?? "automatic");
    };
    await exec("set_input_monitor", { trackId: leadId, mode: "off" });
    expect(await monitors()).toEqual(["off", "off", "automatic"]);
    await exec("set_input_monitor", { trackId: takesId, mode: "automatic" });
    expect(await monitors()).toEqual(["automatic", "automatic", "automatic"]);
  });
});
