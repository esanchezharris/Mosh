// "Hear the scale" in the dev mock (what every e2e spec runs against): preview_scale validates
// as MoshOps::cmdPreviewScale does, answers the schedule the engine would play, and is
// transient like the engine's: no undo point, no log line, no snapshot_invalidated, the
// song untouched.

import { beforeEach, describe, expect, it } from "vitest";
import { __resetMockForTests, mockExecute, mockOnEvent, mockSnapshot } from "./bridge.mock";
import type { CommandLog, CommandResult, Snapshot } from "./types";

const exec = (command: string, args: Record<string, unknown> = {}) => mockExecute<CommandResult>({ command, args });
const snap = () => mockSnapshot<Snapshot>();

async function beatClip(): Promise<{ clipId: string; trackId: string; start: number }> {
  const tpl = (await exec("new_project", { template: "vocal" })).data as { backingTrackId: string };
  const r = (await exec("import_clip", { file: "/mock/beats/night-drive.wav", trackId: tpl.backingTrackId, startSeconds: 2 })).data as { clipId: string; trackId: string };
  return { ...r, start: 2 };
}

describe("bridge mock preview_scale", () => {
  beforeEach(() => __resetMockForTests());

  it("refuses what the engine refuses, in the engine's words", async () => {
    const { clipId } = await beatClip();
    expect(await exec("preview_scale", {})).toMatchObject({ ok: false, error: 'action must be "start" or "stop"' });
    expect(await exec("preview_scale", { action: "start", tonic: "H", mode: "major" })).toMatchObject({ ok: false, error: expect.stringMatching(/^tonic must be one of/) });
    expect(await exec("preview_scale", { action: "start", tonic: "toString", mode: "major" })).toMatchObject({ ok: false });
    expect(await exec("preview_scale", { action: "start", tonic: "G", mode: "dorian" })).toMatchObject({ ok: false, error: 'mode must be "major" or "minor"' });
    expect(await exec("preview_scale", { action: "start", tonic: "G", mode: "major", bpm: 10 })).toMatchObject({ ok: false, error: "bpm must be a number from 20 to 999" });
    expect(await exec("preview_scale", { action: "start", tonic: "G", mode: "major", beatsPerNote: 9 })).toMatchObject({ ok: false, error: "beatsPerNote must be 1 to 8" });
    expect(await exec("preview_scale", { action: "start", tonic: "G", mode: "major", clipId: "nope" })).toMatchObject({ ok: false, error: "no clip: nope" });
    expect((await exec("preview_scale", { action: "start", tonic: "G", mode: "major", clipId })).ok).toBe(true);
  });

  it("schedules the eight notes of the scale on the clip's bar grid, from the next bar after the lookahead", async () => {
    const { clipId, start } = await beatClip();
    const r = await exec("preview_scale", { action: "start", tonic: "E", mode: "minor", clipId, bpm: 88 });
    const d = r.data as { grid: string; audible: boolean; startsAt: number; endsAt: number; notes: { pitch: number; time: number; length: number }[] };
    expect(d.grid).toBe("clip");
    expect(d.audible).toBe(false);
    expect(d.notes.map((n) => n.pitch)).toEqual([64, 66, 67, 69, 71, 72, 74, 76]);
    const bar = (60 / 88) * 4;
    expect(d.startsAt).toBeCloseTo(start, 6);                          // position 0 + 0.12 → the clip's own first bar
    expect((d.startsAt - start) / bar).toBeCloseTo(Math.round((d.startsAt - start) / bar), 6);
    d.notes.forEach((n, i) => expect(n.time).toBeCloseTo(d.startsAt + i * (60 / 88), 6));
    expect(d.endsAt).toBeCloseTo(d.notes[7].time + d.notes[7].length + 0.06, 6);
  });

  it("is transient: no undo point, no log line, no snapshot_invalidated, the song unchanged", async () => {
    const { clipId } = await beatClip();
    const before = await snap();
    const logBefore = (await exec("get_command_log", { limit: 500 })).data as CommandLog;
    let invalidated = 0;
    const off = mockOnEvent("snapshot_invalidated", () => { invalidated += 1; });
    try {
      await exec("preview_scale", { action: "start", tonic: "G", mode: "major", clipId });
      await exec("preview_scale", { action: "stop" });
    } finally {
      off();
    }
    const logAfter = (await exec("get_command_log", { limit: 500 })).data as CommandLog;
    expect(invalidated).toBe(0);
    expect(logAfter.total).toBe(logBefore.total);
    expect(logAfter.currentTxn).toBe(logBefore.currentTxn);
    const after = await snap();
    expect(after.tracks).toEqual(before.tracks);
    expect(after.session).toEqual(before.session);
  });
});
