import type { Clip, Track } from "../types";
import { acceptsAudioDrop } from "./fileDrop";

// Which track rows a clip may be dragged onto in the V3 arrangement (2026-12-01).
//
// The engine's move_clip moves any clip to any track it is told to; what makes sense is
// decided here, before the command is sent. An audio clip goes on a track that would take
// a dropped audio file (the same rule as fileDrop.ts); a MIDI clip goes on a track that
// plays notes. A frozen track and a track another person holds take nothing.

type RowTrack = Pick<Track, "id" | "name" | "type" | "clips" | "plugins" | "isInstrument" | "isGroup" | "isReturn" | "frozen" | "active">;

export const AUDIO_ON_MIDI_REFUSAL = "Audio clips go on audio tracks.";
export const MIDI_ON_AUDIO_REFUSAL = "MIDI clips go on MIDI or instrument tracks.";
export const FROZEN_ROW_REFUSAL = "That track is frozen. Unfreeze it, then move the clip.";
export const LOCKED_ROW_REFUSAL = "Someone else is working on that track.";
export const NO_CLIPS_ROW_REFUSAL = "That track does not hold clips.";

/** Whether this track plays MIDI notes: a MIDI or drum track, one that hosts an instrument,
 *  or one that already holds MIDI. Never one that holds audio. */
function acceptsMidiClip(track: RowTrack): boolean {
  if (track.clips.some((c) => c.type === "wave")) return false;
  return track.type === "midi" || track.type === "drum" || !!track.isInstrument
    || !!track.plugins?.some((p) => p.isInstrument) || track.clips.some((c) => c.type === "midi");
}

/** Why this clip cannot be dropped on this row, in plain words, or null when it can. */
export function clipRowRefusal(clipType: Clip["type"], track: RowTrack | null | undefined, lockedByOther = false): string | null {
  if (!track || track.isGroup || track.isReturn || track.active === false) return NO_CLIPS_ROW_REFUSAL;
  if (lockedByOther) return LOCKED_ROW_REFUSAL;
  if (track.frozen) return FROZEN_ROW_REFUSAL;
  if (clipType === "midi") return acceptsMidiClip(track) ? null : MIDI_ON_AUDIO_REFUSAL;
  return acceptsAudioDrop(track, false) ? null : AUDIO_ON_MIDI_REFUSAL;
}

/** Where a dragged clip would land right now: on another row (`ok`), on a row that will
 *  not take it (`refused`, with the reason), or on its own row / no row (null: an ordinary
 *  move in time). */
export type ClipRowHit =
  | { kind: "ok"; trackId: string }
  | { kind: "refused"; trackId: string; reason: string };

export function clipRowHit(input: {
  clipType: Clip["type"];
  fromTrackId: string;
  /** rowAt()'s answer for the pointer. */
  overTrackId: string | null;
  tracks: readonly RowTrack[];
  lockedTrackIds?: ReadonlySet<string>;
}): ClipRowHit | null {
  const { overTrackId } = input;
  if (!overTrackId || overTrackId === input.fromTrackId) return null;
  const track = input.tracks.find((t) => t.id === overTrackId);
  const reason = clipRowRefusal(input.clipType, track, input.lockedTrackIds?.has(overTrackId) ?? false);
  return reason ? { kind: "refused", trackId: overTrackId, reason } : { kind: "ok", trackId: overTrackId };
}
