import type { CommandResult } from "../types";

// The Start page's Beat step, React-free: getting a beat onto the Backing track at bar 1,
// proposing its tempo, and confirming it.
//
// Owner decision (2026-10-30): DETECT, THEN CONFIRM. detect_clip_analysis proposes (tempo
// and key; beatSuggest.ts); the singer confirms ("Use 88 BPM, F minor") or nudges (÷2 / ×2)
// or types; confirming sets the project tempo and key (acceptSuggestion) and the loop to
// the clip (loopBeat). Imports never warp (LOOPINFO is pre-seeded on import since
// 89d6090a), so the tempo moves the GRID under the beat, never the beat itself.

export type Exec = (command: string, args?: Record<string, unknown>) => Promise<CommandResult | null>;

export const MIN_BPM = 40;
export const MAX_BPM = 240;
/** Below this detect_clip_bpm confidence the card asks instead of telling. A guess until
 *  the owner's START-beat row runs real beats through it. */
export const BPM_SURE = 0.3;
/** Drops are sent as base64 over the synchronous bridge, which freezes the UI while a big
 *  file travels. Above this the page points at "Choose a file…" (an import by path). */
export const DROP_CAP_BYTES = 64 * 1024 * 1024;

export const AUDIO_EXTENSIONS = [".wav", ".aif", ".aiff", ".flac", ".mp3", ".ogg"] as const;
export const AUDIO_FILTERS = AUDIO_EXTENSIONS.map((e) => `*${e}`).join(";");

/** To 0.01 BPM: a detected tempo that did not snap to a whole number (139.87) keeps its
 *  precision, because 0.1 BPM still drifts about a tenth of a beat over a 4-minute beat.
 *  set_tempo stores the double as given. */
export function clampBpm(bpm: number): number {
  if (!Number.isFinite(bpm)) return 120;
  return Math.min(MAX_BPM, Math.max(MIN_BPM, Math.round(bpm * 100) / 100));
}

/** "late night 88bpm.wav" → 88. Only plausible tempos count. */
export function bpmFromName(name: string): number | null {
  const m = /(\d{2,3})\s?bpm/i.exec(name);
  if (!m) return null;
  const bpm = Number(m[1]);
  return bpm >= MIN_BPM && bpm <= MAX_BPM ? bpm : null;
}

export interface Detected { bpm: number; confidence: number }

export interface TempoProposal {
  bpm: number;
  source: "name" | "detected" | "session";
  /** False when the card should ask ("Not sure, sounds like 44 BPM?"). */
  sure: boolean;
}

const near = (a: number, b: number, tol = 2) => Math.abs(a - b) <= tol;

/** The tempo the card proposes. A BPM in the file name wins when detection agrees with it
 *  or is an octave off (detect_clip_bpm only searches 70..180, so a 60 or 200 BPM beat
 *  comes back doubled or halved); otherwise detection; otherwise the session tempo. */
export function proposeTempo(detected: Detected | null, fileName: string, sessionTempo: number): TempoProposal {
  const nameBpm = bpmFromName(fileName);
  if (nameBpm !== null && (!detected || near(detected.bpm, nameBpm)
    || near(detected.bpm, nameBpm * 2) || near(detected.bpm, nameBpm / 2))) {
    return { bpm: nameBpm, source: "name", sure: true };
  }
  if (detected && detected.bpm > 0) {
    return { bpm: clampBpm(detected.bpm), source: "detected", sure: detected.confidence >= BPM_SURE };
  }
  return { bpm: clampBpm(sessionTempo || 120), source: "session", sure: false };
}

export const halveBpm = (bpm: number) => clampBpm(bpm / 2);
export const doubleBpm = (bpm: number) => clampBpm(bpm * 2);
/** What the card shows: whole numbers stay whole, otherwise up to two decimals (139.5,
 *  139.87), so the text the form parses back is the tempo that was detected. */
export const formatBpm = (bpm: number) => (Number.isInteger(bpm) ? String(bpm) : String(Math.round(bpm * 100) / 100));

export function looksLikeAudioName(name: string): boolean {
  const n = name.toLowerCase();
  return AUDIO_EXTENSIONS.some((e) => n.endsWith(e));
}

export type BeatSource =
  | { kind: "path"; file: string }
  | { kind: "data"; name: string; dataBase64: string };

const BACKING_MISSING = "The Backing track went missing, so the beat wasn't added. Start the song again.";

export interface ImportedBeat {
  ok: boolean;
  clipId: string | null;
  error: string | null;
}

/** Put a beat on the Backing track at bar 1, REPLACING the beat this flow put there before.
 *
 *  Order matters: the new file is imported and checked FIRST, and only then is the previous
 *  beat removed. A corrupt or unsupported file (refused by the engine after the extension
 *  check passed) therefore leaves the singer's old beat exactly where it was.
 *
 *  The engine refuses a trackId that does not resolve ("no track: <id>", strict since
 *  2026-12-01), which is reported in the singer's words. The result also names the track
 *  it used, so a beat that somehow landed anywhere but Backing is undone and reported,
 *  never left on the vocal. */
export async function importBeat(exec: Exec, source: BeatSource, backingTrackId: string,
  previousClipId: string | null): Promise<ImportedBeat> {
  const result = source.kind === "path"
    ? await exec("import_clip", { file: source.file, trackId: backingTrackId, startSeconds: 0 })
    : await exec("import_clip_data", { name: source.name, dataBase64: source.dataBase64, trackId: backingTrackId, start: 0 });
  if (!result?.ok) {
    if ((result?.error ?? "").startsWith("no track")) return { ok: false, clipId: null, error: BACKING_MISSING };
    return { ok: false, clipId: null, error: result?.error ?? "The beat couldn't be added" };
  }
  const data = result.data as { clipId?: unknown; trackId?: unknown } | undefined;
  const clipId = typeof data?.clipId === "string" ? data.clipId : null;
  const landedOn = typeof data?.trackId === "string" ? data.trackId : null;
  if (landedOn !== null && landedOn !== backingTrackId) {
    await exec("undo", {});
    return { ok: false, clipId: null, error: BACKING_MISSING };
  }
  if (!clipId) return { ok: false, clipId: null, error: "The engine didn't name the new clip" };
  if (previousClipId && previousClipId !== clipId) {
    const removed = await exec("remove_clip", { clipId: previousClipId });
    if (!removed?.ok && removed?.error !== "no clip") {
      return { ok: true, clipId, error: `The new beat is in, but the old one is still there: ${removed?.error ?? "remove_clip failed"}` };
    }
  }
  return { ok: true, clipId, error: null };
}

/** Loop the beat end to end (machine state: not an undo step). Null, or the engine's words. */
export async function loopBeat(exec: Exec, clip: { start: number; length: number }): Promise<string | null> {
  const loop = await exec("set_transport", { loop: true, loopStart: clip.start, loopEnd: clip.start + clip.length });
  return loop?.ok ? null : loop?.error ?? "Couldn't loop the beat";
}
