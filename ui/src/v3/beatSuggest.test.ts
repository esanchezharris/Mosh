import { beforeEach, describe, expect, it } from "vitest";
import { __resetMockForTests, mockExecute, mockSnapshot } from "../bridge.mock";
import type { CommandResult, Snapshot, Track } from "../types";
import {
  BEAT_BATCH_NAME, KEY_PREFILL_MARGIN, KEY_SURE, KEY_SURE_MARGIN, MIN_BEAT_SECONDS, MIN_BEAT_SECONDS_ON_BEAT_TRACK,
  beatFloorSeconds, keyTooUnsureToFill, acceptLabel, acceptSuggestion, analyseBeat, formatKey, isFirstBeat,
  keyFromName, keyLabelOf, keyOfChoice, proposeBeat, proposeKey, relativeKey, sessionVoiceKey, suggestionLine,
  tunedTrackHolding, tunerLanes,
  type AcceptIO, type BeatKey, type BeatProposal, type DetectedKey,
} from "./beatSuggest";

type Call = { command: string; args?: Record<string, unknown> };
type Reply = CommandResult | null | (() => CommandResult | null);

function fakeExec(replies: Record<string, Reply>) {
  const calls: Call[] = [];
  const exec = async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
    const r = replies[command];
    return typeof r === "function" ? r() : (r ?? null);
  };
  return { exec, calls };
}
const okData = (data: unknown): CommandResult => ({ ok: true, command: "detect_clip_analysis", data });
const heard = (tonic: string, mode: "major" | "minor", confidence = 0.8, margin = 0.2): DetectedKey =>
  ({ tonic, mode, confidence, margin }) as DetectedKey;

describe("analyseBeat", () => {
  it("asks detect_clip_analysis once and reads tempo and key", async () => {
    const f = fakeExec({ detect_clip_analysis: okData({ clipId: "c1", bpm: 140.2, bpmConfidence: 0.7, key: { tonic: "F", mode: "minor", confidence: 0.81, margin: 0.2 } }) });
    expect(await analyseBeat(f.exec, "c1")).toEqual({
      ok: true, error: null, tempo: { bpm: 140.2, confidence: 0.7 }, key: { tonic: "F", mode: "minor", confidence: 0.81, margin: 0.2 },
    });
    expect(f.calls).toEqual([{ command: "detect_clip_analysis", args: { clipId: "c1" } }]);
  });

  it("no pulse and no key are answers, not failures", async () => {
    const f = fakeExec({ detect_clip_analysis: okData({ clipId: "c1", bpm: 0, bpmConfidence: 0, key: null }) });
    expect(await analyseBeat(f.exec, "c1")).toEqual({ ok: true, error: null, tempo: null, key: null });
  });

  it("a flat tonic is read as its sharp spelling; an unreadable key is no key", async () => {
    const read = async (key: unknown) =>
      (await analyseBeat(fakeExec({ detect_clip_analysis: okData({ bpm: 90, bpmConfidence: 0.5, key }) }).exec, "c")).key;
    expect(await read({ tonic: "Ab", mode: "major", confidence: 0.7, margin: 0.1 })).toEqual({ tonic: "G#", mode: "major", confidence: 0.7, margin: 0.1 });
    expect(await read({ tonic: "F", mode: "minor" })).toEqual({ tonic: "F", mode: "minor", confidence: 0, margin: 0 });
    expect(await read({ tonic: "H", mode: "minor", confidence: 1, margin: 1 })).toBeNull();
    expect(await read({ tonic: "F", mode: "dorian", confidence: 1, margin: 1 })).toBeNull();
    expect(await read({ tonic: "toString", mode: "minor" })).toBeNull();
    expect(await read("F minor")).toBeNull();
    expect(await read(undefined)).toBeNull();
  });

  it("a refusal, a dead bridge and a throw all come back as ok:false with the words, never a throw", async () => {
    expect(await analyseBeat(fakeExec({ detect_clip_analysis: { ok: false, command: "d", error: "no wave clip: c9" } }).exec, "c9"))
      .toEqual({ ok: false, tempo: null, key: null, error: "no wave clip: c9" });
    expect(await analyseBeat(fakeExec({ detect_clip_analysis: null }).exec, "c"))
      .toMatchObject({ ok: false, tempo: null, key: null });
    expect(await analyseBeat(fakeExec({ detect_clip_analysis: () => { throw new Error("bridge gone"); } }).exec, "c"))
      .toEqual({ ok: false, tempo: null, key: null, error: "bridge gone" });
    // data of the wrong shape is "nothing heard", not a crash
    expect(await analyseBeat(fakeExec({ detect_clip_analysis: okData({ bpm: "90", bpmConfidence: "x", key: 3 }) }).exec, "c"))
      .toEqual({ ok: true, error: null, tempo: null, key: null });
    expect(await analyseBeat(fakeExec({ detect_clip_analysis: { ok: true, command: "d" } }).exec, "c"))
      .toEqual({ ok: true, error: null, tempo: null, key: null });
  });
});

describe("keyFromName", () => {
  it.each([
    ["drill Fmin 140bpm.wav", "F", "minor"],
    ["F#m_loop.wav", "F#", "minor"],
    ["sunny Abmaj.wav", "G#", "major"],
    ["C minor.wav", "C", "minor"],
    ["piano - C# Minor - 90bpm.wav", "C#", "minor"],
    ["Bbm trap.wav", "A#", "minor"],
    ["Bm trap.wav", "B", "minor"],
    ["beat_Gmajor_120.mp3", "G", "major"],
    ["f minor keys.wav", "F", "minor"],
    ["loop-eb_maj.wav", "D#", "major"],
    ["Am.wav", "A", "minor"],
    ["KEYS_G#_MIN_95.wav", "G#", "minor"],
    ["pad E Major.wav", "E", "major"],
    ["Cb minor.wav", "B", "minor"],
    ["140bpm_D♭min.wav", "C#", "minor"],
    ["Dmitri Emin.wav", "E", "minor"],       // the trap is skipped, the real token still found
  ])("%s → %s %s", (name, tonic, mode) => {
    expect(keyFromName(name)).toEqual({ tonic, mode });
  });

  it.each([
    "Amen break.wav", "Dmitri.wav", "808.wav", "Emotional.wav", "Fminus.wav", "Bmore club.wav",
    "night-drive.wav", "Gmaximum.wav", "am radio.wav", "i am.wav", "A m.wav", "cm.wav",
    "TEAM.wav", "CM.wav", "AM radio.wav", "Drum loop 90bpm.wav", "Cmajestic.wav", "x2Fmin.wav", "", "F.wav", "F#.wav",
  ])("%s → no key", (name) => {
    expect(keyFromName(name)).toBeNull();
  });
});

describe("relativeKey", () => {
  it("is the key with the same notes, both ways, around the circle", () => {
    expect(relativeKey({ tonic: "F", mode: "minor" })).toEqual({ tonic: "G#", mode: "major" });
    expect(relativeKey({ tonic: "G#", mode: "major" })).toEqual({ tonic: "F", mode: "minor" });
    expect(relativeKey({ tonic: "A", mode: "minor" })).toEqual({ tonic: "C", mode: "major" });
    expect(relativeKey({ tonic: "C", mode: "major" })).toEqual({ tonic: "A", mode: "minor" });
    expect(relativeKey({ tonic: "B", mode: "minor" })).toEqual({ tonic: "D", mode: "major" });
  });
});

describe("proposeKey", () => {
  it("nothing heard proposes nothing, whatever the name says", () => {
    expect(proposeKey(null, "drill Fmin.wav")).toBeNull();
    expect(proposeKey(null, "beat.wav")).toBeNull();
  });

  it("a name that agrees with detection is sure, even when detection alone was not", () => {
    expect(proposeKey(heard("F", "minor", 0.2, 0), "drill Fmin.wav")).toEqual({ tonic: "F", mode: "minor", source: "name", sure: true });
  });

  it("detection heard the relative key: the name decides which of the two", () => {
    expect(proposeKey(heard("G#", "major"), "drill Fmin.wav")).toEqual({ tonic: "F", mode: "minor", source: "name", sure: true });
    expect(proposeKey(heard("F", "minor"), "sunny Abmaj.wav")).toEqual({ tonic: "G#", mode: "major", source: "name", sure: true });
  });

  it("a name that disagrees with detection loses to it", () => {
    expect(proposeKey(heard("D", "minor"), "drill Fmin.wav")).toEqual({ tonic: "D", mode: "minor", source: "detected", sure: true, margin: 0.2 });
    // the parallel key is a different set of notes: not agreement
    expect(proposeKey(heard("F", "major"), "drill Fmin.wav")).toMatchObject({ tonic: "F", mode: "major", source: "detected" });
    // "I Am" reads as A minor, and must not override what was heard
    expect(proposeKey(heard("E", "minor"), "I Am.wav")).toMatchObject({ tonic: "E", mode: "minor", source: "detected" });
  });

  it("without a name, sure needs both the confidence and the margin", () => {
    expect(proposeKey(heard("F", "minor", KEY_SURE, KEY_SURE_MARGIN), "beat.wav")).toMatchObject({ source: "detected", sure: true });
    expect(proposeKey(heard("F", "minor", KEY_SURE - 0.01, 0.5), "beat.wav")).toMatchObject({ sure: false });
    expect(proposeKey(heard("F", "minor", 0.95, KEY_SURE_MARGIN - 0.01), "beat.wav")).toMatchObject({ sure: false });
  });
});

describe("proposeBeat", () => {
  it("is proposeTempo and proposeKey over one analysis", () => {
    const analysis = { ok: true, error: null, tempo: { bpm: 140.2, confidence: 0.7 }, key: heard("G#", "major") };
    expect(proposeBeat(analysis, "drill Fmin.wav", 120)).toEqual({
      tempo: { bpm: 140.2, source: "detected", sure: true },
      key: { tonic: "F", mode: "minor", source: "name", sure: true },
    });
    expect(proposeBeat({ ok: false, error: "x", tempo: null, key: null }, "beat.wav", 96)).toEqual({
      tempo: { bpm: 96, source: "session", sure: false }, key: null,
    });
  });
});

describe("the words", () => {
  it("formatKey and acceptLabel follow the form", () => {
    expect(formatKey({ tonic: "F", mode: "minor" })).toBe("F minor");
    expect(formatKey({ tonic: "G#", mode: "major" })).toBe("G#/Ab major");
    expect(acceptLabel(140, { tonic: "F", mode: "minor" })).toBe("Use 140 BPM, F minor");
    expect(acceptLabel(87.996, { tonic: "C#", mode: "major" })).toBe("Use 88 BPM, C#/Db major");
    expect(acceptLabel(139.87, null)).toBe("Use 139.87 BPM");
    expect(acceptLabel(92.5, null)).toBe("Use 92.5 BPM");
  });

  it("keyLabelOf and keyOfChoice are inverses; No key and junk are null", () => {
    for (const tonic of ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const) {
      expect(keyOfChoice(keyLabelOf(tonic), "Minor")).toEqual({ tonic, mode: "minor" });
      expect(keyOfChoice(keyLabelOf(tonic), "Major")).toEqual({ tonic, mode: "major" });
    }
    expect(keyOfChoice("F", "No key")).toBeNull();
    expect(keyOfChoice("F", "Chromatic")).toBeNull();
    expect(keyOfChoice("H", "Minor")).toBeNull();
  });

  const said = (p: BeatProposal) => suggestionLine(p).map((run) => (typeof run === "string" ? run : run.strong)).join("");
  const tempo = (bpm: number, source: "name" | "detected" | "session", sure: boolean) => ({ bpm, source, sure });
  const keyOf = (sure: boolean) => ({ tonic: "F", mode: "minor", source: "detected", sure }) as const;

  it("suggestionLine: all sure reads as one suggestion; each unsure half keeps its own words", () => {
    expect(said({ tempo: tempo(140, "detected", true), key: keyOf(true) })).toBe("Suggested: 140 BPM, F minor.");
    expect(said({ tempo: tempo(140, "name", true), key: keyOf(false) })).toBe("Suggested: 140 BPM. Not sure about the key. Sounds like F minor?");
    expect(said({ tempo: tempo(140, "detected", true), key: null })).toBe("Suggested: 140 BPM. Couldn't hear a key.");
    expect(said({ tempo: tempo(44, "detected", false), key: keyOf(true) })).toBe("Not sure. Sounds like 44 BPM? The key sounds like F minor.");
    expect(said({ tempo: tempo(44, "detected", false), key: keyOf(false) })).toBe("Not sure. Sounds like 44 BPM? The key might be F minor.");
    expect(said({ tempo: tempo(44, "detected", false), key: null })).toBe("Not sure. Sounds like 44 BPM? Couldn't hear a key.");
  });

  it("suggestionLine: a tempo that was not heard never shows the session's number as a suggestion", () => {
    const line = said({ tempo: tempo(120, "session", false), key: keyOf(true) });
    expect(line).toBe("Couldn't hear the tempo. Type it; it's often in the file name. The key sounds like F minor.");
    expect(line).not.toContain("120");
  });

  it("suggestionLine: the values, and only the values, are the strong runs", () => {
    expect(suggestionLine({ tempo: tempo(87.5, "detected", true), key: keyOf(true) }).filter((run) => typeof run !== "string"))
      .toEqual([{ strong: "87.5" }, { strong: "F minor" }]);
  });

  it("sessionVoiceKey: only a key somebody chose, spelt as the Key menu spells it", () => {
    expect(sessionVoiceKey({ tonic: "F", mode: "minor", explicit: true })).toEqual({ keyLabel: "F", scale: "Minor" });
    expect(sessionVoiceKey({ tonic: "Ab", mode: "major", explicit: true })).toEqual({ keyLabel: "G#/Ab", scale: "Major" });
    // The engine's default, and an engine that predates the field: not a choice.
    expect(sessionVoiceKey({ tonic: "A", mode: "minor", explicit: false })).toBeNull();
    expect(sessionVoiceKey({ tonic: "A", mode: "minor" })).toBeNull();
    expect(sessionVoiceKey(undefined)).toBeNull();
    // Modes the tuner has no scale for, and junk.
    expect(sessionVoiceKey({ tonic: "D", mode: "dorian", explicit: true })).toBeNull();
    expect(sessionVoiceKey({ tonic: "H", mode: "minor", explicit: true })).toBeNull();
  });
});

describe("a key too unsure to fill the form with", () => {
  it("a heard key carries its margin; under KEY_PREFILL_MARGIN it is too unsure, at the line it is not", () => {
    const weak = proposeKey(heard("D", "major", 0.4, KEY_PREFILL_MARGIN - 0.001), "beat.wav")!;
    expect(weak).toMatchObject({ source: "detected", sure: false, margin: KEY_PREFILL_MARGIN - 0.001 });
    expect(keyTooUnsureToFill(weak)).toBe(true);
    expect(keyTooUnsureToFill(proposeKey(heard("D", "major", 0.4, KEY_PREFILL_MARGIN), "beat.wav")!)).toBe(false);
    // unsure (under KEY_SURE_MARGIN) but not that unsure: still filled in
    expect(keyTooUnsureToFill(proposeKey(heard("D", "major", 0.9, 0.03), "beat.wav")!)).toBe(false);
  });

  it("a key the file name confirmed is never too unsure, however weak the hearing was", () => {
    const named = proposeKey(heard("F", "minor", 0.2, 0), "drill Fmin.wav")!;
    expect(named.source).toBe("name");
    expect(keyTooUnsureToFill(named)).toBe(false);
    // a proposal remembered from before the margin was kept (no margin on it)
    expect(keyTooUnsureToFill({ tonic: "F", mode: "minor", source: "detected", sure: false })).toBe(false);
  });
});

describe("isFirstBeat", () => {
  const wave = { id: "w", name: "w", type: "wave", start: 0, length: 4, offset: 0 } as Track["clips"][number];
  const midi = { ...wave, id: "m", type: "midi" } as Track["clips"][number];
  const t = (id: string, name: string, clips: Track["clips"] = []) => ({ id, name, clips });
  const template = () => [t("B", "Beat"), t("L", "Lead vocal"), t("T", "Lead vocal · Takes"), t("A", "Ad-libs")];

  it("an empty song: the first audio anywhere asks, including on a track the drop made", () => {
    expect(isFirstBeat({ before: { tracks: template() }, landedTrackId: "L", beatTrackId: "B" })).toBe(true);
    expect(isFirstBeat({ before: { tracks: template() }, landedTrackId: "new-1", beatTrackId: "B" })).toBe(true);
    expect(isFirstBeat({ before: { tracks: [] }, landedTrackId: "new-1" })).toBe(true);
    expect(isFirstBeat({ before: null, landedTrackId: "new-1" })).toBe(true);
  });

  it("MIDI already in the song is not audio: the first audio still asks", () => {
    const tracks = [...template(), t("K", "Keys", [midi])];
    expect(isFirstBeat({ before: { tracks }, landedTrackId: "new-1", beatTrackId: "B" })).toBe(true);
  });

  it("vocals already recorded: a beat on the empty Beat track asks; anywhere else is silent", () => {
    const tracks = template();
    tracks[1] = t("L", "Lead vocal", [wave]);
    expect(isFirstBeat({ before: { tracks }, landedTrackId: "B", beatTrackId: "B" })).toBe(true);
    expect(isFirstBeat({ before: { tracks }, landedTrackId: "A", beatTrackId: "B" })).toBe(false);
    expect(isFirstBeat({ before: { tracks }, landedTrackId: "L", beatTrackId: "B" })).toBe(false);
    expect(isFirstBeat({ before: { tracks }, landedTrackId: "new-1", beatTrackId: "B" })).toBe(false);
    expect(isFirstBeat({ before: { tracks }, landedTrackId: null, beatTrackId: "B" })).toBe(false);
  });

  it("the Beat track is known by id, or by its name when no id is known", () => {
    const tracks = [t("X", "My drums"), t("L", "Lead vocal", [wave]), t("K", "Backing")];
    expect(isFirstBeat({ before: { tracks }, landedTrackId: "X", beatTrackId: "X" })).toBe(true);
    expect(isFirstBeat({ before: { tracks }, landedTrackId: "X" })).toBe(false);
    expect(isFirstBeat({ before: { tracks }, landedTrackId: "K" })).toBe(true);
    expect(isFirstBeat({ before: { tracks }, landedTrackId: "K", beatTrackId: null })).toBe(true);
  });

  it("a second beat is silent: on the Beat track that already holds one, and on any other track", () => {
    const tracks = template();
    tracks[0] = t("B", "Beat", [wave]);
    expect(isFirstBeat({ before: { tracks }, landedTrackId: "B", beatTrackId: "B" })).toBe(false);
    expect(isFirstBeat({ before: { tracks }, landedTrackId: "L", beatTrackId: "B" })).toBe(false);
    // a Beat track holding only MIDI is not empty either
    const withMidi = template();
    withMidi[0] = t("B", "Beat", [midi]);
    withMidi[1] = t("L", "Lead vocal", [wave]);
    expect(isFirstBeat({ before: { tracks: withMidi }, landedTrackId: "B", beatTrackId: "B" })).toBe(false);
  });

  it("never over an open suggestion, never while recording", () => {
    const first = { before: { tracks: template() }, landedTrackId: "B", beatTrackId: "B" };
    expect(isFirstBeat(first)).toBe(true);
    expect(isFirstBeat({ ...first, promptOpen: true })).toBe(false);
    expect(isFirstBeat({ ...first, recording: true })).toBe(false);
  });

  it("a song is asked once: after its suggestion, not even the empty Beat track asks again", () => {
    // The first beat went on a track of its own; "Beat" is still empty.
    const tracks = [...template(), t("N", "drill.wav", [wave])];
    const onBeat = { before: { tracks }, landedTrackId: "B", beatTrackId: "B" };
    expect(isFirstBeat(onBeat)).toBe(true);                       // the rule alone would ask again
    expect(isFirstBeat({ ...onBeat, asked: true })).toBe(false);
    expect(isFirstBeat({ before: { tracks: template() }, landedTrackId: "new-1", asked: true })).toBe(false);
  });

  it("a take on the vocal lanes is not a beat: the first beat still asks on a track of its own", () => {
    const tracks = template();
    tracks[2] = t("T", "Lead vocal · Takes", [wave]);
    const dropped = { before: { tracks }, landedTrackId: "new-1", beatTrackId: "B" };
    expect(isFirstBeat(dropped)).toBe(false);                                  // told nothing about the lanes
    expect(isFirstBeat({ ...dropped, vocalTrackIds: ["L", "T"] })).toBe(true);
    expect(isFirstBeat({ ...dropped, vocalTrackIds: ["L", null, undefined] })).toBe(false);   // the take is on T
    // Audio on any other track is still a beat that came first.
    tracks[3] = t("A", "Ad-libs", [wave]);
    expect(isFirstBeat({ ...dropped, vocalTrackIds: ["L", "T"] })).toBe(false);
  });

  it("on the Beat track the floor is 1 s: a one-bar loop faster than 120 BPM is a beat there, and only there", () => {
    const bar140 = (60 / 140) * 4;   // 1.71 s
    const loop = { ...wave, id: "loop", length: bar140 } as Track["clips"][number];
    expect(MIN_BEAT_SECONDS_ON_BEAT_TRACK).toBe(1);
    expect(beatFloorSeconds({ id: "B", name: "Drums" }, "B")).toBe(1);
    expect(beatFloorSeconds({ id: "X", name: "Beat" }, null)).toBe(1);
    expect(beatFloorSeconds({ id: "X", name: "Drums" }, "B")).toBe(MIN_BEAT_SECONDS);
    expect(beatFloorSeconds(undefined, "B")).toBe(MIN_BEAT_SECONDS);
    // Raising: on the Beat track it asks; on a new track or another lane it is a one-shot.
    expect(isFirstBeat({ before: { tracks: template() }, landedTrackId: "B", beatTrackId: "B", landedSeconds: bar140 })).toBe(true);
    expect(isFirstBeat({ before: { tracks: template() }, landedTrackId: "B", beatTrackId: "B", landedSeconds: 1 })).toBe(true);
    expect(isFirstBeat({ before: { tracks: template() }, landedTrackId: "B", beatTrackId: "B", landedSeconds: 0.99 })).toBe(false);
    expect(isFirstBeat({ before: { tracks: template() }, landedTrackId: "new-1", beatTrackId: "B", landedSeconds: bar140 })).toBe(false);
    expect(isFirstBeat({ before: { tracks: template() }, landedTrackId: "A", beatTrackId: "B", landedSeconds: bar140 })).toBe(false);
    // Counting as "a beat before": the same loop already on the Beat track makes a later import a later beat;
    const onBeat = template();
    onBeat[0] = t("B", "Beat", [loop]);
    expect(isFirstBeat({ before: { tracks: onBeat }, landedTrackId: "new-1", beatTrackId: "B", landedSeconds: 8 })).toBe(false);
    // on any other track it is still a one-shot, and the real beat still asks.
    const elsewhere = [...template(), t("N", "loop.wav", [loop])];
    expect(isFirstBeat({ before: { tracks: elsewhere }, landedTrackId: "new-1", beatTrackId: "B", landedSeconds: 8 })).toBe(true);
  });

  it("a one-shot is not a beat: it raises nothing, and it does not make the real beat a later one", () => {
    const shot = { ...wave, id: "k", length: 0.4 } as Track["clips"][number];
    const atTheLine = { ...wave, id: "b", length: MIN_BEAT_SECONDS } as Track["clips"][number];
    const empty = { before: { tracks: template() }, landedTrackId: "new-1", beatTrackId: "B" };
    expect(isFirstBeat({ ...empty, landedSeconds: 0.4 })).toBe(false);
    expect(isFirstBeat({ ...empty, landedSeconds: MIN_BEAT_SECONDS - 0.01 })).toBe(false);
    expect(isFirstBeat({ ...empty, landedSeconds: MIN_BEAT_SECONDS })).toBe(true);
    expect(isFirstBeat({ ...empty, landedSeconds: null })).toBe(true);        // length unknown: ask
    // Also on the empty Beat track.
    expect(isFirstBeat({ before: { tracks: template() }, landedTrackId: "B", beatTrackId: "B", landedSeconds: 0.4 })).toBe(false);
    // A kick dragged in first, then the beat on a new track.
    const withShot = [...template(), t("N", "kick.wav", [shot])];
    expect(isFirstBeat({ before: { tracks: withShot }, landedTrackId: "new-2", beatTrackId: "B", landedSeconds: 180 })).toBe(true);
    const withLoop = [...template(), t("N", "loop.wav", [atTheLine])];
    expect(isFirstBeat({ before: { tracks: withLoop }, landedTrackId: "new-2", beatTrackId: "B", landedSeconds: 180 })).toBe(false);
  });
});

// ── against the mock engine: real batches, real undo ────────────────────────────────────

const run = (command: string, args: Record<string, unknown> = {}) => mockExecute<CommandResult>({ command, args });
const snap = () => mockSnapshot<Snapshot>();

interface Song { beatId: string; leadId: string; takesId: string; clipId: string; io: AcceptIO; calls: Call[]; ids: { leadTrackId: string; takesTrackId: string } }

/** The recording template with the fixture beat on Beat, and an io that keeps its snapshot
 *  fresh after every command, as the page's does. */
async function song(refuse?: (call: Call) => string | null): Promise<Song> {
  const tpl = (await run("new_project", { template: "vocal" })).data as { backingTrackId: string; vocalTrackId: string; takesTrackId: string };
  const clip = (await run("import_clip", { file: "/mock/beats/night-drive.wav", trackId: tpl.backingTrackId, startSeconds: 0 })).data as { clipId: string };
  let current = await snap();
  const calls: Call[] = [];
  const io: AcceptIO = {
    run: async (command, args = {}) => {
      calls.push({ command, args });
      const refused = refuse?.({ command, args });
      const result = refused ? { ok: false, command, error: refused } : await run(command, args);
      current = await snap();
      return result;
    },
    snapshot: () => current,
  };
  return { beatId: tpl.backingTrackId, leadId: tpl.vocalTrackId, takesId: tpl.takesTrackId, clipId: clip.clipId, io, calls,
    ids: { leadTrackId: tpl.vocalTrackId, takesTrackId: tpl.takesTrackId } };
}

const KEY_LABELS = ["C", "C#/Db", "D", "D#/Eb", "E", "F", "F#/Gb", "G", "G#/Ab", "A", "A#/Bb", "B"];
const SCALES = ["Chromatic", "Major", "Minor"];
/** What the AutoTune on `trackId` is set to, as words. */
async function tunerOn(trackId: string): Promise<string> {
  const tuner = (await snap()).tracks.find((t) => t.id === trackId)!.plugins!.find((p) => p.type === "moshAutoTune")!;
  const value = (i: number) => tuner.params.find((p) => p.index === i)!.value;
  return `${KEY_LABELS[Math.round(value(0) * 11)]} ${SCALES[Math.round(value(1) * 2)]}`;
}
const hasClip = async (clipId: string) => (await snap()).tracks.some((t) => t.clips.some((c) => c.id === clipId));
const F_MINOR: BeatKey = { tonic: "F", mode: "minor" };
/** Freeze a track for real (the mock, like the engine, only freezes a track that holds a clip). */
async function freeze(trackId: string): Promise<void> {
  expect((await run("add_test_tone_clip", { trackId, start: 0, seconds: 2 })).ok).toBe(true);
  expect((await run("freeze_track", { trackId })).ok).toBe(true);
  expect((await snap()).tracks.find((t) => t.id === trackId)!.frozen).toBe(true);
}

describe("tunerLanes / tunedTrackHolding (the recording template)", () => {
  beforeEach(() => { __resetMockForTests(); });

  it("Lead and Takes carry the tuner; a frozen lane is skipped by name; a lane without one is not a lane", async () => {
    const s = await song();
    let lanes = tunerLanes(await snap(), s.ids);
    expect(lanes.skipped).toEqual([]);
    expect(lanes.lanes.map((l) => l.trackId)).toEqual([s.leadId, s.takesId]);
    for (const lane of lanes.lanes) {
      const tuner = (await snap()).tracks.find((t) => t.id === lane.trackId)!.plugins!.find((p) => p.type === "moshAutoTune")!;
      expect(lane.tunerIndex).toBe(tuner.index);
      expect(typeof lane.key).toBe("number");
      expect(typeof lane.scale).toBe("number");
    }
    // the same track named twice is one lane; Beat (no tuner) and a missing id are none
    expect(tunerLanes(await snap(), { leadTrackId: s.leadId, takesTrackId: s.leadId }).lanes).toHaveLength(1);
    expect(tunerLanes(await snap(), { leadTrackId: s.beatId, takesTrackId: null })).toEqual({ lanes: [], skipped: [] });
    expect(tunerLanes(await snap(), { leadTrackId: "gone", takesTrackId: null })).toEqual({ lanes: [], skipped: [] });
    expect(tunerLanes(null, s.ids)).toEqual({ lanes: [], skipped: [] });

    await freeze(s.leadId);
    lanes = tunerLanes(await snap(), s.ids);
    expect(lanes.lanes.map((l) => l.trackId)).toEqual([s.takesId]);
    expect(lanes.skipped).toEqual(["Lead vocal"]);
  });

  it("tunedTrackHolding names the tuned lane a beat was dropped on, and nothing for the Beat track", async () => {
    const s = await song();
    expect(tunedTrackHolding(await snap(), s.clipId)).toBeNull();
    const onLead = (await run("import_clip", { file: "/mock/beats/night-drive.wav", trackId: s.leadId, startSeconds: 0 })).data as { clipId: string };
    expect(tunedTrackHolding(await snap(), onLead.clipId)).toBe("Lead vocal");
    expect(tunedTrackHolding(await snap(), "gone")).toBeNull();
    expect(tunedTrackHolding(await snap(), null)).toBeNull();
    expect(tunedTrackHolding(null, s.clipId)).toBeNull();
  });
});

describe("acceptSuggestion", () => {
  beforeEach(() => { __resetMockForTests(); });

  it("tempo and tuner go in one named batch, set_key after it; one undo takes both back and the key stays; a second removes the beat", async () => {
    const s = await song();
    const leadBefore = await tunerOn(s.leadId);
    expect(leadBefore).not.toBe("F Minor");
    const r = await acceptSuggestion(s.io, { bpm: 88, key: F_MINOR, ids: s.ids });
    expect(r).toEqual({ ok: true, error: null, tempoSet: true, tuned: ["Lead vocal", "Lead vocal · Takes"], skipped: [], keySet: true });

    const names = s.calls.map((c) => c.command);
    expect(names[0]).toBe("batch_begin");
    expect(s.calls[0].args).toEqual({ name: BEAT_BATCH_NAME });
    expect(names[1]).toBe("set_tempo");
    expect(s.calls[1].args).toEqual({ bpm: 88 });
    expect(names.slice(-2)).toEqual(["batch_end", "set_key"]);
    expect(s.calls.at(-1)!.args).toEqual({ tonic: "F", mode: "minor" });
    const middle = names.slice(2, -2);
    expect(middle.length).toBeGreaterThan(0);
    expect(new Set(middle)).toEqual(new Set(["set_plugin_param"]));
    expect(names.filter((n) => n === "batch_begin")).toHaveLength(1);
    expect(names).not.toContain("set_transport");                  // no loop change from here

    let now = await snap();
    expect(now.session.tempo).toBe(88);
    expect(now.session.key).toEqual({ tonic: "F", mode: "minor", explicit: true });
    expect(await tunerOn(s.leadId)).toBe("F Minor");
    expect(await tunerOn(s.takesId)).toBe("F Minor");

    await run("undo");
    now = await snap();
    expect(now.session.tempo).toBe(120);
    expect(await tunerOn(s.leadId)).toBe(leadBefore);
    expect(await tunerOn(s.takesId)).toBe(leadBefore);
    expect(now.session.key).toEqual({ tonic: "F", mode: "minor", explicit: true });   // a preference: it stays
    expect(await hasClip(s.clipId)).toBe(true);

    await run("undo");
    expect(await hasClip(s.clipId)).toBe(false);

    await run("redo"); await run("redo");
    expect((await snap()).session.tempo).toBe(88);
    expect(await tunerOn(s.leadId)).toBe("F Minor");
  });

  it("preview then Use: the tempo is already its own step, so Accept holds only the tuner and tempo and tuner are two undos apart", async () => {
    const s = await song();
    const leadBefore = await tunerOn(s.leadId);
    // "Hear it with the click" (StartChecklist togglePreview): a plain set_tempo
    expect((await s.io.run("set_tempo", { bpm: 88 }))?.ok).toBe(true);
    s.calls.length = 0;

    const r = await acceptSuggestion(s.io, { bpm: 88, key: F_MINOR, ids: s.ids });
    expect(r).toMatchObject({ ok: true, tempoSet: false, tuned: ["Lead vocal", "Lead vocal · Takes"], keySet: true });
    const names = s.calls.map((c) => c.command);
    expect(names).not.toContain("set_tempo");
    expect(names[0]).toBe("batch_begin");
    expect(names.slice(-2)).toEqual(["batch_end", "set_key"]);

    await run("undo");                                   // first: the tuner only
    expect(await tunerOn(s.leadId)).toBe(leadBefore);
    expect(await tunerOn(s.takesId)).toBe(leadBefore);
    expect((await snap()).session.tempo).toBe(88);       // the previewed tempo is still there
    await run("undo");                                   // second: the preview's tempo
    expect((await snap()).session.tempo).toBe(120);
    expect(await hasClip(s.clipId)).toBe(true);
    await run("undo");                                   // third: the beat
    expect(await hasClip(s.clipId)).toBe(false);
    expect((await snap()).session.key).toEqual({ tonic: "F", mode: "minor", explicit: true });
  });

  it("nothing to change opens NO batch (only set_key), so the next undo still takes back the edit before it", async () => {
    const s = await song();
    await acceptSuggestion(s.io, { bpm: 88, key: F_MINOR, ids: s.ids });
    s.calls.length = 0;
    const again = await acceptSuggestion(s.io, { bpm: 88.004, key: F_MINOR, ids: s.ids });   // rounds to the session's 88
    expect(again).toEqual({ ok: true, error: null, tempoSet: false, tuned: [], skipped: [], keySet: true });
    expect(s.calls).toEqual([{ command: "set_key", args: { tonic: "F", mode: "minor" } }]);
    // …and no key chosen at the same tempo runs nothing at all
    s.calls.length = 0;
    expect(await acceptSuggestion(s.io, { bpm: 88, key: null, ids: s.ids })).toMatchObject({ ok: true, tempoSet: false, keySet: false });
    expect(s.calls).toEqual([]);
    // the undo after it reaches the first Accept's batch, not an empty step
    await run("undo");
    expect((await snap()).session.tempo).toBe(120);
  });

  it("No key: tempo only, in a batch of one; no tuner write, no set_key", async () => {
    const s = await song();
    const leadBefore = await tunerOn(s.leadId);
    const r = await acceptSuggestion(s.io, { bpm: 140, key: null, ids: s.ids });
    expect(r).toEqual({ ok: true, error: null, tempoSet: true, tuned: [], skipped: [], keySet: false });
    expect(s.calls.map((c) => c.command)).toEqual(["batch_begin", "set_tempo", "batch_end"]);
    expect(await tunerOn(s.leadId)).toBe(leadBefore);
    expect((await snap()).session.key.explicit).toBe(false);
  });

  it("only the tuner parameters that differ are written", async () => {
    const s = await song();
    const lead = tunerLanes(await snap(), s.ids).lanes[0];
    // put the Lead on F already (Key only); its Scale and the whole Takes lane still differ
    await run("set_plugin_param", { trackId: s.leadId, index: lead.tunerIndex, paramIndex: 0, value: 5 / 11 });
    await s.io.run("get_snapshot");
    s.calls.length = 0;
    await acceptSuggestion(s.io, { bpm: 120, key: F_MINOR, ids: s.ids });
    const writes = s.calls.filter((c) => c.command === "set_plugin_param").map((c) => `${c.args!.trackId === s.leadId ? "lead" : "takes"}:${c.args!.paramIndex}`);
    expect(writes).not.toContain("lead:0");
    expect(writes).toContain("lead:1");
    expect(writes).toContain("takes:0");
    expect(s.calls.map((c) => c.command)).not.toContain("set_tempo");     // 120 is the session's tempo
    expect(await tunerOn(s.leadId)).toBe("F Minor");
    expect(await tunerOn(s.takesId)).toBe("F Minor");
  });

  it("a frozen lane is left alone and named, and the rest still lands", async () => {
    const s = await song();
    const leadBefore = await tunerOn(s.leadId);
    await freeze(s.leadId);
    await s.io.run("get_snapshot");
    s.calls.length = 0;
    const r = await acceptSuggestion(s.io, { bpm: 88, key: F_MINOR, ids: s.ids });
    expect(r).toEqual({ ok: true, error: null, tempoSet: true, tuned: ["Lead vocal · Takes"], skipped: ["Lead vocal"], keySet: true });
    expect(s.calls.some((c) => c.command === "set_plugin_param" && c.args!.trackId === s.leadId)).toBe(false);
    expect(await tunerOn(s.leadId)).toBe(leadBefore);
    expect(await tunerOn(s.takesId)).toBe("F Minor");
    expect((await snap()).session.tempo).toBe(88);
  });

  it("a song with no tuner anywhere: tempo in the batch, then set_key", async () => {
    const s = await song();
    const r = await acceptSuggestion(s.io, { bpm: 88, key: F_MINOR, ids: { leadTrackId: s.beatId, takesTrackId: null } });
    expect(r).toMatchObject({ ok: true, tempoSet: true, tuned: [], keySet: true });
    expect(s.calls.map((c) => c.command)).toEqual(["batch_begin", "set_tempo", "batch_end", "set_key"]);
  });

  it("a refusal after something landed ends the batch and undoes it: the tempo comes back, no set_key", async () => {
    let params = 0;
    const s = await song((call) => (call.command === "set_plugin_param" && ++params === 2 ? "plugin not found" : null));
    const leadBefore = await tunerOn(s.leadId);
    const r = await acceptSuggestion(s.io, { bpm: 88, key: F_MINOR, ids: s.ids });
    expect(r).toEqual({ ok: false, error: "plugin not found", tempoSet: false, tuned: [], skipped: [], keySet: false });
    expect(s.calls.map((c) => c.command).slice(-2)).toEqual(["batch_end", "undo"]);
    expect(s.calls.map((c) => c.command)).not.toContain("set_key");
    const now = await snap();
    expect(now.session.tempo).toBe(120);
    expect(await tunerOn(s.leadId)).toBe(leadBefore);
    expect(now.session.key.explicit).toBe(false);
    expect(await hasClip(s.clipId)).toBe(true);          // the undo took the batch, not the import
  });

  it("a refusal before anything landed ends the batch and does NOT undo (that would take the beat away)", async () => {
    const s = await song((call) => (call.command === "set_tempo" ? "tempo is locked" : null));
    const r = await acceptSuggestion(s.io, { bpm: 88, key: F_MINOR, ids: s.ids });
    expect(r).toMatchObject({ ok: false, error: "tempo is locked", tempoSet: false, keySet: false });
    expect(s.calls.map((c) => c.command)).toEqual(["batch_begin", "set_tempo", "batch_end"]);
  });

  it("batch_begin refused (Moshi mid-transaction): the engine's words, and nothing else runs", async () => {
    const s = await song((call) => (call.command === "batch_begin" ? "a batch is already open" : null));
    const r = await acceptSuggestion(s.io, { bpm: 88, key: F_MINOR, ids: s.ids });
    expect(r).toMatchObject({ ok: false, error: "a batch is already open", tempoSet: false, keySet: false });
    expect(s.calls.map((c) => c.command)).toEqual(["batch_begin"]);
    expect((await snap()).session.tempo).toBe(120);
  });

  it("set_key refused: the batch stays (it landed) and the result says which half did not", async () => {
    const s = await song((call) => (call.command === "set_key" ? "tonic must be one of the voice.js NOTE_PC names (C..B incl. enharmonics)" : null));
    const r = await acceptSuggestion(s.io, { bpm: 88, key: F_MINOR, ids: s.ids });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("tonic must be"), tempoSet: true, keySet: false });
    expect(r.tuned).toEqual(["Lead vocal", "Lead vocal · Takes"]);
    expect(s.calls.map((c) => c.command)).not.toContain("undo");
    expect((await snap()).session.tempo).toBe(88);
  });

  it("a tempo that is not a number runs no command", async () => {
    const s = await song();
    for (const bpm of [Number.NaN, 0, -5, Number.POSITIVE_INFINITY]) {
      expect(await acceptSuggestion(s.io, { bpm, key: F_MINOR, ids: s.ids })).toMatchObject({ ok: false, error: "Type a tempo first." });
    }
    expect(s.calls).toEqual([]);
  });

  it("the tempo is clamped and rounded as the card shows it", async () => {
    const s = await song();
    await acceptSuggestion(s.io, { bpm: 139.874, key: null, ids: s.ids });
    expect(s.calls.find((c) => c.command === "set_tempo")!.args).toEqual({ bpm: 139.87 });
    s.calls.length = 0;
    await acceptSuggestion(s.io, { bpm: 300, key: null, ids: s.ids });
    expect(s.calls.find((c) => c.command === "set_tempo")!.args).toEqual({ bpm: 240 });
  });
});
