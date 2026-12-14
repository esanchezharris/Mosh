import { describe, expect, it } from "vitest";
import { CHECK_BEAT_IDS, NO_KEY, SUGGEST_BEAT_IDS, beatFormKey, readBeatForm } from "./BeatSuggestForm";
import type { BeatProposal } from "./beatSuggest";

// The shared tempo-and-key form's reading of itself (BeatSuggestForm.tsx). What it renders
// and what Use writes is pinned through the checklist (StartChecklist.test.ts).

const proposal = (key: BeatProposal["key"]): BeatProposal => ({ tempo: { bpm: 88, source: "detected", sure: true }, key });

describe("beatFormKey", () => {
  it("starts from the key that was heard", () => {
    expect(beatFormKey(proposal({ tonic: "G#", mode: "major", source: "detected", sure: false }), null))
      .toEqual({ keyLabel: "G#/Ab", scale: "Major" });
  });

  it("a key with a margin under 0.02 starts on No key, the Key menu resting on the guess; at 0.02 it is filled in", () => {
    const guess = (margin: number) => proposal({ tonic: "D", mode: "major", source: "detected", sure: false, margin });
    expect(beatFormKey(guess(0.019), { tonic: "A", mode: "minor", explicit: true })).toEqual({ keyLabel: "D", scale: NO_KEY });
    expect(beatFormKey(guess(0), null)).toEqual({ keyLabel: "D", scale: NO_KEY });
    expect(beatFormKey(guess(0.02), null)).toEqual({ keyLabel: "D", scale: "Major" });
    // What the button would write: nothing for the first, the key for the second.
    expect(readBeatForm({ bpmText: "88", ...beatFormKey(guess(0.019), null) }, 120).key).toBeNull();
    expect(readBeatForm({ bpmText: "88", ...beatFormKey(guess(0.02), null) }, 120).key).toEqual({ tonic: "D", mode: "major" });
    // A key the file name confirmed is filled in whatever the margin was.
    expect(beatFormKey(proposal({ tonic: "F", mode: "minor", source: "name", sure: true }), null)).toEqual({ keyLabel: "F", scale: "Minor" });
  });

  it("a beat that was listened to and had no key starts on No key, whatever the song's key is", () => {
    expect(beatFormKey(proposal(null), { tonic: "D", mode: "minor", explicit: true }).scale).toBe(NO_KEY);
  });

  it("a beat nobody listened to yet (it was already in the song) starts from the key somebody chose, never from the default", () => {
    expect(beatFormKey(null, { tonic: "D", mode: "minor", explicit: true })).toEqual({ keyLabel: "D", scale: "Minor" });
    expect(beatFormKey(null, { tonic: "A", mode: "minor", explicit: false }).scale).toBe(NO_KEY);
    expect(beatFormKey(null, undefined).scale).toBe(NO_KEY);
  });
});

describe("readBeatForm", () => {
  it("reads the tempo clamped as set_tempo takes it, and the key", () => {
    expect(readBeatForm({ bpmText: "87.964", keyLabel: "F", scale: "Minor" }, 120))
      .toEqual({ bpmTyped: true, bpm: 87.96, key: { tonic: "F", mode: "minor" } });
    expect(readBeatForm({ bpmText: "500", keyLabel: "C#/Db", scale: "Major" }, 120))
      .toEqual({ bpmTyped: true, bpm: 240, key: { tonic: "C#", mode: "major" } });
  });

  it("a blank, zero or non-numeric field is not typed: it stands for the session tempo, never 40", () => {
    for (const bpmText of ["", "   ", "0", "-3", "abc"]) {
      expect(readBeatForm({ bpmText, keyLabel: "F", scale: "Minor" }, 96)).toMatchObject({ bpmTyped: false, bpm: 96 });
    }
  });

  it("No key is no key, whatever the Key menu still shows", () => {
    expect(readBeatForm({ bpmText: "88", keyLabel: "F", scale: NO_KEY }, 120).key).toBeNull();
  });
});

describe("the form's test ids", () => {
  it("the checklist keeps the ids its tests have always used, and shares none with the pop-up", () => {
    expect(CHECK_BEAT_IDS).toMatchObject({
      root: "v3-check-tempo", line: "v3-check-tempo-line", bpm: "v3-check-bpm", half: "v3-check-bpm-half",
      double: "v3-check-bpm-double", accept: "v3-check-bpm-confirm",
    });
    const check = new Set(Object.values(CHECK_BEAT_IDS));
    expect(check.size).toBe(Object.keys(CHECK_BEAT_IDS).length);
    expect(Object.values(SUGGEST_BEAT_IDS).filter((id) => check.has(id))).toEqual([]);
  });
});
