// ── Browser dev-mock of the MoshOps contract ─────────────────────────────────
// An in-memory backend that implements the SAME execute_command + snapshot +
// events seam the C++ MoshOps exposes (docs/02_MOSHOPS_CONTRACT.md), so the React
// UI runs fully interactive in a plain browser (Vite dev) with no JUCE WebView.
//
// This exists ONLY to make the UI iterable with real DOM/CSS introspection — it
// is NOT the engine: bridge.ts enables it only in Vite development or explicit
// e2e mode when the real native backend is absent. Optimized e2e builds write to
// dist-e2e; production dist keeps MOCK_ENABLED false.
//
// Fidelity rule: the mock speaks the contract, not the engine. It returns the
// same { ok, command, data } envelopes, emits snapshot_invalidated on structural
// change and 30 Hz transport while playing, and keeps an undo/redo history — so
// behaviour the UI relies on is exercised, while audio/Tracktion concepts never
// appear (the swappable seam holds on the web side too).

import { scalePitchClasses } from "./ui/tuner";
import { NOTE_PC } from "./musicalKey";
import { OTT_AMOUNT_EPS, ottDynamicGainDb, ottMakeupDb, ottPreGainDb } from "./v3/panels/ott";
import { gateNextOpen } from "./v3/panels/gate";
import { xfMaxCuts, xfThreshold } from "./v3/panels/xfeedback";
import type { OutputRoute, AiToolsInstallStatus, AiToolsSnapshot, AiToolsStepId, Annotation, Snapshot, Clip, ClipGainPoint, LoopState, Track, Transport, CommandResult, RenderLayer, TrainingSource, TrainingState, MidiNote, Plugin, LyricSheet, LyricLine, PluginMeterReading } from "./types";
import type { MicrophonePermissionResult, MicrophonePermissionStatus, RemoteResult, RemoteStatus } from "./bridge";
import { syllablesForWord, countSyllables } from "./lyrics/flowMeter";
import { parseDrumPattern, normalizeDrumVelocity } from "./ui/drumPatternUtil";
import { TRACK_ICONS, isTrackIconName } from "./trackIconNames";
import { stepBeats } from "./ui/drumGrid";
import { transformVelocities, splitmix64 } from "./midi/velocityTransform";
import { transformNotes, type NoteTransformMode } from "./midi/noteTransform";
import { BUILTINS, mkParams, builtinParamDisplay, builtinParamSnap, mkBuiltinPlugin, mkBuiltinState, nextMockItemId, STATE_SPECS, applyNewInsertDefaults } from "./mock/builtins";
import { FOUR_OSC_PARAMS, FOUR_OSC_PRESETS, applyFourOscPreset, coerceSetting, fourOscFrom0to1, fourOscSetNorm } from "./mock/fourosc";
import {
  DEFAULT_KIT, MOCK_KITS, applyDrumLaneGains, importedPathFor, loadKitInto, mockFilePeaks, newSound,
  primarySampler, refreshSamplerViews, resetImportedPaths, sampleStem, soundIndexForNote, soundsOf,
} from "./mock/sampler";
import { trackPresetSlug } from "./mock/trackPresetSlug";
import { fixturePeaksForClip } from "./mock/fixturePeaks";
import { portfolioSeed } from "./mock/portfolioSeed";
import { freshSeed } from "./mock/freshSeed";

export const MOCK_ENABLED: boolean =
  typeof import.meta !== "undefined" &&
  Boolean(
    import.meta.env?.MODE === "development" ||
    import.meta.env?.MODE === "e2e" ||
    import.meta.env?.MODE === "test"
  );

// ── seed session ─────────────────────────────────────────────────────────────

const SR = 48000;
let clipSeq = 100;
let trackSeq = 10;
// Layers whose render has already been landed on the "Neural Renders" lane, so a second
// accept/bounce does not duplicate the clip (native guards the same way, via its internal
// landedClipId). Module-local rather than a snapshot field — see the accept_render branch.
const landedLayers = new Set<string>();
const nextClipId = () => String(++clipSeq);
// Skill Foundry Slice B, Task 1 — deterministic, UUID-SHAPED fixture take ids, mirroring
// native state/TakeIdentity.h's lowercase-dashed-uuid shape (so dev/e2e/tests can assert
// on the same "looks like a stable id" shape without depending on crypto.randomUUID()'s
// real randomness). Monotonic per mock instance; never reused, never reassigned.
let mockTakeIdSeq = 0;
const nextTakeId = (): string => {
  const hex = (++mockTakeIdSeq).toString(16).padStart(8, "0");
  return `${hex}-0000-4000-8000-000000000000`;
};
const nextTrackId = () => String(++trackSeq);
// Live 12's Space vs ⇧Space marker memory (mirrors MoshOps::cmdSetTransport)
let mockInsertMarker = 0;
let mockViaContinue = false;
// 2026-09-24 finding c — mirrors native's pendingMonitorModes_: a set_input_monitor
// received while recording is deferred here (trackId -> the requested mode) instead of
// applied immediately, and applied once the recording actually ends (finalizeMockRecording).
const mockPendingMonitor = new Map<string, Track["monitor"]>();
let sectionSeq = 3; // seed uses sec-1..3
const nextSectionId = () => "sec-" + ++sectionSeq;
let annotationSeq = 1; // seed uses ann-1
const nextAnnotationId = () => "ann-" + ++annotationSeq;
let issueSeq = 0;
type MockIssue = {
  id: string;
  description: string;
  severity: string;
  source: string;
  status: "inbox" | "triaged" | "fixed" | "dismissed";
  timestamp: number;
};
let mockIssues: MockIssue[] = [];

// G4b — fade curve name -> te::AudioFadeCurve::Type int (1..4), mirroring the native enum.
const FADE_CURVE_TYPE: Record<string, number> = { linear: 1, convex: 2, concave: 3, sCurve: 4 };

function parseMockClipGainPoints(input: unknown): { ok: true; points: ClipGainPoint[] } | { ok: false; error: string } {
  let value = input;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return { ok: false, error: "points string must be valid JSON" };
    }
  }
  if (!Array.isArray(value)) return { ok: false, error: "points must be an array" };
  if (value.length > 4096) return { ok: false, error: "points must contain at most 4096 items" };

  const points: ClipGainPoint[] = [];
  let previousT = 0;
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    if (item === null || typeof item !== "object")
      return { ok: false, error: "each point must be an object" };
    const record = item as Record<string, unknown>;
    const t = record.t;
    const gainDb = record.gainDb;
    const curve = record.curve;
    if (typeof t !== "number" || typeof gainDb !== "number" || !Number.isFinite(t) || !Number.isFinite(gainDb))
      return { ok: false, error: "point t and gainDb must be finite numbers" };
    if (Math.abs(t) > 604_800)
      return { ok: false, error: "point t must be within seven days of the visible clip start" };
    if (index > 0 && t <= previousT)
      return { ok: false, error: "points must be strictly ascending in t" };
    if (gainDb < -48 || gainDb > 6)
      return { ok: false, error: "point gainDb must be -48..+6" };
    if (curve !== undefined && (typeof curve !== "number" || !Number.isFinite(curve) || curve < -1 || curve > 1))
      return { ok: false, error: "point curve must be -1..1" };
    points.push(curve === undefined ? { t, gainDb } : { t, gainDb, curve });
    previousT = t;
  }
  return { ok: true, points };
}

// CAP-TRN-005 — te::DeviceManager::getDefaultAudioOutDeviceName(false), verbatim. The
// engine's findOutputDeviceWithName resolves this exact string to the current default
// wave out, so it is a routing VALUE, not a UI label — the mock has to spell it the same
// way the backend does or a round-trip through set_metronome would not match.
const DEFAULT_CLICK_OUTPUT = "(default audio output)";

function waveClip(name: string, start: number, length: number): Clip {
  return {
    id: nextClipId(),
    name,
    type: "wave",
    start,
    length,
    offset: 0,
    sourceFile: `/mock/${name}.wav`,
    sourceLength: length,
    hasRenderLayer: false,
    // G4b — default to 0/0 (linear) so the Clip tab's fade controls render deterministically.
    fadeInSec: 0,
    fadeOutSec: 0,
    fadeInType: 1,
    fadeOutType: 1,
    // clip-ops wave — default off, mirrors the native snapshot's unconditional serialization.
    reversed: false,
    autoCrossfade: false,
  };
}

function midiClip(name: string, start: number, length: number, notes: MidiNote[]): Clip {
  return { id: nextClipId(), name, type: "midi", start, length, offset: 0, hasRenderLayer: false, notes };
}

// A recognizable 4/4 rock pattern in GM drum pitches (kick 36 / snare 38 / closed-hat 42)
// so the lane renders as a real drum step-grid (isDrumClip → ClipDrumGrid). start/length
// are in BEATS within the clip (the renderers convert beats→seconds via the tempo map).
function drumPattern(bars: number): MidiNote[] {
  const notes: MidiNote[] = [];
  let i = 0;
  for (let bar = 0; bar < bars; bar++) {
    const b = bar * 4;
    notes.push({ i: i++, pitch: 36, start: b, length: 0.25, velocity: 112 });       // kick — beat 1
    notes.push({ i: i++, pitch: 36, start: b + 2, length: 0.25, velocity: 96 });     // kick — beat 3
    notes.push({ i: i++, pitch: 38, start: b + 1, length: 0.25, velocity: 104 });    // snare — backbeat
    notes.push({ i: i++, pitch: 38, start: b + 3, length: 0.25, velocity: 104 });    // snare — backbeat
    for (let h = 0; h < 8; h++) notes.push({ i: i++, pitch: 42, start: b + h * 0.5, length: 0.2, velocity: 64 }); // hats — 8ths
  }
  return notes;
}

// A simple melodic bass line. Pitches stay BELOW the GM drum range (36–49) so isDrumClip
// is false → the lane renders as MIDI note blocks (ClipMidi), not a drum grid.
function bassLine(bars: number): MidiNote[] {
  const roots = [28, 28, 33, 31]; // E1 · E1 · A1 · G1 (A-minor feel), all < 36
  const notes: MidiNote[] = [];
  let i = 0;
  for (let bar = 0; bar < bars; bar++) {
    const b = bar * 4;
    const p = roots[bar % roots.length];
    notes.push({ i: i++, pitch: p, start: b, length: 1.5, velocity: 102 });
    notes.push({ i: i++, pitch: p, start: b + 2, length: 1, velocity: 90 });
    notes.push({ i: i++, pitch: p + 2, start: b + 3, length: 0.5, velocity: 80 }); // passing tone (stays < 36, off the drum lanes)
  }
  return notes;
}

// REC-NO-INPUT dev/e2e fixture (declared before seedSnapshot, which reads it):
// ?mockNoInput=1 models a session with NO usable input (e.g. output on a
// mic-less loopback) — list_wave_inputs enumerates nothing, arm_track degrades
// EXACTLY like the engine (ok, applied:false, reason "no input device"), and
// set_transport record refuses with the engine's REC-NO-INPUT named error.
// ?mockNoInput=armed additionally pre-arms the first track — the
// stale-armed-after-device-switch case (arm skipped, the refusal does the talking).
const MOCK_NO_INPUT = new URLSearchParams(window.location.search).get("mockNoInput");
// ?mockSeed=<name> selects a seeded session other than the 3-track default (see seedSnapshot).
const MOCK_SEED = new URLSearchParams(window.location.search).get("mockSeed");
const MOCK_FRESH = MOCK_SEED === "fresh";

// ?mockFault=<comma list> — dev/e2e fault knobs for the Start page's failure paths. Read
// once at module load, like the knobs above. Each one models what the ENGINE does in that
// situation (same strings, same result shapes), never a UI-only shortcut:
//
//   mic-denied | mic-restricted | mic-timeout
//       The macOS microphone permission reads denied / restricted / timed-out (the
//       bridge's microphonePermissionStatus / requestMicrophonePermission route here),
//       and arm_track {armed:true} on any track answers ok:false with the engine's own
//       string (src/app/MacMicrophonePermission.h). loop_setup and new_project's vocal
//       template arm through the same rule, so they leave the lane unarmed.
//       With no mic fault the permission reads "granted", except under ?mockSeed=fresh,
//       where it reads "not-determined" until requested (then "granted").
//   speakers
//       The output device stays "MacBook Pro Speakers" even under ?mockSeed=fresh.
//   bpm-fail
//       detect_clip_bpm answers the engine's "cannot estimate BPM (unreadable or no pulse)".
//   bpm-half
//       detect_clip_bpm answers HALF the clip's true tempo, with confidence 0.2.
//   Both also reach detect_clip_analysis, in ITS shape: a beat with no pulse is not an
//   error there, it is ok with bpm 0 (bpm-fail); bpm-half is half the tempo, bpmConfidence 0.2.
//   key-fail
//       detect_clip_analysis hears no key (unpitched drums): ok, with key null.
//   key-unsure
//       detect_clip_analysis hears the key, but barely: confidence 0.4 and margin 0.01 over
//       the runner-up (a near coin toss). The pop-up asks rather than tells, and still fills
//       the menus with it (the owner's 2026-12-14 case).
//   analysis-slow
//       detect_clip_analysis answers 1.5 s late. Native listens on a worker (about 0.2 s for
//       a four-minute file) while the app stays usable; a refusal still answers at once,
//       because the clip is resolved before the worker starts.
//   pairing-fail
//       Starting phone pairing fails like native when the port is taken
//       (RemoteCompanionServer.cpp): ok:false, and store.startRemotePairing puts the error
//       into lastError.
//   pairing-short
//       A minted pairing token expires 3 s after it is minted (native: 5 min).
//   phone-connect
//       2 s after a pairing is minted, snapshot.loop.phoneConnected turns true (and stays
//       true), with a snapshot_invalidated + loop event so the UI notices.
//   route:speakers | route:headphones | route:unknown
//       snapshot.audio.outputRoute and the audio_route event report THIS route whatever the
//       output device is called (native reads the hardware, not the name: a USB interface
//       is "unknown", a television is "speakers"). Without it the route follows the name.
//   lost-autotune
//       apply_track_preset of the TUNED preset drops its moshAutoTune stage, as a project
//       saved before #794 came back from a relaunch.
const MOCK_FAULTS: ReadonlySet<string> = new Set(
  (new URLSearchParams(window.location.search).get("mockFault") ?? "")
    .split(",").map((f) => f.trim().toLowerCase()).filter(Boolean));
const mockFault = (name: string): boolean => MOCK_FAULTS.has(name);

// ?mockAudioStall=1 — a stall the last launch left behind (snapshot.session.lastAudioStall),
// for the audio-stall notice. Dev/e2e only, like the fixtures above.
const MOCK_AUDIO_STALL = new URLSearchParams(window.location.search).get("mockAudioStall") === "1";
const MOCK_STALL_FIXTURE = {
  id: "20261214-120000000Z-callback_stuck", at: "2026-12-14T12:00:00.000Z", kind: "callback_stuck" as const,
  reportPath: "/mock/logs/audio-stall-20261214-120000000Z-callback_stuck.txt", sinceMs: 1840,
  suspects: ["The God Particle"],
};

function seedSnapshot(): Snapshot {
  const base = withMockAudioStall(defaultSeed());
  // ?mockSeed=portfolio — the Song A showcase session (mock/portfolioSeed.ts): a real
  // song's stems drawn from their fixture peaks, a full arrangement, buses and chains.
  // ?mockSeed=fresh — a first launch on a fresh install (mock/freshSeed.ts).
  // Dev/e2e only, exactly like the other URL fixtures above.
  if (MOCK_SEED === "portfolio") return portfolioSeed(base);
  if (MOCK_FRESH) return freshSeed(base);
  return base;
}

function withMockAudioStall(s: Snapshot): Snapshot {
  if (MOCK_AUDIO_STALL) s.session.lastAudioStall = { ...MOCK_STALL_FIXTURE };
  return s;
}

function defaultSeed(): Snapshot {
  // Demo-accurate typed seed (dev/preview only): Drums = a drum step-grid (MIDI on a
  // drum track), Bass = MIDI note blocks, Keys = an audio waveform. 8s clips = 16 beats
  // = 4 bars at 120 BPM. Keep exactly 3 tracks (smoke asserts 3).
  const tracks: Track[] = [
    {
      id: nextTrackId(), index: 0, name: "Drums", type: "drum",
      volumeDb: 0, pan: 0, mute: false, solo: false, isInstrument: true,
      // REC-NO-INPUT fixture: ?mockNoInput=armed pre-arms this track (the
      // stale-armed-after-device-switch case — the record refusal does the talking).
      ...(MOCK_NO_INPUT === "armed" ? { armed: true } : {}),
      clips: [midiClip("loop", 0, 8, drumPattern(4))],
      plugins: [],
    },
    {
      id: nextTrackId(), index: 1, name: "Bass", type: "audio",
      volumeDb: -3, pan: 0, mute: false, solo: false, isInstrument: true,
      clips: [midiClip("sub", 0, 8, bassLine(4))],
      plugins: [],
    },
    {
      id: nextTrackId(), index: 2, name: "Keys", type: "audio",
      volumeDb: -6, pan: 0.2, mute: false, solo: false,
      clips: [waveClip("chords", 2, 6)],
      plugins: [],
    },
  ];
  return {
    schemaVersion: 1,
    session: {
      sampleRate: SR, tempo: 120, timeSigNumerator: 4, timeSigDenominator: 4,
      // SES-001 — the tempo MAP; point 0 IS the base tempo (set_tempo edits it,
      // remove_tempo_change refuses it), mirroring the native snapshot.
      tempoMap: [{ time: 0, bpm: 120, curve: 1 }],
      raveAvailable: true,   // Route C.2 — exercise the "+ RAVE" affordance in dev/e2e
      singVoiceEnrolled: false,  // FMS Phase-3 — dev/e2e exercise the not-enrolled copy
      metronome: false, countInBars: 0, length: 16, editFile: "/mock/session.mosh",
      // CAP-TRN-005 — the SAME defaults MoshOps::clickSettingsToVar returns for a project
      // that has never set them: engine level default 0.6, no bar emphasis, always
      // audible, no stored routing, built-in click samples, engine MIDI notes 37/76.
      click: {
        enabled: false, level: 0.6, levelMin: 0.2, levelMax: 1,
        emphasizeBars: false, recordingOnly: false,
        outputDevice: "", outputDeviceResolved: DEFAULT_CLICK_OUTPUT,
        defaultOutputDevice: DEFAULT_CLICK_OUTPUT,
        soundBig: "", soundSmall: "", midiNoteBig: 37, midiNoteSmall: 76,
      },
      // gap 2 — the Recent list the native snapshot carries (newest-first). Seeded so the
      // session picker and every Open-Recent surface have something real to render in dev
      // and e2e; kept in lockstep with `recentPaths` by syncRecents().
      recentProjects: [],
      audioEnabled: true, bitDepth: 24, bufferSize: 512,
      availableCores: 8, audioThreads: 8, audioThreadsAuto: true,
      // `explicit` (additive) is false until set_key names a tonic: the A minor here is a
      // default nobody chose (projectSettingsToVar, MoshOps.TempoProject.cpp).
      key: { tonic: "A", mode: "minor", explicit: false },
      // Dev/e2e boot fixture (no engine side — the failed-open state is HARDWARE):
      // ?mockAudioDead=1 seeds the DEGRADED session, so the Settings recovery
      // pickers + banner-clear flow are exercisable end-to-end. list_audio_devices
      // mirrors the engine while the error is set (enumerates regardless;
      // audioEnabled:false, empty selection); set_audio_device clears it.
      ...(new URLSearchParams(window.location.search).get("mockAudioDead") === "1"
        ? { audioEnabled: false,
            audioDeviceError: 'Audio device "External Headphones" could not open. Running WITHOUT audio — playback and recording are off. Press Retry.' }
        : {}),
      // REC-001 — seeded with the SAME defaults MoshOps::recordOptionsToVar returns for a
      // project that has never set them (overdub on, everything else off/none). A mock
      // that seeded something else would make the recording panel render one way in dev
      // and another way on a fresh real project.
      project: {
        sampleRate: 44100, bitDepth: 24, timeBase: "seconds", countInBars: 0,
        recordOptions: {
          overdub: true, replaceExisting: false, quantize: 0,
          quantizeLabel: "(none)", punchInOut: false, retrospectiveSeconds: 10,
        },
      },
    },
    tracks,
    transport: { playing: false, recording: false, position: 0, looping: false, loopStart: 0, loopEnd: 0 },
    master: { volumeDb: 0, pan: 0, plugins: [] },
    buses: [],
    sections: [
      { id: "sec-1", name: "Intro", startBeat: 0, endBeat: 8, color: "#9fe1cb" },
      { id: "sec-2", name: "Verse", startBeat: 8, endBeat: 24, color: "#b5d4f4" },
      { id: "sec-3", name: "Hook", startBeat: 24, endBeat: 40, color: "#f4c0d1" },
    ],
    annotations: [
      { id: "ann-1", text: "tighten this transition", beat: 24, color: "#ffd166", author: "you" },
    ],
  };
}

// A blank edit — what the native new_project (createEmptyEdit) yields: valid session
// scaffolding, no tracks, transport parked at zero. Reuses seedSnapshot for the
// session shape so the two stay in lockstep.
function emptySession(): Snapshot {
  const s = defaultSeed();
  s.tracks = [];
  s.buses = [];
  s.sections = [];
  s.annotations = [];
  s.transport = { playing: false, recording: false, position: 0, looping: false, loopStart: 0, loopEnd: 0 };
  return s;
}

// Project lifecycle. The native side persists a Recent list in <session>/last-project.json
// and swaps the whole edit on open; the mock kept `open_project`/`open_recent` as bare
// `ok(command)` no-ops, so any Recent UI was invisible in dev and untestable in e2e.
// Stashing snapshots by path means reopening a project actually restores its content,
// which is what makes "Start empty, then go back" provable.
const mockProjects = new Map<string, Snapshot>();
// A fresh install (?mockSeed=fresh) has nothing in Recent yet.
const seedRecentPaths = (): string[] =>
  MOCK_FRESH ? [] : ["/mock/session.mosh", "/mock/late-night.mosh", "/mock/demo-2.mosh"];
let recentPaths: string[] = seedRecentPaths();
// A shared (multiplayer) session is running: set by mp_create_session / mp_join_session,
// cleared by mp_leave_session. Native reads LockManager::isActive (rename_project refuses).
let mpActive = false;
const projectName = (p: string): string => (p.split("/").pop() ?? p).replace(/\.[^.]+$/, "");
function syncRecents(): void {
  snapshot.session.recentProjects = recentPaths.map((path) => ({ path, name: projectName(path) }));
}
/** Move `path` to the front of the Recent list (dedup'd), mirroring native rememberProject. */
function rememberProject(path: string): void {
  if (!path) return;
  recentPaths = [path, ...recentPaths.filter((p) => p !== path)].slice(0, 10);
}

let snapshot: Snapshot = seedSnapshot();
syncRecents();
let mockCorpusLines = 0; // §7 — simulates the cross-song style corpus growing on accept

// AGT-MEM (Phase-B memory lane, M1) — the agent-memory store, mirrored in-memory.
// The native store is real file I/O (src/moshops/AgentMemoryStore.h); the mock has
// no filesystem, so this is a plain in-process mirror of the SAME cap/eviction/
// explicit-protection contract (kept in lockstep by hand — no shared source with the
// C++ side, unlike DrumPattern.h/drumPatternUtil.ts, but the RULES are identical).
type AgentMemoryRecord = { ts: number; kind: string; explicit: boolean; item: unknown };
const AGENT_MEMORY_CAP = 500;
const AGENT_MEMORY_GLOBAL_KINDS = ["preference", "drum_pattern", "lyric_framework"] as const;
let mockAgentMemoryGlobal: Record<string, AgentMemoryRecord[]> = { preference: [], drum_pattern: [], lyric_framework: [] };
let mockAgentMemoryProject: AgentMemoryRecord[] = [];
let mockAgentMemoryTs = 0;   // a monotonic counter standing in for wall-clock ts (deterministic ordering in tests)

/** Mirrors AgentMemoryStore::decideEviction — see src/moshops/AgentMemoryStore.h for
 *  the full policy writeup. @p existing is oldest-first (push()-order), so "the
 *  oldest X" is simply the first matching index. */
function agentMemoryEvictIndex(
  existing: AgentMemoryRecord[],
  newExplicit: boolean,
  cap: number,
): { evictIndex: number; error?: string } {
  if (existing.length < cap) return { evictIndex: -1 };
  for (let i = 0; i < existing.length; i++) if (!existing[i].explicit) return { evictIndex: i };
  if (!newExplicit) return { evictIndex: -1, error: "memory full of explicit items -- remove one first" };
  return { evictIndex: 0 };   // every item is explicit AND the new one is explicit — evict the oldest explicit
}

/** Mirrors AgentMemoryStore::applyWrite: mutates @p existing in place; a rejected
 *  write leaves it completely unchanged. */
function agentMemoryApplyWrite(
  existing: AgentMemoryRecord[],
  record: AgentMemoryRecord,
  cap = AGENT_MEMORY_CAP,
): { ok: boolean; error?: string } {
  const d = agentMemoryEvictIndex(existing, record.explicit, cap);
  if (d.error) return { ok: false, error: d.error };
  if (d.evictIndex >= 0) existing.splice(d.evictIndex, 1);
  existing.push(record);
  return { ok: true };
}

/** Mirrors AgentMemoryStore::selectForRead: newest-first by ts (Array.prototype.sort
 *  is spec-guaranteed stable since ES2019), capped to @p limit (<=0 == no cap). */
function agentMemorySelectForRead(items: AgentMemoryRecord[], limit: number): AgentMemoryRecord[] {
  const sorted = [...items].sort((a, b) => b.ts - a.ts);
  return limit > 0 ? sorted.slice(0, limit) : sorted;
}

/** Mirrors the native validation: item must be present and either a non-empty string
 *  or a plain object (NOT an array — JUCE's var::isObject() excludes JSON arrays). */
function agentMemoryItemValid(item: unknown): boolean {
  if (item == null) return false;
  if (typeof item === "string") return item.trim().length > 0;
  return typeof item === "object" && !Array.isArray(item);
}

// G3 — mock audio routing. The current device selection (so set_audio_device shows
// up in the next list_audio_devices) and the enumerated wave inputs (so the
// per-track input picker has real choices and set_track_input can stick).
// A fresh install (?mockSeed=fresh) boots on headphones, so the Start page's speaker
// warning is opt-in through ?mockFault=speakers; every other seed keeps the speakers
// default existing specs rely on.
const seedAudioSel = () => ({
  type: "CoreAudio",
  outputDevice: MOCK_FRESH && !mockFault("speakers") ? "External Headphones" : "MacBook Pro Speakers",
  inputDevice: "MacBook Pro Microphone",
});
const mockAudioSel = seedAudioSel();

// ── The output route (native: src/audio/OutputRoute.h, MoshOps.AudioRoute.cpp) ──────
// Native asks CoreAudio; the mock's two outputs are both built-in devices, which native
// tells apart by name too, so the name is the whole model here. ?mockFault=route:<route>
// pins it for the cases a name cannot express.
/** The output the user last picked by hand ("" = never): snapshot.audio.intendedOutputDevice. */
let mockIntendedOutput = "";
export function mockOutputRouteFor(outputDevice: string): OutputRoute {
  for (const route of ["speakers", "headphones", "unknown"] as const)
    if (mockFault(`route:${route}`)) return route;
  const name = outputDevice.trim();
  if (/headphone/i.test(name)) return "headphones";
  if (/speakers?\b/i.test(name) || /^built-in output$/i.test(name)) return "speakers";
  return "unknown";
}
/** MoshOps::publishOutputRoute: "audio_route" when the route or the output's name moved,
 *  and no snapshot_invalidated with it. */
function mockRouteNow(): { outputRoute: OutputRoute; outputDevice: string } {
  const outputDevice = snapshot.session?.audioDeviceError ? "" : mockAudioSel.outputDevice;
  return { outputRoute: mockOutputRouteFor(outputDevice), outputDevice };
}
function publishMockOutputRoute(before: { outputRoute: OutputRoute; outputDevice: string }): void {
  const now = mockRouteNow();
  if (now.outputRoute !== before.outputRoute || now.outputDevice !== before.outputDevice)
    emit("audio_route", now);
}
/** Outputs that are unplugged right now: list_audio_devices leaves them out. The built-in
 *  speakers never go away. */
const mockUnpluggedOutputs = new Set<string>();
/** TEST-ONLY: the hardware changed under Mosh, as when headphones are pulled (JUCE falls
 *  back to the system default, here `outputDevice`) or plugged back in (Mosh re-opens the
 *  intended output). The open output becomes `outputDevice`. Nobody picked anything, so an
 *  intention on file is not touched; with none on file, the output that was LOST (pulled:
 *  no longer listed) becomes the intention, as native's lostOutputToAdopt does (friends
 *  round 2), so plugging it back in re-opens it. Emits audio_route exactly as native does. */
export function __mockOutputHardwareChangedForTests(outputDevice: string): void {
  const before = mockRouteNow();
  const previous = mockAudioSel.outputDevice;
  mockUnpluggedOutputs.delete(outputDevice);
  if (previous && previous !== outputDevice && mockOutputRouteFor(previous) !== "speakers") {
    mockUnpluggedOutputs.add(previous);
    if (!mockIntendedOutput) mockIntendedOutput = previous;   // implicit: the output JUCE lost
  }
  mockAudioSel.outputDevice = outputDevice;
  publishMockOutputRoute(before);
}
/** TEST-ONLY: an unplugged output is plugged back in. Mosh re-opens it only when it is the
 *  intended output (native restoreIntendedOutputIfDue); otherwise JUCE stays where it is.
 *  `restore: false` models a restore that did not happen (the probe failed): the output is
 *  listed again but the speakers stay open. */
export function __mockOutputReturnedForTests(outputDevice: string, opts: { restore?: boolean } = {}): void {
  mockUnpluggedOutputs.delete(outputDevice);
  if (opts.restore === false) { invalidate(); return; }
  if (mockIntendedOutput !== outputDevice || mockAudioSel.outputDevice === outputDevice) return;
  const before = mockRouteNow();
  mockAudioSel.outputDevice = outputDevice;
  publishMockOutputRoute(before);
  invalidate();
}
if (MOCK_ENABLED && typeof window !== "undefined") {
  (window as Window & { __moshMockOutputChangedForTests?: typeof __mockOutputHardwareChangedForTests })
    .__moshMockOutputChangedForTests = __mockOutputHardwareChangedForTests;
  (window as Window & { __moshMockOutputReturnedForTests?: typeof __mockOutputReturnedForTests })
    .__moshMockOutputReturnedForTests = __mockOutputReturnedForTests;
}

// ── the macOS microphone permission (dev/e2e) ─────────────────────────────────
// The bridge's microphonePermissionStatus / requestMicrophonePermission land here outside
// the WebView. Error strings are src/app/MacMicrophonePermission.h's, verbatim: the same
// string the engine's arm_track refusal carries, which is what the UI matches on.
const MIC_ERRORS: Partial<Record<MicrophonePermissionStatus, string>> = {
  denied: "Microphone access is off for Mosh. Enable it in System Settings > Privacy & Security > Microphone, then arm the track again.",
  restricted: "Microphone access is not available on this Mac.",
  "timed-out": "The microphone permission request did not finish. Playback remains available; arm the track again to retry.",
};
/** The permission's state at boot: a mic fault wins; a fresh install has not been asked. */
function seedMicPermission(): MicrophonePermissionStatus {
  if (mockFault("mic-denied")) return "denied";
  if (mockFault("mic-restricted")) return "restricted";
  if (mockFault("mic-timeout")) return "timed-out";
  return MOCK_FRESH ? "not-determined" : "granted";
}
let mockMicPermission: MicrophonePermissionStatus = seedMicPermission();
const micResult = (): MicrophonePermissionResult => {
  const error = MIC_ERRORS[mockMicPermission];
  return error ? { status: mockMicPermission, error } : { status: mockMicPermission };
};
export function mockMicrophonePermissionStatus(): MicrophonePermissionResult {
  return micResult();
}
/** macOS asks once: an undecided permission becomes granted (the singer chose OK); a
 *  decided one answers as it is. A timed-out request stays timed out under the fault. */
export function mockRequestMicrophonePermission(): MicrophonePermissionResult {
  if (mockMicPermission === "not-determined") mockMicPermission = "granted";
  return micResult();
}
/** The arming rule arm_track, loop_setup and the vocal template share (MoshEngine::
 *  activateAudioInput): a refused permission is an error with the engine's string; no
 *  input device is ok-but-not-applied ("no input device"); otherwise the arm sticks. An
 *  undecided permission is asked for by the arm itself, and the mock's singer says OK. */
function mockArmOutcome(): { error: string } | { applied: false; reason: string } | { applied: true } {
  if (mockMicPermission === "not-determined") mockMicPermission = "granted";
  const error = MIC_ERRORS[mockMicPermission];
  if (error) return { error };
  if (MOCK_NO_INPUT) return { applied: false, reason: "no input device" };
  return { applied: true };
}
const MOCK_WAVE_INPUTS = [
  { deviceID: "in-1-2", name: "Input 1-2", enabled: true, isStereoPair: true },
  { deviceID: "in-3-4", name: "Input 3-4", enabled: true, isStereoPair: true },
  { deviceID: "in-5", name: "Input 5", enabled: false, isStereoPair: false },
];
// CTL-001 — mock MIDI inputs so the v2 inspector's per-instrument MIDI-input picker
// has real choices and set_track_input can route one (list_midi_inputs enumeration).
const MOCK_MIDI_INPUTS = [
  // REC-002 — the backend publishes a virtual MIDI input under exactly this name, so the
  // computer keyboard is routable and recordable like any other controller. Listed FIRST
  // because it is the one every user has (a laptop with no hardware still gets it).
  { deviceID: "midi-mosh-kbd", name: "Mosh Keyboard", alias: "Mosh Keyboard", enabled: true, monitor: "automatic" as const },
  { deviceID: "midi-akai", name: "Akai MPK Mini", alias: "Akai MPK Mini", enabled: true, monitor: "automatic" as const },
  { deviceID: "midi-iac", name: "IAC Driver Bus 1", alias: "IAC Driver Bus 1", enabled: true, monitor: "automatic" as const },
  { deviceID: "midi-launchkey", name: "Launchkey 49", alias: "Launchkey 49", enabled: false, monitor: "off" as const },
];
// RTG-002 — hardware output destinations (so the per-track output picker has real
// device choices and set_track_output's deviceID form can stick in dev/e2e).
const MOCK_OUTPUT_DEVICES = [
  { deviceID: "out-1-2", name: "MacBook Pro Speakers", enabled: true },
  { deviceID: "out-3-4", name: "External Headphones", enabled: true },
];
const clone = (s: Snapshot): Snapshot => JSON.parse(JSON.stringify(s)) as Snapshot;
function scheduleMock(callback: () => void, delayMs: number) {
  globalThis.setTimeout(callback, delayMs);
}
const history: Snapshot[] = [];
const future: Snapshot[] = [];
// CAP-PRJ-005 — the undo-transaction mirror, mirroring MoshOps exactly so a UI wired
// against the mock behaves the same against the engine. `history` is the mock's undo
// stack and `future` its redo stack, so the timeline is one list oldest → newest with a
// cursor at history.length. Ids are minted per module load and never reused; the token
// scopes them the way the native per-process token does.
const MOCK_HISTORY_TOKEN = "mockhist";
let mockTxnIds: number[] = [];
let mockNextTxnId = 1;
const mockHistoryTxn = () =>
  `${MOCK_HISTORY_TOKEN}:${history.length > 0 ? (mockTxnIds[history.length - 1] ?? 0) : 0}`;
const mockRestorableTxns = () => [
  `${MOCK_HISTORY_TOKEN}:0`,
  ...mockTxnIds.map((id) => `${MOCK_HISTORY_TOKEN}:${id}`),
];
// Agent batch grouping (mirrors the backend batch_begin/batch_end): while a batch
// is open, per-command pushUndo() is suppressed so the whole batch is ONE undo step.
let inBatch = false;
/** What the legacy (id-less) batch_begin pushed, so a batch that changed nothing can be
 *  taken back at batch_end. Natively that batch is lazy (JUCE opens the transaction with
 *  the first action), so an empty one is no undo step and keeps the redo tail. */
let mockLegacyBatch: { depth: number; before: string; future: Snapshot[]; txnIds: number[] } | null = null;
// A panel drag's undo window, as MoshOps::joinGestureTxn keeps it: the gesture id that owns
// the newest undo step, that step's txn id, and the time of the gesture's last call. See
// gestureUndoStep().
let mockGesture: { id: string; txn: number; at: number } | null = null;
const GESTURE_IDLE_MS = 3000;   // MoshOps::kGestureIdleMs
// Set by a command that ran but opened no undo step (a set_plugin_state to the value it
// already has), so its command-log line says undoable:false, as MoshOps::logLine does.
let mockOpenedNoTxn = false;

// ── FS-B2a — the agent batch-TRANSACTION contract, mirrored ──────────────────
// docs/archive/first-stranger-program-2026-08-23/lanes/fs-b2.md. The mock implements the SAME semantics as
// MoshOps so `runSkill` runs unchanged against both, which is what makes "one B2 reference
// skill passes the same harness against both the mock and a real engine" literally true of
// one code path rather than two lookalike ones.
//
// Exactness is easier here than in the engine and that is FINE — the mock's undo stack is
// whole-snapshot clones, so "restore the pre-state" is a clone swap. The engine earns it
// with undo-head ownership plus a fingerprint. Both must AGREE on the observable contract,
// which is what the vitest suite pins.
type MockTxnEntry = {
  requestId: string;
  command: string;
  state: "pending" | "applied" | "failed";
  envelopeDigest: string;
  result?: CommandResult;
};
type MockTxn = {
  id: string;
  name: string;
  status: "open" | "failed" | "committed" | "rolled_back" | "needs_recovery";
  failureCode?: string;
  manifestDigest: string;
  preFingerprint: string;
  preState: Snapshot;
  revisionAtBegin: number;
  nextIndex: number;
  entries: MockTxnEntry[];
};
let mockTxn: MockTxn | null = null;

// Producer bounded-request lifecycle — the mirror of MoshOps.AgentRequest.cpp. A request is
// reserved (prepared), applied as ONE batch_* transaction, then committed / rolled back, and
// may be undone only while it is still the undo head. Fail-closed like the engine: the same
// refusals, the same identity checks, no invented success.
type MockAgentRequest = {
  requestId: string; projectId: string; status: string; appliedCount: number;
  payloadDigest: string; patchDigest: string; transactionId: string;
  results: CommandResult[]; historyDepth: number;
};
const mockAgentRequests = new Map<string, MockAgentRequest>();
const MOCK_AGENT_PROJECT = "mock-project";
const MOCK_AGENT_EPOCH = "mock-epoch";
const MOCK_AGENT_ALLOWED = new Set(["set_track_volume", "set_plugin_param", "bypass_plugin"]);
const mockAgentIdValid = (id: string): boolean => id.length > 0 && id.length <= 128 && /^[A-Za-z0-9_.-]+$/.test(id);
function mockAgentRequestStatus(r: MockAgentRequest, replayed = false): Record<string, unknown> {
  const undoable = r.status === "committed" && !inBatch && history.length > 0 && history.length === r.historyDepth;
  return {
    requestId: r.requestId, projectId: r.projectId, status: r.status, appliedCount: r.appliedCount,
    undoable, replayed, inProgress: false,
    ...(r.results.length ? { results: r.results.map((x) => ({ command: x.command, ok: x.ok, ...(x.error ? { error: x.error } : {}) })) } : {}),
  };
}
let mockRevision = 0;

/** The mock's stand-in for the engine's canonical fingerprint: the same idea (a stable
 *  digest of the session minus declared volatile fields), not the same bytes — the two are
 *  never compared to each other, only each to its own captured pre-state. */
function mockFingerprint(s: Snapshot): string {
  const stable = JSON.parse(JSON.stringify(s)) as Record<string, unknown>;
  delete stable.transport; // playhead / play state — 30 Hz, not song content
  delete stable.controller;
  delete stable.audio;
  const session = stable.session as Record<string, unknown> | undefined;
  if (session) {
    for (const k of ["dirty", "audioEnabled", "sampleRate", "audioDeviceName", "editFile"])
      delete session[k];
  }
  return sortedJson(stable);
}

/** Key-order-independent serialization, so a rebuilt object still matches. */
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${sortedJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const mockManifestDigest = (name: string, manifest: readonly unknown[]): string =>
  sortedJson([name, manifest]);

// Mirrors src/moshops/TransactionSafe.h. A DIVERGENCE HERE IS A BUG, and it is guarded:
// txnSafeRegistry.test.ts parses the C++ registry and requires this list to equal it, so
// the mock cannot quietly admit something the engine refuses (or vice versa).
const MOCK_TXN_SAFE = new Set([
  "set_track_volume", "set_track_pan", "set_track_mute", "set_track_solo", "set_track_active",
  "create_track", "rename_track", "set_track_color", "set_track_icon", "move_track", "remove_track", "set_track_type",
  "move_clip", "trim_clip", "split_clip", "consolidate_clips", "crop_clip", "bounce_track", "freeze_track", "unfreeze_track", "remove_clip", "rename_clip",
  "promote_take_region",
  "duplicate_clip", "set_clip_mute", "set_clip_gain", "write_clip_gain_curve", "set_clip_fade",
  "set_clip_loop", "set_clip_reverse", "set_clip_crossfade", "normalize_clip",
  "stretch_clip", "set_clip_warp",
  "add_midi_clip", "add_note", "set_note", "remove_note", "quantize_notes", "transform_velocities", "transform_notes", "resolve_note_overlaps",
  "add_drum_pattern", "assign_sample", "set_drum_lane", "load_drum_kit",
  "load_plugin", "load_builtin", "remove_plugin", "reorder_plugin",
  "set_plugin_param", "bypass_plugin",
  "set_track_automation_mode", "write_automation_curve",
  "add_automation_point", "remove_automation_point", "set_automation_point",
  "clear_automation",
  "create_bus", "add_send", "set_send_level", "set_send_mute", "set_send_pan",
  "set_send_pre_fader", "remove_send",
  "set_tempo", "set_time_signature",
  "create_section", "rename_section", "move_section", "remove_section",
  "create_lyric_sheet", "set_lyric_line", "set_lyric_constraint", "remove_lyric_line",
]);

// Mirrors the engine's central FREEZE GUARD (MoshOps.cpp executeImpl): on a frozen
// track these clip-content / device mutations refuse with "track is frozen".
// Whole-clip structure (move/duplicate/remove/rename), mixer and project ops stay
// allowed — Live's rule. A DIVERGENCE HERE IS A BUG (same class as MOCK_TXN_SAFE).
const MOCK_FROZEN_LOCKED = new Set([
  "add_note", "set_note", "remove_note", "quantize_notes", "transform_velocities", "transform_notes",
  "consolidate_clips", "crop_clip", "split_clip", "trim_clip", "set_clip_loop",
  "promote_take_region",
  "set_clip_gain", "write_clip_gain_curve", "set_clip_fade", "set_clip_reverse", "set_clip_crossfade",
  "normalize_clip", "set_clip_warp", "stretch_clip",
  "load_plugin", "load_builtin", "remove_plugin", "reorder_plugin",
  "set_plugin_param", "bypass_plugin", "open_plugin_editor", "apply_track_preset",
  "set_track_automation_mode", "write_automation_curve",
  "add_automation_point", "set_automation_point", "remove_automation_point",
  "clear_automation", "replace_instrument", "hot_swap_instrument",
]);

// Mirrors TransactionSafe.h's readOnlyDuringTransaction(): reads stay available while a
// transaction is open (the exclusion window bounds mutation, not reading).
const MOCK_TXN_READS = new Set([
  "batch_status",
  "get_clip_peaks", "file_peaks", "get_command_log", "get_plugin_blocklist",
  "list_plugins", "list_builtins", "list_takes", "list_directory",
  "list_audio_devices", "list_midi_inputs", "list_wave_inputs",
  "list_track_outputs", "list_rave_models", "list_training_sources", "list_drum_kits",
  "list_presets", "list_palette",
  "list_colors", "list_loras", "list_transform_targets",
  "agent_memory_read", "get_lyric_corpus_stats", "get_rhymes",
  "mp_serialize_track", "mp_serialize_project", "mp_sync_locks",
  // Live note audition — transient sound, no mutation. Mirrors TransactionSafe.h so a
  // keypress still works while an agent transaction is open (asserted byte-equal by
  // txnSafeRegistry.test.ts).
  "audition_note", "all_notes_off",
  // "Hear the scale" — the same: a sound over the beat, no Edit state, no beginTxn.
  "preview_scale",
  // LoRA Lab audition — renders a candidate adapter to a file and mutates no Edit
  // state, so listening to takes stays possible while an agent transaction is open.
  "render_lora_take", "promote_lora_checkpoint",
  // MOSHI-LOOP — the phone pad polls loop_state every 200 ms (5 Hz); blocking it
  // for the length of a skill run would freeze the phone on stale state.
  "loop_state",
  // The audio-stall notice's Dismiss: one acknowledgement line in this Mac's logs.
  "dismiss_audio_stall",
]);

function mockTxnStatusData(t: MockTxn): Record<string, unknown> {
  return {
    found: true,
    transactionId: t.id,
    name: t.name,
    status: t.status,
    ...(t.failureCode ? { failureCode: t.failureCode } : {}),
    revisionAtBegin: t.revisionAtBegin,
    revision: mockRevision,
    preFingerprint: t.preFingerprint,
    fingerprint: mockFingerprint(snapshot),
    manifestCount: t.entries.length,
    applied: t.entries.filter((e) => e.state === "applied").length,
    canCommit:
      t.status === "open" &&
      t.nextIndex >= t.entries.length &&
      !t.entries.some((e) => e.state === "failed"),
    canRollback: t.status === "open" || t.status === "failed",
    entries: t.entries.map((e, index) => ({
      index,
      requestId: e.requestId,
      command: e.command,
      state: e.state,
      ...(e.result ? { result: e.result } : {}),
    })),
  };
}

// ── event bus (mirrors window.__JUCE__.backend on the real side) ─────────────

type Listener = (payload: unknown) => void;
const listeners = new Map<string, Set<Listener>>();

// Mock command log (drives the CommandLog panel). Read-only commands don't log.
const cmdLog: { command: string; ok: boolean; undoable: boolean; ts: number; txn: string }[] = [];
/** The last preview_scale start the UI sent, cleared by its stop. preview_scale is READONLY,
 *  so it is not in window.__moshCmdTrace; e2e reads this (dev-only, like that trace) to pin
 *  what "Hear the scale" asked for. The mock has no audio: this is what was asked, not heard. */
type MockScaleAsked = { tonic: string; mode: string; bpm: number; clipId?: string } | null;
function setMockScaleAsked(asked: MockScaleAsked): void {
  if (typeof window !== "undefined") (window as unknown as { __moshScalePreview?: MockScaleAsked }).__moshScalePreview = asked;
}
const READONLY = new Set(["get_snapshot", "get_clip_peaks", "file_peaks", "audition_file", "stop_audition", "preview_scale", "get_command_log", "list_plugins", "list_builtins", "list_colors", "list_loras", "list_rave_models", "list_audio_devices", "list_wave_inputs", "list_midi_inputs", "list_track_outputs", "list_takes", "list_training_sources", "training_job_status",
  "detect_clip_analysis",  // native writes no log line for it: the first-beat dialog's read must not look like an edit
  "agent_memory_read"]);   // AGT-MEM — reads are never logged, same posture as get_lyric_corpus_stats/get_rhymes
/** set_transport's loop fields, as MoshOps::cmdSetTransport applies them: `loop` sets the flag,
 *  and loopStart/loopEnd set the range whenever BOTH are present, independently of the flag.
 *  (The mock's older form — a `loop` flag carrying either bound on its own — still applies.) */
function applyMockLoopArgs(next: Transport, args: Record<string, unknown>): void {
  if ("loop" in args) next.looping = Boolean(args.loop);
  if (("loopStart" in args && "loopEnd" in args) || "loop" in args) {
    next.loopStart = num(args.loopStart, next.loopStart);
    next.loopEnd = num(args.loopEnd, next.loopEnd);
  }
}

const NON_UNDOABLE = new Set(["set_transport", "set_key", "arm_track", "stop_recording", "set_input_monitor", "undo", "redo", "jump_to_history", "save", "reload", "new_project", "render_layer", "reset_render_layer", "open_plugin_editor", "restart_plugin", "restart_master_plugin", "set_plugin_hosting", "export_audio", "mark_take", "import_training_source", "approve_training_source", "build_training_corpus", "submit_training_job", "cancel_training_job", "import_lora_adapter", "get_rhymes", "render_lora_take", "promote_lora_checkpoint", "save_track_preset", "delete_track_preset", "set_default_track_preset",
  "complete_lyrics", "fill_lyric_gap", "suggest_next_line", "regenerate_lyric",
  "cancel_lyric_job", "reject_lyric_proposal", "analyze_lyrics", "get_lyric_corpus_stats",
  "agent_memory_write", "agent_memory_delete", "agent_memory_clear",
  "report_issue", "list_issues", "update_issue", "export_issue", "attach_issue_file",
  "dismiss_audio_stall",   // the stall notice's ack (native logs it undoable:false)
  // MOSHI-LOOP — the loop's preferences and transport verbs. loop_keep / loop_again are
  // deliberately absent: each opens one real transaction over the clip it moves.
  "loop_setup", "loop_navigate", "loop_home", "loop_lead_in",
  "loop_record", "loop_stop", "loop_hear", "loop_play_all"]);  // accept_lyric_proposal IS undoable

// AL-017 — fail-closed default. A command the mock does NOT explicitly case must not
// silently report success: for a MUTATING command that means the dev/e2e UI looks like
// it worked while nothing changed, hiding real UI-test gaps (paste_clip is the canonical
// example). The `default` case therefore ERRORS on any unmodeled command, EXCEPT the ones
// below — intentional native-only / read-only passthroughs the dev UI degrades around
// gracefully (these mirror the non-mutating entries of bridge.mock.test.ts's ALLOWLIST;
// give any of them a real case when dev-mode fidelity matters).
const DEFAULT_OK = new Set([
  "import_clip_data",  // bytes-over-bridge is native-only; dev imports via import_clip
  "recover_session",   // A3 crash recovery — native-only (no dev-mock crash journal)
  "discard_recovery",  // "
  // FS-T2 plugin-crash safe mode — native-only for the same reason: it reloads the real
  // .tracktionedit with third-party plugin nodes scrubbed out, and the dev mock hosts no
  // plugins and has no project file to reload.
  "open_without_plugins",
]);
const PROJECT_REPLACEMENTS = new Set([
  "new_project", "open_project", "open_recent", "reload", "recover_session", "open_without_plugins",
]);

// LYR-001 — a tiny deterministic rhyme map so the rhyme tool returns something in
// browser dev / e2e (the real path is the phonology service). Suffix fallback keeps
// it non-empty for unknown words.
const MOCK_RHYMES: Record<string, string[]> = {
  flame: ["name", "blame", "game", "frame", "same", "claim", "aim", "tame"],
  cat: ["hat", "bat", "rat", "sat", "flat", "mat", "that", "chat"],
  light: ["night", "sight", "fight", "right", "tight", "bright", "might"],
  back: ["track", "rap", "attack", "stack", "black", "crack", "rack"],
  flow: ["go", "low", "show", "know", "glow", "slow", "though"],
};
function mockRhymes(word: string, maxN: number, syllables: number) {
  const base = MOCK_RHYMES[word.toLowerCase()] ?? [`${word}er`, `${word}in`, `${word}o`];
  return base
    .map((w) => ({ word: w, syllables: syllablesForWord(w), grade: "perfect" as const }))
    .filter((c) => syllables <= 0 || c.syllables === syllables)
    .slice(0, maxN > 0 ? maxN : 50);
}

// L2 — deterministic mock generation for browser dev / e2e (the real loop is the
// service). Builds plausible, constraint-flavoured proposals; the rhyme group's anchor
// (an earlier line's end word) drives the candidate end words.
const FILLER = ["over", "alone", "again", "inside", "tonight", "rising"];
const isGap = (t: string) => /^_{2,}$/.test(t);
// The group's rhyme anchor = the first group line's FIXED end word (final text last
// word, or the seed's last token when it's a word, not a gap).
function mockGroupAnchor(sheet: LyricSheet, group: string): string {
  for (const l of sheet.lines) {
    if (l.rhymeGroup !== group) continue;
    const txt = (l.text || "").trim();
    if (txt) return (txt.split(/\s+/).pop() ?? "").replace(/[^A-Za-z']/g, "");
    const toks = (l.seedText || "").split(/\s+/).filter(Boolean);
    if (toks.length && !isGap(toks[toks.length - 1])) return toks[toks.length - 1].replace(/[^A-Za-z']/g, "");
  }
  return "";
}
// Mirror the real assembler: keep the producer's words, fill interior gaps with
// filler, and only APPEND a rhyme end word when the line ends in a gap (else keep
// the fixed end).
function mockProposals(line: LyricLine, sheet: LyricSheet) {
  const anchor = line.rhymeGroup ? mockGroupAnchor(sheet, line.rhymeGroup) : "";
  const ends = (anchor && MOCK_RHYMES[anchor.toLowerCase()]) || ["flow", "time", "grind", "light"];
  const toks = (line.seedText || "").split(/\s+/).filter(Boolean);
  const ownEnd = toks.length === 0 || isGap(toks[toks.length - 1]);
  const out = [];
  for (let v = 0; v < 3; v++) {
    const words: string[] = [];
    toks.forEach((tk, i) => {
      if (isGap(tk)) { if (i !== toks.length - 1) words.push(FILLER[(v + i) % FILLER.length]); }
      else words.push(tk);
    });
    const end = ownEnd ? ends[(v + (line.regen ?? 0)) % ends.length] : words[words.length - 1] ?? "";
    if (ownEnd) words.push(end);
    const text = words.join(" ").replace(/\s+/g, " ").trim();
    const rhymeOk = ownEnd ? !!anchor : true;
    out.push({ text, endWord: end, syllables: countSyllables(text), passes: true,
               syllableOk: true, rhymeOk, grade: ownEnd ? (anchor ? "slant" : "free") : "anchor", score: 1 - v * 0.1 });
  }
  return out;
}
function mockFillable(l: LyricLine): boolean {
  return !l.locked && (!l.text.trim() || /_{2,}/.test(l.seedText));
}
// L1 — deterministic mock phonology analysis (the real path is the service). Mirrors the
// shape of core.analyze: per-word slots, a per-line stress contour, the rhyme grade vs the
// group anchor. Stress alternates (X x X …) — a plausible stand-in for the precise contour.
function mockRhymeGrade(end: string, anchor: string): string {
  if (!anchor || !end) return "free";
  if (end.toLowerCase() === anchor.toLowerCase()) return "anchor";
  const a = end.toLowerCase().replace(/[^a-z]/g, "");
  const b = anchor.toLowerCase().replace(/[^a-z]/g, "");
  if (a.slice(-2) === b.slice(-2)) return "perfect";
  if (a.slice(-1) === b.slice(-1)) return "slant";
  return "none";
}
function mockAnalysis(line: LyricLine, sheet: LyricSheet) {
  const txt = (line.text || "").trim();
  const seed = line.seedText || "";
  const hasGap = /_{2,}/.test(seed);
  const analyzed = txt ? "text" : seed.trim() ? "seed" : "empty";
  const content = txt || (seed.split(/\s+/).filter((t) => t && !isGap(t)).join(" "));
  const wordToks = content.split(/\s+/).filter(Boolean);
  const words = wordToks.map((w) => {
    const n = syllablesForWord(w);
    return { w, syllables: n, stress: Array.from({ length: n }, (_, i) => (i === 0 ? "X" : "x")).join(""), inDict: true };
  });
  const syllables = words.reduce((s, x) => s + x.syllables, 0);
  const target = line.syllableTarget > 0 ? line.syllableTarget : (sheet.grid === "1/4" ? 4 : sheet.grid === "1/8" ? 8 : 16);
  const tol = line.syllableTol || 1;
  const endWord = wordToks.length ? wordToks[wordToks.length - 1].replace(/[^A-Za-z']/g, "") : "";
  const anchor = line.rhymeGroup ? mockGroupAnchor(sheet, line.rhymeGroup) : "";
  const isAnchor = !!anchor && !!endWord && endWord.toLowerCase() === anchor.toLowerCase();
  const grade = isAnchor ? "anchor" : mockRhymeGrade(endWord, anchor);
  const rhymeOk = isAnchor || !anchor || !endWord || grade === "perfect" || grade === "slant";
  return {
    syllables, target, tol, syllableOk: Math.abs(syllables - target) <= tol, endWord,
    rhymeGroup: line.rhymeGroup || "", rhymeAnchor: anchor, rhymeGrade: grade, rhymeOk,
    stress: words.map((x) => x.stress).join(""), words, hasGap, analyzed,
    complete: analyzed === "text" && !hasGap, endInDict: !!endWord,
  };
}
function mockAnalysisFingerprint(sheet: LyricSheet): string {
  return JSON.stringify({
    grid: sheet.grid,
    topic: sheet.topic,
    mood: sheet.mood,
    explicit: sheet.explicit,
    rhymeStrictness: sheet.rhymeStrictness,
    styleBias: !!sheet.styleBias,
    lines: sheet.lines.map((line) => ({
      index: line.index,
      role: line.role,
      seedText: line.seedText,
      text: line.text,
      syllableTarget: line.syllableTarget,
      syllableTol: line.syllableTol,
      stress: line.stress,
      rhymeGroup: line.rhymeGroup,
      rhymeStrictness: line.rhymeStrictness,
      locked: line.locked,
    })),
  });
}
function clearAnalysisIfChanged(sheet: LyricSheet, before: string): void {
  if (mockAnalysisFingerprint(sheet) !== before)
    sheet.lines.forEach((line) => { delete line.analysis; });
}
/** transport.startMarker (friends round 2), derived as native's transportToVar: the insert
 *  marker while playing or recording, the playhead when stopped (play starts there). */
function stampStartMarker(t: Transport): void {
  t.startMarker = t.playing || t.recording ? mockInsertMarker : t.position;
}
function emit(type: string, payload?: unknown) {
  if (type === "transport" && payload && typeof payload === "object" && "position" in payload)
    stampStartMarker(payload as Transport);
  const ls = listeners.get("mosh_event");
  if (ls) for (const fn of ls) fn({ type, payload });
  // Every way a recording ends publishes the transport: that is where the "rec_wave" rail
  // says `ended` (the engine's timer does it on the tick after the transport leaves record).
  if (type === "transport") mockRecWaveStopEdge();
}

// ── The "rec_wave" rail: the take being recorded, drawn as it grows ──────────
// The engine reads Tracktion's recording thumbnail and sends 40 ms (min, max) bins, each
// once (src/moshops/MoshOps.RecWave.cpp). The mock has no audio, so it invents the bins,
// but keeps the rail's contract exactly: one take per recording lane, a `key` that changes
// with every new take (Keep and Again restart inside one command, with no `ended` between),
// the recording `file` that the landed clip then carries as its `sourceFile`, an announcing
// frame before the first bin, and one `ended` when the transport leaves record.
const MOCK_REC_SEC_PER_BIN = 0.04;
interface MockRecTake { key: string; file: string; startSec: number; sent: number }
const mockRecTakes = new Map<string, MockRecTake>();
let mockRecSeq = 0;
let mockRecRolling = false;
/** The playback tick's last reading of loopCountingIn(), for its falling edge. */
let mockLoopWasCountingIn = false;

/** The lanes a take is being recorded onto right now: the Takes lane for a loop pass,
 *  otherwise every armed audio track (the same lanes finalizeMockRecording lands on). */
function mockRecordingLanes(): Track[] {
  if (!snapshot.transport.recording) return [];
  if (mockLoop.current) {
    const takes = loopTakesTrack();
    return takes ? [takes] : [];
  }
  return snapshot.tracks.filter((track) => track.armed && !track.isInstrument);
}

function emitRecWave(): void {
  if (!snapshot.transport.recording) return;
  mockRecRolling = true;
  const lanes = mockRecordingLanes();
  const pos = snapshot.transport.position;
  for (const id of [...mockRecTakes.keys()])
    if (!lanes.some((lane) => lane.id === id)) mockRecTakes.delete(id);
  const takes: Record<string, unknown>[] = [];
  for (const lane of lanes) {
    let take = mockRecTakes.get(lane.id);
    const announce = !take;
    if (!take) {
      const n = ++mockRecSeq;
      take = { key: String(n), file: `/mock/rec-${n}.wav`, startSec: pos, sent: 0 };
      mockRecTakes.set(lane.id, take);
    }
    const complete = Math.max(0, Math.floor((pos - take.startSec) / MOCK_REC_SEC_PER_BIN + 1e-9));
    if (complete <= take.sent && !announce) continue;
    const bins: [number, number][] = [];
    for (let i = take.sent; i < complete; i++) {
      const t = take.startSec + i * MOCK_REC_SEC_PER_BIN;
      const a = 0.12 + 0.6 * Math.abs(Math.sin(t * 5.1)) * Math.abs(Math.sin(t * 1.3 + 0.4));
      bins.push([-a, a * 0.9]);
    }
    // A loop pass that was started with a count-in rolls from before its entry: the take's
    // file starts at the pre-roll, the take itself at the entry (the engine's punchInSec).
    const punchInSec = mockLoop.current ? Math.max(take.startSec, loopQnToSeconds(mockLoop.current.entryQn)) : take.startSec;
    takes.push({ trackId: lane.id, key: take.key, file: take.file, startSec: take.startSec,
      punchInSec, secPerBin: MOCK_REC_SEC_PER_BIN, from: take.sent, bins });
    take.sent = Math.max(take.sent, complete);
  }
  if (takes.length > 0) emit("rec_wave", { takes });
}

function mockRecWaveStopEdge(): void {
  if (snapshot.transport.recording || !mockRecRolling) return;
  mockRecRolling = false;
  mockRecTakes.clear();
  emit("rec_wave", { takes: [], ended: true });
}
export function mockOnEvent(eventId: string, fn: Listener): () => void {
  let set = listeners.get(eventId);
  if (!set) { set = new Set(); listeners.set(eventId, set); }
  set.add(fn);
  return () => set?.delete(fn);
}

/** TEST-ONLY: publish a synthetic event on the mock's event bus. For events the dev
 * mock never emits itself by design (e.g. FIT-003's live plugin-scan running-count
 * sample — there is no dev-mock AU sweep to sample), this is how a vitest exercises
 * store.ts's real onEvent("mosh_event", ...) reducer instead of duplicating its logic. */
export function __mockEmitForTests(type: string, payload?: unknown): void {
  emit(type, payload);
}
if (MOCK_ENABLED && typeof window !== "undefined") {
  (window as Window & { __moshMockEmitForTests?: typeof __mockEmitForTests })
    .__moshMockEmitForTests = __mockEmitForTests;
}
/** TEST-ONLY: what a click in the native macOS menu bar sends (src/app/MenuModel.h): a
 * `mosh_menu` event `{ action, file? }`. The browser has no native menu, so e2e specs drive
 * File / Templates / Help / Settings… through this. */
export function __mockMenuForTests(action: string, file?: string): void {
  const ls = listeners.get("mosh_menu");
  if (ls) for (const fn of ls) fn(file ? { action, file } : { action });
}
if (MOCK_ENABLED && typeof window !== "undefined") {
  (window as Window & { __moshMockMenuForTests?: typeof __mockMenuForTests })
    .__moshMockMenuForTests = __mockMenuForTests;
}
const invalidate = () => { emit("snapshot_invalidated"); emitMuteAutomation(); };

// CAP-AUT-006 — the mute button's follow-the-curve rail, mirroring the native
// muteAutomationAtPlayhead(): only tracks whose mute gate carries a curve, with that
// curve read at the CURRENT transport position and thresholded at 0.5 (the two-state
// parameter's snap point). Emitted from the play tick AND from invalidate(), because
// native emits at 30 Hz regardless of the transport — the button has to be right while
// parked mid-curve too, not just while rolling.
function curveValueAt(points: { t: number; v: number }[], time: number): number {
  if (points.length === 0) return 0;
  const pts = points.slice().sort((a, b) => a.t - b.t);
  if (time <= pts[0].t) return pts[0].v;
  const last = pts[pts.length - 1];
  if (time >= last.t) return last.v;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    if (time <= b.t) {
      const span = b.t - a.t;
      return span <= 0 ? b.v : a.v + ((time - a.t) / span) * (b.v - a.v);
    }
  }
  return last.v;
}
function emitMuteAutomation(): void {
  const now = snapshot.transport?.position ?? 0;
  const tracks = snapshot.tracks
    .map((t) => {
      const gate = (t.mixerPlugins ?? []).find((p) => p.type === "moshTrackMute");
      const param = gate?.params?.find((x) => x.index === 0);
      const points = param?.points ?? [];
      if (points.length === 0) return null;
      return { id: t.id, muted: curveValueAt(points, now) >= 0.5 };
    })
    .filter((x): x is { id: string; muted: boolean } => x !== null);
  emit("mute_automation", { tracks });
}

// ── transport simulation (the 30 Hz decimated playhead feed) ─────────────────

let playTimer: ReturnType<typeof setInterval> | null = null;
let lastTick = 0;
function startPlayback() {
  if (playTimer) return;
  lastTick = Date.now();
  // The instruments' note-ons are read between consecutive frames, from here on; the
  // playing tick also takes over from the stopped-transport audition timer.
  lastMeterPos = snapshot.transport?.position ?? 0;
  if (idleMeterTimer) { clearInterval(idleMeterTimer); idleMeterTimer = null; }
  playTimer = setInterval(() => {
    const now = Date.now();
    const dt = (now - lastTick) / 1000;
    lastTick = now;
    const t = snapshot.transport;
    let pos = t.position + dt;
    if (t.looping && t.loopEnd > t.loopStart && pos >= t.loopEnd) pos = t.loopStart;
    snapshot.transport = { ...t, position: pos };
    emit("transport", snapshot.transport);

    // The loop's count-in ends at the downbeat with no command to say so: the engine's timer
    // says it (a "loop" event and a snapshot refresh, MoshOps::timerCallback), or the
    // desktop's Keep / Again -- dark during the count-in -- would stay dark for the take.
    {
      const counting = loopCountingIn();
      if (mockLoopWasCountingIn && !counting) { emit("loop", mockLoopState()); invalidate(); }
      mockLoopWasCountingIn = counting;
    }

    // Fake master spectrum (8 bands, low→high) so Moshi reacts in browser dev where
    // there's no real audio. Animated off the playhead; a sharp ~2Hz flux pulse stands
    // in for onsets, low end tilted louder like real music.
    const N = 8;
    const bands = Array.from({ length: N }, (_, i) => {
      const base = 0.5 + 0.5 * Math.sin(pos * (1.5 + i * 0.45) + i * 1.7);
      const tilt = 1 - i / (N * 1.5);
      return Math.max(0, Math.min(1, base * tilt * 0.92));
    });
    const level = bands.reduce((a, b) => a + b, 0) / N;
    const flux = Math.max(0, Math.sin(pos * Math.PI * 4)) ** 6;
    emit("spectrum", { bands, level, flux });

    // Fake per-track + master peak levels (dBFS) so the meters move in browser dev,
    // where there's no real audio. Wobbles per track off the playhead; muted tracks
    // read the floor. Shape matches the native `levels` event the store hydrates.
    const toDb = (g: number) => (g <= 0.001 ? -100 : -60 + Math.max(0, Math.min(1, g)) * 60);
    const trackFrames = snapshot.tracks
      .filter((t) => !t.isGroup)
      .map((t, i) => {
        const g = t.mute ? 0 : level * (0.6 + 0.4 * Math.abs(Math.sin(pos * 2.3 + i)));
        const db = toDb(g);
        return { track: t, gain: g, reading: { id: t.id, l: db, r: toDb(g * 0.94) } };
      });
    const tracks = trackFrames.map((frame) => frame.reading);
    const sends = trackFrames.flatMap(({ track, gain }) => (track.sends ?? []).map((send) => {
      const plugin = ensureSendAutomationPlugin(track, send);
      const valueAt = (paramIndex: number): number => {
        const param = plugin.params.find((candidate) => candidate.index === paramIndex);
        return param?.points?.length ? curveValueAt(param.points, pos) : (param?.value ?? 0);
      };
      const muted = valueAt(SEND_MUTE_PARAM_INDEX) >= 0.5;
      const pan = valueAt(SEND_PAN_PARAM_INDEX) * 2 - 1;
      const sendGain = muted ? 0 : 10 ** (sendParamToDb(valueAt(SEND_LEVEL_PARAM_INDEX)) / 20);
      const faderGain = send.preFader ? 1 : 10 ** ((track.volumeDb ?? 0) / 20);
      const branch = gain * sendGain * faderGain;
      const left = branch * (pan > 0 ? 1 - pan : 1);
      const right = branch * 0.94 * (pan < 0 ? 1 + pan : 1);
      return { trackId: track.id, bus: send.bus, l: toDb(left), r: toDb(right) };
    }));
    emit("levels", { tracks, master: { l: toDb(level), r: toDb(level * 0.96) }, sends });
    emitMuteAutomation();
    emitTuner(true);
    emitPluginMeters(trackFrames.map(({ track, gain }) => ({ track, inDb: toDb(gain) })), pos);
    emitRecWave();
  }, 1000 / 30);
}

// The live plugin meters rail ("plugin_meters"). The engine measures the audio; the mock
// derives plausible readings from the fake track level and each plugin's own settings,
// with the same maths the engine's DSP uses for the static part (so a compressor below
// threshold reads 0 dB of reduction here too). One empty payload on the falling edge.
// Every entry carries `seq`, a per-plugin frame counter (contract §1d), so a panel can tell
// a new frame from one held on screen.
//
// The instruments (contract §1d): a 4OSC reports the keys held at the playhead and the
// note-ons since the previous frame from its track's MIDI clips, and an output level from
// the fake track level (with a release tail after the last key); a sampler reports its
// hits (clip note-ons, plus the panel's own auditions) and the level its sounds ADD, each
// hit ringing for its sound's length. An idle instrument (no keys, no hits, silent) is
// omitted, so it drops off the rail.
let hadMockMeters = false;
const meterSeq = new Map<string, number>();
/** The playhead at the previous playing frame: note-ons in [previous, now) are this frame's. */
let lastMeterPos: number | null = null;
type MeterRing = { at: number; db: number; ms: number };
const samplerRing = new Map<string, MeterRing[]>();                 // per sampler: hits still sounding
const pendingAuditions = new Map<string, Map<number, number>>();     // per sampler: auditions since the last frame
const synthTail = new Map<string, MeterRing>();                     // per 4OSC: the release after its last key
let idleMeterTimer: ReturnType<typeof setInterval> | null = null;
const meterKeyOf = (trackId: string, pl: Plugin): string => pl.itemId ?? `${trackId}:${pl.index}`;
/** Each mock Mosh Gate's open/closed state between meter frames (its 3 dB hysteresis needs it). */
const mockGateOpen = new Map<string, boolean>();
function nextMeterSeq(key: string): number {
  const n = (meterSeq.get(key) ?? 0) + 1;
  meterSeq.set(key, n);
  return n;
}
function resetMockMeters(): void {
  meterSeq.clear(); samplerRing.clear(); pendingAuditions.clear(); synthTail.clear(); mockGateOpen.clear();
  lastMeterPos = null; hadMockMeters = false;
  if (idleMeterTimer) { clearInterval(idleMeterTimer); idleMeterTimer = null; }
}
const ringDb = (r: MeterRing, now: number): number => (now - r.at >= r.ms ? -100 : r.db - 36 * ((now - r.at) / r.ms));

/** The keys a track's MIDI clips hold at `pos`, and the note-ons (largest velocity, 0-1)
 *  in [prev, pos) — across the loop's wrap when the playhead jumped back to its start. */
function midiActivityAt(t: Track, prev: number | null, pos: number): { held: Set<number>; onsets: Map<number, number> } {
  const beatSec = (4 / (snapshot.session.timeSigDenominator ?? 4)) * (60 / snapshot.session.tempo);
  const tr = snapshot.transport;
  const windows: [number, number][] = prev === null ? []
    : pos >= prev ? [[prev, pos]]
    : tr.looping && tr.loopEnd > tr.loopStart ? [[prev, tr.loopEnd], [tr.loopStart, pos]] : [];
  const held = new Set<number>();
  const onsets = new Map<number, number>();
  for (const c of t.clips) {
    if (c.type !== "midi" || c.mute || !c.notes) continue;
    const clipEnd = c.start + c.length;
    for (const n of c.notes) {
      if (n.mute) continue;
      const s = c.start + n.start * beatSec;
      if (s < c.start || s >= clipEnd) continue;
      const e = Math.min(clipEnd, s + n.length * beatSec);
      if (s <= pos && pos < e) held.add(n.pitch);
      if (windows.some(([a, b]) => s >= a && s < b)) onsets.set(n.pitch, Math.max(onsets.get(n.pitch) ?? 0, Math.min(1, n.velocity / 127)));
    }
  }
  return { held, onsets };
}

/** A note-on reaching a sampler: every sound covering the note sounds (layering), each
 *  for its own length (a melodic sound repitched: shorter going up), at its live gain less
 *  the velocity's 20·(1 − vel) dB. */
function ringSampler(key: string, pl: Plugin, note: number, vel: number, now: number): void {
  const ring = samplerRing.get(key) ?? [];
  for (const s of pl.sampler?.sounds ?? []) {
    if (s.minNote > note || s.maxNote < note) continue;
    const dur = (s.durationSec ?? 0.4) * (s.mode === "drum" ? 1 : 2 ** ((s.pitch - note) / 12));
    ring.push({ at: now, db: Math.min(0, -6 + s.gainDb - 20 * (1 - vel)), ms: Math.max(30, dur * 1000) });
  }
  samplerRing.set(key, ring);
}

function instrumentMeters(track: Track, pl: Plugin, inDb: number, activity: { held: Set<number>; onsets: Map<number, number> } | null, now: number): PluginMeterReading | null {
  const key = meterKeyOf(track.id, pl);
  const base = { trackId: track.id, index: pl.index, itemId: pl.itemId, type: pl.type };
  const sorted = (xs: Iterable<number>) => [...xs].sort((a, b) => a - b);
  if (pl.type === "4osc") {
    const held = activity ? sorted(activity.held) : [];
    const struck = activity ? sorted(activity.onsets.keys()) : [];
    const masterDb = fourOscFrom0to1(FOUR_OSC_PARAMS[67]!, pl.params.find((p) => p.index === 67)?.value ?? 1);
    let outDb = -100;
    if (held.length > 0 || struck.length > 0) {
      outDb = Math.max(-100, Math.min(0, inDb + masterDb));
      const releaseSec = fourOscFrom0to1(FOUR_OSC_PARAMS[43]!, pl.params.find((p) => p.index === 43)?.value ?? 0.2777);
      synthTail.set(key, { at: now, db: outDb, ms: Math.max(20, releaseSec * 1000) });
    } else {
      const tail = synthTail.get(key);
      if (tail) { outDb = Math.max(-100, ringDb(tail, now)); if (outDb <= -100) synthTail.delete(key); }
    }
    if (held.length === 0 && struck.length === 0 && outDb <= -100) return null;
    return { ...base, seq: nextMeterSeq(key), outDb, held, struck };
  }
  if (pl.type === "sampler") {
    const hits = new Map<number, number>(activity?.onsets ?? []);
    for (const [note, vel] of pendingAuditions.get(key) ?? []) hits.set(note, Math.max(hits.get(note) ?? 0, vel));
    pendingAuditions.delete(key);
    for (const [note, vel] of hits) ringSampler(key, pl, note, vel, now);
    const ring = (samplerRing.get(key) ?? []).filter((r) => now - r.at < r.ms);
    if (ring.length) samplerRing.set(key, ring); else samplerRing.delete(key);
    const outDb = Math.max(-100, ...ring.map((r) => ringDb(r, now)));
    const held = activity ? sorted(activity.held) : [];
    if (hits.size === 0 && held.length === 0 && outDb <= -100) return null;
    return { ...base, seq: nextMeterSeq(key), outDb, held, hits: sorted(hits.keys()).map((note) => ({ note, vel: hits.get(note)! })) };
  }
  return null;
}

function emitPluginMeters(frames: { track: Track; inDb: number }[], pos: number): void {
  const phys = (pl: Plugin, i: number, min: number, max: number) => {
    const p = pl.params.find((x) => x.index === i);
    return min + Math.min(1, Math.max(0, p?.value ?? 0)) * (max - min);
  };
  const now = Date.now();
  const playing = playTimer !== null;
  const prev = lastMeterPos;
  lastMeterPos = playing ? pos : null;
  const inDbOf = new Map(frames.map((f) => [f.track.id, f.inDb]));
  const effects = frames.flatMap(({ track, inDb }) => (track.plugins ?? []).filter((pl) => pl.enabled).flatMap((pl): PluginMeterReading[] => {
    const base = { trackId: track.id, index: pl.index, itemId: pl.itemId, type: pl.type };
    const seq = () => nextMeterSeq(meterKeyOf(track.id, pl));
    if (pl.type === "compressor") {
      const T = phys(pl, 0, 0.01, 1), rho = phys(pl, 1, 0, 0.95), out = phys(pl, 4, -10, 24);
      const L = 10 ** (inDb / 20);
      const grDb = L > T ? 20 * Math.log10(L / (T + rho * (L - T))) : 0;
      return [{ ...base, seq: seq(), grDb, inDb, outDb: Math.max(-100, inDb - grDb + out) }];
    }
    if (pl.type === "softclip") {
      const drive = phys(pl, 0, 0, 24), ceil = phys(pl, 1, -12, 0);
      const driven = inDb + drive;
      const outDb = ceil + 20 * Math.log10(Math.max(1e-9, Math.tanh(10 ** ((driven - ceil) / 20))));
      return [{ ...base, seq: seq(), grDb: Math.max(0, driven - outDb), inDb, outDb }];
    }
    if (pl.type === "moshOTT") {
      // The engine's band law (MoshOTTDsp.cpp ottDynamicGainDb, mirrored in panels/ott.ts
      // and pinned to tests/fixtures/ott/law-points.json); gainDb is the dynamic movement
      // only, after Depth, without pre gain, makeup or the band gain (contract). The level
      // is the band detector's, which sits after In Gain and the Depth-blended pre gain.
      const depth = phys(pl, 0, 0, 1), inGain = phys(pl, 7, -24, 24), up = phys(pl, 8, 0, 2), down = phys(pl, 9, 0, 1);
      const bands = [-4, -2, -9].map((offset, b) => {
        const levelDb = Math.max(-100, inDb + inGain + ottPreGainDb(depth) + offset + 3 * Math.sin(pos * (2 + b)));
        // As the engine: at Depth 0 nothing moves the bands, and the meter shows no level.
        if (depth <= OTT_AMOUNT_EPS) return { levelDb: -100, gainDb: 0 };
        return { levelDb, gainDb: ottDynamicGainDb(b, levelDb, depth, up, down, phys(pl, 10 + b, -24, 24)) };
      });
      // The Clip light: the engine does not clamp its output, it reports a sample past
      // full scale. Here: the three bands after their gain, makeup and band gain, summed
      // as powers, through Output (Mix is taken as fully wet).
      const power = bands.reduce((sum, band, b) => {
        const level = depth <= OTT_AMOUNT_EPS ? inDb + inGain + [-4, -2, -9][b]! : band.levelDb;
        return sum + 10 ** ((level + band.gainDb + ottMakeupDb(b, depth) + phys(pl, 2 + b, -12, 12)) / 10);
      }, 0);
      const clipped = 10 * Math.log10(Math.max(1e-12, power)) + phys(pl, 6, -18, 6) > 0;
      return [{ ...base, seq: seq(), bands, clipped }];
    }
    if (pl.type === "moshGate") {
      // The engine's open/close rule (MoshGateDsp.cpp, mirrored in panels/gate.ts) on the
      // track's level; the gain is where the gate settles, 0 dB open or its Range closed
      // (the mock has no attack or release ramp).
      const key = meterKeyOf(track.id, pl);
      const open = gateNextOpen(mockGateOpen.get(key) ?? false, inDb, phys(pl, 0, -80, 0));
      mockGateOpen.set(key, open);
      return [{ ...base, seq: seq(), levelDb: Math.max(-100, inDb), gainDb: open ? 0 : phys(pl, 4, -80, 0), open }];
    }
    if (pl.type === "moshXFeedback") {
      // As the engine's detector reports them: only bins at or above the Sensitivity
      // threshold are candidates, strongest first, at most Max Cuts of them; cuts exist
      // only with Auto Suppress on.
      const sens = phys(pl, 0, 0, 1), maxCuts = xfMaxCuts(phys(pl, 1, 1, 4)), maxDepth = phys(pl, 2, 3, 36);
      const auto = phys(pl, 4, 0, 1) >= 0.5;
      const threshold = xfThreshold(sens);
      const candidates = (pl.moshFx?.candidates ?? [])
        .map((c, i) => ({ hz: c.frequencyHz, score: Math.max(0, Math.min(0.75, (c.score ?? 0) * (0.75 + 0.25 * Math.sin(pos * (1.3 + i))))) }))
        .filter((c) => c.score >= threshold)
        .sort((a, b) => b.score - a.score)
        .slice(0, maxCuts);
      const cuts = !auto ? [] : candidates.map((c) => ({ ...c, depthDb: Math.max(3, Math.min(maxDepth, maxDepth * Math.min(1, c.score))) }));
      return [{ ...base, seq: seq(), candidates, cuts }];
    }
    return [];
  }));
  // Instruments: while playing from their clips; stopped, only a sampler's own auditions
  // (and their ring) reach the rail.
  const instruments = snapshot.tracks.filter((t) => !t.isGroup).flatMap((track) => {
    const synths = (track.plugins ?? []).filter((pl) => pl.enabled && (pl.type === "4osc" || pl.type === "sampler"));
    if (synths.length === 0) return [];
    const activity = playing && prev !== null ? midiActivityAt(track, prev, pos) : null;
    return synths.map((pl) => instrumentMeters(track, pl, inDbOf.get(track.id) ?? -100, activity, now))
      .filter((m): m is PluginMeterReading => m !== null);
  });
  const plugins = [...effects, ...instruments];
  if (plugins.length > 0 || hadMockMeters) emit("plugin_meters", { plugins });
  hadMockMeters = plugins.length > 0;
  if (!playing && !hadMockMeters && pendingAuditions.size === 0 && samplerRing.size === 0 && idleMeterTimer) {
    clearInterval(idleMeterTimer);
    idleMeterTimer = null;
  }
}

/** A sampler panel's tap: the hit reaches the rail on the next frame (the playing tick's,
 *  or, stopped, a short-lived 30 Hz timer that runs until the rail is empty again). The
 *  inject path reaches every sampler on the track, the clipless sampler path only the first. */
function queueSamplerAudition(t: Track, primary: Plugin, pitch: number, vel: number): void {
  const targets = t.clips.length > 0 ? (t.plugins ?? []).filter((p) => p.type === "sampler" && p.enabled) : [primary];
  for (const pl of targets) {
    const key = meterKeyOf(t.id, pl);
    const hits = pendingAuditions.get(key) ?? new Map<number, number>();
    hits.set(pitch, Math.max(hits.get(pitch) ?? 0, vel));
    pendingAuditions.set(key, hits);
  }
  if (!playTimer && !idleMeterTimer)
    idleMeterTimer = setInterval(() => emitPluginMeters([], snapshot.transport?.position ?? 0), 1000 / 30);
}
// The tuner's live note display rail. The native engine reports what each enabled Mosh
// AutoTune is hearing; the mock has no voice to hear, so while "playing" every enabled
// tuner follows a slow wobble around A3 (30 cents either side), pulled to the nearest
// note its Key and Scale allow, as the engine's correction would. One empty payload on
// the falling edge, as the engine sends.
let hadMockTuner = false;
function mockTunerTargetMidi(plugin: Plugin, sungMidi: number): number {
  const choice = (index: number) => {
    const p = plugin.params.find((x) => x.index === index);
    const n = p?.choices?.length ?? 0;
    return n > 1 && p ? { i: Math.round(Math.min(1, Math.max(0, p.value)) * (n - 1)), name: p.choices![Math.round(Math.min(1, Math.max(0, p.value)) * (n - 1))] } : null;
  };
  const allowed = scalePitchClasses(choice(0)?.i ?? 0, choice(1)?.name ?? "Chromatic");
  let best = Math.round(sungMidi);
  for (let d = 0; d <= 6; d++) {
    const candidates = [Math.round(sungMidi) - d, Math.round(sungMidi) + d]
      .filter((m) => allowed.has(((m % 12) + 12) % 12))
      .sort((a, b) => Math.abs(a - sungMidi) - Math.abs(b - sungMidi));
    if (candidates.length) { best = candidates[0]; break; }
  }
  return best;
}
function emitTuner(playing: boolean): void {
  const wobble = 30 * Math.sin((snapshot.transport?.position ?? 0) * 2 * Math.PI / 1.5);
  const sungMidi = 57 + wobble / 100;   // A3
  const hz = (midi: number) => 440 * 2 ** ((midi - 69) / 12);
  const tuners = !playing ? [] : snapshot.tracks.flatMap((t) => (t.plugins ?? [])
    .filter((p) => p.type === "moshAutoTune" && p.enabled)
    .map((p) => ({ trackId: t.id, index: p.index, inputHz: hz(sungMidi), targetHz: hz(mockTunerTargetMidi(p, sungMidi)), confidence: 0.9 })));
  if (tuners.length > 0 || hadMockTuner) emit("tuner", { tuners });
  hadMockTuner = tuners.length > 0;
}
function stopPlayback() {
  if (playTimer) { clearInterval(playTimer); playTimer = null; }
  emitTuner(false);
  // Stopping sends all-notes-off: nothing an instrument was sounding rings on.
  samplerRing.clear(); synthTail.clear(); pendingAuditions.clear(); mockGateOpen.clear(); lastMeterPos = null;
  emitPluginMeters([], 0);
  emit("spectrum", { bands: Array(8).fill(0), level: 0, flux: 0 }); // calm on stop
  // Drop the meters to the floor when the transport stops.
  const tracks = snapshot.tracks.filter((t) => !t.isGroup).map((t) => ({ id: t.id, l: -100, r: -100 }));
  const sends = snapshot.tracks.flatMap((track) => (track.sends ?? []).map((send) => ({
    trackId: track.id, bus: send.bus, l: -100, r: -100,
  })));
  emit("levels", { tracks, master: { l: -100, r: -100 }, sends });
}

// ── helpers ──────────────────────────────────────────────────────────────────

const num = (v: unknown, d = 0): number => (typeof v === "number" && isFinite(v) ? v : d);
const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : d);
/** set_key's tonic spellings → pitch class (preview_scale; mirrors src/audio/ScalePreview.h). */
const MOCK_TONIC_PC: Record<string, number> = {
  C: 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, F: 5, "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11,
};
function mockMemoryLocation(value: unknown): {
  readonly value?: Annotation["memoryLocation"];
  readonly error?: string;
} {
  if (value === null || value === undefined) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    return { error: "memoryLocation must be an object or null" };
  }
  const source = value as Record<string, unknown>;
  const normalized: NonNullable<Annotation["memoryLocation"]> = {};
  const trackIds = (candidate: unknown): string[] | null => {
    if (!Array.isArray(candidate) || candidate.some((id) => typeof id !== "string" || !id.trim())) {
      return null;
    }
    return [...new Set(candidate as string[])];
  };
  if (source.editSelection !== undefined) {
    if (typeof source.editSelection !== "object" || source.editSelection === null
        || Array.isArray(source.editSelection)) {
      return { error: "Memory Location editSelection must be an object" };
    }
    const selection = source.editSelection as Record<string, unknown>;
    if (typeof selection.start !== "number" || !Number.isFinite(selection.start)
        || typeof selection.end !== "number" || !Number.isFinite(selection.end)
        || selection.start < 0 || selection.end < selection.start) {
      return { error: "Memory Location selection must be finite and ordered" };
    }
    const ids = selection.trackIds === undefined ? undefined : trackIds(selection.trackIds);
    if (ids === null) return { error: "Memory Location track ids must be non-empty strings" };
    normalized.editSelection = {
      start: selection.start,
      end: selection.end,
      ...(ids ? { trackIds: ids } : {}),
    };
  }
  if (source.horizontalZoom !== undefined) {
    if (typeof source.horizontalZoom !== "number" || !Number.isFinite(source.horizontalZoom)
        || source.horizontalZoom < 20 || source.horizontalZoom > 400) {
      return { error: "Memory Location horizontalZoom must be between 20 and 400" };
    }
    normalized.horizontalZoom = source.horizontalZoom;
  }
  if (source.shownTrackIds !== undefined) {
    const ids = trackIds(source.shownTrackIds);
    if (ids === null) return { error: "Memory Location track ids must be non-empty strings" };
    normalized.shownTrackIds = ids;
  }
  return { value: normalized };
}
const completeLyricText = (text: string): boolean => {
  const t = text.trim();
  return Boolean(t && !t.includes("___") && /[A-Za-z0-9]/.test(t));
};
const refreshSingable = (line: LyricLine): void => {
  line.asserted = line.status === "asserted" && completeLyricText(line.text);
  line.singable = Boolean(line.hasScore && line.asserted);
};
function findClip(clipId: string): { track: Track; clip: Clip } | null {
  for (const track of snapshot.tracks)
    for (const clip of track.clips) if (clip.id === clipId) return { track, clip };
  return null;
}
function findTrack(trackId: string): Track | null {
  return snapshot.tracks.find((t) => t.id === trackId) ?? null;
}

// The bundled track-chain presets, as the mock knows them. The values and display
// strings are what the pinned engine reports for resources/presets/track-chain/*.json
// (normalized = position inside the parameter's native range).
type MockTrackPreset = {
  id: string; name: string; revision: number; fileName: string; file: string;
  /** Accepted by apply_track_preset as the same preset (an e2e-friendly alias). */
  aliases: readonly string[];
};
const MOCK_CLEAN_PRESET: MockTrackPreset = {
  id: "mosh.clean-lead",
  name: "Mosh Clean Lead v0",
  revision: 0,
  fileName: "mosh-clean-lead-v0",
  file: "/presets/track-chain/mosh-clean-lead-v0.json",
  aliases: [],
};
// Mosh AutoTune ahead of the clean chain (resources/presets/track-chain/mosh-tuned-lead-v0.json).
const MOCK_TUNED_PRESET: MockTrackPreset = {
  id: "mosh.tuned-lead",
  name: "Mosh Tuned Lead v0",
  revision: 0,
  fileName: "mosh-tuned-lead-v0",
  file: "/presets/track-chain/mosh-tuned-lead-v0.json",
  aliases: ["/mock/presets/track-chain/mosh-tuned-lead-v0.json"],
};
const MOCK_TRACK_PRESETS: readonly MockTrackPreset[] = [MOCK_CLEAN_PRESET, MOCK_TUNED_PRESET];

// The user's own track-chain presets (save_track_preset / delete_track_preset). Machine
// state, like the engine's files under the user preset root: not part of the song, so
// never in an undo snapshot. `rows` is the saved chain as it stood on the track.
type MockUserTrackPreset = MockTrackPreset & { rows: Plugin[] };
const MOCK_USER_PRESET_DIR = "/presets-user/track-chain/";
let mockUserTrackPresets: MockUserTrackPreset[] = [];
// This Mac's default track chains (set_default_track_preset; the engine's defaults.json
// in the user preset root): role -> the preset's FILE STEM, resolved among the user's
// presets first and the bundled ones second. Machine state, never in an undo snapshot.
type MockDefaultRole = "lead" | "adlibs";
const MOCK_DEFAULT_ROLES: readonly MockDefaultRole[] = ["lead", "adlibs"];
let mockTrackChainDefaults: Partial<Record<MockDefaultRole, string>> = {};
/** The preset a role's default names, or undefined when none is set or it names nothing
 *  (the engine's "file is gone" case; the mock holds no file that fails to parse). */
function mockDefaultTrackChain(role: MockDefaultRole): { preset: MockTrackPreset; source: "user" | "bundled" } | undefined {
  const stem = mockTrackChainDefaults[role];
  if (!stem) return undefined;
  const user = mockUserTrackPresets.find((p) => p.fileName === stem);
  if (user) return { preset: user, source: "user" };
  const bundled = MOCK_TRACK_PRESETS.find((p) => p.fileName === stem);
  return bundled ? { preset: bundled, source: "bundled" } : undefined;
}
const mockDefaultForStem = (stem: string): MockDefaultRole[] =>
  MOCK_DEFAULT_ROLES.filter((role) => mockTrackChainDefaults[role] === stem);
/** Test-only: what a hand-edited defaults.json would hold, e.g. a stem whose file is gone. */
export function __mockSetTrackChainDefaultForTests(role: MockDefaultRole, stem: string | null): void {
  if (stem === null) delete mockTrackChainDefaults[role];
  else mockTrackChainDefaults[role] = stem;
}
const isMockUserPreset = (p: MockTrackPreset): p is MockUserTrackPreset => "rows" in p;
/** Mosh AutoTune's parameter ids by index (MoshAutoTunePlugin.cpp / TrackPreset.h). */
const MOCK_AUTOTUNE_DETUNE = 9;
const MOCK_AUTOTUNE_PARAM_IDS = ["root", "scale", "retune", "amount", "range", "mix", "output", "glide", "lookahead", "detune"];
/** The effect types a saved (schema-3) preset holds (the engine's kProcessors; "highpass" is the
 *  low-pass in its other mode): every native effect. */
const MOCK_PRESET_TYPES = new Set([
  "lowpass", "highpass", "compressor", "moshAutoTune", "4bandEq", "reverb", "delay",
  "chorus", "phaser", "pitchShifter", "softclip", "moshXFeedback", "moshGate", "moshOTT",
]);
const MOCK_MAX_PRESET_STAGES = 8;

const mockTrackPresetByFile = (file: string): MockTrackPreset | undefined =>
  MOCK_TRACK_PRESETS.find((p) => p.file === file || p.aliases.includes(file))
  ?? mockUserTrackPresets.find((p) => p.file === file);

/** A saved chain's rows as apply_track_preset inserts them: fresh ids, tagged as the preset's. */
function mockUserPresetRows(preset: MockUserTrackPreset): Plugin[] {
  return preset.rows.map((row, i) => ({
    ...structuredClone(row), index: i, itemId: nextMockItemId(),
    preset: { id: preset.id, name: preset.name, revision: preset.revision, stage: i },
  }));
}

/** The rows apply_track_preset inserts for `preset`, tagged plugin.preset = {id, name,
 *  revision, stage}. Clean = [high-pass, compressor]; tuned = [Mosh AutoTune, high-pass,
 *  compressor] with the clean chain's values unchanged. */
function mockTrackPresetRows(preset: MockTrackPreset = MOCK_CLEAN_PRESET): Plugin[] {
  const tag = (stage: number) => ({
    id: preset.id, name: preset.name, revision: preset.revision, stage,
  });
  const clean: Plugin[] = [
    {
      index: 0, name: "High-Pass", type: "highpass", enabled: true, external: false, builtin: true,
      category: "Filter", isInstrument: false, itemId: nextMockItemId(), state: mkBuiltinState("highpass"),
      params: [{ index: 0, name: "Frequency", value: (80 - 10) / (22000 - 10), display: "80 Hz", min: 10, max: 22000 }],
    },
    {
      index: 1, name: "Compressor", type: "compressor", enabled: true, external: false, builtin: true,
      category: "Dynamics", isInstrument: false, itemId: nextMockItemId(),
      params: [
        { index: 0, name: "Threshold", value: (0.0630957 - 0.01) / 0.99, display: "-24.00 dB" },
        { index: 1, name: "Ratio", value: 0.4 / 0.95, display: "2.50 : 1" },
        { index: 2, name: "Attack", value: (20 - 0.3) / 199.7, display: "20.0 ms", min: 0.3, max: 200 },
        { index: 3, name: "Release", value: (150 - 10) / 290, display: "150.0 ms", min: 10, max: 300 },
        { index: 4, name: "Output gain", value: 10 / 34, display: "+0.00 dB", min: -10, max: 24 },
        { index: 5, name: "Sidechain gain", value: 0.5, display: "+0.00 dB", min: -24, max: 24 },
      ],
    },
  ];
  const rows: Plugin[] = [];
  if (preset.id === MOCK_TUNED_PRESET.id) {
    // Key C, Chromatic (a preset cannot know the song's key), retune 40 ms, look-ahead 0;
    // everything else is the plugin's own default. Key (0) and Scale (1) are named choices.
    const tuner = mkBuiltinPlugin(BUILTINS.find((b) => b.type === "moshAutoTune")!, 0);
    const retune = tuner.params.find((q) => q.index === 2);
    if (retune) {
      retune.value = (40 - 5) / (250 - 5);
      retune.display = builtinParamDisplay("moshAutoTune", 2, retune.value) ?? retune.display;
    }
    rows.push(tuner);
  }
  rows.push(...clean);
  rows.forEach((p, i) => { p.index = i; p.preset = tag(i); });
  return rows;
}
// ── imported audio (import_clip / import_clip_data) ──────────────────────────────
// The Start page's fixture beat: pick_files titled "...beat..." answers this path (see
// mockPickFiles), and importing anything under MOCK_BEAT_DIR lands a clip of the beat's
// real length, 8 bars at 88 BPM. Its name carries NO tempo on purpose, so the tempo can
// only come from detect_clip_bpm, which reads it from mockClipTempo below.
export const MOCK_BEAT_DIR = "/mock/beats/";
export const MOCK_BEAT_FILE = `${MOCK_BEAT_DIR}night-drive.wav`;
export const MOCK_BEAT_BPM = 88;
const MOCK_BEAT_BARS = 8;
/** The tempo each imported clip's audio really has (what detect_clip_bpm hears), keyed by
 *  clip id so it survives undo/redo snapshots. Never in the snapshot: native only carries
 *  sourceBpm while warp is on. */
const mockClipTempo = new Map<string, number>();

/** The key each imported clip's audio is really in (what detect_clip_analysis hears), keyed
 *  by clip id like mockClipTempo. No audio to listen to in the mock, so a key written in the
 *  file name stands in for it ("drill Gmin 140bpm.wav"); every other file, the fixture beat
 *  included, is in F minor. Tonics are spelt as the engine spells them: sharps, never flats. */
export interface MockClipKey { tonic: string; mode: "major" | "minor" }
export const MOCK_BEAT_KEY: MockClipKey = { tonic: "F", mode: "minor" };
const mockClipKey = new Map<string, MockClipKey>();
const MOCK_SHARP_TONICS = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const MOCK_NATURAL_PC: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
function mockKeyFromName(name: string): MockClipKey | null {
  const m = /(?:^|[^A-Za-z0-9#])([A-G])([#b]?)[ _-]?([Mm]inor|[Mm]ajor|[Mm]in|[Mm]aj|m)(?![A-Za-z])/.exec(name);
  if (!m) return null;
  const pc = (MOCK_NATURAL_PC[m[1]] + (m[2] === "#" ? 1 : m[2] === "b" ? 11 : 0)) % 12;
  return { tonic: MOCK_SHARP_TONICS[pc], mode: /^maj/i.test(m[3]) ? "major" : "minor" };
}

/** importTargetError (MoshOps.Clips.cpp): the strict target check import_clip and
 *  import_clip_data both run before anything is written. Null when the target is fine. */
function mockImportTargetError(trackId: string, newTrack: boolean): string | null {
  if (newTrack && trackId) return "newTrack cannot be combined with trackId";
  if (trackId && !findTrack(trackId)) return `no track: ${trackId}`;
  return null;
}

/** importWaveFileToTrack (MoshOps.Clips.cpp), one undo step. `newTrack` creates an audio
 *  track named after the clip and lands there. Otherwise the named track (the callers have
 *  already refused one that does not resolve); with no trackId the FIRST audio track, else
 *  a new one. data {clipId, trackId, file, createdTrack}. */
function mockImportWave(command: string, file: string, name: string, trackId: string,
  startSeconds: number, tempo: number | undefined, newTrack = false): CommandResult {
  const clipName = name.replace(/\.[^.]+$/, "");
  let t = newTrack ? null : trackId ? findTrack(trackId) : null;
  if (!t && !newTrack) t = snapshot.tracks.find((x) => !x.isGroup && x.type !== "group") ?? null;
  pushUndo();
  const createdTrack = !t;
  if (!t) {
    const wasInBatch = inBatch;
    inBatch = true;                 // the auto-created track belongs to THIS undo step
    const created = dispatch("create_track", newTrack ? { type: "audio", name: clipName } : { type: "audio" });
    inBatch = wasInBatch;
    t = findTrack((created.data as { trackId?: string } | undefined)?.trackId ?? "");
    if (!t) return err(command, "no track");
  }
  const length = tempo ? (MOCK_BEAT_BARS * 4 * 60) / tempo : 4;
  const c = waveClip(clipName, Math.max(0, startSeconds), length);
  if (tempo) mockClipTempo.set(c.id, tempo);
  mockClipKey.set(c.id, mockKeyFromName(name) ?? MOCK_BEAT_KEY);
  t.clips.push(c);
  invalidate();
  return ok(command, { clipId: c.id, trackId: t.id, file, createdTrack });
}

/** The native file picker, outside the WebView: "Open project" answers a fixture project;
 *  a title mentioning a beat answers the fixture beat. Anything else is a cancel. */
export function mockPickFiles(opts?: { multiple?: boolean; filters?: string; title?: string }): { ok: boolean; files: string[] } {
  if (opts?.title === "Open project") return { ok: true, files: ["/mock/sessions/protools-tonight.mosh"] };
  if (/beat/i.test(opts?.title ?? "")) return { ok: true, files: [MOCK_BEAT_FILE] };
  return { ok: false, files: [] };
}

// Is this clip's render layer scoped to PART of the clip? Mirrors the ±1e-3 comparison in
// MoshOps::applyRenderInPlace, which is what decides in-place apply vs the lane landing.
function isSubRegion(clip: Clip): boolean {
  const rl = clip.renderLayer;
  if (!rl || rl.regionStart === undefined || rl.regionEnd === undefined) return false;
  const cs = clip.start, ce = clip.start + clip.length;
  return rl.regionStart > cs + 1e-3 || rl.regionEnd < ce - 1e-3;
}
// accept_render's landing for a render that did NOT auto-apply: a plain wave clip on a shared
// "Neural Renders" lane, spanning the rendered region. Mirrors MoshOps::cmdAcceptRender —
// including that the lane is found-or-created once and reused.
function landOnNeuralLane(src: Clip): Clip {
  let lane = snapshot.tracks.find((t) => t.name === "Neural Renders");
  if (!lane) {
    lane = {
      id: nextTrackId(), index: snapshot.tracks.length, name: "Neural Renders", type: "audio",
      volumeDb: 0, pan: 0, mute: false, solo: false, clips: [], plugins: [],
    };
    snapshot.tracks.push(lane);
  }
  const rl = src.renderLayer!;
  const start = rl.regionStart ?? src.start;
  const end = rl.regionEnd ?? src.start + src.length;
  const landed: Clip = {
    id: nextClipId(), name: `${src.name} (re-imagined)`, type: "wave",
    start, length: Math.max(0.001, end - start), offset: 0, hasRenderLayer: false,
  } as unknown as Clip;
  lane.clips.push(landed);
  return landed;
}
// DRM-001 — mirror the native default-instrument policy: a track that needs an
// instrument gets the sane default (drum → sampler, melodic → 4OSC) unless it
// already hosts one. Keeps UI tests honest about the auto-load behaviour.
function ensureInstrument(t: Track, drum: boolean): void {
  t.plugins = t.plugins ?? [];
  if (!t.plugins.some((p) => p.isInstrument)) {
    // The same entry load_builtin builds (native ensureDefaultInstrument goes through the
    // same factory): "4OSC" with its 68 parameters and state, or a sampler holding the
    // bundled kit. The kit is loaded WITHOUT naming it on the track (native sets drumKit
    // only from load_drum_kit).
    const b = BUILTINS.find((x) => x.type === (drum ? "sampler" : "4osc"))!;
    const plugin = mkBuiltinPlugin(b, 0);
    if (drum) loadKitInto(plugin, DEFAULT_KIT);
    t.plugins.unshift(plugin);
    t.plugins.forEach((p, i) => (p.index = i));
    if (drum) { applyDrumLaneGains(t); refreshSamplerViews(t); }
  }
  t.isInstrument = t.plugins.some((p) => p.isInstrument);
}
// The track's first sampler, or a new empty one at the FRONT of the chain (native
// ensureSampler: assign_sample and load_drum_kit create one even next to another instrument).
function ensureSampler(t: Track): Plugin {
  t.plugins = t.plugins ?? [];
  const found = primarySampler(t);
  if (found) return found;
  const plugin = mkBuiltinPlugin(BUILTINS.find((x) => x.type === "sampler")!, 0);
  t.plugins.unshift(plugin);
  t.plugins.forEach((p, i) => (p.index = i));
  t.isInstrument = true;
  return plugin;
}
// Skill Foundry Slice B, Task 1 — recompute the additive stable-id projections
// (`takeIds`/`currentTakeId`) from `takes`/`currentTakeIndex`, mirroring the native
// clipToVar projection (state/TakeIdentity.h). Call this any time `takes` or
// `currentTakeIndex` changes so the index-based and id-based views never drift.
function syncTakeIdProjections(clip: Clip): void {
  if (!clip.takes || clip.takes.length === 0) {
    delete clip.takeIds;
    delete clip.currentTakeId;
    return;
  }
  clip.takeIds = clip.takes.map((tk) => tk.id ?? "");
  const idx = clip.currentTakeIndex ?? clip.takes.findIndex((tk) => tk.isCurrent);
  clip.currentTakeId = idx >= 0 && idx < clip.takes.length ? (clip.takes[idx]!.id ?? "") : "";
}

function pushUndo() {
  if (inBatch) return;
  history.push(clone(snapshot)); future.length = 0;
  // CAP-PRJ-005 — a new transaction discards the redo tail (native: JUCE does this
  // inside perform()), then takes a fresh never-reused id.
  mockTxnIds = mockTxnIds.slice(0, history.length - 1);
  mockTxnIds.push(mockNextTxnId++);
  // …and the 100-step cap drops from the FRONT, exactly like
  // UndoManager::dropOldTransactionsIfTooLarge. Dropping the snapshot without dropping
  // its id would shift every id one place and restore to the wrong point.
  if (history.length > 100) { history.shift(); mockTxnIds.shift(); }
}

// ── Gesture coalescing (set_plugin_param / set_plugin_state), as MoshOps does it ──────────
// A drag sends many calls carrying one `gesture` id. The first opens an undo step; a later
// call with the SAME id joins it while that step is still the newest one (nothing undone,
// nothing redoable) and the gesture has not been idle for kGestureIdleMs. The window also
// ends at any other command that is not a read (mockExecuteSync), so undo, redo,
// jump_to_history, reload and every other edit close it. Inside a batch the batch already
// coalesces, and the window ends. Without a gesture every call is its own step.
const GESTURE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
/** MoshOps::gestureArgError: null when `gesture` is absent or valid. */
function gestureArgError(args: Record<string, unknown>): string | null {
  if (!("gesture" in args)) return null;
  return typeof args.gesture === "string" && GESTURE_RE.test(args.gesture)
    ? null
    : "bad gesture: must be a string of 1-64 characters from [A-Za-z0-9_.:-]";
}
/** Open this call's undo step, or join the gesture's open one (no pushUndo). */
function gestureUndoStep(gesture: string): void {
  const g = mockGesture;
  const top = history.length > 0 ? mockTxnIds[history.length - 1] : undefined;
  const join = gesture !== "" && !inBatch && g !== null && g.id === gesture
    && top === g.txn && future.length === 0 && Date.now() - g.at <= GESTURE_IDLE_MS;
  if (!join) pushUndo();
  mockGesture = gesture !== "" && !inBatch
    ? { id: gesture, txn: join ? g!.txn : mockTxnIds[history.length - 1]!, at: Date.now() }
    : null;
}

// RTG-002 — does `track`'s output chain (transitively) already feed into targetId?
// Mirrors the native TrackOutput::feedsInto cycle guard so set_track_output can
// reject a routing that would loop. Walks route-into-track hops with a seen guard.
function outputFeedsInto(track: Track, targetId: string): boolean {
  const seen = new Set<string>();
  let cur: Track | undefined = track;
  while (cur) {
    const out = cur.output;
    if (!out || !out.isTrack || !out.destId) return false;
    if (out.destId === targetId) return true;
    if (seen.has(cur.id)) return false;
    seen.add(cur.id);
    const nextId: string = out.destId;
    cur = snapshot.tracks.find((tr) => tr.id === nextId);
  }
  return false;
}

const ok = (command: string, data?: unknown): CommandResult => ({ ok: true, command, data });
const err = (command: string, error: string): CommandResult => ({ ok: false, command, error });

// Minimal mirror of the Python prompt compiler (service/compiler/core.py) so the e2e +
// vitest exercise the real UI without the native backend. Deterministic, generative-only:
// classify reimagine | transform | unsupported and emit a validated envelope.
function mockCompile(instruction: string): { mode: string; envelope?: Record<string, unknown>; say?: string; subtype?: string; tool?: string | null; reasoning: string } {
  const low = instruction.toLowerCase().trim();
  // Corrective sub-types → the existing tool that fixes it (mirrors _CORRECTIVE_SUBTYPES).
  const correctiveSubtypes: Array<[string[], string, string, string]> = [
    [["in tune", "out of tune", "off-key", "off key", "off-pitch", "pitchy", "tune it", "tune the", "tune my", "retune", "autotune", "auto-tune", "pitch correct", "fix the tuning", "fix the pitch", "intonation"], "pitch", "moshAutoTune", "That's a tuning issue — AutoTune corrects the pitch in place; it doesn't re-perform the take."],
    [["tighten", "on the beat", "off the beat", "off-beat", "quantize", "fix the timing", "fix timing", "loose timing", "sloppy timing", "lock it to the grid"], "timing", "quantize_notes", "That's a timing issue — quantize snaps the notes to the grid (MIDI clips); it doesn't re-perform the take."],
    [["too muddy", "muddy", "too harsh", "harsh", "boomy", "boxy", "too thin", "tinny", "fix the tone", "honky"], "tone", "4bandEq", "That's a tone issue — an EQ shapes it without re-performing the take."],
    [["too quiet", "too loud", "uneven", "inconsistent level", "levels are", "level it", "even it out", "compress the", "fix the dynamics", "dynamics are"], "dynamics", "moshOTT", "Uneven levels — OTT evens them out without re-performing."],
  ];
  for (const [trig, subtype, tool, say] of correctiveSubtypes) {
    if (trig.some((t) => low.includes(t))) return { mode: "corrective", subtype, tool, say, reasoning: `corrective:${subtype}` };
  }
  const noise = ["clean up the recording", "de-noise", "denoise", "remove the noise", "remove noise", "too noisy", "hiss", "background hum", "crackle"];
  if (noise.some((k) => low.includes(k))) return { mode: "unsupported", say: "I can't clean up noise/hiss in a recording yet — that needs a restoration tool.", reasoning: "classified noise" };
  const vocal = ["vocal", "vocals", "sing ", "singing", "sung", "singer", "add lyrics"];
  if (vocal.some((k) => low.includes(k))) return { mode: "unsupported", say: "I only generate instrumental textures — I can't create or fix vocals.", reasoning: "classified vocal" };
  const genericFix = ["fix ", "fix the", "fix my", "fix it", "fix this", "repair", "correct the", "clean up"];
  if (genericFix.some((k) => low.includes(k))) return { mode: "corrective", subtype: "ambiguous", tool: null, say: "I can correct the TUNING (AutoTune), TIMING (quantize), TONE (EQ) or LEVELS (OTT) — which one? Or describe the sound you want and I'll re-imagine it.", reasoning: "corrective:ambiguous" };
  const instruments = ["electric guitar", "guitar", "piano", "violin", "cello", "strings", "synth pad", "synth", "flute", "choir", "brass", "organ", "bells", "harp"];
  const cues = ["into a ", "into an ", "as a ", "as an ", "turn it into ", "make it a ", "sound like a ", "sounds like a "];
  const instr = instruments.find((i) => new RegExp(`\\b${i}\\b`).test(low));
  if (instr && cues.some((c) => low.includes(c))) {
    return { mode: "transform", reasoning: `transform → ${instr}`, envelope: { mode: "transform", target: instr, strength: 65, seed: 1, prompt: "", colors: [], lab: false } };
  }
  const descriptors: Array<[string[], string, number]> = [
    [["brighter", "brighten", "shiny", "crisp"], "brightness", 76],
    [["darker", "dark", "moody", "muffled"], "brightness", 24],
    [["gritty", "grit", "dirty", "lo-fi", "lofi", "raw", "crunch"], "grit", 72],
    [["distort", "fuzz", "overdriv"], "distortion", 70],
    [["epic", "cinematic", "huge", "dramatic"], "epic", 70],
    [["futuristic", "synthetic", "digital", "robotic"], "futuristic", 70],
    [["tense", "eerie", "ominous"], "tension", 70],
    [["airy", "air", "spacious", "ethereal", "ambient"], "air", 70],
  ];
  const colors: Array<{ name: string; value: number }> = [];
  for (const [trig, name, value] of descriptors) {
    if (colors.length >= 3) break;
    if (colors.some((c) => c.name === name)) continue;
    if (trig.some((t) => low.includes(t))) colors.push({ name, value });
  }
  const prompt = (colors.map((c) => c.name).join(", ") + (instr ? ` ${instr}` : "")) || low;
  return { mode: "reimagine", reasoning: `re-imagine: ${colors.map((c) => c.name).join(", ") || "(none)"}`, envelope: { mode: "reimagine", prompt, nl: 0.4, colors, lab: false, seed: 1 } };
}

function trainingState(): TrainingState {
  if (!snapshot.training) {
    snapshot.training = {
      registryPath: "/mock/training/rights_registry.json",
      statePath: "/mock/training/training_state.json",
      activeAdapterId: "",
      activeAdapterPath: "",
      activeCorpusHash: "",
      sources: [],
      adapters: [],
      jobs: [],
    };
  }
  return snapshot.training as TrainingState;
}

/** Mirror of TrainerRegistry::sourceEligible (src/training/TrainerRegistry.cpp): the
 *  first failing rule names the reason, in the native order. Two native rules have
 *  nothing to test here: "missing source_url or local_path" checks for absent KEYS,
 *  and import always writes both (natively too); "missing local file: <path>" needs
 *  a disk, so any non-empty local_path counts as a file that exists. */
function trainingBlockedReason(src: TrainingSource): string {
  if (!src.source_id) return "missing source_id";
  if (!src.title) return "missing title";
  if (!src.creator) return "missing creator";
  if (!(src.user_claimed_license || src.license_name)) return "missing user_claimed_license";
  if (!src.proof_of_rights) return "missing proof_of_rights";
  if (!src.approved_for_training) return "not approved_for_training";
  if (!src.local_path) return "missing local_path";
  return "";
}

/** Native derives `eligible` + `blocked_reason` on every read (sourceSummary). Here
 *  they depend only on the record's own fields, so stamping each write is the same. */
function stampTrainingEligibility(src: TrainingSource): TrainingSource {
  src.blocked_reason = trainingBlockedReason(src);
  src.eligible = src.blocked_reason === "";
  return src;
}

const VST3S = [
  { id: "vital", name: "Vital", format: "VST3", manufacturer: "Vital Audio", isInstrument: true },
  { id: "ott", name: "OTT", format: "VST3", manufacturer: "Xfer", isInstrument: false },
  { id: "waves-cla-2a-stereo", name: "CLA-2A Stereo", format: "VST3", manufacturer: "Waves", isInstrument: false },
];
// AUD-SCAN fidelity — the cold-start scan only catalogs VST3 bundles carrying
// moduleinfo.json; the rest (all Valhalla, Waves shells, most FabFilter…) only show
// up after the deep sweep (rescan_plugins with allowAU). The catalog is therefore a
// `let` that the deep path GROWS, and the sweep is async (progress events, then a
// bigger list) — matching the native backend so the UI's rescan affordance has real
// behaviour to drive in dev/e2e. The VST3-only path stays synchronous (it was).
const DEEP_SCAN_EXTRA = [
  { id: "au:supermassive", name: "Valhalla Supermassive", format: "AudioUnit", manufacturer: "Valhalla DSP", isInstrument: false },
  { id: "au:soothe", name: "soothe2", format: "AudioUnit", manufacturer: "oeksound", isInstrument: false },
  // A second INSTRUMENT so the hot-swap path (load_plugin replaceInstrument) has an
  // A→B pair to drive in e2e.
  { id: "au:serum2", name: "Serum 2", format: "AudioUnit", manufacturer: "Xfer", isInstrument: true },
];
let mockPluginCatalog = [...VST3S];
let mockDeepScanned = false;
type MockPluginBlockEntry = { id: string; rawId: string; reason: string };
let mockPluginBlocklist: MockPluginBlockEntry[] = [];
const COLORS = [
  { name: "grit", astd_max: 0.55, peak_layer: 2, more_sign: 1, verdict: "STRONG", no_stack_with: [] as string[] },
  { name: "brightness", astd_max: 0.5, peak_layer: 3, more_sign: 1, verdict: "STRONG", no_stack_with: ["air"] },
  { name: "air", astd_max: 0.08, peak_layer: 1, more_sign: 1, verdict: "WEAK", no_stack_with: ["brightness"] },
  { name: "sustain", astd_max: 0.4, peak_layer: 17, more_sign: 1, verdict: "REAL", no_stack_with: ["sustain_swell"], group: "sustain", mode: "Gentle" },
  { name: "sustain_swell", astd_max: 0.4, peak_layer: 8, more_sign: 1, verdict: "REAL", no_stack_with: ["sustain"], group: "sustain", mode: "Swell" },
];
// `family` is load-bearing, not decoration: the rack menu filters `family !== "lab"`
// so a run's six checkpoints don't bury the producer's kept adapters. The lab rows
// below exist so that filter is actually EXERCISED — a fixture with no lab entries
// would let "lab takes stay out of the rack" pass while the filter did nothing,
// which is precisely the suppression-guard-with-nothing-to-suppress trap.
const LORAS = [
  { name: "ken-sa3", displayName: "Ken (xperiment)", trigger: "kxc", hint: "rage trap instrumental", valid: true, sha12: "aaaaaaaaaaaa", family: "library" },
  { name: "bro-sa3", displayName: "Brother (BWPOM era)", trigger: "brozr", hint: "melodic pop instrumental", valid: true, sha12: "bbbbbbbbbbbb", family: "library" },
  { name: "mic-sa3", displayName: "Microphones", trigger: "micz", hint: "lo-fi indie texture", valid: true, sha12: "cccccccccccc", family: "library" },
  { name: "broken", displayName: "broken", trigger: "", hint: "", valid: false, reason: "unreadable safetensors", sha12: "", family: "library" },
  { name: "ken-01@200", displayName: "ken-01 · step 200", trigger: "", hint: "", valid: true, sha12: "d1d1d1d1d1d1", family: "lab", step: 200 },
  { name: "ken-01@400", displayName: "ken-01 · step 400", trigger: "", hint: "", valid: true, sha12: "d2d2d2d2d2d2", family: "lab", step: 400 },
  { name: "ken-01@final", displayName: "ken-01 · final", trigger: "", hint: "", valid: true, sha12: "d3d3d3d3d3d3", family: "lab", step: -1 },
];

// Takes already "rendered" this session — the mock's stand-in for the on-disk
// output.wav + manifest pair the native command treats as its cache.
const LAB_TAKES = new Set<string>();

const reindex = (t: Track) => t.plugins!.forEach((p, i) => (p.index = i));
const reindexNotes = (c: Clip) => c.notes!.forEach((n, i) => (n.i = i));
const MIN_NOTE_BEATS = 0.0625;
function makeRoomForMockNote(notes: MidiNote[], winner: MidiNote, future: readonly MidiNote[] = []): number {
  let changed = 0;
  for (const other of [...notes]) {
    if (other === winner || other.pitch !== winner.pitch || future.includes(other)) continue;
    const ws = winner.start, we = winner.start + winner.length;
    const os = other.start, oe = other.start + other.length;
    if (oe <= ws + 1e-9 || os >= we - 1e-9) continue;
    const left = ws - os, right = oe - we;
    if (left >= MIN_NOTE_BEATS) other.length = left;
    else if (right >= MIN_NOTE_BEATS) { other.start = we; other.length = right; }
    else notes.splice(notes.indexOf(other), 1);
    if (left >= MIN_NOTE_BEATS && right >= MIN_NOTE_BEATS)
      notes.push({ ...other, i: notes.length, start: we, length: right });
    changed++;
  }
  return changed;
}
function resolveMockNoteOverlaps(notes: MidiNote[]): number {
  const ordered = notes.map((note, index) => ({ note, index }))
    .sort((a, b) => a.note.start - b.note.start || a.index - b.index);
  let resolved = 0;
  ordered.forEach(({ note }, i) => {
    resolved += makeRoomForMockNote(notes, note, ordered.slice(i + 1).map((entry) => entry.note));
  });
  return resolved;
}
function findPlugin(trackId: string, index: number): { track: Track; idx: number } | null {
  const t = findTrack(trackId);
  if (!t || !t.plugins || index < 0 || index >= t.plugins.length) return null;
  return { track: t, idx: index };
}

// ── CAP-AUT-006 — the mixer strip's hidden-but-automatable plugins ───────────────────
// Native carries these as real pluginList members (the fader, and the mute gate sitting
// immediately upstream of the metering tap) and filters them out of the snapshot's
// `plugins` array — so their pluginIndex is a REAL index that `plugins` does not
// contain. The mock has no pluginList to index into, so it parks them at a fixed base
// above anything `plugins` (renumbered 0..n-1 by reindex) can reach. The seam behaviour
// that has to survive is the part the UI depends on: a pluginIndex absent from
// `plugins` still resolves for the automation commands, and the mute parameter carries
// discrete/states so the editor snaps its points.
const MIXER_INDEX_BASE = 100;
const SEND_LEVEL_PARAM_INDEX = 0;
const SEND_PAN_PARAM_INDEX = 1;
const SEND_MUTE_PARAM_INDEX = 2;
const sendDbToParam = (db: number): number => Math.max(0, Math.min(1, (db + 100) / 106));
const sendParamToDb = (value: number): number => -100 + Math.max(0, Math.min(1, value)) * 106;
function ensureMixerPlugins(t: Track): Plugin[] {
  if (!t.mixerPlugins) {
    t.mixerPlugins = [
      {
        index: MIXER_INDEX_BASE, name: "Volume & Pan Plugin", type: "volume",
        enabled: true, external: false, isInstrument: false,
        params: [{ index: 0, name: "Volume", value: 0.8 }, { index: 1, name: "Pan", value: 0.5 }],
      },
      {
        index: MIXER_INDEX_BASE + 1, name: "Mute", type: "moshTrackMute",
        enabled: true, external: false, isInstrument: false,
        params: [{ index: 0, name: "Mute", value: 0, discrete: true, states: 2 }],
      },
    ];
  }
  return t.mixerPlugins;
}
function ensureSendAutomationPlugin(t: Track, send: NonNullable<Track["sends"]>[number]): Plugin {
  const pluginIndex = MIXER_INDEX_BASE + 2 + send.bus;
  send.automation = {
    pluginIndex,
    levelParamIndex: SEND_LEVEL_PARAM_INDEX,
    panParamIndex: SEND_PAN_PARAM_INDEX,
    muteParamIndex: SEND_MUTE_PARAM_INDEX,
  };
  const mixerPlugins = ensureMixerPlugins(t);
  let plugin = mixerPlugins.find((candidate) => candidate.index === pluginIndex);
  if (!plugin) {
    plugin = {
      index: pluginIndex,
      name: `Aux Send ${send.bus + 1}`,
      type: "auxSend",
      enabled: true,
      external: false,
      isInstrument: false,
      params: [
        { index: SEND_LEVEL_PARAM_INDEX, name: "Send level", value: sendDbToParam(send.db) },
        { index: SEND_PAN_PARAM_INDEX, name: "Send pan", value: ((send.pan ?? 0) + 1) / 2 },
        { index: SEND_MUTE_PARAM_INDEX, name: "Send mute", value: send.mute ? 1 : 0, discrete: true, states: 2 },
      ],
    };
    mixerPlugins.push(plugin);
  }
  return plugin;
}
function reconcileSendAutomationPlugins(t: Track): void {
  const sends = t.sends ?? [];
  const liveIndices = new Set(sends.map((send) => ensureSendAutomationPlugin(t, send).index));
  t.mixerPlugins = ensureMixerPlugins(t).filter((plugin) =>
    plugin.type !== "auxSend" || liveIndices.has(plugin.index));
}
/** Resolve an automation target across BOTH the rack and the mixer strip — the native
 *  findParam addresses one flat pluginList, so a mock that only looked in `plugins`
 *  would reject every mute/fader curve the real backend accepts. */
function findAutomatableParam(trackId: string, pluginIndex: number, paramIndex: number) {
  const t = findTrack(trackId);
  if (!t) return null;
  reconcileSendAutomationPlugins(t);
  const rack = t.plugins ?? [];
  const plugin = (pluginIndex >= 0 && pluginIndex < rack.length)
    ? rack[pluginIndex]
    : ensureMixerPlugins(t).find((p) => p.index === pluginIndex);
  return plugin?.params?.find((x) => x.index === paramIndex) ?? null;
}
// Master-bus plugins — mirrors findPlugin/reindex one level up, on snapshot.master.plugins
// (no owning track). Kept in lockstep with the native findMasterPlugin/pluginToVar shape.
function masterPlugins(): Plugin[] {
  snapshot.master = snapshot.master ?? { volumeDb: 0, pan: 0 };
  snapshot.master.plugins = snapshot.master.plugins ?? [];
  return snapshot.master.plugins;
}
const MASTER_PLUGIN_CAP = 4;   // MoshOps::masterBusFull: the visible budget (the tap's slot is its own)
const reindexMaster = () => masterPlugins().forEach((p, i) => (p.index = i));
function findMasterPlugin(index: number): { idx: number } | null {
  const p = masterPlugins();
  if (index < 0 || index >= p.length) return null;
  return { idx: index };
}

// ── command dispatch ─────────────────────────────────────────────────────────

type MockRecordingStop = {
  applied: boolean;
  discarded: boolean;
  clips: { id: string }[];
  reason?: string;
};

// 2026-09-24 finding c — the ONE place a set_input_monitor deferred mid-take is applied:
// every path that ends a recording funnels through finalizeMockRecording, so every one of
// them (the Stop pad, TopBar, Space, a bare stop_recording) picks up the deferred change.
function applyPendingMonitor(): void {
  if (mockPendingMonitor.size === 0) return;
  for (const [trackId, mode] of mockPendingMonitor) {
    const t = findTrack(trackId);
    if (t) t.monitor = mode;
  }
  mockPendingMonitor.clear();
}

function finalizeMockRecording(discardRecordings: boolean): MockRecordingStop {
  if (!snapshot.transport.recording) {
    emit("transport", snapshot.transport);
    invalidate();
    return {
      applied: false,
      discarded: discardRecordings,
      clips: [],
      reason: "not recording",
    };
  }
  // A Booth pass in flight is finalized AS a pass however the take ends -- the TopBar stop,
  // Space, a bare stop_recording -- exactly as MoshOps::cmdStopRecording does since
  // 2026-09-23. Otherwise it would land here as an anonymous take the Booth never lists.
  const boothPass = mockLoop.current !== null;
  // Each lane's recording file, read before the stop clears the rail: the clip that lands
  // plays that file, which is how the UI hands the live picture to it.
  const recFiles = new Map([...mockRecTakes].map(([trackId, take]) => [trackId, take.file]));
  if (boothPass && !discardRecordings) {
    const landed = loopFinalizeCapture();
    stopPlayback();
    snapshot.transport = { ...snapshot.transport, playing: false, recording: false };
    applyPendingMonitor();
    emit("transport", snapshot.transport);
    syncLoopSnapshot();
    invalidate();
    return landed
      ? { applied: true, discarded: false, clips: [{ id: landed.id }] }
      : { applied: false, discarded: false, clips: [], reason: "no take captured (no live input)" };
  }
  if (boothPass) mockLoop.current = null;   // discarded: nothing lands, nothing in flight
  stopPlayback();
  snapshot.transport = { ...snapshot.transport, playing: false, recording: false };
  applyPendingMonitor();
  emit("transport", snapshot.transport);
  if (discardRecordings) {
    invalidate();
    return { applied: true, discarded: true, clips: [] };
  }

  const targets = snapshot.tracks.filter((track) => track.armed);
  if (targets.length === 0) {
    invalidate();
    return {
      applied: false,
      discarded: false,
      clips: [],
      reason: "no take captured (no armed live input)",
    };
  }

  const landed: { id: string }[] = [];
  for (const track of targets) {
    const existing = track.clips.find((clip) => clip.takes && clip.takes.length > 0);
    if (existing && existing.takes) {
      const index = existing.takes.length;
      existing.takes.forEach((take) => (take.isCurrent = false));
      existing.takes.push({ index, id: nextTakeId(), description: `Take ${index + 1}`, isCurrent: true });
      existing.numTakes = existing.takes.length;
      existing.currentTakeIndex = index;
      syncTakeIdProjections(existing);
      landed.push({ id: existing.id });
    } else {
      const clip = waveClip("take", Math.max(0, snapshot.transport.position - 2), 2);
      clip.sourceFile = recFiles.get(track.id) ?? clip.sourceFile;
      clip.takes = [{ index: 0, id: nextTakeId(), description: "Take 1", isCurrent: true }];
      clip.numTakes = 1;
      clip.currentTakeIndex = 0;
      syncTakeIdProjections(clip);
      track.clips.push(clip);
      landed.push({ id: clip.id });
    }
  }
  invalidate();
  return { applied: true, discarded: false, clips: landed };
}

// ── MOSHI-LOOP: the recording loop's mock model ──────────────────────────────
// The phone pad and the V3 Booth are two clients of the SAME eleven commands, so the
// mock carries a real loop model rather than a stub — the Booth's whole story (set up a
// Lead, roll, keep, redo, undo) is proved against this in e2e.
//
// UNDO POSTURE, mirroring the engine exactly. Everything a producer could want back
// lives on the SNAPSHOT — which track a pass's clip sits on, its mute, and its keeper /
// rejected marks — so the mock's whole-snapshot undo stack reverses loop_keep and
// loop_again for free. The PREFERENCES below (the listening cursor, the lead-in, the
// pass counter, the last / review / audition ids) are module state, which is how the
// engine writes them too: with a null UndoManager, so an undo never rewinds where the
// producer is listening from. Landing a pass is likewise NOT an undo step (the engine's
// capture stop is a lifecycle event, and finalizeMockRecording takes the same posture) —
// that is what lets one ⌘Z after a Stop still reverse the Again that preceded it.

/** The engine's per-clip loop properties (state/Ids.h's moshLoop*), which the native
 *  SNAPSHOT deliberately does not project — only `loop.contributions` does. Kept off the
 *  shared Clip type for exactly that reason, and read back through this cast. */
type MockLoopClip = Clip & {
  moshLoopPassId?: string;
  moshLoopOrder?: number;
  moshLoopEntryQn?: number;
  moshLoopKeeper?: boolean;
  moshLoopRejected?: boolean;
};
const loopClip = (clip: Clip): MockLoopClip => clip as MockLoopClip;

type MockLoopModel = {
  leadTrackId: string;
  takesTrackId: string;
  listeningQn: number;
  leadQn: number;
  entryQn: number | null;
  passCounter: number;
  lastId: string | null;
  reviewId: string | null;
  auditionedId: string | null;
  current: { passId: string; entryQn: number; order: number } | null;
};
const MOCK_LOOP_DEFAULT_LEAD_QN = 8;
const MOCK_LOOP_HOST = "mock-host-epoch";
const freshLoopModel = (): MockLoopModel => ({
  leadTrackId: "", takesTrackId: "", listeningQn: 0, leadQn: MOCK_LOOP_DEFAULT_LEAD_QN,
  entryQn: null, passCounter: 0, lastId: null, reviewId: null, auditionedId: null, current: null,
});
let mockLoop: MockLoopModel = freshLoopModel();
let mockLoopActionSeq = 0;

const loopQnPerBar = (): number => snapshot.session.timeSigNumerator ?? 4;
const loopQnToSeconds = (qn: number): number => (qn * 60) / (snapshot.session.tempo || 120);
const loopSecondsToQn = (sec: number): number => (sec * (snapshot.session.tempo || 120)) / 60;
const loopQnToBar = (qn: number): number => 1 + qn / loopQnPerBar();
const loopLeadTrack = (): Track | null => (mockLoop.leadTrackId ? findTrack(mockLoop.leadTrackId) : null);
const loopTakesTrack = (): Track | null => (mockLoop.takesTrackId ? findTrack(mockLoop.takesTrackId) : null);
/** The other lane of the vocal loop's pair, or null (MoshOps::loopPairPartner). */
const loopPairPartner = (track: Track): Track | null => {
  const lead = loopLeadTrack(), takes = loopTakesTrack();
  if (!lead || !takes || lead.id === takes.id) return null;
  return track.id === lead.id ? takes : track.id === takes.id ? lead : null;
};
/** AutoTune's Detune on the pair's other lane, unless automated (MoshOps steadyDetuneTuner). */
const pairDetuneParam = (track: Track): Plugin["params"][number] | undefined => {
  const q = loopPairPartner(track)?.plugins?.find((x) => x.type === "moshAutoTune")?.params?.find((x) => x.index === MOCK_AUTOTUNE_DETUNE);
  return q && !q.automated && !q.points?.length ? q : undefined;
};
/** A NEW AutoTune on one lane of the pair starts at the other lane's Detune (MoshOps::pairDetune). */
const seedPairDetune = (track: Track, tuner: Plugin): Plugin => {
  const from = pairDetuneParam(track);
  const to = tuner.type === "moshAutoTune" ? tuner.params.find((x) => x.index === MOCK_AUTOTUNE_DETUNE) : undefined;
  if (from && to) { to.value = from.value; to.display = from.display; }
  return tuner;
};
const loopEngaged = (): boolean => loopLeadTrack() !== null && loopTakesTrack() !== null;

/** Every stamped pass on the Lead and Takes tracks, in CAPTURE order — which is what
 *  "Part N" means. A pass dragged earlier on the timeline has not renumbered history. */
function loopPasses(): { clip: MockLoopClip; track: Track }[] {
  const found: { clip: MockLoopClip; track: Track }[] = [];
  for (const track of [loopLeadTrack(), loopTakesTrack()]) {
    if (!track) continue;
    for (const clip of track.clips) {
      const stamped = loopClip(clip);
      if (stamped.moshLoopPassId) found.push({ clip: stamped, track });
    }
  }
  return found.sort((a, b) => (a.clip.moshLoopOrder ?? 0) - (b.clip.moshLoopOrder ?? 0));
}

const loopFind = (passId: string) =>
  loopPasses().find((entry) => entry.clip.moshLoopPassId === passId) ?? null;

function mockLoopState(): LoopState {
  const lead = loopLeadTrack();
  const takes = loopTakesTrack();
  const engaged = lead !== null && takes !== null;
  const recording = snapshot.transport.recording;
  const playing = snapshot.transport.playing;
  const contributions = (engaged ? loopPasses() : []).map((entry, index) => ({
    id: entry.clip.moshLoopPassId ?? "",
    clipId: entry.clip.id,
    trackId: entry.track.id,
    label: `Part ${index + 1}`,
    keeper: entry.clip.moshLoopKeeper === true,
    rejected: entry.clip.moshLoopRejected === true,
    entryQn: entry.clip.moshLoopEntryQn ?? 0,
    startQn: loopSecondsToQn(entry.clip.start),
    endQn: loopSecondsToQn(entry.clip.start + entry.clip.length),
  }));
  return {
    projectId: MOCK_AGENT_PROJECT,
    host: MOCK_LOOP_HOST,
    engaged,
    leadTrackId: engaged ? lead!.id : "",
    takesTrackId: engaged ? takes!.id : "",
    transport: { recording, playing, positionSec: snapshot.transport.position },
    phase: !engaged ? "setup_required"
      : recording && snapshot.transport.position < loopQnToSeconds(mockLoop.current?.entryQn ?? 0) ? "count_in"
      : recording ? "recording"
      : playing && mockLoop.auditionedId ? "auditioning"
      : playing ? "playing"
      : "idle",
    listening: {
      qn: mockLoop.listeningQn,
      bar: loopQnToBar(mockLoop.listeningQn),
      entryQn: mockLoop.entryQn,
      leadQn: mockLoop.leadQn,
    },
    currentId: mockLoop.current?.passId ?? null,
    // An id naming a pass that is not in the song (Again deleted it) reads as null, and the
    // same id is live again once an Undo brings the pass back (recording::loopLiveId).
    lastId: mockLoop.lastId && loopFind(mockLoop.lastId) ? mockLoop.lastId : null,
    reviewId: mockLoop.reviewId && loopFind(mockLoop.reviewId) ? mockLoop.reviewId : null,
    auditionedId: mockLoop.auditionedId,
    contributions,
    // No phone ever polls the mock, so the presence verdict stays false and the stamp
    // stays 0: the Booth's "Phone connected" line is honestly unreachable in dev rather
    // than faked into looking live — unless ?mockFault=phone-connect stages a phone
    // arriving 2 s after a pairing is minted. `phoneConnected` is the ENGINE's answer (the
    // desktop never derives presence from the stamp, which is boot-relative, not epoch
    // ms) — the mock mirrors the field so a shape drift here fails the same way natively.
    phoneConnected: mockPhoneConnected,
    phoneSeenMs: mockPhoneSeenMs,
    blockReason: snapshot.session.audioEnabled === false
      ? "No audio device — recording is unavailable on this Mac" : "",
  };
}

// ?mockAiTools=off — a friend's Mac with no AI tools (docs/AI-TOOLS-OPTIONAL-BRIEF-2026-11-02.md):
// no usable Python, no Beatbox venv, no Stable Audio 3. Default: everything installed, as
// on the owner's Mac, so every existing generative spec keeps its surfaces.
const MOCK_AI_TOOLS_OFF = new URLSearchParams(window.location.search).get("mockAiTools") === "off";
const AI_TOOLS_OFF: AiToolsSnapshot =
  { state: "off", pack: { python: "missing", sketch: "missing", transcribe: "missing" }, sa3: false, pythonSource: "" };
let MOCK_AI_TOOLS: AiToolsSnapshot | undefined = MOCK_AI_TOOLS_OFF
  ? AI_TOOLS_OFF
  : { state: "on", pack: { python: "ok", sketch: "ok", transcribe: "ok" }, sa3: true, pythonSource: "sa3" };

// The "Add AI tools" installer (native AiToolsInstaller), stepped on timers so a dev page
// and the e2e see the same states and ai_tools events native sends. ?mockFault=ai-install-fail
// fails the beatbox step with native's friend copy; a retry then succeeds. Installing never
// grants Stable Audio 3: the friend pack is the small tools only.
const AI_TOOLS_STEP_IDS: AiToolsStepId[] = ["python", "sketch", "transcribe"];
const AI_TOOLS_STEP_MS = 250;
let mockAiInstall: AiToolsInstallStatus = {
  available: true, state: "idle", step: "",
  steps: AI_TOOLS_STEP_IDS.map((id) => ({ id, status: "pending" })),
  error: "", detail: "", sizeEstimateMb: 850,
};
let mockAiTimer: ReturnType<typeof setTimeout> | null = null;
let mockAiFailNext = mockFault("ai-install-fail");
const aiToolsSnapshotOf = (install: AiToolsInstallStatus): AiToolsSnapshot => {
  const done = (id: AiToolsStepId) => install.steps.find((s) => s.id === id)?.status === "done";
  const python = done("python"), sketch = done("sketch"), transcribe = done("transcribe");
  return {
    state: python && sketch ? "on" : "off",
    pack: { python: python ? "ok" : "missing", sketch: sketch ? "ok" : "missing", transcribe: transcribe ? "ok" : "missing" },
    sa3: false,
    pythonSource: python ? "managed" : "",
  };
};
function publishAiInstall(next: Partial<AiToolsInstallStatus>): void {
  mockAiInstall = { ...mockAiInstall, ...next, steps: (next.steps ?? mockAiInstall.steps).map((s) => ({ ...s })) };
  const ls = listeners.get("ai_tools");
  if (ls) for (const fn of ls) fn(structuredClone(mockAiInstall));
}
const withStep = (id: AiToolsStepId, status: AiToolsInstallStatus["steps"][number]["status"]) =>
  mockAiInstall.steps.map((s) => (s.id === id ? { ...s, status } : s));
function runMockAiStep(index: number): void {
  const id = AI_TOOLS_STEP_IDS[index];
  if (!id) {
    mockAiTimer = null;
    MOCK_AI_TOOLS = aiToolsSnapshotOf(mockAiInstall);
    publishAiInstall({ state: "done", step: "" });
    return;
  }
  if (mockAiInstall.steps[index].status === "done") { runMockAiStep(index + 1); return; }
  publishAiInstall({ state: "installing", step: id, steps: withStep(id, "running") });
  mockAiTimer = setTimeout(() => {
    if (id === "sketch" && mockAiFailNext) {
      mockAiFailNext = false;
      mockAiTimer = null;
      MOCK_AI_TOOLS = aiToolsSnapshotOf({ ...mockAiInstall, steps: withStep(id, "failed") });
      publishAiInstall({
        state: "failed", step: id, steps: withStep(id, "failed"),
        error: "Couldn't install the beatbox tool. Check your internet and try again.",
        detail: "error: Failed to download `librosa==0.11.0`\n  Caused by: client error (Connect)",
      });
      return;
    }
    publishAiInstall({ steps: withStep(id, "done") });
    runMockAiStep(index + 1);
  }, AI_TOOLS_STEP_MS);
}
function resetMockAiTools(): void {
  if (mockAiTimer !== null) clearTimeout(mockAiTimer);
  mockAiTimer = null;
  mockAiFailNext = mockFault("ai-install-fail");
  MOCK_AI_TOOLS = MOCK_AI_TOOLS_OFF
    ? AI_TOOLS_OFF
    : { state: "on", pack: { python: "ok", sketch: "ok", transcribe: "ok" }, sa3: true, pythonSource: "sa3" };
  mockAiInstall = {
    available: true, state: "idle", step: "",
    steps: AI_TOOLS_STEP_IDS.map((id) => ({ id, status: "pending" })),
    error: "", detail: "", sizeEstimateMb: 850,
  };
}
/** TEST-ONLY: a snapshot without the `aiTools` field, as benches and datasets see it: Moshi then has the
 *  whole catalog, whatever the app leaves out (src/aiTools.ts). */
export function __mockWholeCatalogForTests(): void {
  MOCK_AI_TOOLS = undefined;
}
/** TEST-ONLY: start from a friend's Mac (no AI tools) regardless of the URL. */
export function __mockAiToolsOffForTests(): void {
  MOCK_AI_TOOLS = AI_TOOLS_OFF;
}
export function mockAiToolsStatus(): AiToolsInstallStatus {
  return structuredClone(mockAiInstall);
}
export function mockAiToolsInstall(): AiToolsInstallStatus {
  if (mockAiTimer === null && mockAiInstall.state !== "removing") {
    publishAiInstall({ state: "installing", error: "", detail: "" });
    runMockAiStep(0);
  }
  return mockAiToolsStatus();
}
export function mockAiToolsCancel(): AiToolsInstallStatus {
  if (mockAiTimer !== null) {
    clearTimeout(mockAiTimer);
    mockAiTimer = null;
    const running = mockAiInstall.steps.find((s) => s.status === "running");
    // Like native: the half-made step is removed, finished steps stay.
    publishAiInstall({ state: "cancelled", step: "", steps: running ? withStep(running.id, "cancelled") : mockAiInstall.steps });
    MOCK_AI_TOOLS = aiToolsSnapshotOf(mockAiInstall);
  }
  return mockAiToolsStatus();
}
export function mockAiToolsRemove(): AiToolsInstallStatus {
  if (mockAiTimer === null) {
    MOCK_AI_TOOLS = AI_TOOLS_OFF;
    publishAiInstall({
      state: "removed", step: "", error: "", detail: "",
      steps: AI_TOOLS_STEP_IDS.map((id) => ({ id, status: "pending" })),
    });
  }
  return mockAiToolsStatus();
}
// Commands that start the generative or training service natively, so native refuses
// them before any spawn when no usable Python exists (ensureServiceRunning).
const MOCK_SERVICE_COMMANDS = new Set([
  "list_colors", "list_loras", "list_transform_targets", "render_layer", "render_ahead_arm",
  "render_lora_take", "promote_lora_checkpoint", "import_lora_adapter", "submit_training_job",
  "sketch_beatbox", "generate_beat_recipe", "transcribe_clip", "build_skeleton_from_clip",
  "compile_render", "get_rhymes", "complete_lyrics", "fill_lyric_gap", "suggest_next_line",
  "regenerate_lyric", "analyze_lyrics",
]);
const AI_TOOLS_MISSING_ERROR = "AI tools aren't installed on this Mac. Recording and mixing work without them.";

/** Rebuild snapshot.loop from the model. Called on every snapshot read and after every
 *  loop command, exactly as the native side embeds loopStateVar() in snapshot(). */
function syncLoopSnapshot(): void {
  snapshot.loop = mockLoopState();
  snapshot.aiTools = MOCK_AI_TOOLS;
  // snapshot.audio, as native publishes it (MoshOps.cpp: root "audio" =
  // currentAudioSelection()). The Start page, setupVocalLoop and the speaker guard all read
  // the output device from here; without it ?mockFault=speakers was inert.
  const dead = Boolean(snapshot.session?.audioDeviceError);
  snapshot.audio = {
    type: mockAudioSel.type,
    outputDevice: dead ? "" : mockAudioSel.outputDevice,
    inputDevice: dead ? "" : mockAudioSel.inputDevice,
    sampleRate: SR,
    bufferSize: snapshot.session?.bufferSize ?? 512,
    outputRoute: mockOutputRouteFor(dead ? "" : mockAudioSel.outputDevice),
    ...(mockIntendedOutput ? { intendedOutputDevice: mockIntendedOutput } : {}),
  };
}

const loopActionId = (args: Record<string, unknown>): string =>
  str(args.requestId) || `mock-loop-${++mockLoopActionSeq}`;

function loopResult(
  command: string,
  args: Record<string, unknown>,
  detail: string,
  extra: Record<string, unknown> = {},
  applied = true,
): CommandResult {
  syncLoopSnapshot();
  return ok(command, { applied, actionId: loopActionId(args), detail, ...extra });
}

/** Land the in-flight pass on the Takes track and mute every older unkept pass, so the
 *  newest take is the audible one. NOT an undo step — see the posture note above. */
/** MoshOps::loopFollowSeek: a Mac seek that moved the insert marker moves the loop's
 *  listening start and entry too (a preference: no undo step). Never while recording, and
 *  only once a pair exists. */
function mockLoopFollowSeek(seconds: number): void {
  if (snapshot.transport.recording || !loopEngaged()) return;
  const qn = Math.max(0, loopSecondsToQn(Math.max(0, seconds)));
  if (mockLoop.listeningQn === qn && mockLoop.entryQn === qn) return;
  mockLoop.listeningQn = qn;
  mockLoop.entryQn = qn;
  syncLoopSnapshot();
  emit("loop", mockLoopState());
  invalidate();   // native: emitSnapshotInvalidated, so snapshot.loop follows
}

function loopFinalizeCapture(): MockLoopClip | null {
  const current = mockLoop.current;
  mockLoop.current = null;
  const takes = loopTakesTrack();
  if (!current || !takes) return null;
  const clip = loopClip(waveClip(`pass-${current.order}`, loopQnToSeconds(current.entryQn), loopQnToSeconds(4)));
  // The pass plays the file it was recorded into; the lane's next take is a new one (a
  // Keep / Again restart follows in the same command, with no `ended` in between).
  const rec = mockRecTakes.get(takes.id);
  if (rec) { clip.sourceFile = rec.file; mockRecTakes.delete(takes.id); }
  clip.moshLoopPassId = current.passId;
  clip.moshLoopOrder = current.order;
  clip.moshLoopEntryQn = current.entryQn;
  clip.moshLoopKeeper = false;
  clip.moshLoopRejected = false;
  clip.mute = false;
  for (const other of takes.clips) {
    const stamped = loopClip(other);
    if (!stamped.moshLoopPassId || stamped.moshLoopKeeper) continue;
    stamped.mute = true;
  }
  takes.clips.push(clip);
  mockLoop.lastId = current.passId;
  mockLoop.reviewId = current.passId;
  mockLoop.auditionedId = null;
  return clip;
}

/** What a loop start did (MoshOps.Loop.cpp's LoopClaim plus whether it rolled). */
interface MockLoopStart {
  applied: boolean;
  reason?: string;
  recordTarget?: { trackId: string; deviceID: string };
  disarmed?: string[];
}

/** The result fields a loop start adds: `recordTarget` only while rolling, `disarmed` only
 *  when the claim took an arm off (the engine's loopStampClaim). */
const loopStartFields = (start: MockLoopStart): Record<string, unknown> => ({
  ...(start.applied && start.recordTarget ? { recordTarget: start.recordTarget } : {}),
  ...(start.disarmed && start.disarmed.length > 0 ? { disarmed: start.disarmed } : {}),
});

/** The wave input `track` records from when it is armed: its own live choice, else the
 *  first enabled input (cmdArmTrack's order). Empty when there is none. */
function mockArmDevice(track: Track): string {
  const live = MOCK_NO_INPUT ? [] : MOCK_WAVE_INPUTS.filter((input) => input.enabled).map((input) => input.deviceID);
  const own = track.input?.kind !== "midi" ? track.input?.deviceID : undefined;
  return own && live.includes(own) ? own : live[0] ?? "";
}

/** One input feeds one track (the engine's setTarget with move = true): when `deviceID`
 *  lands on `track`, every other track that chose the same device is no longer fed by it,
 *  so its `input.applied` goes false -- except the vocal loop's partner lane, whose choice
 *  is applied THROUGH the lane that records (MoshOps.cpp, the snapshot's `applied`). */
function mockInputMovedTo(track: Track, deviceID: string): void {
  if (!deviceID) return;
  const lead = loopLeadTrack(), takes = loopTakesTrack();
  const partnerId = lead && takes && lead.id !== takes.id
    ? (track.id === lead.id ? takes.id : track.id === takes.id ? lead.id : "") : "";
  for (const other of snapshot.tracks) {
    if (!other.input || other.input.kind === "midi" || other.input.deviceID !== deviceID) continue;
    other.input = { ...other.input, applied: other.id === track.id || other.id === partnerId };
  }
}

/** The tracks one microphone's monitor mode is shared by: every track that chose the same
 *  wave input, and the vocal loop's two lanes (one voice, one microphone -- the engine moves
 *  it between them, so a mode set through either is the mode of both). */
function mockMonitorGroup(track: Track): Track[] {
  const group = new Set<Track>([track]);
  const lead = loopLeadTrack(), takes = loopTakesTrack();
  if (lead && takes && lead.id !== takes.id && (track.id === lead.id || track.id === takes.id)) { group.add(lead); group.add(takes); }
  for (const member of [...group]) {
    const deviceID = member.input?.kind !== "midi" ? member.input?.deviceID : undefined;
    if (!deviceID) continue;
    for (const other of snapshot.tracks)
      if (other.input?.kind !== "midi" && other.input?.deviceID === deviceID) group.add(other);
  }
  return [...group];
}

/** Mirrors MoshOps::loopClaimRecordTarget (planned by src/moshops/LoopRecordTarget.h): the
 *  Takes lane becomes the SOLE wave record target. Every other armed audio lane is disarmed
 *  (instrument tracks keep their keyboard), Takes is armed, and the input is the first of:
 *  Takes' own choice, the Lead's, the first enabled wave input. A stored choice that is not
 *  a live wave input counts as no choice. Nothing changes when there is no usable input. */
function loopClaimRecordTarget(): MockLoopStart {
  const takes = loopTakesTrack();
  if (!takes) return { applied: false, reason: "Pick a track on the Mac first" };
  const outcome = mockArmOutcome();
  if ("error" in outcome) return { applied: false, reason: outcome.error };
  const live = MOCK_NO_INPUT ? [] : MOCK_WAVE_INPUTS.filter((input) => input.enabled).map((input) => input.deviceID);
  const present = (deviceID: string | undefined): deviceID is string => !!deviceID && live.includes(deviceID);
  const deviceID = [takes.input?.deviceID, loopLeadTrack()?.input?.deviceID].find(present) ?? live[0];
  if (!deviceID)
    // Named by the lane's own name, as recording::loopNoInputReason (a friends-build song
    // calls it "Recording"; there is no "Takes lane" for the singer to find).
    return { applied: false, reason: `"${takes.name}" has no usable input — pick one in the track's In menu` };
  const disarmed: string[] = [];
  for (const track of snapshot.tracks) {
    if (track.id === takes.id || !track.armed || track.isInstrument) continue;
    track.armed = false;
    disarmed.push(track.id);
  }
  takes.armed = true;
  mockInputMovedTo(takes, deviceID);
  return { applied: true, recordTarget: { trackId: takes.id, deviceID }, disarmed };
}

/** Claim the Takes lane, then mint the next pass and roll. Mirrors the engine's
 *  loopStartCapture: the transport is recording AND playing, parked at the listening cursor;
 *  a start that cannot roll mints no pass and says why. */
function loopStartCapture(startQn: number, bypassCountIn = false): MockLoopStart {
  const claim = loopClaimRecordTarget();
  if (!claim.applied) {
    invalidate();
    return claim;
  }
  mockLoop.passCounter += 1;
  mockLoop.current = { passId: `mock-pass-${mockLoop.passCounter}`, entryQn: startQn, order: mockLoop.passCounter };
  mockLoop.entryQn = startQn;
  mockLoop.auditionedId = null;
  // The count-in (set_count_in): the transport rolls from that many bars BEFORE the entry,
  // recording, and the take begins at the entry -- loop_state reads "count_in" until then.
  // Keep and Again bypass it (the singer never stopped). The mock's timeline starts at 0,
  // so an entry at the very top has no room for a pre-roll and starts at once.
  const countInBars = bypassCountIn ? 0 : snapshot.session.countInBars ?? 0;
  const rollFromQn = Math.max(0, startQn - countInBars * loopQnPerBar());
  snapshot.transport = { ...snapshot.transport, recording: true, playing: true, position: loopQnToSeconds(rollFromQn) };
  startPlayback();
  emit("transport", snapshot.transport);
  emitRecWave();   // announce the take at once, as the engine's next tick does
  invalidate();
  return claim;
}

/** recording::loopInCountIn — the playhead is still before the pass's entry. */
const loopCountingIn = (): boolean =>
  snapshot.transport.recording && mockLoop.current !== null
  && snapshot.transport.position < loopQnToSeconds(mockLoop.current.entryQn);

function loopStartPlayback(startQn: number): void {
  snapshot.transport = { ...snapshot.transport, recording: false, playing: true, position: loopQnToSeconds(startQn) };
  startPlayback();
  emit("transport", snapshot.transport);
  invalidate();
}

/** Move the listening cursor (and the stopped playhead that follows it). */
function loopWriteCursor(qn: number): void {
  mockLoop.listeningQn = Math.max(0, qn);
  mockLoop.entryQn = mockLoop.listeningQn;
  snapshot.transport = { ...snapshot.transport, position: loopQnToSeconds(mockLoop.listeningQn) };
  emit("transport", snapshot.transport);
  invalidate();
}

// ── the phone/companion server (remote_* natives) ────────────────────────────
// A dev stand-in for RemoteCompanionServer so the QR surface — the one thing that decides
// whether a phone can reach this Mac at all — is drivable in Vite dev and provable in
// e2e. The URLs have the same SHAPE the native side mints (RemoteCompanionProtocol.cpp):
// a LAN IPv4 host, and a padUrl whose token rides in the fragment.
const MOCK_REMOTE_HOST = "192.168.1.80";
const MOCK_REMOTE_PORT = 47873;
// RemoteCompanionProtocol::pairingTtlMs() — a minted token is good for five minutes.
const MOCK_REMOTE_TTL_MS = 5 * 60 * 1000;
// ?mockFault=pairing-short — a token that expires while e2e watches.
const MOCK_REMOTE_SHORT_TTL_MS = 3000;
// ?mockFault=phone-connect — how long after a mint the phone "arrives".
const MOCK_PHONE_CONNECT_MS = 2000;
let mockRemote: RemoteStatus = { running: false, port: 0 };
let mockRemoteMints = 0;
let mockPhoneConnected = false;
let mockPhoneSeenMs = 0;
let mockPhoneTimer: ReturnType<typeof setTimeout> | null = null;

/** Every mint is a FRESH token (native mints a random one per pairing): 64 hex digits
 *  derived from a counter, so tests can tell one pairing from the next. */
const mockRemoteToken = (n: number): string => n.toString(16).padStart(16, "0").repeat(4);

function mockRemoteReset(): void {
  if (mockPhoneTimer !== null) clearTimeout(mockPhoneTimer);
  mockPhoneTimer = null;
  mockRemote = { running: false, port: 0 };
  mockRemoteMints = 0;
  mockPhoneConnected = false;
  mockPhoneSeenMs = 0;
}

export function mockRemoteStartPairing(): RemoteResult<RemoteStatus> {
  // ?mockFault=pairing-fail — the companion server cannot bind its port, worded as
  // RemoteCompanionServer.cpp words it; store.startRemotePairing puts it in lastError.
  if (mockFault("pairing-fail"))
    return { ok: false, error: `could not start remote companion server (port ${MOCK_REMOTE_PORT} already in use)` };
  const token = mockRemoteToken(++mockRemoteMints);
  mockRemote = {
    running: true,
    port: MOCK_REMOTE_PORT,
    pairing: {
      host: MOCK_REMOTE_HOST,
      port: MOCK_REMOTE_PORT,
      token,
      expiresAtMs: Date.now() + (mockFault("pairing-short") ? MOCK_REMOTE_SHORT_TTL_MS : MOCK_REMOTE_TTL_MS),
      pairingUrl: `mosh://pair?payload=MOCK-${mockRemoteMints}`,
      webUrl: `http://${MOCK_REMOTE_HOST}:${MOCK_REMOTE_PORT}/web?payload=MOCK-${mockRemoteMints}`,
      padUrl: `http://${MOCK_REMOTE_HOST}:${MOCK_REMOTE_PORT}/pad#token=${token}`,
    },
  };
  // ?mockFault=phone-connect — a phone opens the pad shortly after the QR appears, and
  // the ENGINE's presence verdict (snapshot.loop.phoneConnected) turns true for good.
  if (mockFault("phone-connect") && !mockPhoneConnected && mockPhoneTimer === null) {
    mockPhoneTimer = setTimeout(() => {
      mockPhoneTimer = null;
      mockPhoneConnected = true;
      mockPhoneSeenMs = Date.now();
      syncLoopSnapshot();
      invalidate();
      emit("loop", snapshot.loop);
    }, MOCK_PHONE_CONNECT_MS);
  }
  return { ok: true, data: mockRemote };
}

export function mockRemoteStop(): RemoteResult {
  mockRemote = { running: false, port: 0 };
  return { ok: true };
}

export function mockRemoteStatus(): RemoteResult<RemoteStatus> {
  return { ok: true, data: mockRemote };
}

// Deterministic per-take peaks for the mock's list_takes (take-lanes wave) —
// seeded by (clipId, takeIndex) so two takes on one clip always differ and a
// replayed list reproduces itself. [min,max] bucket pairs, the engine's shape.
function mockTakePeaks(clipId: string, takeIndex: number): [number, number][] {
  let h = 0n;
  const M = (1n << 64n) - 1n;
  for (const c of `${clipId}|take${takeIndex}`) h = (h * 31n + BigInt(c.codePointAt(0)!)) & M;
  const rand = splitmix64(h);
  const out: [number, number][] = [];
  for (let b = 0; b < 120; b++) {
    const v = rand() * 2 - 1;
    out.push([Math.min(0, v * 0.9), Math.max(0, v * 0.9)]);
  }
  return out;
}

function dispatch(command: string, args: Record<string, unknown>): CommandResult {
  // Optional AI tools: with none installed, native refuses every service command before
  // a spawn (src/generative/AiTools.h). Checked first, as native checks before the body.
  if (MOCK_AI_TOOLS_OFF && MOCK_SERVICE_COMMANDS.has(command)) {
    return err(command, command === "sketch_beatbox"
      ? "Beatbox → beat needs AI tools, which aren't installed on this Mac."
      : AI_TOOLS_MISSING_ERROR);
  }
  // FREEZE GUARD — mirrors the engine's central lock in executeImpl (checked
  // BEFORE the command body, exactly like the native seam).
  if (MOCK_FROZEN_LOCKED.has(command)) {
    const tid = str(args.trackId);
    const t = tid
      ? snapshot.tracks.find((tr) => tr.id === tid)
      : snapshot.tracks.find((tr) => tr.clips.some((c) => c.id === str(args.clipId)));
    if (t?.frozen) return err(command, "track is frozen (unfreeze it first)");
  }
  switch (command) {
    case "set_transport": {
      // Friends round 2: {marker} moves ONLY the insert marker (clamped to >= 0), after the
      // play/stop handling as native does; any marker move (an explicit {position} without
      // keepMarker, to_start, {marker}) also moves the loop's listening start, so Record
      // starts where the producer put the playhead (MoshOps::loopFollowSeek).
      const result = ((): CommandResult => {
        const action = str(args.action);
        // Mirrors recording::shouldFinalizeBeforeTransportAction: "continue" (Shift+Space) is a
        // stop while recording, and a stop that skips the finalize leaves a Booth pass unlisted.
        // Mirrors recording::shouldFinalizeBeforeLoopToggle too (2026-09-24 finding a): a bare
        // {loop} toggle with no action field is ALSO a stop while recording, once the requested
        // value actually differs from the current one -- native's Tracktion listener only fires
        // stopIfRecording() on a real change, so a redundant {loop:true} while already looping
        // must not finalize anything.
        const requestedLooping = "loop" in args ? Boolean(args.loop) : null;
        const loopToggleMidTake = snapshot.transport.recording && requestedLooping !== null
          && requestedLooping !== snapshot.transport.looping;
        const shouldFinalize = snapshot.transport.recording
          && (action === "stop" || action === "toggle" || action === "continue"
              || action === "record" || action === "to_start" || loopToggleMidTake);
        if (shouldFinalize) {
          const stopped = finalizeMockRecording(false);
          if (!stopped.applied) return err(command, stopped.reason ?? "could not land recording take");

          const next = { ...snapshot.transport };
          // As native's position / to_start blocks: an explicit seek moves the insert marker
          // here too, so the loop's follow-seek below goes to the NEW place, not the take's
          // record-start marker.
          if (action === "to_start") { next.position = 0; mockInsertMarker = 0; }
          if ("position" in args) {
            next.position = Math.max(0, num(args.position));
            if (!args.keepMarker) mockInsertMarker = next.position;
          }
          applyMockLoopArgs(next, args);
          snapshot.transport = next;
          emit("transport", snapshot.transport);
          return ok(command, snapshot.transport);
        }

        const t = snapshot.transport;
        // Live 12's Space vs ⇧Space: a normal stop RETURNS to the insert marker
        // (last play-start or explicit seek); a continue-start makes the next stop
        // LEAVE the playhead. Mirrors MoshOps::cmdSetTransport's marker memory.
        const posArg = "position" in args ? Math.max(0, num(args.position)) : null;
        if (action === "play" || action === "record" || (action === "toggle" && !t.playing)
            || (action === "continue" && !t.playing)) {
          // REC-NO-INPUT fixture — mirrors the engine's record refusal: with no usable
          // input the record branch errors with the named reason (a record START only;
          // toggling an active recording OFF always works).
          if (action === "record" && MOCK_NO_INPUT && !t.recording)
            return err(command, "no armed track with a usable input — arm a track and pick an input in Settings > Audio");
          if (action === "continue") {
            mockViaContinue = true;
          } else {
            mockInsertMarker = posArg ?? t.position;
            mockViaContinue = false;
          }
          if (action === "record") {
            snapshot.transport = { ...t, recording: !t.recording, playing: true };
          } else {
            snapshot.transport = { ...t, playing: true };
          }
          startPlayback();
          if (posArg != null) snapshot.transport = { ...snapshot.transport, position: posArg };
          emit("transport", snapshot.transport);
          emitRecWave();
          return ok(command, snapshot.transport);
        }
        if (action === "toggle" || action === "stop" || action === "continue") {
          stopPlayback();
          // {action:"stop", position} (the drum grid sends it): the seek moves the marker, as
          // native's position block does after its stop.
          if (posArg != null && !args.keepMarker) mockInsertMarker = posArg;
          const position = posArg ?? (mockViaContinue ? t.position : mockInsertMarker);
          mockViaContinue = false;
          snapshot.transport = { ...t, playing: false, recording: false, position };
          emit("transport", snapshot.transport);
          return ok(command, snapshot.transport);
        }
        if (action === "to_end") {
          snapshot.transport = { ...t, position: snapshot.session.length ?? 16 };
          emit("transport", snapshot.transport);
          return ok(command, snapshot.transport);
        }
        if (action === "to_start") {
          mockInsertMarker = 0;   // an explicit seek moves the insert marker
          snapshot.transport = { ...t, position: 0 };
          emit("transport", snapshot.transport);
          return ok(command, snapshot.transport);
        }
        if (action === "record") {
          snapshot.transport = { ...t, recording: !t.recording, playing: true };
          startPlayback();
          emit("transport", snapshot.transport);
          emitRecWave();
          return ok(command, snapshot.transport);
        }
        // direct field sets: position / loop
        const next: Transport = { ...t };
        if ("position" in args) {
          next.position = Math.max(0, num(args.position));
          // keepMarker (friends round 2): a playhead drag while playing seeks without moving
          // the marker, so Stop still returns to where play started (native cmdSetTransport).
          if (!args.keepMarker) mockInsertMarker = next.position;
        }
        applyMockLoopArgs(next, args);
        snapshot.transport = next;
        emit("transport", snapshot.transport);
        return ok(command, snapshot.transport);
      })();
      if (!result.ok) return result;
      const markerArg = "marker" in args;
      if (markerArg) mockInsertMarker = Math.max(0, num(args.marker));
      const markerMoved = markerArg || str(args.action) === "to_start" || ("position" in args && !args.keepMarker);
      if (markerMoved) mockLoopFollowSeek(mockInsertMarker);
      if (markerArg) {
        emit("transport", snapshot.transport);
        return ok(command, snapshot.transport);
      }
      return result;
    }

    case "create_track": {
      pushUndo();
      // DRM-001 — type:"drum" auto-loads the sampler + kit (modelled here so UI tests
      // see an instrument-bearing drum track, mirroring the native default policy).
      const type = str(args.type, "audio") === "drum" ? "drum" : "audio";
      const t: Track = {
        id: nextTrackId(), index: snapshot.tracks.length, name: str(args.name, "Audio"),
        type, volumeDb: 0, pan: 0, mute: false, solo: false, clips: [], plugins: [],
      };
      if (type === "drum") ensureInstrument(t, true);
      snapshot.tracks.push(t);
      // CAP-AUT-006 — hand back the mute gate's pluginIndex, same as native: it is
      // hidden from `plugins`, so without this a caller would have to go through the
      // snapshot to write a mute curve.
      const gate = ensureMixerPlugins(t).find((p) => p.type === "moshTrackMute");
      invalidate();
      return ok(command, { trackId: t.id, type, isInstrument: !!t.isInstrument, muteGateIndex: gate?.index ?? -1 });
    }
    case "create_group_track": {
      // MIX-008 — wrap the given tracks in a submix (group) track. Dispatched by the
      // configurable keymap's GROUP action (Mod+G). Minimal mock: append a group track
      // and reparent the members so the UI shows the submix.
      const ids = (Array.isArray(args.trackIds) ? (args.trackIds as unknown[]) : []).map(String);
      if (ids.length === 0) return err(command, "no trackIds");
      pushUndo();
      const g: Track = {
        id: nextTrackId(), index: snapshot.tracks.length, name: "Group",
        type: "group", isGroup: true, volumeDb: 0, pan: 0, mute: false, solo: false, clips: [], plugins: [],
      };
      snapshot.tracks.push(g);
      for (const t of snapshot.tracks) if (ids.includes(t.id)) t.parentId = g.id;
      invalidate();
      return ok(command, { trackId: g.id });
    }
    case "ungroup_track": {
      // Mirrors MoshOps::cmdUngroupTrack — the folder's children return to the top
      // level (parentId cleared) and the folder itself is removed, one undo step.
      const g = snapshot.tracks.find((t) => t.isGroup && t.id === str(args.trackId));
      if (!g) return err(command, "no group track: " + str(args.trackId));
      pushUndo();
      for (const t of snapshot.tracks) if (t.parentId === g.id) delete t.parentId;
      snapshot.tracks = snapshot.tracks.filter((t) => t.id !== g.id);
      invalidate();
      return ok(command);
    }
    case "set_track_type": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "track not found");
      const type = str(args.type, "audio") === "drum" ? "drum" : "audio";
      pushUndo();
      t.type = type;
      if (type === "drum") ensureInstrument(t, true);
      invalidate();
      return ok(command, { trackId: t.id, type, isInstrument: !!t.isInstrument });
    }
    case "load_drum_kit": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "track not found");
      // Mirrors cmdLoadDrumKit: the kit is validated before anything changes; the track's
      // first sampler (or a new one at the front) loses ALL its sounds (melodic ones too)
      // and gets the kit's eight pads; the kit id is recorded on the track; muted lanes
      // stay silent. Result {trackId, index (the sampler's chain position), pads, kit}.
      const kitArg = str(args.kit);
      if (kitArg && !MOCK_KITS[kitArg]) return err(command, "no kit: " + kitArg);
      const kit = kitArg || DEFAULT_KIT;
      pushUndo();
      const sampler = ensureSampler(t);
      const pads = loadKitInto(sampler, kit);
      t.drumKit = kit;
      applyDrumLaneGains(t);
      refreshSamplerViews(t);
      invalidate();
      return ok(command, { trackId: t.id, index: sampler.index, pads, kit });
    }
    case "assign_sample": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "track not found");
      // Mirrors cmdAssignSample. The engine requires the file to exist (the mock can only
      // require a non-empty path), copies it into the session's imports and plays the copy;
      // every sound covering the note is REPLACED (a melodic one spanning it too) and the
      // new one starts at pan 0 with no choke group. "melodic" = rooted at `note` across the
      // whole keyboard, note-gated; anything else = a one-shot pad on `note`.
      const file = str(args.file);
      if (!file) return err(command, "file not found: " + file);
      const note = Math.min(127, Math.max(0, Math.trunc(num(args.note, 60))));
      const mode = typeof args.mode === "string" ? args.mode : "drum";
      const copy = importedPathFor(file);
      const name = typeof args.name === "string" ? args.name : sampleStem(copy);
      const gainDb = num(args.gainDb, 0);
      const existing = primarySampler(t);
      if (existing && soundsOf(existing).filter((x) => !(x.minNote <= note && x.maxNote >= note)).length >= 64)
        return err(command, "Can't load any more samples");
      pushUndo();
      const sampler = ensureSampler(t);
      const sounds = soundsOf(sampler);
      for (let i = sounds.length - 1; i >= 0; i--) if (sounds[i]!.minNote <= note && sounds[i]!.maxNote >= note) sounds.splice(i, 1);
      sounds.push(newSound(copy, name, gainDb, mode === "melodic" ? "melodic" : "drum", note));
      applyDrumLaneGains(t);
      refreshSamplerViews(t);
      invalidate();
      return ok(command, { trackId: t.id, index: sampler.index, note, name, mode, file: copy, sounds: sounds.length });
    }
    case "set_drum_lane": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "track not found");
      const note = num(args.note, -1);
      if (note < 0) return err(command, "note (0-127) required");
      const toggle = (arr: number[] | undefined, on: boolean): number[] => {
        const set = new Set(arr ?? []);
        if (on) set.add(note); else set.delete(note);
        return [...set].sort((a, b) => a - b);
      };
      pushUndo();
      if ("mute" in args) t.drumMutedPitches = toggle(t.drumMutedPitches, Boolean(args.mute));
      if ("solo" in args) t.drumSoloPitches = toggle(t.drumSoloPitches, Boolean(args.solo));
      // …and, as applyDrumLaneGains does, park every silenced pad's level at the -48 dB
      // floor (keeping the producer's level) or restore it.
      applyDrumLaneGains(t);
      refreshSamplerViews(t);
      invalidate();
      return ok(command, { trackId: t.id, note, muted: (t.drumMutedPitches ?? []).includes(note), solo: (t.drumSoloPitches ?? []).includes(note) });
    }
    case "rename_track": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "track not found");
      pushUndo(); t.name = str(args.name, t.name); invalidate(); return ok(command);
    }
    // TRK-COLOUR — mirrors cmdSetTrackColor's VALIDATION, not just its happy path. A mock
    // that accepted "red" would let an e2e prove a colour picker works while the real
    // engine rejects it: the mock reproducing engine behaviour faithfully is the whole
    // reason it is allowed to stand in for one (cf. the quantize `num()` coercion, which
    // reproduced a bug so exactly that Playwright could never see it).
    case "set_track_color": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "track not found");
      const c = str(args.color).trim().toLowerCase();
      if (c !== "" && !/^#[0-9a-f]{6}$/.test(c))
        return err(command, `color must be "#rrggbb" or "" to clear, got: ${c}`);
      pushUndo();
      if (c === "") delete t.color; else t.color = c;
      invalidate(); return ok(command);
    }
    // TRK-REORDER — mirrors cmdMoveTrack including the two behaviours an e2e would
    // otherwise get wrong: an out-of-range index CLAMPS (a drag past the end means "last"),
    // and a same-index move SUCCEEDS (a drag that lands where it started is ordinary).
    case "move_track": {
      const from = snapshot.tracks.findIndex((t) => t.id === str(args.trackId));
      if (from < 0) return err(command, "track not found");
      if (args.toIndex === undefined) return err(command, "missing 'toIndex'");
      const orderable = snapshot.tracks.filter((t) => !t.isGroup && !t.isReturn);
      const to = Math.max(0, Math.min(orderable.length - 1, num(args.toIndex, 0)));
      if (to === from) return ok(command);
      pushUndo();
      const [moved] = snapshot.tracks.splice(from, 1);
      snapshot.tracks.splice(to, 0, moved);
      snapshot.tracks.forEach((t, i) => (t.index = i));
      invalidate(); return ok(command);
    }
    // CAP-TRK-002 (#613) — mirrors cmdSetTrackIcon's VALIDATION, not just its happy path.
    // A mock that accepted any string would let a Playwright spec prove an icon picker
    // works while the real engine refuses the click: the mock reproducing engine behaviour
    // faithfully is the whole reason it is allowed to stand in for one. Membership comes
    // from trackIconNames.ts, which trackIcons.test.ts pins against the C++ registry — so
    // there is one list in TS, not a second copy free to drift on its own.
    case "set_track_icon": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "track not found");
      const icon = str(args.icon).trim().toLowerCase();
      if (icon !== "" && !isTrackIconName(icon))
        return err(command, `unknown icon "${icon}" — expected one of: ${TRACK_ICONS.join(", ")}, or "" to clear`);
      pushUndo();
      if (icon === "") delete t.icon; else t.icon = icon;
      invalidate(); return ok(command);
    }
    case "remove_track": {
      const idx = snapshot.tracks.findIndex((t) => t.id === str(args.trackId));
      if (idx < 0) return err(command, "track not found");
      // Native refuses while the transport records onto this track (an armed lane is the
      // mock's record target). Nothing cascades to a paired vocal lane.
      if (snapshot.transport.recording && snapshot.tracks[idx]!.armed)
        return err(command, "cannot delete a track while recording onto it -- stop recording first");
      pushUndo(); snapshot.tracks.splice(idx, 1);
      snapshot.tracks.forEach((t, i) => (t.index = i));
      invalidate(); return ok(command);
    }
    case "set_track_volume": {
      const t = findTrack(str(args.trackId)); if (!t) return err(command, "track not found");
      pushUndo();
      t.volumeDb = num(args.db);
      invalidate(); return ok(command);
    }
    case "set_track_pan": {
      const t = findTrack(str(args.trackId)); if (!t) return err(command, "track not found");
      pushUndo();
      t.pan = num(args.pan);
      invalidate(); return ok(command);
    }
    case "set_track_mute": {
      const t = findTrack(str(args.trackId)); if (!t) return err(command, "track not found");
      pushUndo(); t.mute = Boolean(args.mute);
      invalidate(); return ok(command);
    }
    case "set_track_solo": {
      const t = findTrack(str(args.trackId)); if (!t) return err(command, "track not found");
      pushUndo(); t.solo = Boolean(args.solo);
      invalidate(); return ok(command);
    }
    case "set_track_active": { const t = findTrack(str(args.trackId)); if (!t) return err(command, "track not found"); const active = args.active !== false; if ((t.active ?? true) === active) return ok(command); pushUndo(); t.active = active; invalidate(); return ok(command); }

    // ── sends / returns / aux buses (Wave 8) ─────────────────────────────────
    // A "bus" is an integer; the return is an instrument-free audio track carrying
    // an aux-return (isReturn/returnBus). Send controls live on the source track and
    // route purely by matching bus number. Mirrors MoshOps cmdCreateBus/…
    case "create_bus": {
      pushUndo();
      const used = new Set((snapshot.buses ?? []).map((b) => b.bus));
      let bus = 0; while (used.has(bus)) bus++;
      const name = str(args.name) || `Bus ${bus + 1}`;
      const rt: Track = {
        id: nextTrackId(), index: snapshot.tracks.length, name, type: "audio",
        volumeDb: 0, pan: 0, mute: false, solo: false, clips: [], plugins: [],
        isReturn: true, returnBus: bus,
      };
      snapshot.tracks.push(rt);
      (snapshot.buses ??= []).push({ bus, name, trackId: rt.id });
      invalidate();
      return ok(command, { busNumber: bus, trackId: rt.id, name });
    }
    case "add_send": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "no track");
      const bus = num(args.bus, -1);
      if (!(snapshot.buses ?? []).some((b) => b.bus === bus)) return err(command, "no such bus");
      if ((t.sends ?? []).some((s) => s.bus === bus)) return err(command, "send already exists");
      pushUndo();
      const send: NonNullable<Track["sends"]>[number] = {
        bus,
        db: Math.max(-60, Math.min(6, num(args.db, 0))),
        mute: Boolean(args.mute),
        pan: Math.max(-1, Math.min(1, num(args.pan, 0))),
        preFader: Boolean(args.preFader),
      };
      (t.sends ??= []).push(send);
      ensureSendAutomationPlugin(t, send);
      invalidate();
      return ok(command, { bus });
    }
    case "set_send_level": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "no track");
      const s = (t.sends ?? []).find((x) => x.bus === num(args.bus, -1));
      if (!s) return err(command, "no send to that bus");
      pushUndo();
      s.db = Math.max(-100, Math.min(6, num(args.db, 0)));
      const level = ensureSendAutomationPlugin(t, s).params
        .find((param) => param.index === SEND_LEVEL_PARAM_INDEX);
      if (level) level.value = sendDbToParam(s.db);
      invalidate();
      return ok(command);
    }
    case "set_send_mute": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "no track");
      const s = (t.sends ?? []).find((x) => x.bus === num(args.bus, -1));
      if (!s) return err(command, "no send to that bus");
      pushUndo();
      s.mute = Boolean(args.mute);
      const mute = ensureSendAutomationPlugin(t, s).params
        .find((param) => param.index === SEND_MUTE_PARAM_INDEX);
      if (mute) mute.value = s.mute ? 1 : 0;
      invalidate();
      return ok(command);
    }
    case "set_send_pan": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "no track");
      const s = (t.sends ?? []).find((x) => x.bus === num(args.bus, -1));
      if (!s) return err(command, "no send to that bus");
      pushUndo();
      s.pan = Math.max(-1, Math.min(1, num(args.pan, 0)));
      const pan = ensureSendAutomationPlugin(t, s).params
        .find((param) => param.index === SEND_PAN_PARAM_INDEX);
      if (pan) pan.value = (s.pan + 1) / 2;
      invalidate();
      return ok(command);
    }
    case "set_send_pre_fader": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "no track");
      const s = (t.sends ?? []).find((x) => x.bus === num(args.bus, -1));
      if (!s) return err(command, "no send to that bus");
      pushUndo();
      s.preFader = Boolean(args.preFader);
      invalidate();
      return ok(command);
    }
    case "remove_send": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "no track");
      const i = (t.sends ?? []).findIndex((x) => x.bus === num(args.bus, -1));
      if (i < 0) return err(command, "no send to that bus");
      pushUndo();
      const pluginIndex = t.sends![i].automation?.pluginIndex;
      t.sends!.splice(i, 1);
      if (pluginIndex !== undefined) {
        t.mixerPlugins = (t.mixerPlugins ?? []).filter((plugin) => plugin.index !== pluginIndex);
      }
      invalidate();
      return ok(command);
    }
    case "rename_bus": {
      const bus = num(args.bus, -1);
      const b = (snapshot.buses ?? []).find((x) => x.bus === bus);
      if (!b) return err(command, "no such bus");
      pushUndo();
      b.name = str(args.name, b.name);
      const rt = snapshot.tracks.find((t) => t.isReturn && t.returnBus === bus);
      if (rt) rt.name = b.name;
      invalidate();
      return ok(command, { bus, name: b.name });
    }
    case "remove_bus": {
      const bus = num(args.bus, -1);
      const bi = (snapshot.buses ?? []).findIndex((x) => x.bus === bus);
      if (bi < 0) return err(command, "no such bus");
      pushUndo();
      snapshot.buses!.splice(bi, 1);
      const ti = snapshot.tracks.findIndex((t) => t.isReturn && t.returnBus === bus);
      if (ti >= 0) { snapshot.tracks.splice(ti, 1); snapshot.tracks.forEach((t, i) => (t.index = i)); }
      snapshot.tracks.forEach((t) => { if (t.sends) t.sends = t.sends.filter((s) => s.bus !== bus); });
      invalidate();
      return ok(command, { bus });
    }
    case "export_stems": {
      // G7: one file per non-empty audio track. Mirrors cmdExportStems (MoshOps.cpp ~:10035)
      // deliberately closely, because a mock that is merely plausible makes every test
      // written against it vacuous:
      //   • the old filter was `t.type === "audio"`, which silently dropped DRUM tracks —
      //     native has no type filter at all (trackType is a ValueTree property; a drum
      //     track is the same te::AudioTrack underneath), so a beat never got a stem here;
      //   • the old filter also excluded isReturn, which native does not — returns simply
      //     hold no clips, so they drop out on their own unless includeEmpty is set;
      //   • the old return shape was `files: string[]`; native returns `stems: [{trackId,
      //     name, index, file, bytes}]`, so UI code reading data.stems saw undefined;
      //   • the index is assigned BEFORE the empty-track skip natively, so a default export
      //     over a project with an empty track in the middle leaves GAPS (00, 02, 03).
      const fmt = str(args.format, "wav");
      const ext = fmt === "aif" ? "aif" : fmt;
      const dir = str(args.dir) || "/mock/exports/stems-0";
      const includeEmpty = Boolean(args.includeEmpty);
      const stems = snapshot.tracks
        .filter((t) => !t.isGroup)                       // folder tracks are not AudioTracks
        .map((t, index) => ({ t, index }))               // index counts every audio track…
        .filter(({ t }) => includeEmpty || (t.clips?.length ?? 0) > 0)   // …then empties drop
        .map(({ t, index }) => ({
          trackId: t.id,
          logicalId: t.id,
          name: t.name,
          index,
          file: `${dir}/${String(index).padStart(2, "0")}-${t.name.replace(/[?*:"<>|/\\]/g, "").trim() || "unnamed"}.${ext}`,
          bytes: 1024 * (1 + index),
        }));
      if (stems.length === 0) return err(command, "no renderable tracks (all empty or hidden)");
      return ok(command, {
        dir, format: fmt, bitDepth: num(args.bitDepth, 24),
        sampleRate: 48000, seconds: snapshot.session.length, count: stems.length, stems,
      });
    }

    case "create_section": {
      pushUndo();
      const start = num(args.startBeat, 0);
      const sec = { id: nextSectionId(), name: str(args.name, "Section"), startBeat: start, endBeat: num(args.endBeat, start + 16), color: str(args.color) || undefined };
      (snapshot.sections ??= []).push(sec);
      invalidate(); return ok(command, { sectionId: sec.id });
    }
    case "rename_section": {
      const sec = (snapshot.sections ?? []).find((x) => x.id === str(args.sectionId));
      if (!sec) return err(command, "section not found");
      pushUndo(); sec.name = str(args.name, sec.name); invalidate(); return ok(command);
    }
    case "move_section": {
      const sec = (snapshot.sections ?? []).find((x) => x.id === str(args.sectionId));
      if (!sec) return err(command, "section not found");
      pushUndo(); sec.startBeat = num(args.startBeat, sec.startBeat); sec.endBeat = num(args.endBeat, sec.endBeat); invalidate(); return ok(command);
    }
    case "remove_section": {
      const list = snapshot.sections ?? [];
      const idx = list.findIndex((x) => x.id === str(args.sectionId));
      if (idx < 0) return err(command, "section not found");
      pushUndo(); list.splice(idx, 1); invalidate(); return ok(command);
    }

    // ── LYR-001 — lyric sheet (per-track) ────────────────────────────────────
    case "create_lyric_sheet": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "track not found");
      if (t.lyricSheet) return err(command, "track already has a lyric sheet");
      pushUndo();
      const sheet: LyricSheet = {
        id: `ls-${t.id}`,
        grid: str(args.grid, "1/16"),
        language: str(args.language, "en"),
        topic: str(args.topic, ""),
        mood: str(args.mood, ""),
        explicit: str(args.explicit, "allow"),
        rhymeStrictness: "slant",
        styleBias: false,
        specVersion: 1,
        lines: [],
      };
      t.lyricSheet = sheet;
      invalidate();
      return ok(command, { sheetId: sheet.id, trackId: t.id });
    }
    case "remove_lyric_sheet": {
      const t = findTrack(str(args.trackId));
      if (!t?.lyricSheet) return err(command, "track has no lyric sheet");
      pushUndo(); delete t.lyricSheet; invalidate(); return ok(command);
    }
    case "set_lyric_constraint": {
      const t = findTrack(str(args.trackId));
      if (!t?.lyricSheet) return err(command, "track has no lyric sheet");
      pushUndo();
      const s = t.lyricSheet;
      const analysisBefore = mockAnalysisFingerprint(s);
      if (args.grid != null) s.grid = str(args.grid, s.grid);
      if (args.topic != null) s.topic = str(args.topic, s.topic);
      if (args.mood != null) s.mood = str(args.mood, s.mood);
      if (args.explicit != null) s.explicit = str(args.explicit, s.explicit);
      if (args.rhymeStrictness != null) s.rhymeStrictness = str(args.rhymeStrictness, s.rhymeStrictness);
      if (args.styleBias != null) s.styleBias = !!args.styleBias;
      clearAnalysisIfChanged(s, analysisBefore);
      invalidate(); return ok(command);
    }
    case "set_lyric_line": {
      const t = findTrack(str(args.trackId));
      if (!t?.lyricSheet) return err(command, "track has no lyric sheet");
      const idx = num(args.lineIndex, -1);
      if (idx < 0) return err(command, "lineIndex required");
      const lines = t.lyricSheet.lines;
      if (idx > lines.length) return err(command, "lineIndex out of range");
      pushUndo();
      const analysisBefore = mockAnalysisFingerprint(t.lyricSheet);
      let line = lines.find((l) => l.index === idx);
      if (!line) {
        line = { index: idx, role: str(args.role, "verse"), seedText: "", text: "", syllableTarget: 0, syllableTol: 1, stress: "", rhymeGroup: "", rhymeStrictness: "", locked: false, sectionId: "", status: "empty" };
        lines.push(line);
      }
      // Native parity: an edit that changes the effective lyric of a verbatim "sung"
      // line demotes it to "edited"; a seed edit on a finalized line mirrors into text.
      if (args.text != null && line.origin === "sung" && str(args.text, line.text) !== line.text)
        line.origin = "edited";
      if (args.seedText != null && line.text.trim() && str(args.seedText, "") !== line.text) {
        if (line.origin === "sung") line.origin = "edited";
        line.text = str(args.seedText, line.text);
      }
      if (args.text != null) line.text = str(args.text, line.text);
      if (args.role != null) line.role = str(args.role, line.role);
      if (args.seedText != null) line.seedText = str(args.seedText, line.seedText);
      if (args.syllableTarget != null) line.syllableTarget = num(args.syllableTarget, line.syllableTarget);
      if (args.syllableTol != null) line.syllableTol = num(args.syllableTol, line.syllableTol);
      if (args.stress != null) line.stress = str(args.stress, line.stress);
      if (args.rhymeGroup != null) line.rhymeGroup = str(args.rhymeGroup, line.rhymeGroup);
      if (args.rhymeStrictness != null) line.rhymeStrictness = str(args.rhymeStrictness, line.rhymeStrictness);
      if (args.locked != null) line.locked = Boolean(args.locked);
      if (args.sectionId != null) line.sectionId = str(args.sectionId, line.sectionId);
      // Content present → no longer "empty"; but a Phase-2 `skeleton` line keeps its status
      // while the producer edits the grid (the +/- syllable stepper) — confirm_skeleton flips it.
      if ((args.text != null || args.seedText != null) && line.status !== "skeleton" && (line.text || line.seedText)) line.status = "seed";
      refreshSingable(line);
      clearAnalysisIfChanged(t.lyricSheet, analysisBefore);
      invalidate(); return ok(command, { lineIndex: idx });
    }
    case "remove_lyric_line": {
      const t = findTrack(str(args.trackId));
      if (!t?.lyricSheet) return err(command, "track has no lyric sheet");
      const idx = num(args.lineIndex, -1);
      const at = t.lyricSheet.lines.findIndex((l) => l.index === idx);
      if (at < 0) return err(command, "no line at index " + idx);
      pushUndo();
      const analysisBefore = mockAnalysisFingerprint(t.lyricSheet);
      t.lyricSheet.lines.splice(at, 1);
      t.lyricSheet.lines.forEach((l, i) => (l.index = i)); // keep dense
      clearAnalysisIfChanged(t.lyricSheet, analysisBefore);
      invalidate(); return ok(command);
    }
    case "get_rhymes": {
      const word = str(args.word).trim();
      if (!word) return err(command, "word required");
      let strictness = str(args.strictness, "slant");
      if (!["perfect", "slant", "free"].includes(strictness)) strictness = "slant";
      const candidates = mockRhymes(word, num(args.maxN, 50), num(args.syllables, 0));
      return ok(command, { ok: true, word, strictness, inDict: word.toLowerCase() in MOCK_RHYMES, candidates });
    }
    case "complete_lyrics":
    case "fill_lyric_gap":
    case "suggest_next_line":
    case "regenerate_lyric": {
      const t = findTrack(str(args.trackId));
      if (!t?.lyricSheet) return err(command, "track has no lyric sheet");
      const sheet = t.lyricSheet;
      let targets: LyricLine[];
      if (command === "complete_lyrics") targets = sheet.lines.filter(mockFillable);
      else if (command === "suggest_next_line") targets = sheet.lines.filter((l) => l.index === num(args.afterIndex, -1) + 1 && mockFillable(l));
      else { // fill_lyric_gap / regenerate_lyric
        const l = sheet.lines.find((x) => x.index === num(args.lineIndex, -1));
        if (command === "regenerate_lyric" && l) l.regen = (l.regen ?? 0) + 1;
        targets = l && mockFillable(l) ? [l] : [];
      }
      const lines = targets.map((l) => {
        l.proposals = mockProposals(l, sheet);
        l.status = "proposed";
        return { index: l.index, proposals: l.proposals };
      });
      invalidate();
      return ok(command, { status: "proposed", lineCount: lines.length, lines });
    }
    case "cancel_lyric_job": {
      const t = findTrack(str(args.trackId));
      if (t?.lyricSheet) t.lyricSheet.lines.forEach((l) => { if (l.status === "generating") l.status = l.text || l.seedText ? "seed" : "empty"; });
      invalidate();
      return ok(command);
    }
    case "accept_lyric_proposal": {
      const t = findTrack(str(args.trackId));
      const sheet = t?.lyricSheet;
      const l = sheet?.lines.find((x) => x.index === num(args.lineIndex, -1));
      const pi = num(args.proposalIndex, 0);
      if (!sheet || !l) return err(command, "no line at index");
      const p = l.proposals?.[pi];
      if (!p) return err(command, "no proposal at that index");
      pushUndo();
      const analysisBefore = mockAnalysisFingerprint(sheet);
      l.text = p.text;
      l.status = "asserted";
      // Native parity (approximation — the mock has no heard blob): a line whose take
      // anchors fed the proposal lands "mixed", otherwise "generated".
      l.origin = l.origin === "partial" ? "mixed" : "generated";
      delete l.proposals;
      refreshSingable(l);
      clearAnalysisIfChanged(sheet, analysisBefore);
      mockCorpusLines += 1; // §7 — auto-accumulate the accepted line into the voice corpus
      invalidate();
      return ok(command, { text: p.text });
    }
    case "assert_lyric_line": {
      const t = findTrack(str(args.trackId));
      const sheet = t?.lyricSheet;
      const l = sheet?.lines.find((x) => x.index === num(args.lineIndex, -1));
      if (!sheet || !l) return err(command, "no line at index");
      const text = args.text != null ? str(args.text) : l.text;
      if (!completeLyricText(text)) return err(command, "line needs complete words before it can be asserted");
      pushUndo();
      const analysisBefore = mockAnalysisFingerprint(sheet);
      l.text = text.trim();
      l.status = "asserted";
      delete l.proposals;
      refreshSingable(l);
      clearAnalysisIfChanged(sheet, analysisBefore);
      invalidate();
      return ok(command, { text: l.text });
    }
    case "get_lyric_corpus_stats":
      return ok(command, { lines: mockCorpusLines });
    case "agent_memory_write": {
      const scope = str(args.scope);
      if (scope !== "global" && scope !== "project")
        return err(command, "'scope' must be \"global\" or \"project\"");
      if (!agentMemoryItemValid(args.item))
        return err(command, "missing or invalid 'item' (must be a non-empty JSON object or string)");
      const explicitFlag = Boolean(args.explicit);

      if (scope === "global") {
        const kind = str(args.kind);
        if (!(AGENT_MEMORY_GLOBAL_KINDS as readonly string[]).includes(kind))
          return err(command, "'kind' must be one of \"preference\", \"drum_pattern\", \"lyric_framework\" for global scope");
        const store = mockAgentMemoryGlobal[kind];
        const res = agentMemoryApplyWrite(store, { ts: ++mockAgentMemoryTs, kind, explicit: explicitFlag, item: args.item });
        if (!res.ok) return err(command, res.error!);
        return ok(command, { count: store.length });
      }

      const kind = args.kind !== undefined ? str(args.kind) : "note";
      const res = agentMemoryApplyWrite(mockAgentMemoryProject, { ts: ++mockAgentMemoryTs, kind, explicit: explicitFlag, item: args.item });
      if (!res.ok) return err(command, res.error!);
      return ok(command, { count: mockAgentMemoryProject.length });
    }
    case "agent_memory_read": {
      const scope = str(args.scope);
      if (scope !== "global" && scope !== "project")
        return err(command, "'scope' must be \"global\" or \"project\"");
      const limit = num(args.limit, 50);

      if (scope === "global") {
        const kind = str(args.kind);
        if (kind && !(AGENT_MEMORY_GLOBAL_KINDS as readonly string[]).includes(kind))
          return err(command, "'kind' must be one of \"preference\", \"drum_pattern\", \"lyric_framework\" for global scope");
        const merged = kind ? [...mockAgentMemoryGlobal[kind]] : AGENT_MEMORY_GLOBAL_KINDS.flatMap((k) => mockAgentMemoryGlobal[k]);
        return ok(command, { items: agentMemorySelectForRead(merged, limit) });
      }
      return ok(command, { items: agentMemorySelectForRead(mockAgentMemoryProject, limit) });
    }
    // AGT-MEM (M3) — mirrors MoshOps::cmdAgentMemoryDelete: global scope's `kind`
    // selects WHICH FILE to search (all three when omitted); project scope's `kind`,
    // if given, is an extra safety check against the found item's own kind field.
    case "agent_memory_delete": {
      const scope = str(args.scope);
      if (scope !== "global" && scope !== "project")
        return err(command, "'scope' must be \"global\" or \"project\"");
      if (args.ts === undefined) return err(command, "missing 'ts'");
      const ts = num(args.ts, NaN);

      if (scope === "global") {
        const kind = str(args.kind);
        if (kind && !(AGENT_MEMORY_GLOBAL_KINDS as readonly string[]).includes(kind))
          return err(command, "'kind' must be one of \"preference\", \"drum_pattern\", \"lyric_framework\" for global scope");
        const kindsToSearch = kind ? [kind] : AGENT_MEMORY_GLOBAL_KINDS;
        for (const k of kindsToSearch) {
          const store = mockAgentMemoryGlobal[k];
          const idx = store.findIndex((r) => r.ts === ts);
          if (idx >= 0) {
            store.splice(idx, 1);
            return ok(command, { count: store.length });
          }
        }
        return err(command, `no item with ts ${ts} found`);
      }

      const kind = str(args.kind);
      const idx = mockAgentMemoryProject.findIndex((r) => r.ts === ts && (!kind || r.kind === kind));
      if (idx < 0) return err(command, `no item with ts ${ts} found`);
      mockAgentMemoryProject.splice(idx, 1);
      return ok(command, { count: mockAgentMemoryProject.length });
    }
    // AGT-MEM (M3) — mirrors MoshOps::cmdAgentMemoryClear: global scope's `kind`
    // wipes just that ONE kind's store (all three when omitted); project scope's
    // `kind`, if given, removes only notes carrying that kind field.
    case "agent_memory_clear": {
      const scope = str(args.scope);
      if (scope !== "global" && scope !== "project")
        return err(command, "'scope' must be \"global\" or \"project\"");
      const kind = str(args.kind);

      if (scope === "global") {
        if (kind && !(AGENT_MEMORY_GLOBAL_KINDS as readonly string[]).includes(kind))
          return err(command, "'kind' must be one of \"preference\", \"drum_pattern\", \"lyric_framework\" for global scope");
        const kindsToClear = kind ? [kind] : AGENT_MEMORY_GLOBAL_KINDS;
        let cleared = 0;
        for (const k of kindsToClear) {
          cleared += mockAgentMemoryGlobal[k].length;
          mockAgentMemoryGlobal[k] = [];
        }
        return ok(command, { cleared });
      }

      const before = mockAgentMemoryProject.length;
      if (!kind) {
        mockAgentMemoryProject = [];
        return ok(command, { cleared: before });
      }
      const kept = mockAgentMemoryProject.filter((r) => r.kind !== kind);
      const cleared = mockAgentMemoryProject.length - kept.length;
      mockAgentMemoryProject = kept;
      return ok(command, { cleared });
    }
    case "reject_lyric_proposal": {
      const t = findTrack(str(args.trackId));
      const l = t?.lyricSheet?.lines.find((x) => x.index === num(args.lineIndex, -1));
      if (!l) return err(command, "no line at index");
      delete l.proposals;
      l.status = l.text || l.seedText ? "seed" : "empty";
      invalidate();
      return ok(command);
    }
    case "analyze_lyrics": {
      const t = findTrack(str(args.trackId));
      if (!t?.lyricSheet) return err(command, "track has no lyric sheet");
      const sheet = t.lyricSheet;
      sheet.lines.forEach((l) => { l.analysis = mockAnalysis(l, sheet); });
      invalidate();
      return ok(command, { status: "analyzed", lineCount: sheet.lines.length });
    }

    case "create_annotation": {
      const normalizedMemory = mockMemoryLocation(args.memoryLocation);
      if (normalizedMemory.error) return err(command, normalizedMemory.error);
      pushUndo();
      const ann: Annotation = {
        id: str(args.annotationId) || nextAnnotationId(),
        text: str(args.text, ""),
        beat: num(args.beat, 0),
        color: str(args.color) || undefined,
        author: args.author != null ? str(args.author) : undefined,
        ...(normalizedMemory.value
          ? { memoryLocation: structuredClone(normalizedMemory.value) }
          : {}),
      };
      (snapshot.annotations ??= []).push(ann);
      invalidate(); return ok(command, { annotationId: ann.id });
    }
    case "edit_annotation": {
      const ann = (snapshot.annotations ?? []).find((x) => x.id === str(args.annotationId));
      if (!ann) return err(command, "annotation not found");
      const normalizedMemory = mockMemoryLocation(args.memoryLocation);
      if (Object.prototype.hasOwnProperty.call(args, "memoryLocation") && normalizedMemory.error) {
        return err(command, normalizedMemory.error);
      }
      pushUndo();
      if (args.text != null) ann.text = str(args.text, ann.text);
      if (args.color != null) ann.color = str(args.color) || undefined;
      if (Object.prototype.hasOwnProperty.call(args, "memoryLocation")) {
        ann.memoryLocation = normalizedMemory.value
          ? structuredClone(normalizedMemory.value)
          : undefined;
      }
      invalidate(); return ok(command);
    }
    case "move_annotation": {
      const ann = (snapshot.annotations ?? []).find((x) => x.id === str(args.annotationId));
      if (!ann) return err(command, "annotation not found");
      pushUndo(); ann.beat = num(args.beat, ann.beat); invalidate(); return ok(command);
    }
    case "remove_annotation": {
      const list = snapshot.annotations ?? [];
      const idx = list.findIndex((x) => x.id === str(args.annotationId));
      if (idx < 0) return err(command, "annotation not found");
      pushUndo(); list.splice(idx, 1); invalidate(); return ok(command);
    }

    case "add_test_tone_clip": {
      const t = findTrack(str(args.trackId)) ?? snapshot.tracks[0];
      if (!t) return err(command, "no track");
      pushUndo();
      const c = waveClip("tone", num(args.start, snapshot.transport.position), num(args.seconds, 2));
      t.clips.push(c); invalidate(); return ok(command, { clipId: c.id });
    }
    case "import_clip": {
      const file = str(args.file);
      const name = str(args.name) || (file.split("/").pop() ?? "clip");
      // Honor startSeconds (the real cmdImportClip contract); fall back to `start`.
      // The real engine imports the whole file at its own duration and models no
      // trim, so use a fixed placeholder length here rather than an args.length the
      // engine would ignore (matching cmdImportClip, not faking a trimmed clip). The
      // fixture beats under /mock/beats/ have a real duration and tempo (see MOCK_BEATS).
      const targetError = mockImportTargetError(str(args.trackId), args.newTrack === true);
      if (targetError) return err(command, targetError);
      const beatBpm = file.startsWith(MOCK_BEAT_DIR) ? MOCK_BEAT_BPM : undefined;
      return mockImportWave(command, file, name, str(args.trackId),
        num(args.startSeconds, num(args.start, 0)), beatBpm, args.newTrack === true);
    }
    // Bytes over the bridge (a drop). Native writes the bytes into the session's imports
    // and runs the SAME importWaveFileToTrack as import_clip. Without bytes it keeps its old
    // graceful no-op (AL-017's allowlisted passthrough, bridgeMockFailClosed.test.ts).
    case "import_clip_data": {
      const name = str(args.name);
      const data = str(args.dataBase64);
      if (!data) return ok(command);
      if (!name) return err(command, "missing 'name'");
      const targetError = mockImportTargetError(str(args.trackId), args.newTrack === true);
      if (targetError) return err(command, targetError);
      // No audio to analyse in the mock: a tempo in the file name stands in for what the
      // engine would hear in a real "88bpm" loop; otherwise detect falls back to its stub.
      const named = /(\d{2,3})\s?bpm/i.exec(name);
      const nameBpm = named && Number(named[1]) >= 40 && Number(named[1]) <= 240 ? Number(named[1]) : undefined;
      return mockImportWave(command, `/mock/imports/${name}`, name, str(args.trackId),
        num(args.startSeconds, num(args.start, 0)), nameBpm, args.newTrack === true);
    }
    case "move_clip": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found");
      // CAP-CLP-017 — the cross-track refusal is validated BEFORE any mutation, exactly
      // like the native handler: ripple describes a distance on the track the clip is
      // leaving, so it has no meaning across a move to another one.
      // Strict trackId, as native: a trackId naming no track is "no track: <id>" before
      // anything moves (it used to be ignored after the time move had landed). An absent
      // or empty trackId still means "stay on this track".
      const hasDest = str(args.trackId) !== "";
      const dest = hasDest ? findTrack(str(args.trackId)) : undefined;
      if (hasDest && !dest) return err(command, `no track: ${str(args.trackId)}`);
      const changesTrack = !!dest && dest !== f.track;
      if (args.ripple && changesTrack)
        return err(command, "ripple:true cannot be combined with a move to another track");
      pushUndo();
      const oldStart = f.clip.start, oldEnd = f.clip.start + f.clip.length;
      f.clip.start = Math.max(0, num(args.start, f.clip.start));
      if (changesTrack && dest) { // move across tracks, same undo step as the time move
        f.track.clips = f.track.clips.filter((c) => c.id !== f.clip.id);
        dest.clips.push(f.clip);
      }
      // CAP-CLP-017 — opt-in ripple (default absent ⇒ path above unchanged): same-track
      // clips at/after this clip's OLD end follow by the move distance. Mirrors
      // rippleShiftClipsAfter exactly — negative-start clamp, moved clip excluded.
      if (args.ripple) {
        const delta = f.clip.start - oldStart;
        if (Math.abs(delta) > 1e-6)
          for (const c of f.track.clips)
            if (c.id !== f.clip.id && c.start >= oldEnd - 1e-6)
              c.start = Math.max(0, c.start + delta);
      }
      invalidate(); return ok(command);
    }
    case "trim_clip": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found");
      pushUndo();
      const oldEnd = f.clip.start + f.clip.length;
      if ("start" in args) f.clip.start = Math.max(0, num(args.start, f.clip.start));
      if ("length" in args) f.clip.length = Math.max(0.05, num(args.length, f.clip.length));
      if ("offset" in args) f.clip.offset = Math.max(0, num(args.offset, f.clip.offset));
      // ARR-011 — opt-in ripple (default absent ⇒ path above unchanged): same-track
      // clips at/after the OLD end follow the end delta (mirrors rippleShiftClipsAfter:
      // negative-start clamp, the trimmed clip itself excluded).
      if (args.ripple) {
        const delta = f.clip.start + f.clip.length - oldEnd;
        if (Math.abs(delta) > 1e-6)
          for (const c of f.track.clips)
            if (c.id !== f.clip.id && c.start >= oldEnd - 1e-6)
              c.start = Math.max(0, c.start + delta);
      }
      invalidate(); return ok(command);
    }
    case "split_clip": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found");
      // P1 split normalization (native parity): absolute wins when strictly inside;
      // else a clip-relative resolution (start + t) is accepted; edges/outside error.
      const tReq = num(args.time);
      const s0 = f.clip.start, s1 = f.clip.start + f.clip.length, EPS = 1e-6;
      const insideClip = (x: number) => x > s0 + EPS && x < s1 - EPS;
      let t = tReq;
      if (!insideClip(t)) {
        const rel = s0 + tReq;
        if (insideClip(rel)) t = rel;
        else return err(command, `split point outside clip: time ${tReq} (relative candidate ${rel}) not strictly inside [${s0}, ${s1}]`);
      }
      pushUndo();
      if (f.clip.type === "midi") {
        // MIDI halves keep their type and partition their notes at the cut (the
        // engine's splitClip does exactly this; the wave-only path below predates
        // MIDI splitting in the mock — consolidate_clips' e2e exposed it).
        const beatsPerSec = (snapshot.session.tempo ?? 120) / 60;
        const cutBeat = (t - f.clip.start) * beatsPerSec;
        const leftNotes = (f.clip.notes ?? []).filter((n) => n.start < cutBeat);
        const rightNotes = (f.clip.notes ?? [])
          .filter((n) => n.start >= cutBeat)
          .map((n) => ({ ...n, start: n.start - cutBeat }));
        const right = midiClip(f.clip.name, t, f.clip.start + f.clip.length - t, rightNotes);
        f.clip.notes = leftNotes;
        f.clip.length = t - f.clip.start;
        f.track.clips.push(right);
        invalidate(); return ok(command, { clipId: right.id });
      }
      const right = waveClip(f.clip.name, t, f.clip.start + f.clip.length - t);
      right.offset = f.clip.offset + (t - f.clip.start);
      f.clip.length = t - f.clip.start;
      f.track.clips.push(right);
      invalidate(); return ok(command, { clipId: right.id });
    }
    case "remove_clip": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "no clip");   // native's string
      pushUndo(); f.track.clips = f.track.clips.filter((c) => c.id !== f.clip.id); invalidate(); return ok(command);
    }
    case "bounce_track": {
      // Mirrors cmdBounceTrack's STATE changes (the audio render itself is engine-verified
      // in the native selftest; the mock models the resulting clip/track structure).
      const t = snapshot.tracks.find((tr) => tr.id === str(args.trackId));
      if (!t || t.isGroup || t.isReturn) return err(command, "no bounceable track (groups, returns and the master bus can't be bounced)");
      const mode = str(args.mode);
      if (mode !== "inPlace" && mode !== "newTrack") return err(command, "mode must be inPlace|newTrack");
      const lastEnd = t.clips.reduce((m, c) => Math.max(m, c.start + c.length), 0);
      if (lastEnd <= 1e-4) return err(command, "track has no clips to bounce");
      pushUndo();
      const rendered: Clip = { id: nextClipId(), name: t.name, type: "wave",
                               start: 0, length: lastEnd, offset: 0, hasRenderLayer: false };
      if (mode === "inPlace") {
        t.clips = [rendered];
        invalidate();
        return ok(command, { mode, length: lastEnd, trackId: t.id, clipId: rendered.id });
      }
      const idx = snapshot.tracks.indexOf(t);
      const nt: Track = { id: nextTrackId(), index: idx + 1, name: `${t.name} (bounce)`, type: "audio",
                          volumeDb: 0, pan: 0, mute: false, solo: false, clips: [rendered], plugins: [] } as Track;
      snapshot.tracks.splice(idx + 1, 0, nt);
      snapshot.tracks.forEach((tr, i) => (tr.index = i));
      invalidate();
      return ok(command, { mode, length: lastEnd, trackId: nt.id, clipId: rendered.id, sourceTrackId: t.id });
    }
    case "freeze_track": {
      // Mirrors cmdFreezeTrack's STATE changes (the audio render itself is
      // engine-verified in the native selftest): the clips become one wave clip
      // spanning [0, last end], every device is parked (enabled false), and the
      // additive frozen marker goes on the track. Undo semantics ride pushUndo,
      // same as the engine's single transaction.
      const t = snapshot.tracks.find((tr) => tr.id === str(args.trackId));
      if (!t || t.isGroup || t.isReturn) return err(command, "no freezable track (groups, returns and the master bus can't be frozen)");
      if (t.frozen) return err(command, "track is already frozen");
      const lastEnd = t.clips.reduce((m, c) => Math.max(m, c.start + c.length), 0);
      if (lastEnd <= 1e-4) return err(command, "track has no clips to freeze");
      pushUndo();
      const rendered: Clip = { id: nextClipId(), name: t.name, type: "wave",
                               start: 0, length: lastEnd, offset: 0, hasRenderLayer: false };
      t.clips = [rendered];
      for (const p of t.plugins ?? []) p.enabled = false;
      t.frozen = true;
      invalidate();
      return ok(command, { clipId: rendered.id });
    }
    case "unfreeze_track": {
      // Mirrors cmdUnfreezeTrack: devices back on, marker gone, rendered clips STAY.
      const t = snapshot.tracks.find((tr) => tr.id === str(args.trackId));
      if (!t) return err(command, "no track");
      if (!t.frozen) return err(command, "track is not frozen");
      pushUndo();
      for (const p of t.plugins ?? []) p.enabled = true;
      delete t.frozen;   // additive-absent — the snapshot's unfrozen shape
      invalidate();
      return ok(command);
    }
    // ARR-011 — remove everything in [start, end] across ALL tracks (or an optional
    // trackIds subset — a real JSON array, deliberately NOT in the agent catalog).
    // Produces the same end state as the native split-at-bounds + remove-inside
    // pipeline: straddling clips keep their outside piece(s), the right piece is a
    // NEW clip (native splitClip mints the new id on the right half) whose source
    // offset advances past the removed span; MIDI pieces keep the notes that fall
    // inside them (beats re-based via the session tempo). ripple:true then slides
    // every clip at/after the range END left by the range length (clamped at 0).
    case "delete_time_range": {
      const start = num(args.start, 0), end = num(args.end, 0);
      if (!(start < end)) return err(command, "start must be less than end");
      const ripple = Boolean(args.ripple);
      const idsArg = Array.isArray(args.trackIds) ? (args.trackIds as unknown[]).map(String) : null;
      const targets = idsArg ? snapshot.tracks.filter((t) => idsArg.includes(t.id)) : snapshot.tracks;
      pushUndo();
      const EPS = 5e-4;
      const beatsPerSec = (snapshot.session.tempo || 120) / 60;
      let removed = 0, splits = 0;
      for (const t of targets) {
        const next: typeof t.clips = [];
        for (const c of t.clips) {
          const c0 = c.start, c1 = c.start + c.length;
          if (c1 <= start + EPS || c0 >= end - EPS) { next.push(c); continue; }   // fully outside
          const leftKeep = c0 < start - EPS;
          const rightKeep = c1 > end + EPS;
          if (rightKeep) {
            const right = JSON.parse(JSON.stringify(c)) as typeof c;
            right.id = nextClipId();
            right.start = end;
            right.length = c1 - end;
            right.offset = (c.offset ?? 0) + (end - c0);
            if (right.notes) {
              const cutBeats = (end - c0) * beatsPerSec;
              right.notes = right.notes
                .filter((n) => n.start >= cutBeats - 1e-9)
                .map((n) => ({ ...n, start: n.start - cutBeats }));
              reindexNotes(right);
            }
            next.push(right);
            splits++;
          }
          if (leftKeep) {
            c.length = start - c0;
            if (c.notes) {
              const keepBeats = (start - c0) * beatsPerSec;
              c.notes = c.notes.filter((n) => n.start < keepBeats - 1e-9);
              reindexNotes(c);
            }
            next.push(c);
            splits++;
          }
          removed++;   // the middle segment is gone
        }
        t.clips = next.sort((a, b) => a.start - b.start);
        if (ripple)
          for (const c of t.clips)
            if (c.start >= end - 1e-6) c.start = Math.max(0, c.start - (end - start));
      }
      invalidate();
      return ok(command, { removed, splits, tracks: targets.length, ripple });
    }
    // CAP-CLP-017 — insert_time: open `duration` seconds at `start` and push everything
    // after it right. The inverse of the ripple delete above, and modelled here to the
    // same depth the mock models anything: clips (split at the point, then shifted),
    // plugin-parameter automation on the targeted tracks AND the master bus (points
    // shifted, with hold points at both edges of the new span so the value is held FLAT
    // across it), the tempo map, beat-anchored sections/annotations, and the loop region.
    //
    // The one native behaviour the mock does NOT reproduce is the clip-ORDER hazard the
    // native handler exists to dodge (Tracktion sorts its clip list asynchronously; a JS
    // array has no such thing). So a green mock run is NOT evidence about that — the
    // "clips in un-sorted order" case is proven in --selftest against the real engine.
    case "insert_time": {
      const start = num(args.start, 0), duration = num(args.duration, 0);
      if (start < 0) return err(command, "start must be >= 0");
      if (!(duration > 0)) return err(command, "duration must be greater than 0");
      const idsArg = Array.isArray(args.trackIds) ? (args.trackIds as unknown[]).map(String) : null;
      const scoped = idsArg !== null;
      const targets = idsArg ? snapshot.tracks.filter((t) => idsArg.includes(t.id)) : snapshot.tracks;
      pushUndo();
      const EPS = 1e-6;
      const beatsPerSec = (snapshot.session.tempo || 120) / 60;

      // Points at/after the insertion point move right; a hold point at each edge keeps
      // the value in force at `start` flat across the new space instead of stretching a
      // ramp through it. Mirrors te::Track::insertSpaceIntoTrack, which is what the
      // native side calls.
      const shiftAutomation = (plugins: typeof snapshot.tracks[number]["plugins"]) => {
        for (const pl of plugins ?? [])
          for (const p of pl.params ?? []) {
            if (!p.points?.length) continue;
            // Linear between neighbours, flat outside the curve's own span — the shape
            // te::AutomationCurve::getValueAt produces for the curve:0 points
            // add_automation_point writes. A step-function read here would report the
            // wrong held value and quietly make the hold pair a lie.
            const valueAt = (t: number) => {
              const pts = p.points!;
              if (t <= pts[0].t + EPS) return pts[0].v;
              for (let i = 1; i < pts.length; i++) {
                if (t > pts[i].t + EPS) continue;
                const span = pts[i].t - pts[i - 1].t;
                return span <= EPS ? pts[i].v
                  : pts[i - 1].v + (pts[i].v - pts[i - 1].v) * ((t - pts[i - 1].t) / span);
              }
              return pts[pts.length - 1].v;
            };
            const held = valueAt(start);
            for (const pt of p.points) if (pt.t >= start - EPS) pt.t += duration;
            p.points.push({ t: start, v: held }, { t: start + duration, v: held });
            p.points.sort((a, b) => a.t - b.t);
          }
      };

      let splits = 0, clipsMoved = 0;
      for (const t of targets) {
        const next: typeof t.clips = [];
        for (const c of t.clips) {
          const c0 = c.start, c1 = c.start + c.length;
          if (c0 < start - EPS && c1 > start + EPS) {   // straddles → split at the point
            const right = JSON.parse(JSON.stringify(c)) as typeof c;
            right.id = nextClipId();
            right.start = start;
            right.length = c1 - start;
            right.offset = (c.offset ?? 0) + (start - c0);
            if (right.notes) {
              const cutBeats = (start - c0) * beatsPerSec;
              right.notes = right.notes.filter((n) => n.start >= cutBeats - 1e-9)
                                       .map((n) => ({ ...n, start: n.start - cutBeats }));
              reindexNotes(right);
            }
            c.length = start - c0;
            if (c.notes) {
              const keepBeats = (start - c0) * beatsPerSec;
              c.notes = c.notes.filter((n) => n.start < keepBeats - 1e-9);
              reindexNotes(c);
            }
            next.push(c, right);
            splits++;
          } else next.push(c);
        }
        for (const c of next)
          if (c.start >= start - EPS) { c.start += duration; clipsMoved++; }
        t.clips = next.sort((a, b) => a.start - b.start);
        shiftAutomation(t.plugins);
      }

      let sectionsMoved = 0, annotationsMoved = 0, loopShifted = false;
      if (!scoped) {
        shiftAutomation(snapshot.master?.plugins);
        for (const m of snapshot.session.tempoMap ?? []) if (m.time >= start - EPS) m.time += duration;
        // Sections/annotations are BEAT-anchored: shift by the beat width of the new span.
        const beatAt = start * beatsPerSec, beatDelta = duration * beatsPerSec;
        for (const s of snapshot.sections ?? []) {
          if (s.endBeat <= beatAt + EPS) continue;
          if (s.startBeat >= beatAt - EPS) s.startBeat += beatDelta;   // whole → moves
          s.endBeat += beatDelta;                                      // straddling → grows
          sectionsMoved++;
        }
        for (const a of snapshot.annotations ?? [])
          if (a.beat >= beatAt - EPS) { a.beat += beatDelta; annotationsMoved++; }
        const tr = snapshot.transport;
        if (tr.loopEnd - tr.loopStart > EPS && tr.loopEnd > start + EPS) {
          if (tr.loopStart >= start - EPS) tr.loopStart += duration;   // whole → moves
          tr.loopEnd += duration;                                      // straddling → grows
          loopShifted = true;
        }
      }
      invalidate();
      return ok(command, { start, duration, tracks: targets.length, splits, clipsMoved,
                           sectionsMoved, annotationsMoved, loopShifted, scoped });
    }
    case "duplicate_clip": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found");
      pushUndo();
      const dup: Clip = {
        ...f.clip,
        id: nextClipId(),
        start: f.clip.start + f.clip.length,
        notes: f.clip.notes?.map((note) => ({ ...note })),
        clipGainPoints: f.clip.clipGainPoints?.map((point) => ({ ...point })),
      };
      f.track.clips.push(dup); invalidate(); return ok(command, { newClipId: dup.id });
    }
    case "consolidate_clips": {
      // Mirrors MoshOps::cmdConsolidateClips — MIDI-only merge, one undo step, notes
      // re-anchored clip-local. The mock's session tempo drives seconds→beats (its
      // clips are seconds, its notes clip-local beats; the tempo map is a UI-side
      // concern here — the seed and every test project are constant-tempo).
      const ids = (Array.isArray(args.clipIds) ? args.clipIds : []).map(String);
      const found = ids.map((id) => findClip(id)).filter((f): f is NonNullable<typeof f> => !!f);
      if (found.length === 0) return err(command, "no clips found");
      const track = found[0].track;
      let midiCount = 0, waveCount = 0;
      for (const f of found) {
        if (f.track !== track) return err(command, "consolidate works within one track");
        if (f.clip.type === "midi") midiCount++;
        else if (f.clip.type === "wave") waveCount++;
        else return err(command, "consolidate works on MIDI and audio clips");
      }
      if (midiCount > 0 && waveCount > 0)
        return err(command, "a mixed MIDI + audio selection can't consolidate — consolidate per type (Live's rule)");
      if (waveCount > 0) {
        // WAVE path — mirrors the engine's render-consolidate at the structure level
        // (audio content is engine-verified in the native selftest).
        const spanStart = Math.min(...found.map((f) => f.clip.start));
        const spanEnd = Math.max(...found.map((f) => f.clip.start + f.clip.length));
        const selected = new Set(found.map((f) => f.clip));
        for (const c of track.clips)
          if (!selected.has(c) && c.start + c.length > spanStart + 1e-4 && c.start < spanEnd - 1e-4)
            return err(command, "an unselected clip overlaps the span — include it or move it before consolidating");
        pushUndo();
        track.clips = track.clips.filter((c) => !selected.has(c));
        const merged: Clip = { id: nextClipId(), name: found[0].clip.name, type: "wave",
                               start: spanStart, length: spanEnd - spanStart, offset: 0,
                               hasRenderLayer: false };
        track.clips.push(merged);
        invalidate();
        return ok(command, { newClipId: merged.id, file: `/mock/consolidate/${track.id}.wav` });
      }
      pushUndo();
      const spanStart = Math.min(...found.map((f) => f.clip.start));
      const spanEnd = Math.max(...found.map((f) => f.clip.start + f.clip.length));
      const beatsPerSec = (snapshot.session.tempo ?? 120) / 60;
      const notes: MidiNote[] = [];
      for (const f of found)
        for (const n of f.clip.notes ?? [])
          notes.push({ i: notes.length, pitch: n.pitch, velocity: n.velocity,
                       start: (f.clip.start - spanStart) * beatsPerSec + n.start,
                       length: n.length, ...(n.mute ? { mute: true } : {}) });
      track.clips = track.clips.filter((c) => !ids.includes(c.id));
      const merged: Clip = { id: nextClipId(), name: found[0].clip.name, type: "midi",
                             start: spanStart, length: spanEnd - spanStart, offset: 0,
                             hasRenderLayer: false, notes };
      track.clips.push(merged); invalidate();
      return ok(command, { newClipId: merged.id, noteCount: notes.length });
    }
    case "crop_clip": {
      // Mirrors MoshOps::cmdCropClip — trim each given clip to its intersection with
      // the passed range; MIDI notes outside the crop are removed, crossing notes
      // clipped to the edge and re-anchored clip-local; audio edge-trims with the
      // offset advanced. One undo step; the same no-selection/no-overlap/already-
      // covering refusals as the engine.
      const start = num(args.start), end = num(args.end);
      if (!(end > start)) return err(command, "crop needs a time selection (start < end)");
      const ids = (Array.isArray(args.clipIds) ? args.clipIds : []).map(String);
      const found = ids.map((id) => findClip(id)).filter((f): f is NonNullable<typeof f> => !!f);
      if (found.length === 0) return err(command, "no clips found");
      const plans = found.map((f) => {
        const cs = f.clip.start, ce = f.clip.start + f.clip.length;
        const s = Math.max(cs, start), e = Math.min(ce, end);
        return { f, s, e, startMoved: s > cs + 1e-9, endMoved: e < ce - 1e-9 };
      }).filter((p) => p.e > p.s);
      if (plans.length === 0) return err(command, "the time selection does not overlap the clip(s)");
      if (!plans.some((p) => p.startMoved || p.endMoved))
        return err(command, "the time selection already covers the clip(s)");
      pushUndo();
      const beatsPerSec = (snapshot.session.tempo ?? 120) / 60;
      for (const p of plans) {
        if (!p.startMoved && !p.endMoved) continue;
        const c = p.f.clip;
        if (c.type === "midi" && c.notes) {
          const cropStartBeat = (p.s - c.start) * beatsPerSec;
          const cropEndBeat = (p.e - c.start) * beatsPerSec;
          const kept: MidiNote[] = [];
          for (const n of c.notes) {
            const ns = n.start, ne = n.start + n.length;
            if (ns >= cropEndBeat - 1e-4 || ne <= cropStartBeat + 1e-4) continue;   // fully outside
            const s2 = Math.max(ns, cropStartBeat), e2 = Math.min(ne, cropEndBeat);
            kept.push({ ...n, i: kept.length, start: s2 - cropStartBeat, length: e2 - s2 });
          }
          c.notes = kept;
        } else {
          c.offset = Math.max(0, c.offset + (p.s - c.start));
        }
        c.start = p.s; c.length = p.e - p.s;
      }
      invalidate(); return ok(command);
    }
    case "rename_clip": { const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found"); pushUndo(); f.clip.name = str(args.name, f.clip.name); invalidate(); return ok(command); }
    case "set_clip_mute": { const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found"); pushUndo(); f.clip.mute = Boolean(args.mute); invalidate(); return ok(command); }
    case "set_clip_gain": { const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found"); pushUndo(); f.clip.gainDb = num(args.gainDb); invalidate(); return ok(command); }
    case "write_clip_gain_curve": {
      const found = findClip(str(args.clipId));
      if (!found) return err(command, "clip not found");
      if (found.clip.type !== "wave") return err(command, "not an audio clip");
      const parsed = parseMockClipGainPoints(args.points);
      if (!parsed.ok) return err(command, parsed.error);
      pushUndo();
      if (parsed.points.length === 0) delete found.clip.clipGainPoints;
      else found.clip.clipGainPoints = parsed.points;
      invalidate();
      return ok(command, { pointCount: parsed.points.length });
    }
    // G4b — clip fades: clamps each dimension present in args to [0, clip.length]
    // (mirrors the engine's no-boundary-move clamp). Curve names map to the same
    // te::AudioFadeCurve::Type ints (1..4) the native snapshot carries. Like
    // set_clip_gain above, the mock does not gate on clip type — the UI only ever
    // calls this for wave clips (ClipTab), and the real audio-clip-only rejection
    // is a backend contract proven by the native selftest, not re-derived here.
    case "set_clip_fade": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found");
      pushUndo();
      if ("fadeInSec" in args) f.clip.fadeInSec = Math.max(0, Math.min(num(args.fadeInSec), f.clip.length));
      if ("fadeOutSec" in args) f.clip.fadeOutSec = Math.max(0, Math.min(num(args.fadeOutSec), f.clip.length));
      if ("curveIn" in args) f.clip.fadeInType = FADE_CURVE_TYPE[str(args.curveIn)] ?? 1;
      if ("curveOut" in args) f.clip.fadeOutType = FADE_CURVE_TYPE[str(args.curveOut)] ?? 1;
      invalidate();
      return ok(command, { clipId: f.clip.id, fadeInSec: f.clip.fadeInSec, fadeOutSec: f.clip.fadeOutSec });
    }
    // clip-ops wave — reverse / auto-crossfade: like set_clip_gain/set_clip_fade above,
    // the mock does not gate on clip type (the UI only ever calls these for wave clips;
    // the real audio-clip-only rejection is a backend contract proven natively).
    case "set_clip_reverse": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found");
      pushUndo(); f.clip.reversed = Boolean(args.reversed); invalidate(); return ok(command);
    }
    case "set_clip_crossfade": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found");
      pushUndo(); f.clip.autoCrossfade = Boolean(args.enabled); invalidate(); return ok(command);
    }
    // CLP-LOOP — clip loop region. Mirrors the native semantics that matter to the UI:
    // "looping" IS "loop length > 0" (there is no separate flag in the engine), disabling
    // zeroes the region without touching the clip's position/length, and enabling with a
    // non-positive length is an error. The native source-length clamp is not modelled —
    // the mock has no real source file to clamp against.
    case "set_clip_loop": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found");
      const enabled = Boolean(args.enabled);
      // MIDI branch — mirrors cmdSetClipLoop's MIDI case: content-relative seconds
      // converted to beats at the session tempo (mock sessions are constant-tempo),
      // stored as the additive midiLoop*Beats fields (absent when not looping).
      if (f.clip.type === "midi") {
        const curLenBeats = f.clip.midiLoopLengthBeats ?? 0;
        const beatsPerSec = (snapshot.session.tempo ?? 120) / 60;
        const length = "length" in args ? num(args.length) : (curLenBeats > 0 ? curLenBeats / beatsPerSec : f.clip.length);
        if (enabled && !(length > 0)) return err(command, "loop length must be greater than 0 when enabled");
        pushUndo();
        if (enabled) {
          f.clip.midiLoopStartBeats = Math.max(0, "start" in args ? num(args.start) * beatsPerSec : curLenBeats > 0 ? (f.clip.midiLoopStartBeats ?? 0) : 0);
          f.clip.midiLoopLengthBeats = length * beatsPerSec;
        } else {
          delete f.clip.midiLoopStartBeats;
          delete f.clip.midiLoopLengthBeats;
        }
        invalidate();
        return ok(command, {
          clipId: f.clip.id,
          loopEnabled: enabled,
          midiLoopStartBeats: f.clip.midiLoopStartBeats ?? 0,
          midiLoopLengthBeats: f.clip.midiLoopLengthBeats ?? 0,
        });
      }
      const length = "length" in args ? num(args.length) : (f.clip.loopLength || f.clip.length);
      if (enabled && !(length > 0)) return err(command, "loop length must be greater than 0 when enabled");
      pushUndo();
      if (enabled) {
        f.clip.loopStart = Math.max(0, "start" in args ? num(args.start) : (f.clip.loopStart ?? 0));
        f.clip.loopLength = length;
      } else {
        f.clip.loopStart = 0;
        f.clip.loopLength = 0;
      }
      f.clip.loopEnabled = (f.clip.loopLength ?? 0) > 0;
      invalidate();
      return ok(command, {
        clipId: f.clip.id,
        loopEnabled: f.clip.loopEnabled,
        loopStart: f.clip.loopStart,
        loopLength: f.clip.loopLength,
      });
    }
    // normalize_clip: the dev mock has no real audio samples to scan, so it assumes a
    // fixed nominal source peak of -6 dBFS (gain = targetDb - assumedPeakDb, mirroring
    // the native formula) — deterministic and testable without decoding a WAV in-browser.
    case "normalize_clip": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found");
      if (f.clip.type !== "wave") return err(command, "no wave clip");
      pushUndo();
      const targetDb = "targetDb" in args ? num(args.targetDb) : 0;
      const assumedPeakDb = -6;
      const gainDb = Math.max(-48, Math.min(24, targetDb - assumedPeakDb));
      f.clip.gainDb = gainDb;
      invalidate();
      return ok(command, { clipId: f.clip.id, gainDb, peakDb: assumedPeakDb });
    }

    // Audio warp (auto-tempo): the clip follows the tempo map + time-stretches (SoundTouch).
    // Wave clips only; `autoTempo` is required (mirrors cmdSetClipWarp). Enabling with no
    // mode defaults to SoundTouch (Better). `stretchMode` is carried on the clip ONLY while
    // warp is on, matching the native snapshot serialiser. Undoable.
    case "set_clip_warp": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found");
      if (f.clip.type !== "wave") return err(command, "not an audio clip");
      if (!("autoTempo" in args)) return err(command, "missing 'autoTempo'");
      pushUndo();
      const on = Boolean(args.autoTempo);
      f.clip.autoTempo = on;
      if (on) {
        f.clip.stretchMode = str(args.mode, f.clip.stretchMode ?? "SoundTouch (Better)");
        // sourceBpm: explicit → detected (stub) → prior → map tempo. Mirrors the native
        // serialiser carrying sourceBpm while warp is on (detect is a no-op offline stub).
        const detected = args.detect && !("sourceBpm" in args) ? 120 : undefined;
        f.clip.sourceBpm = "sourceBpm" in args ? num(args.sourceBpm) : (detected ?? f.clip.sourceBpm ?? snapshot.session.tempo);
      } else { delete f.clip.stretchMode; delete f.clip.sourceBpm; }
      invalidate();
      return ok(command, { clipId: f.clip.id, autoTempo: on, stretchMode: f.clip.stretchMode });
    }
    // Stretch a wave clip to a target warped length (seconds) or bar count by deriving
    // sourceBpm + enabling auto-tempo. Powers drag-to-stretch + Fit/×2 helpers. Undoable.
    case "stretch_clip": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found");
      if (f.clip.type !== "wave") return err(command, "not an audio clip");
      if (!("length" in args) && !("bars" in args)) return err(command, "missing 'length' or 'bars'");
      const sourceLen = num(f.clip.sourceLength, f.clip.length) || f.clip.length || 1;
      const projectBpm = snapshot.session.tempo || 120;
      pushUndo();
      let target: number;
      if ("bars" in args) {
        const bars = num(args.bars, 0);
        if (bars <= 0) return err(command, "'bars' must be > 0");
        target = (bars * (snapshot.session.timeSigNumerator ?? 4) * 60) / projectBpm;
      } else {
        target = num(args.length, f.clip.length);
        if (target <= 0) return err(command, "'length' must be > 0");
      }
      const sourceBpm = Math.max(20, Math.min(999, (projectBpm * target) / sourceLen));
      f.clip.autoTempo = true;
      f.clip.stretchMode = f.clip.stretchMode ?? "SoundTouch (Better)";
      f.clip.sourceBpm = sourceBpm;
      f.clip.length = (sourceLen * sourceBpm) / projectBpm; // == target (unless clamped)
      invalidate();
      return ok(command, { clipId: f.clip.id, sourceBpm, length: f.clip.length });
    }
    // Read-only BPM estimate. No real audio in the dev mock → deterministic stub.
    case "detect_clip_bpm": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "no wave clip: " + str(args.clipId));
      if (f.clip.type !== "wave") return err(command, "no wave clip: " + str(args.clipId));
      // ?mockFault=bpm-fail / bpm-half — the engine's no-pulse refusal, and the octave
      // error a real estimator makes (half the tempo, low confidence).
      if (mockFault("bpm-fail")) return err(command, "cannot estimate BPM (unreadable or no pulse)");
      const bpm = mockClipTempo.get(f.clip.id) ?? (num(f.clip.sourceBpm, 120) || 120);
      if (mockFault("bpm-half")) return ok(command, { clipId: f.clip.id, bpm: bpm / 2, confidence: 0.2 });
      return ok(command, { clipId: f.clip.id, bpm, confidence: 0.8 });
    }
    // Read-only tempo AND key of a clip, for the first-beat dialog (cmdDetectClipAnalysis +
    // MoshOps::clipAnalysisResult). Unlike detect_clip_bpm, "nothing heard" is an answer,
    // not an error: bpm 0 for no pulse, key null for no pitch. No undo step, no log line,
    // no event. Not in MOCK_TXN_READS: TransactionSafe.h classes it async, so an open agent
    // transaction refuses it, here as there.
    case "detect_clip_analysis": {
      const f = findClip(str(args.clipId));
      if (!f || f.clip.type !== "wave") return err(command, "no wave clip: " + str(args.clipId));
      const heard = mockClipTempo.get(f.clip.id) ?? (num(f.clip.sourceBpm, 120) || 120);
      const tempo = mockFault("bpm-fail") ? { bpm: 0, bpmConfidence: 0 }
        : mockFault("bpm-half") ? { bpm: heard / 2, bpmConfidence: 0.2 }
          : { bpm: heard, bpmConfidence: 0.8 };
      const inKey = mockClipKey.get(f.clip.id) ?? mockKeyFromName(f.clip.name) ?? MOCK_BEAT_KEY;
      const key = mockFault("key-fail") ? null
        : mockFault("key-unsure") ? { tonic: inKey.tonic, mode: inKey.mode, confidence: 0.4, margin: 0.01 }
          : { tonic: inKey.tonic, mode: inKey.mode, confidence: 0.78, margin: 0.12 };
      return ok(command, { clipId: f.clip.id, ...tempo, key });
    }

    // ── recording transport + take lanes (comp tree) ─────────────────────────
    // No audio I/O in the browser dev mock, so "recording" is simulated against
    // session state: arming flags the track; stop_recording lands a take on each
    // armed track. Repeat recordings stack onto the same clip's native take tree
    // (the UI shows lanes once a clip has ≥2 takes); set_current_take / keep_take
    // act on that tree. arm, monitor, and take landing mirror the backend's
    // non-undoable recording lifecycle; later comp selection remains undoable.
    case "arm_track": {
      const t = findTrack(str(args.trackId)); if (!t) return err(command, "track not found");
      if (args.armed) {
        // ?mockFault=mic-*: the engine refuses with the permission's own string.
        // REC-NO-INPUT fixture: degrade EXACTLY like the engine with no input
        // instances (ok, applied:false, reason "no input device"; the arm doesn't stick)
        const outcome = mockArmOutcome();
        if ("error" in outcome) return err(command, outcome.error);
        if (!outcome.applied)
          return ok(command, { trackId: t.id, armed: true, applied: false, reason: outcome.reason });
      }
      t.armed = Boolean(args.armed);
      // Arming puts the track's input on it, taking it from any other track that had it.
      if (t.armed && !t.isInstrument) mockInputMovedTo(t, mockArmDevice(t));
      invalidate();
      return ok(command, { trackId: t.id, armed: t.armed, applied: true });
    }
    case "set_input_monitor": {
      const t = findTrack(str(args.trackId)); if (!t) return err(command, "track not found");
      const mode = str(args.mode, "automatic");
      const resolved: Track["monitor"] = mode === "off" || mode === "on" ? mode : "automatic";
      // Mirrors native's InputDevice::setMonitorMode -> restartAllTransports() ->
      // stopIfRecording() (2026-09-24 finding c): applying a REAL mode change while
      // recording would cut a Booth pass short from underneath BoothView's Hear-myself
      // toggle. Defer instead -- remember it, apply it once the take actually ends
      // (finalizeMockRecording), same as native's pendingMonitorModes_.
      // Monitoring belongs to the input DEVICE (native: InputDevice::setMonitorMode), so
      // every track whose chosen wave input is the same device moves with this one, and so
      // do the vocal loop's two lanes (mockMonitorGroup). Any other track with no chosen
      // input stands alone here: the mock has no default device model.
      const sameDevice = mockMonitorGroup(t);
      if (snapshot.transport.recording && resolved !== t.monitor) {
        for (const o of sameDevice) mockPendingMonitor.set(o.id, resolved);
        invalidate();
        return ok(command, {
          trackId: t.id, mode: resolved, applied: false, deferred: true,
          reason: "recording in progress - will apply when the take ends",
        });
      }
      // The latest request wins: an immediate apply cancels any change deferred earlier for
      // this track (review of PR #739), same as native's pendingMonitorModes_.remove.
      for (const o of sameDevice) { mockPendingMonitor.delete(o.id); o.monitor = resolved; }
      invalidate();
      // Mirrors the NATIVE result shape (MoshOps.cpp cmdSetInputMonitor): {trackId, mode,
      // applied, reason?} — not the {monitor} this used to return before anything called
      // it from the UI. `applied` is always true here (the dev mock always simulates a
      // connected input, see mockAudioSel); the real applied:false/reason path (no input
      // device instance targets this track) is exercised in the UI test via a direct
      // exec override, not through this mock.
      return ok(command, { trackId: t.id, mode: t.monitor, applied: true });
    }
    case "stop_recording": {
      return ok(command, finalizeMockRecording(Boolean(args.discardRecordings)));
    }
    case "list_takes": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found");
      const takes = f.clip.takes ?? [];
      // Per-take peaks (take-lanes wave) — deterministic per (clip, take index),
      // distinct across takes, mirroring the engine's additive field shape
      // ([min,max] bucket pairs) so the lanes draw real ink in dev/e2e.
      const withPeaks = takes.map((tk) => ({ ...tk, peaks: mockTakePeaks(f.clip.id, tk.index) }));
      return ok(command, {
        takes: withPeaks,
        numTakes: f.clip.numTakes ?? takes.length,
        currentTakeIndex: f.clip.currentTakeIndex ?? 0,
        // Skill Foundry Slice B, Task 1 — additive stable-id projections (mirrors native
        // cmdListTakes' "id" field / clipToVar's takeIds/currentTakeId).
        takeIds: f.clip.takeIds ?? takes.map((tk) => tk.id ?? ""),
        currentTakeId: f.clip.currentTakeId ?? "",
      });
    }
    case "set_current_take": {
      const f = findClip(str(args.clipId)); if (!f?.clip.takes) return err(command, "clip has no takes");
      const idx = num(args.takeIndex);
      if (idx < 0 || idx >= f.clip.takes.length) return err(command, "take index out of range");
      pushUndo();
      f.clip.takes.forEach((tk) => (tk.isCurrent = tk.index === idx));
      f.clip.currentTakeIndex = idx;
      syncTakeIdProjections(f.clip);
      invalidate(); return ok(command);
    }
    case "promote_take_region": {
      const f = findClip(str(args.clipId));
      if (!f || f.clip.type !== "wave") return err(command, "no wave clip");
      if (!f.clip.takes || f.clip.takes.length === 0) return err(command, "clip has no takes");
      const takeIndex = args.takeIndex;
      const start = args.start;
      const end = args.end;
      if (typeof takeIndex !== "number" || !Number.isInteger(takeIndex)
        || takeIndex < 0 || takeIndex >= f.clip.takes.length)
        return err(command, "take index out of range");
      if (typeof start !== "number" || typeof end !== "number"
        || !Number.isFinite(start) || !Number.isFinite(end))
        return err(command, "start and end must be finite timeline seconds");
      const clipStart = f.clip.start;
      const clipEnd = clipStart + f.clip.length;
      const EPS = 1e-6;
      if (start < clipStart - EPS || end > clipEnd + EPS || end <= start + EPS)
        return err(command, "range must be inside the visible clip with start before end");

      const rangeStart = Math.max(clipStart, start);
      const rangeEnd = Math.min(clipEnd, end);
      const original = JSON.parse(JSON.stringify(f.clip)) as Clip;
      const hasLeft = rangeStart > clipStart + EPS;
      const hasRight = rangeEnd < clipEnd - EPS;
      pushUndo();

      const segments: Clip[] = [];
      if (hasLeft) {
        const left = JSON.parse(JSON.stringify(original)) as Clip;
        left.length = rangeStart - clipStart;
        left.fadeOutSec = 0;
        segments.push(left);
      }
      const middle = JSON.parse(JSON.stringify(original)) as Clip;
      middle.id = hasLeft ? nextClipId() : original.id;
      middle.start = rangeStart;
      middle.length = rangeEnd - rangeStart;
      middle.offset = original.offset + (rangeStart - clipStart);
      if (hasLeft) middle.fadeInSec = 0;
      if (hasRight) middle.fadeOutSec = 0;
      middle.takes?.forEach((take) => { take.isCurrent = take.index === takeIndex; });
      middle.currentTakeIndex = takeIndex;
      syncTakeIdProjections(middle);
      segments.push(middle);

      let tail: Clip | undefined;
      if (hasRight) {
        tail = JSON.parse(JSON.stringify(original)) as Clip;
        tail.id = nextClipId();
        tail.start = rangeEnd;
        tail.length = clipEnd - rangeEnd;
        tail.offset = original.offset + (rangeEnd - clipStart);
        tail.fadeInSec = 0;
        segments.push(tail);
      }
      const sourceIndex = f.track.clips.findIndex((clip) => clip.id === original.id);
      f.track.clips.splice(sourceIndex, 1, ...segments);
      invalidate();
      return ok(command, {
        clipId: middle.id,
        ...(tail ? { newClipId: tail.id } : {}),
        takeIndex,
        start: rangeStart,
        end: rangeEnd,
        applied: true,
      });
    }
    case "keep_take": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found");
      if (!f.clip.takes || f.clip.takes.length === 0) return err(command, "clip has no takes");

      // Skill Foundry Slice B, Task 1 — an OPTIONAL, stable-id target for Keep, additive
      // to the legacy `{clipId}`-only call (which keeps whichever take is already
      // current — unchanged below). Resolved and guarded BEFORE pushUndo/any mutation,
      // mirroring the native command's "validate every guard before beginTxn" discipline:
      // a malformed or unknown id mutates nothing.
      let targetIndex = -1;
      if (typeof args.takeId === "string") {
        const takeId = args.takeId;
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(takeId))
          return err(command, "malformed takeId");
        const matches = f.clip.takes.filter((tk) => tk.id === takeId);
        if (matches.length === 0) return err(command, "no take with that id");
        if (matches.length > 1) return err(command, "duplicate takeId in take set");
        targetIndex = f.clip.takes.findIndex((tk) => tk.id === takeId);
      }

      pushUndo();
      const cur = targetIndex >= 0 ? targetIndex : (f.clip.currentTakeIndex ?? f.clip.takes.findIndex((tk) => tk.isCurrent));
      const kept = f.clip.takes[cur >= 0 ? cur : 0] ?? f.clip.takes[0];
      if (kept?.description) f.clip.name = kept.description; // flatten the comp to the kept take
      delete f.clip.takes; delete f.clip.numTakes; delete f.clip.currentTakeIndex;
      delete f.clip.takeIds; delete f.clip.currentTakeId;
      invalidate(); return ok(command);
    }
    case "mark_take": {
      emit("controller_event", args);
      return ok(command);
    }

    case "set_tempo": {
      pushUndo();
      snapshot.session.tempo = Math.max(20, num(args.bpm, snapshot.session.tempo));
      // Point 0 of the tempo map IS the base tempo — keep them in lockstep.
      if (snapshot.session.tempoMap?.[0]) snapshot.session.tempoMap[0].bpm = snapshot.session.tempo;
      invalidate(); return ok(command);
    }
    // SES-001 — tempo-map points beyond the base tempo. Times in seconds; a point's
    // curve shapes the span from IT to the NEXT point (1 = step, (-1,1) = ramp).
    // Error strings mirror MoshOps::cmdInsertTempoChange / cmdRemoveTempoChange.
    case "insert_tempo_change": {
      const time = num(args.time, -1);
      if (time < 0) return err(command, "missing/negative 'time'");
      const bpm = num(args.bpm, 0);
      if (bpm < 20 || bpm > 999) return err(command, "bpm must be 20..999");
      const curve = Math.max(-1, Math.min(1, num(args.curve, 1)));
      pushUndo();
      const map = (snapshot.session.tempoMap ??= [{ time: 0, bpm: snapshot.session.tempo, curve: 1 }]);
      map.push({ time, bpm, curve });
      map.sort((a, b) => a.time - b.time);
      snapshot.session.tempo = map[0].bpm;
      invalidate();
      return ok(command, { time, bpm, curve, count: map.length });
    }
    case "remove_tempo_change": {
      const map = snapshot.session.tempoMap ?? [];
      const index = num(args.index, -1);
      if (index <= 0 || index >= map.length) return err(command, "index must be 1..numTempos-1");
      pushUndo();
      map.splice(index, 1);
      invalidate();
      return ok(command, { count: map.length });
    }
    // A preference, NOT undoable (native set_key logs undoable:false and opens no
    // transaction), so no pushUndo here.
    // `explicit` turns true once a tonic has been stored, and stays true (native: the project
    // node holds ids::musicalTonic). A set_key that names only a mode stores no tonic.
    case "set_key": { snapshot.session.key = { tonic: str(args.tonic, snapshot.session.key?.tonic ?? "A"), mode: str(args.mode, snapshot.session.key?.mode ?? "minor"), explicit: "tonic" in args || snapshot.session.key?.explicit === true }; invalidate(); return ok(command); }
    case "set_count_in": {
      const bars = num(args.bars, snapshot.session.countInBars ?? 0);
      if (![0, 1, 2].includes(bars)) return err(command, "bars must be 0 (off), 1 (one bar), or 2 (two bars)");
      // Preference — NOT undoable (mirrors native's logLine(..., false); see cmdSetCountIn
      // in MoshOps.cpp). No pushUndo() here, unlike the mutation commands above.
      snapshot.session.countInBars = bars;
      if (snapshot.session.project) snapshot.session.project.countInBars = bars;
      invalidate(); return ok(command);
    }
    // REC-001 — the same partial-patch shape as native: each field independent, an
    // out-of-domain value refused WITHOUT writing any of the others. Preference, so no
    // pushUndo (mirrors cmdSetRecordOptions' logLine(..., false)).
    case "set_record_options": {
      const cur = snapshot.session.project?.recordOptions;
      if (!cur) return err(command, "no record options on this snapshot");
      // Mirrors kQuantGrids in MoshOps.Record.cpp — deliberately irregular, and refused
      // rather than snapped, exactly as native does it.
      const GRIDS: [number, string][] = [
        [0, "(none)"], [1 / 64, "1/64 beat"], [1 / 32, "1/32 beat"], [1 / 24, "1/24 beat"],
        [1 / 16, "1/16 beat"], [1 / 12, "1/12 beat"], [1 / 9, "1/9 beat"], [1 / 8, "1/8 beat"],
        [1 / 6, "1/6 beat"], [1 / 4, "1/4 beat"], [1 / 3, "1/3 beat"], [1 / 2, "1/2 beat"], [1, "1 beat"],
      ];
      if (args.quantize !== undefined) {
        const q = num(args.quantize, 0);
        const hit = GRIDS.find(([b]) => Math.abs(b - q) <= 1e-6 * Math.max(1, Math.abs(b)));
        if (!hit) return err(command, `quantize must be one of these beat divisions: ${GRIDS.map(([b]) => b).join(", ")}`);
        cur.quantize = hit[0];
        cur.quantizeLabel = hit[1];
      }
      if (args.retrospectiveSeconds !== undefined) {
        const s = num(args.retrospectiveSeconds, 10);
        if (s < 0 || s > 60) return err(command, "retrospectiveSeconds must be 0..60");
        cur.retrospectiveSeconds = s;
      }
      if (args.overdub !== undefined) cur.overdub = !!args.overdub;
      if (args.replaceExisting !== undefined) cur.replaceExisting = !!args.replaceExisting;
      if (args.punchInOut !== undefined) cur.punchInOut = !!args.punchInOut;
      invalidate();
      return ok(command, { ...cur });
    }
    // REC-001 — Capture MIDI. The mock has no retrospective buffer (nothing is ever
    // PLAYED into it in a browser), so it answers with the same graceful applied:false
    // shape native gives when the buffer is empty, rather than inventing a clip. That
    // keeps the UI's empty-handed path — the common one — honest in dev and e2e.
    case "capture_midi":
      return ok(command, { applied: false, clips: [], reason: "nothing had been played into the retrospective buffer" });
    // CAP-001 — the mock never crashes mid-take, so there is never residue: the list is
    // empty and both decisions refuse exactly as native does for an unlisted file.
    case "list_recording_residue":
      return ok(command, { residue: [] });
    case "adopt_recording_residue":
    case "quarantine_recording_residue":
      return err(command, `not a recoverable take: ${str(args.file)}`);
    // LAT-001 — measured latency calibration. The mock has neither speakers nor a mic,
    // so `start` lands a plausible measurement at once instead of pretending to sweep;
    // the shapes (every key present, state machine, residual = measured − reported)
    // mirror native. Machine state, so no pushUndo.
    case "calibrate_latency": {
      const s = snapshot.session;
      const cur: NonNullable<typeof s.latencyCalibration> = s.latencyCalibration ?? {
        state: "idle", frames: 0, sampleRate: 48000, ms: 0, confidence: 0, measuredAt: "",
        inputDevice: "", outputDevice: "", method: "farina-sweep-v1",
        deviceReportedSamples: 0, appliedMs: 0, applied: false, stale: false, error: "",
      };
      const action = str(args.action, "status");
      if (action === "start") {
        const frames = 412, reported = 256, rate = 48000;
        s.latencyCalibration = {
          ...cur, state: "measured", frames, sampleRate: rate, ms: (frames * 1000) / rate,
          confidence: 0.97, measuredAt: new Date().toISOString(),
          inputDevice: "Mock Input", outputDevice: "Mock Output",
          deviceReportedSamples: reported, appliedMs: ((frames - reported) * 1000) / rate,
          applied: true, stale: false, error: "",
        };
        invalidate();
        return ok(command, { started: true, expectedSeconds: 1.95 });
      }
      if (action === "clear") {
        s.latencyCalibration = { ...cur, state: "idle", frames: 0, ms: 0, confidence: 0, measuredAt: "",
          appliedMs: 0, applied: false, stale: false, error: "" };
        invalidate();
        return ok(command, { ...s.latencyCalibration });
      }
      if (action === "status" || action === "apply" || action === "cancel") {
        s.latencyCalibration = cur;
        if (action !== "status") invalidate();
        return ok(command, { ...cur });
      }
      return err(command, "action must be start, status, apply, cancel, or clear");
    }
    case "set_master_volume": { pushUndo(); if (snapshot.master) snapshot.master.volumeDb = num(args.db); invalidate(); return ok(command); }

    // The project key is a non-undoable preference (native set_key writes it outside the
    // UndoManager), so a whole-snapshot restore carries the CURRENT key across.
    case "undo": {
      if (!history.length) return ok(command, { undone: false });
      const key = snapshot.session.key;
      future.push(clone(snapshot)); snapshot = history.pop()!; snapshot.session.key = key;
      stopPlayback(); invalidate(); return ok(command, { undone: true });
    }
    case "redo": {
      if (!future.length) return ok(command, { redone: false });
      const key = snapshot.session.key;
      history.push(clone(snapshot)); snapshot = future.pop()!; snapshot.session.key = key;
      stopPlayback(); invalidate(); return ok(command, { redone: true });
    }
    // CAP-PRJ-005 — jump to a point in undo history. Same contract as MoshOps: the
    // argument is a history STAMP, resolved against the live timeline here rather than a
    // step count computed by the caller, so a non-undoable command or a batch in the
    // middle cannot make the landing wrong. Undo/redo above do NOT touch mockTxnIds:
    // moving the cursor is history.length changing, and the ids stay put.
    case "jump_to_history": {
      const target = str(args.txn).trim();
      if (!target) return err(command, "txn is required (the history stamp of the point to restore)");
      if (inBatch) return err(command, "a batch is open; end or roll it back before jumping");
      if (!target.startsWith(`${MOCK_HISTORY_TOKEN}:`))
        return err(command, "that point belongs to an earlier session and can no longer be restored");
      const suffix = target.slice(MOCK_HISTORY_TOKEN.length + 1);
      if (!/^\d+$/.test(suffix)) return err(command, `malformed txn stamp: ${target}`);
      const wanted = Number(suffix);
      const found = mockTxnIds.indexOf(wanted);
      // wanted === 0 is the session's own starting point, always reachable by undoing
      // everything. Anything else must still be ON the timeline; -1 is a refusal.
      const destination = wanted === 0 ? 0 : found + 1;
      if (!Number.isFinite(wanted) || (wanted !== 0 && found < 0))
        return err(command, "that point is no longer in the undo history (it was undone past and overwritten by a later edit, or dropped as the history filled)");
      const from = history.length;
      let undone = 0, redone = 0;
      const key = snapshot.session.key;   // a non-undoable preference, as in undo/redo
      while (history.length > destination) { future.push(clone(snapshot)); snapshot = history.pop()!; undone++; }
      while (history.length < destination && future.length) { history.push(clone(snapshot)); snapshot = future.pop()!; redone++; }
      snapshot.session.key = key;
      if (undone > 0 || redone > 0) stopPlayback();
      invalidate();
      return ok(command, { txn: mockHistoryTxn(), undone, redone, from, depth: history.length });
    }
    // FS-B2a — TWO MODES, mirroring MoshOps exactly: no transactionId ⇒ the legacy
    // id-less batch (unchanged, still what runAgentBatch uses); with one ⇒ the identified,
    // manifest-validated transaction.
    case "batch_begin": {
      const txnId = str(args.transactionId);
      if (!txnId) {
        if (inBatch) return err(command, "a batch is already open");
        // At the 100-step cap pushUndo drops the oldest step for good, and its id with it.
        const kept = { future: [...future], txnIds: history.length >= 100 ? mockTxnIds.slice(1) : [...mockTxnIds] };
        pushUndo(); inBatch = true;
        mockLegacyBatch = { depth: history.length, before: JSON.stringify(snapshot), ...kept };
        return ok(command);
      }

      const name = str(args.name);
      const manifest = Array.isArray(args.commands) ? (args.commands as Record<string, unknown>[]) : null;
      if (!manifest || manifest.length === 0)
        return err(command, "manifest_rejected: 'commands' manifest is empty");
      for (const [i, entry] of manifest.entries()) {
        if (!entry || typeof entry !== "object")
          return err(command, `manifest_rejected: manifest entry ${i} is not an object`);
        if (!str(entry.requestId)) return err(command, `manifest_rejected: manifest entry ${i} has no 'requestId'`);
        if (!str(entry.command)) return err(command, `manifest_rejected: manifest entry ${i} has no 'command'`);
        if (num(entry.index, -1) !== i)
          return err(command, `manifest_rejected: manifest entry ${i} declares index ${num(entry.index, -1)}`);
      }
      const digest = mockManifestDigest(name, manifest);

      if (mockTxn && mockTxn.id === txnId) {
        if (mockTxn.manifestDigest !== digest)
          return err(command, `transaction_identity_conflict: transaction ${txnId} already exists with a different manifest`);
        return ok(command, { ...mockTxnStatusData(mockTxn), replayed: true });
      }
      if (mockTxn && (mockTxn.status === "open" || mockTxn.status === "failed"))
        return err(command, `transaction_already_open: transaction ${mockTxn.id} is still ${mockTxn.status}`);
      if (inBatch) return err(command, "a batch is already open");

      // Manifest preflight BEFORE anything mutates.
      for (const [i, entry] of manifest.entries()) {
        const cmdName = str(entry.command);
        if (!MOCK_TXN_SAFE.has(cmdName))
          return err(command, `manifest_rejected: step ${i} — ${cmdName} is not in the engine's transactionSafe registry`);
      }

      pushUndo();
      inBatch = true;
      mockTxn = {
        id: txnId,
        name,
        status: "open",
        manifestDigest: digest,
        preFingerprint: mockFingerprint(snapshot),
        preState: clone(snapshot),
        revisionAtBegin: mockRevision,
        nextIndex: 0,
        entries: manifest.map((entry) => ({
          requestId: str(entry.requestId),
          command: str(entry.command),
          state: "pending" as const,
          envelopeDigest: "",
        })),
      };
      return ok(command, mockTxnStatusData(mockTxn));
    }
    case "batch_end": {
      const txnId = str(args.transactionId);
      if (!txnId) {
        if (!inBatch) return err(command, "no batch is open");
        inBatch = false;
        // Nothing changed between begin and end: no undo step, as native (its batch is
        // lazy), and the redo tail the begin dropped is put back.
        const opened = mockLegacyBatch;
        mockLegacyBatch = null;
        if (opened && history.length === opened.depth && JSON.stringify(snapshot) === opened.before) {
          history.pop();
          mockTxnIds = opened.txnIds;
          future.length = 0;
          future.push(...opened.future);
        }
        invalidate(); return ok(command);
      }
      if (!mockTxn || mockTxn.id !== txnId)
        return err(command, `unknown_transaction: no transaction ${txnId}`);
      if (mockTxn.status === "committed")
        return ok(command, { ...mockTxnStatusData(mockTxn), replayed: true });
      if (mockTxn.status !== "open" && mockTxn.status !== "failed")
        return err(command, `unknown_transaction: transaction ${txnId} is ${mockTxn.status} and cannot be committed`);
      if (mockTxn.entries.some((e) => e.state === "failed") || mockTxn.nextIndex < mockTxn.entries.length) {
        mockTxn.status = "failed";
        mockTxn.failureCode = "transaction_incomplete";
        const applied = mockTxn.entries.filter((e) => e.state === "applied").length;
        return err(command, `transaction_incomplete: ${applied} of ${mockTxn.entries.length} manifested commands applied`);
      }
      inBatch = false;
      mockTxn.status = "committed";
      mockTxn.failureCode = undefined;
      invalidate();
      return ok(command, mockTxnStatusData(mockTxn));
    }
    // ── MOSHI-LOOP ──────────────────────────────────────────────────────────
    // The eleven commands the phone pad and the V3 Booth both drive. See the model
    // above for the undo posture; the shapes mirror MoshOps.Loop.cpp's results.
    case "loop_state": {
      syncLoopSnapshot();
      return ok(command, mockLoopState());
    }
    case "loop_setup": {
      const requested = str(args.trackId);
      let lead: Track | null = null;
      if (requested) {
        lead = findTrack(requested);
        if (!lead) return err(command, "track not found: " + requested);
      } else {
        lead = snapshot.tracks.find((t) => t.armed && t.id !== mockLoop.takesTrackId) ?? loopLeadTrack();
      }
      if (!lead) return err(command, "no track to use as Lead — select or arm the one you sing on");
      if (lead.id === mockLoop.takesTrackId)
        return err(command, "that is the Takes track — pick the track you sing on");
      // Arm TAKES, un-arm LEAD, through arm_track's own rule (MoshOps.Loop.cpp runs
      // cmdArmTrack for both): a refused mic or no input device leaves Takes unarmed, and
      // data.armed says so (native: the arm's `applied`).
      const armLoop = (takesTrack: Track): boolean => {
        const armed = dispatch("arm_track", { trackId: takesTrack.id, armed: true });
        dispatch("arm_track", { trackId: lead!.id, armed: false });
        return armed.ok && (armed.data as { applied?: boolean } | undefined)?.applied === true;
      };
      if (mockLoop.leadTrackId === lead.id && loopTakesTrack() !== null) {
        const armed = armLoop(loopTakesTrack()!);
        return loopResult(command, args, `${lead.name} is already the Lead`,
          { created: false, leadTrackId: lead.id, takesTrackId: mockLoop.takesTrackId, armed });
      }

      pushUndo();
      const takes: Track = {
        id: nextTrackId(), index: snapshot.tracks.indexOf(lead) + 1, name: `${lead.name} · Takes`,
        type: "audio", volumeDb: 0, pan: 0, mute: false, solo: false, armed: false, clips: [], plugins: [],
      };
      // Directly under the Lead, like the engine's move-into-the-same-transaction insert.
      snapshot.tracks.splice(takes.index, 0, takes);
      snapshot.tracks.forEach((t, i) => { t.index = i; });
      // Re-pointing the loop leaves the OLD takes lane behind, disarmed (native does the same).
      const previousTakes = loopTakesTrack();
      if (previousTakes && previousTakes !== takes) previousTakes.armed = false;
      mockLoop.leadTrackId = lead.id;
      mockLoop.takesTrackId = takes.id;
      const armed = armLoop(takes);              // the Takes lane is what the mic feeds now
      invalidate();
      return loopResult(command, args, `Recording into ${takes.name}`,
        { created: true, trackId: takes.id, leadTrackId: lead.id, takesTrackId: takes.id, armed });
    }
    case "loop_record": {
      if (!loopEngaged()) {
        const setup = dispatch("loop_setup", {});
        if (!setup.ok) return setup;
      }
      if (snapshot.transport.recording) return err(command, "Already recording — Stop first");
      const start = loopStartCapture(mockLoop.listeningQn);
      // The engine's contract for a start that did not roll: ok, applied:false, a reason,
      // and no pass named (MoshOps.Loop.cpp).
      if (!start.applied)
        return loopResult(command, args, `Not recording: ${start.reason}`,
          { currentId: null, entryQn: mockLoop.listeningQn, reason: start.reason, ...loopStartFields(start) }, false);
      // currentId + entryQn: the engine's loop_record data shape (MoshOps.Loop.cpp).
      return loopResult(command, args, `Rolling from bar ${loopQnToBar(mockLoop.listeningQn).toFixed(1)}`,
        { passId: mockLoop.current?.passId ?? null, currentId: mockLoop.current?.passId ?? null,
          entryQn: mockLoop.listeningQn, ...loopStartFields(start) });
    }
    case "loop_keep":
    case "loop_again": {
      if (!loopEngaged()) return err(command, "the loop is not set up — pick a Lead track first");
      const keeping = command === "loop_keep";
      const recording = snapshot.transport.recording;
      const requested = str(args.targetId);
      const currentId = mockLoop.current?.passId ?? "";
      // Validate BEFORE finalizing, so a refusal mutates nothing (the engine's posture).
      if (recording) {
        if (requested && requested !== currentId)
          return err(command, "finish this pass first — only the current recording can be kept while rolling");
        // Inside the count-in there is no take yet: refused, the transport untouched
        // (recording::loopCountInRefusal; the phone gates the same moment as `busy`).
        if (loopCountingIn()) return err(command, "Still counting in — wait for the downbeat");
      } else {
        const resolved = requested || mockLoop.lastId || "";
        if (!resolved || !loopFind(resolved))
          return err(command, keeping ? "no pass to keep" : "no pass to redo");
      }
      const landed = recording ? loopFinalizeCapture() : null;
      const targetId = recording ? (landed?.moshLoopPassId ?? "") : (requested || mockLoop.lastId || "");
      const found = targetId ? loopFind(targetId) : null;
      if (!found) return loopResult(command, args, "the pass captured nothing", {}, false);

      const lead = loopLeadTrack()!;
      // Read the label BEFORE an Again removes the pass it names.
      const label = mockLoopState().contributions.find((part) => part.id === targetId)?.label ?? "that part";
      pushUndo();
      if (keeping) {
        if (found.track.id !== lead.id) {
          found.track.clips = found.track.clips.filter((c) => c.id !== found.clip.id);
          lead.clips.push(found.clip);
        }
        found.clip.moshLoopKeeper = true;
        found.clip.moshLoopRejected = false;
        found.clip.mute = false;   // a keeper is audible by definition
        const endQn = loopSecondsToQn(found.clip.start + found.clip.length);
        mockLoop.listeningQn = Math.max(0, Math.max(mockLoop.listeningQn, endQn - mockLoop.leadQn));
        mockLoop.lastId = targetId;
        mockLoop.reviewId = targetId;
      } else {
        // AGAIN DELETES THE PASS (friends round 2; MoshOps.Loop.cpp cmdLoopAgain): one undo
        // step (the pushUndo above) brings it back, same pass id and clip id; its file is
        // left alone (Undo needs it). Applies to a kept pass too. The last/review ids are
        // left naming it: loop state reports them as null while it is gone, and an Undo that
        // brings it back makes it the target again (never an older pass, often a keeper).
        found.track.clips = found.track.clips.filter((c) => c.id !== found.clip.id);
        mockLoop.listeningQn = Math.max(0, found.clip.moshLoopEntryQn ?? 0);
        if (mockLoop.auditionedId === targetId) mockLoop.auditionedId = null;
      }
      mockLoop.entryQn = mockLoop.listeningQn;
      // …and roll straight into the next pass (no count-in: bypassCountIn). `applied` is the CLIP EDIT, which has
      // already committed by here; whether the loop could roll again is the separate,
      // secondary `restarted` (MoshOps.Loop.cpp), with its reason folded into `detail`.
      const start = loopStartCapture(mockLoop.listeningQn, true);
      const restart = { restarted: start.applied, ...(start.applied ? {} : { reason: start.reason }),
        ...loopStartFields(start) };
      const bar = loopQnToBar(mockLoop.listeningQn).toFixed(1);
      const detail = start.applied
        ? (keeping ? `Kept ${label}; recording from bar ${bar}` : `Deleted ${label}; recording from bar ${bar}`)
        : `${keeping ? "Kept" : "Deleted"} ${label}; recording did not restart: ${start.reason}`;
      return loopResult(command, args, detail,
        keeping
          ? { keptId: targetId, clipId: found.clip.id, listeningQn: mockLoop.listeningQn,
              currentId: mockLoop.current?.passId ?? null, ...restart }
          : { deletedId: targetId, rejectedId: targetId, clipId: found.clip.id,
              file: found.clip.sourceFile ?? "", listeningQn: mockLoop.listeningQn,
              currentId: mockLoop.current?.passId ?? null, ...restart });
    }
    case "loop_hear": {
      if (!loopEngaged()) return err(command, "the loop is not set up — pick a Lead track first");
      const recording = snapshot.transport.recording;
      const requested = str(args.targetId);
      if (!recording && (!requested || !loopFind(requested)))
        return err(command, "pick a part to review");
      const landed = recording ? loopFinalizeCapture() : null;
      const targetId = recording ? (landed?.moshLoopPassId ?? "") : requested;
      const found = targetId ? loopFind(targetId) : null;
      if (!found) return loopResult(command, args, "the pass captured nothing", {}, false);
      mockLoop.auditionedId = targetId;
      mockLoop.reviewId = targetId;
      loopStartPlayback(found.clip.moshLoopEntryQn ?? 0);
      return loopResult(command, args,
        found.clip.moshLoopRejected
          ? "Playing — this one stays muted in the mix until you Undo on the Mac"
          : "Playing that part",
        { targetId });
    }
    case "loop_play_all": {
      if (!loopEngaged()) return err(command, "the loop is not set up — pick a Lead track first");
      if (snapshot.transport.recording) loopFinalizeCapture();
      loopStartPlayback(mockLoop.listeningQn);
      mockLoop.auditionedId = null;
      return loopResult(command, args, "Playing the song from the listening point");
    }
    case "loop_stop": {
      // Never an error: Stop is the one thing that must always work.
      if (snapshot.transport.recording) loopFinalizeCapture();
      mockLoop.current = null;
      stopPlayback();
      snapshot.transport = { ...snapshot.transport, playing: false, recording: false };
      emit("transport", snapshot.transport);
      invalidate();
      return loopResult(command, args, "Stopped");
    }
    case "loop_navigate": {
      const bar = num(args.bar, 0);
      if (!Number.isInteger(bar) || bar < 1 || bar > 1_000_000)
        return err(command, "bar must be a whole number between 1 and 1000000");
      if (snapshot.transport.recording || snapshot.transport.playing)
        return err(command, "stop first — the cursor only moves while the transport is stopped");
      loopWriteCursor((bar - 1) * loopQnPerBar());
      return loopResult(command, args, `Listening from bar ${bar}`, { bar });
    }
    case "loop_home": {
      if (snapshot.transport.recording || snapshot.transport.playing)
        return err(command, "stop first — the cursor only moves while the transport is stopped");
      loopWriteCursor(0);
      return loopResult(command, args, "Listening from the top", { bar: 1 });
    }
    case "loop_lead_in": {
      const leadQn = num(args.leadQn, -1);   // num() already rejects a non-finite value
      if (leadQn < 0 || leadQn > 256)
        return err(command, "leadQn must be between 0 and 256");
      // A lead-in is how much run-up the NEXT pass gets — it is not a move, so it leaves
      // the listening start and the playhead exactly where they are.
      mockLoop.leadQn = leadQn;
      invalidate();
      return loopResult(command, args, `Lead-in ${leadQn} qn`, { leadQn });
    }
    case "batch_status": {
      const txnId = str(args.transactionId);
      if (!txnId) return err(command, "missing 'transactionId'");
      if (!mockTxn || mockTxn.id !== txnId)
        return ok(command, { found: false, transactionId: txnId, revision: mockRevision });
      return ok(command, mockTxnStatusData(mockTxn));
    }
    case "get_agent_context": {
      const requests = [...mockAgentRequests.values()]
        .filter((r) => r.projectId === MOCK_AGENT_PROJECT).map((r) => mockAgentRequestStatus(r));
      return ok(command, { projectId: MOCK_AGENT_PROJECT, epoch: MOCK_AGENT_EPOCH, revision: mockRevision,
                           snapshot: clone(snapshot), requests });
    }
    case "begin_agent_request":
    case "get_agent_request":
    case "cancel_agent_request":
    case "undo_agent_request":
    case "apply_agent_patch": {
      const id = str(args.requestId);
      const project = str(args.projectId);
      if (!mockAgentIdValid(id) || !project) return err(command, "invalid_request_identity");
      if (project !== MOCK_AGENT_PROJECT) return err(command, "project_conflict");
      const hasPayload = "payload" in args;
      const payloadDigest = sortedJson(args.payload ?? null);
      let r = mockAgentRequests.get(id);
      if (!r) {
        if (command !== "begin_agent_request") return err(command, "unknown_request");
        if (!hasPayload) return err(command, "payload_required");
        for (const other of mockAgentRequests.values())
          if (other.projectId === project && other.status === "unresolved")
            return err(command, `unresolved_request: ${other.requestId}`);
        r = { requestId: id, projectId: project, status: "prepared", appliedCount: 0, payloadDigest,
              patchDigest: "", transactionId: "", results: [], historyDepth: -1 };
        mockAgentRequests.set(id, r);
        return ok(command, mockAgentRequestStatus(r));
      }
      if (hasPayload && r.payloadDigest !== payloadDigest) return err(command, "request_identity_conflict");
      if (command === "get_agent_request") return ok(command, mockAgentRequestStatus(r));
      if (command === "begin_agent_request") {
        if (!hasPayload) return err(command, "payload_required");
        return ok(command, mockAgentRequestStatus(r, true));
      }
      if (command === "cancel_agent_request") {
        if (r.status === "prepared") r.status = "cancelled";
        else if (r.status === "unresolved") r.status = "rolled_back";
        return ok(command, mockAgentRequestStatus(r));
      }
      if (command === "undo_agent_request") {
        if (r.status === "undone") return ok(command, mockAgentRequestStatus(r, true));
        if (!mockAgentRequestStatus(r).undoable)
          return err(command, "task_undo_not_owned: the task is not the current undoable unit");
        r.status = "unresolved";
        const undone = dispatch("undo", {});
        if (!undone.ok || !(undone.data as { undone?: boolean } | undefined)?.undone)
          return err(command, "task_undo_failed");
        r.status = "undone";
        return ok(command, mockAgentRequestStatus(r));
      }
      // apply_agent_patch — one owned batch_* transaction around the bounded commands.
      if (!hasPayload) return err(command, "payload_required");
      const patchDigest = sortedJson(args.commands ?? null);
      if (r.patchDigest && r.patchDigest !== patchDigest) return err(command, "patch_identity_conflict");
      if (r.status !== "prepared") return ok(command, mockAgentRequestStatus(r, true));
      const refuse = (error: string): CommandResult => {
        r!.status = "cancelled";
        return { ...err(command, error), data: mockAgentRequestStatus(r!) };
      };
      if (inBatch) return refuse("transaction_already_open");
      if (str(args.epoch) !== MOCK_AGENT_EPOCH || !("revision" in args) || num(args.revision, -1) !== mockRevision)
        return refuse("stale_agent_context");
      const commands = Array.isArray(args.commands) ? (args.commands as Record<string, unknown>[]) : null;
      if (!commands || commands.length === 0 || commands.length > 6) return refuse("invalid_bounded_patch");
      const manifest: Record<string, unknown>[] = [];
      for (const [i, c] of commands.entries()) {
        if (!c || typeof c !== "object" || !c.args || typeof c.args !== "object" || !MOCK_AGENT_ALLOWED.has(str(c.command)))
          return refuse("unsupported_bounded_command");
        manifest.push({ index: i, requestId: String(i), command: str(c.command) });
      }
      r.patchDigest = patchDigest;
      r.transactionId = `request-${id}`;
      const txnArgs = { transactionId: r.transactionId, name: "agent bounded patch", commands: manifest, turn_id: id };
      const begin = dispatch("batch_begin", txnArgs);
      if (!begin.ok) return refuse(begin.error ?? "batch_begin failed");
      r.status = "applying";
      let failed = false;
      let failure = "";
      for (const [i, c] of commands.entries()) {
        const result = mockExecuteSync({ command: str(c.command), args: c.args as Record<string, unknown>,
                                         transaction: { transactionId: r.transactionId, requestId: String(i), index: i } });
        r.results.push(result);
        if (result.ok) r.appliedCount += 1;
        else { failed = true; failure = result.error ?? "command failed"; break; }
      }
      let finish = failed ? dispatch("batch_rollback", txnArgs) : dispatch("batch_end", txnArgs);
      if (!failed && !finish.ok) { failed = true; failure = finish.error ?? "batch_end failed"; finish = dispatch("batch_rollback", txnArgs); }
      r.status = failed ? (finish.ok ? "rolled_back" : "unresolved") : "committed";
      r.historyDepth = history.length;
      const response = failed ? err(command, failure) : ok(command);
      return { ...response, data: mockAgentRequestStatus(r) };
    }
    case "batch_rollback": {
      const txnId = str(args.transactionId);
      if (!txnId) return err(command, "missing 'transactionId'");
      if (!mockTxn || mockTxn.id !== txnId)
        return err(command, `unknown_transaction: no transaction ${txnId} — performing no undo`);
      if (mockTxn.status === "rolled_back")
        return ok(command, { ...mockTxnStatusData(mockTxn), replayed: true });
      if (mockTxn.status === "committed")
        return err(command, `needs_recovery: transaction ${txnId} is already committed; performing no undo`);
      if (mockTxn.status === "needs_recovery")
        return err(command, `needs_recovery: transaction ${txnId} needs human recovery; performing no undo`);

      // The mock's exact rollback: restore the captured pre-state clone. (The engine gets
      // there via undo-head ownership + fingerprint; the observable contract is the same.)
      snapshot = clone(mockTxn.preState);
      inBatch = false;
      mockRevision += 1;
      stopPlayback();
      invalidate();
      if (mockFingerprint(snapshot) !== mockTxn.preFingerprint) {
        mockTxn.status = "needs_recovery";
        mockTxn.failureCode = "fingerprint_mismatch";
        return err(command, "fingerprint_mismatch: the undo did not restore the pre-transaction state");
      }
      mockTxn.status = "rolled_back";
      mockTxn.failureCode = undefined;
      return ok(command, mockTxnStatusData(mockTxn));
    }
    case "save": {
      const file = snapshot.session.editFile;
      if (!file) return err(command, "no project file");
      rememberProject(file);
      syncRecents();
      mockProjects.set(file, clone(snapshot));
      return ok(command, { file });
    }
    case "reload": {
      const file = snapshot.session.editFile;
      const saved = mockProjects.get(file);
      if (!saved) return err(command, "project has not been saved");
      snapshot = clone(saved);
      history.length = 0;
      future.length = 0;
      stopPlayback();
      return ok(command, { file });
    }

    case "get_clip_peaks": {
      const f = findClip(str(args.clipId));
      const buckets = Math.max(8, Math.min(2000, num(args.buckets, 800)));
      // A fixture-backed clip (mock/portfolioSeed.ts) draws its REAL stem envelope;
      // everything else keeps the synthetic waveform.
      const peaks = (f && fixturePeaksForClip(f.clip, buckets)) ?? makePeaks(f?.clip ?? null, buckets);
      return ok(command, { peaks });
    }
    // file_peaks / audition — sample-browser thumbnail + preview seam. The mock can't
    // read real files or play audio, so it returns a synthetic waveform + a no-sound
    // ack (faithful to the backend's command shape; real audio lives in the app).
    case "file_peaks": {
      const path = str(args.path);
      if (!path) return err(command, "missing 'path'");
      // Deterministic per path (a bundled kit pad has its real length; any other absolute
      // path a stable made-up one); a relative path is "not found", as juce::File makes it.
      const buckets = Math.max(16, Math.min(4000, Math.trunc(num(args.buckets, 200))));
      const peaks = mockFilePeaks(path, buckets);
      if (!peaks) return err(command, "file not found: " + path);
      return ok(command, { path, buckets: peaks.length, peaks });
    }
    case "audition_file":
      return str(args.path) ? ok(command, { path: str(args.path), playing: false }) : err(command, "missing 'path'");
    case "stop_audition":
      return ok(command);
    // Live note audition. The dev mock has no engine, so it answers with the same
    // graceful "nothing sounded, and here is why" shape the native command returns
    // headless — callers must handle that path anyway, and pretending otherwise would
    // let a UI bug that ignores `audible` pass every browser test.
    case "audition_note": {
      if (args.pitch == null) return err(command, "missing 'pitch'");
      const action = str(args.action) || "blip";
      if (!["on", "off", "blip"].includes(action)) return err(command, "action must be 'on', 'off' or 'blip'");
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "no track");
      // A track with an enabled sampler and an audio session answers as the engine's
      // sampler routes do (clips → the inject path, velocity honoured; no clips → the
      // sampler path, fixed velocity 0.75) and the hit shows on the plugin_meters rail,
      // as the sampler panel's own auditions do in the app. The mock still makes no sound.
      const sampler = primarySampler(t);
      const pitch = Math.min(127, Math.max(0, Math.trunc(num(args.pitch, 60))));
      if (sampler?.enabled && snapshot.session.audioEnabled !== false && !t.armed) {
        const viaClips = t.clips.length > 0;
        if (action !== "off") {
          const vel = viaClips ? Math.min(127, Math.max(1, Math.trunc(num(args.velocity, 100)))) / 127 : 0.75;
          queueSamplerAudition(t, sampler, pitch, vel);
        }
        return ok(command, {
          trackId: t.id, pitch, action, audible: true, path: viaClips ? "inject" : "sampler", held: 0, recordable: false,
        });
      }
      return ok(command, {
        trackId: str(args.trackId), pitch: num(args.pitch, 60), action,
        // REC-002 — `recordable` is true only on the "input" path. The mock has no engine
        // to arm to, so it answers false, exactly as a headless backend does.
        audible: false, path: "none", held: 0, recordable: false, reason: "no audio device",
      });
    }
    case "preview_scale": {
      // "Hear the scale" (MoshOps.ScalePreview.cpp): validates as the engine does and answers
      // with the schedule it would play. The mock has no device, so audible is always false.
      const action = str(args.action);
      if (action === "stop") { setMockScaleAsked(null); return ok(command, { stopped: false }); }
      if (action !== "start") return err(command, 'action must be "start" or "stop"');
      const tonic = str(args.tonic);
      const pc = Object.prototype.hasOwnProperty.call(MOCK_TONIC_PC, tonic) ? MOCK_TONIC_PC[tonic] : undefined;
      if (pc === undefined) return err(command, "tonic must be one of C, C#, Db, D, D#, Eb, E, F, F#, Gb, G, G#, Ab, A, A#, Bb, B");
      const mode = str(args.mode);
      if (mode !== "major" && mode !== "minor") return err(command, 'mode must be "major" or "minor"');
      let bpm = snapshot.session.tempo || 120;
      if ("bpm" in args) {
        const b = num(args.bpm, Number.NaN);
        if (!(b >= 20 && b <= 999)) return err(command, "bpm must be a number from 20 to 999");
        bpm = b;
      }
      let beatsPerNote = 1;
      if ("beatsPerNote" in args) {
        beatsPerNote = Math.trunc(num(args.beatsPerNote, 0));
        if (beatsPerNote < 1 || beatsPerNote > 8) return err(command, "beatsPerNote must be 1 to 8");
      }
      let anchor = 0;
      let grid = "edit";
      if ("clipId" in args) {
        const f = findClip(str(args.clipId));
        if (!f) return err(command, `no clip: ${str(args.clipId)}`);
        if (f.clip.type === "wave" && !f.clip.autoTempo) { anchor = f.clip.start; grid = "clip"; }
      }
      if (grid === "edit") bpm = snapshot.session.tempo || 120;
      const beat = 60 / bpm;
      const bar = beat * (snapshot.session.timeSigNumerator ?? 4);
      const ahead = snapshot.transport.position + 0.12;
      const startsAt = anchor + Math.ceil((ahead - anchor) / bar - 1e-9) * bar;
      const steps = mode === "minor" ? [0, 2, 3, 5, 7, 8, 10, 12] : [0, 2, 4, 5, 7, 9, 11, 12];
      const tonicMidi = 57 + ((pc - 9 + 12) % 12);
      const step = beat * beatsPerNote;
      const notes = steps.map((s, i) => ({ pitch: tonicMidi + s, time: startsAt + i * step, length: step * 0.85 }));
      const endsAt = notes[7].time + notes[7].length + 0.06;
      setMockScaleAsked({ tonic, mode, bpm, ...("clipId" in args ? { clipId: str(args.clipId) } : {}) });
      return ok(command, { tonic, mode, grid, audible: false, reason: "no audio device in the mock", startsAt, endsAt, notes });
    }
    case "all_notes_off":
      return ok(command, { released: 0, held: 0 });

    // ── plugins ────────────────────────────────────────────────
    case "list_plugins": return ok(command, { plugins: mockPluginCatalog, counts: { vst3: VST3S.length, au: mockPluginCatalog.length - VST3S.length, total: mockPluginCatalog.length } });
    case "list_builtins": return ok(command, { plugins: BUILTINS });
    case "get_plugin_blocklist":
      return ok(command, { blocklist: mockPluginBlocklist.map((entry) => ({ ...entry })) });
    case "unblock_plugin": {
      const pluginId = str(args.pluginId);
      if (!pluginId) return err(command, "missing pluginId");
      const index = mockPluginBlocklist.findIndex((entry) => entry.rawId === pluginId || entry.id === pluginId);
      if (index < 0) return err(command, "plugin is not quarantined");
      mockPluginBlocklist.splice(index, 1);
      invalidate();
      return ok(command);
    }
    // FIT-003 — an explicit case (was a bare DEFAULT_OK passthrough returning no
    // `status`, which store.rescanPlugins() then read as `undefined !== "scanning"`
    // and treated as already-done — harmless for the real always-instant dev catalog,
    // but it meant vitest/e2e never exercised the real "scanning" branch of the store
    // action). Real: no dev-mock AU sweep, so this always completes synchronously.
    // AUD-SCAN — mirror the native `allowAU` gate: an explicit format:"au" without the
    // opt-in is an ERROR, not a silent VST3-only success. (The old native code answered
    // "done" there, which is precisely how "Mosh can't see my AUs" stayed invisible.)
    // The dev catalog holds no AUs, so an ALLOWED sweep still just reports the VST3s.
    case "rescan_plugins": {
      const fmt = str(args.format, "all");
      if (fmt === "au" && !args.allowAU) return err(command, "Audio Unit scanning is off — pass allowAU:true (or set MOSH_SCAN_AU=1)");
      // The deep sweep (allowAU) is async like the native OOP scan: a progress sample,
      // then done with the grown catalog (see DEEP_SCAN_EXTRA above). The store keeps
      // scanProgress alive on status:"scanning" and the done event refreshes the list.
      if (args.allowAU) {
        emit("plugin_scan_progress", { format: fmt, done: false, count: mockPluginCatalog.length, elapsedMs: 0 });
        scheduleMock(() => {
          if (!mockDeepScanned) { mockPluginCatalog.push(...DEEP_SCAN_EXTRA); mockDeepScanned = true; }
          emit("plugin_scan_progress", { format: fmt, done: true, count: mockPluginCatalog.length, elapsedMs: 250 });
        // 250ms: long enough for e2e to observe the in-flight status line, short
        // enough to stay instant-feeling in dev.
        }, 250);
        return ok(command, { status: "scanning" });
      }
      return ok(command, { status: "done", count: mockPluginCatalog.length });
    }
    case "set_master_pan": { pushUndo(); if (snapshot.master) snapshot.master.pan = num(args.pan); invalidate(); return ok(command); }
    case "enable_all_meters": case "enable_track_meter": case "disable_track_meter": return ok(command);
    case "list_wave_inputs": return ok(command, { inputs: MOCK_NO_INPUT ? [] : MOCK_WAVE_INPUTS, audioEnabled: true });
    case "list_midi_inputs": return ok(command, { inputs: MOCK_MIDI_INPUTS, audioEnabled: true });
    case "list_track_outputs": return ok(command, {
      outputs: MOCK_OUTPUT_DEVICES,
      tracks: snapshot.tracks.filter((t) => !t.isGroup && !t.isReturn).map((t) => ({ id: t.id, name: t.name })),
      audioEnabled: true,
    });
    case "set_track_output": {
      // RTG-002 — an Edit mutation (undoable). Three destination forms mirror the
      // native cmdSetTrackOutput: destTrackId (implicit submix), deviceID (hardware
      // out), or output:"default" (reset). Cycle + self rejection match the backend.
      const t = snapshot.tracks.find((tr) => tr.id === str(args.trackId));
      if (!t) return err(command, "no track");
      if (typeof args.destTrackId === "string") {
        const destId = str(args.destTrackId);
        const dest = snapshot.tracks.find((tr) => tr.id === destId);
        if (!dest) return err(command, "no destination track: " + destId);
        if (dest.id === t.id) return err(command, "a track cannot output to itself");
        if (outputFeedsInto(dest, t.id)) return err(command, "routing would create a cycle");
        pushUndo();
        t.output = { isTrack: true, destId, name: dest.name };
        invalidate();
        return ok(command, { trackId: t.id, destTrackId: destId });
      }
      if (typeof args.deviceID === "string") {
        const deviceID = str(args.deviceID);
        if (!deviceID) return err(command, "empty 'deviceID'");
        const dev = MOCK_OUTPUT_DEVICES.find((d) => d.deviceID === deviceID);
        pushUndo();
        t.output = { isTrack: false, deviceID, name: dev?.name ?? deviceID };
        invalidate();
        return ok(command, { trackId: t.id, deviceID });
      }
      if (str(args.output) === "default") {
        pushUndo();
        delete t.output;
        invalidate();
        return ok(command, { trackId: t.id, output: "default" });
      }
      return err(command, "expected 'destTrackId', 'deviceID', or output:'default'");
    }

    // ── owner issue inbox (local-only in native; in-memory in the dev mock) ──
    case "report_issue": {
      const description = str(args.description).trim();
      if (!description) return err(command, "description is required");
      const issue: MockIssue = {
        id: `mock-issue-${String(++issueSeq).padStart(4, "0")}`,
        description,
        severity: str(args.severity) || "annoyance",
        source: str(args.source) || "typed",
        status: "inbox",
        timestamp: Date.now(),
      };
      mockIssues.unshift(issue);
      return ok(command, { issueId: issue.id, status: issue.status });
    }
    case "list_issues": {
      const status = str(args.status);
      const issues = status ? mockIssues.filter((issue) => issue.status === status) : mockIssues;
      return ok(command, { issues: issues.map((issue) => ({ ...issue })) });
    }
    case "update_issue": {
      const issue = mockIssues.find((candidate) => candidate.id === str(args.issueId));
      const status = str(args.status) as MockIssue["status"];
      if (!issue) return err(command, "issue not found");
      if (!["inbox", "triaged", "fixed", "dismissed"].includes(status)) return err(command, "invalid issue status");
      issue.status = status;
      return ok(command, { issueId: issue.id, status });
    }
    case "export_issue": {
      const issue = mockIssues.find((candidate) => candidate.id === str(args.issueId));
      return issue ? ok(command, { file: `/mock/feedback/${issue.id}.md` }) : err(command, "issue not found");
    }
    case "attach_issue_file": {
      const issue = mockIssues.find((candidate) => candidate.id === str(args.issueId));
      return issue ? ok(command, { issueId: issue.id, attached: true }) : err(command, "issue not found");
    }

    // ── settings / export / command log (topbar utilities) ───────────────────
    case "list_audio_devices": {
      // DEGRADED mirror (AUD-017 follow-up): a set audioDeviceError models the
      // failed-open state — the engine enumerates CoreAudio REGARDLESS of an open
      // device (enumeration is gated on registered types, not hasAudio), so the
      // Settings pickers still offer the switch; audioEnabled goes false and the
      // current selection reads empty. set_audio_device clears it (recovery).
      const dead = Boolean(snapshot.session?.audioDeviceError);
      return ok(command, {
        types: [{ name: "CoreAudio", outputs: ["MacBook Pro Speakers", "External Headphones"].filter((o) => !mockUnpluggedOutputs.has(o)), inputs: ["MacBook Pro Microphone", "Scarlett 2i2"] }],
        current: { ...mockAudioSel,
                   outputDevice: dead ? "" : mockAudioSel.outputDevice,
                   inputDevice: dead ? "" : mockAudioSel.inputDevice,
                   sampleRate: SR, bufferSize: snapshot.session.bufferSize ?? 512 },
        sampleRates: [44100, 48000, 96000], bufferSizes: [64, 128, 256, 512, 1024], defaultBufferSize: 512,
        audioEnabled: !dead,
        // CAP-TRN-005 — click destinations, by te::OutputDevice NAME (not the deviceID the
        // track-output pickers use). Sentinel first, then wave outs, then the MIDI sentinel
        // + MIDI outs, exactly as cmdListAudioDevices builds it — so the metronome panel's
        // "reveal the MIDI notes once a MIDI destination is chosen" branch is reachable in
        // dev and e2e.
        clickOutputs: [
          { name: DEFAULT_CLICK_OUTPUT, isMidi: false },
          { name: "MacBook Pro Speakers", isMidi: false },
          { name: "External Headphones", isMidi: false },
          { name: "(default MIDI output)", isMidi: true },
          { name: "IAC Driver Bus 1", isMidi: true },
        ],
      });
    }
    case "set_buffer_size": { if (snapshot.session) snapshot.session.bufferSize = num(args.bufferSize, 512); invalidate(); return ok(command); }
    case "set_audio_threads": { if (snapshot.session) { snapshot.session.audioThreads = num(args.threads, 8); snapshot.session.audioThreadsAuto = false; } invalidate(); return ok(command); }
    case "set_audio_device": {
      // Machine preference (undoable:false on the backend) — reflect into the mock
      // selection so the next list_audio_devices shows the new device.
      const routeBefore = mockRouteNow();
      // {restoreIntended:true} (a HEAR click over the speakers): native re-opens the chosen
      // output only by the automatic restore's rules (audio::restoreOnRequestRefusal):
      // never while a take rolls, never one that is not plugged in.
      if (args.restoreIntended === true) {
        const intended = mockIntendedOutput;
        const asked = typeof args.outputDevice === "string" ? args.outputDevice : "";
        if (!intended) return err(command, "No output was chosen to switch back to");
        if (asked && asked !== intended)
          return err(command, `restoreIntended names ${asked}, but the chosen output is ${intended}`);
        if (snapshot.transport.recording || mockLoop.current)
          return err(command, `A take is recording: Mosh switches back to ${intended} when it ends`);
        if (mockUnpluggedOutputs.has(intended)) return err(command, `${intended} is not plugged in`);
      }
      // A device picked by hand is the new INTENDED output (MoshOps::rememberIntendedOutput).
      if (typeof args.outputDevice === "string") {
        mockAudioSel.outputDevice = args.outputDevice;
        mockIntendedOutput = args.outputDevice;
      }
      if (typeof args.inputDevice === "string") mockAudioSel.inputDevice = args.inputDevice;
      if (typeof args.type === "string") mockAudioSel.type = args.type;
      // DEGRADED-recovery mirror: a successful pick from the failed-open state IS
      // the recovery engine-side (adoptOpenedAudioDevice) — audio comes back and
      // the banner clears. From the healthy state the pick changes nothing here.
      if (snapshot.session?.audioDeviceError) {
        snapshot.session.audioDeviceError = "";
        snapshot.session.audioEnabled = true;
        invalidate();
      }
      publishMockOutputRoute(routeBefore);
      // As native: the result is the selection now open (currentAudioSelection), route included.
      return ok(command, { ...mockAudioSel, outputRoute: mockRouteNow().outputRoute,
                           ...(mockIntendedOutput ? { intendedOutputDevice: mockIntendedOutput } : {}) });
    }
    case "retry_audio_device": {
      // AUD-017 — the mock has no HAL, so a retry always "succeeds": clear the error so
      // the banner's dismissal path is exercisable in the browser fixture and e2e.
      if (snapshot.session) snapshot.session.audioDeviceError = "";
      invalidate();
      return ok(command);
    }
    case "set_track_input": {
      // RTG-001 — a routing preference (undoable:false). Mirrors MoshOps::cmdSetTrackInput:
      // validated before any write and refused while a take rolls; on the vocal loop's
      // Lead / Takes pair the choice is written on BOTH lanes and applied to the one that
      // records (the Lead only when it is the armed lane, else Takes); `applied:false` + a
      // reason when the device is not a live input. Empty deviceID clears (both lanes).
      const t = snapshot.tracks.find((tr) => tr.id === str(args.trackId));
      if (!t) return err(command, "no track");
      if (!("deviceID" in args)) return err(command, "missing 'deviceID'");
      const deviceID = str(args.deviceID);
      if (snapshot.transport.recording) return err(command, "Stop recording before changing the input");
      // The chosen input may be a wave OR a MIDI device (CTL-001 instrument tracks) —
      // both are the deviceID-keyed "explicitly-chosen input".
      const wave = MOCK_WAVE_INPUTS.find((w) => w.deviceID === deviceID);
      const midi = wave ? undefined : MOCK_MIDI_INPUTS.find((m) => m.deviceID === deviceID);
      const lead = loopLeadTrack();
      const takes = loopTakesTrack();
      // planTrackInputPair (src/moshops/LoopRecordTarget.h): a controller is never mirrored.
      const paired = !midi && !!lead && !!takes && lead.id !== takes.id && (t.id === lead.id || t.id === takes.id);
      const partner = paired ? (t.id === lead!.id ? takes! : lead!) : null;
      const effective = paired ? (lead!.armed && !takes!.armed ? lead! : takes!) : t;
      const lanes = partner ? [t, partner] : [t];
      if (!deviceID) {
        for (const lane of lanes) delete lane.input;
        invalidate();
        return ok(command, { trackId: t.id, deviceID: "", cleared: true, ...(partner ? { mirroredTo: partner.id } : {}) });
      }
      const dev = wave ?? midi;
      const live = !MOCK_NO_INPUT && !!dev && dev.enabled !== false;
      const kind = wave ? "wave" as const : midi ? "midi" as const : undefined;
      for (const lane of lanes)
        lane.input = { deviceID, ...(dev ? { name: dev.name } : {}), ...(kind ? { kind } : {}), applied: live };
      if (live && wave) mockInputMovedTo(effective, deviceID);
      invalidate();
      return ok(command, {
        trackId: t.id, deviceID, ...(kind ? { kind } : {}),
        applied: live, appliedTo: effective.id,
        ...(partner ? { mirroredTo: partner.id } : {}),
        // The mock's monitor mode is per track, so it never needs carrying; the engine's is
        // per device and is copied to the new one.
        ...(live && wave ? { monitor: effective.monitor ?? "automatic" } : {}),
        ...(live ? {} : {
          reason: MOCK_NO_INPUT || !dev ? "that input is not connected" : "that input is switched off",
        }),
      });
    }
    case "set_project_settings": return ok(command);
    case "save_as": {
      const file = str(args.file);
      if (!file) return err(command, "save_as needs a file");
      snapshot.session.editFile = file;
      rememberProject(file);
      syncRecents();
      mockProjects.set(file, clone(snapshot));
      invalidate();
      return ok(command, { file });
    }

    // Friends round 2 — mirrors native cmdDismissAudioStall: acknowledges the pending stall
    // (native appends an ack line to audio-stalls.jsonl), no undo step, then invalidates.
    case "dismiss_audio_stall": {
      const id = snapshot.session.lastAudioStall?.id ?? "";
      delete snapshot.session.lastAudioStall;
      invalidate();
      return ok(command, { dismissed: id !== "", id });
    }

    // The V3 song title (2026-12-14) — mirrors native cmdRenameProject: the song saved under
    // a sibling name with the same extension, the old one gone (native: to the Trash), the
    // Recent list naming only the new one, the undo history untouched. Refuses an empty
    // name and a name another song already has.
    case "rename_project": {
      const name = str(args.name).trim();
      if (!name) return err(command, "give the song a name");
      if (mpActive) return err(command, "leave the shared session before renaming the song");
      if (snapshot.transport.recording) return err(command, "cannot rename the song while recording -- stop recording first");
      const legal = name.replace(/[\\/:*?"<>|]/g, "").trim();
      if (!legal || legal === "." || legal === "..") return err(command, "that name cannot be a file name");
      const old = snapshot.session.editFile;
      const slash = old.lastIndexOf("/");
      const dir = slash >= 0 ? old.slice(0, slash) : "";
      const base = old.slice(slash + 1);
      const dot = base.lastIndexOf(".");
      const ext = dot > 0 ? base.slice(dot) : ".mosh";
      const target = `${dir}/${legal}${ext}`;
      if (target === old) return ok(command, { file: old, name: legal });
      if (mockProjects.has(target) || recentPaths.includes(target))
        return err(command, `a song called "${legal}" is already there`);
      mockProjects.delete(old);
      recentPaths = recentPaths.filter((p) => p !== old);
      // The file is not session state: native undo never moves it back. The mock's undo
      // restores whole snapshots, so re-point the ones it holds.
      for (const h of [...history, ...future]) if (h.session.editFile === old) h.session.editFile = target;
      snapshot.session.editFile = target;
      snapshot.session.dirty = false;
      rememberProject(target);
      syncRecents();
      mockProjects.set(target, clone(snapshot));
      invalidate();
      return ok(command, { file: target, name: legal });
    }

    // Open an existing project — by path, or by index into the live Recent list. The
    // index form mirrors native `open_recent`, including its out-of-range error, because
    // an index is resolved against a list the UI read one snapshot ago.
    case "open_project": case "open_recent": {
      let target: string;
      if (command === "open_recent") {
        const i = num(args.index, -1);
        if (!Number.isInteger(i) || i < 0 || i >= recentPaths.length) return err(command, `no recent project at index ${i}`);
        target = recentPaths[i];
      } else {
        target = str(args.file);
        if (!target) return err(command, "open_project needs a file");
      }
      mockProjects.set(snapshot.session.editFile, clone(snapshot));   // keep what we're leaving
      rememberProject(snapshot.session.editFile);              // …and keep it reachable
      const restored = mockProjects.get(target);
      snapshot = restored ? clone(restored) : emptySession();
      snapshot.session.editFile = target;
      rememberProject(target);
      syncRecents();
      history.length = 0; future.length = 0;
      stopPlayback();
      return ok(command);
    }

    // New project = a fresh empty edit (createEmptyEdit on the native side). Resets to a
    // blank session and clears undo history — you can't undo across a New, same as a DAW.
    case "new_project": {
      const leaving = snapshot.session.editFile;
      mockProjects.set(leaving, clone(snapshot));
      snapshot = emptySession();
      snapshot.session.editFile = `/mock/untitled-${mockProjects.size}.mosh`;
      // The project you LEFT stays in Recent, so "Start empty" is reversible. This
      // mirrors the native rememberProject(editPath) added to MoshEngine::newProject.
      rememberProject(leaving);
      rememberProject(snapshot.session.editFile);
      syncRecents();
      history.length = 0; future.length = 0;
      stopPlayback();
      mockLoop = freshLoopModel();   // the loop's pair belongs to the Edit that just left
      // TPL-001 — mirror the native recipe with the mock's own commands (synchronous
      // dispatch, exactly as native composes through execute()) so the UI sees the same
      // shape, top to bottom: Recording (the armed takes lane), Lead vocal (Tuned Lead),
      // Ad-libs (not armed, Clean Lead), Beat; count-in 1, overdub, a four-bar loop, and no
      // undo history.
      const template = str(args.template).trim().toLowerCase();
      if (template === "vocal") {
        const idOf = (r: CommandResult) => (r.data as { trackId?: string } | undefined)?.trackId ?? "";
        const leadId = idOf(dispatch("create_track", { name: "Lead vocal", type: "audio" }));
        const adlibId = idOf(dispatch("create_track", { name: "Ad-libs", type: "audio" }));
        const beatId = idOf(dispatch("create_track", { name: "Beat", type: "audio" }));
        // Each role's chain: this Mac's default when one is set (set_default_track_preset),
        // else the bundled one; a default that names nothing, or is refused, falls back to
        // the bundled chain and says "bundled-fallback" (native applyRoleChain).
        const applyFile = (trackId: string, file: string | undefined): string => {
          if (!trackId || !file) return "";
          const r = dispatch("apply_track_preset", { trackId, file });
          return r.ok ? (r.data as { presetId: string }).presetId : "";
        };
        const roleChain = (trackId: string, role: MockDefaultRole, bundledStem: string) => {
          const chosen = mockDefaultTrackChain(role);
          const own = applyFile(trackId, chosen?.preset.file);
          if (own) return { presetId: own, source: "user-default", file: chosen!.preset.file };
          const file = MOCK_TRACK_PRESETS.find((p) => p.fileName === bundledStem)?.file;
          const bundled = applyFile(trackId, file);
          if (bundled) return { presetId: bundled, source: mockTrackChainDefaults[role] ? "bundled-fallback" : "bundled", file };
          return { presetId: "", source: "", file: undefined };
        };
        const leadChain = roleChain(leadId, "lead", "mosh-tuned-lead-v0");
        const adlibChain = roleChain(adlibId, "adlibs", "mosh-clean-lead-v0");
        // The Takes lane is part of the song from the start (owner decision 2026-11-20):
        // the same loop_setup the phone uses, then the Lead's chain mirrored onto it.
        let takesId = "";
        let takesChain = "";
        if (leadId) {
          dispatch("arm_track", { trackId: leadId, armed: true });
          const pair = dispatch("loop_setup", { trackId: leadId });
          takesId = (pair.data as { takesTrackId?: string } | undefined)?.takesTrackId ?? "";
          takesChain = applyFile(takesId, leadChain.file);   // the very file that went on the Lead
          dispatch("set_input_monitor", { trackId: takesId || leadId, mode: "automatic" });
          if (takesId) {
            // Owner order and name (2026-12-13): the takes lane is "Recording", at the top.
            // Pairing is by id (mockLoop.takesTrackId), so the rename changes nothing else.
            dispatch("rename_track", { trackId: takesId, name: "Recording" });
            dispatch("move_track", { trackId: takesId, toIndex: 0 });
          }
        }
        dispatch("set_count_in", { bars: 1 });
        dispatch("set_record_options", { overdub: true });
        const bpm = snapshot.session.tempo ?? 120;
        const loopEnd = (16 * 60) / bpm;
        dispatch("set_transport", { loop: true, loopStart: 0, loopEnd });
        history.length = 0; future.length = 0;   // the template is the starting state, not edits
        invalidate();
        return ok(command, {
          editFile: snapshot.session.editFile, template: "vocal",
          backingTrackId: beatId, vocalTrackId: leadId,
          beatTrackId: beatId, leadTrackId: leadId, adlibTrackId: adlibId,
          takesTrackId: takesId, takesPreset: takesChain,
          leadPreset: leadChain.presetId, adlibPreset: adlibChain.presetId,
          leadPresetSource: leadChain.source, adlibPresetSource: adlibChain.source,
          loopEnd,
        });
      }
      if (template) {
        invalidate();
        return ok(command, { editFile: snapshot.session.editFile, template: "", templateError: `unknown template: ${str(args.template)} (known: vocal)` });
      }
      return ok(command);
    }
    case "relink_clip": return ok(command);   // gap 3 — re-point a missing wave source (mock no-op)
    // CAP-TRN-005 — a PARTIAL PATCH over the click settings, and NOT undoable: the real
    // cmdSetMetronome takes no Tracktion transaction (every CLICKTRACK CachedValue is
    // bound with a nullptr UndoManager), so the old pushUndo() here made the mock revert
    // on undo where the app does not. Validation mirrors the backend field for field,
    // because a Playwright spec against this mock is the ONLY thing some of these paths
    // get before the real app sees them.
    case "set_metronome": {
      const c = snapshot.session.click;
      if (!c) return err(command, "no click settings");
      const has = (k: string) => Object.prototype.hasOwnProperty.call(args, k);
      const KEYS = ["enabled", "level", "emphasizeBars", "recordingOnly", "outputDevice",
                    "soundBig", "soundSmall", "midiNoteBig", "midiNoteSmall"];
      if (!KEYS.some(has))
        return err(command, `expected at least one of: ${KEYS.join(", ")}`);
      if (has("level")) {
        const lv = num(args.level, -1);
        if (lv < 0 || lv > 1) return err(command, "level must be a linear gain in 0..1 (the engine clamps it to 0.2..1.0)");
      }
      for (const k of ["midiNoteBig", "midiNoteSmall"] as const)
        if (has(k)) {
          const n = num(args[k], -1);
          if (n < 0 || n > 127) return err(command, `${k} must be 0..127`);
        }
      for (const k of ["soundBig", "soundSmall"] as const)
        if (has(k)) {
          const p = String(args[k] ?? "").trim();
          // The mock has no filesystem, so it can only enforce the half of the rule that
          // is about the STRING (the engine's click loader is WAV-only). Existence is the
          // backend's to check — noted so nobody reads a green spec as proof of both.
          if (p !== "" && !/\.wav$/i.test(p))
            return err(command, `${k} must be an existing .wav file (or "" to restore the built-in click): ${p}`);
        }
      if (has("enabled")) { c.enabled = Boolean(args.enabled); snapshot.session.metronome = c.enabled; }
      if (has("emphasizeBars")) c.emphasizeBars = Boolean(args.emphasizeBars);
      if (has("recordingOnly")) c.recordingOnly = Boolean(args.recordingOnly);
      // The engine clamps on write AND on read, so the mock stores the clamped value —
      // otherwise a slider dragged to 0 would read back 0 here and 0.2 in the real app.
      if (has("level")) c.level = Math.min(c.levelMax, Math.max(c.levelMin, num(args.level, c.level)));
      if (has("outputDevice")) {
        const raw = String(args.outputDevice ?? "").trim();
        c.outputDevice = raw === "" || raw === "default" ? c.defaultOutputDevice : raw;
        c.outputDeviceResolved = c.outputDevice;
      }
      if (has("soundBig")) c.soundBig = String(args.soundBig ?? "").trim();
      if (has("soundSmall")) c.soundSmall = String(args.soundSmall ?? "").trim();
      if (has("midiNoteBig")) c.midiNoteBig = num(args.midiNoteBig, c.midiNoteBig);
      if (has("midiNoteSmall")) c.midiNoteSmall = num(args.midiNoteSmall, c.midiNoteSmall);
      invalidate();
      return ok(command, { ...c, metronome: c.enabled });
    }
    case "set_time_signature": {
      pushUndo();
      snapshot.session.timeSigNumerator = Math.max(1, num(args.numerator, snapshot.session.timeSigNumerator));
      snapshot.session.timeSigDenominator = num(args.denominator, snapshot.session.timeSigDenominator);
      invalidate(); return ok(command);
    }
    case "export_audio": {
      // G1: range (78) + delay-tail (81) — echo a faithful envelope so the requested
      // span is reflected in seconds/bytes (a UI test can assert a shorter render).
      const MOCK_EDIT_LEN = 4;   // seconds — the mock's nominal "edit length"
      const rng = str(args.range, args.start !== undefined && args.end !== undefined ? "custom" : "full");
      const rs = rng === "custom" ? num(args.start, 0) : rng === "loop" ? num(snapshot.transport.loopStart, 0) : 0;
      const re = rng === "custom" ? num(args.end, MOCK_EDIT_LEN) : rng === "loop" ? num(snapshot.transport.loopEnd, MOCK_EDIT_LEN) : MOCK_EDIT_LEN;
      const tail = str(args.tail, "cut");
      const endAllowance = tail === "include" ? num(args.tailSeconds, 2) : 0;
      const seconds = Math.max(0, re - rs);
      return ok(command, {
        file: str(args.file) || "/mock/mixdown." + str(args.format, "wav"), format: str(args.format, "wav"),
        bitDepth: num(args.bitDepth, 24), sampleRate: num(args.sampleRate, SR),
        bytes: Math.round(794000 * (seconds / MOCK_EDIT_LEN)), seconds, renderMode: "offline",
        range: rng, rangeStart: rs, rangeEnd: re, tail, endAllowance,
      });
    }
    // IMP-001 — one clip from edit time zero to its end. The envelope mirrors native:
    // startSeconds is ALWAYS 0 (that is the whole point), clipStartSeconds says where the
    // audio begins inside the file, frames = endSeconds * sampleRate.
    case "export_clip_consolidated": {
      const hit = findClip(str(args.clipId));
      if (!hit) return err(command, `no clip with id ${str(args.clipId)}`);
      const clipEnd = num(hit.clip.start, 0) + num(hit.clip.length, 0);
      if (clipEnd <= 1e-4) return err(command, "clip has no length");
      const tail = Math.min(30, Math.max(0, num(args.tailSeconds, 0)));
      const sampleRate = num(args.sampleRate, SR);
      const bitDepth = num(args.bitDepth, 24);
      if (![16, 24, 32].includes(bitDepth)) return err(command, "bitDepth must be 16, 24, or 32");
      const endSeconds = clipEnd + tail;
      return ok(command, {
        file: str(args.file) || `/mock/clip-${hit.clip.id}.wav`, clipId: hit.clip.id,
        startSeconds: 0, clipStartSeconds: num(hit.clip.start, 0), endSeconds,
        sampleRate, bitDepth, frames: Math.round(endSeconds * sampleRate),
      });
    }
    case "get_command_log": {
      const limit = Math.max(1, num(args.limit, 50));
      return ok(command, {
        entries: cmdLog.slice(-limit).reverse(),
        total: cmdLog.length,
        currentTxn: mockHistoryTxn(),        // CAP-PRJ-005
        restorableTxns: mockRestorableTxns(),
      });
    }

    case "load_builtin": {
      const t = findTrack(str(args.trackId)); if (!t) return err(command, "track not found");
      const b = BUILTINS.find((x) => x.type === str(args.type)); if (!b) return err(command, "unknown builtin");
      pushUndo(); t.plugins = t.plugins ?? [];
      t.plugins.push(seedPairDetune(t, applyNewInsertDefaults(mkBuiltinPlugin(b, t.plugins.length))));
      invalidate(); return ok(command);
    }
    case "load_plugin": {
      const t = findTrack(str(args.trackId)); if (!t) return err(command, "track not found");
      // Native PluginHost::findDescription accepts the catalog id OR the display
      // name ("Vital"); mirror both so callers can use the real catalog name.
      const wantedId = str(args.pluginId);
      const v = mockPluginCatalog.find((x) => x.id === wantedId || x.name === wantedId); if (!v) return err(command, "unknown plugin");
      // Mirrors the native wave-3 guard (MoshOps::cmdLoadPlugin): an instrument on a
      // track holding WAVE clips is silent-by-construction and refused with the way
      // out named. Empty/MIDI-only tracks stay loadable (that's how one starts).
      if (v.isInstrument && (t.type ?? "audio") === "audio"
          && t.clips.some((c) => c.type === "wave"))
        return err(command, `${v.name} is an instrument — instruments go on instrument tracks (⇧⌘T), not audio tracks`);
      pushUndo(); t.plugins = t.plugins ?? [];
      // Hot-swap (mirrors cmdLoadPlugin): replaceInstrument + an incoming instrument
      // + one already in the chain ⇒ the new one takes its slot. Effects never swap.
      if (Boolean(args.replaceInstrument) && v.isInstrument) {
        const idx = t.plugins.findIndex((p) => p.isInstrument);
        if (idx >= 0) {
          const removed = t.plugins[idx];
          t.plugins.splice(idx, 1, { index: idx, name: v.name, type: v.format, enabled: true, external: true, isInstrument: true, params: mkParams(6) });
          reindex(t);
          invalidate();
          return ok(command, { index: idx, name: v.name, replaced: true, replacedName: removed.name });
        }
      }
      t.plugins.push({ index: t.plugins.length, name: v.name, type: v.format, enabled: true, external: true, isInstrument: v.isInstrument, params: mkParams(6) });
      invalidate(); return ok(command);
    }
    case "bypass_plugin": { const f = findPlugin(str(args.trackId), num(args.index)); if (!f) return err(command, "plugin not found"); pushUndo(); f.track.plugins![f.idx].enabled = !Boolean(args.bypassed); invalidate(); return ok(command); }
    case "remove_plugin": { const f = findPlugin(str(args.trackId), num(args.index)); if (!f) return err(command, "plugin not found"); pushUndo(); f.track.plugins!.splice(f.idx, 1); reindex(f.track); invalidate(); return ok(command); }
    case "reorder_plugin": {
      const f = findPlugin(str(args.trackId), num(args.index)); if (!f) return err(command, "plugin not found");
      // As the engine (cmdReorderPlugin): toIndex is required and clamped to the rack (the
      // mock keeps no hidden mixer elements in `plugins`, so the rack is the whole list);
      // a move that changes nothing is ok {moved:false} with no undo step.
      if (typeof args.toIndex !== "number" || Number.isNaN(args.toIndex)) return err(command, "missing 'toIndex'");
      const others = f.track.plugins!.length - 1;
      const to = others === 0 ? f.idx : Math.trunc(Math.min(others, Math.max(0, args.toIndex)));
      if (to === f.idx) { mockOpenedNoTxn = true; return ok(command, { moved: false, toIndex: f.track.plugins![f.idx].index }); }
      pushUndo(); const [p] = f.track.plugins!.splice(f.idx, 1); f.track.plugins!.splice(to, 0, p); reindex(f.track); invalidate();
      return ok(command, { moved: true, toIndex: p.index });
    }
    case "set_plugin_param": {
      const badGesture = gestureArgError(args); if (badGesture) return err(command, badGesture);
      const f = findPlugin(str(args.trackId), num(args.index)); if (!f) return err(command, "plugin not found");
      const pl = f.track.plugins![f.idx];
      const p = pl.params?.find((x) => x.index === num(args.paramIndex)); if (!p) return err(command, "bad paramIndex");
      // One undo step per call, or per drag when the calls share a `gesture` id (as MoshOps).
      gestureUndoStep(str(args.gesture));
      const onACurve = !!p.automated || !!p.points?.length || f.track.automationMode === "write";
      p.value = num(args.value);
      // 4OSC as the engine stores it: the normalised value clamped, mapped through the
      // parameter's (skewed) range in floats, read back from the raw value (no step snap:
      // Tracktion does not snap, the Tune read-out rounds).
      if (pl.type === "4osc") Object.assign(p, fourOscSetNorm(p.index, num(args.value)) ?? {});
      // A stepped parameter lands on its nearest state, and the read-out follows the
      // value, as in the engine (only where the mock knows the engine's wording).
      if (p.choices?.length) p.value = Math.round(Math.min(1, Math.max(0, p.value)) * (p.choices.length - 1)) / (p.choices.length - 1);
      p.value = builtinParamSnap(pl.type, p.index, p.value);
      if (pl.type !== "4osc") { const shown = builtinParamDisplay(pl.type, p.index, p.value); if (shown !== undefined) p.display = shown; }
      // G10 — mirrors the native cmdSetPluginParam: when the owning track is armed
      // "write", capture a point at the current transport position in the SAME mutation
      // (touch/latch are accepted by set_track_automation_mode but inert here too, v0).
      if (f.track.automationMode === "write") {
        p.points = p.points ?? [];
        p.points.push({ t: Math.max(0, num(snapshot.transport.position)), v: Math.min(1, Math.max(0, num(args.value))) });
        p.automated = p.points.length > 0;
      }
      // AutoTune's Detune is one setting for the vocal loop's Lead / Takes pair (MoshOps::
      // linkedDetuneTuner): the other lane's tuner takes the same value in the same step.
      // Not on a frozen lane, not when either lane's Detune is automated, and not in a
      // multiplayer session.
      const linked = pl.type === "moshAutoTune" && p.index === MOCK_AUTOTUNE_DETUNE && !onACurve && !mpActive ? loopPairPartner(f.track) : null;
      const linkedParam = linked && !linked.frozen ? pairDetuneParam(f.track) : undefined;
      if (linked && linkedParam) {
        linkedParam.value = p.value;
        linkedParam.display = p.display;
        invalidate(); return ok(command, { linkedTrackId: linked.id });
      }
      invalidate(); return ok(command);
    }
    case "set_plugin_state": {
      // Mirrors the engine's set_plugin_state: a per-type whitelist of non-automatable
      // settings (STATE_SPECS), numbers clamped to their range (the delay time to a whole
      // millisecond, never below 1), a mode must be one of its choices. Undoable, and a drag
      // that shares a `gesture` id is one step, as for set_plugin_param.
      const badGesture = gestureArgError(args); if (badGesture) return err(command, badGesture);
      const f = findPlugin(str(args.trackId), num(args.index)); if (!f) return err(command, "plugin not found");
      const pl = f.track.plugins![f.idx];
      const key = str(args.key);
      const spec = STATE_SPECS[pl.type]?.[key];
      if (!spec || !pl.state?.[key]) return err(command, `'${key}' is not a setting of ${pl.type}`);
      // The engine's coerce (PluginState.h), shared with load_preset's settings.
      const coerced = coerceSetting(key, spec, args.value);
      if ("error" in coerced) return err(command, coerced.error);
      const value = coerced.value;
      const gesture = str(args.gesture);
      // The value it already has is not an edit (MoshOps: isNoChange): no undo step, the
      // log line says undoable:false, and an open drag's window stays open. A no-change
      // call of that drag (a value clamped at the end of the range) keeps it from idling.
      if (pl.state[key].value === value) {
        if (gesture !== "" && mockGesture?.id === gesture) mockGesture.at = Date.now();
        mockOpenedNoTxn = true;
        invalidate(); return ok(command, { key, value });
      }
      gestureUndoStep(gesture);
      pl.state[key] = { ...pl.state[key], value };
      if (key === "mode" && (pl.type === "lowpass" || pl.type === "highpass")) {
        pl.type = value as string;
        pl.name = value === "highpass" ? "High-Pass" : "LPF/HPF";
      }
      invalidate(); return ok(command, { key, value });
    }
    case "open_plugin_editor": return ok(command);
    // Out-of-process hosting: the mock hosts nothing out of process, so there is never a
    // sandboxed instance to restart (the native refusal, word for word).
    case "restart_plugin": return err(command, "this plugin is not sandboxed");
    case "restart_master_plugin": return err(command, "this plugin is not sandboxed");
    case "set_plugin_hosting": {
      const mode = str(args.mode);
      if (mode !== "inProcess" && mode !== "sandboxEffects") return err(command, "mode must be inProcess or sandboxEffects");
      return ok(command, { mode, available: true, appliesTo: "newly loaded plugins" });
    }

    // Master-bus plugins — mirrors load_builtin/load_plugin/bypass_plugin/remove_plugin/
    // reorder_plugin/set_plugin_param/open_plugin_editor above one level up, on
    // snapshot.master.plugins (no owning track).
    case "load_master_builtin": {
      const b = BUILTINS.find((x) => x.type === str(args.type)); if (!b) return err(command, "unknown builtin");
      // As the engine (masterBusFull): four visible plugins, refused before any undo step.
      if (masterPlugins().length >= MASTER_PLUGIN_CAP) return err(command, "master bus is full");
      pushUndo(); const list = masterPlugins();
      list.push(applyNewInsertDefaults(mkBuiltinPlugin(b, list.length)));
      invalidate(); return ok(command, { index: list.length - 1 });
    }
    case "load_master_plugin": {
      const v = VST3S.find((x) => x.id === str(args.pluginId)); if (!v) return err(command, "unknown plugin");
      if (masterPlugins().length >= MASTER_PLUGIN_CAP) return err(command, "master bus is full");
      pushUndo(); const list = masterPlugins();
      list.push({ index: list.length, name: v.name, type: v.format, enabled: true, external: true, isInstrument: v.isInstrument, params: mkParams(6) });
      invalidate(); return ok(command, { index: list.length - 1 });
    }
    case "bypass_master_plugin": {
      const f = findMasterPlugin(num(args.index)); if (!f) return err(command, "plugin not found");
      pushUndo(); masterPlugins()[f.idx].enabled = !Boolean(args.bypassed); invalidate(); return ok(command);
    }
    case "remove_master_plugin": {
      const f = findMasterPlugin(num(args.index)); if (!f) return err(command, "plugin not found");
      pushUndo(); masterPlugins().splice(f.idx, 1); reindexMaster(); invalidate(); return ok(command);
    }
    case "reorder_master_plugin": {
      const f = findMasterPlugin(num(args.index)); if (!f) return err(command, "plugin not found");
      const list = masterPlugins();
      // As the engine (cmdReorderMasterPlugin): toIndex is clamped to the chain in
      // post-removal indices (absent or negative is the front); the position it already
      // has is ok {moved:false} with no undo step.
      const asked = typeof args.toIndex === "number" && !Number.isNaN(args.toIndex) ? args.toIndex : -1;
      const to = Math.trunc(Math.min(list.length - 1, Math.max(0, asked)));
      if (to === f.idx) { mockOpenedNoTxn = true; return ok(command, { toIndex: to, moved: false }); }
      pushUndo(); const [p] = list.splice(f.idx, 1); list.splice(to, 0, p); reindexMaster(); invalidate();
      return ok(command, { toIndex: to, moved: true });
    }
    case "set_master_plugin_param": {
      const badGesture = gestureArgError(args); if (badGesture) return err(command, badGesture);
      const f = findMasterPlugin(num(args.index)); if (!f) return err(command, "plugin not found");
      const pl = masterPlugins()[f.idx];
      const p = pl.params?.find((x) => x.index === num(args.paramIndex)); if (!p) return err(command, "bad paramIndex");
      // One undo step per call, or per drag when the calls share a `gesture` id (as MoshOps).
      gestureUndoStep(str(args.gesture));
      p.value = Math.min(1, Math.max(0, num(args.value)));
      // The read-out follows the value, as on a track (only where the mock knows the wording).
      if (p.choices?.length) p.value = Math.round(p.value * (p.choices.length - 1)) / (p.choices.length - 1);
      p.value = builtinParamSnap(pl.type, p.index, p.value);
      const shown = builtinParamDisplay(pl.type, p.index, p.value); if (shown !== undefined) p.display = shown;
      invalidate(); return ok(command);
    }
    case "open_master_plugin_editor": return ok(command);

    // Route C.2 — real-time RAVE insert (dev-mock; the real one is anira+LibTorch).
    case "add_rave_insert": {
      const t = findTrack(str(args.trackId)); if (!t) return err(command, "track not found");
      pushUndo(); t.plugins = t.plugins ?? [];
      t.plugins.push({ index: t.plugins.length, name: "RAVE", type: "rave", enabled: true, external: false, isInstrument: false, params: [],
        rave: { model: "rave", modelName: "", modelLoaded: false, mix: 100, latencySeconds: 2048 / SR } });
      invalidate(); return ok(command, { index: t.plugins.length - 1, modelLoaded: false });
    }
    case "set_rave_param": {
      const f = findPlugin(str(args.trackId), num(args.index)); if (!f?.track.plugins![f.idx].rave) return err(command, "not a rave insert");
      if (str(args.paramId, "mix") === "mix") f.track.plugins![f.idx].rave!.mix = num(args.value);
      invalidate(); return ok(command);
    }
    case "load_rave_model": {
      const f = findPlugin(str(args.trackId), num(args.pluginIndex)); if (!f?.track.plugins![f.idx].rave) return err(command, "not a rave insert");
      pushUndo(); const r = f.track.plugins![f.idx].rave!;
      const p = str(args.path) || str(args.target);
      r.modelPath = str(args.path) || undefined;
      r.modelName = (p.split("/").pop() || p).replace(/\.ts$/, "");
      r.model = r.modelName; r.modelLoaded = true;
      invalidate(); return ok(command, { applied: true });
    }
    case "reset_rave": return ok(command);

    // ── parameter automation (buried editor) ─────────────────────────────────
    case "add_automation_point": case "set_automation_point": case "remove_automation_point": case "clear_automation": {
      const p = findAutomatableParam(str(args.trackId), num(args.pluginIndex), num(args.paramIndex));
      if (!p) return err(command, "param not found");
      pushUndo();
      p.points = p.points ?? [];
      if (command === "add_automation_point") p.points.push({ t: Math.max(0, num(args.time)), v: Math.min(1, Math.max(0, num(args.value))) });
      else if (command === "set_automation_point") { const pt = p.points[num(args.pointIndex)]; if (pt) { pt.t = Math.max(0, num(args.time)); pt.v = Math.min(1, Math.max(0, num(args.value))); } }
      else if (command === "remove_automation_point") p.points.splice(num(args.pointIndex), 1);
      else p.points = [];
      p.automated = p.points.length > 0;
      invalidate(); return ok(command);
    }

    // G10 — automation record-arm mode. All 4 values are stored+round-trip; only "write"
    // is behavioral (see the set_plugin_param case above) — touch/latch are Phase 2.
    case "set_track_automation_mode": {
      const t = findTrack(str(args.trackId)); if (!t) return err(command, "track not found");
      const mode = str(args.mode) as Track["automationMode"];
      if (mode !== "read" && mode !== "touch" && mode !== "latch" && mode !== "write")
        return err(command, `mode must be one of read|touch|latch|write (got "${str(args.mode)}")`);
      pushUndo();
      t.automationMode = mode;
      invalidate(); return ok(command);
    }

    // G10 — bulk-author a curve in one step. `points` is a native array (UI/tests) OR a
    // JSON-encoded string (the agent-catalog form, since ArgType has no array type — same
    // duality add_drum_pattern's `pattern` arg already uses). Validated before mutating.
    case "write_automation_curve": {
      const p = findAutomatableParam(str(args.trackId), num(args.pluginIndex), num(args.paramIndex));
      if (!p) return err(command, "param not found");
      const applyMode = str(args.apply, "replace");
      if (applyMode !== "replace" && applyMode !== "merge") return err(command, 'apply must be "replace" or "merge"');

      let raw: unknown = args.points;
      if (typeof raw === "string") { try { raw = JSON.parse(raw); } catch { return err(command, "points string is not valid JSON"); } }
      if (!Array.isArray(raw) || raw.length === 0) return err(command, "points must be a non-empty array");

      const parsed: { t: number; v: number }[] = [];
      let lastT = 0;
      for (let i = 0; i < raw.length; i++) {
        const pt: unknown = raw[i];
        const rec = (typeof pt === "object" && pt !== null) ? (pt as Record<string, unknown>) : null;
        const t = rec && typeof rec.t === "number" ? rec.t : NaN;
        const v = rec && typeof rec.v === "number" ? rec.v : NaN;
        if (rec === null || Number.isNaN(t) || Number.isNaN(v)) return err(command, "each point must be an object {t, v}");
        if (t < 0) return err(command, `point t must be >= 0 (got ${t})`);
        if (i > 0 && !(t > lastT)) return err(command, `points must be strictly ascending in t (got ${t} after ${lastT})`);
        if (v < 0 || v > 1) return err(command, `point v must be 0..1 (got ${v})`);
        parsed.push({ t, v });
        lastT = t;
      }

      let replaceStart = parsed[0].t;
      let replaceEnd = parsed[parsed.length - 1].t;
      if (applyMode === "replace") {
        const hasReplaceStart = Object.prototype.hasOwnProperty.call(args, "replaceStart");
        const hasReplaceEnd = Object.prototype.hasOwnProperty.call(args, "replaceEnd");
        if (hasReplaceStart !== hasReplaceEnd) {
          return err(command, "replaceStart and replaceEnd must be provided together");
        }
        if (hasReplaceStart) {
          if (typeof args.replaceStart !== "number" || typeof args.replaceEnd !== "number"
            || !Number.isFinite(args.replaceStart) || !Number.isFinite(args.replaceEnd)) {
            return err(command, "replaceStart and replaceEnd must be finite numbers");
          }
          replaceStart = args.replaceStart;
          replaceEnd = args.replaceEnd;
          if (replaceStart < 0 || replaceEnd < replaceStart) {
            return err(command, "replacement bounds must satisfy 0 <= replaceStart <= replaceEnd");
          }
          if (replaceStart > parsed[0].t || replaceEnd < parsed[parsed.length - 1].t) {
            return err(command, "replacement bounds must cover every new point");
          }
        }
      }

      pushUndo();
      p.points = p.points ?? [];
      if (applyMode === "replace") {
        p.points = p.points.filter((pt) => pt.t < replaceStart || pt.t > replaceEnd);
      }
      p.points.push(...parsed);
      p.points.sort((a, b) => a.t - b.t);
      p.automated = p.points.length > 0;
      invalidate(); return ok(command, { pointCount: parsed.length, numPoints: p.points.length });
    }

    // ── generative (Tier-B) render layers ────────────────────────────────────
    case "list_colors": return ok(command, { colors: COLORS, sa3: false, explicitRenderDecision: true, testFixture: true });
    // list_loras keeps #343's no-cap shape (maxActive removed per the owner "no cap" directive;
    // the LorasResponse type no longer carries maxActive, so re-adding it would not typecheck).
    case "list_loras": return ok(command, { loras: LORAS });
    // LoRA Lab audition. The take id must be DERIVED from the request the same way
    // the native command derives it (stack + prompt + seed + source), or the mock
    // would hand back a fresh id per call and every test of "re-auditioning the same
    // take is instant" would pass against a cache that does not exist.
    case "render_lora_take": {
      const stack = (Array.isArray(args.adapters) ? args.adapters : []) as { name: string; value: number }[];
      const key = [
        str(args.prompt), String(args.seed ?? 42), String(args.seconds ?? 12), str(args.sourceClipId),
        ...stack.map((a) => `${a.name}@${a.value}#${LORAS.find((l) => l.name === a.name)?.sha12 ?? ""}`),
      ].join("|");
      // djb2 — a stable, dependency-free stand-in for the native MD5. Identity is all
      // that matters here; the digest never leaves the mock.
      let h = 5381;
      for (let i = 0; i < key.length; i++) h = ((h * 33) ^ key.charCodeAt(i)) >>> 0;
      const takeId = h.toString(16).padStart(8, "0").repeat(2);
      if (!str(args.prompt)) return err(command, "missing 'prompt'");
      if (str(args.sourceClipId) && !findClip(str(args.sourceClipId)))
        return err(command, `source clip not found: ${str(args.sourceClipId)}`);
      const outputWav = `/mock/lab/${takeId}/output.wav`;
      if (LAB_TAKES.has(takeId))
        return ok(command, { takeId, status: "ready", cache: "hit", outputWav });
      LAB_TAKES.add(takeId);
      // Resolve on a later tick so a test can observe the rendering→ready transition
      // the real async poll produces, rather than a take that is born finished.
      setTimeout(() => emit("lab_take", { takeId, status: "ready", outputWav }), 0);
      return ok(command, { takeId, status: "rendering", cache: "miss", jobId: `mock-${takeId}`, outputWav });
    }
    // "Keep" — promote an auditioned lab take into the library. Mirrors the real
    // refusals (unknown source, invalid take, name already taken) because those are
    // the paths the UI actually renders; a mock that always succeeds would leave
    // every error branch untested.
    case "promote_lora_checkpoint": {
      const source = str(args.source);
      if (!source) return err(command, "missing 'source' (the take to keep)");
      const take = LORAS.find((l) => l.name === source);
      if (!take) return err(command, `no adapter named '${source}'`);
      if (!take.valid)
        return err(command, `'${source}' is not a usable adapter: ${(take as { reason?: string }).reason ?? "invalid"}`);
      const name = str(args.name) || source.split("@")[0];
      if (LORAS.some((l) => l.name === name))
        return err(command, `a kept adapter named '${name}' already exists — pick another name`);
      const kept = {
        name, displayName: str(args.displayName) || name, trigger: str(args.trigger),
        hint: str(args.hint), valid: true, sha12: take.sha12, family: "library",
      };
      LORAS.push(kept);
      return ok(command, { name, source, adapter: kept });
    }
    case "list_rave_models":   // Lane B — RAVE model browser fixture
      return ok(command, { models: [
        { name: "guitar", sizeMB: 156 }, { name: "piano", sizeMB: 143 },
        { name: "sax", sizeMB: 116 }, { name: "vocals", sizeMB: 156 },
      ], available: true });
    case "list_transform_targets":
      // Mock posture: a fully-equipped dev Mac (matches the fake transform tier's
      // freeText:true — no real RAVE model — but every per-feature venv "installed").
      // e2e/vitest that need a guest-Mac (degraded) posture set `capabilities` directly
      // via the dev-only window.__moshStore handle rather than branching the mock here.
      return ok(command, {
        targets: ["violin", "flute", "choir", "strings", "orchestra", "synth pad", "music box", "brass"],
        freeText: true,
        // `trainingBackend` is "local_pmetal", NOT "fake". The fixture said "fake"
        // from before local training existed, and the consequence was that every
        // dev-browser session — and every screenshot and e2e run of the LoRA Lab —
        // opened with "Local training isn't set up on this Mac", which on a machine
        // where it plainly IS set up is a false alarm the UI states in bold. The
        // mock's job is to model a fully-equipped dev Mac (see `transcribe` etc.
        // above); a stub trainer is no longer part of that picture.
        //
        // Tests that need the DEGRADED posture set `capabilities` directly through
        // the dev-only window.__moshStore handle rather than branching here — and
        // the honest guest-Mac path is still covered where it belongs, against the
        // real service, by service/scripts/guest_degradation_test.py.
        capabilities: { transcribe: true, skeleton: true, whisper: true, phonology: true,
                        transformReal: false, trainingBackend: "local_pmetal", trainingBlockers: [] },
      });
    case "create_render_layer": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found");
      if (args.decisionPolicy === "explicit" && (f.clip.renderLayer || f.clip.type !== "wave"))
        return err(command, "direct Re-Imagine requires an audio clip without an existing layer");
      pushUndo();
      f.clip.hasRenderLayer = true;
      const mode = str(args.mode, "reimagine");
      // Section-scoped render: an explicit sub-region bounds the layer to part of the clip
      // (cmdCreateRenderLayer clamps it to the clip and ignores a degenerate range, falling
      // back to the whole clip). The snapshot always carries a region — whole-clip layers
      // report the clip's own span — so the UI can tell the two apart by comparison.
      const cs = f.clip.start, ce = f.clip.start + f.clip.length;
      let rs = cs, re = ce;
      if (args.regionStart !== undefined && args.regionEnd !== undefined) {
        const qs = Math.min(Math.max(num(args.regionStart, cs), cs), ce);
        const qe = Math.min(Math.max(num(args.regionEnd, ce), cs), ce);
        if (Math.abs(qe - qs) > 1e-3) { rs = Math.min(qs, qe); re = Math.max(qs, qe); }
      }
      f.clip.renderLayer = { id: "rl-" + f.clip.id, status: "dirty", adapter: str(args.adapter, "fake"), mode, seed: 1, userKept: false, hasArtifact: false, nl: 0.45, colors: [], loras: [],
        regionStart: rs, regionEnd: re,
        ...(args.decisionPolicy === "explicit" ? { decisionPolicy: "explicit", hasPending: false, audition: "committed",
          sourceStart: f.clip.offset, sourceDuration: f.clip.length, testFixture: true, reactive: false, nl: 0.4 } : {}),
        ...(mode === "transform" ? { target: "", strength: 65 } : {}) };
      invalidate(); return ok(command);
    }
    case "set_render_param": {
      const f = findClip(str(args.clipId)); if (!f?.clip.renderLayer) return err(command, "no render layer");
      const rl = f.clip.renderLayer;
      if ("colors" in args) rl.colors = args.colors as RenderLayer["colors"];
      if ("loras" in args) rl.loras = (args.loras as RenderLayer["loras"] ?? []);
      if ("prompt" in args) rl.prompt = str(args.prompt, rl.prompt ?? "");
      if ("nl" in args) rl.nl = num(args.nl, rl.nl);
      if ("seed" in args) rl.seed = num(args.seed, rl.seed);
      if ("target" in args) rl.target = str(args.target, rl.target ?? "");
      if ("strength" in args) rl.strength = num(args.strength, rl.strength ?? 65);
      rl.status = "dirty"; if (rl.decisionPolicy !== "explicit") rl.hasArtifact = false;
      invalidate(); return ok(command);
    }
    case "render_layer": {
      const f = findClip(str(args.clipId)); if (!f?.clip.renderLayer) return err(command, "no render layer");
      if (f.clip.renderLayer.decisionPolicy === "explicit") {
        f.clip.renderLayer = { ...f.clip.renderLayer, status: "ready", hasArtifact: true, hasPending: true,
          audition: "committed", testFixture: true };
        emit("layer_status", { clipId: f.clip.id, status: "ready" });
        invalidate(); return ok(command);
      }
      if (f.clip.renderLayer.mode === "sing") {
        if (!f.track.lyricSheet)
          return err(command, "sing needs a lyric sheet on the clip's track (build a flow from a take first)");
        if (!f.track.lyricSheet.lines.some((l) => l.singable))
          return err(command, "no asserted words to sing — assert the lyric line first");
      }
      f.clip.renderLayer.status = "ready"; f.clip.renderLayer.hasArtifact = true;
      // SING never auto-applies (mirrors MoshOps::finalizeRender): the guide vocal lands as an
      // auditionable artifact for the legacy accept/reject flow — it must not replace the take.
      if (f.clip.renderLayer.mode === "sing") { /* ready + hasArtifact only */ }
      // A SUB-REGION render never auto-applies either: in-place apply replaces the clip's WHOLE
      // source, which a section-scoped render cannot do, so MoshOps::applyRenderInPlace returns
      // false for it and the render falls through to the legacy "Neural Renders" lane landing
      // (accept_render / bounce_layer_to_clip). This is the ONLY shape where those two commands
      // do real work rather than relabelling a no-op.
      else if (f.clip.type === "wave" && isSubRegion(f.clip)) { /* ready + hasArtifact only */ }
      // Wave clips auto-apply in place: the render becomes the clip's audio + Reset becomes available.
      else if (f.clip.type === "wave") { f.clip.renderLayer.appliedInPlace = true; f.clip.renderLayer.hasOriginal = true; }
      else {
        // MIDI/drum (Phase 2): the render lands as HIDDEN audio on a dedicated, snapshot-EXCLUDED
        // track (a synth on the source track would silence it), so the UI never sees a hidden clip —
        // it just sees the MIDI muted + the reimagineActive marker (+ Reset).
        f.clip.mute = true;
        f.clip.renderLayer.reimagineActive = true;
      }
      emit("layer_status", { clipId: f.clip.id, qa: { pq: 5.1, pq_base: 5.66, flags: ["quality_degraded"], adapter: f.clip.renderLayer.adapter, reasoning: "Fair production quality (5.1/10); fair enjoyment; flagged: quality_degraded." } });
      invalidate(); return ok(command);
    }
    case "reset_render_layer": {
      const f = findClip(str(args.clipId)); if (!f?.clip.renderLayer) return err(command, "no render layer");
      if (f.clip.type === "wave") { f.clip.renderLayer.appliedInPlace = false; }
      else {
        // MIDI/drum: drop the hidden audio (on its excluded track), un-mute the source, clear the marker.
        f.clip.mute = false;
        f.clip.renderLayer.reimagineActive = false;
      }
      f.clip.renderLayer.status = "dirty"; invalidate(); return ok(command);
    }
    case "accept_render": case "freeze_layer": case "bounce_layer_to_clip": {
      const f = findClip(str(args.clipId)); if (!f?.clip.renderLayer) return err(command, "no render layer");
      if (f.clip.renderLayer.decisionPolicy === "explicit") {
        if (command !== "accept_render" || !f.clip.renderLayer.hasPending) return err(command, "no pending direct result");
        pushUndo();
        f.clip.renderLayer = { ...f.clip.renderLayer, status: "ready", hasPending: false, userKept: true,
          audition: "committed", appliedInPlace: true, hasOriginal: true };
        invalidate(); return ok(command);
      }
      pushUndo();
      f.clip.renderLayer.userKept = true;
      f.clip.renderLayer.status = command === "freeze_layer" ? "frozen" : command === "bounce_layer_to_clip" ? "bounced" : "ready";
      // Freeze is the reactive opt-out, not just the label — mirrors cmdFreezeLayer.
      if (command === "freeze_layer") f.clip.renderLayer.reactive = false;
      // accept_render (and bounce, which delegates to it) LANDS a clip only where the render
      // did not already auto-apply — a section-scoped render, or sing. On the whole-clip wave
      // and MIDI-beneath paths the native command takes a no-op branch, which is precisely why
      // bounce_layer_to_clip is a pure relabel there and why no UI offers it.
      else if (f.clip.renderLayer.hasArtifact
               && !f.clip.renderLayer.appliedInPlace && !f.clip.renderLayer.reimagineActive
               && !landedLayers.has(f.clip.renderLayer.id)) {
        // Kept OUT of the snapshot on purpose: native tracks the landed clip on an internal
        // `landedClipId` property that snapshot() does not emit, so a mock field would be its
        // own kind of drift — a shape no real backend ever sends.
        landedLayers.add(f.clip.renderLayer.id);
        landOnNeuralLane(f.clip);
      }
      invalidate(); return ok(command);
    }
    case "unfreeze_layer": {
      const f = findClip(str(args.clipId)); if (!f?.clip.renderLayer) return err(command, "no render layer");
      if (f.clip.renderLayer.reactive !== false) return err(command, "layer is not frozen");
      pushUndo();
      f.clip.renderLayer.reactive = true;
      // "dirty", not "ready" — edits made while frozen skipped their re-render, so the artifact
      // may not match its source and nothing here can tell (mirrors cmdUnfreezeLayer).
      f.clip.renderLayer.status = "dirty";
      invalidate(); return ok(command);
    }
    case "render_ahead_arm": {
      const f = findClip(str(args.clipId)); if (!f?.clip.renderLayer) return err(command, "no render layer");
      if (f.clip.type !== "wave") return err(command, "live render-ahead is wave-clip only (v1)");
      const armed = args.armed === undefined ? true : Boolean(args.armed);
      f.clip.renderLayer.liveArmed = armed;
      if (armed) { f.clip.renderLayer.appliedInPlace = true; f.clip.renderLayer.hasOriginal = true; f.clip.renderLayer.status = "ready"; }
      invalidate(); return ok(command, { armed });
    }
    case "reject_render": { const f = findClip(str(args.clipId));
      if (f?.clip.renderLayer?.decisionPolicy === "explicit") {
        pushUndo();
        f.clip.renderLayer = { ...f.clip.renderLayer, hasPending: false, audition: "committed", status: "ready" };
        invalidate(); return ok(command);
      }
      if (f?.clip.renderLayer) { f.clip.renderLayer.status = "dirty"; f.clip.renderLayer.userKept = false; invalidate(); } return ok(command); }
    case "bypass_layer": { const f = findClip(str(args.clipId));
      if (f?.clip.renderLayer?.decisionPolicy === "explicit") {
        const audition = args.audition;
        if (audition !== "committed" && audition !== "source" && audition !== "result") return err(command, "invalid audition source");
        if (audition === "result" && !f.clip.renderLayer.hasPending && !f.clip.renderLayer.userKept) return err(command, "no direct result");
        f.clip.renderLayer = { ...f.clip.renderLayer, audition };
        invalidate(); return ok(command);
      }
      if (f?.clip.renderLayer) { f.clip.renderLayer.status = Boolean(args.bypassed) ? "bypassed" : "ready"; invalidate(); } return ok(command); }
    case "cancel_render": { const f = findClip(str(args.clipId));
      if (f?.clip.renderLayer?.decisionPolicy === "explicit") {
        f.clip.renderLayer = { ...f.clip.renderLayer, status: "cancelled", audition: "committed" };
        invalidate(); return ok(command);
      }
      if (f?.clip.renderLayer) { f.clip.renderLayer.status = "dirty"; invalidate(); } return ok(command); }
    case "remove_render_layer": { const f = findClip(str(args.clipId)); if (f) { pushUndo(); f.clip.hasRenderLayer = false; delete f.clip.renderLayer; invalidate(); } return ok(command); }
    case "compile_render": {
      const f = findClip(str(args.clipId)); if (!f) return err(command, "clip not found");
      const r = mockCompile(str(args.instruction));
      if (r.mode !== "reimagine" && r.mode !== "transform")   // honest boundary: mutate nothing
        return ok(command, { mode: r.mode, backend: "fake", reasoning: r.reasoning, say: r.say, envelope: null, subtype: r.subtype, tool: r.tool });
      pushUndo();
      const env = r.envelope!;
      f.clip.hasRenderLayer = true;
      f.clip.renderLayer = {
        id: "rl-" + f.clip.id, status: "dirty", adapter: r.mode === "transform" ? "transform" : "fake",
        mode: r.mode, seed: num(env.seed, 1), userKept: false, hasArtifact: false,
        nl: num(env.nl, 0.4), colors: (env.colors as RenderLayer["colors"]) ?? [],
        ...(r.mode === "transform" ? { target: str(env.target, ""), strength: num(env.strength, 65) } : {}),
      };
      invalidate();
      return ok(command, { mode: r.mode, backend: "fake", reasoning: r.reasoning, envelope: env, say: null, layerId: f.clip.renderLayer.id });
    }

    // ── MIDI clips + notes (piano-roll) ──────────────────────────────────────
    case "import_midi_file": {
      // Mirrors MoshOps::cmdImportMidiFile (same guards and error strings). The mock has no file
      // system, so a fixed one-bar riff stands in for the file's notes.
      const file = str(args.file);
      if (!file) return err(command, "missing 'file'");
      const base = file.split("/").pop() ?? file;
      if (!/\.(mid|midi)$/i.test(base)) return err(command, `not a Standard MIDI File: ${base}`);
      let t = str(args.trackId) ? findTrack(str(args.trackId)) : null;
      if (str(args.trackId) && !t) return err(command, "no track with that id");
      if (t && t.clips.some((c) => c.type === "wave")) return err(command, "track holds wave audio — import MIDI onto a MIDI track");
      pushUndo();
      const created = !t;
      if (!t) {
        t = { id: nextTrackId(), index: snapshot.tracks.length, name: base.replace(/\.[^.]+$/, ""), type: "audio", volumeDb: 0, pan: 0, mute: false, solo: false, clips: [], plugins: [] };
        snapshot.tracks.push(t);
      }
      ensureInstrument(t, false);
      const notes: MidiNote[] = [60, 62, 64, 65, 67, 69, 71, 72].map((pitch, k) => ({ i: k, pitch, start: k * 0.5, length: 0.5, velocity: 100 }));
      const beatSec = (4 / (snapshot.session.timeSigDenominator ?? 4)) * (60 / snapshot.session.tempo);
      const c: Clip = { id: nextClipId(), name: str(args.name) || t.name, type: "midi", start: Math.max(0, num(args.startSeconds, 0)), length: 4 * beatSec, offset: 0, hasRenderLayer: false, notes };
      t.clips.push(c); invalidate();
      return ok(command, { clipId: c.id, trackId: t.id, noteCount: notes.length, createdTrack: created });
    }
    case "add_midi_clip": {
      const t = findTrack(str(args.trackId)) ?? snapshot.tracks[0]; if (!t) return err(command, "no track");
      pushUndo();
      // DRM-001 — default-instrument policy: a MIDI clip on an instrument-less track
      // auto-loads the sane default so the notes are audible (drum track → sampler).
      ensureInstrument(t, t.type === "drum");
      // Phase 1 — empty by default (matches the backend: "+ MIDI" makes an empty
      // clip). A caller that passes `notes` seeds them; otherwise the clip is blank.
      const seed = Array.isArray(args.notes)
        ? (args.notes as Array<Record<string, unknown>>).map((n, k) => ({ i: k, pitch: num(n.pitch, 60), start: num(n.start, 0), length: num(n.length, 0.5), velocity: num(n.velocity, 100) }))
        : [];
      // Backend fidelity: cmdAddMidiClip honors `length` in seconds (insertMIDIClip
      // {start, start+length}); the hardcoded 4 here rejected legal splits on the
      // evalA {start:4,length:8} fixtures. Default stays 4 (backend default is 2.0;
      // aligning it would churn geometry in unrelated mock tests — tracked separately).
      const c: Clip = { id: nextClipId(), name: "midi", type: "midi", start: num(args.start, snapshot.transport.position), length: num(args.length, 4), offset: 0, hasRenderLayer: false, notes: seed };
      t.clips.push(c); invalidate(); return ok(command, { clipId: c.id });
    }
    case "add_note": {
      const f = findClip(str(args.clipId)); if (!f?.clip.notes) return err(command, "not a midi clip");
      pushUndo();
      const specs = Array.isArray(args.notes) ? args.notes as Record<string, unknown>[] : [args];
      for (const spec of specs) {
        const winner: MidiNote = { i: f.clip.notes.length, pitch: num(spec.pitch, 60), start: Math.max(0, num(spec.start, 0)), length: Math.max(MIN_NOTE_BEATS, num(spec.length, 0.5)), velocity: num(spec.velocity, 100) };
        f.clip.notes.push(winner);
        makeRoomForMockNote(f.clip.notes, winner);
      }
      reindexNotes(f.clip); invalidate(); return ok(command, { noteCount: f.clip.notes.length });
    }
    case "add_drum_pattern": {
      // DRM-002 — lay a whole drum grid in ONE undoable step (mirrors the native
      // handler exactly): validate + parse BEFORE mutating; clipId → per-lane
      // replace; instrument-less target → drum type + kit; wave-audio target →
      // error; start defaults to 0.0 (the NATIVE add_midi_clip default — not the
      // mock's transport-position divergence above).
      const parsed = parseDrumPattern(args.pattern, num(args.stepsPerBar, 16), num(args.bars, 0), normalizeDrumVelocity(num(args.velocity, 100)));
      if (!parsed.ok) return err(command, parsed.error);
      const beatsPerBar = snapshot.session.timeSigNumerator ?? 4;
      const sb = stepBeats(beatsPerBar, parsed.stepsPerBar);
      const mkNotes = () => parsed.steps.map((s, k) => ({ i: k, pitch: s.pitch, start: s.step * sb, length: sb, velocity: s.velocity }));

      if (str(args.clipId)) {
        const f = findClip(str(args.clipId));
        if (!f || f.clip.type !== "midi" || !f.clip.notes) return err(command, "no midi clip with that id");
        pushUndo();
        const lanes = new Set(parsed.lanePitches);
        f.clip.notes = f.clip.notes.filter((n) => !lanes.has(n.pitch)).concat(mkNotes());
        reindexNotes(f.clip);
        invalidate();
        return ok(command, { clipId: f.clip.id, trackId: f.track.id, noteCount: f.clip.notes.length, steps: parsed.totalSteps, bars: parsed.bars });
      }

      let t = str(args.trackId) ? findTrack(str(args.trackId)) : null;
      if (str(args.trackId) && !t) return err(command, "no track with that id");
      if (t && t.clips.some((c) => c.type === "wave"))
        return err(command, "track holds wave audio — a drum sampler would silence it; use a drum track");
      pushUndo();
      if (!t) {
        t = { id: nextTrackId(), index: snapshot.tracks.length, name: "Drums", type: "drum", volumeDb: 0, pan: 0, mute: false, solo: false, clips: [], plugins: [] };
        ensureInstrument(t, true);
        snapshot.tracks.push(t);
      } else if (!(t.plugins ?? []).some((p) => p.isInstrument)) {
        t.type = "drum";
        ensureInstrument(t, true);
      }
      const beatSec = (4 / (snapshot.session.timeSigDenominator ?? 4)) * (60 / snapshot.session.tempo);
      const notes = mkNotes();
      const c: Clip = { id: nextClipId(), name: str(args.name, "Drums"), type: "midi", start: num(args.start, 0), length: parsed.bars * beatsPerBar * beatSec, offset: 0, hasRenderLayer: false, notes };
      t.clips.push(c);
      invalidate();
      return ok(command, { clipId: c.id, trackId: t.id, noteCount: notes.length, steps: parsed.totalSteps, bars: parsed.bars });
    }
    case "transcribe_clip": {
      // Audio→MIDI (Basic Pitch) — async like the native path: emit working now, then
      // after a simulated inference land a new time-aligned MIDI track + emit done.
      const f = findClip(str(args.clipId));
      if (!f || f.clip.type !== "wave") return err(command, "no wave clip");
      const mode = str(args.mode, "mono");
      const src = f.clip;
      emit("transcribe_status", { clipId: src.id, state: "working", mode });
      scheduleMock(() => {
        pushUndo();
        const pitches = mode === "poly" ? [60, 64, 67] : [62, 64, 65, 67];
        const t: Track = {
          id: nextTrackId(), index: snapshot.tracks.length, name: "MIDI • " + src.name,
          type: "audio", volumeDb: 0, pan: 0, mute: false, solo: false, clips: [], plugins: [],
        };
        t.clips.push({
          id: nextClipId(), name: "MIDI • " + src.name, type: "midi",
          start: src.start, length: Math.max(2, src.length), offset: 0, hasRenderLayer: false,
          notes: pitches.map((pitch, k) => ({ i: k, pitch, start: k * 0.5, length: 0.5, velocity: 100 })),
        });
        snapshot.tracks.push(t);
        emit("transcribe_status", { clipId: src.id, state: "done", noteCount: pitches.length });
        invalidate();
      }, 400);
      return ok(command, { status: "started" });
    }
    case "build_lyrics_from_clip": {
      // Mumble take (Phase 3) — async like the native path: emit working now, then after a
      // simulated transcribe+analyze land a deterministic lyric sheet on the clip's OWN
      // track (gapped seeds + one anchored word) + emit done. The Lyrics tab picks it up via
      // the snapshot. No real audio analysis here; the mock drives the same command contract.
      const f = findClip(str(args.clipId));
      if (!f || f.clip.type !== "wave") return err(command, "no wave clip");
      if (f.track.lyricSheet) return err(command, "track already has a lyric sheet");
      const clipId = f.clip.id;
      const trk = f.track;
      emit("build_lyrics_status", { clipId, state: "working" });
      scheduleMock(() => {
        pushUndo();
        const mk = (index: number, seedText: string, rg: string, target: number, stress: string): LyricLine => ({
          index, role: "verse", seedText, text: "", syllableTarget: target, syllableTol: 1,
          stress, rhymeGroup: rg, rhymeStrictness: "", locked: false, sectionId: "", status: "seed",
        });
        trk.lyricSheet = {
          id: `ls-${trk.id}`, grid: "1/16", language: "en", topic: "", mood: "",
          explicit: "allow", rhymeStrictness: "slant", styleBias: false, specVersion: 1,
          lines: [
            mk(0, "___ ___ ___ fire", "A", 4, "XxxX"),
            mk(1, "___ ___ ___", "B", 3, "XxX"),
          ],
        };
        emit("build_lyrics_status", { clipId, state: "done", lineCount: 2 });
        invalidate();
      }, 400);
      return ok(command, { status: "started" });
    }
    case "build_skeleton_from_clip": {
      // Phase-2 mumble->skeleton — gibberish (no words). Async like the native path: emit
      // working, then land a deterministic WORDLESS sheet (all-gaps seeds, lines `proposed`)
      // on the clip's OWN track. The Lyrics tab renders the grid editor (confirm_skeleton).
      const f = findClip(str(args.clipId));
      if (!f || f.clip.type !== "wave") return err(command, "no wave clip");
      if (f.track.lyricSheet) return err(command, "track already has a lyric sheet");
      const clipId = f.clip.id;
      const trk = f.track;
      emit("skeleton_status", { clipId, state: "working" });
      scheduleMock(() => {
        pushUndo();
        const mk = (index: number, target: number, rg: string, stress: string): LyricLine => ({
          index, role: "verse", seedText: Array.from({ length: target }).fill("___").join(" "),
          text: "", syllableTarget: target, syllableTol: 1, stress, rhymeGroup: rg,
          rhymeStrictness: "", locked: false, sectionId: "", status: "skeleton",
          hasScore: true,   // Stage 1 lands the take's lyricScore with each skeleton line
          asserted: false, singable: false, hasHeard: false,
        });
        // Extraction parity: one line the take REALLY sang lands verbatim (native sets
        // text + gapless seed + status "seed" + origin "sung" — the loop skips it).
        const sung: LyricLine = {
          index: 2, role: "verse", seedText: "hold the flame", text: "hold the flame",
          syllableTarget: 3, syllableTol: 1, stress: "XxX", rhymeGroup: "A",
          rhymeStrictness: "", locked: false, sectionId: "", status: "seed",
          hasScore: true, hasHeard: true, origin: "sung",
        };
        trk.lyricSheet = {
          id: `ls-${trk.id}`, grid: "1/8", language: "en", topic: "", mood: "",
          explicit: "allow", rhymeStrictness: "slant", styleBias: false, specVersion: 1,
          lines: [mk(0, 4, "A", "XxxX"), mk(1, 3, "B", "XxX"), sung],
        };
        emit("skeleton_status", { clipId, state: "done", lineCount: 3 });
        invalidate();
      }, 400);
      return ok(command, { status: "started" });
    }
    case "confirm_skeleton": {
      // Flip every `proposed` line -> `seed` so the generation loop ("Finish gaps") fills it.
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "track not found");
      if (!t.lyricSheet) return err(command, "track has no lyric sheet");
      pushUndo();
      let n = 0;
      for (const l of t.lyricSheet.lines) if (l.status === "skeleton") { l.status = "seed"; n++; }
      invalidate();
      return ok(command, { confirmed: n });
    }
    case "sketch_beatbox": {
      // Sketch Phase 0 — beatbox WAV → drum MoshOps. Async like the native path:
      // emit working now, then after a simulated transduction set the tempo and land a
      // drum track carrying kick/snare/hat notes on the 16th grid. No audio analysis
      // here (no librosa); the mock plays a fixed, recognisable boom-bap so UI tests
      // exercise the same command contract the native cmdSketchBeatbox drives.
      const file = str(args.file, "");
      if (!file) return err(command, "no audio file");
      const bpm = num(args.bpm, 120);
      const bars = num(args.bars, 1) >= 2 ? 2 : 1;
      // Mirrors native cmdSketchBeatbox exactly: the TRACK stays plain "Sketch", but the
      // CLIP carries the source filename (sans extension) so a producer with several
      // sketched takes can tell them apart — `wav.getFileNameWithoutExtension()` there,
      // this here. (Was drifted to a bare "Sketch" clip name pre-fix — every existing
      // test happened not to assert the clip name, so the drift was invisible.)
      const srcName = (file.split("/").pop() ?? file).replace(/\.[^./]+$/, "");
      emit("sketch_status", { file, state: "working", bpm, bars });
      scheduleMock(() => {
        pushUndo();
        snapshot.session.tempo = Math.max(20, bpm);
        // role → GM pitch (mirrors kDefaultKit: kick 36, snare 38, closed hat 42).
        const PITCH: Record<string, number> = { kick: 36, snare: 38, hat: 42 };
        const hits: Array<{ step: number; role: string; velocity: number }> = [];
        for (let bar = 0; bar < bars; bar++) {
          const base = bar * 16;
          for (const s of [0, 8]) hits.push({ step: base + s, role: "kick", velocity: 112 });
          for (const s of [4, 12]) hits.push({ step: base + s, role: "snare", velocity: 100 });
          for (const s of [0, 2, 4, 6, 8, 10, 12, 14]) hits.push({ step: base + s, role: "hat", velocity: 80 });
        }
        const t: Track = {
          id: nextTrackId(), index: snapshot.tracks.length, name: "Sketch",
          type: "drum", volumeDb: 0, pan: 0, mute: false, solo: false, clips: [], plugins: [],
        };
        ensureInstrument(t, true);
        t.clips.push({
          id: nextClipId(), name: "Sketch • " + srcName, type: "midi",
          // Loop length mirrors the native cmdSketchBeatbox exactly: bars*4 beats * 60/bpm, no floor.
          start: 0, length: bars * 4 * 60 / Math.max(20, bpm), offset: 0, hasRenderLayer: false,
          notes: hits.map((h, k) => ({ i: k, pitch: PITCH[h.role], start: h.step / 4, length: 0.25, velocity: h.velocity })),
        });
        snapshot.tracks.push(t);
        emit("sketch_status", { file, state: "done", hitCount: hits.length });
        invalidate();
      }, 400);
      return ok(command, { status: "started" });
    }
    case "generate_beat_recipe": {
      // Mirrors native cmdGenerateBeatRecipe's CONTRACT (fetch a generated program
      // from the recipe service, apply it as one undoable batch) without a service:
      // the mock applies a fixed tiny program — optional tempo + one drum track with
      // a four-on-the-floor kick — and returns the native result shape.
      pushUndo();
      if (typeof args.tempo === "number") snapshot.session.tempo = Math.max(20, num(args.tempo, 120));
      const bpm = snapshot.session.tempo;
      const t: Track = {
        id: nextTrackId(), index: snapshot.tracks.length, name: "Recipe Drums",
        type: "drum", volumeDb: 0, pan: 0, mute: false, solo: false, clips: [], plugins: [],
      };
      ensureInstrument(t, true);
      t.clips.push({
        id: nextClipId(), name: "Recipe groove", type: "midi",
        start: 0, length: 4 * 60 / Math.max(20, bpm), offset: 0, hasRenderLayer: false,
        notes: [0, 4, 8, 12].map((s, k) => ({ i: k, pitch: 36, start: s / 4, length: 0.25, velocity: 100 })),
      });
      snapshot.tracks.push(t);
      invalidate();
      return ok(command, {
        status: "done", recipeId: "mock-recipe",
        commandCount: 3, appliedCount: 3, unresolved: [], applied: [],
      });
    }
    case "remove_note": {
      const f = findClip(str(args.clipId)); if (!f?.clip.notes) return err(command, "not a midi clip");
      pushUndo(); f.clip.notes.splice(num(args.noteIndex), 1); reindexNotes(f.clip); invalidate(); return ok(command);
    }
    case "set_note": {
      const f = findClip(str(args.clipId));
      if (!f?.clip.notes) return err(command, "not a midi clip");
      // Mirrors the native command: an `edits` array resolves every target FIRST, then
      // mutates. The backend does that because moving a note re-sorts the list and
      // invalidates later indices; the mock keeps the same shape so a group edit is
      // exercised identically in the browser.
      const specs = Array.isArray(args.edits)
        ? (args.edits as Record<string, unknown>[])
        : [args as Record<string, unknown>];
      const targets = specs.map((s) => f.clip.notes![num(s.noteIndex)]);
      if (targets.some((t) => !t)) return err(command, "note not found");
      pushUndo();
      specs.forEach((s, k) => {
        const n = targets[k];
        if ("start" in s) n.start = Math.max(0, num(s.start, n.start));
        if ("pitch" in s) n.pitch = Math.max(0, Math.min(127, num(s.pitch, n.pitch)));
        if ("length" in s) n.length = Math.max(MIN_NOTE_BEATS, num(s.length, n.length));
        if ("velocity" in s) n.velocity = Math.max(1, Math.min(127, num(s.velocity, n.velocity)));
        if ("mute" in s) n.mute = Boolean(s.mute);
      });
      targets.forEach((winner, i) => makeRoomForMockNote(f.clip.notes!, winner, targets.slice(i + 1)));
      reindexNotes(f.clip); invalidate(); return ok(command);
    }
    case "resolve_note_overlaps": {
      const f = findClip(str(args.clipId)); if (!f?.clip.notes) return err(command, "not a midi clip");
      pushUndo();
      const resolved = resolveMockNoteOverlaps(f.clip.notes);
      reindexNotes(f.clip); invalidate();
      return ok(command, { resolved, noteCount: f.clip.notes.length });
    }
    // Drum-rack pads. The mock keeps its own pad list on the track so the grid, the
    // per-pad mixer and the choke picker all round-trip in the browser.
    case "list_drum_kits":
      return ok(command, {
        kits: [
          { id: "mosh-kit", name: "mosh kit", pads: 8, path: "/kits/mosh-kit", available: true },
          { id: "mosh-808", name: "mosh 808", pads: 8, path: "/kits/mosh-808", available: true },
        ],
        defaultKit: "mosh-kit",
      });
    // P1 preset seam. Mirrors native cmdListPresets/cmdLoadPreset CONTRACTS: a fixed
    // library here (bundled 4osc bank + one fake user .vital), and load_preset finds
    // the track's instrument and reports what it applied — no real plugin state in
    // the mock, but the same result shape and the same failure modes.
    case "list_presets": {
      const lib = [
        // the five bundled 4OSC patches (resources/presets/4osc/*.json)
        { plugin: "4osc", name: "mosh-bass", file: "/presets/4osc/mosh-bass.json", source: "bundled" },
        { plugin: "4osc", name: "mosh-keys", file: "/presets/4osc/mosh-keys.json", source: "bundled" },
        { plugin: "4osc", name: "mosh-lead", file: "/presets/4osc/mosh-lead.json", source: "bundled" },
        { plugin: "4osc", name: "mosh-pad", file: "/presets/4osc/mosh-pad.json", source: "bundled" },
        { plugin: "4osc", name: "mosh-pluck", file: "/presets/4osc/mosh-pluck.json", source: "bundled" },
        { plugin: "vital", name: "user-patch", file: "/presets/vital/user-patch.vital", source: "user" },
        // the bundled track-chain presets (resources/presets/track-chain/*.json) — applied
        // with apply_track_preset, never load_preset
        // A track-chain entry also carries the preset's id and title, whether it parses
        // (valid; error when not) and the roles it is this Mac's default for.
        ...MOCK_TRACK_PRESETS.map((p) => ({
          plugin: "track-chain", name: p.fileName, file: p.file, source: "bundled",
          valid: true, id: p.id, title: p.name, defaultFor: mockDefaultForStem(p.fileName) as string[],
        })),
        // …and the ones saved on this Mac (save_track_preset)
        ...mockUserTrackPresets.map((p) => ({
          plugin: "track-chain", name: p.fileName, file: p.file, source: "user",
          valid: true, id: p.id, title: p.name, defaultFor: mockDefaultForStem(p.fileName) as string[],
        })),
      ];
      // Mirrors native: bundled first, then user, and a user file drops the bundled entry
      // of the same plugin and file stem.
      const userKeys = new Set(lib.filter((p) => p.source === "user").map((p) => `${p.plugin}/${p.name}`));
      const deduped = [
        ...lib.filter((p) => p.source === "bundled" && !userKeys.has(`${p.plugin}/${p.name}`)),
        ...lib.filter((p) => p.source === "user"),
      ];
      const filter = str(args.plugin, "").toLowerCase();
      return ok(command, { presets: filter ? deduped.filter((p) => p.plugin === filter) : deduped });
    }
    // W2.2 (produce lane) — mirrors native cmdListPalette's CONTRACT: a fixed 12-item
    // fixture standing in for a measured palette-v2 manifest scan. Only the two bass
    // (808) items carry rootNote, matching the real manifest (only bass roles are pitch-
    // measured; every other role's root_note is null and so is omitted here — see
    // list_palette's native section in src/app/SelfTest.cpp).
    case "list_palette": {
      const items = [
        { path: "/mock/palette/kick_1.wav", role: "kick" },
        { path: "/mock/palette/kick_2.wav", role: "kick" },
        { path: "/mock/palette/snare_1.wav", role: "snare" },
        { path: "/mock/palette/snare_2.wav", role: "snare" },
        { path: "/mock/palette/clap_1.wav", role: "clap" },
        { path: "/mock/palette/clap_2.wav", role: "clap" },
        { path: "/mock/palette/hat_1.wav", role: "hat" },
        { path: "/mock/palette/openhat_1.wav", role: "openhat" },
        { path: "/mock/palette/perc_1.wav", role: "perc" },
        { path: "/mock/palette/fx_1.wav", role: "fx" },
        { path: "/mock/palette/bass_1.wav", role: "bass", rootNote: 24 },
        { path: "/mock/palette/bass_2.wav", role: "bass", rootNote: 33 },
      ];
      return ok(command, { items });
    }
    // Track-chain presets. Mirrors native cmdApplyTrackPreset's CONTRACT — the same
    // refusals in the same order, one undo step, ownership tags, no duplicate on
    // re-apply — over the one bundled preset. The mock holds no DSP; the two rows carry
    // the display strings the pinned engine produces for the preset's values.
    case "apply_track_preset": {
      const trackId = str(args.trackId);
      if (!trackId) return err(command, "trackId is required -- a preset is applied to one named track");
      const t = findTrack(trackId);
      if (!t) return err(command, "no track: " + trackId);
      if (t.type === "drum") return err(command, "a vocal preset applies to an audio track; this is a drum track");
      if (t.isInstrument || (t.plugins ?? []).some((p) => p.isInstrument))
        return err(command, "this track hosts an instrument; a vocal preset applies to an audio track");
      if (t.isReturn) return err(command, "this is a return track; apply the preset to the vocal track that feeds it");
      if (snapshot.transport.recording) return err(command, "cannot apply a preset while recording -- stop recording first");
      const file = str(args.file, "");
      const preset = mockTrackPresetByFile(file);
      if (!preset) return err(command, "preset file not found: " + file);

      // Native ownership rule (MoshOps.Plugins.cpp): a track carries at most ONE preset.
      //   - its tagged rows are exactly this preset, untouched: a no-op, no undo step;
      //   - any other tagged rows (this preset edited, or another preset's): every tagged
      //     row goes and this preset lands where the first of them was, one undo step;
      //   - the rack already IS this preset, row for row, whatever tags it carries (none,
      //     or a bundled chain plus an effect of the producer's own, saved under a new
      //     name): ADOPTED, the rows are tagged in place (one undo step, adopted:true),
      //     nothing is inserted. Checked ahead of the replace rule (2026-12-03);
      //   - the rack is this preset's effects in order and nothing else, at least one row
      //     tagged, values moved ("this preset, edited"): the WHOLE rack is replaced;
      //   - otherwise the user's own rows stay and the preset goes after them.
      const rack = t.plugins ?? [];
      const tagged = rack.filter((p) => !!p.preset);
      const owned = rack.filter((p) => p.preset?.id === preset.id);
      const fresh = isMockUserPreset(preset) ? mockUserPresetRows(preset) : mockTrackPresetRows(preset);
      // ?mockFault=lost-autotune — a pre-#794 relaunch dropped the tuned chain's AutoTune.
      const lostTuner = preset.id === MOCK_TUNED_PRESET.id && mockFault("lost-autotune");
      if (lostTuner) {
        const at = fresh.findIndex((p) => p.type === "moshAutoTune");
        if (at >= 0) fresh.splice(at, 1);
      }
      // An AutoTune keeps its tuning (native, 2026-12-14). When the preset has an AutoTune and
      // the rack already has one, that tuner is KEPT: its Key (param 0), Scale (param 1) and
      // Detune (param 9, 2026-12-15) are never written, the preset's other AutoTune values land on it in place (an
      // automated parameter is skipped and named), and no second tuner is inserted. Which
      // one: the first preset-tagged tuner, else the first of the user's own.
      const tunerStage = fresh.findIndex((p) => p.type === "moshAutoTune");
      const keptTuner = tunerStage < 0 ? undefined
        : rack.find((p) => p.type === "moshAutoTune" && !!p.preset) ?? rack.find((p) => p.type === "moshAutoTune");
      const isTuningParam = (type: string, k: number) => type === "moshAutoTune" && (k === 0 || k === 1 || k === 9);
      // Does `p` hold what the preset's stage `i` says (native stageMismatch)? Type,
      // enabled, every parameter, and its settings: a high-pass flipped to low-pass, or
      // moved off the preset's slope, is not the preset any more. The AutoTune stage does
      // not compare its tuning, nor an automated parameter (TunerKey::ignore).
      const holdsStage = (p: Plugin, i: number) => {
        const lenient = i === tunerStage;
        return p.type === fresh[i]!.type && p.enabled === fresh[i]!.enabled
          && p.params.length === fresh[i]!.params.length
          && p.params.every((q, k) => (lenient && (isTuningParam(p.type, k) || (q.points?.length ?? 0) > 0))
            || (Math.abs(q.value - fresh[i]!.params[k]!.value) < 1e-9 && (q.points?.length ?? 0) === 0))
          && Object.entries(fresh[i]!.state ?? {}).every(([key, v]) => (p.state?.[key]?.value ?? v.value) === v.value);
      };
      const sameAsPreset = !lostTuner && tagged.length === owned.length && owned.length === fresh.length && owned.every((p, i) =>
        p.preset?.stage === i && (p.preset?.revision ?? 0) === preset.revision && holdsStage(p, i)
        && (i === 0 || p.index === owned[i - 1]!.index + 1));
      const keyOf = (p: Plugin | undefined) => p ? {
        root: Math.round((p.params.find((q) => q.index === 0)?.value ?? 0) * 11),
        scale: Math.round((p.params.find((q) => q.index === 1)?.value ?? 0) * 2),
        detune: Math.round((p.params.find((q) => q.index === 9)?.value ?? 0.5) * 200 - 100),
      } : undefined;
      const result = (changed: boolean, replaced: boolean, adopted: boolean, tuner?: Plugin, skipped: string[] = []) => ok(command, {
        trackId, presetId: preset.id, revision: preset.revision,
        name: preset.name, changed, replaced, adopted,
        stages: (t.plugins ?? []).filter((p) => p.preset?.id === preset.id)
          .map((p) => ({ index: p.index, processor: p.type === "highpass" ? "lowpass" : p.type, enabled: p.enabled })),
        tunerKept: !!tuner,
        ...(tuner ? { keyKept: keyOf(tuner) } : {}),
        ...(tuner && skipped.length ? { skipped, skippedReason: "automated on the AutoTune that was kept, so left as it is" } : {}),
      });
      if (sameAsPreset) return result(false, false, false, tunerStage >= 0 ? owned[tunerStage] : undefined);   // native opens no transaction here either

      if (!lostTuner && rack.length === fresh.length && rack.every((p, i) => holdsStage(p, i))) {
        // Same guard as native: tags that are already exactly this preset's are a no-op.
        const tagsDiffer = rack.some((p, i) => p.preset?.id !== preset.id || (p.preset?.revision ?? 0) !== preset.revision
          || p.preset?.stage !== i || p.preset?.name !== preset.name);
        const adoptedTuner = tunerStage >= 0 ? rack[tunerStage] : undefined;
        if (!tagsDiffer) return result(false, false, false, adoptedTuner);
        pushUndo();
        rack.forEach((p, i) => { p.preset = { id: preset.id, name: preset.name, revision: preset.revision, stage: i }; });
        invalidate();
        return result(true, false, true, adoptedTuner);
      }

      // "This preset, edited" (native, 2026-12-03): the rack is the preset's effects in
      // the preset's order and nothing else, at least one row preset-tagged, values moved.
      // The WHOLE rack is replaced, untagged rows included, so an effect the producer
      // added before saving is not doubled. An untagged rack is never taken. The kept
      // tuner is never one of the rows taken away.
      const processorOf = (type: string) => (type === "highpass" ? "lowpass" : type);
      const edited = !lostTuner && tagged.length > 0 && rack.length === fresh.length
        && rack.every((p, i) => processorOf(p.type) === processorOf(fresh[i]!.type));
      const going = (edited ? rack : tagged).filter((p) => p !== keptTuner);

      // A NEWLY inserted AutoTune takes the vocal pair's Detune and the song's explicit key
      // (major or minor).
      if (!keptTuner && tunerStage >= 0) seedPairDetune(t, fresh[tunerStage]!);
      const songKey = snapshot.session.key;
      if (!keptTuner && tunerStage >= 0 && songKey?.explicit && (songKey.mode === "major" || songKey.mode === "minor")
        && NOTE_PC[songKey.tonic] !== undefined) {
        const row = fresh[tunerStage]!;
        const setChoice = (k: number, v: number) => {
          const q = row.params.find((x) => x.index === k);
          if (q) { q.value = v; q.display = builtinParamDisplay("moshAutoTune", k, v) ?? q.display; }
        };
        setChoice(0, NOTE_PC[songKey.tonic]! / 11);
        setChoice(1, (songKey.mode === "major" ? 1 : 2) / 2);
      }

      // What the kept tuner needs: its non-tuning, non-automated values that differ, its
      // bypass, its tag.
      const skipped: string[] = [];
      const keptWrites: { q: Plugin["params"][number]; value: number; display: string | undefined }[] = [];
      let keptFlips = false, keptRetags = false;
      if (keptTuner) {
        const row = fresh[tunerStage]!;
        for (const q of keptTuner.params) {
          if (isTuningParam(keptTuner.type, q.index)) continue;
          const want = row.params.find((x) => x.index === q.index);
          if (!want) continue;
          if ((q.points?.length ?? 0) > 0) { skipped.push(MOCK_AUTOTUNE_PARAM_IDS[q.index] ?? q.name); continue; }
          if (Math.abs(q.value - want.value) >= 1e-9) keptWrites.push({ q, value: want.value, display: want.display ?? q.display ?? "" });
        }
        keptFlips = keptTuner.enabled !== row.enabled;
        keptRetags = keptTuner.preset?.id !== preset.id || (keptTuner.preset?.revision ?? 0) !== preset.revision
          || keptTuner.preset?.stage !== tunerStage || keptTuner.preset?.name !== preset.name;
      }
      const freshRows = keptTuner ? fresh.filter((_, i) => i !== tunerStage) : fresh;
      if (going.length === 0 && freshRows.length === 0 && keptWrites.length === 0 && !keptFlips && !keptRetags)
        return result(false, false, false, keptTuner, skipped);

      pushUndo();
      const remaining = rack.filter((p) => !going.includes(p));
      if (keptTuner) {
        for (const w of keptWrites) { w.q.value = w.value; w.q.display = w.display; }
        keptTuner.enabled = fresh[tunerStage]!.enabled;
        keptTuner.preset = { id: preset.id, name: preset.name, revision: preset.revision, stage: tunerStage };
        const at = remaining.indexOf(keptTuner);
        t.plugins = [...remaining.slice(0, at), ...fresh.slice(0, tunerStage), keptTuner,
          ...fresh.slice(tunerStage + 1), ...remaining.slice(at + 1)];
      } else {
        const at = going.length > 0 ? rack.indexOf(going[0]!) : rack.length;
        const insertAt = Math.min(at, remaining.length);
        t.plugins = [...remaining.slice(0, insertAt), ...fresh, ...remaining.slice(insertAt)];
      }
      t.plugins.forEach((p, i) => { p.index = i; });
      invalidate();
      return result(true, going.length > 0, false, keptTuner, skipped);
    }
    // The user's own track-chain presets. Mirrors native cmdSaveTrackPreset's CONTRACT:
    // the same refusals in the same order, nothing in the song changes (no undo step, no
    // retagging), and a taken name is refused with data {exists, existingTitle} so the
    // menu can offer Replace. The mock keeps the saved rows instead of a file.
    case "save_track_preset": {
      const trackId = str(args.trackId);
      if (!trackId) return err(command, "trackId is required -- a preset is saved from one named track");
      const t = findTrack(trackId);
      if (!t) return err(command, "no track: " + trackId);
      if (t.type === "drum") return err(command, "a preset is saved from an audio track; this is a drum track");
      if (t.isInstrument || (t.plugins ?? []).some((p) => p.isInstrument))
        return err(command, "this track hosts an instrument; a preset is saved from an audio track");
      if (t.isReturn) return err(command, "this is a return track; save the preset from the vocal track that feeds it");
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name) return err(command, "give the preset a name");
      if ([...name].length > 64) return err(command, "a preset name is at most 64 characters");
      const id = "user." + trackPresetSlug(name);

      const chain = t.plugins ?? [];
      const cant = (why: string) => err(command, "Can't save: " + why);
      if (chain.length === 0) return cant("this track has no effects yet.");
      if (chain.length > MOCK_MAX_PRESET_STAGES)
        return cant(`this track has ${chain.length} effects and a preset holds at most ${MOCK_MAX_PRESET_STAGES}.`);
      for (const p of chain) {
        if (p.external)
          return cant(`${p.name} is a third-party plugin. Presets hold Mosh's built-in effects only.`);
        if (p.rave || !MOCK_PRESET_TYPES.has(p.type))
          return cant(`${p.name} can't be saved in a preset. Presets hold Mosh's built-in effects only.`);
        const automated = p.params.find((q) => (q.points?.length ?? 0) > 0);
        if (automated) return cant(`${automated.name} on ${p.name} is automated`);
        // The compressor's ratio is stored as a slope; 0 is "infinity to 1".
        if (p.type === "compressor" && (p.params.find((q) => q.index === 1)?.value ?? 1) <= 0)
          return cant(`the ${p.name}'s ratio is at its maximum (infinity to 1), which a preset can't hold. Turn the ratio down a little and save again.`);
      }

      const file = `${MOCK_USER_PRESET_DIR}${id}.json`;
      const existing = mockUserTrackPresets.find((p) => p.file === file);
      if (existing && args.overwrite !== true)
        return { ok: false, command, error: "preset exists: " + existing.name,
          data: { exists: true, existingTitle: existing.name, id, file } };
      const revision = existing ? existing.revision + 1 : 0;
      const rows = chain.map((p) => {
        const row = structuredClone(p);
        delete row.preset;
        return row;
      });
      const saved: MockUserTrackPreset = { id, name, revision, fileName: id, file, aliases: [], rows };
      mockUserTrackPresets = [...mockUserTrackPresets.filter((p) => p.file !== file), saved];
      return ok(command, {
        id, name, file, revision, overwritten: !!existing,
        stages: rows.map((p) => ({ processor: p.type === "highpass" ? "lowpass" : p.type, bypassed: !p.enabled })),
      });
    }
    case "delete_track_preset": {
      const file = typeof args.file === "string" ? args.file : "";
      if (!file.startsWith("/")) return err(command, "file is required -- the preset's path from list_presets");
      if (file.startsWith("/presets/") || file.startsWith("/mock/presets/"))
        return err(command, "Built-in presets can't be deleted.");
      const leaf = file.startsWith(MOCK_USER_PRESET_DIR) ? file.slice(MOCK_USER_PRESET_DIR.length) : "";
      if (!leaf || leaf.includes("/") || !leaf.toLowerCase().endsWith(".json"))
        return err(command, "not a preset in your library: " + file);
      const gone = mockUserTrackPresets.find((p) => p.file === file);
      if (!gone) return err(command, "preset file not found: " + file);
      mockUserTrackPresets = mockUserTrackPresets.filter((p) => p !== gone);
      // Any role whose default names the deleted file is cleared (native
      // clearTrackChainDefaultsNaming).
      const clearedDefaults = mockDefaultForStem(gone.fileName);
      for (const role of clearedDefaults) delete mockTrackChainDefaults[role];
      return ok(command, { file, name: gone.name, clearedDefaults: clearedDefaults as string[] });
    }
    // This Mac's default chain for a new recording song's Lead vocal or Ad-libs. Mirrors
    // native cmdSetDefaultTrackPreset: a machine preference, so no undo step; `file` is a
    // listed track-chain preset (the user's or a bundled one), or null to clear the role.
    case "set_default_track_preset": {
      const role = args.role;
      if (role !== "lead" && role !== "adlibs") return err(command, 'role must be "lead" or "adlibs"');
      const fileArg = args.file;
      const clearing = fileArg === null || fileArg === undefined;
      const notAPath = "file must be a preset's path from list_presets, or null to go back to the Mosh default";
      if (!clearing && typeof fileArg !== "string") return err(command, notAPath);
      let changed = false;
      if (clearing) {
        changed = role in mockTrackChainDefaults;
        delete mockTrackChainDefaults[role];
      } else {
        const file = fileArg as string;
        if (!file.startsWith("/")) return err(command, notAPath);
        const inLibrary = (dir: string) => file.startsWith(dir) && !file.slice(dir.length).includes("/");
        if (!(inLibrary(MOCK_USER_PRESET_DIR) || inLibrary("/presets/track-chain/")) || !file.toLowerCase().endsWith(".json"))
          return err(command, "not a track preset in the library: " + file);
        const preset = MOCK_TRACK_PRESETS.find((p) => p.file === file) ?? mockUserTrackPresets.find((p) => p.file === file);
        if (!preset) return err(command, "preset file not found: " + file);
        changed = mockTrackChainDefaults[role] !== preset.fileName;
        mockTrackChainDefaults[role] = preset.fileName;
      }
      const entry = (r: MockDefaultRole) => {
        const chosen = mockDefaultTrackChain(r);
        return chosen ? { name: chosen.preset.fileName, title: chosen.preset.name, file: chosen.preset.file, source: chosen.source, valid: true } : null;
      };
      return ok(command, { role, changed, defaults: { lead: entry("lead"), adlibs: entry("adlibs") } });
    }
    case "load_preset": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "no track");
      const file = str(args.file, "");
      if (!file) return err(command, "preset file not found: ");
      // Mirrors native: a track-chain preset is refused by name on the instrument seam.
      if (file.includes("/track-chain/"))
        return err(command, "this is a track preset, not an instrument patch -- apply it from the track's Preset menu");
      const isVital = file.endsWith(".vital");
      if (!isVital) {
        // The .json branch, as cmdLoadPreset runs it on the built-in 4OSC: the file must
        // exist (here: one of the five bundled patches, an embedded copy of
        // resources/presets/4osc/*.json); the target is the plugin at `index` when given,
        // else the track's first 4OSC, and it must BE a 4OSC. The patch's settings ("state":
        // waves, filter, unison...) and params land as one undo step, and it is a whole patch:
        // what it does not name returns to its default. Already loaded: no step, changed:false.
        const preset = FOUR_OSC_PRESETS[(file.split("/").pop() ?? file).replace(/\.json$/i, "")];
        if (!file.toLowerCase().endsWith(".json") || !preset) return err(command, "preset file not found: " + file);
        const index = Math.trunc(num(args.index, -1));
        const target = index >= 0 ? (t.plugins ?? [])[index] : (t.plugins ?? []).find((p) => p.type === "4osc");
        if (!target || target.type !== "4osc")
          return err(command, "no 4OSC instrument on this track (a .json preset targets the built-in 4OSC)");
        const r = applyFourOscPreset(target.params, target.state, preset);
        if ("error" in r) return err(command, r.error);
        const name = (file.split("/").pop() ?? file).replace(/\.[^./]+$/, "");
        const data = { plugin: "4osc", preset: name, paramsApplied: r.applied, settingsApplied: r.settingsApplied,
          ...(r.unknown.length ? { unknownParams: r.unknown.join(", ") } : {}) };
        if (!r.changed) { mockOpenedNoTxn = true; invalidate(); return ok(command, { ...data, changed: false, reset: 0 }); }
        pushUndo();
        target.params = r.next;
        target.state = r.nextState;
        invalidate();
        return ok(command, { ...data, changed: true, reset: r.reset });
      }
      const inst = (t.plugins ?? []).find((p) => p.isInstrument && /vital/i.test(p.name));
      if (!inst) return err(command, "no Vital instrument on this track (a .vital preset only targets Vital)");
      pushUndo();
      const preset = (file.split("/").pop() ?? file).replace(/\.[^./]+$/, "");
      invalidate();
      return ok(command, { plugin: inst.name, preset, note: "state sent; verify audibly (Vital applies patches asynchronously)" });
    }
    case "apply_choke": {
      const f = findClip(str(args.clipId));
      if (!f?.clip.notes) return err(command, "not a midi clip");
      const t = findTrack(f.track.id);
      if (t) refreshSamplerViews(t);
      const group = new Map<number, number>();
      for (const p of t?.drumPads ?? []) if (p.chokeGroup) group.set(p.pitch, p.chokeGroup);
      if (group.size === 0) return ok(command, { clipId: str(args.clipId), truncated: 0, groups: 0 });
      pushUndo();
      let truncated = 0;
      for (const n of f.clip.notes) {
        const g = group.get(n.pitch);
        if (g == null) continue;
        const next = f.clip.notes
          .filter((o) => o !== n && group.get(o.pitch) === g && o.start > n.start)
          .reduce((m, o) => Math.min(m, o.start), Infinity);
        if (next === Infinity) continue;
        const capped = next - n.start;
        if (capped > 0 && capped < n.length) { n.length = capped; truncated++; }
      }
      invalidate();
      return ok(command, { clipId: str(args.clipId), truncated, groups: new Set(group.values()).size });
    }
    // Per-pad edits, mirroring cmdSetDrumPad / cmdClearDrumPad: a pad is addressed by a
    // NOTE, and the note reaches the NARROWEST sound covering it (so an 808 spanning the
    // keyboard never shadows the snare). A missing note is clamped to 0, as the engine's
    // jlimit does. Gain is clamped to ±48 dB, pan to ±1, the choke group to 0..16 (a
    // choked pad is note-gated, group 0 makes it open-ended again). On a silenced pad
    // (lane mute or solo) a level edit goes to the PARKED level, and a pan-only edit
    // keeps it (the engine fix that ships with the sampler panel).
    case "set_drum_pad": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "no track");
      const sampler = primarySampler(t);
      if (!sampler) return err(command, "track has no sampler");
      const note = Math.min(127, Math.max(0, Math.trunc(num(args.note, -1))));
      const sounds = soundsOf(sampler);
      const idx = soundIndexForNote(sounds, note);
      if (idx < 0) return err(command, "no pad at note " + note);
      const pad = sounds[idx]!;
      pushUndo();
      if ("gainDb" in args || "pan" in args) {
        const gain = Math.min(48, Math.max(-48, num(args.gainDb, pad.silenced ? pad.userGainDb : pad.gainDb)));
        pad.pan = Math.min(1, Math.max(-1, num(args.pan, pad.pan)));
        if (pad.silenced) pad.userGainDb = gain;
        else pad.gainDb = gain;
      }
      if ("name" in args) pad.name = str(args.name);
      if ("chokeGroup" in args) {
        const g = Math.min(16, Math.max(0, Math.trunc(num(args.chokeGroup, 0))));
        if (g > 0) pad.chokeGroup = g;
        else delete pad.chokeGroup;
        pad.openEnded = g === 0;
      }
      refreshSamplerViews(t);
      invalidate(); return ok(command, { trackId: t.id, note, padIndex: idx });
    }
    case "clear_drum_pad": {
      const t = findTrack(str(args.trackId));
      if (!t) return err(command, "no track");
      const sampler = primarySampler(t);
      if (!sampler) return err(command, "track has no sampler");
      const note = Math.min(127, Math.max(0, Math.trunc(num(args.note, -1))));
      const sounds = soundsOf(sampler);
      const idx = soundIndexForNote(sounds, note);
      if (idx < 0) return err(command, "no pad at note " + note);
      pushUndo();
      sounds.splice(idx, 1);
      refreshSamplerViews(t);
      invalidate(); return ok(command, { trackId: t.id, note, removed: 1 });
    }
    case "quantize_notes": {
      const f = findClip(str(args.clipId)); if (!f?.clip.notes) return err(command, "not a midi clip");
      // Mirrors cmdQuantizeNotes exactly, clamps included — this mock's whole job is to
      // coerce like JUCE's `var` so a seam bug reproduces here instead of only in the app.
      // `swing` (CAP-MID-004) is 0..100, 0 = straight, and DELAYS every second subdivision
      // of the grid while leaving the on-beats put; 100 is the MPC 75% ceiling (half a
      // subdivision), so an off-beat can never collide with the next on-beat.
      const div = Math.max(0.03125, num(args.division, 1));
      const strength = Math.min(1, Math.max(0, num(args.strength, 1)));
      const swing = Math.min(100, Math.max(0, num(args.swing, 0)));
      const swingOffset = (swing / 100) * (div * 0.5);
      pushUndo();
      let moved = 0, swung = 0;
      for (const n of f.clip.notes) {
        const slot = Math.round(n.start / div);
        const offbeat = slot % 2 !== 0;
        const target = swingOffset > 0 && offbeat ? slot * div + swingOffset : slot * div;
        const next = n.start + (target - n.start) * strength;
        if (Math.abs(next - n.start) > 1e-6) { n.start = Math.max(0, next); moved++; if (swingOffset > 0 && offbeat) swung++; }
      }
      const resolved = resolveMockNoteOverlaps(f.clip.notes);
      reindexNotes(f.clip);
      invalidate();
      return ok(command, { moved, swung, resolved });
    }
    case "transform_velocities": {
      // Mirrors cmdTransformVelocities — Live 12's velocity tool row. Targets = an
      // explicit noteIndexes array, else ALL notes; the math + deterministic seed
      // live in midi/velocityTransform.ts (the engine's own FNV seed is the same
      // contract — replay reproduces, per environment).
      const f = findClip(str(args.clipId)); if (!f?.clip.notes) return err(command, "not a midi clip");
      const mode = str(args.mode);
      if (mode !== "randomize" && mode !== "ramp" && mode !== "deviate")
        return err(command, "mode must be randomize|ramp|deviate");
      if (mode === "ramp" && (!("lo" in args) || !("hi" in args)))
        return err(command, "ramp needs 'lo' and 'hi'");
      if (mode !== "ramp" && !("amount" in args)) return err(command, "mode needs 'amount'");
      const notes = f.clip.notes;
      let targets: { i: number }[];
      if (Array.isArray(args.noteIndexes)) {
        if (args.noteIndexes.length === 0) return err(command, "'noteIndexes' is empty");
        targets = [];
        for (const v of args.noteIndexes) {
          const i = num(v, -1);
          if (i < 0 || i >= notes.length || notes[i] == null) return err(command, "bad noteIndex");
          targets.push({ i });
        }
      } else {
        targets = notes.map((_, i) => ({ i }));
      }
      if (targets.length === 0) return err(command, "no notes to transform");
      const payload = targets.map(({ i }) => ({ start: notes[i].start, pitch: notes[i].pitch, velocity: notes[i].velocity }));
      const out = transformVelocities(payload, mode, {
        amount: num(args.amount, 0), lo: num(args.lo, 1), hi: num(args.hi, 127), clipId: f.clip.id,
      });
      pushUndo();
      let changed = 0;
      targets.forEach(({ i }, k) => {
        if (notes[i].velocity !== out[k]) { notes[i].velocity = out[k]; changed++; }
      });
      invalidate();
      return ok(command, { mode, changed });
    }
    case "transform_notes": {
      // Mirrors cmdTransformNotes — Live 12's Transform tools row (Reverse / Invert /
      // Legato / Humanize / ×2 / /2 / Set Length / Add Interval / Fit to Scale).
      // Targets = an explicit noteIndexes array, else ALL notes; the math +
      // deterministic humanize seed live in midi/noteTransform.ts (same
      // replay-determinism contract as the engine); fitToScale reads the mock's
      // session.key through the same resolveKey the engine defaults match.
      const f = findClip(str(args.clipId)); if (!f?.clip.notes) return err(command, "not a midi clip");
      const mode = str(args.mode);
      if (!["reverse", "invert", "legato", "humanize", "x2", "d2", "setLength", "addInterval", "fitToScale"].includes(mode))
        return err(command, "mode must be reverse|invert|legato|humanize|x2|d2|setLength|addInterval|fitToScale");
      if (mode === "humanize" && !("amount" in args)) return err(command, "humanize needs 'amount'");
      if (mode === "setLength" && (!("lengthBeats" in args) || num(args.lengthBeats) <= 1e-4))
        return err(command, "setLength needs 'lengthBeats' (beats > 0)");
      if (mode === "addInterval" && !("semitones" in args)) return err(command, "addInterval needs 'semitones'");
      const notes = f.clip.notes;
      let targets: { i: number }[];
      if (Array.isArray(args.noteIndexes)) {
        if (args.noteIndexes.length === 0) return err(command, "'noteIndexes' is empty");
        if (args.noteIndexes.length > notes.length) return err(command, "too many noteIndexes");
        targets = [];
        const seen = new Set<number>();
        for (const v of args.noteIndexes) {
          if (typeof v !== "number" || !Number.isInteger(v)) return err(command, "bad noteIndex");
          const i = v;
          if (i < 0 || i >= notes.length || notes[i] == null) return err(command, "bad noteIndex");
          if (seen.has(i)) continue;
          seen.add(i);
          targets.push({ i });
        }
      } else {
        targets = notes.map((_, i) => ({ i }));
      }
      if (targets.length === 0) return err(command, "no notes to transform");
      const payload = targets.map(({ i }) => ({
        start: notes[i].start, length: notes[i].length, pitch: notes[i].pitch, velocity: notes[i].velocity,
      }));
      const out = transformNotes(payload, mode as NoteTransformMode, {
        amount: num(args.amount, 0), clipId: f.clip.id,
        lengthBeats: num(args.lengthBeats), semitones: num(args.semitones),
        key: snapshot.session.key,
        clipNotes: notes.map((n) => ({ start: n.start, pitch: n.pitch })),
      });
      pushUndo();
      let changed = 0, added = 0;
      if (mode === "addInterval") {
        // `out` is the tones to ADD (the source notes are untouched).
        for (const t of out) {
          notes.push({ i: notes.length, pitch: t.pitch, start: t.start, length: t.length, velocity: t.velocity });
          added++;
        }
      } else {
        targets.forEach(({ i }, k) => {
          const n = notes[i], o = out[k];
          if (n.start !== o.start || n.length !== o.length || n.pitch !== o.pitch || n.velocity !== o.velocity) {
            n.start = o.start; n.length = o.length; n.pitch = o.pitch; n.velocity = o.velocity;
            changed++;
          }
        });
      }
      const winners = mode === "addInterval" ? notes.slice(-added) : targets.map(({ i }) => notes[i]);
      winners.forEach((winner, i) => makeRoomForMockNote(notes, winner, winners.slice(i + 1)));
      reindexNotes(f.clip);
      invalidate();
      return ok(command, { mode, changed, added });
    }

    // ── content browser (read-only directory listing) ────────────────────────
    case "list_directory": {
      const path = str(args.path) || "/Users/you";
      return ok(command, {
        path, parent: path === "/" ? null : path.replace(/\/[^/]+$/, "") || "/", exists: true, error: null,
        roots: [{ name: "Home", path: "/Users/you" }, { name: "Desktop", path: "/Users/you/Desktop" }, { name: "Downloads", path: "/Users/you/Downloads" }],
        entries: [
          { name: "Samples", path: path + "/Samples", isDir: true, size: null },
          { name: "Loops", path: path + "/Loops", isDir: true, size: null },
          { name: "kick.wav", path: path + "/kick.wav", isDir: false, size: 240000 },
          { name: "snare.wav", path: path + "/snare.wav", isDir: false, size: 180000 },
          { name: "vocal_take.wav", path: path + "/vocal_take.wav", isDir: false, size: 4200000 },
          { name: "riff.mid", path: path + "/riff.mid", isDir: false, size: 1200 },
        ],
      });
    }

    // ── rights-cleared type-beat training ────────────────────────────────────
    // Results mirror native (MoshOps.ProjectIo.cpp + TrainerRegistry): import and approve
    // answer with the source summary itself as `data`, and refuse in the same words.
    case "import_training_source": {
      const state = trainingState();
      if (!str(args.sourceUrl) && !str(args.localPath)) return err(command, "missing sourceUrl or localPath");
      const id = str(args.sourceId, `beat-${String(state.sources.length + 1).padStart(3, "0")}`);
      // A re-import replaces the record in the slot it already occupies.
      const existing = state.sources.findIndex((s) => s.source_id === id);
      const src = stampTrainingEligibility({
        index: existing >= 0 ? existing : state.sources.length,
        source_id: id,
        title: str(args.title, "Untitled Type Beat"),
        creator: str(args.creator, "Unknown"),
        source_url: str(args.sourceUrl),
        local_path: str(args.localPath),
        user_claimed_license: str(args.userClaimedLicense, str(args.licenseName, "")),
        license_name: str(args.userClaimedLicense, str(args.licenseName, "")),
        proof_of_rights: str(args.proofOfRights),
        approved_for_training: Boolean(args.approvedForTraining),
        expiration: (typeof args.expiration === "string" && args.expiration) ? String(args.expiration) : null,
        notes: str(args.notes, ""),
      });
      if (existing >= 0) state.sources[existing] = src; else state.sources.push(src);
      invalidate();
      return ok(command, src);
    }
    case "list_training_sources": {
      const state = trainingState();
      return ok(command, { registryPath: state.registryPath, sources: state.sources, sourceCount: state.sources.length });
    }
    case "approve_training_source": {
      const state = trainingState();
      const sourceId = str(args.sourceId);
      if (!sourceId) return err(command, "missing sourceId");
      const src = state.sources.find((s) => s.source_id === sourceId);
      if (!src) return err(command, `source not found: ${sourceId}`);
      src.approved_for_training = Boolean(args.approved ?? true);
      stampTrainingEligibility(src);
      invalidate();
      return ok(command, src);
    }
    case "build_training_corpus": {
      const state = trainingState();
      const eligible = state.sources.filter((s) => s.eligible);
      if (eligible.length === 0) return err(command, "no approved local sources available for training");
      const bundleId = str(args.bundleName, `corpus-${String(eligible.length).padStart(3, "0")}`);
      const bundleHash = `mock-${bundleId}-${eligible.length}`;
      const bundlePath = `/mock/training/corpora/${bundleId}`;
      const sources = eligible.map((s, index) => ({ ...s, index, copied_path: `${bundlePath}/sources/${String(index).padStart(3, "0")}-${s.source_id}.wav`, sha256: `mock-${s.source_id}`, bytes: 123456 }));
      const bundle = { bundleId, bundleHash, bundlePath, manifestPath: `${bundlePath}/corpus.manifest.json`, indexPath: `${bundlePath}/bundle.index.json`, sourceCount: sources.length, sources, skippedSources: state.sources.filter((s) => !eligible.includes(s)).map((s) => ({ source_id: s.source_id, reason: s.blocked_reason ?? "" })) };
      state.activeCorpusHash = bundleHash;
      invalidate();
      return ok(command, bundle);
    }
    case "submit_training_job": {
      const state = trainingState();
      const bundlePath = str(args.corpusBundle);
      if (!bundlePath) return err(command, "missing corpusBundle");
      const jobId = `job-${Math.random().toString(36).slice(2, 8)}`;
      const outputDir = str(args.outputDir, `${bundlePath}/training-output/${jobId}`);
      // Recorded as "queued", as native records a submit. Reads of its status
      // (training_job_status below) move it to running, then ready — until then it
      // is still going, which is what leaves cancel_training_job something to stop.
      const job = {
        jobId,
        status: "queued",
        progress: 0,
        bundlePath,
        outputDir,
        artifactPath: `${outputDir}/adapter.lora.json`,
        manifestPath: `${outputDir}/adapter.manifest.json`,
        error: "",
        result: {
          adapter_id: `adapter-${jobId}`,
          artifact_path: `${outputDir}/adapter.lora.json`,
          manifest_path: `${outputDir}/adapter.manifest.json`,
          bundle_hash: `mock-${bundlePath}`,
          quality: { stub: true },
        },
      };
      state.jobs = [...state.jobs.filter((j) => j.jobId !== jobId), job].slice(-20);
      state.adapters = [
        ...state.adapters.filter((a) => a.adapterId !== `adapter-${jobId}`),
        {
          adapterId: `adapter-${jobId}`,
          bundleHash: `mock-${bundlePath}`,
          bundlePath,
          artifactPath: job.artifactPath,
          manifestPath: job.manifestPath,
          active: false,
          quality: { stub: true },
        },
      ];
      invalidate();
      return ok(command, { jobId, bundlePath, outputDir });
    }
    case "training_job_status": {
      const state = trainingState();
      const job = state.jobs.find((j) => j.jobId === str(args.jobId));
      if (!job) return err(command, "unknown jobId");
      // No trainer here, so each read advances the run one step the service
      // would: queued -> running -> ready. It used to go straight to ready, so no
      // UI built on the mock ever saw a live status (the LoRA Lab treated
      // "queued"/"running" as finished, and nothing here could show it). The
      // first "running" carries no detail: the service's precompute progress
      // (phase "precompute", clips encoded) is not simulated, and a remote
      // trainer reports none anyway. Like native, the read is what updates the
      // recorded job.
      if (job.status === "queued") {
        job.status = "running";
      } else if (job.status === "running") {
        job.status = "ready";
        job.progress = 1;
      }
      return ok(command, job);
    }
    // Mirrors native: the answer is the state the run was IN, and only a run that
    // is still going has anything to stop. A finished run keeps its status, and an
    // id nobody knows is refused rather than recorded as a cancelled job.
    case "cancel_training_job": {
      const state = trainingState();
      const job = state.jobs.find((j) => j.jobId === str(args.jobId));
      if (!job) return err(command, "unknown jobId");
      const live = job.status === "queued" || job.status === "running";
      const answer = { jobId: job.jobId, status: job.status, progress: job.progress, cancelRequested: live };
      if (live) {
        // Natively the status moves once the stop reaches the trainer and the next
        // training_job_status reports it. With no trainer to wind down, it lands now.
        job.status = "cancelled";
        invalidate();
      }
      return ok(command, answer);
    }
    // Import now ENROLLS into the library — the same place the render path reads
    // — instead of copying into a training/adapters dir nothing renders from.
    // Mirrors the real refusals: a stub run's adapter.lora.json is not a
    // safetensors and must not become a rack entry.
    case "import_lora_adapter": {
      const state = trainingState();
      const job = str(args.jobId) ? state.jobs.find((j) => j.jobId === str(args.jobId)) : null;
      const result = (job?.result ?? {}) as { adapter_id?: string };
      const artifactPath = str(args.artifactPath, job?.artifactPath ?? "");
      if (!artifactPath)
        return err(command, "no artifact to import (pass artifactPath, or a jobId whose run has finished)");
      if (!/\.(safetensors|ckpt)$/.test(artifactPath))
        return err(command, `unsupported source extension: ${artifactPath.split("/").pop()} (want .safetensors or .ckpt)`);
      const name = str(args.name, result.adapter_id ?? "imported");
      if (LORAS.some((l) => l.name === name))
        return err(command, `a kept adapter named '${name}' already exists — pick another name`);
      const adapter = {
        name, displayName: name, trigger: str(args.trigger), hint: str(args.hint),
        valid: true, sha12: `im${name}`.slice(0, 12), family: "library",
      };
      LORAS.push(adapter);
      invalidate();
      return ok(command, { name, adapter });
    }

    // MP-001 — multiplayer (mock peer harness). Simulates a 2-peer session where a
    // peer "Bo" holds the 2nd track and has it selected, so the UI shows a peer
    // roster, a locked-by badge, and a remote selection highlight without a relay.
    case "mp_create_session":
    case "mp_join_session": {
      // #42 — deterministic join FAILURE for codes outside the mock's own format, so
      // the inline join-error UI is exercisable without a relay. Divergence note:
      // native fails via relay lookup; the mock fails on format — same result shape.
      if (command === "mp_join_session" && !str(args.code).startsWith("MOCK-ROOM-"))
        return err(command, "no such room: " + str(args.code));
      for (const t of snapshot.tracks) if (!t.logicalId) t.logicalId = "lid-" + t.id;
      const code = command === "mp_create_session" ? "MOCK-ROOM-abcdef0123456789" : str(args.code);
      const locked = snapshot.tracks[1];
      const locks: Record<string, string> = {};
      if (locked?.logicalId) locks[locked.logicalId] = "bo";
      emit("mp_state", {
        active: true,
        roomCode: code,
        selfPeer: "me",
        peers: {
          me: { name: str(args.name) || "You", color: str(args.color) || "#3aa0ff", online: true },
          bo: { name: "Bo", color: "#e0457b", online: true },
        },
        locks,
      });
      if (locked) emit("peer_selection", { peerId: "bo", trackId: locked.id, clipId: locked.clips[0]?.id ?? null });
      emit("peer_presence", { peerId: "bo", position: 5.25, playing: true, recording: false });
      mpActive = true;
      invalidate();   // surface the freshly-stamped logicalIds to the UI snapshot
      return ok(command, { code });
    }
    case "mp_leave_session": {
      mpActive = false;
      emit("mp_state", { active: false, peers: {}, locks: {} });
      return ok(command);
    }
    case "mp_commit_track":
    case "mp_claim_track":
    case "mp_broadcast_selection":
    case "mp_send_signal": // WebRTC handshake passthrough — no loopback peer in the mock
      return ok(command);

    default:
      // Fail-closed (AL-017): only the intentional passthroughs no-op-succeed; any other
      // unmodeled command (crucially, a mutating one) surfaces as an error so the drift is
      // loud instead of a silent fake success.
      return DEFAULT_OK.has(command)
        ? ok(command)
        : err(command, `unhandled command in dev-mock: ${command}`);
  }
}

// Deterministic fake waveform — a couple of decaying sines so clips look alive.
function makePeaks(clip: Clip | null, buckets: number): [number, number][] {
  const seed = clip ? Number(clip.id) : 1;
  const out: [number, number][] = [];
  for (let i = 0; i < buckets; i++) {
    const x = i / buckets;
    const env = Math.exp(-2.2 * ((x * 4) % 1)) * (0.6 + 0.4 * Math.sin(seed + x * 40));
    const a = Math.abs(env) * (0.5 + 0.5 * Math.sin(x * 220 + seed));
    out.push([-a, a]);
  }
  return out;
}

// ── public seam used by bridge.ts ────────────────────────────────────────────

/** FS-B2a — the mirror of MoshOps::txnPreDispatch. Returns a result when dispatch must be
 *  skipped entirely (a refusal, or a replayed recorded result), else null. Fail-closed: a
 *  command is admitted only if it is the manifest's next entry or a declared read. */
function mockTxnPreDispatch(
  name: string,
  args: Record<string, unknown>,
  meta: { transactionId?: unknown; requestId?: unknown; index?: unknown } | undefined,
): CommandResult | null {
  if (name === "batch_begin" || name === "batch_end" || name === "batch_rollback" || name === "batch_status")
    return null;

  const open = mockTxn !== null && (mockTxn.status === "open" || mockTxn.status === "failed");

  if (!meta) {
    if (!open) return null;
    if (MOCK_TXN_READS.has(name)) return null;
    return err(name, `transaction_in_progress: agent transaction ${mockTxn!.id} is open; this change was not applied`);
  }

  const metaId = str(meta.transactionId);
  const requestId = str(meta.requestId);
  const metaIndex = num(meta.index, -1);

  if (!mockTxn || mockTxn.id !== metaId)
    return err(name, `unknown_transaction: no transaction ${metaId} — query batch_status`);

  const entryIndex = mockTxn.entries.findIndex((e) => e.requestId === requestId);
  if (entryIndex < 0)
    return err(name, `manifest_mismatch: requestId ${requestId} is not in transaction ${metaId}'s manifest`);
  const entry = mockTxn.entries[entryIndex];
  const digest = sortedJson({ command: name, args: args ?? {} });

  if (entry.state !== "pending") {
    if (entry.envelopeDigest !== digest)
      return err(name, `request_envelope_conflict: requestId ${requestId} was already used with different content`);
    return { ...(entry.result ?? ok(name)), replayed: true } as CommandResult;
  }
  if (!open)
    return err(name, `unknown_transaction: transaction ${metaId} is ${mockTxn.status}; no further commands may run`);
  if (entryIndex !== mockTxn.nextIndex)
    return err(name, `manifest_mismatch: expected manifest step ${mockTxn.nextIndex}, got step ${entryIndex}`);
  if (metaIndex !== entryIndex)
    return err(name, `manifest_mismatch: envelope declares index ${metaIndex} for manifest step ${entryIndex}`);
  if (entry.command !== name)
    return err(name, `manifest_mismatch: manifest step ${entryIndex} is ${entry.command}`);

  return null;   // admitted
}

/** ?mockFault=analysis-slow: how late detect_clip_analysis answers. */
export const MOCK_ANALYSIS_SLOW_MS = 1500;

export function mockExecute<T = unknown>(command: unknown): Promise<T> {
  const result = mockExecuteSync(command);
  // The clip is resolved (and a refusal answered) at once; only the listening is late.
  if (result.ok && (command as { command?: unknown } | null)?.command === "detect_clip_analysis" && mockFault("analysis-slow")) {
    return new Promise((resolve) => { setTimeout(() => resolve(result as unknown as T), MOCK_ANALYSIS_SLOW_MS); });
  }
  return Promise.resolve(result as unknown as T);
}

function mockExecuteSync(command: unknown): CommandResult {
  const c = command as {
    command: string;
    args?: Record<string, unknown>;
    transaction?: { transactionId?: unknown; requestId?: unknown; index?: unknown };
    _moshProjectEpochPrepared?: unknown;
  };

  // FS-B2a guard, before dispatch — so a refusal mutates nothing, exactly as in the engine.
  const early = mockTxnPreDispatch(c.command, c.args ?? {}, c.transaction);
  if (early) return early;

  const admittedIndex = c.transaction && mockTxn
    ? mockTxn.entries.findIndex((e) => e.requestId === str(c.transaction!.requestId))
    : -1;

  // A panel drag's undo window ends at the next command that is not a read (MoshOps::
  // execute ends it, and closes its step, before any command but the three gesture
  // commands and txnsafe's reads): the drag's next call then opens a new step.
  if (c.command !== "set_plugin_param" && c.command !== "set_plugin_state" && c.command !== "set_master_plugin_param"
      && !MOCK_TXN_READS.has(c.command) && c.command !== "get_snapshot")
    mockGesture = null;

  // Each level of a nested call (apply_agent_patch runs its commands through here) reads
  // its own command's flag, then hands the outer command's back.
  const outerOpenedNoTxn = mockOpenedNoTxn;
  mockOpenedNoTxn = false;
  const res = dispatch(c.command, c.args ?? {});
  const openedNoTxn = mockOpenedNoTxn;
  mockOpenedNoTxn = outerOpenedNoTxn;

  // Mirror of txnPostDispatch: record the outcome against its manifest entry.
  if (admittedIndex >= 0 && mockTxn) {
    const entry = mockTxn.entries[admittedIndex];
    entry.state = res.ok ? "applied" : "failed";
    entry.envelopeDigest = sortedJson({ command: c.command, args: c.args ?? {} });
    entry.result = res;
    mockTxn.nextIndex = admittedIndex + 1;
    mockRevision += 1;
    if (!res.ok) {
      mockTxn.status = "failed";
      mockTxn.failureCode = "command_failed";
    }
  }
  if (!READONLY.has(c.command))
    // CAP-PRJ-005 — stamp AFTER the command ran, like MoshOps::logLine: the line records
    // the undo point the session is at once the command has landed. A command that
    // opened no transaction therefore shares the previous line's stamp, which is the
    // divergence between this log and the undo stack made visible rather than guessed at.
    cmdLog.push({ command: c.command, ok: res.ok, undoable: !NON_UNDOABLE.has(c.command) && !openedNoTxn, ts: Date.now(), txn: mockHistoryTxn() });
  // DAW-parity P5 replay lane: a dev-only FULL trace (args + result ids) on window, so an
  // e2e run can dump the commands its UI gestures emitted and the native lane can replay
  // them through `Mosh --run-script` (scripts/daw-conformance/replay_e2e_log.py rebinds
  // mock ids → engine ids via the resultIds captured here). NOT part of the command
  // contract — get_command_log stays args-free, mirroring native.
  if (typeof window !== "undefined" && !READONLY.has(c.command)) {
    const w = window as unknown as { __moshCmdTrace?: unknown[] };
    if (!w.__moshCmdTrace) w.__moshCmdTrace = [];
    const data = (res as { data?: Record<string, unknown> }).data ?? {};
    const resultIds: Record<string, unknown> = {};
    for (const k of ["trackId", "clipId", "newClipId", "index", "busNumber", "groupId"])
      if (data[k] !== undefined) resultIds[k] = data[k];
    w.__moshCmdTrace.push({ command: c.command, args: c.args ?? {}, ok: res.ok, resultIds });
  }
  if (res.ok && PROJECT_REPLACEMENTS.has(c.command)) {
    // A new Edit has no "where play started" (native emitProjectReplaced resets it too).
    mockInsertMarker = 0; mockViaContinue = false;
    emit("snapshot_invalidated", {
      projectReplaced: true,
      reason: c.command,
      epochManagedByUi: c._moshProjectEpochPrepared === true,
    });
    emitMuteAutomation();
  }
  return res;
}
export function mockSnapshot<T = unknown>(): Promise<T> {
  // CAP-AUT-006 — mirror the native self-heal (ensureTrackMuteGate runs from
  // ensureTrackMeter, so every track that has a meter has a mute gate): fill the mixer
  // strip in for every track, whichever of the mock's many track factories made it.
  for (const t of snapshot.tracks) reconcileSendAutomationPlugins(t);
  // Samplers: each sound's index/mode/address note, which sampler is primary, and
  // track.drumPads are DERIVED on every snapshot, as MoshOps builds them (mock/sampler.ts).
  for (const t of snapshot.tracks) refreshSamplerViews(t);
  // MOSHI-LOOP — snapshot.loop is DERIVED, never stored: rebuilt from the model on every
  // read, exactly as the native snapshot() embeds loopStateVar().
  syncLoopSnapshot();
  stampStartMarker(snapshot.transport);
  return Promise.resolve(clone(snapshot) as unknown as T);
}

// Test-only: re-seed the in-memory backend to a clean state between tests and
// stop the 30 Hz play timer (so a set_transport toggle leaves no open handle).
// This module is dev-mock only — a production `vite build` strips it entirely.
export function __resetMockForTests(): void {
  stopPlayback();
  setMockScaleAsked(null);
  resetMockAiTools();
  resetMockMeters();
  resetImportedPaths();
  // Reset the id counters too, so a fresh test session is fully deterministic —
  // two resets in one process now mint the same ids (mirroring the separate
  // processes the --dump / --replies offline flow runs in). Without this, the
  // seq climbs across resets and cross-call id matching silently breaks.
  clipSeq = 100;
  trackSeq = 10;
  mpActive = false;
  snapshot = seedSnapshot();
  mockProjects.clear();
  recentPaths = seedRecentPaths();
  syncRecents();
  landedLayers.clear();
  mockCorpusLines = 0;
  mockUserTrackPresets = [];
  mockTrackChainDefaults = {};
  mockPluginBlocklist = [];
  mockAgentMemoryGlobal = { preference: [], drum_pattern: [], lyric_framework: [] };
  mockAgentMemoryProject = [];
  mockAgentMemoryTs = 0;
  issueSeq = 0;
  mockIssues = [];
  history.length = 0;
  future.length = 0;
  mockTxnIds = [];            // CAP-PRJ-005 — the mirror follows the stacks it mirrors
  mockNextTxnId = 1;
  inBatch = false;
  mockLegacyBatch = null;
  mockGesture = null;
  mockOpenedNoTxn = false;
  mockTxn = null;          // FS-B2a — a leaked transaction would refuse the next test's mutations
  mockAgentRequests.clear();
  mockRevision = 0;
  cmdLog.length = 0;
  mockLoop = freshLoopModel();
  mockLoopActionSeq = 0;
  mockRecTakes.clear(); mockRecSeq = 0; mockRecRolling = false;
  mockPendingMonitor.clear();   // 2026-09-24 finding c — stale against a session now gone
  mockRemoteReset();
  mockClipTempo.clear();
  mockClipKey.clear();
  mockMicPermission = seedMicPermission();
  Object.assign(mockAudioSel, seedAudioSel());
  mockIntendedOutput = "";
  mockUnpluggedOutputs.clear();
  mockInsertMarker = 0; mockViaContinue = false;
}

// Test-only: inject a synthetic "mosh_event" of the given type/payload straight
// through the mock's listener set, exactly as the native bridge would deliver one.
// Used to cover reducers for events the mock backend doesn't otherwise simulate a
// realistic end-to-end trigger for (e.g. mp_commit_done — the native
// MultiplayerSession::emitCommitDone path has no mock-side upload to fail).
export function __emitMockEvent(type: string, payload?: unknown): void {
  emit(type, payload);
}
