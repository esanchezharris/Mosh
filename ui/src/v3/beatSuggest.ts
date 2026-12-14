import { NOTE_PC, TONICS, type Tonic } from "../musicalKey";
import type { CommandResult, SessionKey, Snapshot, Track } from "../types";
import { clampBpm, formatBpm, proposeTempo, type Detected, type Exec, type TempoProposal } from "./beatImport";
import { AUTOTUNE_KEYS, isBeatTrackName, trackById, type StartIds } from "./startFlow";
import { tunerKeyWrites, type TunerKeyWrite, type VoiceKey } from "./vocalSetup";

// The first beat's tempo and key, React-free: what the engine heard (detect_clip_analysis),
// what to propose from it, whether this import is the first beat at all, and the one Accept
// both the workspace pop-up and the checklist's Beat step run.
//
// Owner's words (2026-12-01): "we should auto-detect the key and tempo of the beat when a
// beat is dragged in ... and give a pop up window that asks if we want to accept the
// suggestions." The pop-up is for the FIRST beat only.
//
// Nothing here adds a command. Accept is set_tempo and AutoTune's Key/Scale inside one
// batch (one undo step), then set_key (a preference: not an undo step).

/** A key as set_key and detect_clip_analysis spell it: a sharp-side tonic, major or minor. */
export interface BeatKey { tonic: Tonic; mode: "major" | "minor" }

export interface DetectedKey extends BeatKey {
  /** Correlation with the key's profile, 0..1. */
  confidence: number;
  /** That correlation minus the best key that is not its relative. */
  margin: number;
}

/** At or above both, the card tells ("F minor") instead of asking ("sounds like F minor?").
 *  Guesses until the owner's START-key row runs real beats through the estimator. */
export const KEY_SURE = 0.6;
export const KEY_SURE_MARGIN = 0.05;
/** Below this margin the heard key is close to a coin toss between keys: the line still
 *  names the guess, but the form starts on "No key", so the primary button writes no key
 *  to AutoTune unless somebody picks one. A guess, like the two above. */
export const KEY_PREFILL_MARGIN = 0.02;

export interface BeatAnalysis {
  /** False when the command was refused or the bridge failed: nothing was heard at all. */
  ok: boolean;
  /** Null when no pulse was heard. */
  tempo: Detected | null;
  /** Null when no key was heard (unpitched drums). */
  key: DetectedKey | null;
  /** The engine's own words when `ok` is false. */
  error: string | null;
}

const pitchClassOf = (tonic: unknown): number | null =>
  (typeof tonic === "string" && Object.prototype.hasOwnProperty.call(NOTE_PC, tonic) ? NOTE_PC[tonic] : null);

function readKey(raw: unknown): DetectedKey | null {
  if (!raw || typeof raw !== "object") return null;
  const k = raw as { tonic?: unknown; mode?: unknown; confidence?: unknown; margin?: unknown };
  const pc = pitchClassOf(k.tonic);
  if (pc === null || (k.mode !== "major" && k.mode !== "minor")) return null;
  return {
    tonic: TONICS[pc], mode: k.mode,
    confidence: typeof k.confidence === "number" && Number.isFinite(k.confidence) ? k.confidence : 0,
    margin: typeof k.margin === "number" && Number.isFinite(k.margin) ? k.margin : 0,
  };
}

/** detect_clip_analysis, read-only: no undo step, no log line. Never throws. "No pulse" and
 *  "no key" are answers (`tempo` / `key` null with `ok` true), not failures. */
export async function analyseBeat(exec: Exec, clipId: string): Promise<BeatAnalysis> {
  let result: CommandResult | null;
  try {
    result = await exec("detect_clip_analysis", { clipId });
  } catch (error) {
    return { ok: false, tempo: null, key: null, error: error instanceof Error ? error.message : String(error) };
  }
  if (!result?.ok) return { ok: false, tempo: null, key: null, error: result?.error ?? "The beat couldn't be listened to" };
  const d = result.data as { bpm?: unknown; bpmConfidence?: unknown; key?: unknown } | undefined;
  const bpm = typeof d?.bpm === "number" && Number.isFinite(d.bpm) ? d.bpm : 0;
  const confidence = typeof d?.bpmConfidence === "number" && Number.isFinite(d.bpmConfidence) ? d.bpmConfidence : 0;
  return { ok: true, tempo: bpm > 0 ? { bpm, confidence } : null, key: readKey(d?.key), error: null };
}

// ── the key in a file name ───────────────────────────────────────────────────────────────

const NATURAL_PC: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
// A note letter, an optional accidental, at most one separator, then the mode. The token
// must start the name or follow something that is not a letter, digit or sharp, and no
// letter may follow it: "Amen", "Dmitri", "Emotional" and "Fminus" are words, not keys.
// The mode may be capitalised or all capitals ("Minor", "MAJ"); the bare "m" may not ("CM"
// is as often C major as C minor).
const KEY_TOKEN = /(?:^|[^A-Za-z0-9#♯])([A-Ga-g])([#b♯♭]?)([ _-]?)([Mm]inor|MINOR|[Mm]ajor|MAJOR|[Mm]in|MIN|[Mm]aj|MAJ|m)(?![A-Za-z])/g;

/** "drill Fmin 140bpm.wav" → F minor; "Abmaj", "C# minor", "F#m" likewise. Conservative on
 *  purpose (a wrong key is worse than none):
 *    - the bare "m" needs a capital note and no gap ("F#m", never "a m" or "am");
 *    - a lowercase note needs the mode written out ("f minor", "c_maj").
 *  It still reads "I Am.wav" as A minor, which is why proposeKey only lets a name CONFIRM
 *  what was heard and never lets it stand alone. */
export function keyFromName(name: string): BeatKey | null {
  for (const m of name.matchAll(KEY_TOKEN)) {
    const [, letter, accidental, gap, word] = m;
    const mode = word === "m" ? word : word.toLowerCase();
    const upper = letter === letter.toUpperCase();
    if (mode === "m" && (!upper || gap !== "")) continue;
    if (!upper && mode.length < 3) continue;
    const shift = accidental === "#" || accidental === "♯" ? 1 : accidental === "b" || accidental === "♭" ? 11 : 0;
    return { tonic: TONICS[(NATURAL_PC[letter.toUpperCase()] + shift) % 12], mode: mode.startsWith("maj") ? "major" : "minor" };
  }
  return null;
}

const sameKey = (a: BeatKey, b: BeatKey) => a.tonic === b.tonic && a.mode === b.mode;

/** The other key with the same seven notes: F minor ↔ G# (A♭) major. */
export function relativeKey(key: BeatKey): BeatKey {
  const pc = NOTE_PC[key.tonic];
  return key.mode === "minor"
    ? { tonic: TONICS[(pc + 3) % 12], mode: "major" }
    : { tonic: TONICS[(pc + 9) % 12], mode: "minor" };
}

export interface KeyProposal extends BeatKey {
  source: "name" | "detected";
  /** False when the card should ask ("Not sure, sounds like F minor?"). */
  sure: boolean;
  /** The heard key's margin, when the proposal is the heard key itself (source
   *  "detected"). Absent on a key the file name confirmed. */
  margin?: number;
}

/** A guess too weak to fill the form with: heard (not confirmed by the file name) with a
 *  margin under KEY_PREFILL_MARGIN. */
export const keyTooUnsureToFill = (key: KeyProposal): boolean =>
  key.source === "detected" && typeof key.margin === "number" && key.margin < KEY_PREFILL_MARGIN;

/** The key the card proposes, or null for "no key heard". A key in the file name wins only
 *  when detection agrees with it or heard its relative (the estimator's one common
 *  confusion, and the same notes to AutoTune); a name alone proposes nothing. */
export function proposeKey(detected: DetectedKey | null, fileName: string): KeyProposal | null {
  if (!detected) return null;
  const named = keyFromName(fileName);
  if (named && (sameKey(named, detected) || sameKey(named, relativeKey(detected)))) {
    return { ...named, source: "name", sure: true };
  }
  return {
    tonic: detected.tonic, mode: detected.mode, source: "detected",
    sure: detected.confidence >= KEY_SURE && detected.margin >= KEY_SURE_MARGIN,
    margin: detected.margin,
  };
}

export interface BeatProposal { tempo: TempoProposal; key: KeyProposal | null }

/** Both halves of the suggestion from one analysis. */
export function proposeBeat(analysis: BeatAnalysis, fileName: string, sessionTempo: number): BeatProposal {
  return { tempo: proposeTempo(analysis.tempo, fileName, sessionTempo), key: proposeKey(analysis.key, fileName) };
}

// ── words ────────────────────────────────────────────────────────────────────────────────

/** The AutoTune Key menu's label for a tonic ("G#" → "G#/Ab"). */
export const keyLabelOf = (tonic: Tonic): (typeof AUTOTUNE_KEYS)[number] => AUTOTUNE_KEYS[NOTE_PC[tonic]];

/** The form's two selects → a key, or null for "No key" (and for anything unreadable). */
export function keyOfChoice(keyLabel: string, scale: string): BeatKey | null {
  const pc = (AUTOTUNE_KEYS as readonly string[]).indexOf(keyLabel);
  if (pc < 0 || (scale !== "Major" && scale !== "Minor")) return null;
  return { tonic: TONICS[pc], mode: scale === "Major" ? "major" : "minor" };
}

/** "F minor", "G#/Ab major": the tonic as the Key menu shows it. */
export const formatKey = (key: BeatKey) => `${keyLabelOf(key.tonic)} ${key.mode}`;

/** The primary button, following the form: "Use 140 BPM, F minor", or "Use 140 BPM" with no key. */
export function acceptLabel(bpm: number, key: BeatKey | null): string {
  const tempo = `Use ${formatBpm(clampBpm(bpm))} BPM`;
  return key ? `${tempo}, ${formatKey(key)}` : tempo;
}

/** One run of the suggestion line; `strong` runs are the values (the tempo, the key). */
export type LineRun = string | { strong: string };

/** The line over the form. All sure: "Suggested: 140 BPM, F minor." Otherwise each half
 *  keeps its own wording: a tempo that was not sure asks ("Not sure. Sounds like 44 BPM?"),
 *  one that was not heard says so, and the key follows as its own sentence. */
export function suggestionLine(proposal: BeatProposal): LineRun[] {
  const { tempo, key } = proposal;
  const keyName = key ? { strong: formatKey(key) } : null;
  if (tempo.source !== "session" && tempo.sure) {
    const bpm = { strong: formatBpm(tempo.bpm) };
    if (keyName && key?.sure) return ["Suggested: ", bpm, " BPM, ", keyName, "."];
    return keyName
      ? ["Suggested: ", bpm, " BPM. Not sure about the key. Sounds like ", keyName, "?"]
      : ["Suggested: ", bpm, " BPM. Couldn't hear a key."];
  }
  const head: LineRun[] = tempo.source === "session"
    ? ["Couldn't hear the tempo. Type it; it's often in the file name."]
    : ["Not sure. Sounds like ", { strong: formatBpm(tempo.bpm) }, " BPM?"];
  if (!keyName) return [...head, " Couldn't hear a key."];
  return key?.sure ? [...head, " The key sounds like ", keyName, "."] : [...head, " The key might be ", keyName, "."];
}

/** The song's key as the Key and Scale menus spell it, when somebody CHOSE it
 *  (session.key.explicit); null while it is only the engine's A minor default, and for a
 *  mode the tuner has no scale for (dorian, pentatonic, …). */
export function sessionVoiceKey(key: SessionKey | null | undefined): { keyLabel: (typeof AUTOTUNE_KEYS)[number]; scale: "Major" | "Minor" } | null {
  if (!key || key.explicit !== true) return null;
  const pc = pitchClassOf(key.tonic);
  if (pc === null || (key.mode !== "major" && key.mode !== "minor")) return null;
  return { keyLabel: AUTOTUNE_KEYS[pc], scale: key.mode === "major" ? "Major" : "Minor" };
}

// ── is this the first beat? ──────────────────────────────────────────────────────────────

type BeforeTrack = Pick<Track, "id" | "name" | "clips">;

/** Anything shorter is a one-shot (a kick, a snare, a vocal chop), not a beat: it has no
 *  tempo or key worth proposing, and it must not use up the song's one suggestion. One bar
 *  at 120 BPM is 2 s. A guess, like the "sure" thresholds above. */
export const MIN_BEAT_SECONDS = 2;
/** On the Beat track the floor is lower: what is put there is meant as the beat, and a
 *  one-bar loop faster than 120 BPM is under 2 s (140 BPM: 1.71 s). One bar at 240 BPM. */
export const MIN_BEAT_SECONDS_ON_BEAT_TRACK = 1;

/** The shortest clip that counts as a beat on this track. */
export function beatFloorSeconds(track: { id: string; name: string } | null | undefined, beatTrackId?: string | null): number {
  const onBeatTrack = !!track && (track.id === beatTrackId || isBeatTrackName(track.name));
  return onBeatTrack ? MIN_BEAT_SECONDS_ON_BEAT_TRACK : MIN_BEAT_SECONDS;
}

export interface FirstBeatInput {
  /** The song as it was BEFORE this import (the snapshot the importer held). */
  before: { tracks: readonly BeforeTrack[] } | null | undefined;
  /** The track the clip landed on (the import's own answer). */
  landedTrackId: string | null | undefined;
  /** How long the clip that landed is, in seconds, when known. */
  landedSeconds?: number | null;
  /** The checklist's Beat track, when it knows one (resolveIds().backingTrackId). */
  beatTrackId?: string | null;
  /** The vocal lanes (the Lead, its Takes lane, Ad-libs): what sits on them is singing. */
  vocalTrackIds?: readonly (string | null | undefined)[];
  /** This song has already had its suggestion, for a beat that is still in it. */
  asked?: boolean;
  /** A suggestion is already on screen. */
  promptOpen?: boolean;
  /** A take is being recorded. */
  recording?: boolean;
}

/** Whether an import should raise the tempo-and-key suggestion (owner rule, 2026-12-02:
 *  the first beat only). It does when the song held no beat before it, OR it landed on the
 *  Beat track and the Beat track was empty before. "A beat" is an audio clip of
 *  MIN_BEAT_SECONDS or more (MIN_BEAT_SECONDS_ON_BEAT_TRACK on the Beat track) that is not
 *  on a vocal lane: a scratch take recorded first, or a one-shot dragged in first, does not
 *  make the real beat a "later" one.
 *  Never for a one-shot, never twice in one song (`asked`), never over an open suggestion,
 *  never while recording. */
export function isFirstBeat(input: FirstBeatInput): boolean {
  if (input.promptOpen || input.recording || input.asked) return false;
  const tracks = input.before?.tracks ?? [];
  // A track this drop made is not in `before`, and is not the Beat track.
  const landed = input.landedTrackId ? tracks.find((t) => t.id === input.landedTrackId) : undefined;
  if (typeof input.landedSeconds === "number" && input.landedSeconds < beatFloorSeconds(landed, input.beatTrackId)) return false;
  const vocal = new Set(input.vocalTrackIds ?? []);
  const holdsBeat = (t: BeforeTrack) => {
    const floor = beatFloorSeconds(t, input.beatTrackId);
    return t.clips.some((c) => c.type === "wave" && !(c.length < floor));
  };
  if (!tracks.some((t) => !vocal.has(t.id) && holdsBeat(t))) return true;
  if (!landed) return false;
  const isBeatTrack = landed.id === input.beatTrackId || isBeatTrackName(landed.name);
  return isBeatTrack && landed.clips.length === 0;
}

// ── the tuner lanes ──────────────────────────────────────────────────────────────────────

export interface TunerLane {
  trackId: string;
  name: string;
  /** The AutoTune stage's index in the track's chain. */
  tunerIndex: number;
  /** Its Key and Scale now, normalised as the snapshot carries them. */
  key: number | undefined;
  scale: number | undefined;
}

const tunerOf = (track: Track | undefined) => track?.plugins?.find((p) => p.type === "moshAutoTune");

/** The lanes Accept writes the key to: the Lead and its Takes lane, where they carry Mosh
 *  AutoTune. A FROZEN lane is left out and named in `skipped` (the engine refuses
 *  set_plugin_param on a frozen track, which would otherwise fail the whole Accept and take
 *  the tempo back with it), so the pop-up can say so. */
export function tunerLanes(snapshot: Snapshot | null | undefined, ids: Pick<StartIds, "leadTrackId" | "takesTrackId">): { lanes: TunerLane[]; skipped: string[] } {
  const lanes: TunerLane[] = [];
  const skipped: string[] = [];
  for (const id of new Set([ids.leadTrackId, ids.takesTrackId])) {
    const track = trackById(snapshot, id);
    const tuner = tunerOf(track);
    if (!track || !tuner) continue;
    if (track.frozen) { skipped.push(track.name); continue; }
    lanes.push({
      trackId: track.id, name: track.name, tunerIndex: tuner.index,
      key: tuner.params.find((p) => p.index === 0)?.value,
      scale: tuner.params.find((p) => p.index === 1)?.value,
    });
  }
  return { lanes, skipped };
}

/** The name of the track holding `clipId` when that track carries AutoTune, else null: the
 *  beat was dropped on a tuned vocal lane and would be heard through the tuner. */
export function tunedTrackHolding(snapshot: Snapshot | null | undefined, clipId: string | null | undefined): string | null {
  if (!clipId) return null;
  const track = snapshot?.tracks.find((t) => t.clips.some((c) => c.id === clipId));
  return track && tunerOf(track) ? track.name : null;
}

// ── Accept ───────────────────────────────────────────────────────────────────────────────

export interface AcceptIO {
  /** One edit; must resolve to the engine's own result (null when the bridge threw). */
  run: (command: string, args?: Record<string, unknown>) => Promise<CommandResult | null>;
  snapshot: () => Snapshot | null;
}

export interface AcceptResult {
  ok: boolean;
  /** The engine's own words, verbatim, when something was refused. */
  error: string | null;
  /** set_tempo landed (and is still in place). */
  tempoSet: boolean;
  /** Names of the lanes whose AutoTune Key/Scale changed. */
  tuned: string[];
  /** Names of the frozen lanes left alone. */
  skipped: string[];
  /** set_key landed. */
  keySet: boolean;
}

export const BEAT_BATCH_NAME = "Beat tempo and key";

const voiceKeyOf = (key: BeatKey): VoiceKey => ({ keyLabel: keyLabelOf(key.tonic), scale: key.mode === "major" ? "Major" : "Minor" });

/** "Use 140 BPM, F minor". Effective writes only:
 *    - set_tempo when the tempo differs from the session's (both rounded as clampBpm rounds);
 *    - AutoTune Key / Scale on each unfrozen tuner lane, only the parameters that differ.
 *  When there is at least one, they go inside ONE batch_begin … batch_end, so one ⌘Z takes
 *  tempo and tuner back together. With none, no batch is opened at all: a batch is a lazy
 *  transaction, and an empty one would make the next ⌘Z revert the EDIT BEFORE it.
 *  Then set_key when a key was chosen: a preference, not an undo step, so it stays.
 *
 *  (After the checklist's "Hear it with the click" the tempo is already set as its own undo
 *  step; Accept then holds only the tuner, and tempo and tuner are two ⌘Z apart.)
 *
 *  Failure rule, as switchVocalPreset: a refusal inside the batch ends it and undoes it only
 *  when something in it had landed. */
export async function acceptSuggestion(io: AcceptIO, opts: {
  bpm: number;
  /** Null for "No key": tempo only. */
  key: BeatKey | null;
  ids: Pick<StartIds, "leadTrackId" | "takesTrackId">;
}): Promise<AcceptResult> {
  const result: AcceptResult = { ok: false, error: null, tempoSet: false, tuned: [], skipped: [], keySet: false };
  if (!Number.isFinite(opts.bpm) || opts.bpm <= 0) return { ...result, error: "Type a tempo first." };
  const bpm = clampBpm(opts.bpm);
  const snapshot = io.snapshot();
  const sessionTempo = snapshot?.session.tempo;
  const tempoDiffers = typeof sessionTempo !== "number" || clampBpm(sessionTempo) !== bpm;

  const tuner: { lane: TunerLane; writes: TunerKeyWrite[] }[] = [];
  if (opts.key) {
    const { lanes, skipped } = tunerLanes(snapshot, opts.ids);
    result.skipped = skipped;
    const voiceKey = voiceKeyOf(opts.key);
    for (const lane of lanes) {
      const writes = tunerKeyWrites(voiceKey, { key: lane.key, scale: lane.scale });
      if (writes.length > 0) tuner.push({ lane, writes });
    }
  }

  if (tempoDiffers || tuner.length > 0) {
    const begun = await io.run("batch_begin", { name: BEAT_BATCH_NAME });
    if (!begun?.ok) return { ...result, error: begun?.error ?? "The change couldn't be started. Try again in a moment." };
    let landed = false;
    const fail = async (error: string): Promise<AcceptResult> => {
      await io.run("batch_end", {});
      if (landed) await io.run("undo", {});
      return { ...result, tempoSet: false, tuned: [], error };
    };
    if (tempoDiffers) {
      const tempo = await io.run("set_tempo", { bpm });
      if (!tempo?.ok) return fail(tempo?.error ?? "Couldn't set the tempo");
      landed = true;
      result.tempoSet = true;
    }
    for (const { lane, writes } of tuner) {
      for (const { paramIndex, value } of writes) {
        const set = await io.run("set_plugin_param", { trackId: lane.trackId, index: lane.tunerIndex, paramIndex, value });
        if (!set?.ok) return fail(set?.error ?? "Couldn't set the key");
        landed = true;
      }
      result.tuned.push(lane.name);
    }
    const ended = await io.run("batch_end", {});
    if (!ended?.ok) return { ...result, error: ended?.error ?? "Couldn't finish the change" };
  }

  if (opts.key) {
    const keyed = await io.run("set_key", { tonic: opts.key.tonic, mode: opts.key.mode });
    if (!keyed?.ok) return { ...result, error: keyed?.error ?? "Couldn't set the key" };
    result.keySet = true;
  }
  return { ...result, ok: true };
}
