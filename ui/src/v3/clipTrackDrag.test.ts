import { describe, it, expect } from "vitest";
import {
  AUDIO_ON_MIDI_REFUSAL, FROZEN_ROW_REFUSAL, LOCKED_ROW_REFUSAL, MIDI_ON_AUDIO_REFUSAL, NO_CLIPS_ROW_REFUSAL,
  clipRowHit, clipRowRefusal,
} from "./clipTrackDrag";
import type { Clip, Track } from "../types";

const clip = (type: Clip["type"]): Clip => ({ id: `c-${type}`, name: type, type, start: 0, length: 1, offset: 0 } as Clip);
const track = (over: Partial<Track>): Track => ({ id: "t", name: "T", type: "audio", clips: [], plugins: [], ...over } as Track);

const audio = track({ id: "audio", clips: [clip("wave")] });
const emptyAudio = track({ id: "empty" });
const midi = track({ id: "midi", type: "midi" });
const drum = track({ id: "drum", type: "drum" });
const instrument = track({ id: "inst", plugins: [{ isInstrument: true }] as Track["plugins"] });
const audioHoldingMidi = track({ id: "mixed", clips: [clip("midi")] });

describe("clipRowRefusal — which row takes which clip", () => {
  it("an audio clip goes on an audio track, empty or not", () => {
    expect(clipRowRefusal("wave", audio)).toBeNull();
    expect(clipRowRefusal("wave", emptyAudio)).toBeNull();
  });

  it("an audio clip is refused on a MIDI, drum or instrument row, and on one holding MIDI", () => {
    for (const t of [midi, drum, instrument, audioHoldingMidi])
      expect(clipRowRefusal("wave", t)).toBe(AUDIO_ON_MIDI_REFUSAL);
  });

  it("a MIDI clip goes on a MIDI, drum or instrument row, or one already holding MIDI", () => {
    for (const t of [midi, drum, instrument, audioHoldingMidi])
      expect(clipRowRefusal("midi", t)).toBeNull();
  });

  it("a MIDI clip is refused on a track holding audio and on a plain empty audio track", () => {
    expect(clipRowRefusal("midi", audio)).toBe(MIDI_ON_AUDIO_REFUSAL);
    expect(clipRowRefusal("midi", emptyAudio)).toBe(MIDI_ON_AUDIO_REFUSAL);
  });

  it("a frozen row takes nothing", () => {
    expect(clipRowRefusal("wave", track({ frozen: true }))).toBe(FROZEN_ROW_REFUSAL);
    expect(clipRowRefusal("midi", track({ type: "midi", frozen: true }))).toBe(FROZEN_ROW_REFUSAL);
  });

  it("a row another person holds takes nothing", () => {
    expect(clipRowRefusal("wave", audio, true)).toBe(LOCKED_ROW_REFUSAL);
    expect(clipRowRefusal("midi", midi, true)).toBe(LOCKED_ROW_REFUSAL);
  });

  it("a group, a return, an inactive track and a missing track hold no clips", () => {
    for (const t of [track({ isGroup: true }), track({ isReturn: true }), track({ active: false }), undefined, null])
      expect(clipRowRefusal("wave", t)).toBe(NO_CLIPS_ROW_REFUSAL);
  });
});

describe("clipRowHit — where a dragged clip would land", () => {
  const tracks = [audio, emptyAudio, midi];

  it("is null on the clip's own row and on no row (an ordinary move in time)", () => {
    expect(clipRowHit({ clipType: "wave", fromTrackId: "audio", overTrackId: "audio", tracks })).toBeNull();
    expect(clipRowHit({ clipType: "wave", fromTrackId: "audio", overTrackId: null, tracks })).toBeNull();
  });

  it("is ok on another row that takes the clip", () => {
    expect(clipRowHit({ clipType: "wave", fromTrackId: "audio", overTrackId: "empty", tracks }))
      .toEqual({ kind: "ok", trackId: "empty" });
  });

  it("is refused, with the reason, on a row that does not", () => {
    expect(clipRowHit({ clipType: "wave", fromTrackId: "audio", overTrackId: "midi", tracks }))
      .toEqual({ kind: "refused", trackId: "midi", reason: AUDIO_ON_MIDI_REFUSAL });
  });

  it("is refused on a row another person holds", () => {
    expect(clipRowHit({ clipType: "wave", fromTrackId: "audio", overTrackId: "empty", tracks, lockedTrackIds: new Set(["empty"]) }))
      .toEqual({ kind: "refused", trackId: "empty", reason: LOCKED_ROW_REFUSAL });
  });

  it("is refused on a row id that is not in the snapshot", () => {
    expect(clipRowHit({ clipType: "wave", fromTrackId: "audio", overTrackId: "gone", tracks }))
      .toEqual({ kind: "refused", trackId: "gone", reason: NO_CLIPS_ROW_REFUSAL });
  });
});
