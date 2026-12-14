import { beforeEach, describe, expect, it } from "vitest";
import { __mockMenuForTests, __resetMockForTests, mockExecute, mockOnEvent, mockSnapshot } from "./bridge.mock";
import type { CommandResult, Snapshot } from "./types";

// The V3 song title's rename (rename_project) and the native-menu test hook, mirroring
// native cmdRenameProject (MoshOps.ProjectIo.cpp).
const exec = (command: string, args: Record<string, unknown> = {}) => mockExecute<CommandResult>({ command, args });
const session = async () => (await mockSnapshot<Snapshot>()).session;

describe("bridge mock: rename_project", () => {
  beforeEach(() => __resetMockForTests());

  it("renames the song next to where it is, keeps the extension, and the Recent list names only the new file", async () => {
    const before = (await session()).editFile;
    const dir = before.slice(0, before.lastIndexOf("/"));
    const ext = before.slice(before.lastIndexOf("."));
    await exec("create_track", { name: "Vox" });              // an undo step before the rename
    const r = await exec("rename_project", { name: "  Night drive " });
    expect(r.ok).toBe(true);
    expect(r.data).toEqual({ file: `${dir}/Night drive${ext}`, name: "Night drive" });
    const s = await session();
    expect(s.editFile).toBe(`${dir}/Night drive${ext}`);
    const recents = (s.recentProjects ?? []).map((p) => p.path);
    expect(recents[0]).toBe(`${dir}/Night drive${ext}`);
    expect(recents).not.toContain(before);
    // Not an undo step: the undo still takes back the track.
    const tracks = (await mockSnapshot<Snapshot>()).tracks.length;
    expect((await exec("undo")).ok).toBe(true);
    expect((await mockSnapshot<Snapshot>()).tracks.length).toBe(tracks - 1);
    expect((await session()).editFile).toBe(`${dir}/Night drive${ext}`);
  });

  it("refuses an empty name and a name another song has; the same name is ok and changes nothing", async () => {
    const before = (await session()).editFile;
    expect((await exec("rename_project", { name: "   " })).ok).toBe(false);
    expect((await exec("rename_project", { name: "First" })).ok).toBe(true);
    const first = (await session()).editFile;
    expect((await exec("rename_project", { name: "First" })).data).toMatchObject({ file: first });
    // Make another song "Taken" next to it, come back, then try to take its name.
    expect((await exec("save_as", { file: first.replace("First", "Taken") })).ok).toBe(true);
    expect((await exec("open_project", { file: first })).ok).toBe(true);
    const refused = await exec("rename_project", { name: "Taken" });
    expect(refused.ok).toBe(false);
    expect(refused.error).toBe('a song called "Taken" is already there');
    expect((await session()).editFile).toBe(first);
    expect(before).not.toBe(first);
  });

  it("refuses in a shared session and while recording, like native; nothing is renamed", async () => {
    const before = (await session()).editFile;
    expect((await exec("mp_create_session", { name: "Me" })).ok).toBe(true);
    const shared = await exec("rename_project", { name: "Shared name" });
    expect(shared.ok).toBe(false);
    expect(shared.error).toBe("leave the shared session before renaming the song");
    expect((await session()).editFile).toBe(before);
    expect((await exec("mp_leave_session")).ok).toBe(true);
    expect((await exec("rename_project", { name: "After leaving" })).ok).toBe(true);

    const renamed = (await session()).editFile;
    const leadId = ((await exec("create_track", { name: "Vocal" })).data as { trackId: string }).trackId;
    expect((await exec("loop_setup", { trackId: leadId })).ok).toBe(true);
    expect((await exec("loop_record")).ok).toBe(true);                         // a rolling take
    expect((await mockSnapshot<Snapshot>()).transport.recording).toBe(true);
    const rec = await exec("rename_project", { name: "Mid take" });
    expect(rec.ok).toBe(false);
    expect(rec.error).toBe("cannot rename the song while recording -- stop recording first");
    expect((await session()).editFile).toBe(renamed);
  });

  it("a case-only change is a rename", async () => {
    expect((await exec("rename_project", { name: "night drive" })).ok).toBe(true);
    const r = await exec("rename_project", { name: "Night Drive" });
    expect(r.ok).toBe(true);
    expect((await session()).editFile).toMatch(/\/Night Drive\.[a-z]+$/);
  });

  it("__mockMenuForTests delivers a native menu click as a mosh_menu event", () => {
    const got: unknown[] = [];
    const off = mockOnEvent("mosh_menu", (p) => got.push(p));
    __mockMenuForTests("open_settings");
    __mockMenuForTests("open_project", "/x/y.mosh");
    off();
    expect(got).toEqual([{ action: "open_settings" }, { action: "open_project", file: "/x/y.mosh" }]);
  });
});
