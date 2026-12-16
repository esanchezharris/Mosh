import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../bridge", async () => ({
  ...(await vi.importActual<typeof import("../bridge")>("../bridge")),
  microphonePermissionStatus: vi.fn(),
  requestMicrophonePermission: vi.fn(),
  pickFiles: vi.fn(),
}));

import { microphonePermissionStatus, pickFiles, requestMicrophonePermission } from "../bridge";
import { NO_DROP_TARGET_NOTE, useFileDrop } from "../hooks/useFileDrop";
import { useSettings } from "../settings/store";
import { useStore } from "../store";
import type { AiToolsSnapshot, CommandResult, Plugin, Snapshot, Track } from "../types";
import { __resetMockForTests } from "../bridge.mock";
import { useV3 } from "./shellState";
import { StartChecklist } from "./StartChecklist";
import { RecordingSetup, __resetLaunchForTests } from "./RecordingSetup";
import { PROGRESS_KEY, __resetStartMemoryForTests, useStartMemory } from "./startMemory";
import { __resetBeatSuggestForTests, __setBeatListenForTests, notifyAudioImported, offerToBeatStep } from "./beatSuggestStore";
import { __resetScalePreviewForTests } from "./scalePreview";
import { HEADPHONES_BACK_NOTE, __resetSpeakerGuardForTests, hearOverSpeakersNote, useSpeakerGuardStore } from "./speakerGuard";
import { toggleHearTrack } from "./Arrangement";

// The first-run checklist against an in-test FAKE ENGINE: a plain object whose exec mutates it and
// answers in the native shapes, and whose refresh writes a fresh snapshot into useStore.
// Every assertion reads either the command log or what the checklist renders.

type Call = { command: string; args: Record<string, unknown> };

const CLEAN_FILE = "/presets/track-chain/mosh-clean-lead-v0.json";
const TUNED_FILE = "/presets/track-chain/mosh-tuned-lead-v0.json";
const BEAT_SECONDS = 10.9;

const stage = (presetId: string, type: string, stageNo: number): Plugin => ({
  index: 0, name: type, type, enabled: true, external: false, isInstrument: false, params: [],
  preset: { id: presetId, name: presetId, revision: 1, stage: stageNo },
});
/** As native: Tuned Lead's AutoTune arrives at C Chromatic (loose) until a key is written. */
const tunedTuner = (): Plugin => ({
  ...stage("mosh.tuned-lead", "moshAutoTune", 0),
  params: [{ index: 0, name: "Key", value: 0, display: "C" }, { index: 1, name: "Scale", value: 0, display: "Chromatic" }],
} as Plugin);
const presetStages = (file: string): Plugin[] => file === TUNED_FILE
  ? [tunedTuner(), stage("mosh.tuned-lead", "eq", 1), stage("mosh.tuned-lead", "compressor", 2)]
  : [stage("mosh.clean-lead", "highpass", 0), stage("mosh.clean-lead", "compressor", 1)];

/** One of the singer's own saved presets, as list_presets names it and apply_track_preset
 *  lands it: AutoTune (saved in G# minor) then a reverb, tagged "user.my-vox". */
const OWN_FILE = "/presets-user/track-chain/user.my-vox.json";
const OWN_ID = "user.my-vox";
const G_SHARP = 8 / 11;
const ownStages = (): Plugin[] => [
  { ...stage(OWN_ID, "moshAutoTune", 0), params: [{ index: 0, name: "Key", value: G_SHARP, display: "G#/Ab" }, { index: 1, name: "Scale", value: 1, display: "Minor" }] },
  stage(OWN_ID, "reverb", 1),
].map((p) => ({ ...p, preset: { ...p.preset!, name: "My Vox" } })) as Plugin[];

interface EngineOpts {
  /** The library also holds the singer's own preset, as this role's default (or none). */
  ownPreset?: { defaultFor: string[] };
  output?: string;
  tracks?: Track[];
  blockReason?: string;
  /** snapshot.aiTools, when the test needs a Mac with or without the optional tools. */
  aiTools?: AiToolsSnapshot;
  /** What detect_clip_analysis hears in an imported beat (default: 88 BPM, F minor, sure). */
  analysis?: { bpm?: number; bpmConfidence?: number; key?: { tonic: string; mode: string; confidence: number; margin: number } | null };
  /** Return an error string to refuse a call. */
  refuse?: (call: Call) => string | null;
  /** Return a promise to hold a call (logged at once) until the test settles it. */
  hold?: (call: Call) => Promise<void> | null;
}

interface FakeState {
  tracks: Track[];
  tempo: number;
  metronome: boolean;
  transport: { playing: boolean; recording: boolean; position: number; looping: boolean; loopStart: number; loopEnd: number };
  loop: { engaged: boolean; leadTrackId: string | null; takesTrackId: string | null };
  key: { tonic: string; mode: string } | null;
  blockReason: string;
  phoneConnected: boolean;
}

function makeEngine(opts: EngineOpts = {}) {
  const calls: Call[] = [];
  const state: FakeState = {
    tracks: opts.tracks ?? [],
    tempo: 120,
    metronome: false,
    transport: { playing: false, recording: false, position: 0, looping: false, loopStart: 0, loopEnd: 0 },
    loop: { engaged: false, leadTrackId: null, takesTrackId: null },
    key: null,
    blockReason: opts.blockReason ?? "",
    phoneConnected: false,
  };
  let nextId = 10;
  let nextClip = 1;
  const undo: string[] = [];
  let batch: { saved: boolean } | null = null;
  const save = () => {
    if (batch) { if (batch.saved) return; batch.saved = true; }
    undo.push(JSON.stringify(state));
  };
  const find = (id: unknown) => state.tracks.find((t) => t.id === id);
  const reindex = (t: Track) => (t.plugins ?? []).forEach((p, i) => { p.index = i; });
  const newTrack = (name: string, over: Partial<Track> = {}): Track => ({
    id: String(nextId++), index: state.tracks.length, name, type: "audio", volumeDb: 0, pan: 0,
    mute: false, solo: false, armed: false, monitor: "automatic", clips: [], plugins: [], ...over,
  }) as unknown as Track;
  const ok = (command: string, data?: unknown): CommandResult => ({ ok: true, command, ...(data === undefined ? {} : { data }) });
  const err = (command: string, error: string): CommandResult => ({ ok: false, command, error });

  const handle = (command: string, a: Record<string, unknown>): CommandResult => {
    switch (command) {
      case "new_project": {
        state.tracks = [];
        state.loop = { engaged: false, leadTrackId: null, takesTrackId: null };
        undo.length = 0;
        // The native template: Beat, Lead vocal (Tuned Lead) with its Takes lane already
        // under it (armed, the same chain, the phone remote's pair), Ad-libs (Clean Lead).
        const beat = newTrack("Beat");
        state.tracks.push(beat);
        const vocal = newTrack("Lead vocal", { plugins: presetStages(TUNED_FILE) });
        state.tracks.push(vocal);
        const takes = newTrack("Lead vocal · Takes", { armed: true, plugins: presetStages(TUNED_FILE) });
        state.tracks.push(takes);
        state.loop = { engaged: true, leadTrackId: vocal.id, takesTrackId: takes.id };
        const adlib = newTrack("Ad-libs", { plugins: presetStages(CLEAN_FILE) });
        state.tracks.push(adlib);
        state.tracks.forEach((t) => reindex(t));
        return ok(command, { template: "vocal", backingTrackId: beat.id, vocalTrackId: vocal.id, adlibTrackId: adlib.id,
          beatTrackId: beat.id, leadTrackId: vocal.id, takesTrackId: takes.id });
      }
      case "create_track": {
        save();
        const t = newTrack(String(a.name ?? "Track"));
        state.tracks.push(t);
        return ok(command, { trackId: t.id });
      }
      case "loop_setup": {
        const lead = find(a.trackId);
        if (!lead) return err(command, "track not found");
        // Already paired (the template made it): reuse the lane, as the engine does.
        const paired = state.loop.engaged && state.loop.leadTrackId === lead.id ? find(state.loop.takesTrackId) : null;
        if (paired) {
          paired.armed = true; lead.armed = false;
          return ok(command, { leadTrackId: lead.id, takesTrackId: paired.id, created: false, armed: true });
        }
        save();
        const takes = newTrack(`${lead.name} · Takes`, { armed: true });
        state.tracks.splice(state.tracks.indexOf(lead) + 1, 0, takes);
        state.tracks.forEach((t, i) => { t.index = i; });
        lead.armed = false;
        state.loop = { engaged: true, leadTrackId: lead.id, takesTrackId: takes.id };
        return ok(command, { leadTrackId: lead.id, takesTrackId: takes.id, armed: true });
      }
      case "list_presets":
        return ok(command, { presets: [
          { plugin: "track-chain", name: "mosh-clean-lead-v0", file: CLEAN_FILE, source: "bundled" },
          { plugin: "track-chain", name: "mosh-tuned-lead-v0", file: TUNED_FILE, source: "bundled" },
          ...(opts.ownPreset ? [{ plugin: "track-chain", name: OWN_ID, file: OWN_FILE, source: "user", id: OWN_ID, title: "My Vox", valid: true, defaultFor: opts.ownPreset.defaultFor }] : []),
        ] });
      case "apply_track_preset": {
        const t = find(a.trackId);
        if (!t) return err(command, "no track");
        const own = !!opts.ownPreset && a.file === OWN_FILE;
        if (a.file !== CLEAN_FILE && a.file !== TUNED_FILE && !own) return err(command, "preset file not found");
        save();
        const fresh = own ? ownStages() : presetStages(String(a.file));
        const id = fresh[0]!.preset!.id;
        // As the engine: a track carries one preset, so every tagged stage is replaced.
        const rack = t.plugins ?? [];
        const owned = rack.filter((p) => !!p.preset);
        const at = owned.length > 0 ? rack.indexOf(owned[0]!) : rack.length;
        const kept = rack.filter((p) => !p.preset);
        t.plugins = [...kept.slice(0, at), ...fresh, ...kept.slice(at)];
        reindex(t);
        return ok(command, { trackId: t.id, presetId: id, stages: t.plugins.filter((p) => p.preset?.id === id).map((p) => ({ index: p.index })) });
      }
      case "remove_plugin": {
        const t = find(a.trackId);
        const idx = (t?.plugins ?? []).findIndex((p) => p.index === a.index);
        if (!t || idx < 0) return err(command, "plugin not found");
        save();
        t.plugins!.splice(idx, 1);
        reindex(t);
        return ok(command);
      }
      case "set_plugin_param": {
        const p = find(a.trackId)?.plugins?.find((x) => x.index === a.index);
        if (!p) return err(command, "plugin not found");
        save();
        (p as Plugin & { values?: Record<number, unknown> }).values = { ...(p as { values?: Record<number, unknown> }).values, [Number(a.paramIndex)]: a.value };
        const param = p.params.find((q) => q.index === a.paramIndex);
        if (param) param.value = Number(a.value);
        return ok(command);
      }
      case "set_input_monitor": {
        const t = find(a.trackId);
        if (!t) return err(command, "no track");
        t.monitor = a.mode as Track["monitor"];
        return ok(command, { applied: true });
      }
      case "arm_track": {
        const t = find(a.trackId);
        if (!t) return err(command, "no track");
        t.armed = !!a.armed;
        return ok(command, { applied: true });
      }
      case "import_clip":
      case "import_clip_data": {
        // The native fallback: a trackId that does not resolve lands on the FIRST audio track.
        const t = find(a.trackId) ?? state.tracks.find((x) => x.type === "audio");
        if (!t) return err(command, "no audio track");
        save();
        const name = command === "import_clip" ? String(a.file).split("/").pop()! : String(a.name);
        const start = Number(command === "import_clip" ? a.startSeconds : a.start) || 0;
        const clip = { id: `clip${nextClip++}`, name, type: "wave", start, length: BEAT_SECONDS, offset: 0 };
        t.clips = [...t.clips, clip] as Track["clips"];
        return ok(command, { clipId: clip.id, trackId: t.id });
      }
      // The Beat step listens ONCE, for tempo and key. detect_clip_bpm is deliberately not
      // handled: a checklist that fell back to it would get "unhandled" and propose nothing.
      case "detect_clip_analysis":
        return ok(command, {
          clipId: a.clipId, bpm: 88, bpmConfidence: 0.8,
          key: { tonic: "F", mode: "minor", confidence: 0.8, margin: 0.2 },
          ...opts.analysis,
        });
      case "set_tempo":
        save();
        state.tempo = Number(a.bpm);
        return ok(command, { tempo: state.tempo });
      case "set_transport":
        if (typeof a.loop === "boolean") state.transport.looping = a.loop;
        if (typeof a.loopStart === "number") state.transport.loopStart = a.loopStart;
        if (typeof a.loopEnd === "number") state.transport.loopEnd = a.loopEnd;
        if (a.action === "play") state.transport.playing = true;
        if (a.action === "stop") state.transport.playing = false;
        return ok(command, { playing: state.transport.playing });
      case "set_metronome":
        state.metronome = !!a.enabled;
        return ok(command);
      // "Hear the scale": a transient read of the engine, no undo step (the real one plays it).
      case "preview_scale":
        if (a.action === "stop") return ok(command, { stopped: true });
        return ok(command, { tonic: a.tonic, mode: a.mode, grid: "clip", audible: true, startsAt: 2, endsAt: 7.5, notes: [] });
      case "set_key":
        state.key = { tonic: String(a.tonic), mode: String(a.mode) };
        return ok(command);
      case "remove_clip": {
        const t = state.tracks.find((x) => x.clips.some((c) => c.id === a.clipId));
        if (!t) return err(command, "no clip");
        save();
        t.clips = t.clips.filter((c) => c.id !== a.clipId);
        return ok(command);
      }
      case "batch_begin":
        if (batch) return err(command, "a batch is already open");
        batch = { saved: false };
        return ok(command);
      case "batch_end":
        batch = null;
        return ok(command);
      case "undo": {
        const prev = undo.pop();
        if (!prev) return err(command, "nothing to undo");
        Object.assign(state, JSON.parse(prev) as FakeState);
        return ok(command);
      }
      default:
        return err(command, `fake engine: unhandled ${command}`);
    }
  };

  const snapshot = (): Snapshot => ({
    schemaVersion: 1,
    // As native: A minor until somebody chooses a key, and `explicit` says which it is.
    session: { sampleRate: 48000, tempo: state.tempo, length: 16, editFile: "", metronome: state.metronome,
      key: state.key ? { ...state.key, explicit: true } : { tonic: "A", mode: "minor", explicit: false } },
    tracks: JSON.parse(JSON.stringify(state.tracks)) as Track[],
    transport: { ...state.transport },
    loop: {
      ...state.loop, phase: "idle",
      transport: { recording: false, playing: false, positionSec: 0 },
      listening: { qn: 0, bar: 1, entryQn: 0, leadQn: 0 },
      currentId: null, lastId: null, reviewId: null, auditionedId: null,
      contributions: [], phoneConnected: state.phoneConnected, phoneSeenMs: 0, blockReason: state.blockReason,
    },
    audio: { outputDevice: opts.output ?? "External Headphones", inputDevice: "MacBook Pro Microphone" },
    ...(opts.aiTools ? { aiTools: opts.aiTools } : {}),
  }) as unknown as Snapshot;

  const exec = vi.fn(async (command: string, args: Record<string, unknown> = {}): Promise<CommandResult> => {
    const call = { command, args };
    calls.push(call);
    const held = opts.hold?.(call);
    if (held) await held;
    const refused = opts.refuse?.(call);
    if (refused) return err(command, refused);
    return handle(command, args);
  });
  // As the store's refresh: the snapshot, and the live transport seeded from it.
  const refresh = vi.fn(async () => { const snap = snapshot(); useStore.setState({ snapshot: snap, transport: { ...snap.transport! } }); });
  const byName = (name: string) => state.tracks.find((t) => t.name === name);
  return { state, calls, exec, refresh, snapshot, byName };
}
type Engine = ReturnType<typeof makeEngine>;

// The checklist takes its snapshot as a prop, like AppV3 gives it; the host re-renders on
// every refresh and mounts the app's drop hook and the always-on setup beside it.
function Host() {
  const snap = useStore((s) => s.snapshot);
  useFileDrop();
  return snap ? React.createElement(React.Fragment, null,
    React.createElement(RecordingSetup, { snapshot: snap }),
    React.createElement(StartChecklist, { snapshot: snap })) : null;
}

const initialStore = useStore.getState();

describe("v3 first-run checklist (StartChecklist.tsx) against a fake engine", () => {
  let host: HTMLDivElement;
  let root: Root;
  let engine: Engine;

  const el = <T extends HTMLElement = HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
  const must = <T extends HTMLElement = HTMLElement>(id: string): T => {
    const found = el<T>(id);
    if (!found) throw new Error(`missing [data-testid="${id}"] with item ${el("v3-checklist")?.dataset.current} open`);
    return found;
  };
  const currentItem = () => el("v3-checklist")?.dataset.current;
  const stateOf = (key: string) => must(`v3-check-item-${key}`).dataset.state;
  const settle = async () => {
    for (let i = 0; i < 8; i += 1) {
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    }
  };
  const click = async (id: string) => {
    await act(async () => { must(id).click(); });
    await settle();
  };
  const choose = async (id: string, value: string) => {
    await act(async () => {
      const select = must<HTMLSelectElement>(id);
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
  };
  const commands = (from = 0) => engine.calls.slice(from).map((c) => c.command);
  /** What Use ran: the Voice step it opens next looks its presets up, which is not Use's doing. */
  const useCommands = (from: number) => commands(from).filter((c) => c !== "list_presets");
  const argsOf = (command: string, from = 0) => engine.calls.slice(from).filter((c) => c.command === command).map((c) => c.args);
  const presetIds = (t: Track | undefined) => (t?.plugins ?? []).map((p) => p.preset?.id);

  async function boot(opts: EngineOpts = {}) {
    engine = makeEngine(opts);
    // The listening read goes straight over the bridge in the app; here, to the fake engine.
    __setBeatListenForTests((command, args) => engine.exec(command, args ?? {}));
    useStore.setState({
      snapshot: engine.snapshot(),
      exec: engine.exec as unknown as typeof initialStore.exec,
      refresh: engine.refresh,
      ensurePeaks: vi.fn(),
      refreshRemote: vi.fn(async () => {}),
      startRemotePairing: vi.fn(async () => {
        useStore.setState({ remoteStatus: { pairing: { padUrl: "http://10.0.0.2:8765/pad#token=t", host: "10.0.0.2", expiresAtMs: Date.now() + 300_000 } } as never });
      }),
      remoteStatus: null,
      projectEpoch: 0,
      projectTransitioning: false,
      lastError: null,
      peaks: {},
    });
    await act(async () => { root.render(React.createElement(Host)); });
    await settle();
    return engine;
  }
  const song = () => ({ beat: engine.byName("Beat")!, lead: engine.byName("Lead vocal")!, adlib: engine.byName("Ad-libs")! });
  const phoneArrives = async () => {
    engine.state.phoneConnected = true;
    await act(async () => { await engine.refresh(); });
    await settle();
  };

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.mocked(microphonePermissionStatus).mockReset().mockResolvedValue({ status: "granted" });
    vi.mocked(requestMicrophonePermission).mockReset().mockResolvedValue({ status: "granted" });
    vi.mocked(pickFiles).mockReset().mockResolvedValue({ ok: false, files: [] });
    window.localStorage.removeItem(PROGRESS_KEY);
    __resetStartMemoryForTests();
    __resetBeatSuggestForTests();
    __resetScalePreviewForTests();
    __resetLaunchForTests();
    __resetSpeakerGuardForTests();
    useSettings.getState().reset();
    useV3.setState({ posture: "studio" });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
    useStore.setState(initialStore, true);
    __resetMockForTests();
    vi.restoreAllMocks();
  });

  // ── launch ──────────────────────────────────────────────────────────────────────────
  it("an empty session at launch becomes the recording song, asked for the mic first, and the checklist opens on Beat", async () => {
    vi.mocked(microphonePermissionStatus).mockResolvedValue({ status: "not-determined" });
    await boot();
    expect(vi.mocked(requestMicrophonePermission)).toHaveBeenCalledTimes(1);
    expect(commands().filter((c) => c === "new_project")).toHaveLength(1);
    expect(argsOf("new_project")[0]).toEqual({ template: "vocal" });
    expect(engine.state.tracks.map((t) => t.name)).toEqual(["Beat", "Lead vocal", "Lead vocal · Takes", "Ad-libs"]);
    // The template made the Takes lane itself; the UI adds nothing on top of it.
    expect(commands()).not.toContain("loop_setup");
    expect(engine.byName("Lead vocal · Takes")!.armed).toBe(true);
    expect(song().lead.armed).toBe(false);
    expect(currentItem()).toBe("beat");
    expect(must("v3-check-beat")).toBeTruthy();
    expect(["beat", "voice", "phone"].map(stateOf)).toEqual(["todo", "todo", "todo"]);
    expect(useV3.getState().posture).toBe("studio");
  });

  it("macOS still undecided about the mic: no song is made (the template would freeze on the prompt), and the button retries", async () => {
    vi.mocked(microphonePermissionStatus).mockResolvedValue({ status: "not-determined" });
    vi.mocked(requestMicrophonePermission).mockResolvedValue({ status: "not-determined" });
    await boot();
    expect(commands()).not.toContain("new_project");
    expect(must("v3-check-song-error").textContent).toContain("macOS may ask");
    vi.mocked(microphonePermissionStatus).mockResolvedValue({ status: "granted" });
    await click("v3-check-new-song");
    expect(commands()).toContain("new_project");
    expect(el("v3-check-song")).toBeNull();
  });

  it("a session that already has tracks is never replaced at launch", async () => {
    await boot({ tracks: [{ id: "1", index: 0, name: "My song", type: "audio", clips: [], plugins: [], armed: false, monitor: "automatic" } as unknown as Track] });
    expect(commands()).not.toContain("new_project");
    expect(engine.state.tracks.map((t) => t.name)).toEqual(["My song"]);
  });

  it("with 'Set up a song when Mosh opens' off, launch makes nothing", async () => {
    useSettings.getState().set("startOnLaunch", false);
    await boot();
    expect(commands()).not.toContain("new_project");
    // …and the checklist does not open by itself; the Start button still reaches it.
    expect(el("v3-checklist")).toBeNull();
    await act(async () => { useStartMemory.getState().reopen(); });
    await settle();
    expect(must("v3-check-new-song")).toBeTruthy();
  });

  it("on laptop speakers the new song's Hear myself is turned off, and the checklist says why", async () => {
    await boot({ output: "MacBook Pro Speakers" });
    // On the Takes lane: that is the track holding the mic.
    expect(argsOf("set_input_monitor")).toContainEqual({ trackId: engine.byName("Lead vocal · Takes")!.id, mode: "off" });
    expect(engine.byName("Lead vocal · Takes")!.monitor).toBe("off");
    expect(must("v3-check-note").textContent).toContain("plug in headphones");
  });

  // ── beat ────────────────────────────────────────────────────────────────────────────
  it("Beat: a chosen file lands on the Beat track at bar 1, tempo and key are proposed, ÷2 and ×2 nudge it, and Use writes tempo, tuner key, song key and loop", async () => {
    await boot();
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/my beat.wav"] });
    let from = engine.calls.length;
    await click("v3-check-choose");
    expect(argsOf("import_clip", from)).toEqual([{ file: "/music/my beat.wav", trackId: song().beat.id, startSeconds: 0 }]);
    expect(song().beat.clips).toHaveLength(1);
    expect(song().lead.clips).toHaveLength(0);
    // One listen, and it is a read: nothing between the import and the proposal edits the song.
    expect(argsOf("detect_clip_analysis", from)).toEqual([{ clipId: song().beat.clips[0]!.id }]);
    expect(commands(from)).not.toContain("detect_clip_bpm");
    expect(must("v3-check-tempo-line").textContent).toBe("Suggested: 88 BPM, F minor.");
    expect(must<HTMLSelectElement>("v3-check-beat-key").value).toBe("F");
    expect(must<HTMLSelectElement>("v3-check-beat-scale").value).toBe("Minor");
    await click("v3-check-bpm-half");
    expect(must<HTMLInputElement>("v3-check-bpm").value).toBe("44");
    expect(must("v3-check-bpm-confirm").textContent).toBe("Use 44 BPM, F minor");
    await click("v3-check-bpm-double");
    expect(must<HTMLInputElement>("v3-check-bpm").value).toBe("88");
    // The button names everything it writes.
    expect(must("v3-check-bpm-confirm").textContent).toBe("Use 88 BPM, F minor");
    expect(engine.state.tempo).toBe(120);
    expect(engine.state.key).toBeNull();

    from = engine.calls.length;
    await click("v3-check-bpm-confirm");
    const takesId = engine.byName("Lead vocal · Takes")!.id;
    // Tempo and the tuner on Lead and Takes inside ONE batch (one ⌘Z), then the song's key
    // (a preference), then the loop (machine state).
    expect(useCommands(from)).toEqual([
      "batch_begin", "set_tempo",
      "set_plugin_param", "set_plugin_param", "set_plugin_param", "set_plugin_param",
      "batch_end", "set_key", "set_transport",
    ]);
    expect(argsOf("batch_begin", from)).toEqual([{ name: "Beat tempo and key" }]);
    const params = argsOf("set_plugin_param", from);
    expect(params.map((a) => [a.trackId, a.paramIndex])).toEqual([[song().lead.id, 0], [song().lead.id, 1], [takesId, 0], [takesId, 1]]);
    for (const i of [0, 2]) expect(params[i]!.value).toBeCloseTo(5 / 11, 6);   // F
    for (const i of [1, 3]) expect(params[i]!.value).toBe(1);                  // Minor
    expect(argsOf("set_key", from)).toEqual([{ tonic: "F", mode: "minor" }]);
    expect(engine.state.tempo).toBe(88);
    expect(engine.state.key).toEqual({ tonic: "F", mode: "minor" });
    expect(engine.state.transport.loopEnd).toBeCloseTo(BEAT_SECONDS, 3);
    expect(stateOf("beat")).toBe("done");
    expect(currentItem()).toBe("voice");
    // Back on the Beat step: what the song now holds, and no button left to press.
    await click("v3-check-item-beat");
    expect(must("v3-check-tempo-line").textContent).toBe("Your beat is at 88 BPM. The song's key is F minor.");
    expect(el("v3-check-bpm-confirm")).toBeNull();
  });

  it("Beat: an edited key is what Use writes, and No key writes the tempo alone", async () => {
    await boot();
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/beat.wav"] });
    await click("v3-check-choose");
    await choose("v3-check-beat-key", "G#/Ab");
    await choose("v3-check-beat-scale", "Major");
    expect(must("v3-check-bpm-confirm").textContent).toBe("Use 88 BPM, G#/Ab major");
    await choose("v3-check-beat-scale", "none");
    expect(must("v3-check-bpm-confirm").textContent).toBe("Use 88 BPM");
    expect(must<HTMLSelectElement>("v3-check-beat-key").disabled).toBe(false);   // the key is never locked by the scale
    const from = engine.calls.length;
    await click("v3-check-bpm-confirm");
    expect(useCommands(from)).toEqual(["batch_begin", "set_tempo", "batch_end", "set_transport"]);
    expect(engine.state.key).toBeNull();
    expect(stateOf("beat")).toBe("done");
  });

  it("Beat: the key chosen in the menus reaches the tuner and the song", async () => {
    await boot();
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/beat.wav"] });
    await click("v3-check-choose");
    await choose("v3-check-beat-key", "G#/Ab");
    await choose("v3-check-beat-scale", "Major");
    const from = engine.calls.length;
    await click("v3-check-bpm-confirm");
    const params = argsOf("set_plugin_param", from);
    expect(params).toHaveLength(4);
    for (const i of [0, 2]) expect(params[i]!.value).toBeCloseTo(8 / 11, 6);   // G#/Ab
    for (const i of [1, 3]) expect(params[i]!.value).toBe(0.5);                // Major
    expect(argsOf("set_key", from)).toEqual([{ tonic: "G#", mode: "major" }]);
  });

  it("Beat: no key heard (drums only) proposes the tempo alone and says so", async () => {
    await boot({ analysis: { key: null } });
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/drums.wav"] });
    await click("v3-check-choose");
    expect(must("v3-check-tempo-line").textContent).toBe("Suggested: 88 BPM. Couldn't hear a key.");
    expect(must<HTMLSelectElement>("v3-check-beat-scale").value).toBe("none");
    expect(must("v3-check-bpm-confirm").textContent).toBe("Use 88 BPM");
    const from = engine.calls.length;
    await click("v3-check-bpm-confirm");
    expect(useCommands(from)).toEqual(["batch_begin", "set_tempo", "batch_end", "set_transport"]);
  });

  it("Beat: a key the engine was not sure of is asked, not told, and still pre-selected", async () => {
    await boot({ analysis: { key: { tonic: "D", mode: "major", confidence: 0.4, margin: 0.03 } } });
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/beat.wav"] });
    await click("v3-check-choose");
    expect(must("v3-check-tempo-line").textContent).toBe("Suggested: 88 BPM. Not sure about the key. Sounds like D major?");
    expect(must("v3-check-bpm-confirm").textContent).toBe("Use 88 BPM, D major");
  });

  it("Beat: a key that was nearly a coin toss is asked in the line and still fills both menus, and Use writes it", async () => {
    await boot({ analysis: { key: { tonic: "D", mode: "major", confidence: 0.4, margin: 0.01 } } });
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/beat.wav"] });
    await click("v3-check-choose");
    expect(must("v3-check-tempo-line").textContent).toBe("Suggested: 88 BPM. Not sure about the key. Sounds like D major?");
    expect(must<HTMLSelectElement>("v3-check-beat-scale").value).toBe("Major");
    expect(must<HTMLSelectElement>("v3-check-beat-key").value).toBe("D");
    expect(must("v3-check-bpm-confirm").textContent).toBe("Use 88 BPM, D major");
    const from = engine.calls.length;
    await click("v3-check-bpm-confirm");
    expect(argsOf("set_key", from)).toEqual([{ tonic: "D", mode: "major" }]);
    // Back on Beat: the menus show the key the song now has.
    await click("v3-check-item-beat");
    expect(must("v3-check-tempo-line").textContent).toBe("Your beat is at 88 BPM. The song's key is D major.");
  });

  it("Beat: on No key, picking a key brings the heard key's scale (else Major)", async () => {
    await boot();
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/beat.wav"] });
    await click("v3-check-choose");
    await choose("v3-check-beat-scale", "none");
    await choose("v3-check-beat-key", "C");
    expect(must<HTMLSelectElement>("v3-check-beat-scale").value).toBe("Minor");   // heard F minor
    expect(must("v3-check-bpm-confirm").textContent).toBe("Use 88 BPM, C minor");
  });

  it("Beat: Hear the scale starts the stopped beat at its start and the scale over it; leaving Beat stops both", async () => {
    await boot();
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/beat.wav"] });
    await click("v3-check-choose");
    const hear = () => must<HTMLButtonElement>("v3-check-beat-hear");
    expect(hear().textContent).toBe("▶ Hear the scale");
    await choose("v3-check-beat-scale", "none");
    expect(hear().disabled).toBe(true);
    await choose("v3-check-beat-scale", "Minor");
    let from = engine.calls.length;
    await click("v3-check-beat-hear");
    const clipId = song().beat.clips[0]!.id;
    expect(engine.calls.slice(from).map((c) => [c.command, c.args])).toEqual([
      ["set_transport", { action: "play", position: 0 }],
      ["preview_scale", { action: "start", tonic: "F", mode: "minor", bpm: 88, clipId }],
    ]);
    expect(hear().textContent).toBe("■ Stop");
    // a new key while hearing: the new scale, the transport left alone
    from = engine.calls.length;
    await choose("v3-check-beat-key", "G");
    expect(engine.calls.slice(from).map((c) => [c.command, c.args])).toEqual([
      ["preview_scale", { action: "start", tonic: "G", mode: "minor", bpm: 88, clipId }],
    ]);
    from = engine.calls.length;
    await click("v3-check-item-voice");
    expect(commands(from).filter((c) => c !== "list_presets")).toEqual(["preview_scale", "set_transport"]);
    expect(argsOf("set_transport", from)).toEqual([{ action: "stop" }]);
    expect(engine.state.transport.playing).toBe(false);
    expect(commands()).not.toContain("batch_begin");                 // nothing was written to the song
  });

  it("Beat: a stop from elsewhere (the live transport, no refresh) flips Hear back, and Hear plays the beat again", async () => {
    await boot();
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/beat.wav"] });
    await click("v3-check-choose");
    await click("v3-check-beat-hear");
    expect(must("v3-check-beat-hear").textContent).toBe("■ Stop");
    // The TopBar's ■ or Space: only the "transport" event; the snapshot still says playing.
    engine.state.transport.playing = false;
    await act(async () => { useStore.setState((s) => ({ transport: { ...s.transport, playing: false } })); });
    await settle();
    expect(useStore.getState().snapshot?.transport?.playing).toBe(true);
    expect(must("v3-check-beat-hear").textContent).toBe("▶ Hear the scale");
    const from = engine.calls.length;
    await click("v3-check-beat-hear");
    expect(commands(from)).toEqual(["set_transport", "preview_scale"]);
    expect(argsOf("set_transport", from)[0]).toMatchObject({ action: "play" });
  });

  it("Beat: with the click already looping the beat, Hear the scale sends only preview_scale, and Use stops the scale", async () => {
    await boot();
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/beat.wav"] });
    await click("v3-check-choose");
    await click("v3-check-preview");
    expect(engine.state.transport.playing).toBe(true);
    let from = engine.calls.length;
    await click("v3-check-beat-hear");
    expect(commands(from)).toEqual(["preview_scale"]);
    from = engine.calls.length;
    await click("v3-check-bpm-confirm");
    expect(commands(from)[0]).toBe("preview_scale");
    expect(argsOf("preview_scale", from)).toEqual([{ action: "stop" }]);
  });

  it("Beat: a confirmed beat whose song key was changed elsewhere shows the song key", async () => {
    await boot();
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/beat.wav"] });
    await click("v3-check-choose");
    await click("v3-check-bpm-confirm");
    engine.state.key = { tonic: "A", mode: "major" };
    await act(async () => { await engine.refresh(); });
    await settle();
    await click("v3-check-item-beat");
    expect(must("v3-check-tempo-line").textContent).toBe("Your beat is at 88 BPM. The song's key is A major.");
    expect(must<HTMLSelectElement>("v3-check-beat-key").value).toBe("A");
    expect(must<HTMLSelectElement>("v3-check-beat-scale").value).toBe("Major");
  });

  it("Beat: a beat that could not be listened to at all still takes a typed tempo", async () => {
    await boot({ refuse: (c) => (c.command === "detect_clip_analysis" ? "cannot read the audio file" : null) });
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/beat.wav"] });
    await click("v3-check-choose");
    expect(must("v3-check-tempo-line").textContent).toBe("Couldn't hear the tempo. Type it; it's often in the file name. Couldn't hear a key.");
    expect(must("v3-check-bpm-confirm").textContent).toBe("Use 120 BPM");
  });

  it("Beat: after Hear it with the click the tempo is already its own undo step, so Use holds only the tuner key", async () => {
    await boot();
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/beat.wav"] });
    await click("v3-check-choose");
    let from = engine.calls.length;
    await click("v3-check-preview");
    // The preview's set_tempo is a plain command: no batch around it.
    expect(commands(from)).toEqual(["set_tempo", "set_transport", "set_metronome", "set_transport"]);
    expect(engine.state.tempo).toBe(88);
    from = engine.calls.length;
    await click("v3-check-bpm-confirm");
    const inBatch = commands(from).slice(commands(from).indexOf("batch_begin") + 1, commands(from).indexOf("batch_end"));
    expect(inBatch).toEqual(["set_plugin_param", "set_plugin_param", "set_plugin_param", "set_plugin_param"]);
    expect(commands(from)).not.toContain("set_tempo");
    expect(argsOf("set_key", from)).toEqual([{ tonic: "F", mode: "minor" }]);
    expect(stateOf("beat")).toBe("done");
  });

  it("Beat: with the step open, the sample browser's Import and a dragged row are the beat too", async () => {
    await boot();
    expect(must("v3-checklist").dataset.current).toBe("beat");
    const from = engine.calls.length;
    let taken = false;
    await act(async () => { taken = await offerToBeatStep("/samples/dark loop.wav", "dark loop.wav"); });
    await settle();
    expect(taken).toBe(true);
    // On the Beat track at bar 1, whatever was selected, and listened to once: the inline form.
    expect(argsOf("import_clip", from)).toEqual([{ file: "/samples/dark loop.wav", trackId: song().beat.id, startSeconds: 0 }]);
    expect(song().beat.clips).toHaveLength(1);
    expect(argsOf("detect_clip_analysis", from)).toEqual([{ clipId: song().beat.clips[0]!.id }]);
    expect(must("v3-check-tempo-line").textContent).toBe("Suggested: 88 BPM, F minor.");
    expect(must("v3-check-bpm-confirm").textContent).toBe("Use 88 BPM, F minor");
    // Use settles the step, so the checklist never keeps asking for a beat that is in the song.
    await click("v3-check-bpm-confirm");
    expect(useStartMemory.getState().progress.beat).toBe("done");
    expect(engine.state.tempo).toBe(88);
    // The step is closed now: the next file is nobody's beat, it is an ordinary import.
    expect(must("v3-checklist").dataset.current).not.toBe("beat");
    await act(async () => { taken = await offerToBeatStep("/samples/other.wav", "other.wav"); });
    expect(taken).toBe(false);
    expect(song().beat.clips).toHaveLength(1);
  });

  it("Beat: a file dropped on the checklist is the beat, with no window veil; one dropped outside it is not", async () => {
    await boot();
    if (typeof File.prototype.arrayBuffer !== "function") {
      File.prototype.arrayBuffer = function arrayBuffer(this: File): Promise<ArrayBuffer> {
        return new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(r.result as ArrayBuffer); r.readAsArrayBuffer(this); });
      };
    }
    const drag = (type: string, files: File[]) => {
      const e = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
      Object.defineProperty(e, "dataTransfer", { value: { types: ["Files"], files, dropEffect: "none" } });
      return e;
    };
    const wav = () => new File([new Uint8Array([82, 73, 70, 70])], "my beat.wav", { type: "audio/wav" });
    expect(must("v3-check-drop").querySelector("span")!.textContent).toBe("Drop your beat here");
    // Outside the checklist: the workspace's (this harness mounts no router, so it is refused).
    const outside = document.createElement("div");
    host.appendChild(outside);
    // The card lights only while the drag is over the checklist, where it takes the drop.
    await act(async () => { outside.dispatchEvent(drag("dragenter", [])); outside.dispatchEvent(drag("dragover", [])); });
    expect(must("v3-check-drop").getAttribute("data-armed")).toBeNull();
    await act(async () => { must("v3-checklist").dispatchEvent(drag("dragover", [])); });
    expect(must("v3-check-drop").getAttribute("data-armed")).toBe("true");
    await act(async () => { outside.dispatchEvent(drag("dragover", [])); });
    expect(must("v3-check-drop").getAttribute("data-armed")).toBeNull();
    let from = engine.calls.length;
    await act(async () => { outside.dispatchEvent(drag("drop", [wav()])); });
    await settle();
    expect(commands(from)).toEqual([]);
    expect(useStore.getState().lastError).toBe(NO_DROP_TARGET_NOTE);
    // On the checklist: the beat, on the Beat track at bar 1, listened to.
    from = engine.calls.length;
    await act(async () => { must("v3-checklist").dispatchEvent(drag("drop", [wav()])); });
    await settle();
    expect(argsOf("import_clip_data", from).map((a) => [a.trackId, a.start ?? a.startSeconds ?? 0, a.name])).toEqual([[song().beat.id, 0, "my beat.wav"]]);
    expect(commands(from)).toContain("detect_clip_analysis");
    expect(must("v3-check-tempo-line").textContent).toBe("Suggested: 88 BPM, F minor.");
    outside.remove();
  });

  it("Beat: a file the workspace dropped on the Beat lane while the step is open is listened to as the beat; on another lane it is not", async () => {
    await boot();
    const landOn = async (trackId: string, file: string) => {
      const before = useStore.getState().snapshot;
      const r = await engine.exec("import_clip", { file, trackId, startSeconds: 3 });
      await act(async () => { await engine.refresh(); });
      const data = r.data as { clipId: string; trackId: string };
      await act(async () => { await notifyAudioImported({ clipId: data.clipId, trackId: data.trackId, fileName: file.split("/").pop()!, before }); });
      await settle();
      return data.clipId;
    };
    let from = engine.calls.length;
    await landOn(song().adlib.id, "/music/chop.wav");
    expect(commands(from).filter((c) => c === "detect_clip_analysis")).toEqual([]);
    from = engine.calls.length;
    const clipId = await landOn(song().beat.id, "/music/dropped beat.wav");
    expect(argsOf("detect_clip_analysis", from)).toEqual([{ clipId }]);
    expect(song().beat.clips.find((c) => c.id === clipId)!.start).toBe(3);   // it stays where it was dropped
    expect(must("v3-check-tempo-line").textContent).toBe("Suggested: 88 BPM, F minor.");
    expect(useStartMemory.getState().beat).toMatchObject({ clipId, fileName: "dropped beat.wav" });
  });

  it("Beat: a second beat replaces the first instead of stacking on it", async () => {
    await boot();
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/one.wav"] });
    await click("v3-check-choose");
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/two.wav"] });
    await click("v3-check-choose");
    expect(song().beat.clips.map((c) => c.name)).toEqual(["two.wav"]);
  });

  it("Beat: ⌘Z of the tempo brings the item back to To do", async () => {
    await boot();
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/beat.wav"] });
    await click("v3-check-choose");
    await click("v3-check-bpm-confirm");
    expect(stateOf("beat")).toBe("done");
    engine.state.tempo = 120;
    await act(async () => { await engine.refresh(); });
    await settle();
    expect(stateOf("beat")).toBe("todo");
  });

  it("each item can be skipped, and skipping all three shows You're set", async () => {
    await boot();
    await click("v3-check-skip-beat");
    expect(stateOf("beat")).toBe("skipped");
    expect(currentItem()).toBe("voice");
    await click("v3-check-skip-voice");
    expect(currentItem()).toBe("phone");
    await click("v3-check-skip-phone");
    expect(["beat", "voice", "phone"].map(stateOf)).toEqual(["skipped", "skipped", "skipped"]);
    expect(must("v3-check-set")).toBeTruthy();
    await click("v3-check-close");
    expect(el("v3-checklist")).toBeNull();
  });

  // ── voice ───────────────────────────────────────────────────────────────────────────
  it("Voice: the template's Lead is tuned and armed, so the check passes on headphones and Sounds right marks it done", async () => {
    await boot();
    await click("v3-check-item-voice");
    expect(must("v3-check-tuned").getAttribute("aria-checked")).toBe("true");
    expect(must("v3-check-voice-say").textContent).toContain("tuned");
    expect(must("v3-check-mic").textContent).toContain("MacBook Pro Microphone");
    expect(must("v3-check-monitor").textContent).toContain("On");
    expect(must<HTMLButtonElement>("v3-check-voice-ok").disabled).toBe(false);
    await click("v3-check-voice-ok");
    expect(stateOf("voice")).toBe("done");
  });

  it("Voice: a denied microphone blocks Sounds right with the fix, and Skip still works", async () => {
    vi.mocked(microphonePermissionStatus).mockResolvedValue({ status: "denied" });
    await boot();
    await click("v3-check-item-voice");
    expect(must("v3-check-mic").textContent).toContain("isn't allowed");
    expect(must<HTMLButtonElement>("v3-check-voice-ok").disabled).toBe(true);
    expect(must("v3-check-voice-ok").textContent).toBe("Fix the microphone first");
    await click("v3-check-skip-voice");
    expect(stateOf("voice")).toBe("skipped");
  });

  it("Voice: Clean Lead replaces Tuned Lead on the Lead and its Takes lane, as one batch", async () => {
    await boot();
    await click("v3-check-item-voice");
    const from = engine.calls.length;
    await click("v3-check-clean");
    expect(commands(from).filter((c) => c !== "list_presets")).toEqual([
      "batch_begin",
      "remove_plugin", "remove_plugin", "remove_plugin", "apply_track_preset",   // the Lead
      "remove_plugin", "remove_plugin", "remove_plugin", "apply_track_preset",   // its Takes lane: what you hear live
      "batch_end",
    ]);
    expect(presetIds(song().lead)).toEqual(["mosh.clean-lead", "mosh.clean-lead"]);
    expect(presetIds(engine.byName("Lead vocal · Takes")!)).toEqual(["mosh.clean-lead", "mosh.clean-lead"]);
    // Ad-libs keeps its own chain: the voice check is about the Lead.
    expect(presetIds(song().adlib)).toEqual(["mosh.clean-lead", "mosh.clean-lead"]);
    expect(must("v3-check-voice-say").textContent).not.toContain("tuned");
  });

  it("Voice: Tuned Lead takes the song's key on the Lead and its Takes lane in one batch, with no set_key; the line says it came from the beat", async () => {
    await boot();
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/beat.wav"] });
    await click("v3-check-choose");
    await click("v3-check-bpm-confirm");                             // F minor is the song's key now
    expect(currentItem()).toBe("voice");
    expect(el("v3-check-key-root")).toBeNull();                      // no key picker on the Voice step
    expect(must("v3-check-voice-key").textContent).toBe("Tuned to F minor, from your beat.");
    expect(el("v3-check-voice-key-beat")).toBeNull();
    await click("v3-check-clean");
    expect(el("v3-check-voice-key")).toBeNull();                     // Clean Lead has no tuner to describe
    const from = engine.calls.length;
    await click("v3-check-tuned");
    const takesId = engine.byName("Lead vocal · Takes")!.id;
    const params = argsOf("set_plugin_param", from);
    expect(params.map((a) => [a.trackId, a.paramIndex])).toEqual([[song().lead.id, 0], [song().lead.id, 1], [takesId, 0], [takesId, 1]]);
    for (const i of [0, 2]) expect(params[i]!.value).toBeCloseTo(5 / 11, 6);
    for (const i of [1, 3]) expect(params[i]!.value).toBe(1);
    expect(commands(from).filter((c) => c === "batch_begin" || c === "batch_end")).toEqual(["batch_begin", "batch_end"]);
    expect(commands(from)).not.toContain("set_key");
    expect(commands(from).at(-1)).toBe("batch_end");
    expect(presetIds(song().lead)).toEqual(["mosh.tuned-lead", "mosh.tuned-lead", "mosh.tuned-lead"]);
    expect(must("v3-check-voice-key").textContent).toBe("Tuned to F minor, from your beat.");
  });

  it("Voice: with no key yet Tuned Lead stays loose, and the line sends the singer to the Beat step", async () => {
    await boot();
    await click("v3-check-item-voice");
    // No beat yet: the Beat item has no key menus without one, so the line asks for the beat.
    expect(must("v3-check-voice-key").textContent).toBe("No key yet, so the tuning stays loose. Add a beat to set it.Add your beat");
    await click("v3-check-clean");
    const from = engine.calls.length;
    await click("v3-check-tuned");
    expect(argsOf("set_plugin_param", from)).toEqual([]);           // C Chromatic: nothing to write
    expect(commands(from)).not.toContain("set_key");
    await click("v3-check-voice-key-beat");
    expect(currentItem()).toBe("beat");
    expect(el("v3-check-choose")).not.toBeNull();                    // what the Beat item offers with no beat
    expect(el("v3-check-beat-key")).toBeNull();
  });

  it("Voice: with a beat but no key (a drums-only beat), the line sends the singer to the Beat item's key menus", async () => {
    await boot();
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/beat.wav"] });
    await click("v3-check-choose");
    await choose("v3-check-beat-scale", "none");
    await click("v3-check-item-voice");
    expect(must("v3-check-voice-key").textContent).toBe("No key yet, so the tuning stays loose. Set it under Beat.Set the key");
    await click("v3-check-voice-key-beat");
    expect(currentItem()).toBe("beat");
    expect(el("v3-check-beat-key")).not.toBeNull();
  });

  // ── the singer's own preset on the voice ────────────────────────────────────────────
  /** Put the singer's own preset on the Lead (and, by default, on its Takes lane), as the
   *  recording template does when it is this Mac's Lead default. */
  const wearOwnPreset = async (lanes: string[] = ["Lead vocal", "Lead vocal · Takes"]) => {
    for (const name of lanes) {
      const t = engine.byName(name)!;
      t.plugins = ownStages();
      t.plugins.forEach((p, i) => { p.index = i; });
    }
    await act(async () => { await engine.refresh(); });
    await settle();
  };

  it("Voice: the singer's own default on Lead and Takes is the selected sound, and Sounds right is live", async () => {
    await boot({ ownPreset: { defaultFor: ["lead"] } });
    await wearOwnPreset();
    await click("v3-check-item-voice");
    const own = must("v3-check-custom");
    expect(own.getAttribute("aria-checked")).toBe("true");
    expect(own.dataset.presetId).toBe(OWN_ID);
    expect(own.querySelector("b")!.textContent).toBe("Your default: My Vox");
    expect(must("v3-check-tuned").getAttribute("aria-checked")).toBe("false");
    expect(must("v3-check-clean").getAttribute("aria-checked")).toBe("false");
    expect(el("v3-check-fix-chain")).toBeNull();
    expect(must("v3-check-voice-say").textContent).toContain("tuned");     // it carries AutoTune
    expect(must<HTMLButtonElement>("v3-check-voice-ok").disabled).toBe(false);
    await click("v3-check-voice-ok");
    expect(stateOf("voice")).toBe("done");
  });

  it("Voice: a preset of the singer's own that is not the default reads 'Your preset'", async () => {
    await boot({ ownPreset: { defaultFor: [] } });
    await wearOwnPreset();
    await click("v3-check-item-voice");
    expect(must("v3-check-custom").querySelector("b")!.textContent).toBe("Your preset: My Vox");
  });

  it("Voice: with the Mosh chains on the voice there is no 'your preset' row and no key picker", async () => {
    await boot({ ownPreset: { defaultFor: ["lead"] } });
    await click("v3-check-item-voice");
    expect(el("v3-check-custom")).toBeNull();
    expect(el("v3-check-key")).toBeNull();
    expect(el("v3-check-key-root")).toBeNull();
  });

  it("Voice: the singer's own AutoTune reads its saved key, read-only, and the button goes to Beat to change it", async () => {
    await boot({ ownPreset: { defaultFor: ["lead"] } });
    await wearOwnPreset();
    await click("v3-check-item-voice");
    expect(el("v3-check-key-root")).toBeNull();
    expect(must("v3-check-voice-key").textContent).toBe("Tuned to G#/Ab minor.Add your beat");   // no beat yet
    const from = engine.calls.length;
    await click("v3-check-voice-key-beat");
    expect(currentItem()).toBe("beat");
    expect(commands(from).filter((c) => c !== "list_presets")).toEqual([]);   // reading the key writes nothing
    expect(presetIds(song().lead)).toEqual([OWN_ID, OWN_ID]);
  });

  it("Voice: a preset of the singer's own with no AutoTune shows no key controls and does not say 'tuned'", async () => {
    await boot({ ownPreset: { defaultFor: ["lead"] } });
    for (const name of ["Lead vocal", "Lead vocal · Takes"]) engine.byName(name)!.plugins = ownStages().slice(1);
    await act(async () => { await engine.refresh(); });
    await settle();
    await click("v3-check-item-voice");
    expect(must("v3-check-custom").getAttribute("aria-checked")).toBe("true");
    expect(el("v3-check-voice-key")).toBeNull();
    expect(must("v3-check-voice-say").textContent).not.toContain("tuned");
    expect(must<HTMLButtonElement>("v3-check-voice-ok").disabled).toBe(false);
  });

  it("Voice: the singer's own preset on the Lead only blocks Sounds right, and Fix it puts the same preset on the Takes lane", async () => {
    await boot({ ownPreset: { defaultFor: [] } });
    await wearOwnPreset(["Lead vocal"]);
    await click("v3-check-item-voice");
    expect(must<HTMLButtonElement>("v3-check-voice-ok").disabled).toBe(true);
    expect(must("v3-check-voice-ok").textContent).toBe("Finish your voice");
    const from = engine.calls.length;
    await act(async () => { must("v3-check-fix-chain").querySelector("button")!.click(); });
    await settle();
    const takes = engine.byName("Lead vocal · Takes")!;
    // Re-specified 2026-12-03: the Lead carries AutoTune, so the apply sits in one batch with
    // any Key/Scale write that follows (one undo step). Same key already: no write follows.
    expect(commands(from).filter((c) => c !== "list_presets")).toEqual(["batch_begin", "apply_track_preset", "batch_end"]);
    expect(argsOf("apply_track_preset", from)).toEqual([{ trackId: takes.id, file: OWN_FILE }]);
    expect(presetIds(takes)).toEqual([OWN_ID, OWN_ID]);
    expect(presetIds(song().lead)).toEqual([OWN_ID, OWN_ID]);                    // the Lead was not touched
    expect(el("v3-check-fix-chain")).toBeNull();
    expect(must<HTMLButtonElement>("v3-check-voice-ok").disabled).toBe(false);
  });

  it("Voice: Clean Lead still switches away from the singer's own preset, on the Lead and its Takes lane", async () => {
    await boot({ ownPreset: { defaultFor: ["lead"] } });
    await wearOwnPreset();
    await click("v3-check-item-voice");
    await click("v3-check-clean");
    expect(presetIds(song().lead)).toEqual(["mosh.clean-lead", "mosh.clean-lead"]);
    expect(presetIds(engine.byName("Lead vocal · Takes")!)).toEqual(["mosh.clean-lead", "mosh.clean-lead"]);
    expect(el("v3-check-custom")).toBeNull();
    expect(must("v3-check-clean").getAttribute("aria-checked")).toBe("true");
    expect(el("v3-check-voice-key")).toBeNull();
  });

  it("Voice: the singer's own AutoTune switched to Tuned Lead keeps its key when the song has none", async () => {
    await boot({ ownPreset: { defaultFor: ["lead"] } });
    await wearOwnPreset();
    await click("v3-check-item-voice");
    const from = engine.calls.length;
    await click("v3-check-tuned");
    const params = argsOf("set_plugin_param", from);
    expect(params).toHaveLength(4);
    for (const i of [0, 2]) expect(params[i]!.value).toBeCloseTo(8 / 11, 6);    // G#/Ab, what the tuner held
    for (const i of [1, 3]) expect(params[i]!.value).toBe(1);
    expect(commands(from)).not.toContain("set_key");
  });

  it("Voice: Hear myself on laptop speakers is the rapper's call, and the guard then stands down", async () => {
    await boot({ output: "MacBook Pro Speakers" });
    await click("v3-check-item-voice");
    expect(must("v3-check-headphones").textContent).toContain("MacBook Pro Speakers");
    expect(must("v3-check-monitor").textContent).toContain("Off");
    await click("v3-check-monitor");
    expect(song().lead.monitor).toBe("automatic");
    await settle();
    expect(song().lead.monitor).toBe("automatic");   // not turned back off
  });

  // ── the speaker guard (speakerGuard.ts), through the checklist and the HEAR switch ─────
  const takes = () => engine.byName("Lead vocal · Takes")!;
  const plug = async (opts: EngineOpts, output: string) => {
    opts.output = output;
    await act(async () => { await engine.refresh(); });
    await settle();
  };

  it("headphones plugged in after a song opened on speakers turn Hear myself back on, and the checklist says so", async () => {
    const opts: EngineOpts = { output: "MacBook Pro Speakers" };
    await boot(opts);
    expect(takes().monitor).toBe("off");
    const from = engine.calls.length;
    await plug(opts, "External Headphones");
    expect(argsOf("set_input_monitor", from)).toEqual([{ trackId: takes().id, mode: "automatic" }]);
    expect(takes().monitor).toBe("automatic");
    expect(must("v3-check-note").textContent).toBe(HEADPHONES_BACK_NOTE);
  });

  it("'Headphones are back' leaves the checklist on its own; a note that asks for something stays", async () => {
    const opts: EngineOpts = { output: "MacBook Pro Speakers" };
    await boot(opts);
    await plug(opts, "External Headphones");
    const note = () => host.querySelector('[data-testid="v3-check-note"]')?.textContent ?? null;
    expect(note()).toBe(HEADPHONES_BACK_NOTE);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const say = (text: string) => act(() => useSpeakerGuardStore.setState((s) => ({ note: text, noteSeq: s.noteSeq + 1 })));
      say(HEADPHONES_BACK_NOTE);                        // said again: a fresh six seconds
      act(() => { vi.advanceTimersByTime(5999); });
      expect(note()).toBe(HEADPHONES_BACK_NOTE);
      act(() => { vi.advanceTimersByTime(1); });
      expect(note()).toBeNull();
      say(HEADPHONES_BACK_NOTE);
      act(() => { vi.advanceTimersByTime(3000); });
      act(() => useStartMemory.getState().setNote("The preset was not added."));
      act(() => { vi.advanceTimersByTime(60_000); });
      expect(note()).toBe("The preset was not added.");
    } finally { vi.useRealTimers(); }
  });

  it("headphones pulled out mid-song turn Hear myself off, with a note that starts 'Hear myself is off'", async () => {
    const opts: EngineOpts = {};
    await boot(opts);
    expect(takes().monitor).toBe("automatic");
    const from = engine.calls.length;
    await plug(opts, "MacBook Pro Speakers");
    expect(argsOf("set_input_monitor", from)).toEqual([{ trackId: takes().id, mode: "off" }]);
    expect(must("v3-check-note").textContent).toMatch(/^Hear myself is off: sound is playing through MacBook Pro Speakers/);
    // …and back in: on again, once.
    await plug(opts, "External Headphones");
    expect(argsOf("set_input_monitor", from)).toEqual([
      { trackId: takes().id, mode: "off" }, { trackId: takes().id, mode: "automatic" },
    ]);
  });

  it("a Hear myself the rapper turned off by hand is not turned back on by the headphones", async () => {
    const opts: EngineOpts = { output: "MacBook Pro Speakers" };
    await boot(opts);
    await click("v3-check-item-voice");
    await click("v3-check-monitor");                 // over speakers: the first click only warns
    expect(takes().monitor).toBe("off");
    await click("v3-check-monitor");                 // the second turns it on: their call
    expect(takes().monitor).toBe("automatic");
    await click("v3-check-monitor");                 // and off again
    expect(takes().monitor).toBe("off");
    const from = engine.calls.length;
    await plug(opts, "External Headphones");
    expect(argsOf("set_input_monitor", from)).toEqual([]);
    expect(takes().monitor).toBe("off");
  });

  it("Hear myself turned on over HEADPHONES is no override: the next unplug still mutes (checklist button)", async () => {
    const opts: EngineOpts = {};
    await boot(opts);
    await click("v3-check-item-voice");
    await click("v3-check-monitor");                 // off
    await click("v3-check-monitor");                 // on again, on headphones
    expect(takes().monitor).toBe("automatic");
    await plug(opts, "MacBook Pro Speakers");
    expect(takes().monitor).toBe("off");
  });

  it("the track header's HEAR switch on headphones is no override either (it used to disable the guard for good)", async () => {
    const opts: EngineOpts = {};
    await boot(opts);
    await act(async () => { await toggleHearTrack({ id: takes().id, monitor: "automatic" }); });
    await settle();
    await act(async () => { await toggleHearTrack({ id: takes().id, monitor: "off" }); });
    await settle();
    expect(takes().monitor).toBe("automatic");
    await plug(opts, "MacBook Pro Speakers");
    expect(takes().monitor).toBe("off");
  });

  it("the HEAR switch turned on over speakers (two clicks) stands the guard down, and the next unplug re-arms it", async () => {
    const opts: EngineOpts = { output: "MacBook Pro Speakers" };
    await boot(opts);
    const from = engine.calls.length;
    await act(async () => { await toggleHearTrack({ id: takes().id, monitor: "off" }); });
    await settle();
    // Friends round 2: the first click over speakers sends nothing and says why.
    expect(argsOf("set_input_monitor", from)).toEqual([]);
    expect(takes().monitor).toBe("off");
    expect(useStore.getState().lastError).toBe(hearOverSpeakersNote("MacBook Pro Speakers"));
    await act(async () => { await toggleHearTrack({ id: takes().id, monitor: "off" }); });
    await settle();
    expect(takes().monitor).toBe("automatic");       // left on: the singer chose it
    await plug(opts, "External Headphones");
    expect(takes().monitor).toBe("automatic");
    await plug(opts, "MacBook Pro Speakers");
    expect(takes().monitor).toBe("off");
  });

  // ── phone ───────────────────────────────────────────────────────────────────────────
  it("Phone: Show the code finds the pair the song started with: no second Takes lane, no chain added twice", async () => {
    await boot();
    await click("v3-check-item-phone");
    const from = engine.calls.length;
    await click("v3-check-show-code");
    const takes = engine.byName("Lead vocal · Takes")!;
    expect(argsOf("loop_setup", from)).toEqual([]);
    expect(argsOf("apply_track_preset", from)).toEqual([]);
    expect(engine.state.tracks.filter((t) => t.name.endsWith("· Takes"))).toHaveLength(1);
    expect(presetIds(takes)).toEqual(["mosh.tuned-lead", "mosh.tuned-lead", "mosh.tuned-lead"]);
    expect(engine.state.loop).toMatchObject({ engaged: true, leadTrackId: song().lead.id, takesTrackId: takes.id });
    expect(vi.mocked(useStore.getState().startRemotePairing)).toHaveBeenCalledTimes(1);
    expect(must("v3-check-qr")).toBeTruthy();
    // No Booth, before or after the phone arrives.
    await phoneArrives();
    expect(useV3.getState().posture).toBe("studio");
    expect(must("v3-check-phone-target").textContent).toContain("Lead vocal");
    expect(must("v3-check-phone-live").textContent).toContain("ready");
    expect(stateOf("phone")).toBe("done");
  });

  it("Phone: with the remote already on the Lead, Show the code does not set it up twice", async () => {
    await boot();
    await click("v3-check-item-phone");
    await click("v3-check-show-code");
    const from = engine.calls.length;
    await click("v3-check-new-code");
    expect(commands(from)).not.toContain("loop_setup");
    expect(commands(from)).not.toContain("apply_track_preset");
  });

  it("a phone that is already paired when a new song opens finds the remote on the new Lead vocal, with nothing added", async () => {
    await boot();
    engine.state.phoneConnected = true;
    const from = engine.calls.length;
    await act(async () => { await engine.refresh(); });
    await settle();
    expect(argsOf("loop_setup", from)).toEqual([]);
    expect(engine.state.tracks.map((t) => t.name)).toEqual(["Beat", "Lead vocal", "Lead vocal · Takes", "Ad-libs"]);
    expect(engine.state.loop).toMatchObject({ engaged: true, leadTrackId: song().lead.id, takesTrackId: engine.byName("Lead vocal · Takes")!.id });
    expect(presetIds(engine.byName("Lead vocal · Takes"))).toEqual(["mosh.tuned-lead", "mosh.tuned-lead", "mosh.tuned-lead"]);
  });

  // ── remembering ─────────────────────────────────────────────────────────────────────
  it("the × dismisses it for good, and reopening brings it back with what was done", async () => {
    await boot();
    await click("v3-check-skip-beat");
    await click("v3-check-dismiss");
    expect(el("v3-checklist")).toBeNull();
    expect(JSON.parse(window.localStorage.getItem(PROGRESS_KEY)!)).toMatchObject({ beat: "skipped", dismissed: true });
    // A relaunch: the stored record keeps it closed.
    await act(async () => { __resetStartMemoryForTests(); });
    expect(useStartMemory.getState().open).toBe(false);
    await act(async () => { useStartMemory.getState().reopen(); });
    await settle();
    expect(stateOf("beat")).toBe("skipped");
    expect(JSON.parse(window.localStorage.getItem(PROGRESS_KEY)!)).toMatchObject({ dismissed: false });
  });

  it("uses plain words: nothing on the checklist says posture, lane, Booth or Moshi", async () => {
    await boot();
    for (const key of ["beat", "voice", "phone"]) {
      await click(`v3-check-item-${key}`);
      if (currentItem() !== key) await click(`v3-check-item-${key}`);
      expect(must("v3-checklist").textContent).not.toMatch(/posture|\blane\b|booth|moshi/i);
    }
  });
});
