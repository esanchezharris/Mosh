import type { AudioSelection, CommandResult, OutputRoute, Snapshot, Track } from "../types";
import { acceptsTrackPreset } from "./MixInspector";
import { presetTitle, trackPresetLabel, type TrackPresetEntry } from "./TrackPresetMenu";

// The Booth's first-run defaults for a singer: one vocal chain, and no live mic into
// laptop speakers. Kept free of React so the rules are testable on their own.
//
// The Booth's setup button and the Start page run the SAME recipe (setupVocalLoop), so a
// friend who starts from either place ends up with the same Lead, Takes, chain and
// monitoring.

/** The track-chain preset a fresh Booth setup starts with (list_presets names file stems). */
export const DEFAULT_VOCAL_CHAIN = "mosh-clean-lead-v0";

/** The tuned alternative the Start page offers one tap away (Mosh AutoTune first). */
export const TUNED_VOCAL_CHAIN = "mosh-tuned-lead-v0";

/** True when the output is a loudspeaker the mic will hear ("MacBook Pro Speakers",
 *  "iMac Speakers", older macOS's "Built-in Output"). Live monitoring there feeds back. */
export function looksLikeSpeakers(outputDevice: string | null | undefined): boolean {
  const name = (outputDevice ?? "").trim();
  return /speakers?\b/i.test(name) || /^built-in output$/i.test(name);
}

/** Where the open output plays, for the speaker guard and every "plug in headphones"
 *  warning. The engine's own answer wins when it names one (it reads the hardware: a
 *  television is "speakers" whatever it is called). When it says "unknown" the device's name
 *  is the tiebreak, so "MacBook Pro Speakers" still reads as speakers; an engine that sends
 *  no route at all is read by name both ways. */
export function outputRouteOf(audio: Pick<Partial<AudioSelection>, "outputRoute" | "outputDevice"> | null | undefined): OutputRoute {
  const route = audio?.outputRoute;
  if (route === "speakers" || route === "headphones") return route;
  if (looksLikeSpeakers(audio?.outputDevice)) return "speakers";
  if (route === undefined && /headphone/i.test(audio?.outputDevice ?? "")) return "headphones";
  return "unknown";
}

/** Which of the loop's two tracks get the default chain: both, so what you hear while
 *  singing (through Takes) matches what a kept pass plays back with (on Lead). Never
 *  when the Lead already carries effects -- that is the producer's own chain, and a
 *  default must not sit on top of it -- and never on a track that already has any. */
export function defaultChainTargets(tracks: readonly Track[], leadId: string, takesId: string): Track[] {
  const lead = tracks.find((t) => t.id === leadId);
  if (!lead || (lead.plugins ?? []).length > 0) return [];
  const takes = tracks.find((t) => t.id === takesId);
  return [lead, takes].filter((t): t is Track =>
    t !== undefined && acceptsTrackPreset(t) && (t.plugins ?? []).length === 0);
}

/** How the recipe talks to the engine. `run` is for edits (the Booth's wrapper also shows
 *  each result's detail); `query` is for reads that must not touch that status line;
 *  `setMonitor` is the caller's own monitoring change, so the Booth keeps its
 *  pending-until-the-take-ends display. */
export interface VocalSetupIO {
  run: (command: string, args?: Record<string, unknown>) => Promise<CommandResult | null>;
  query: (command: string, args?: Record<string, unknown>) => Promise<CommandResult | null>;
  snapshot: () => Snapshot | null;
  setMonitor: (takesTrackId: string, mode: "off" | "automatic") => Promise<boolean>;
  /** The recipe turned Hear myself off because of the speakers: the speaker guard takes
   *  that mute over, so plugging headphones in brings it back. */
  speakerMuted?: (takesTrackId: string) => void;
}

/** The track-chain presets this Mac lists (bundled first, then the user's own). A failed
 *  listing reads as "none": the caller's setup still stands without a chain. */
export async function listTrackPresets(io: Pick<VocalSetupIO, "query">): Promise<TrackPresetEntry[]> {
  try {
    const listed = await io.query("list_presets", { plugin: "track-chain" });
    return (listed?.data as { presets?: TrackPresetEntry[] } | undefined)?.presets ?? [];
  } catch {
    return [];
  }
}

/** The track-chain preset file for `name` (a file stem), or undefined when this build does
 *  not ship it. */
export async function findPresetFile(io: Pick<VocalSetupIO, "query">, name: string): Promise<string | undefined> {
  return (await listTrackPresets(io)).find((p) => p.name === name)?.file;
}

/** The preset this Mac uses for `role` in a new song (set_default_track_preset), when one
 *  is set and its file still reads. */
export function defaultPresetFor(presets: readonly TrackPresetEntry[], role: "lead" | "adlibs"): TrackPresetEntry | undefined {
  return presets.find((p) => p.valid !== false && (p.defaultFor ?? []).includes(role));
}

/** The default vocal chain for a fresh setup: this Mac's Lead vocal default when one is set
 *  (the same one New Recording Song uses), else the bundled Clean Lead. A default the
 *  engine refuses falls back to the bundled chain, as the template does. Each preset
 *  application is its own undo step (apply_track_preset), so ⌘Z peels it off without
 *  touching the setup itself.
 *  Returns a line for the status note, or null when nothing was added. */
export async function addDefaultChain(io: VocalSetupIO, leadId: string, takesId: string,
  fallback: Snapshot): Promise<string | null> {
  const tracks = (io.snapshot() ?? fallback).tracks;
  const targets = defaultChainTargets(tracks, leadId, takesId);
  if (targets.length === 0) return null;
  const presets = await listTrackPresets(io);
  const bundled = presets.find((p) => p.name === DEFAULT_VOCAL_CHAIN && p.source !== "user");
  const own = defaultPresetFor(presets, "lead");
  const applyAll = async (file: string): Promise<{ target: Track; error: string } | null> => {
    for (const target of targets) {
      const applied = await io.run("apply_track_preset", { trackId: target.id, file });
      if (!applied?.ok) return { target, error: applied?.error ?? "apply_track_preset failed" };
    }
    return null;
  };
  // The singer's own default, refused: said in the line that comes back, never swallowed
  // (the template reports the same case as "bundled-fallback").
  let ownRefused: string | null = null;
  if (own && own.file !== bundled?.file) {
    const refused = await applyAll(own.file);
    if (!refused) return `Added your default vocal chain, ${presetTitle(own)}; change it in Mix`;
    ownRefused = `Your default ${presetTitle(own)} couldn't be added (${refused.error})`;
    // Refused on the first lane: nothing of it is on either, so the bundled chain goes on
    // clean. Refused later: applying a preset replaces the one already there (the Lead
    // then holds two undo steps: each preset application is its own).
  }
  if (!bundled) return ownRefused ? `${ownRefused}.` : null;   // a build without the bundled chain: the setup still stands
  const refused = await applyAll(bundled.file);
  if (refused) return `${ownRefused ? `${ownRefused}. ` : ""}Vocal chain not added to ${refused.target.name}: ${refused.error}`;
  if (ownRefused) return `${ownRefused}, so ${trackPresetLabel(DEFAULT_VOCAL_CHAIN)} went on instead; change it in Mix`;
  return `Added the ${trackPresetLabel(DEFAULT_VOCAL_CHAIN)} vocal chain; change it in Mix`;
}

export interface VocalLoopSetup {
  /** loop_setup's own answer (null when the bridge threw). */
  setup: CommandResult | null;
  leadId: string;
  takesId: string | null;
  /** loop_setup's `armed` (the Takes lane took the input). False when the mic is denied or
   *  no input device opened; undefined from an engine that does not report it. */
  armed: boolean | undefined;
  /** Lines for the status note, in order. */
  notes: string[];
}

/** loop_setup on `leadId`, then the first-run defaults: Hear myself off when the Mac is on
 *  its speakers, and the default chain on Lead and Takes. Three kinds of command, each its
 *  own undo step, so a producer can peel back exactly what they don't want. */
export async function setupVocalLoop(io: VocalSetupIO, leadId: string, fallback: Snapshot): Promise<VocalLoopSetup> {
  const setup = await io.run("loop_setup", { trackId: leadId });
  const data = setup?.data as { takesTrackId?: unknown; armed?: unknown } | undefined;
  const takesId = typeof data?.takesTrackId === "string" && data.takesTrackId ? data.takesTrackId : null;
  const armed = typeof data?.armed === "boolean" ? data.armed : undefined;
  const notes: string[] = [];
  if (!setup?.ok || !takesId) return { setup, leadId, takesId, armed, notes };
  if (outputRouteOf((io.snapshot() ?? fallback).audio) === "speakers"
    && await io.setMonitor(takesId, "off")) {
    io.speakerMuted?.(takesId);
    notes.push("Hear myself is off: plug in headphones first");
  }
  const chain = await addDefaultChain(io, leadId, takesId, fallback);
  if (chain) notes.push(chain);
  const mirror = await mirrorLeadChain(io, leadId, takesId, fallback);
  if (mirror) notes.push(mirror);
  return { setup, leadId, takesId, armed, notes };
}

/** The one preset a track's stages are tagged with, whatever its id (a bundled chain or
 *  one of the user's own), or null when it carries none or more than one. */
export function presetOf(track: Track | undefined): { id: string; name: string } | null {
  const tags = (track?.plugins ?? []).map((p) => p.preset).filter((t): t is NonNullable<typeof t> => !!t?.id);
  const ids = new Set(tags.map((t) => t.id));
  return ids.size === 1 ? { id: tags[0]!.id, name: tags[0]!.name } : null;
}

/** The library file of the preset whose id is `presetId`. list_presets names each entry's
 *  id; an engine that does not is asked by file stem for the two bundled chains. */
export async function findPresetFileById(io: Pick<VocalSetupIO, "query">, presetId: string): Promise<string | undefined> {
  const presets = await listTrackPresets(io);
  const byId = presets.find((p) => p.id === presetId && p.valid !== false);
  if (byId) return byId.file;
  const stem = presetId === "mosh.tuned-lead" ? TUNED_VOCAL_CHAIN : presetId === "mosh.clean-lead" ? DEFAULT_VOCAL_CHAIN : null;
  return stem ? presets.find((p) => p.name === stem)?.file : undefined;
}

/** AutoTune's tuning, as its parameter indices: Key, Scale, Detune. Where the voice is tuned
 *  to belongs to the song, so a preset never changes it on a tuner already there, and a
 *  mirrored lane gets all three from the Lead. Afterwards the engine keeps Detune equal on
 *  the pair (set_plugin_param on one lane writes the other, and a new AutoTune starts at the
 *  other lane's; not in a multiplayer session or over automation, 2026-12-16), and the Beat step
 *  writes the song's key to both; any other knob turned in Mix is that track's alone. A
 *  Detune apart (a song from before the link) is not "out of step" for the checklist:
 *  sameVoice compares presets. */
const TUNER_TUNING_PARAMS = [0, 1, 9] as const;

/** A Lead that already carries a preset (the recording template's Tuned Lead, or this
 *  Mac's own default) and a Takes lane with nothing on it: give Takes the same chain, found
 *  by the preset's id, with the same AutoTune Key, Scale and Detune. The mic is heard through Takes
 *  while recording and a kept pass plays back through the Lead, so without this the
 *  rapper's live voice loses its tuning the moment the phone remote is set up. Never
 *  touches a Takes lane that already has effects, unless `replace` asks for the Lead's
 *  preset to take the place of the one there (the checklist's "Fix it").
 *
 *  ONE undo step. When the Lead carries AutoTune the apply can be followed by a Key, a
 *  Scale and a Detune write, so they all go inside batch_begin/batch_end; the batch is opened only
 *  once the preset's file has been found, and not at all when no key write can follow.
 *  Failure rule as switchVocalPreset: a refusal ends the batch and undoes it only when
 *  something in it had landed. Inside a batch somebody else opened, the commands simply
 *  join that step.
 *  Returns a line for the status note, or null when there is nothing to say. */
export async function mirrorLeadChain(io: VocalSetupIO, leadId: string, takesId: string,
  fallback: Snapshot, opts: { replace?: boolean } = {}): Promise<string | null> {
  const tracks = (io.snapshot() ?? fallback).tracks;
  const lead = tracks.find((t) => t.id === leadId);
  const takes = tracks.find((t) => t.id === takesId);
  const preset = presetOf(lead);
  if (!lead || !takes || !preset || !acceptsTrackPreset(takes)) return null;
  if (!opts.replace && (takes.plugins ?? []).length > 0) return null;
  const tunerKey = (track: Track | undefined) => {
    const tuner = track?.plugins?.find((p) => p.type === "moshAutoTune");
    const value = (index: number) => tuner?.params.find((p) => p.index === index)?.value;
    return tuner ? { tuner, tuning: TUNER_TUNING_PARAMS.map((paramIndex) => ({ paramIndex, value: value(paramIndex) })) } : null;
  };
  const leadKey = tunerKey(lead);
  // Already in step (the same one preset, as many stages, the same tuning): nothing to do,
  // so no command and no batch. (A batch that ends up holding nothing, because the apply
  // was refused or changed nothing, is no undo step: natively it is lazy, and the mock
  // drops an empty one at batch_end.)
  const takesKeyNow = tunerKey(takes);
  if (opts.replace && presetOf(takes)?.id === preset.id
    && (takes.plugins ?? []).length === (lead.plugins ?? []).length
    && JSON.stringify(takesKeyNow?.tuning) === JSON.stringify(leadKey?.tuning)) return null;
  const file = await findPresetFileById(io, preset.id);
  // The preset was deleted while the Lead still carries it: say the way out. Saving the
  // Lead's chain under the same name puts the file back under the id its stages carry.
  if (!file) {
    return opts.replace
      ? `${preset.name} is no longer in your presets, so ${takes.name} kept its own sound. `
        + `Save the Lead's chain again as "${preset.name}" (Preset, in Mix), then press Fix it.`
      : null;
  }

  const batched = !!leadKey && !!(await io.run("batch_begin", { name: "Vocal chain" }))?.ok;
  let landed = false;
  const fail = async (error: string) => {
    if (batched) {
      await io.run("batch_end", {});
      if (landed) await io.run("undo", {});
    }
    return `Vocal chain not added to ${takes.name}: ${error}`;
  };

  const applied = await io.run("apply_track_preset", { trackId: takesId, file });
  if (!applied?.ok) return fail(applied?.error ?? "apply_track_preset failed");
  landed = (applied.data as { changed?: unknown } | undefined)?.changed !== false;

  const takesKey = tunerKey(io.snapshot()?.tracks.find((t) => t.id === takesId));
  if (leadKey && takesKey) {
    for (const { paramIndex, value } of leadKey.tuning) {
      const now = takesKey.tuning.find((t) => t.paramIndex === paramIndex)?.value;
      if (typeof value === "number" && value !== now) {
        const set = await io.run("set_plugin_param", { trackId: takesId, index: takesKey.tuner.index, paramIndex, value });
        // Unbatched (no batch could be opened) a refused key write leaves the chain on, as
        // it always did; batched, the whole step is taken back so Takes is not half-keyed.
        if (!set?.ok && batched) return fail(set?.error ?? "Couldn't set the key");
        if (set?.ok) landed = true;
      }
    }
  }
  if (batched) {
    const ended = await io.run("batch_end", {});
    if (!ended?.ok) return `Vocal chain not added to ${takes.name}: ${ended?.error ?? "the change couldn't be finished"}`;
  }
  return null;
}

/** One monitoring change through `exec`, honest about its outcome: true when it applied or
 *  is pending until the take ends. For callers without the Booth's pending display. */
export async function setInputMonitor(
  exec: (command: string, args?: Record<string, unknown>) => Promise<CommandResult | null>,
  takesTrackId: string, mode: "off" | "automatic" | "on",
): Promise<{ ok: boolean; deferred: boolean; reason: string | null }> {
  const result = await exec("set_input_monitor", { trackId: takesTrackId, mode });
  const data = result?.ok ? result.data as { applied?: unknown; deferred?: unknown; queued?: unknown; reason?: unknown } | undefined : undefined;
  if (data?.deferred === true) return { ok: true, deferred: true, reason: null };
  // No input feeds the track yet: the engine keeps the mode, shows it in the snapshot, and
  // writes it on the input before that input is armed. For the caller it has landed.
  if (data?.queued === true) return { ok: true, deferred: false, reason: null };
  if (data?.applied === false) {
    return { ok: false, deferred: false, reason: typeof data.reason === "string" && data.reason ? data.reason : "the engine did not apply it" };
  }
  return { ok: !!result?.ok, deferred: false, reason: result?.ok ? null : (result?.error ?? "set_input_monitor failed") };
}

// ── Switching the voice: Clean Lead ↔ Tuned Lead (the Start page's one-tap choice) ──────

/** Indices of every stage a preset put on `track` (a bundled chain or one of the user's
 *  own: a track carries one preset at a time), highest first, so removing them one by one
 *  never shifts an index still to be removed. */
export function vocalPresetStageIndices(track: Track | undefined): number[] {
  return (track?.plugins ?? [])
    .filter((p) => !!p.preset?.id)
    .map((p) => p.index)
    .sort((a, b) => b - a);
}

export interface VoiceKey {
  /** An AutoTune Key label ("C", "C#/Db", …). */
  keyLabel: string;
  /** "Chromatic" keeps it loose: no key written anywhere. */
  scale: "Chromatic" | "Major" | "Minor";
}

const AUTOTUNE_KEY_LABELS = ["C", "C#/Db", "D", "D#/Eb", "E", "F", "F#/Gb", "G", "G#/Ab", "A", "A#/Bb", "B"];
const AUTOTUNE_SCALE_LABELS = ["Chromatic", "Major", "Minor"];

const norm = (index: number, count: number) => (count < 2 ? 0 : Math.min(count - 1, Math.max(0, index)) / (count - 1));
const choiceOf = (value: number, count: number) => Math.round(Math.min(1, Math.max(0, value)) * (count - 1));

/** Mosh AutoTune's two key parameters (MoshAutoTunePlugin.cpp): 0 is Key, 1 is Scale. */
export interface TunerKeyWrite { paramIndex: 0 | 1; value: number }

/** The set_plugin_param writes that put `key` on an AutoTune: Key, then Scale. Given the
 *  stage's `current` values (normalised, as the snapshot carries them), only the ones that
 *  would change the choice; a parameter whose current value is not given is always written. */
export function tunerKeyWrites(key: VoiceKey, current?: { key?: number; scale?: number }): TunerKeyWrite[] {
  const keyIdx = AUTOTUNE_KEY_LABELS.indexOf(key.keyLabel);
  const scaleIdx = AUTOTUNE_SCALE_LABELS.indexOf(key.scale);
  const writes: TunerKeyWrite[] = [];
  const keyValue = norm(keyIdx, 12);
  const scaleValue = norm(scaleIdx, 3);
  if (typeof current?.key !== "number" || choiceOf(current.key, 12) !== choiceOf(keyValue, 12)) writes.push({ paramIndex: 0, value: keyValue });
  if (typeof current?.scale !== "number" || choiceOf(current.scale, 3) !== choiceOf(scaleValue, 3)) writes.push({ paramIndex: 1, value: scaleValue });
  return writes;
}

/** Write `key` onto the AutoTune at `tunerIndex` of `laneId`, stopping at the first refusal.
 *  Opens no undo step of its own: the caller's batch is the step. `wrote` counts the writes
 *  that landed, so a caller knows whether its batch holds anything to undo. */
export async function writeTunerKey(run: VocalSetupIO["run"], laneId: string, tunerIndex: number, key: VoiceKey,
  current?: { key?: number; scale?: number }): Promise<{ ok: boolean; error: string | null; wrote: number }> {
  let wrote = 0;
  for (const { paramIndex, value } of tunerKeyWrites(key, current)) {
    const set = await run("set_plugin_param", { trackId: laneId, index: tunerIndex, paramIndex, value });
    if (!set?.ok) return { ok: false, error: set?.error ?? "Couldn't set the key", wrote };
    wrote += 1;
  }
  return { ok: true, error: null, wrote };
}

/** Replace whatever preset Lead and Takes carry (a bundled chain, or one of the user's own)
 *  with `to`, as ONE undo step
 *  (just the Lead when the phone remote's Takes lane does not exist yet):
 *  inside batch_begin/batch_end, every preset stage on each lane is removed
 *  (highest index first: this also clears a stacked or half-lost chain), the chosen preset
 *  is applied, and for Tuned Lead the AutoTune Key and Scale are set. Going Tuned, nothing
 *  is removed first: apply_track_preset replaces the old stages itself and keeps the lane's
 *  AutoTune with its key (2026-12-14).
 *
 *  Failure rule: an ok:false inside the batch ends it and undoes it ONLY when something in
 *  it actually landed. A legacy batch is a lazy transaction, so undoing an empty one would
 *  revert the singer's PREVIOUS edit instead (the rule beats.ts dropChords follows).
 *
 *  `io.run` must refresh the snapshot after each ok command: the AutoTune stage's index is
 *  read back after it is applied. */
export async function switchVocalPreset(io: VocalSetupIO, opts: {
  leadId: string;
  takesId?: string | null;
  to: "clean" | "tuned";
  key?: VoiceKey;
}): Promise<{ ok: boolean; error: string | null }> {
  const stem = opts.to === "tuned" ? TUNED_VOCAL_CHAIN : DEFAULT_VOCAL_CHAIN;
  const file = await findPresetFile(io, stem);
  if (!file) return { ok: false, error: `This build doesn't include ${trackPresetLabel(stem)}.` };

  const begun = await io.run("batch_begin", { name: opts.to === "tuned" ? "Tuned Lead" : "Clean Lead" });
  if (!begun?.ok) return { ok: false, error: "Moshi is in the middle of something. Try again in a moment." };

  let landed = false;
  const fail = async (error: string) => {
    await io.run("batch_end", {});
    if (landed) await io.run("undo", {});
    return { ok: false, error };
  };

  const lanes = [opts.leadId, ...(opts.takesId && opts.takesId !== opts.leadId ? [opts.takesId] : [])];
  for (const laneId of lanes) {
    const lane = io.snapshot()?.tracks.find((t) => t.id === laneId);
    if (!lane) return fail("The vocal track went missing. Start the song again.");
    // Going Tuned, nothing is removed first: apply_track_preset replaces every other preset
    // stage itself (one preset per track) and KEEPS the lane's AutoTune, so its Key and
    // Scale stay, the preset's other settings land on it in place, and no second tuner is
    // added (2026-12-14). A keyed Tuned Lead switched to Tuned again is then a no-op.
    const removals = opts.to === "tuned" ? [] : vocalPresetStageIndices(lane);
    for (const index of removals) {
      const removed = await io.run("remove_plugin", { trackId: laneId, index });
      if (!removed?.ok) return fail(removed?.error ?? "Couldn't remove the old vocal chain");
      landed = true;
    }
    const applied = await io.run("apply_track_preset", { trackId: laneId, file });
    if (!applied?.ok) return fail(applied?.error ?? "Couldn't add the vocal chain");
    // A no-op apply (changed:false) put nothing in the batch to undo.
    if ((applied.data as { changed?: unknown } | undefined)?.changed !== false) landed = true;

    if (opts.to === "tuned") {
      // Tuned Lead without its AutoTune is not Tuned Lead (a build or project that drops the
      // type): refuse and roll back rather than announce a voice the singer won't hear.
      const tuner = io.snapshot()?.tracks.find((t) => t.id === laneId)?.plugins?.find((p) => p.type === "moshAutoTune");
      if (!tuner) return fail("The tuner didn't load. Try again.");
      if (!opts.key || opts.key.scale === "Chromatic") continue;
      // Only the values that differ are written (set_plugin_param has no same-value guard:
      // every write is an undo action), so a keyed Tuned Lead re-applied writes nothing.
      const keyed = await writeTunerKey(io.run, laneId, tuner.index, opts.key, {
        key: tuner.params?.find((p) => p.index === 0)?.value,
        scale: tuner.params?.find((p) => p.index === 1)?.value,
      });
      if (keyed.wrote > 0) landed = true;
      if (!keyed.ok) return fail(keyed.error ?? "Couldn't set the key");
    }
  }

  const ended = await io.run("batch_end", {});
  if (!ended?.ok) return { ok: false, error: ended?.error ?? "Couldn't finish switching the voice" };
  return { ok: true, error: null };
}

/** Write `key` onto the AutoTune of the Lead and of its Takes lane, whatever preset put it
 *  there, as ONE undo step, and only the parameters that differ. With nothing to write no
 *  batch is opened (a batch is a lazy transaction: an empty one would make the next ⌘Z
 *  revert the edit before it). A frozen lane is left alone and named in `skipped`.
 *  Failure rule as switchVocalPreset: a refusal ends the batch and undoes it only when
 *  something in it had landed. */
export async function setVoiceKey(io: Pick<VocalSetupIO, "run" | "snapshot">, opts: {
  leadId: string;
  takesId?: string | null;
  key: VoiceKey;
}): Promise<{ ok: boolean; error: string | null; wrote: number; skipped: string[] }> {
  const tracks = io.snapshot()?.tracks ?? [];
  const skipped: string[] = [];
  const plan: { trackId: string; index: number; writes: TunerKeyWrite[] }[] = [];
  for (const id of new Set([opts.leadId, ...(opts.takesId ? [opts.takesId] : [])])) {
    const track = tracks.find((t) => t.id === id);
    const tuner = track?.plugins?.find((p) => p.type === "moshAutoTune");
    if (!track || !tuner) continue;
    if (track.frozen) { skipped.push(track.name); continue; }
    const writes = tunerKeyWrites(opts.key, {
      key: tuner.params.find((p) => p.index === 0)?.value,
      scale: tuner.params.find((p) => p.index === 1)?.value,
    });
    if (writes.length > 0) plan.push({ trackId: track.id, index: tuner.index, writes });
  }
  if (plan.length === 0) return { ok: true, error: null, wrote: 0, skipped };

  const begun = await io.run("batch_begin", { name: "Vocal key" });
  if (!begun?.ok) return { ok: false, error: begun?.error ?? "The change couldn't be started. Try again in a moment.", wrote: 0, skipped };
  let wrote = 0;
  for (const lane of plan) {
    for (const { paramIndex, value } of lane.writes) {
      const set = await io.run("set_plugin_param", { trackId: lane.trackId, index: lane.index, paramIndex, value });
      if (!set?.ok) {
        await io.run("batch_end", {});
        if (wrote > 0) await io.run("undo", {});
        return { ok: false, error: set?.error ?? "Couldn't set the key", wrote: 0, skipped };
      }
      wrote += 1;
    }
  }
  const ended = await io.run("batch_end", {});
  if (!ended?.ok) return { ok: false, error: ended?.error ?? "Couldn't finish setting the key", wrote, skipped };
  return { ok: true, error: null, wrote, skipped };
}
