import { describe, expect, it } from "vitest";
import { audioStallMessage, audioStallToShow } from "./AudioStallNotice";
import { audioStallOf } from "../store/events";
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

  it("accepts only a well-formed audio_stall payload", () => {
    expect(audioStallOf(stall)).toEqual(stall);
    expect(audioStallOf({ ...stall, kind: "other" })).toBeNull();
    expect(audioStallOf({ kind: "callback_stuck" })).toBeNull();
    expect(audioStallOf(null)).toBeNull();
    expect(audioStallOf({ ...stall, sinceMs: "x" })?.sinceMs).toBe(0);
  });
});
