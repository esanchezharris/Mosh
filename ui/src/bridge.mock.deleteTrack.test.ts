import { beforeEach, describe, expect, it } from "vitest";
import { __resetMockForTests, mockExecute, mockSnapshot } from "./bridge.mock";
import type { CommandResult, Snapshot } from "./types";

// Delete track (the V3 track right-click menu) is remove_track. Mirrors native
// cmdRemoveTrack: one undo step, no cascade to a paired vocal lane (the loop disengages and
// the undo that brings the track back re-engages it), and refused while recording onto it.
const exec = (command: string, args: Record<string, unknown> = {}) => mockExecute<CommandResult>({ command, args });
const data = (r: CommandResult) => (r.data ?? {}) as Record<string, unknown>;
const ids = async () => (await mockSnapshot<Snapshot>()).tracks.map((t) => t.id);

async function pairedVocal(): Promise<{ leadId: string; takesId: string }> {
  const leadId = data(await exec("create_track", { name: "Vocal" })).trackId as string;
  const takesId = data(await exec("loop_setup", { trackId: leadId })).takesTrackId as string;
  expect(leadId && takesId).toBeTruthy();
  return { leadId, takesId };
}

describe("bridge mock: Delete track on a paired vocal lane", () => {
  beforeEach(() => __resetMockForTests());

  for (const which of ["lead", "takes"] as const) {
    it(`deleting the ${which} lane deletes only that row, disengages the loop, and one undo re-engages it with the same ids`, async () => {
      const { leadId, takesId } = await pairedVocal();
      const before = data(await exec("loop_state"));
      expect(before).toMatchObject({ engaged: true, leadTrackId: leadId, takesTrackId: takesId });
      const gone = which === "lead" ? leadId : takesId;
      const partner = which === "lead" ? takesId : leadId;

      expect((await exec("remove_track", { trackId: gone })).ok).toBe(true);
      expect(await ids()).not.toContain(gone);
      expect(await ids()).toContain(partner);                    // no cascade
      expect(data(await exec("loop_state"))).toMatchObject({ engaged: false, phase: "setup_required" });

      expect((await exec("undo")).ok).toBe(true);
      expect(await ids()).toContain(gone);
      expect(data(await exec("loop_state"))).toMatchObject({ engaged: true, leadTrackId: leadId, takesTrackId: takesId });
    });
  }

  it("is refused while recording onto that track, and allowed for a track not being recorded", async () => {
    const { leadId, takesId } = await pairedVocal();
    const other = data(await exec("create_track", { name: "Beat" })).trackId as string;
    expect((await exec("loop_record")).ok).toBe(true);
    expect((await mockSnapshot<Snapshot>()).transport.recording).toBe(true);
    const refused = await exec("remove_track", { trackId: takesId });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("stop recording first");
    expect(await ids()).toContain(takesId);
    expect((await exec("remove_track", { trackId: other })).ok).toBe(true);
    expect(await ids()).toContain(leadId);
  });
});
