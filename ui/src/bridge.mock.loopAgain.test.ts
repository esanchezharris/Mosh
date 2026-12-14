import { beforeEach, describe, expect, it } from "vitest";
import { __resetMockForTests, mockExecute, mockOnEvent, mockSnapshot } from "./bridge.mock";
import type { CommandResult, Snapshot } from "./types";

// Friends round 2 (owner decisions): Again DELETES the take just recorded -- one undo step
// brings it back -- and records again, even when that take was kept; Record always starts
// from the playhead. Mirrors MoshOps.Loop.cpp cmdLoopAgain and MoshOps::loopFollowSeek.
const exec = (command: string, args: Record<string, unknown> = {}) =>
  mockExecute<CommandResult>({ command, args });
const data = (result: CommandResult) => (result.data ?? {}) as Record<string, unknown>;
const snap = () => mockSnapshot<Snapshot>();
/** The mock's clips carry the pass stamps the engine keeps on the clip state (moshLoop*). */
type PassClip = Snapshot["tracks"][number]["clips"][number] & { moshLoopPassId?: string };
const clipsOn = async (trackId: string): Promise<PassClip[]> => (await snap()).tracks.find((t) => t.id === trackId)!.clips;

async function vocalSong(): Promise<{ leadId: string; takesId: string }> {
  const r = data(await exec("new_project", { template: "vocal" }));
  return { leadId: r.leadTrackId as string, takesId: r.takesTrackId as string };
}

describe("bridge mock: Again deletes the take", () => {
  beforeEach(() => __resetMockForTests());

  it("stopped: the pass leaves the song, its file stays named, one undo brings back the same clip", async () => {
    const { takesId } = await vocalSong();
    const pass = data(await exec("loop_record")).currentId as string;
    await exec("loop_stop");
    const [clip] = await clipsOn(takesId);
    expect(clip.moshLoopPassId).toBe(pass);
    const again = await exec("loop_again", { targetId: pass });
    expect(again.ok).toBe(true);
    expect(data(again)).toMatchObject({ deletedId: pass, rejectedId: pass, clipId: clip.id });
    expect(String(data(again).file)).toMatch(/\.wav$/);
    expect(data(again).file).toBe(clip.sourceFile);
    expect(await clipsOn(takesId)).toEqual([]);
    let s = await snap();
    expect(s.loop!.contributions.map((p) => p.id)).not.toContain(pass);
    expect(s.loop!.lastId).toBeNull();
    expect(s.loop!.listening.entryQn).toBe(0);
    await exec("loop_stop");
    // One undo step restores the very same clip (same id, same file).
    await exec("undo");
    const back = await clipsOn(takesId);
    expect(back.map((c) => c.id)).toEqual([clip.id]);
    expect(back[0].sourceFile).toBe(clip.sourceFile);
    s = await snap();
    expect(s.loop!.contributions.map((p) => p.id)).toContain(pass);
  });

  it("applies to a kept pass too; the last/review ids never move to another pass", async () => {
    const { leadId } = await vocalSong();
    const first = data(await exec("loop_record")).currentId as string;
    const kept = await exec("loop_keep", { targetId: first });
    const second = data(kept).currentId as string;
    await exec("loop_stop");
    expect((await clipsOn(leadId)).length).toBe(1);
    // Again on the kept first pass while the second sits on Takes.
    const again = await exec("loop_again", { targetId: first });
    expect(data(again).deletedId).toBe(first);
    expect(await clipsOn(leadId)).toEqual([]);
    const s = await snap();
    expect(s.loop!.contributions.map((p) => p.id)).toEqual([second]);
    expect(s.loop!.lastId).toBe(second);           // it named `second` already: unchanged
    const third = data(again).currentId as string;  // Again recorded again
    await exec("loop_stop");
    expect((await snap()).loop!.lastId).toBe(third);
    // Again on the NEWEST pass: the ids are NOT re-pointed at `second`. They would survive
    // an Undo (they are preferences) and leave an older pass, often a keeper, as what the
    // next Again deletes; while `third` is gone they read null instead.
    const again2 = await exec("loop_again", { targetId: third });
    expect(data(again2).deletedId).toBe(third);
    const after = (await snap()).loop!;
    expect(after.lastId).toBeNull();
    expect(after.reviewId).toBeNull();
    await exec("loop_stop");
  });

  it("an Undo of a stopped Again makes the restored pass the target again (lastId / reviewId)", async () => {
    const { leadId } = await vocalSong();
    const first = data(await exec("loop_record")).currentId as string;
    await exec("loop_keep", { targetId: first });   // Part 1 kept on the Lead
    await exec("loop_stop");                         // Part 2 lands on Takes: lastId = Part 2
    const second = (await snap()).loop!.lastId!;
    expect(second).not.toBe(first);
    await exec("loop_again", { targetId: second });  // deletes Part 2, restarts
    expect((await snap()).loop!.lastId).not.toBe(first);   // never the keeper
    await exec("undo");                               // the mock's undo: back to before the Again
    const s = (await snap()).loop!;
    expect(s.contributions.map((p) => p.id)).toContain(second);
    expect(s.lastId).toBe(second);
    expect(s.reviewId).toBe(second);
    expect((await clipsOn(leadId)).length).toBe(1);  // the keeper untouched
  });

  it("says Deleted, not Redoing, in its receipt", async () => {
    await vocalSong();
    const pass = data(await exec("loop_record")).currentId as string;
    const again = await exec("loop_again", { targetId: pass });
    expect(JSON.stringify(again)).toMatch(/Deleted Part 1; recording from bar 1/);
    expect(JSON.stringify(again)).not.toMatch(/Redoing|Rejected/);
  });
});

describe("bridge mock: Record starts at the playhead", () => {
  beforeEach(() => __resetMockForTests());

  it("the owner's sequence: takes recorded, deleted, a click near bar 1, Record -> the take starts at the click", async () => {
    const { takesId } = await vocalSong();
    // Two takes further into the song (the playhead was at bar 3).
    await exec("set_transport", { position: 4 });
    const a = data(await exec("loop_record")).currentId as string;
    expect(data(await exec("loop_stop"))).toBeTruthy();
    const b = data(await exec("loop_record")).currentId as string;
    await exec("loop_stop");
    expect((await snap()).loop!.listening.entryQn).toBeGreaterThan(0);
    // Delete them by hand (the ordinary clip delete), as the owner did.
    for (const id of [a, b]) {
      const found = (await snap()).tracks.flatMap((t) => t.clips as PassClip[]).find((c) => c.moshLoopPassId === id);
      expect(found).toBeTruthy();
      expect((await exec("remove_clip", { clipId: found!.id })).ok).toBe(true);
    }
    // A click on the ruler / lane at bar 1 is a plain seek.
    const events: string[] = [];
    const off = mockOnEvent("mosh_event", (e) => { events.push((e as { type: string }).type); });
    await exec("set_transport", { position: 0 });
    off();
    expect(events).toContain("loop");
    expect((await snap()).loop!.listening.entryQn).toBe(0);
    const rec = await exec("loop_record");
    expect(data(rec).entryQn).toBe(0);
    await exec("loop_stop");
    const landed = (await clipsOn(takesId)).find((c) => c.moshLoopPassId === data(rec).currentId);
    expect(landed?.start).toBe(0);
  });

  it("a seek while recording, or a playhead drag that keeps the marker, leaves the loop's start alone", async () => {
    await vocalSong();
    await exec("set_transport", { position: 4 });
    const at4 = (await snap()).loop!.listening.entryQn;
    expect(at4).toBeGreaterThan(0);
    await exec("set_transport", { position: 6, keepMarker: true });
    expect((await snap()).loop!.listening.entryQn).toBe(at4);
    await exec("set_transport", { marker: 0 });
    expect((await snap()).loop!.listening.entryQn).toBe(0);
    await exec("loop_record");
    await exec("set_transport", { position: 4 });
    expect((await snap()).loop!.listening.entryQn).toBe(0);
  });

  it("no loop pair: a seek writes no loop state", async () => {
    await exec("new_project");
    const events: string[] = [];
    const off = mockOnEvent("mosh_event", (e) => { events.push((e as { type: string }).type); });
    await exec("set_transport", { position: 4 });
    off();
    expect(events).not.toContain("loop");
  });
});
