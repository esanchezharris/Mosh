// The Start page's backend, in the dev/e2e mock: the fresh-install seed, the ?mockFault
// knobs, the vocal template, loop_setup's arming, the two bundled track-chain presets, the
// fixture beat and fresh pairing tokens. URL knobs are read once at module load, so each
// knob test re-imports the module under its own location.search (the portfolio test's
// pattern).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetMockForTests, mockExecute, mockSnapshot, mockRemoteStartPairing, mockPickFiles,
  mockMicrophonePermissionStatus, mockRequestMicrophonePermission, mockOnEvent } from "./bridge.mock";
import type { CommandResult, Plugin, Snapshot } from "./types";
import { setupVocalLoop, type VocalSetupIO } from "./v3/vocalSetup";
import { voicePresetOf } from "./v3/startFlow";

type MockModule = typeof import("./bridge.mock");

const run = (command: string, args: Record<string, unknown> = {}) => mockExecute<CommandResult>({ command, args });
const snap = () => mockSnapshot<Snapshot>();
const CLEAN = "/presets/track-chain/mosh-clean-lead-v0.json";
const TUNED = "/presets/track-chain/mosh-tuned-lead-v0.json";
const DENIED = "Microphone access is off for Mosh. Enable it in System Settings > Privacy & Security > Microphone, then arm the track again.";
const RESTRICTED = "Microphone access is not available on this Mac.";
const TIMEOUT = "The microphone permission request did not finish. Playback remains available; arm the track again to retry.";

/** The mock module as a page loaded with `search` would see it. */
async function withSearch(search: string): Promise<MockModule> {
  vi.resetModules();
  window.history.replaceState({}, "", `/${search}`);
  const mod = await import("./bridge.mock");
  mod.__resetMockForTests();
  return mod;
}
const runIn = (mod: MockModule, command: string, args: Record<string, unknown> = {}) =>
  mod.mockExecute<CommandResult>({ command, args });

async function rack(trackId: string): Promise<Plugin[]> {
  return (await snap()).tracks.find((t) => t.id === trackId)!.plugins ?? [];
}

describe("URL knobs (module re-imported per location)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
    window.history.replaceState({}, "", "/");
  });

  it("?mockSeed=fresh is a first launch: no tracks, 120 BPM, no loop, empty Recent, headphones", async () => {
    const mod = await withSearch("?mockSeed=fresh");
    const s = await mod.mockSnapshot<Snapshot>();
    expect(s.tracks).toEqual([]);
    expect(s.session.tempo).toBe(120);
    expect(s.session.recentProjects).toEqual([]);
    expect(s.session.editFile).toBe("");
    expect(s.loop).toMatchObject({ engaged: false, phase: "setup_required", contributions: [] });
    expect(s.transport.looping).toBe(false);
    const devices = (await runIn(mod, "list_audio_devices")).data as { current: { outputDevice: string; inputDevice: string } };
    expect(devices.current.outputDevice).toBe("External Headphones");
    expect(devices.current.inputDevice).toBe("MacBook Pro Microphone");
    // not asked yet; asking grants
    expect(mod.mockMicrophonePermissionStatus()).toEqual({ status: "not-determined" });
    expect(mod.mockRequestMicrophonePermission()).toEqual({ status: "granted" });
    expect(mod.mockMicrophonePermissionStatus()).toEqual({ status: "granted" });
  });

  it("?mockFault=speakers keeps the speakers even under the fresh seed", async () => {
    const mod = await withSearch("?mockSeed=fresh&mockFault=speakers");
    const devices = (await runIn(mod, "list_audio_devices")).data as { current: { outputDevice: string } };
    expect(devices.current.outputDevice).toBe("MacBook Pro Speakers");
  });

  it("the default seed keeps its speakers and a granted mic", async () => {
    const mod = await withSearch("");
    const devices = (await runIn(mod, "list_audio_devices")).data as { current: { outputDevice: string } };
    expect(devices.current.outputDevice).toBe("MacBook Pro Speakers");
    expect(mod.mockMicrophonePermissionStatus()).toEqual({ status: "granted" });
    expect((await mod.mockSnapshot<Snapshot>()).tracks).toHaveLength(3);
  });

  for (const [fault, status, error] of [
    ["mic-denied", "denied", DENIED],
    ["mic-restricted", "restricted", RESTRICTED],
    ["mic-timeout", "timed-out", TIMEOUT],
  ] as const) {
    it(`?mockFault=${fault}: the permission reads ${status} and every arm is refused with the engine's string`, async () => {
      const mod = await withSearch(`?mockFault=${fault}`);
      expect(mod.mockMicrophonePermissionStatus()).toEqual({ status, error });
      expect(mod.mockRequestMicrophonePermission()).toEqual({ status, error });
      const trackId = (await mod.mockSnapshot<Snapshot>()).tracks[2]!.id;
      const armed = await runIn(mod, "arm_track", { trackId, armed: true });
      expect(armed).toMatchObject({ ok: false, error });
      expect((await runIn(mod, "arm_track", { trackId, armed: false })).ok).toBe(true);   // disarming is fine
      // the vocal template and loop_setup arm through the same rule
      const tpl = (await runIn(mod, "new_project", { template: "vocal" })).data as { vocalTrackId: string };
      expect((await mod.mockSnapshot<Snapshot>()).tracks.find((t) => t.id === tpl.vocalTrackId)!.armed).toBeFalsy();
      const setup = await runIn(mod, "loop_setup", { trackId: tpl.vocalTrackId });
      expect(setup.ok).toBe(true);
      const d = setup.data as { takesTrackId: string; armed: boolean };
      expect(d.armed).toBe(false);
      expect((await mod.mockSnapshot<Snapshot>()).tracks.find((t) => t.id === d.takesTrackId)!.armed).toBeFalsy();
    });
  }

  it("?mockNoInput=1 leaves loop_setup's Takes unarmed and says so", async () => {
    const mod = await withSearch("?mockNoInput=1");
    const lead = (await mod.mockSnapshot<Snapshot>()).tracks[2]!.id;
    const d = (await runIn(mod, "loop_setup", { trackId: lead })).data as { takesTrackId: string; armed: boolean };
    expect(d.armed).toBe(false);
    expect((await mod.mockSnapshot<Snapshot>()).tracks.find((t) => t.id === d.takesTrackId)!.armed).toBeFalsy();
  });

  it("?mockFault=bpm-fail refuses like the engine; bpm-half answers half the tempo, unsure", async () => {
    let mod = await withSearch("?mockFault=bpm-fail");
    let backing = (await runIn(mod, "new_project", { template: "vocal" })).data as { backingTrackId: string };
    let clip = (await runIn(mod, "import_clip", { file: "/mock/beats/night-drive.wav", trackId: backing.backingTrackId, startSeconds: 0 })).data as { clipId: string };
    expect(await runIn(mod, "detect_clip_bpm", { clipId: clip.clipId }))
      .toMatchObject({ ok: false, error: "cannot estimate BPM (unreadable or no pulse)" });

    mod = await withSearch("?mockFault=bpm-half");
    backing = (await runIn(mod, "new_project", { template: "vocal" })).data as { backingTrackId: string };
    clip = (await runIn(mod, "import_clip", { file: "/mock/beats/night-drive.wav", trackId: backing.backingTrackId, startSeconds: 0 })).data as { clipId: string };
    expect((await runIn(mod, "detect_clip_bpm", { clipId: clip.clipId })).data).toMatchObject({ bpm: 44, confidence: 0.2 });
  });

  it("?mockFault=bpm-fail / bpm-half / key-fail reach detect_clip_analysis as answers, never as refusals", async () => {
    const beatIn = async (mod: MockModule) => {
      const tpl = (await runIn(mod, "new_project", { template: "vocal" })).data as { backingTrackId: string };
      return ((await runIn(mod, "import_clip", { file: "/mock/beats/night-drive.wav", trackId: tpl.backingTrackId, startSeconds: 0 })).data as { clipId: string }).clipId;
    };
    let mod = await withSearch("?mockFault=bpm-fail");
    let clipId = await beatIn(mod);
    // no pulse is ok with bpm 0 here (detect_clip_bpm, above, refuses), and the key is still heard
    expect(await runIn(mod, "detect_clip_analysis", { clipId })).toMatchObject({
      ok: true, data: { clipId, bpm: 0, bpmConfidence: 0, key: { tonic: "F", mode: "minor" } },
    });

    mod = await withSearch("?mockFault=bpm-half");
    clipId = await beatIn(mod);
    expect((await runIn(mod, "detect_clip_analysis", { clipId })).data).toMatchObject({ bpm: 44, bpmConfidence: 0.2, key: { tonic: "F" } });

    mod = await withSearch("?mockFault=key-fail");
    clipId = await beatIn(mod);
    const r = await runIn(mod, "detect_clip_analysis", { clipId });
    expect(r.ok).toBe(true);
    expect(r.data).toEqual({ clipId, bpm: 88, bpmConfidence: 0.8, key: null });

    mod = await withSearch("?mockFault=bpm-fail,key-fail");
    clipId = await beatIn(mod);
    expect((await runIn(mod, "detect_clip_analysis", { clipId })).data).toEqual({ clipId, bpm: 0, bpmConfidence: 0, key: null });

    mod = await withSearch("?mockFault=key-unsure");
    clipId = await beatIn(mod);
    expect((await runIn(mod, "detect_clip_analysis", { clipId })).data).toEqual({
      clipId, bpm: 88, bpmConfidence: 0.8, key: { tonic: "F", mode: "minor", confidence: 0.4, margin: 0.01 },
    });
  });

  it("?mockFault=analysis-slow answers detect_clip_analysis late, but refuses at once", async () => {
    const mod = await withSearch("?mockFault=analysis-slow");
    const tpl = (await runIn(mod, "new_project", { template: "vocal" })).data as { backingTrackId: string };
    const clip = (await runIn(mod, "import_clip", { file: "/mock/beats/night-drive.wav", trackId: tpl.backingTrackId, startSeconds: 0 })).data as { clipId: string };
    vi.useFakeTimers();
    let answered: CommandResult | null = null;
    void runIn(mod, "detect_clip_analysis", { clipId: clip.clipId }).then((r) => { answered = r; });
    await vi.advanceTimersByTimeAsync(mod.MOCK_ANALYSIS_SLOW_MS - 1);
    expect(answered).toBeNull();
    // the app is not held meanwhile: another command answers
    expect((await runIn(mod, "set_tempo", { bpm: 101 })).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(answered).toMatchObject({ ok: true, data: { bpm: 88 } });
    // a refusal comes from resolving the clip, which is not the slow half
    let refused: CommandResult | null = null;
    void runIn(mod, "detect_clip_analysis", { clipId: "gone" }).then((r) => { refused = r; });
    await vi.advanceTimersByTimeAsync(0);
    expect(refused).toMatchObject({ ok: false, error: "no wave clip: gone" });
  });

  it("?mockFault=pairing-fail fails the start like native, and the store surfaces it in lastError", async () => {
    const mod = await withSearch("?mockFault=pairing-fail");
    const r = mod.mockRemoteStartPairing();
    expect(r).toEqual({ ok: false, error: "could not start remote companion server (port 47873 already in use)" });
    const { useStore } = await import("./store");
    await useStore.getState().startRemotePairing();
    expect(useStore.getState().lastError).toBe("could not start remote companion server (port 47873 already in use)");
  });

  it("?mockFault=pairing-short mints a token that expires in 3 s", async () => {
    const mod = await withSearch("?mockFault=pairing-short");
    const before = Date.now();
    const r = mod.mockRemoteStartPairing();
    expect(r.ok).toBe(true);
    const expires = r.data!.pairing!.expiresAtMs;
    expect(expires - before).toBeGreaterThanOrEqual(3000);
    expect(expires - before).toBeLessThan(3500);
  });

  it("?mockFault=phone-connect: 2 s after a mint the phone is connected for good, and the UI hears about it", async () => {
    vi.useFakeTimers();
    const mod = await withSearch("?mockFault=phone-connect");
    const events: string[] = [];
    mod.mockOnEvent("mosh_event", (e) => { events.push((e as { type: string }).type); });
    expect((await mod.mockSnapshot<Snapshot>()).loop?.phoneConnected).toBe(false);
    mod.mockRemoteStartPairing();
    vi.advanceTimersByTime(1999);
    expect((await mod.mockSnapshot<Snapshot>()).loop?.phoneConnected).toBe(false);
    expect(events).not.toContain("loop");
    vi.advanceTimersByTime(1);
    expect((await mod.mockSnapshot<Snapshot>()).loop?.phoneConnected).toBe(true);
    expect(events).toContain("snapshot_invalidated");
    expect(events).toContain("loop");
    mod.mockRemoteStartPairing();                 // a re-mint never takes it back
    vi.advanceTimersByTime(5000);
    expect((await mod.mockSnapshot<Snapshot>()).loop?.phoneConnected).toBe(true);
  });

  it("?mockFault=lost-autotune drops the tuned chain's AutoTune, as a pre-#794 relaunch did", async () => {
    const mod = await withSearch("?mockFault=lost-autotune");
    const trackId = ((await runIn(mod, "create_track", { name: "Lead" })).data as { trackId: string }).trackId;
    expect((await runIn(mod, "apply_track_preset", { trackId, file: TUNED })).ok).toBe(true);
    const rows = (await mod.mockSnapshot<Snapshot>()).tracks.find((t) => t.id === trackId)!.plugins!;
    expect(rows.map((p) => p.type)).toEqual(["highpass", "compressor"]);
    expect(rows.every((p) => p.preset?.id === "mosh.tuned-lead")).toBe(true);
    // the clean chain is untouched by the fault
    expect((await runIn(mod, "apply_track_preset", { trackId, file: CLEAN })).ok).toBe(true);
  });
});

// The page's own recipe (vocalSetup.ts) against the mock engine: what a Lead default set in
// the Preset menu does when the phone remote is set up on a song that is NOT the recording
// template, and that the Takes lane gets the Lead's preset by its id.
describe("setupVocalLoop against the mock: this Mac's Lead default on the non-template path", () => {
  beforeEach(() => __resetMockForTests());

  let live: Snapshot;
  const io: VocalSetupIO = {
    run: async (command, args = {}) => { const r = await run(command, args); live = await snap(); return r; },
    query: (command, args = {}) => run(command, args),
    snapshot: () => live,
    setMonitor: async () => true,
  };
  const ids = (t: { plugins?: Plugin[] } | undefined) => (t?.plugins ?? []).map((p) => p.preset?.id);
  const newTrack = async (name: string) => ((await run("create_track", { name })).data as { trackId: string }).trackId;
  /** Save a two-effect chain (Tuned Lead minus its compressor) as "My Vox"; returns its file. */
  async function saveMyVox(): Promise<string> {
    const src = await newTrack("Scratch");
    expect((await run("apply_track_preset", { trackId: src, file: TUNED })).ok).toBe(true);
    expect((await run("remove_plugin", { trackId: src, index: 2 })).ok).toBe(true);
    const saved = await run("save_track_preset", { trackId: src, name: "My Vox" });
    expect(saved.ok).toBe(true);
    return (saved.data as { file: string }).file;
  }

  it("with no default set, a fresh Lead and its Takes lane get the bundled Clean Lead", async () => {
    const lead = await newTrack("Vox");
    live = await snap();
    const r = await setupVocalLoop(io, lead, live);
    const s = await snap();
    expect(ids(s.tracks.find((t) => t.id === lead))).toEqual(["mosh.clean-lead", "mosh.clean-lead"]);
    expect(ids(s.tracks.find((t) => t.id === r.takesId))).toEqual(["mosh.clean-lead", "mosh.clean-lead"]);
  });

  it("with a Lead default set, both get that preset, and the note names it", async () => {
    const file = await saveMyVox();
    expect((await run("set_default_track_preset", { role: "lead", file })).ok).toBe(true);
    const lead = await newTrack("Vox");
    live = await snap();
    const r = await setupVocalLoop(io, lead, live);
    const s = await snap();
    expect(ids(s.tracks.find((t) => t.id === lead))).toEqual(["user.my-vox", "user.my-vox"]);
    expect(ids(s.tracks.find((t) => t.id === r.takesId))).toEqual(["user.my-vox", "user.my-vox"]);
    expect(r.notes).toContain("Added your default vocal chain, My Vox; change it in Mix");
  });

  it("an Ad-libs default is not the Lead's, and a deleted default falls back to Clean Lead", async () => {
    const file = await saveMyVox();
    await run("set_default_track_preset", { role: "adlibs", file });
    const first = await newTrack("Vox");
    live = await snap();
    await setupVocalLoop(io, first, live);
    expect(ids((await snap()).tracks.find((t) => t.id === first))).toEqual(["mosh.clean-lead", "mosh.clean-lead"]);

    await run("set_default_track_preset", { role: "lead", file });
    expect((await run("delete_track_preset", { file })).ok).toBe(true);
    const second = await newTrack("Vox 2");
    live = await snap();
    await setupVocalLoop(io, second, live);
    expect(ids((await snap()).tracks.find((t) => t.id === second))).toEqual(["mosh.clean-lead", "mosh.clean-lead"]);
  });

  it("a Lead already wearing the singer's own preset: the new Takes lane gets the same one, with the Lead's key", async () => {
    const file = await saveMyVox();
    const lead = await newTrack("Vox");
    expect((await run("apply_track_preset", { trackId: lead, file })).ok).toBe(true);
    const tuner = (await rack(lead)).find((p) => p.type === "moshAutoTune")!;
    await run("set_plugin_param", { trackId: lead, index: tuner.index, paramIndex: 0, value: 5 / 11 });   // F
    await run("set_plugin_param", { trackId: lead, index: tuner.index, paramIndex: 1, value: 1 });        // Minor
    live = await snap();
    const r = await setupVocalLoop(io, lead, live);
    const takes = (await snap()).tracks.find((t) => t.id === r.takesId)!;
    expect(ids(takes)).toEqual(["user.my-vox", "user.my-vox"]);
    const takesTuner = takes.plugins!.find((p) => p.type === "moshAutoTune")!;
    expect(takesTuner.params.find((p) => p.index === 0)!.value).toBeCloseTo(5 / 11, 6);
    expect(takesTuner.params.find((p) => p.index === 1)!.value).toBe(1);
    expect(r.notes.some((n) => n.startsWith("Added"))).toBe(false);       // the Lead kept its own; nothing was "added" to it
  });

  it("new_project {template:'vocal'} with that Lead default: Lead and Takes wear it, Ad-libs stays Clean", async () => {
    const file = await saveMyVox();
    await run("set_default_track_preset", { role: "lead", file });
    const made = await run("new_project", { template: "vocal" });
    expect(made.data).toMatchObject({ leadPreset: "user.my-vox", takesPreset: "user.my-vox", adlibPreset: "mosh.clean-lead", leadPresetSource: "user-default" });
    const s = await snap();
    expect(voicePresetOf(s.tracks.find((t) => t.name === "Lead vocal"))).toBe("custom");
    expect(voicePresetOf(s.tracks.find((t) => t.name === "Ad-libs"))).toBe("clean");
  });
});

describe("the Start page's commands (default seed)", () => {
  beforeEach(() => __resetMockForTests());
  afterEach(() => __resetMockForTests());

  it("microphone permission: granted by default, through the exported entry points", () => {
    expect(mockMicrophonePermissionStatus()).toEqual({ status: "granted" });
    expect(mockRequestMicrophonePermission()).toEqual({ status: "granted" });
  });

  it("new_project {template:'vocal'} mirrors TPL-001", async () => {
    const r = await run("new_project", { template: " Vocal " });
    expect(r.ok).toBe(true);
    const d = r.data as { template: string; backingTrackId: string; vocalTrackId: string; beatTrackId: string; leadTrackId: string;
      adlibTrackId: string; takesTrackId: string; takesPreset: string; leadPreset: string; adlibPreset: string;
      leadPresetSource: string; adlibPresetSource: string; loopEnd: number; editFile: string };
    expect(d.template).toBe("vocal");
    expect(d.editFile).toMatch(/^\/mock\/untitled-/);
    const s = await snap();
    // Owner order and names (2026-12-13): Recording (the takes lane) on top, Beat at the bottom.
    expect(s.tracks.map((t) => [t.name, t.type])).toEqual([["Recording", "audio"], ["Lead vocal", "audio"], ["Ad-libs", "audio"], ["Beat", "audio"]]);
    expect(s.tracks[0]!.id).toBe(d.takesTrackId);
    expect(s.tracks[3]!.id).toBe(d.backingTrackId);
    // The original keys still name the same tracks; every track has its own key too.
    expect([d.beatTrackId, d.leadTrackId]).toEqual([d.backingTrackId, d.vocalTrackId]);
    const adlib = s.tracks.find((t) => t.id === d.adlibTrackId)!;
    expect(adlib.name).toBe("Ad-libs");
    expect(adlib.armed).toBeFalsy();
    expect((adlib.plugins ?? []).map((p) => p.preset?.id)).toEqual(["mosh.clean-lead", "mosh.clean-lead"]);
    expect([d.leadPreset, d.adlibPreset]).toEqual(["mosh.tuned-lead", "mosh.clean-lead"]);
    expect([d.leadPresetSource, d.adlibPresetSource]).toEqual(["bundled", "bundled"]);
    // Nothing to undo: the template is the starting state.
    await run("undo");
    expect((await snap()).tracks.map((t) => t.name)).toEqual(["Recording", "Lead vocal", "Ad-libs", "Beat"]);
    const vocal = s.tracks.find((t) => t.id === d.vocalTrackId)!;
    // The Takes lane is part of the song from the start: it holds the arm and the mic,
    // carries the Lead's chain, and is the phone remote's pair.
    const takes = s.tracks.find((t) => t.id === d.takesTrackId)!;
    expect(takes.name).toBe("Recording");
    expect(takes.armed).toBe(true);
    expect(takes.monitor).toBe("automatic");
    expect(vocal.armed).toBe(false);
    expect((takes.plugins ?? []).map((p) => [p.type, p.preset?.id])).toEqual((vocal.plugins ?? []).map((p) => [p.type, p.preset?.id]));
    expect(d.takesPreset).toBe("mosh.tuned-lead");
    expect(s.loop).toMatchObject({ engaged: true, leadTrackId: d.vocalTrackId, takesTrackId: d.takesTrackId });
    expect((vocal.plugins ?? []).map((p) => [p.type, p.preset?.id])[0]).toEqual(["moshAutoTune", "mosh.tuned-lead"]);
    expect((vocal.plugins ?? []).filter((p) => p.preset?.id === "mosh.tuned-lead")).toHaveLength(3);
    expect(s.tracks.find((t) => t.id === d.backingTrackId)!.armed).toBeFalsy();
    expect(s.session.countInBars).toBe(1);
    expect(s.session.project?.countInBars).toBe(1);
    expect(d.loopEnd).toBeCloseTo((16 * 60) / s.session.tempo, 9);
    expect(s.transport).toMatchObject({ looping: true, loopStart: 0 });
    expect(s.transport.loopEnd).toBeCloseTo(d.loopEnd, 9);

    const unknown = await run("new_project", { template: "rap" });
    expect((unknown.data as { templateError?: string }).templateError).toBe("unknown template: rap (known: vocal)");
  });

  it("loop_setup arms Takes, disarms the Lead and reports armed; again on a re-run", async () => {
    const tpl = (await run("new_project", { template: "vocal" })).data as { vocalTrackId: string; takesTrackId: string };
    const before = (await snap()).tracks.length;
    const r = await run("loop_setup", { trackId: tpl.vocalTrackId });
    expect(r.ok).toBe(true);
    const d = r.data as { takesTrackId: string; leadTrackId: string; created: boolean; armed: boolean };
    // The template already made the pair: pairing the phone reuses it, no second lane.
    expect(d).toMatchObject({ created: false, leadTrackId: tpl.vocalTrackId, takesTrackId: tpl.takesTrackId, armed: true });
    let s = await snap();
    expect(s.tracks).toHaveLength(before);
    expect(s.tracks.find((t) => t.id === d.takesTrackId)!.armed).toBe(true);
    expect(s.tracks.find((t) => t.id === tpl.vocalTrackId)!.armed).toBe(false);
    expect(s.loop).toMatchObject({ engaged: true, leadTrackId: tpl.vocalTrackId, takesTrackId: d.takesTrackId });

    await run("arm_track", { trackId: d.takesTrackId, armed: false });
    const again = await run("loop_setup", { trackId: tpl.vocalTrackId });
    expect(again.data).toMatchObject({ created: false, armed: true });
    s = await snap();
    expect(s.tracks.find((t) => t.id === d.takesTrackId)!.armed).toBe(true);
  });

  it("set_key is not an undo step (native logs it undoable:false)", async () => {
    await run("set_tempo", { bpm: 100 });                    // an undoable edit to fall back to
    expect((await run("set_key", { tonic: "D", mode: "major" })).ok).toBe(true);
    expect((await snap()).session.key).toEqual({ tonic: "D", mode: "major", explicit: true });
    await run("undo");
    const s = await snap();
    expect(s.session.tempo).toBe(120);                        // undo reached the tempo…
    expect(s.session.key).toEqual({ tonic: "D", mode: "major", explicit: true }); // …and left the key alone
    const log = (await run("get_command_log")).data as { entries?: { command: string; undoable: boolean }[] } | { command: string; undoable: boolean }[];
    const entries = Array.isArray(log) ? log : (log.entries ?? []);
    const line = entries.find((e) => e.command === "set_key");
    if (line) expect(line.undoable).toBe(false);
  });

  it("lists both bundled track-chain presets", async () => {
    const listed = (await run("list_presets", { plugin: "track-chain" })).data as { presets: { name: string; file: string; plugin: string; source: string }[] };
    // the four fields every entry has; the track-chain extras are pinned in bridge.mock.trackpreset.test.ts
    expect(listed.presets.map(({ plugin, name, file, source }) => ({ plugin, name, file, source }))).toEqual([
      { plugin: "track-chain", name: "mosh-clean-lead-v0", file: CLEAN, source: "bundled" },
      { plugin: "track-chain", name: "mosh-tuned-lead-v0", file: TUNED, source: "bundled" },
    ]);
  });

  it("the tuned preset inserts AutoTune ahead of the clean chain, with Key and Scale as choices", async () => {
    const trackId = ((await run("create_track", { name: "Lead" })).data as { trackId: string }).trackId;
    const r = await run("apply_track_preset", { trackId, file: TUNED });
    expect(r.ok).toBe(true);
    expect(r.data).toMatchObject({ presetId: "mosh.tuned-lead", name: "Mosh Tuned Lead v0", changed: true, replaced: false });
    expect((r.data as { stages: { processor: string }[] }).stages.map((x) => x.processor))
      .toEqual(["moshAutoTune", "lowpass", "compressor"]);
    const rows = await rack(trackId);
    expect(rows.map((p) => p.type)).toEqual(["moshAutoTune", "highpass", "compressor"]);
    expect(rows.map((p) => p.preset)).toEqual([0, 1, 2].map((stage) =>
      ({ id: "mosh.tuned-lead", name: "Mosh Tuned Lead v0", revision: 0, stage })));
    expect(rows.map((p) => p.index)).toEqual([0, 1, 2]);
    const tuner = rows[0]!;
    expect(tuner.params[0]).toMatchObject({ index: 0, name: "Key", choices: ["C", "C#/Db", "D", "D#/Eb", "E", "F", "F#/Gb", "G", "G#/Ab", "A", "A#/Bb", "B"] });
    expect(tuner.params[1]).toMatchObject({ index: 1, name: "Scale", choices: ["Chromatic", "Major", "Minor"] });
    expect(tuner.params[2]!.display).toBe("40 ms");

    // a choice param stores the normalized value of its state
    await run("set_plugin_param", { trackId, index: 0, paramIndex: 0, value: 2 / 11 });
    await run("set_plugin_param", { trackId, index: 0, paramIndex: 1, value: 0.5 });
    const after = (await rack(trackId))[0]!;
    expect(after.params[0]!.value).toBeCloseTo(2 / 11, 9);
    expect(after.params[0]!.display).toBe("D");
    expect(after.params[1]!.value).toBeCloseTo(0.5, 9);
    expect(after.params[1]!.display).toBe("Major");
  });

  it("the /mock/ path names the tuned preset too", async () => {
    const trackId = ((await run("create_track", { name: "Lead" })).data as { trackId: string }).trackId;
    const r = await run("apply_track_preset", { trackId, file: "/mock/presets/track-chain/mosh-tuned-lead-v0.json" });
    expect(r.data).toMatchObject({ presetId: "mosh.tuned-lead" });
  });

  it("re-applying the same id replaces its group; another preset replaces it too, in one undo step", async () => {
    const trackId = ((await run("create_track", { name: "Lead" })).data as { trackId: string }).trackId;
    await run("apply_track_preset", { trackId, file: TUNED });
    await run("set_plugin_param", { trackId, index: 0, paramIndex: 2, value: 0.9 });
    const again = await run("apply_track_preset", { trackId, file: TUNED });
    expect(again.data).toMatchObject({ changed: true, replaced: true, adopted: false });
    expect((await rack(trackId)).map((p) => p.type)).toEqual(["moshAutoTune", "highpass", "compressor"]);   // not six

    // A track carries one preset: Clean Lead takes Tuned Lead's place (2026-12-02; it
    // used to be added after it, which is how a Lead ended up with two chains).
    const clean = await run("apply_track_preset", { trackId, file: CLEAN });
    expect(clean.data).toMatchObject({ presetId: "mosh.clean-lead", changed: true, replaced: true, adopted: false });
    const left = await rack(trackId);
    expect(left.map((p) => [p.type, p.preset?.id, p.index])).toEqual([
      ["highpass", "mosh.clean-lead", 0], ["compressor", "mosh.clean-lead", 1]]);

    await run("undo");                                                 // ONE undo brings Tuned Lead back whole
    expect((await rack(trackId)).map((p) => [p.type, p.preset?.id])).toEqual([
      ["moshAutoTune", "mosh.tuned-lead"], ["highpass", "mosh.tuned-lead"], ["compressor", "mosh.tuned-lead"]]);
  });

  it("apply_track_preset refuses while recording", async () => {
    const tpl = (await run("new_project", { template: "vocal" })).data as { vocalTrackId: string };
    await run("set_transport", { action: "record" });
    expect((await snap()).transport.recording).toBe(true);
    const r = await run("apply_track_preset", { trackId: tpl.vocalTrackId, file: TUNED });
    expect(r).toMatchObject({ ok: false, error: "cannot apply a preset while recording -- stop recording first" });
    await run("stop_recording", { discardRecordings: true });
  });

  it("pick_files: a beat title answers the fixture beat, whose name carries no tempo", () => {
    expect(mockPickFiles({ title: "Choose a Beat" })).toEqual({ ok: true, files: ["/mock/beats/night-drive.wav"] });
    expect(mockPickFiles({ title: "Open project" })).toEqual({ ok: true, files: ["/mock/sessions/protools-tonight.mosh"] });
    expect(mockPickFiles({ title: "Something else" })).toEqual({ ok: false, files: [] });
    expect(/\d+\s?bpm/i.test("/mock/beats/night-drive.wav")).toBe(false);
  });

  it("import_clip of the fixture beat lands 8 bars at 88 BPM on the named track; detect hears 88", async () => {
    const tpl = (await run("new_project", { template: "vocal" })).data as { backingTrackId: string; vocalTrackId: string };
    const r = await run("import_clip", { file: "/mock/beats/night-drive.wav", trackId: tpl.backingTrackId, startSeconds: 0 });
    expect(r.ok).toBe(true);
    const d = r.data as { clipId: string; trackId: string; file: string };
    expect(d).toMatchObject({ trackId: tpl.backingTrackId, file: "/mock/beats/night-drive.wav" });
    const clip = (await snap()).tracks.find((t) => t.id === tpl.backingTrackId)!.clips.find((c) => c.id === d.clipId)!;
    expect(clip.start).toBe(0);
    expect(clip.length).toBeCloseTo((8 * 4 * 60) / 88, 9);
    expect(clip.sourceBpm).toBeUndefined();                       // never from the name, never in the snapshot
    expect((await run("detect_clip_bpm", { clipId: d.clipId })).data).toMatchObject({ bpm: 88, confidence: 0.8 });

    // the tempo survives an undo/redo of the clip
    await run("undo");
    expect((await snap()).tracks.some((t) => t.clips.some((c) => c.id === d.clipId))).toBe(false);
    await run("redo");
    expect((await run("detect_clip_bpm", { clipId: d.clipId })).data).toMatchObject({ bpm: 88 });

    // replacing the beat: remove_clip, and a gone clip answers native's "no clip"
    expect((await run("remove_clip", { clipId: d.clipId })).ok).toBe(true);
    expect(await run("remove_clip", { clipId: d.clipId })).toMatchObject({ ok: false, error: "no clip" });
  });

  it("detect_clip_analysis: the fixture beat is 88 BPM in F minor; it is a read (no undo step, no log line, same snapshot)", async () => {
    const tpl = (await run("new_project", { template: "vocal" })).data as { backingTrackId: string; vocalTrackId: string };
    const d = (await run("import_clip", { file: "/mock/beats/night-drive.wav", trackId: tpl.backingTrackId, startSeconds: 0 })).data as { clipId: string };
    const before = await snap();
    const logBefore = JSON.stringify((await run("get_command_log")).data);
    const r = await run("detect_clip_analysis", { clipId: d.clipId });
    expect(r).toEqual({
      ok: true, command: "detect_clip_analysis",
      data: { clipId: d.clipId, bpm: 88, bpmConfidence: 0.8, key: { tonic: "F", mode: "minor", confidence: 0.78, margin: 0.12 } },
    });
    expect(await snap()).toEqual(before);
    expect(JSON.stringify((await run("get_command_log")).data)).toBe(logBefore);
    // no undo step of its own: the next undo takes the import back
    await run("undo");
    expect((await snap()).tracks.some((t) => t.clips.some((c) => c.id === d.clipId))).toBe(false);
    // the key survives an undo/redo of the clip, like the tempo
    await run("redo");
    expect((await run("detect_clip_analysis", { clipId: d.clipId })).data).toMatchObject({ bpm: 88, key: { tonic: "F", mode: "minor" } });
    // detect_clip_bpm is untouched by the new command
    expect((await run("detect_clip_bpm", { clipId: d.clipId })).data).toEqual({ clipId: d.clipId, bpm: 88, confidence: 0.8 });
  });

  it("detect_clip_analysis: a key in the file name is what it hears (sharps, never flats); refusals as native", async () => {
    const tpl = (await run("new_project", { template: "vocal" })).data as { backingTrackId: string };
    const drop = async (name: string) =>
      ((await run("import_clip_data", { name, dataBase64: "UklGRg==", trackId: tpl.backingTrackId, start: 0 })).data as { clipId: string }).clipId;
    const heard = async (name: string) => (await run("detect_clip_analysis", { clipId: await drop(name) })).data as { bpm: number; key: { tonic: string; mode: string } };
    expect(await heard("drill Gmin 140bpm.wav")).toMatchObject({ bpm: 140, key: { tonic: "G", mode: "minor" } });
    expect(await heard("sunny Abmaj.wav")).toMatchObject({ bpm: 120, key: { tonic: "G#", mode: "major" } });
    expect(await heard("loop_C#m_95bpm.wav")).toMatchObject({ bpm: 95, key: { tonic: "C#", mode: "minor" } });
    expect(await heard("D minor keys.wav")).toMatchObject({ key: { tonic: "D", mode: "minor" } });
    // no key in the name (and no tempo): detection, not the name, answers F minor at 120
    expect(await heard("Amen break.wav")).toMatchObject({ bpm: 120, key: { tonic: "F", mode: "minor" } });
    expect(await heard("Dmitri.wav")).toMatchObject({ key: { tonic: "F", mode: "minor" } });

    expect(await run("detect_clip_analysis", { clipId: "gone" })).toMatchObject({ ok: false, error: "no wave clip: gone" });
    expect(await run("detect_clip_analysis", {})).toMatchObject({ ok: false, error: "no wave clip: " });
    const keys = (await run("create_track", { name: "Keys", type: "midi" })).data as { trackId: string };
    await run("add_midi_clip", { trackId: keys.trackId, start: 0, length: 4 });
    const midi = (await snap()).tracks.find((t) => t.id === keys.trackId)!.clips[0]!;
    expect(midi.type).toBe("midi");
    expect(await run("detect_clip_analysis", { clipId: midi.id })).toMatchObject({ ok: false, error: `no wave clip: ${midi.id}` });
  });

  it("session.key.explicit is false until set_key names a tonic, then stays true through undo and a mode-only set_key", async () => {
    await run("new_project", { template: "vocal" });
    expect((await snap()).session.key).toEqual({ tonic: "A", mode: "minor", explicit: false });
    await run("set_key", { mode: "major" });                  // no tonic stored: still nobody's choice
    expect((await snap()).session.key).toEqual({ tonic: "A", mode: "major", explicit: false });
    await run("set_tempo", { bpm: 100 });
    await run("set_key", { tonic: "F", mode: "minor" });
    expect((await snap()).session.key).toEqual({ tonic: "F", mode: "minor", explicit: true });
    await run("undo");                                         // takes the tempo back, not the key
    expect((await snap()).session.key).toEqual({ tonic: "F", mode: "minor", explicit: true });
    await run("set_key", { mode: "major" });
    expect((await snap()).session.key).toEqual({ tonic: "F", mode: "major", explicit: true });
    await run("new_project", { template: "vocal" });          // a new song starts unchosen
    expect((await snap()).session.key.explicit).toBe(false);
  });

  it("detect_clip_analysis is refused while an agent transaction is open, as TransactionSafe.h classes it async", async () => {
    const tpl = (await run("new_project", { template: "vocal" })).data as { backingTrackId: string };
    const d = (await run("import_clip", { file: "/mock/beats/night-drive.wav", trackId: tpl.backingTrackId, startSeconds: 0 })).data as { clipId: string };
    const begun = await run("batch_begin", { transactionId: "t-key", name: "x", commands: [{ requestId: "r0", index: 0, command: "set_tempo", args: { bpm: 90 } }] });
    expect(begun.ok).toBe(true);
    expect(await run("detect_clip_analysis", { clipId: d.clipId })).toMatchObject({ ok: false, error: expect.stringContaining("transaction_in_progress") });
    await run("batch_rollback", { transactionId: "t-key" });
    expect((await run("detect_clip_analysis", { clipId: d.clipId })).ok).toBe(true);
  });

  it("an unresolved trackId is 'no track: <id>' with nothing landed and no undo step, exactly like native", async () => {
    const tpl = (await run("new_project", { template: "vocal" })).data as { backingTrackId: string };
    // A marker step: if a refused import recorded an undo step, the undo below would take
    // that (empty) step back instead of this track.
    await run("create_track", { name: "Marker" });
    const clipsBefore = (await snap()).tracks.map((t) => t.clips.length);
    for (const [command, args] of [
      ["import_clip", { file: "/mock/beats/night-drive.wav", trackId: "gone", startSeconds: 0 }],
      ["import_clip_data", { name: "drop.wav", dataBase64: "UklGRg==", trackId: "gone", start: 0 }],
    ] as const) {
      expect(await run(command, args)).toMatchObject({ ok: false, error: "no track: gone" });
    }
    const after = await snap();
    expect(after.tracks.map((t) => t.clips.length)).toEqual(clipsBefore);
    await run("undo");
    expect((await snap()).tracks.some((t) => t.name === "Marker")).toBe(false);
    // …and the track that does exist still takes it.
    expect((await run("import_clip", { file: "/mock/beats/night-drive.wav", trackId: tpl.backingTrackId })).ok).toBe(true);
  });

  it("newTrack lands the clip on a new audio track named after the file; one undo removes both", async () => {
    await run("new_project", { template: "vocal" });
    const before = (await snap()).tracks.length;
    const r = await run("import_clip_data", { name: "fresh loop.wav", dataBase64: "UklGRg==", newTrack: true, start: 3 });
    expect(r.ok).toBe(true);
    const d = r.data as { clipId: string; trackId: string; createdTrack: boolean };
    expect(d.createdTrack).toBe(true);
    let s = await snap();
    expect(s.tracks).toHaveLength(before + 1);
    const made = s.tracks.find((t) => t.id === d.trackId)!;
    expect(made).toMatchObject({ name: "fresh loop", type: "audio" });
    expect(made.clips.map((c) => [c.id, c.start])).toEqual([[d.clipId, 3]]);
    await run("undo");
    s = await snap();
    expect(s.tracks).toHaveLength(before);
    expect(s.tracks.some((t) => t.clips.some((c) => c.id === d.clipId))).toBe(false);

    // the path-based command takes the same flag
    const byPath = await run("import_clip", { file: "/mock/beats/night-drive.wav", newTrack: true });
    expect(byPath.data).toMatchObject({ createdTrack: true });
    expect((await snap()).tracks).toHaveLength(before + 1);
    await run("undo");
    expect((await snap()).tracks).toHaveLength(before);
  });

  it("newTrack with a trackId is refused; an existing track reports createdTrack false", async () => {
    const tpl = (await run("new_project", { template: "vocal" })).data as { backingTrackId: string };
    const before = (await snap()).tracks.length;
    for (const command of ["import_clip", "import_clip_data"]) {
      expect(await run(command, { file: "/mock/beats/night-drive.wav", name: "a.wav", dataBase64: "UklGRg==", trackId: tpl.backingTrackId, newTrack: true }))
        .toMatchObject({ ok: false, error: "newTrack cannot be combined with trackId" });
    }
    expect((await snap()).tracks).toHaveLength(before);
    const onTrack = await run("import_clip_data", { name: "a.wav", dataBase64: "UklGRg==", trackId: tpl.backingTrackId });
    expect(onTrack.data).toMatchObject({ trackId: tpl.backingTrackId, createdTrack: false });
  });

  it("with no trackId and no newTrack the clip still lands on the first audio track (legacy)", async () => {
    // Since 2026-12-14 the template's first track is its takes lane ("Recording").
    const tpl = (await run("new_project", { template: "vocal" })).data as { takesTrackId: string };
    const r = await run("import_clip", { file: "/mock/beats/night-drive.wav", startSeconds: 0 });
    expect(r.data).toMatchObject({ trackId: tpl.takesTrackId, createdTrack: false });
  });

  it("an import into an empty session creates the track, in the same undo step", async () => {
    await run("new_project");
    expect((await snap()).tracks).toHaveLength(0);
    const r = await run("import_clip", { file: "/mock/beats/night-drive.wav", startSeconds: 0 });
    expect(r.ok).toBe(true);
    expect((await snap()).tracks).toHaveLength(1);
    await run("undo");
    expect((await snap()).tracks).toHaveLength(0);
  });

  it("import_clip_data honours trackId and returns {clipId, trackId, file}; a tempo in the name is what detect hears", async () => {
    const tpl = (await run("new_project", { template: "vocal" })).data as { backingTrackId: string; vocalTrackId: string };
    const r = await run("import_clip_data", { name: "late night 92bpm.wav", dataBase64: "UklGRg==", trackId: tpl.backingTrackId, start: 0 });
    expect(r.ok).toBe(true);
    const d = r.data as { clipId: string; trackId: string; file: string };
    expect(d.trackId).toBe(tpl.backingTrackId);
    expect(d.file).toMatch(/late night 92bpm\.wav$/);
    expect((await run("detect_clip_bpm", { clipId: d.clipId })).data).toMatchObject({ bpm: 92 });
    // no tempo in the name: the old 120 stub
    const plain = (await run("import_clip_data", { name: "drop.wav", dataBase64: "UklGRg==", trackId: tpl.backingTrackId, start: 0 })).data as { clipId: string };
    expect((await run("detect_clip_bpm", { clipId: plain.clipId })).data).toMatchObject({ bpm: 120 });
    // …and with no bytes it is still the graceful no-op AL-017 allowlists
    expect(await run("import_clip_data", {})).toMatchObject({ ok: true });
  });

  it("every pairing mint is a fresh token that lives five minutes", () => {
    const before = Date.now();
    const a = mockRemoteStartPairing().data!.pairing!;
    const b = mockRemoteStartPairing().data!.pairing!;
    expect(a.token).toMatch(/^[0-9a-f]{64}$/);
    expect(b.token).toMatch(/^[0-9a-f]{64}$/);
    expect(a.token).not.toBe(b.token);
    expect(b.padUrl).toContain(`#token=${b.token}`);
    expect(a.expiresAtMs - before).toBeGreaterThanOrEqual(5 * 60 * 1000);
    expect(a.expiresAtMs - before).toBeLessThan(5 * 60 * 1000 + 1000);
  });

  it("without phone-connect the phone never shows as connected", async () => {
    vi.useFakeTimers();
    try {
      const seen: string[] = [];
      const off = mockOnEvent("mosh_event", (e) => { seen.push((e as { type: string }).type); });
      mockRemoteStartPairing();
      vi.advanceTimersByTime(10_000);
      off();
      expect((await snap()).loop?.phoneConnected).toBe(false);
      expect(seen).not.toContain("loop");
    } finally {
      vi.useRealTimers();
    }
  });
});
