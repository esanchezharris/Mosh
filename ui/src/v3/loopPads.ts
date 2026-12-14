import type { LoopState, Track } from "../types";
import type { LoopAction } from "./loopPolicy";

// The six loop pads, shared by the Booth view and the quick record strip (QuickRecord.tsx)
// so both send the same commands from the same policy (loopPolicy.ts). `label` is the
// Booth's wording; `quickLabel` is the strip's. The strip says "Review" for loop_hear, as
// the Booth does: V3 track headers already use HEAR for input monitoring.

export const PADS = [
  { action: "record", command: "loop_record", testId: "v3-loop-record", label: "Put Me In", quickLabel: "Record", primary: true },
  { action: "keep", command: "loop_keep", testId: "v3-loop-keep", label: "Keep", quickLabel: "Keep", primary: true },
  { action: "again", command: "loop_again", testId: "v3-loop-again", label: "Again", quickLabel: "Again", primary: false },
  { action: "hear", command: "loop_hear", testId: "v3-loop-hear", label: "Review", quickLabel: "Review", primary: false },
  { action: "play_all", command: "loop_play_all", testId: "v3-loop-play-all", label: "Play All", quickLabel: "Play all", primary: false },
  { action: "stop", command: "loop_stop", testId: "v3-loop-stop", label: "Stop", quickLabel: "Stop", primary: false },
] as const satisfies readonly {
  action: LoopAction; command: string; testId: string; label: string; quickLabel: string; primary: boolean;
}[];

export type LoopPad = (typeof PADS)[number];

/** A track the loop may use as the Lead — the audio track a voice lands on. Never a drum,
 *  MIDI or instrument track (the sampler/synth would silence a kept vocal), never a group,
 *  return, or the loop's own Takes lane. `isInstrument` is checked at the TRACK level too:
 *  an instrument track can carry no plugin rows at all (the dev mock's Bass is one). */
export function isLeadCandidate(t: Track, loop: LoopState | null | undefined): boolean {
  return !t.isGroup && !t.isReturn && t.id !== loop?.takesTrackId
    && t.type !== "drum" && t.type !== "midi"
    && !t.clips.some((c) => c.type === "midi")
    && !t.isInstrument
    && !(t.plugins ?? []).some((p) => p.isInstrument);
}

/** The selected track if it can be the Lead, else an armed candidate, else the first. */
export function pickLeadTrack(tracks: readonly Track[], selectedTrackId: string | null | undefined,
  loop: LoopState | null | undefined): Track | undefined {
  const candidates = tracks.filter((t) => isLeadCandidate(t, loop));
  return candidates.find((t) => t.id === selectedTrackId)
    ?? candidates.find((t) => t.armed)
    ?? candidates[0];
}
