// Snapshot shape from MoshOps.snapshot() (docs/02_MOSHOPS_CONTRACT.md). The UI
// renders this; no Tracktion/audio concepts leak across the seam.

export type RenderColor = { name: string; value: number };
export type RenderLora = { name: string; value: number };   // LoRA rack: 0–100 UI strength
export type RenderLayer = {
  id: string;
  status: "empty" | "dirty" | "queued" | "rendering" | "ready" | "error" | "bypassed" | "frozen" | "bounced" | "cancelled";
  adapter: string;
  mode: string;
  seed: number;
  userKept: boolean;
  hasArtifact: boolean;
  readonly decisionPolicy?: "explicit";
  readonly hasPending?: boolean;
  readonly audition?: "committed" | "source" | "result";
  readonly jobId?: string;
  readonly requestId?: string;
  readonly sourceStart?: number;
  readonly sourceDuration?: number;
  readonly testFixture?: boolean;
  prompt?: string;
  nl?: number;
  colors?: RenderColor[];
  loras?: RenderLora[];  // LoRA rack selection (unbounded, ordered — stacks merge sequentially)
  target?: string;    // Route B: transform target (instrument or free-text)
  strength?: number;  // Route B: transform strength (0–100)
  // The render's time scope (seconds). A section-scoped render carries a sub-range of
  // the clip; a whole-clip render's range equals the clip span.
  regionStart?: number;
  regionEnd?: number;
  error?: string;     // the service's reason, populated when status === "error"
  appliedInPlace?: boolean;  // wave clips: the clip's own audio IS the render (instant in-place preview)
  hasOriginal?: boolean;     // wave clips: a pre-render original is stored → Reset is available
  coverage?: "auto" | "loop" | "stitch";  // whole-clip: how a clip longer than the model window is covered
  reimagineActive?: boolean; // MIDI/drum clips: a hidden audio render plays beneath the muted MIDI → Reset is available
  liveArmed?: boolean;       // Lane A: "Live" render-ahead is armed — playback lays the re-imagine ahead of the playhead
  reactive?: boolean;        // false ⇒ FROZEN: edits no longer auto-re-render this layer (freeze_layer / unfreeze_layer).
                             // Absent ⇒ true. This, not `status`, is the freeze: a param edit overwrites status with "dirty"
                             // while the layer stays frozen, so a status-driven badge would lose it.
};

// LYR-001 — Finish-My-Song lyric sheet (per-track), from MoshOps.lyricSheetToVar().
// One line carries its constraint spec (§5); the v2 Lyrics tab renders the flow meter
// + rhyme tool from this. Transient generation output (proposals) arrives in L2.
// L2 — one ranked generation proposal for a line (constraint-checked by phonology).
export type LyricProposal = {
  text: string;
  endWord: string;
  syllables: number;
  passes: boolean;           // meets all hard constraints (syllables within tol + rhyme)
  syllableOk?: boolean;
  rhymeOk?: boolean;
  grade?: string;            // "perfect" | "slant" | "anchor" | "free" | "none"
  score?: number;
};
// L1 — precise per-line phonology from analyze_lyrics (dictionary path; the flow
// visualizer's feed). Transient + recomputable; agrees with the generation gate.
export type LyricWordSlot = { w: string; syllables: number; stress: string; inDict: boolean };
export type LyricAnalysis = {
  syllables: number;
  target: number;
  tol: number;
  syllableOk: boolean;
  endWord: string;
  rhymeGroup: string;
  rhymeAnchor: string;       // the group's anchor end word ("" = none)
  rhymeGrade: "perfect" | "slant" | "none" | "anchor" | "free" | string;
  rhymeOk: boolean;
  stress: string;            // per-line contour, e.g. "XxxX" (X=stressed, x=unstressed)
  words: LyricWordSlot[];    // per-word slots for the visualizer
  hasGap: boolean;
  analyzed: "text" | "seed" | "empty" | string;  // what content was analyzed
  complete: boolean;         // finalized text, no remaining gaps
  endInDict: boolean;        // end word found in the dictionary (confidence)
};
export type LyricLine = {
  index: number;
  role: "verse" | "hook" | "bridge" | "adlib" | string;
  seedText: string;          // partial line with ___ gaps
  text: string;              // finalized line
  syllableTarget: number;    // 0 ⇒ infer from the grid
  syllableTol: number;
  stress: string;            // contour, e.g. "xXxxxX" ('?' = free)
  rhymeGroup: string;        // lines sharing a group must rhyme
  rhymeStrictness: string;   // "perfect"|"slant"|"free" ("" ⇒ inherit sheet)
  locked: boolean;
  sectionId: string;
  status: "empty" | "seed" | "generating" | "proposed" | "accepted" | "asserted" | "locked" | "skeleton" | string;
  proposals?: LyricProposal[];  // L2 — transient ranked proposals (cleared on accept/reject)
  regen?: number;
  analysis?: LyricAnalysis;     // L1 — precise phonology (from analyze_lyrics)
  hasScore?: boolean;           // FMS Phase-3 — line carries a persisted lyricScore (take flow)
  asserted?: boolean;
  singable?: boolean;
  origin?: string;              // extraction provenance: sung|partial|mixed|generated|edited
  hasHeard?: boolean;           // line carries a persisted lyricHeard blob (raw ASR words)
};
export type LyricSheet = {
  id: string;
  grid: string;              // "1/4" | "1/8" | "1/16"
  language: string;
  topic: string;
  mood: string;
  explicit: "allow" | "clean" | "mild" | string;
  rhymeStrictness: "perfect" | "slant" | "free" | string;
  styleBias?: boolean;       // §7 style-RAG — bias generation toward the artist's own voice
  specVersion: number;
  lines: LyricLine[];
};
// A ranked rhyme candidate from get_rhymes (phonology, no LLM).
export type RhymeCandidate = { word: string; syllables: number; grade: "perfect" | "slant" | "none" | string };

// SA3 colour-rack metadata from GET /colors (via list_colors).
export type AvailableColor = {
  name: string;
  astd_max: number;
  peak_layer: number;
  more_sign: number;
  verdict: string;
  no_stack_with: string[];
  // Colors sharing a `group` are one control with a `mode` toggle in the UI
  // (e.g. Sustain · Gentle ⇄ Swell). Absent on ungrouped colors.
  group?: string;
  mode?: string;
};

// Route B transform target from GET /transform_targets (via list_transform_targets).
export type AvailableTransformTarget = { name: string };

// Guest-degradation capability summary — piggybacked onto GET /transform_targets'
// `capabilities` field (service/server.py's _guest_capability_summary(); see its
// docstring for why that endpoint specifically carries this). Honest, live-checked
// "is the per-feature AI setup installed on THIS Mac" flags: a guest Mac with no
// ~/Library/Mosh/venvs, no RAVE models, and no MOSH_TRAINING_REMOTE_URL sees every
// venv-backed flag false and both backends "fake" — used to disable/label the
// clip-menu transcription actions, the transform target picker, and the training
// popover instead of letting them fail cryptically.
export type ServiceCapabilities = {
  transcribe: boolean;
  skeleton: boolean;
  whisper: boolean;
  phonology: boolean;
  transformReal: boolean;    // Route B/C: a real RAVE model is installed vs the fake tilt/saturation
  trainingBackend: string;  // "fake" (stub) | "local_pmetal" (real, this Mac) | "remote_http" (real, rented GPU)
  trainingBlockers?: string[];  // why a real backend still can't train here (missing binary/checkpoint)
  // The measured default recipe for this machine + corpus (service/training/recipe.py
  // recommend_recipe). Delivered rather than derived because the epoch curve was fit
  // to real runs (145 / 44 / 11 epochs at 33 / 189 / 424 clips) and a second copy in
  // TypeScript would drift invisibly the moment either side is re-measured.
  trainingRecipe?: {
    epochs: number; steps: number; batchSize: number; gradAccum: number;
    effectiveBatch: number; footprintGb: number; estMinutes: number;
    clipCount: number; note?: string;
  };
};

// LoRA library card from GET /loras (via list_loras) — the drop-in adapter dir.
export type AvailableLora = {
  name: string;
  displayName: string;
  trigger: string;   // prompt token — auto-injected server-side (tooltip-only)
  hint: string;      // suggested prompt vocabulary
  notes?: string;    // free-form sidecar notes (tooltip)
  valid?: boolean;   // false = listed but unusable (corrupt/unsupported file)
  reason?: string;   // why it's unusable (when valid === false)
  rank?: number;     // adapter rank from the safetensors header
  sha12?: string;    // content identity (retrain-in-place ⇒ new sha ⇒ cache MISS)
  // Which shelf it sits on. "library" = the producer's KEPT rack (`sa3/`);
  // "lab" = a training checkpoint on trial (`sa3/lab/`), auditionable through
  // the identical render path but deliberately kept out of the rack menu so one
  // run's six checkpoints can't bury the adapters someone actually chose.
  // Absent from an older service ⇒ treat as "library" (the pre-Lab world).
  family?: "library" | "lab";
};

// Lane B — a RAVE model in the library (RAVE_MODEL_DIR / ~/AI/rave-models), from list_rave_models.
export type AvailableRaveModel = {
  name: string;      // .ts stem (the load_rave_model `target`)
  sizeMB?: number;
};

// Quality readout from a completed render's manifest (judge panel, 05 §7).
// `reasoning` is the Audiobox judge's one-line explanation of the score; `axes` are its
// raw aesthetic axes (PQ/CE/CU/PC on a 0–10 scale). Both are best-effort (AL-006).
export type RenderQA = {
  pq?: number | null;
  pq_base?: number | null;
  flags?: string[];
  adapter?: string;
  reasoning?: string | null;
  axes?: Record<string, number> | null;
};

// One entry in a wave clip's native take tree (Tracktion). Present on the clip
// only when it has takes (recording over a region stacks takes); the UI renders
// them as separate lanes. set_current_take / keep_take act on this tree.
export type ClipTake = {
  index: number;        // position in the take tree (the command handle)
  /** Skill Foundry Slice B, Task 1 — a stable, persisted take id (state/TakeIdentity.h)
   *  that survives Keep/Undo/save/relaunch, unlike `index` (a lane position that shifts
   *  under those). Empty only for a take that predates the identity backfill and has not
   *  yet been re-adopted (see MoshEngine::wireEditResolvers). */
  id?: string;
  description?: string; // engine-supplied take description (file/name), if any
  isCurrent?: boolean;  // the take that currently plays
  /** Per-take waveform peaks ([min,max] bucket pairs — the main-lane shape).
   *  Additive (take-lanes wave): absent when the take's source file is missing
   *  or unreadable — the lane falls back to the labeled bar. */
  peaks?: [number, number][];
};

// A MIDI note as serialised in the snapshot — beats within the clip sequence.
export type MidiNote = {
  i: number;        // index into the clip's note list (the command handle)
  pitch: number;    // 0..127
  start: number;    // beats
  length: number;   // beats
  velocity: number; // 1..127
  // Deactivated (Ableton's `0`): still in the clip and still editable, just silent.
  // Serialized by the backend ONLY when true, so an ordinary note's payload is unchanged.
  mute?: boolean;
};

export type ClipGainPoint = {
  /** Seconds from the clip's current visible start; may be negative after a head trim. */
  t: number;
  /** Dynamic dB offset applied after the clip's static gain. */
  gainDb: number;
  curve?: number;
};

export type Clip = {
  id: string;
  name: string;
  type: "wave" | "midi" | "clip";
  start: number;
  length: number;
  offset: number;
  mute?: boolean;
  // Phase 2 — a HIDDEN beneath-render: the audio a MIDI/drum re-imagine produced, living on the
  // same track beneath the muted source. Filtered out of the lanes (it's not a clip to manage).
  hidden?: boolean;
  gainDb?: number;
  /** Clip-local dynamic gain envelope. Absent means no dynamic envelope. */
  clipGainPoints?: ClipGainPoint[];
  // G4b — clip-edge fades (wave clips only). Seconds; type is 1=linear 2=convex
  // 3=concave 4=sCurve (optional — the v1 UI only drives durations).
  fadeInSec?: number;
  fadeOutSec?: number;
  fadeInType?: number;
  fadeOutType?: number;
  // clip-ops wave — reverse / auto-crossfade (wave clips only). autoCrossfade only
  // has an audible effect when this clip overlaps a neighbor on the same track.
  reversed?: boolean;
  autoCrossfade?: boolean;
  // CLP-LOOP — clip loop region (wave clips). loopEnabled mirrors the engine's own
  // "is this clip looping" state (loop length > 0); start/length are in seconds.
  loopEnabled?: boolean;
  loopStart?: number;
  loopLength?: number;
  /** MIDI clip looping (Live 12's brace): content-relative beats, present ONLY
   *  while the clip loops (additive — absent otherwise). set_clip_loop's MIDI
   *  branch writes them; arrangement/editor paint ghost repeats from them. */
  midiLoopStartBeats?: number;
  midiLoopLengthBeats?: number;
  sourceFile?: string;
  sourceMissing?: boolean;   // gap 3 — source file absent on disk; offer relink
  // CAP-001 — only on takes landed by stop_recording: the source's measured peak (linear)
  // and whether it is below -80 dBFS (a muted interface / wrong input). Imports and renders
  // carry neither key (honestly unmeasured).
  peakLevel?: number;
  silent?: boolean;
  // CAP-001 — adopted from crash residue (adopt_recording_residue).
  recovered?: boolean;
  sourceLength?: number;
  notes?: MidiNote[];
  // Audio warp (auto-tempo): the clip re-anchors in beats and time-stretches to
  // follow the tempo map (SoundTouch). Wave clips only.
  autoTempo?: boolean;
  stretchMode?: string;
  sourceBpm?: number;
  hasRenderLayer: boolean;
  renderLayer?: RenderLayer;
  // Take lanes (wave clips). Present only when the clip has takes in the engine's
  // native take tree; the UI stacks them as lanes within the clip footprint.
  numTakes?: number;
  currentTakeIndex?: number;
  takes?: ClipTake[];
  /** Skill Foundry Slice B, Task 1 — additive, index-order-matching stable-id
   *  projections of `takes`/`currentTakeIndex` (state/TakeIdentity.h). `takeIds[i]`
   *  names the same take as `takes[i]`; `currentTakeId` names the take at
   *  `currentTakeIndex`. Present under the same condition as `takes`. */
  takeIds?: string[];
  currentTakeId?: string;
};

export type ControllerEventName =
  | "TRANSPORT_TOGGLE"
  | "TRANSPORT_SCRUB"
  | "TAKE_LISTEN"
  | "TAKE_KEEP"
  | "TAKE_REDO"
  | "TAKE_MARK";

export type ControllerTake = {
  exists: boolean;
  clipId?: string;
  trackId?: string;
  name?: string;
  start?: number;
  length?: number;
  hasLanes?: boolean;
  canKeep?: boolean;
  kept?: boolean;
  numTakes?: number;
  currentTakeIndex?: number;
  /** Skill Foundry Slice B, Task 1 — same additive stable-id projection Clip carries
   *  (state/TakeIdentity.h), so the producer-controller surface and the main clip
   *  snapshot always agree on the same take by the same id. Present under the same
   *  condition as `numTakes`/`currentTakeIndex` (hasLanes). */
  takeIds?: string[];
  currentTakeId?: string;
};

export type ControllerState = {
  mode: "capture" | "judgment";
  record: "idle" | "armed" | "recording";
  take: ControllerTake;
  agent: "idle" | "working" | "done" | "confused";
};

export type AutoPoint = { t: number; v: number }; // t seconds, v normalised 0..1
export type PluginParam = {
  index: number;
  name: string;
  value: number;
  display?: string;
  unit?: string;
  min?: number;
  max?: number;
  automated?: boolean;
  points?: AutoPoint[];
  /** Stepped, not continuous: the engine snaps every applied value (including each
   *  sample off the curve) to the nearest of `states` evenly-spaced states, so the
   *  editor snaps its points to the same grid. Absent means continuous. */
  discrete?: boolean;
  states?: number;
  /** The names of a stepped parameter's states, in order, when it has them (AutoTune's
   *  key and scale). The inspector offers these as a menu instead of a slider. */
  choices?: string[];
  /** The engine's own parameter id (Tracktion paramID, e.g. "ampAttack", "level1"). Names
   *  repeat inside one plugin (4OSC has three "Mix"), ids never do: bind controls by id or
   *  index, never by name. Sent for 4OSC. */
  id?: string;
  /** The range's skew (JUCE NormalisableRange), sent only when it is not 1: the value maps
   *  to physical units as min + (max − min)·value^(1/skew). Absent = linear. */
  skew?: number;
  /** Sent only when true: the skew is applied symmetrically about the range's centre. */
  symmetricSkew?: boolean;
  /** The range's interval, sent only when > 0 (4OSC's Tune: whole semitones). Physical
   *  values snap to min + k·step. */
  step?: number;
};

/** A 4OSC modulation-matrix route (read-only: Mosh never creates one, an imported session
 *  can carry them). `paramIndex`/`id` name the modulated parameter. */
export type ModRoute = { paramIndex: number; id: string; source: string; depth: number };

/** One sound loaded in a sampler (`Plugin.sampler.sounds`). `index` is the sampler's own
 *  sound index; pad commands address a sound by `addressNote`, the note the engine's
 *  narrowest-range rule maps to it. */
export type SamplerSound = {
  index: number;
  name: string;
  /** The sound's persisted source string (may be edit-relative after Save-As). */
  file: string;
  /** The absolute resolved file ("" when it cannot be resolved): what file_peaks takes. */
  path: string;
  /** The file is not on disk. */
  missing: boolean;
  /** The root (key) note. */
  pitch: number;
  minNote: number;
  maxNote: number;
  /** The live gain (dB). A silenced pad reads the engine's −48 dB floor here. */
  gainDb: number;
  /** The producer's own level: the parked copy while the pad is silenced, else gainDb. */
  userGainDb: number;
  /** The gain is parked by a lane mute or by solo (another lane soloed). */
  silenced: boolean;
  pan: number;
  openEnded: boolean;
  /** 1-16, absent = none. */
  chokeGroup?: number;
  /** "drum" (min == max), "melodic" (0..127) or "range" (anything else). */
  mode: "drum" | "melodic" | "range";
  /** The note set_drum_pad / clear_drum_pad need to reach THIS sound; absent if none can. */
  addressNote?: number;
  durationSec?: number;
  sampleRate?: number;
  channels?: number;
};

/** A sampler plugin's sounds (`Plugin.sampler`, on every sampler entry). */
export type SamplerInfo = {
  /** This is the sampler the pad commands address (the track's first sampler). Any other
   *  sampler on the track is read-only from the UI. */
  primary: boolean;
  /** The track's kit id (primary only, when one was loaded with load_drum_kit). */
  kit?: string;
  sounds: SamplerSound[];
  limits: { maxVoices: number; maxSounds: number; minGainDb: number; maxGainDb: number };
};

// Route C.2 — the real-time RAVE insert's snapshot view (present iff this plugin is one).
export type RaveInsert = {
  model: string;
  modelName?: string;
  modelPath?: string;
  modelLoaded: boolean;
  mix: number;             // 0–100 dry/wet
  latencySeconds: number;
};

export type MoshFxCut = {
  frequencyHz: number;
  score?: number;
  depthDb?: number;
};

export type MoshFxReadout = {
  kind: "autotune" | "ott" | "feedback" | "softclip" | "gate";
  inputHz?: number;
  targetHz?: number;
  correctionCents?: number;
  confidence?: number;
  amount?: number;
  timeMs?: number;
  /** Mosh OTT ("ott"), additive: Depth 0-1 (the same number as `amount`), Time as a
   *  percentage of 120 ms, and the upward (0-2) and downward (0-1) strengths. */
  depth?: number;
  timePct?: number;
  upward?: number;
  downward?: number;
  /** Mosh Gate ("gate"): its threshold (dBFS) and the gain of the closed gate (dB). */
  thresholdDb?: number;
  rangeDb?: number;
  candidates?: MoshFxCut[];
  activeCuts?: MoshFxCut[];
};

export type Plugin = {
  index: number;
  name: string;
  type: string;
  enabled: boolean;
  external: boolean;
  builtin?: boolean;
  category?: string;
  isInstrument: boolean;
  params: PluginParam[];
  rave?: RaveInsert;       // present iff this is a real-time RAVE insert (anira build)
  moshFx?: MoshFxReadout;
  /** The plugin's stable id (Tracktion EditItemID): survives a reorder, unlike `index`. */
  itemId?: string;
  /** Settings that are not automatable parameters (they never appear in `params`), keyed by
   *  name: the delay's time, chorus and phaser settings, the low/high-pass mode. Set with
   *  `set_plugin_state`. */
  state?: Record<string, PluginStateValue>;
  /** Present iff a track-chain preset (apply_track_preset) inserted this plugin. It says
   *  where the plugin CAME FROM — not that its values still equal the preset's, since the
   *  user may have edited them. `stage` is its 0-based position in the preset's chain. */
  preset?: { id: string; name: string; revision: number; stage: number };
  /** 4OSC only, and only when non-empty: its modulation routes (read-only). */
  modRoutes?: ModRoute[];
  /** Every sampler: its loaded sounds and which one the pad commands address. */
  sampler?: SamplerInfo;
  // Stable plugin-catalog identity (PluginHost::idFor), set for every external plugin —
  // the Skill Foundry's plugin_instance_added_once predicate compares this against a
  // resolved plugin_by_name binding's identity (docs/superpowers/plans/
  // 2026-08-14-moshi-skill-foundry-slice-a-contract-registry.md, Task 2).
  catalogId?: string;
  /** Out-of-process hosting (docs/PLUGIN-SANDBOX-DESIGN-2026-12-13.md). Present only on a
   *  plug-in running in its own helper process; absent = hosted inside Mosh. */
  sandbox?: PluginSandbox;
};

/** One Mosh AutoTune's live pitch reading: the 30 Hz "tuner" event, never the snapshot.
 *  `index` is the plugin's position in its track's chain, as `Plugin.index`. */
export type TunerReading = {
  trackId: string;
  index: number;
  /** What is being sung, in Hz. */
  inputHz: number;
  /** The note it is being pulled to, in Hz. */
  targetHz: number;
  confidence: number;
};

/** One lane's frame on the "rec_wave" event: the next bins of the take being recorded
 *  there. Never the snapshot. `key` changes when the lane starts a new take; `file` is the
 *  recording file, which becomes the landed clip's `sourceFile`. */
export type RecWaveFrame = {
  trackId: string;
  key: string;
  file: string;
  /** Edit time of bin 0. */
  startSec: number;
  /** Edit time the take is punched in at (after any count-in). */
  punchInSec: number;
  secPerBin: number;
  /** Index of the first bin in `bins`. */
  from: number;
  bins: [number, number][];
};

/** A take as far as it has been recorded: every bin received so far, in order. */
export type LiveTakeWave = Omit<RecWaveFrame, "from">;

/** One non-automatable plugin setting, as the engine publishes it in `Plugin.state`. */
export type PluginStateValue = {
  value: number | string;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  choices?: string[];
};

/** One plugin's live meter frame: the 30 Hz "plugin_meters" event, never the snapshot.
 *  Only plugins that are on and processed audio since the previous frame are present.
 *  Levels and reductions are the largest since the previous frame. */
export type PluginMeterBase = {
  trackId: string; index: number; itemId?: string; type: string;
  /** A per-plugin frame counter: it goes up on every frame that carries this plugin, so a
   *  NEW frame can be told from the same frame held on screen (event fields like `struck`
   *  and `hits` must fire once per frame). Absent on an older engine. */
  seq?: number;
};
/** Compressor and soft clipper: gain reduction (dB, ≥ 0) and sample peaks in and out (dBFS). */
export type DynamicsMeter = PluginMeterBase & { grDb: number; inDb: number; outDb: number };
/** Mosh OTT: per band (low, mid, high) the envelope peak and the applied DYNAMIC gain
 *  change (dB; positive lifts, negative cuts; the band's static trim is NOT included), and
 *  `clipped`: an output sample went past 0 dBFS since the last frame. The output is not
 *  clamped there: the over passes to whatever follows. */
export type OttMeter = PluginMeterBase & { bands: { levelDb: number; gainDb: number }[]; clipped: boolean };
/** Mosh Gate: the input's sample peak since the previous frame (dBFS, the louder channel,
 *  floored at -100), the gate's gain (dB, 0 when fully open, down to its Range) and whether
 *  it is open, both where the last block ended. */
export type GateMeter = PluginMeterBase & { levelDb: number; gainDb: number; open: boolean };
/** Mosh X-FDBK: ring candidates and the notches it is cutting right now. */
export type FeedbackMeter = PluginMeterBase & {
  candidates: { hz: number; score: number }[];
  cuts: { hz: number; score: number; depthDb: number }[];
};
/** 4OSC: its output sample peak (dBFS, floored −100) since the previous frame, the MIDI keys
 *  held down at the synth (from the MIDI it received: keys, not voices), and the note-ons
 *  since the previous frame. */
export type FourOscMeter = PluginMeterBase & { outDb: number; held: number[]; struck: number[] };
/** Sampler: the note-ons it received since the previous frame (vel 0..1, the largest per
 *  note; the panel's own auditions included), the signal the sampler ADDED (out − in) as a
 *  peak in dBFS, and the keys held down. */
export type SamplerMeter = PluginMeterBase & { outDb: number; held: number[]; hits: { note: number; vel: number }[] };
export type PluginMeterReading = DynamicsMeter | OttMeter | GateMeter | FeedbackMeter | FourOscMeter | SamplerMeter;

export type AvailablePlugin = {
  id: string;
  name: string;
  format: string;       // "VST3" | "AudioUnit"
  manufacturer: string;
  isInstrument: boolean;
};

// Per-format catalog counts (INS-005) — rides on the list_plugins result.
export type PluginCounts = { vst3: number; au: number; total: number };

// Engine built-in plugin (from list_builtins) — loaded via load_builtin by type.
export type BuiltinPlugin = {
  type: string;
  name: string;
  category: string;
  isInstrument: boolean;
  builtin: true;
};

export type SendAutomationAddress = {
  pluginIndex: number;
  levelParamIndex: number;
  panParamIndex: number;
  muteParamIndex: number;
};

export type Send = {
  bus: number;
  db: number;
  mute: boolean;
  /** Stereo balance for the send branch only: -1 left, 0 center, 1 right. */
  pan?: number;
  /** True when the send plugin is physically ordered before the track fader. */
  preFader?: boolean;
  /** Generic automation address for this hidden AuxSend plug-in. */
  automation?: SendAutomationAddress;
};
// One loaded sound on a track's sampler. `index` is the sampler's own pad index and is
// how every pad command addresses it; `pitch` is the note that triggers it. A pad whose
// minNote..maxNote spans a wide range was assigned in melodic mode — it is a pitched
// instrument across the keyboard, not a single pad.
export type DrumPad = {
  index: number;
  pitch: number;
  minNote: number;
  maxNote: number;
  name: string;
  file: string;
  gainDb: number;
  pan: number;
  openEnded: boolean;
  /** 1-16, absent = none. Pads sharing a group cut each other off. */
  chokeGroup?: number;
};
export type Track = {
  id: string;
  // MP-001 — stable cross-peer logical id (the relay's lock key). Present once the
  // backend stamps it; used to map a track to its multiplayer lock owner.
  logicalId?: string;
  index: number;
  name: string;
  type: string;
  clips: Clip[];
  plugins?: Plugin[];
  // CAP-AUT-006 — the mixer strip's own automatable plugins: the fader (volume/pan) and
  // the mute gate. They are deliberately absent from `plugins` (a rack row for either
  // would be noise), but their parameters automate through exactly the same
  // (trackId, pluginIndex, paramIndex) addressing as anything in `plugins` — the indices
  // here are real pluginList indices. Split out solely so the automation picker can
  // offer them; nothing else should render this.
  mixerPlugins?: Plugin[];
  volumeDb?: number;
  pan?: number;
  /** The routing mute (`set_track_mute`). NOT the mute-gate parameter — see
   *  src/plugins/mixer/TrackMutePlugin.h for how the two differ and why both exist. */
  mute?: boolean;
  solo?: boolean;
  /** Playback/resource state. `false` retains the track but removes it and its plug-ins
   *  from processing; absent snapshots are active for backward compatibility. */
  active?: boolean;
  // G10 — automation record-arm mode. Absent (legacy/never-set track) means "read".
  // Track-wide, not per-parameter: while "write", every automatable param change on
  // this track captures a point. Only "write" is behavioral in v0 — "touch"/"latch"
  // round-trip losslessly but are inert (Phase 2).
  automationMode?: "read" | "touch" | "latch" | "write";
  /** "#rrggbb" (lowercase), or absent for the track type's default colour. */
  color?: string;
  /** Chosen track icon NAME (see ui/src/trackIconNames.ts), or absent for the track
   *  type's default glyph. Deliberately `string` and not `TrackIconName`: a project saved
   *  by a newer Mosh can carry a name this build has no glyph for, and the renderer falls
   *  back to the type icon rather than the type system pretending that cannot happen. */
  icon?: string;
  armed?: boolean;
  monitor?: "off" | "automatic" | "on";
  hasInput?: boolean;
  inputType?: "wave" | "midi";  // kind of the routed input (CTL-001)
  midiInputName?: string;       // name of the routed MIDI input device, when inputType=="midi"
  isInstrument?: boolean;       // hosts a synth/builtin instrument -> live MIDI armable (CTL-001)
  // FL drum-lane mute/solo — the GM pitches whose sampler pad is muted / soloed on a
  // drum track (set_drum_lane). Empty/absent = all lanes audible.
  drumMutedPitches?: number[];
  drumSoloPitches?: number[];
  // The sampler's loaded PADS, on any track that hosts one. Unlike drumMutedPitches
  // (which describes the eight fixed GM lanes the step grid assumes) this is what the
  // track actually holds, so a pad grid can render the real kit. `gainDb` is the RAW
  // engine gain — a muted pad reads at the engine's -48 dB floor, and the pad's own
  // gain is restored on unmute. minNote/maxNote span the whole keyboard for a sample
  // assigned in melodic mode, which is a pitched instrument rather than a pad.
  drumPads?: DrumPad[];
  /** The kit id last loaded onto this track (list_drum_kits reports the available ids). */
  drumKit?: string;
  sends?: Send[];
  isReturn?: boolean;
  returnBus?: number;
  meterEnabled?: boolean;
  /** Freeze Track (⌥⇧⌘F) — present+true only while the track is frozen: its clips
   *  are the rendered WAV and the device chain is parked (every plugin disabled).
   *  Additive; absent on unfrozen tracks and pre-freeze snapshots. */
  frozen?: boolean;
  // MIX-008 — group (submix) tracks. A group entry has isGroup + type "group" and
  // an empty clips array; a track nested under a group carries parentId.
  isGroup?: boolean;
  parentId?: string;
  // RTG-001/002 — routing. input = the explicitly-chosen input device; output =
  // the track's destination (absent = default out; isTrack = routed into a track).
  // `kind` distinguishes the two device families, which matters because a track can
  // carry a wave input and a MIDI input at once; absent on a choice stored before the
  // device could be resolved.
  // `applied` (additive): an instance of that device feeds this track right now — or, on a
  // vocal loop's Lead / Takes pair, the other lane (the microphone sits on whichever lane
  // records). False when the choice is stored but not live (device absent, audio off);
  // absent on an engine that predates it.
  input?: { deviceID: string; name?: string; kind?: "wave" | "midi"; applied?: boolean };
  output?: { isTrack: boolean; destId?: string; name: string; deviceID?: string };
  // LYR-001 — the per-track lyric sheet (absent ⇒ no sheet; the Lyrics tab shows its
  // empty state). Additive + optional.
  lyricSheet?: LyricSheet;
};

// RTG-001/002 — routing enumerations (read-only, on-demand like AudioDevices).
export type WaveInput = { deviceID: string; name: string; enabled: boolean; isStereoPair: boolean };
// CTL-001 — MIDI-input enumeration (read-only, on-demand like WaveInput). Feeds the
// per-instrument-track MIDI-input picker in the v2 inspector (list_midi_inputs).
export type MidiInput = { deviceID: string; name: string; alias: string; enabled: boolean; monitor: "off" | "on" | "automatic" };
export type TrackOutputs = {
  outputs: { deviceID: string; name: string; enabled: boolean }[];
  tracks: { id: string; name: string }[];
  audioEnabled: boolean;
};

export type Level = { l: number; r: number };           // peak dBFS, -100 floor
export type SendLevel = Level & { trackId: string; bus: number };

export const sendLevelKey = (trackId: string, bus: number): string =>
  `${trackId.length}:${trackId}:${bus}`;

export type Bus = { bus: number; name: string; trackId: string };

export type Transport = {
  playing: boolean;
  recording: boolean;
  position: number;
  looping: boolean;
  loopStart: number;
  loopEnd: number;
  /** Friends round 2 (additive): where play starts / where Stop returns, in seconds. The
   *  engine's insert marker while playing or recording, the playhead when stopped. Absent
   *  from an older backend: read it as `startMarker ?? position`. */
  startMarker?: number;
};

// Current audio-device selection summary (snapshot.audio) — the settings edit form.
export type AiToolsSnapshot = {
  state: "on" | "off";
  pack: { python: "ok" | "missing"; sketch: "ok" | "missing"; transcribe: "ok" | "missing" };
  sa3: boolean;
  pythonSource?: string;
};

/** "Add AI tools" installer status (native AiToolsInstaller; the ai_tools event carries the
 *  same shape). snapshot.aiTools says whether the tools are present; this says what the
 *  installer is doing. */
export type AiToolsInstallState =
  | "idle" | "installing" | "done" | "failed" | "cancelling" | "cancelled"
  | "removing" | "removed" | "unavailable";
export type AiToolsStepId = "python" | "sketch" | "transcribe";
export type AiToolsStepStatus = "pending" | "running" | "done" | "failed" | "cancelled";
export type AiToolsInstallStatus = {
  available: boolean;
  state: AiToolsInstallState;
  step: AiToolsStepId | "";
  steps: { id: AiToolsStepId; status: AiToolsStepStatus }[];
  /** Friend copy for a failure, or why this build can't add AI tools. */
  error: string;
  /** The last lines of the install log, shown verbatim under the error. */
  detail: string;
  sizeEstimateMb: number;
};

/** Where the open output plays: a loudspeaker the microphone hears, headphones it does
 *  not, or "unknown" when the hardware does not say (a USB interface, Bluetooth, a
 *  headless or non-Mac session). Native: src/audio/OutputRoute.h. */
export type OutputRoute = "speakers" | "headphones" | "unknown";

/** The "audio_route" event: the route or the open output's name changed (headphones
 *  pulled or plugged back in, a device picked). Not a command, never in the log, and it
 *  comes WITHOUT a snapshot_invalidated -- the listener does its own one refresh. */
export type AudioRouteEvent = { outputRoute: OutputRoute; outputDevice: string };

/** What the audio-stall watchdog saw (src/audio/AudioStallWatchdog.h): the audio callback
 *  stopped coming back ("callback_stuck"), or it ran while the playhead stood still
 *  ("playhead_stuck"). */
export type AudioStallKind = "callback_stuck" | "playhead_stuck";

/** The "audio_stall" event, sent once per stall episode with a snapshot_invalidated after
 *  it. `reportPath` is the report the watchdog wrote. `recovered` is set here (store.ts) when
 *  the "audio_stall_recovered" event {id} for it arrives: the audio came back by itself. */
export type AudioStallEvent = { id: string; kind: AudioStallKind; reportPath: string; sinceMs: number; recovered?: boolean };

/** snapshot.session.lastAudioStall: the newest stall nobody dismissed, this run's or a
 *  previous one's (dismiss_audio_stall acknowledges it). `suspects` are the third-party
 *  plugins that were in the song; `recovered` is true once that episode ended. */
export type AudioStallInfo = AudioStallEvent & { at: string; suspects?: string[] };

export type AudioSelection = {
  type: string;
  outputDevice: string;
  inputDevice: string;
  sampleRate: number;
  bufferSize: number;
  requestedOutputDevice?: string;
  activeOutputDevice?: string;
  audioReady?: boolean;
  /** Additive (absent on older native builds): see OutputRoute. */
  outputRoute?: OutputRoute;
  /** The output last picked by hand, when there is one. It differs from outputDevice
   *  while that device is unplugged; Mosh re-opens it when it comes back. */
  intendedOutputDevice?: string;
  /** How the open device joins its input and output: one device, two devices opened as
   *  one (macOS aggregate), two devices through a FIFO (the slow fallback), or "none"
   *  when no input is open. */
  combining?: "none" | "single" | "aggregate" | "fifo";
  /** Estimated microphone-to-headphone delay of the device path, in ms. Absent with no
   *  input open. Plugin latency on the monitored track is extra. */
  monitorLatencyMs?: number;
};

// Full device enumeration from list_audio_devices (on-demand, NOT in the snapshot).
export type AudioDevices = {
  types: { name: string; outputs: string[]; inputs: string[] }[];
  current: AudioSelection;
  sampleRates: number[];
  bufferSizes: number[];
  defaultBufferSize: number;
  audioEnabled: boolean;
  audioReady?: boolean;
  /** CAP-TRN-005 — where the CLICK can be routed. A separate list from `types` above on
   *  purpose: tracktion routes the click by te::OutputDevice name across wave AND MIDI
   *  outs, which is a different vocabulary from the JUCE device-type enumeration. Absent
   *  on an older backend. */
  clickOutputs?: ClickOutput[];
};

// BRW-001 — content/file browser (read-only list_directory). Pure view data; the
// only mutation is the existing import_clip command on a chosen file.
export type DirEntry = {
  name: string;
  path: string;       // full absolute path
  isDir: boolean;
  size: number | null; // bytes (null for directories)
};
export type DirListing = {
  path: string;          // normalized absolute dir actually listed
  parent: string | null; // parent dir, or null at the filesystem root (drives Up)
  exists: boolean;       // false when missing / not a dir / no read access
  error: string | null;  // human-readable reason when exists==false
  roots: { name: string; path: string }[]; // always present (recovery targets)
  entries: DirEntry[];
  truncated?: boolean;   // true when the native bounded scan found more rows
  limit?: number;        // maximum rows returned by this listing
  visited?: number;      // filesystem entries inspected before the bound stopped it
};

// Musical key for the session (Moshi sings in-key). ALWAYS present in the snapshot,
// backend-defaulted, so the UI never sees a missing field. tonic ∈ voice.js NOTE_PC,
// mode ∈ voice.js SCALES — the two domains must match the voice module exactly.
//
// `explicit` (additive, 2026-12-02) is true once a tonic has been stored on the project:
// somebody, or the first-beat dialog, chose this key. False means the A minor is only the
// backend default. Absent from an engine that predates it: read that as "not chosen".
export type SessionKey = { tonic: string; mode: string; explicit?: boolean };

// MOSHI-LOOP — the Moshi recording loop's state, as MoshOps::loopStateVar() writes it
// (src/moshops/MoshOps.Loop.cpp). It is embedded in the snapshot as `loop` AND returned
// by loop_state, and the phone pad and the V3 Booth are two clients of the SAME model.
//
// One recorded pass. `label` is POSITIONAL ("Part 1", "Part 2" …) and renumbers when a
// pass is deleted — only `id` is a stable handle. `keeper` means it was promoted to the
// Lead track; `rejected` means the producer asked to redo it (the audio is muted, never
// deleted). The engine-side ids and qn positions are optional because the phone endpoint
// strips them before they reach a phone.
export type LoopContribution = {
  id: string;
  label: string;
  keeper: boolean;
  rejected: boolean;
  clipId?: string;
  trackId?: string;
  entryQn?: number;
  startQn?: number;
  endQn?: number;
};

export type LoopState = {
  /** Identity for the phone's authority handshake (PhoneLoopEndpoint); the desktop, which
   *  IS the host, never reads either. Present in the snapshot block all the same, because
   *  this type is loopStateVar()'s object and not a desktop-shaped subset of it. */
  projectId?: string;
  host?: string;
  /** Both the Lead and the Takes track resolve — nothing else is actionable without it. */
  engaged: boolean;
  /** setup_required | count_in | recording | auditioning | playing | idle. */
  phase: string;
  leadTrackId?: string;
  takesTrackId?: string;
  /** NESTED, exactly as loopStateVar() writes it. The phone endpoint flattens this for the
   *  pad's own contract; the desktop reads the engine's shape (loopPolicy.ts's readers). */
  transport: { recording: boolean; playing: boolean; positionSec: number };
  /** Where the next pass starts listening. `entryQn` is null until a pass has entered —
   *  which the UI renders differently from "enters at zero". */
  listening: { qn: number; bar: number; entryQn: number | null; leadQn: number };
  /** The in-flight pass while recording, else null. */
  currentId: string | null;
  lastId: string | null;
  reviewId: string | null;
  auditionedId: string | null;
  contributions: LoopContribution[];
  /** Whether a phone pad is attached RIGHT NOW, decided by the engine — the only side
   *  that holds a clock `phoneSeenMs` is comparable to. Read this, never the stamp. */
  phoneConnected?: boolean;
  /** Host clock reading at the phone's last poll (0 = no phone has ever polled).
   *  Diagnostic only: it is `Time::getMillisecondCounterHiRes()`, milliseconds since the
   *  Mac booted, NOT epoch ms — subtracting it from `Date.now()` is meaningless. */
  phoneSeenMs?: number;
  /** Why this Mac cannot record right now; empty when it can. */
  blockReason?: string;
};

// CAP-TRN-005 — the metronome's sound, level and routing, read straight off
// tracktion_engine's own click-track surface (te::Edit's CLICKTRACK child plus two
// app-global PropertyStorage settings). Not a Mosh model: every field maps 1:1 to
// something the engine already had.
export type ClickSettings = {
  /** Same value as session.metronome — the click is on. */
  enabled: boolean;
  /** LINEAR gain, and the engine clamps it to [levelMin, levelMax] on both read and
   *  write. So 0 is NOT silence: to silence the click you turn it off. */
  level: number;
  /** The engine's hard floor (0.2) and ceiling (1.0) for `level`. Sent so the UI can
   *  draw the range that is actually honoured instead of a dead-bottomed 0..1 slider. */
  levelMin: number;
  levelMax: number;
  /** Accent the first beat of each bar with the louder "big" click. Engine default off. */
  emphasizeBars: boolean;
  /** Only audible while recording (or while an input is armed and recording). */
  recordingOnly: boolean;
  /** The STORED routing intent — an OutputDevice name, or "" when nothing was ever
   *  chosen. Note this is a device NAME, not the deviceID the track-output commands
   *  use: routing the click is name-based in tracktion (findOutputDeviceWithName). */
  outputDevice: string;
  /** What the engine will ACTUALLY use — `outputDevice` when it resolves, otherwise
   *  the default-audio-out sentinel. Differs from `outputDevice` whenever the stored
   *  device is not currently present (unplugged interface, or any headless run). */
  outputDeviceResolved: string;
  /** The "(default audio output)" sentinel string, backend-owned so the UI never
   *  hard-codes it. Selecting it follows whatever the default device becomes. */
  defaultOutputDevice: string;
  /** WAV paths for the downbeat ("big") and other-beat ("small") clicks. "" ⇒ the
   *  engine's built-in click. The engine's loader is WAV-only, so the backend rejects
   *  anything else rather than silently falling back. */
  soundBig: string;
  soundSmall: string;
  /** MIDI notes (0-127) for the two clicks. Only audible when the click is routed to a
   *  MIDI output — inert on an audio out, which is why the UI reveals them only then. */
  midiNoteBig: number;
  midiNoteSmall: number;
};

/** One destination the click can be routed to (from list_audio_devices' `clickOutputs`).
 *  Deliberately separate from the JUCE device-type list in the same result: tracktion
 *  routes the click by te::OutputDevice NAME, spanning wave and MIDI outs. */
export type ClickOutput = { name: string; isMidi: boolean };

// REC-001 — how a live MIDI take behaves. Producer INTENT stored with the project; the
// backend pushes it into te::MidiInputDevice (mergeRecordings / replaceExistingClips /
// quantisation) and te::Edit::recordingPunchInOut whenever it could matter, so these are
// engine-wired settings rather than remembered ones.
export type RecordingResidueEntry = {
  file: string; name: string; trackName: string; take: number; readable: boolean;
  seconds: number; sampleRate: number; startSeconds: number; decision: "adopt" | "quarantine";
  modifiedAt?: string;
  /** The header was never closed (the normal crash case); adopt repairs a copy. */
  repairable?: boolean;
};
/** LAT-001 — measured round-trip latency calibration (a sweep through the speakers,
 *  captured on the mic). `ms` is what was MEASURED; `appliedMs` is the residual Mosh
 *  pushes into the record path on top of the device's own report; `stale` means a record
 *  exists but was taken at a different sample rate or device pair and is NOT in effect.
 *  Every key is always present on the wire (native defaults them); the whole block is
 *  optional here only because an older backend will not send it. */
export type LatencyCalibration = {
  state: "idle" | "running" | "measured" | "failed";
  frames: number;
  sampleRate: number;
  ms: number;
  confidence: number;
  measuredAt: string;
  inputDevice: string;
  outputDevice: string;
  method: string;
  deviceReportedSamples: number;
  appliedMs: number;
  applied: boolean;
  stale: boolean;
  error: string;
};

export type RecordOptions = {
  /** A new take MERGES into the clip it lands on instead of starting a fresh one. */
  overdub: boolean;
  /** A take REPLACES clips it overlaps. Distinct from overdub: this is about the clips
   *  already on the timeline, not about the take's own contents. */
  replaceExisting: boolean;
  /** Record-quantise grid in BEATS, 0 = off. Same domain as quantize_notes' `division`,
   *  but the engine implements an irregular set (1/9 and 1/12 exist, 1/48 does not), so
   *  the backend refuses a value outside it rather than snapping. */
  quantize: number;
  /** The engine's own name for `quantize` ("1/16 beat", "(none)") — display only. */
  quantizeLabel: string;
  /** Capture only inside the punch/loop range. */
  punchInOut: boolean;
  /** How far back capture_midi can reach for MIDI you played without recording. */
  retrospectiveSeconds: number;
};

export type TrainingSource = {
  index: number;
  source_id: string;
  title: string;
  creator: string;
  source_url: string;
  local_path: string;
  user_claimed_license: string;
  license_name?: string;
  proof_of_rights: string;
  approved_for_training: boolean;
  expiration?: string | null;
  notes: string;
  eligible?: boolean;
  blocked_reason?: string;
};

export type TrainingAdapter = {
  adapterId: string;
  bundleHash: string;
  bundlePath: string;
  artifactPath: string;
  manifestPath: string;
  active: boolean;
  quality?: Record<string, unknown>;
};

export type TrainingJob = {
  jobId: string;
  status: string;
  progress: number;
  bundlePath?: string;
  outputDir?: string;
  artifactPath?: string;
  manifestPath?: string;
  error?: string;
  result?: Record<string, unknown> | null;
};

export type TrainingState = {
  registryPath: string;
  statePath: string;
  activeAdapterId: string;
  activeAdapterPath: string;
  activeCorpusHash: string;
  sources: TrainingSource[];
  adapters: TrainingAdapter[];
  jobs: TrainingJob[];
};

// A named song-structure region (Intro / Verse / Hook / …). Beat-based so it's
// tempo-independent; used by the section navigator and (later) as an agent scope
// handle ("rework the hook"). Frontend-first against the mock; the real backend is
// a MOSH_SECTIONS ValueTree + create/rename/move/remove_section commands.
export type Section = {
  id: string;
  name: string;
  startBeat: number;
  endBeat: number;
  color?: string;
};

// ANN-001 — an authored timeline comment pin, beat-anchored. Synced over multiplayer
// with `author` (who flagged it).
export type Annotation = {
  id: string;
  text: string;
  beat: number;
  color?: string;
  author?: string;
  /** Optional Pro Tools-style view state recalled after the marker seek succeeds. */
  memoryLocation?: MemoryLocationProperties;
};

export type MemoryLocationProperties = {
  editSelection?: {
    start: number;
    end: number;
    trackIds?: string[];
  };
  horizontalZoom?: number;
  shownTrackIds?: string[];
};

// PRJ-FMT — the snapshot WIRE-CONTRACT version this UI build expects. If the backend
// reports a higher snapshot.schemaVersion, the UI is older than its engine and shows a
// soft "please update the app" banner (it keeps running, degraded). DISTINCT from the
// project file format version (which the backend refuses outright when too new). Bump in
// lockstep with kSnapshotSchemaVersion in src/state/Migrations.h.
export const EXPECTED_SNAPSHOT_SCHEMA = 1;

// PRJ-FMT — the version-banner decision, pure + testable. Two distinct cases, both via the
// store's lastError:
//  • file-format refusal (cold start): the launch session file was made by a NEWER Mosh,
//    so the backend loaded a safe empty fallback — a BLOCKING "update Mosh" message.
//  • snapshot wire-contract mismatch: this UI build is older than its engine — a SOFT advisory.
// Returns null when neither applies. Structural param so it's trivial to unit-test.
export function versionBannerError(
  snap: { schemaVersion: number; session: { loadError?: string } },
): string | null {
  if (snap.session.loadError) return snap.session.loadError;
  if (snap.schemaVersion > EXPECTED_SNAPSHOT_SCHEMA)
    return "This Mosh app is older than its engine. Please update the app.";
  return null;
}

export type Snapshot = {
  schemaVersion: number;
  session: {
    sampleRate: number;
    tempo: number;
    timeSigNumerator?: number;
    timeSigDenominator?: number;
    metronome?: boolean;
    // CAP-TRN-005 — the click's sound, level and routing. Sits next to `metronome`
    // (which stays the on/off flag) rather than under session.project, because unlike
    // countInBars/recordOptions this is the ENGINE's own click-track state, not
    // Mosh-owned MOSH_PROJECT intent. Every field is always present.
    click?: ClickSettings;
    // G2b — count-in / pre-roll bars before recording (0=off, 1=one bar, 2=two
    // bars). Mirrors session.project.countInBars (set_count_in writes it); ALWAYS
    // present, defaulting to 0. tracktion_engine plays an audible click through
    // the pre-roll and delays capture until the actual punch-in point.
    countInBars?: number;
    raveAvailable?: boolean;   // Route C.2 — anira build hosts the real-time RAVE insert
    singVoiceEnrolled?: boolean;  // FMS Phase-3 — ~/Library/Mosh/voice reference exists (locked-to-self)
    // Musical key (set_key command writes it; always defaulted on the backend).
    key: SessionKey;
    length?: number;
    editFile: string;
    dirty?: boolean;           // gap 1 — unsaved changes (drives auto-save; advisory in UI)
    // PRJ-FMT — cold-start refusal: the launch session file was made by a NEWER Mosh than
    // this build. A safe empty fallback is live; this is the blocking "please update Mosh"
    // reason the UI surfaces. Absent ⇒ the project loaded fine.
    loadError?: string;
    // A2 — the prior session ended uncleanly (crashed); autosave already restored the last
    // good save. Drives a one-time, dismissable recovery notice. Absent ⇒ clean last exit.
    recoveryAvailable?: boolean;
    // A3 — how many unsaved arrangement commands the crash-recovery journal can replay
    // (recover_session) to restore work done since the last save. 0 ⇒ nothing to replay
    // (the notice is purely informational).
    recoverableCount?: number;
    // CAP-001 — take WAVs the crashed session streamed to disk that no clip references.
    // Present only with recoveryAvailable; each is adoptable (decision "adopt": lands at
    // startSeconds on trackName through the normal import) or quarantinable (renamed in
    // place, never deleted). list_recording_residue answers the same shape anytime.
    recordingResidue?: RecordingResidueEntry[];
    // FS-T2 — third-party plugins implicated in a crash while the project was LOADING.
    // Present ⇒ the previous launch died mid-load with these being instantiated. Note this
    // is independent of recoveryAvailable: a load-time crash dies BEFORE the session.running
    // sentinel is written, so it reports a clean prior exit while being the worst case.
    pluginCrashSuspects?: string[];
    // The single plugin that taking safe mode will also quarantine (block_plugin). Empty
    // unless there is exactly ONE suspect — blocklisting is permanent, so with several
    // candidates Mosh skips them all but blocklists none. Backend-decided; never re-derived
    // in the UI.
    pluginQuarantineTarget?: string;
    // FS-T2 — the live Edit was loaded with third-party plugin nodes scrubbed out, so the
    // project is READ-ONLY (the backend refuses save(), including the 30s auto-save, rather
    // than overwrite the producer's plugin chain with the stripped version).
    safeModeActive?: boolean;
    // Step-2 item A — skill transactions a PREVIOUS run left unresolved. While this is present
    // the engine refuses every transactional skill batch, so the notice must be able to see it;
    // it needs no crash, so it is independent of recoveryAvailable. Absent when nothing blocks.
    unresolvedTransactions?: { count: number; ids: string[] };
    // Friends round 2 — an audio stall nobody dismissed yet (additive; absent when none).
    lastAudioStall?: AudioStallInfo;
    recentProjects?: { path: string; name: string }[]; // gap 2 — Recent list (newest-first)
    projectExtension?: string; // backend-owned project container extension (no leading dot)
    // SES-001 — the tempo MAP (additive; tempo/timeSig* above stay point 0).
    // curve: 1 = step (hold-then-jump), values in (-1,1) ramp to the next point.
    tempoMap?: { time: number; bpm: number; curve?: number }[];
    timeSigMap?: { time: number; numerator: number; denominator: number }[];
    // Ramps only: the engine-faithful fine sections (its own subdivision
    // boundaries), making the UI mapping exact-by-construction through a ramp.
    tempoSections?: { time: number; bpm: number }[];
    // Audio-engine gate + readout (wave: settings — MON-007 / FLY-004).
    audioEnabled?: boolean;
    bitDepth?: number;
    bufferSize?: number;
    outputLatencyMs?: number;
    // PRF-001 — multicore audio processing. availableCores is what the engine sees;
    // audioThreads is the RESOLVED count it actually uses (== availableCores when auto);
    // audioThreadsAuto shows "Auto (N)". A real preference (drives setNumThreads on the
    // parallel graph), not a cosmetic readout. Single-thread is threads=1.
    availableCores?: number;
    audioThreads?: number;
    audioThreadsAuto?: boolean;
    // Plugin delay compensation readout (MON-004): the whole-edit reported latency the
    // playback graph compensates (neural insert + all hosted plugins). Null context
    // (no audio device / idle engine) → latencyContextReady=false, label "PDC —".
    totalLatencySamples?: number;
    totalLatencyMs?: number;
    latencyContextReady?: boolean;
    // Monitoring round-trip latency (MON-003): hardware input + output latency, i.e. the
    // delay a performer hears through software input monitoring. 0 with no open device
    // (show "—"). Smaller buffer size lowers it; monitoring is software-only.
    roundTripLatencyMs?: number;
    roundTripLatencySamples?: number;
    // LAT-001 — the MEASURED round trip (calibrate_latency), distinct from the driver's
    // claim above. See LatencyCalibration.
    latencyCalibration?: LatencyCalibration;
    audioDeviceName?: string;
    /** The SYSTEM default output right now — may differ from audioDeviceName,
     *  because Mosh restores the device you last chose rather than following the
     *  system. Empty when nothing has enumerated devices yet (an honest unknown). */
    audioDeviceSystemDefault?: string;
    audioDeviceError?: string;
    /** Actual current CoreAudio readiness. Unlike audioEnabled, this detects a
     *  device that disappeared after startup. Absent on older native builds. */
    audioReady?: boolean;
    // PRJ-008 — per-project format / time-base intent (the export/format default +
    // timeline display base). Generic media-format values, persisted with the project;
    // each field falls back to the live device readout when unset.
    project?: {
      sampleRate: number;
      bitDepth: number;
      timeBase: "seconds" | "barsBeats";
      // G2b — the source of truth cmdSetCountIn writes to; mirrored to the
      // top-level session.countInBars above (like session.project.key vs
      // session.key). Additive/optional so this stays a non-breaking type change.
      countInBars?: number;
      // REC-001 — what a live MIDI take DOES, alongside the count-in that precedes it.
      // Every field is always present on the wire (the backend defaults them), so the
      // recording panel never has to tell "false" from "missing" — but the object itself
      // is optional here, because a snapshot from an older backend simply won't have it.
      recordOptions?: RecordOptions;
    };
  };
  tracks: Track[];
  transport: Transport;
  controller?: ControllerState;
  master?: { volumeDb: number; pan: number; plugins?: Plugin[] };
  buses?: Bus[];
  sections?: Section[];
  annotations?: Annotation[];
  audio?: AudioSelection;
  /** Optional AI tools present on this Mac (src/generative/AiTools.h), machine state.
   *  Absent on a backend that predates the gate: treat everything as available. */
  aiTools?: AiToolsSnapshot;
  /** Machine setting: whether newly loaded third-party effects run in their own process. */
  pluginHosting?: { mode: "inProcess" | "sandboxEffects"; available: boolean; appliesTo?: string };
  training?: TrainingState;
  /** MOSHI-LOOP — the recording loop, additive. Absent on a backend that predates it. */
  loop?: LoopState;
};

export type CommandResult<T = unknown> = {
  ok: boolean;
  command: string;
  data?: T;
  error?: string;
};

export type MoshEvent = { type: string; payload?: unknown };

// export_audio result data (IOX-002 / IOX-007). file/format/bitDepth/sampleRate
// echo the resolved render settings; format is a generic media format keyword.
export type ExportFormat = "wav" | "aiff" | "flac";
export type ExportResult = {
  file: string;
  format: ExportFormat;
  bitDepth: number;
  sampleRate: number;
  bytes: number;
  renderMode: string;
  // G1: export range (78) + delay-tail policy (81) — all optional/additive.
  range?: "full" | "loop" | "custom";
  rangeStart?: number;
  rangeEnd?: number;
  tail?: "cut" | "include";
  endAllowance?: number;
};

// get_command_log result (AGT-001): a read-only window over the canonical command
// log (mosh-log.jsonl). Most-recent-first, bounded by `limit`. `total` is the full
// count of parsed lines in the log (entries.length <= total).
export type CommandLogEntry = {
  ts?: number;
  seq?: number;
  command: string;
  ok: boolean;
  undoable: boolean;
  error?: string;
  // CAP-PRJ-005 — the undo point this command left the session at, as
  // "<sessionToken>:<transactionId>". ABSENT on lines written before the stamp shipped.
  // Two lines sharing a stamp is the normal case, not a bug: a command that opened no
  // undo transaction (set_metronome, a preference write) leaves the point where it was,
  // and every command inside one agent batch shares that batch's single transaction.
  txn?: string;
};
export type CommandLog = {
  entries: CommandLogEntry[];
  total: number;
  // CAP-PRJ-005 — where the session is NOW, and every point a jump can still reach.
  // Reachability is a property of the LIVE undo timeline, not of the log file: a point
  // undone past and then overwritten by a new edit, evicted as the history filled, or
  // stamped by an earlier process is simply not in this list.
  currentTxn?: string;
  restorableTxns?: string[];
};

/** A sandboxed plug-in's helper (sandbox design §7). `stopped` = it crashed or hung three
 *  times in a minute and now passes audio through dry until restart_plugin. */
export interface PluginSandbox {
  mode: "helper";
  state: "running" | "late" | "restarting" | "stopped";
  restarts: number;
  dryBlocks: number;
  pid?: number;
}
