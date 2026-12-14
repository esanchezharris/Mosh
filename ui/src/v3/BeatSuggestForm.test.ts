import { describe, expect, it } from "vitest";
import { CHECK_BEAT_IDS, NO_KEY, SUGGEST_BEAT_IDS, beatFormKey, keyPickPatch, readBeatForm } from "./BeatSuggestForm";
import type { BeatProposal } from "./beatSuggest";

// The shared tempo-and-key form's reading of itself (BeatSuggestForm.tsx). What it renders
// and what Use writes is pinned through the checklist (StartChecklist.test.ts).

const proposal = (key: BeatProposal["key"]): BeatProposal => ({ tempo: { bpm: 88, source: "detected", sure: true }, key });

describe("beatFormKey", () => {
  it("starts from the key that was heard", () => {
    expect(beatFormKey(proposal({ tonic: "G#", mode: "major", source: "detected", sure: false }), null))
      .toEqual({ keyLabel: "G#/Ab", scale: "Major" });
  });

  it("a weak guess fills its own scale too (no coin-toss No key): the button writes the key it names", () => {
    const guess = (margin: number) => proposal({ tonic: "D", mode: "major", source: "detected", sure: false, margin });
    expect(beatFormKey(guess(0.001), { tonic: "A", mode: "minor", explicit: true })).toEqual({ keyLabel: "D", scale: "Major" });
    expect(beatFormKey(guess(0), null)).toEqual({ keyLabel: "D", scale: "Major" });
    expect(readBeatForm({ bpmText: "88", ...beatFormKey(guess(0.001), null) }, 120).key).toEqual({ tonic: "D", mode: "major" });
    expect(beatFormKey(proposal({ tonic: "F", mode: "minor", source: "name", sure: true }), null)).toEqual({ keyLabel: "F", scale: "Minor" });
  });

  it("a confirmed beat shows the song's key (what was accepted), not what was heard", () => {
    const heardF = proposal({ tonic: "F", mode: "minor", source: "detected", sure: true, margin: 0.2 });
    const weakG = proposal({ tonic: "G", mode: "major", source: "detected", sure: false, margin: 0.01 });
    const g = { tonic: "G", mode: "major", explicit: true } as const;
    expect(beatFormKey(heardF, g, { confirmed: true })).toEqual({ keyLabel: "G", scale: "Major" });
    expect(beatFormKey(weakG, g, { confirmed: true })).toEqual({ keyLabel: "G", scale: "Major" });
    expect(beatFormKey(proposal(null), g, { confirmed: true })).toEqual({ keyLabel: "G", scale: "Major" });
    // not confirmed: the rules above
    expect(beatFormKey(heardF, g, { confirmed: false })).toEqual({ keyLabel: "F", scale: "Minor" });
    expect(beatFormKey(heardF, g)).toEqual({ keyLabel: "F", scale: "Minor" });
    // confirmed, but nobody chose a key (the engine's A minor default): what was heard
    expect(beatFormKey(heardF, { tonic: "A", mode: "minor", explicit: false }, { confirmed: true })).toEqual({ keyLabel: "F", scale: "Minor" });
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

describe("keyPickPatch", () => {
  const value = (scale: "Major" | "Minor" | typeof NO_KEY) => ({ bpmText: "88", keyLabel: "C", scale });
  it("on No key, picking a Key brings the heard key's scale, else Major", () => {
    const heardMinor = proposal({ tonic: "E", mode: "minor", source: "detected", sure: false, margin: 0.01 });
    expect(keyPickPatch(value(NO_KEY), "G", heardMinor)).toEqual({ keyLabel: "G", scale: "Minor" });
    expect(keyPickPatch(value(NO_KEY), "G", proposal(null))).toEqual({ keyLabel: "G", scale: "Major" });
    expect(keyPickPatch(value(NO_KEY), "G", null)).toEqual({ keyLabel: "G", scale: "Major" });
  });
  it("with a scale chosen, only the key changes", () => {
    const heardMinor = proposal({ tonic: "E", mode: "minor", source: "detected", sure: false });
    expect(keyPickPatch(value("Major"), "G", heardMinor)).toEqual({ keyLabel: "G" });
    expect(keyPickPatch(value("Minor"), "A", null)).toEqual({ keyLabel: "A" });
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
