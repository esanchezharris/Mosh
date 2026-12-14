import { describe, expect, it } from "vitest";
import { audioStallMessage, audioStallToShow } from "./AudioStallNotice";
import { audioStallOf, audioStallRecoveredIdOf } from "../store/events";
import type { Snapshot } from "../types";

const stall = { id: "s1", kind: "callback_stuck" as const, reportPath: "/l/s1.txt", sinceMs: 900 };
const snapWith = (last?: object) => ({ session: { lastAudioStall: last } }) as unknown as Snapshot;

describe("audio-stall notice", () => {
  it("shows the live event first, else the snapshot's pending stall, never a dismissed one", () => {
    expect(audioStallToShow(null, null, null)).toBeNull();
    expect(audioStallToShow(snapWith(), null, null)).toBeNull();
    expect(audioStallToShow(snapWith({ ...stall, at: "x" }), null, null)?.id).toBe("s1");
    expect(audioStallToShow(snapWith({ ...stall, at: "x" }), null, "s1")).toBeNull();
    const live = { ...stall, id: "s2" };
    expect(audioStallToShow(snapWith({ ...stall, at: "x" }), live, "s1")?.id).toBe("s2");
  });

  it("says restart for a live stuck callback and words a past one as past", () => {
    expect(audioStallMessage(stall, true)).toBe("Audio stopped responding. Your work is autosaved; restart Mosh.");
    expect(audioStallMessage(stall, false)).toMatch(/^Last time/);
    expect(audioStallMessage({ ...stall, kind: "playhead_stuck" }, true)).toMatch(/playhead stopped moving/);
  });

  it("stops asking for a restart once the stall recovered", () => {
    expect(audioStallMessage({ ...stall, recovered: true }, true))
      .toBe("Audio stopped for a moment and came back. A report was saved.");
    expect(audioStallMessage({ ...stall, kind: "playhead_stuck", recovered: true }, true))
      .toBe("The playhead stopped for a moment and moved again. A report was saved.");
    for (const kind of ["callback_stuck", "playhead_stuck"] as const)
      expect(audioStallMessage({ ...stall, kind, recovered: true }, true)).not.toMatch(/restart/);
    // The snapshot's recovered flag reaches a live stall with the same id, not another one.
    const snap = snapWith({ ...stall, at: "x", recovered: true });
    expect(audioStallToShow(snap, stall, null)?.recovered).toBe(true);
    expect(audioStallToShow(snap, { ...stall, id: "s2" }, null)?.recovered).toBeFalsy();
    expect(audioStallToShow(snapWith({ ...stall, at: "x" }), stall, null)?.recovered).toBeFalsy();
  });

  it("accepts only a well-formed audio_stall_recovered payload", () => {
    expect(audioStallRecoveredIdOf({ id: "s1" })).toBe("s1");
    expect(audioStallRecoveredIdOf({ id: "" })).toBeNull();
    expect(audioStallRecoveredIdOf({ id: 3 })).toBeNull();
    expect(audioStallRecoveredIdOf(null)).toBeNull();
  });

  it("accepts only a well-formed audio_stall payload", () => {
    expect(audioStallOf(stall)).toEqual(stall);
    expect(audioStallOf({ ...stall, kind: "other" })).toBeNull();
    expect(audioStallOf({ kind: "callback_stuck" })).toBeNull();
    expect(audioStallOf(null)).toBeNull();
    expect(audioStallOf({ ...stall, sinceMs: "x" })?.sinceMs).toBe(0);
  });
});
