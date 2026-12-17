import { describe, expect, it } from "vitest";
import type { CommandResult, Snapshot, Track } from "../types";
import {
  defaultChainTargets, defaultPresetFor, findPresetFileById, looksLikeSpeakers, mirrorLeadChain, presetOf, setInputMonitor, setVoiceKey,
  setupVocalLoop, switchVocalPreset, tunerKeyWrites, vocalPresetStageIndices, writeTunerKey, type VocalSetupIO,
} from "./vocalSetup";

const track = (id: string, over: Partial<Track> = {}): Track =>
  ({ id, index: 0, name: id, type: "audio", volumeDb: 0, pan: 0, mute: false, solo: false, clips: [], plugins: [], ...over }) as unknown as Track;
const effect = { index: 1, name: "EQ", type: "eq", enabled: true, external: false, isInstrument: false, params: [] };

describe("looksLikeSpeakers", () => {
  it.each(["MacBook Pro Speakers", "MacBook Air Speakers", "iMac Speakers", "Built-in Output", "Studio Display Speakers"])(
    "treats %s as a loudspeaker", (name) => expect(looksLikeSpeakers(name)).toBe(true));
  it.each(["External Headphones", "AirPods Pro", "Scarlett 2i2 USB", "BlackHole 2ch", "", null, undefined])(
    "does not flag %s", (name) => expect(looksLikeSpeakers(name)).toBe(false));
});

describe("defaultChainTargets", () => {
  it("puts the chain on both Lead and Takes when both are empty", () => {
    expect(defaultChainTargets([track("L"), track("T")], "L", "T").map((t) => t.id)).toEqual(["L", "T"]);
  });
  it("leaves a Lead that already has effects -- and its Takes -- alone", () => {
    expect(defaultChainTargets([track("L", { plugins: [effect] as Track["plugins"] }), track("T")], "L", "T")).toEqual([]);
  });
  it("skips a Takes lane that already has effects but still fills the Lead", () => {
    expect(defaultChainTargets([track("L"), track("T", { plugins: [effect] as Track["plugins"] })], "L", "T").map((t) => t.id))
      .toEqual(["L"]);
  });
  it("never targets a track a preset cannot apply to, or a missing one", () => {
    expect(defaultChainTargets([track("L", { frozen: true }), track("T")], "L", "T").map((t) => t.id)).toEqual(["T"]);
    expect(defaultChainTargets([track("T")], "L", "T")).toEqual([]);
  });
});

describe("setupVocalLoop (the Booth's and the Start page's shared recipe)", () => {
  type Call = { command: string; args?: Record<string, unknown> };
  const presets = { presets: [{ name: "mosh-clean-lead-v0", file: "/p/mosh-clean-lead-v0.json" }] };
  function io(over: {
    output?: string;
    setup?: CommandResult;
    tracks?: Track[];
    presetsData?: unknown;
    monitorOk?: boolean;
    applyFails?: string;
    /** Refuse apply_track_preset of this file on every track. */
    refuseFile?: string;
    /** Refuse apply_track_preset of this file on this one track. */
    refuseOn?: { trackId: string; file: string };
  } = {}) {
    const calls: Call[] = [];
    const tracks = over.tracks ?? [track("L"), track("T")];
    const snap = { tracks, audio: { outputDevice: over.output ?? "External Headphones" } } as unknown as Snapshot;
    const value: VocalSetupIO = {
      run: async (command, args) => {
        calls.push({ command, args });
        if (command === "loop_setup") return over.setup ?? { ok: true, command, data: { takesTrackId: "T", armed: true } };
        if (command === "apply_track_preset" && over.applyFails === args?.trackId) return { ok: false, command, error: "busy" };
        if (command === "apply_track_preset" && over.refuseFile === args?.file) return { ok: false, command, error: "preset is from a newer Mosh" };
        if (command === "apply_track_preset" && over.refuseOn?.file === args?.file && over.refuseOn?.trackId === args?.trackId)
          return { ok: false, command, error: "the file changed" };
        return { ok: true, command };
      },
      query: async (command, args) => {
        calls.push({ command, args });
        return { ok: true, command, data: over.presetsData ?? presets };
      },
      snapshot: () => snap,
      setMonitor: async (trackId, mode) => { calls.push({ command: "setMonitor", args: { trackId, mode } }); return over.monitorOk ?? true; },
    };
    return { io: value, calls, snap };
  }

  it("on headphones: loop_setup, then the chain on Lead and Takes, monitoring untouched", async () => {
    const { io: x, calls, snap } = io();
    const r = await setupVocalLoop(x, "L", snap);
    expect(calls.map((c) => c.command)).toEqual(["loop_setup", "list_presets", "apply_track_preset", "apply_track_preset"]);
    expect(calls.filter((c) => c.command === "apply_track_preset").map((c) => c.args?.trackId)).toEqual(["L", "T"]);
    expect(r).toMatchObject({ takesId: "T", armed: true });
    expect(r.notes).toEqual(["Added the Mosh Clean Lead v0 vocal chain; change it in Mix"]);
  });

  it("on speakers: turns Hear myself off BEFORE adding the chain, and says so", async () => {
    const { io: x, calls, snap } = io({ output: "MacBook Pro Speakers" });
    const r = await setupVocalLoop(x, "L", snap);
    expect(calls.map((c) => c.command).slice(0, 2)).toEqual(["loop_setup", "setMonitor"]);
    expect(calls[1].args).toEqual({ trackId: "T", mode: "off" });
    expect(r.notes[0]).toBe("Hear myself is off: plug in headphones first");
  });

  it("stops after a refused loop_setup and reports armed:false from the engine", async () => {
    const refused = io({ setup: { ok: false, command: "loop_setup", error: "no track" } });
    const r1 = await setupVocalLoop(refused.io, "L", refused.snap);
    expect(refused.calls.map((c) => c.command)).toEqual(["loop_setup"]);
    expect(r1.takesId).toBeNull();
    const denied = io({ setup: { ok: true, command: "loop_setup", data: { takesTrackId: "T", armed: false } } });
    expect((await setupVocalLoop(denied.io, "L", denied.snap)).armed).toBe(false);
  });

  it("a build without the bundled chain still stands, with no chain note", async () => {
    const { io: x, calls, snap } = io({ presetsData: { presets: [] } });
    const r = await setupVocalLoop(x, "L", snap);
    expect(calls.map((c) => c.command)).toEqual(["loop_setup", "list_presets"]);
    expect(r.notes).toEqual([]);
  });

  it("names the track a chain could not be added to", async () => {
    const { io: x, snap } = io({ applyFails: "T" });
    expect((await setupVocalLoop(x, "L", snap)).notes).toEqual(["Vocal chain not added to T: busy"]);
  });

  // The non-template path (a loop set up on a song that is not the recording template)
  // uses the same Lead default New Recording Song does: list_presets' defaultFor.
  const CLEAN_ENTRY = { name: "mosh-clean-lead-v0", file: "/p/mosh-clean-lead-v0.json", source: "bundled", id: "mosh.clean-lead", title: "Mosh Clean Lead v0", valid: true, defaultFor: [] as string[] };
  const OWN_ENTRY = { name: "user.my-vox", file: "/u/user.my-vox.json", source: "user", id: "user.my-vox", title: "My Vox", valid: true, defaultFor: ["lead"] };
  const applied = (calls: Call[]) => calls.filter((c) => c.command === "apply_track_preset").map((c) => [c.args?.trackId, c.args?.file]);

  it("this Mac's Lead vocal default goes on Lead and Takes instead of Clean Lead, and the note names it", async () => {
    const { io: x, calls, snap } = io({ presetsData: { presets: [CLEAN_ENTRY, OWN_ENTRY] } });
    const r = await setupVocalLoop(x, "L", snap);
    expect(applied(calls)).toEqual([["L", OWN_ENTRY.file], ["T", OWN_ENTRY.file]]);
    expect(r.notes).toEqual(["Added your default vocal chain, My Vox; change it in Mix"]);
  });

  it("a default for Ad-libs only, or one whose file no longer reads, is not the Lead's: Clean Lead goes on", async () => {
    for (const own of [{ ...OWN_ENTRY, defaultFor: ["adlibs"] }, { ...OWN_ENTRY, valid: false }, { ...OWN_ENTRY, defaultFor: undefined }]) {
      const { io: x, calls, snap } = io({ presetsData: { presets: [CLEAN_ENTRY, own] } });
      const r = await setupVocalLoop(x, "L", snap);
      expect(applied(calls)).toEqual([["L", CLEAN_ENTRY.file], ["T", CLEAN_ENTRY.file]]);
      expect(r.notes).toEqual(["Added the Mosh Clean Lead v0 vocal chain; change it in Mix"]);
    }
  });

  it("a default the engine refuses falls back to the bundled chain on both tracks", async () => {
    const { io: x, calls, snap } = io({ presetsData: { presets: [CLEAN_ENTRY, OWN_ENTRY] }, refuseFile: OWN_ENTRY.file });
    const r = await setupVocalLoop(x, "L", snap);
    expect(applied(calls)).toEqual([["L", OWN_ENTRY.file], ["L", CLEAN_ENTRY.file], ["T", CLEAN_ENTRY.file]]);
    // Re-specified 2026-12-03: the note says the singer's default was not used, and why.
    expect(r.notes).toEqual(["Your default My Vox couldn't be added (preset is from a newer Mosh), so Mosh Clean Lead v0 went on instead; change it in Mix"]);
  });

  it("a default refused on the second lane (Takes) says so too, after the Lead already took it", async () => {
    const { io: x, calls, snap } = io({ presetsData: { presets: [CLEAN_ENTRY, OWN_ENTRY] }, refuseOn: { trackId: "T", file: OWN_ENTRY.file } });
    const r = await setupVocalLoop(x, "L", snap);
    expect(applied(calls)).toEqual([["L", OWN_ENTRY.file], ["T", OWN_ENTRY.file], ["L", CLEAN_ENTRY.file], ["T", CLEAN_ENTRY.file]]);
    expect(r.notes).toEqual(["Your default My Vox couldn't be added (the file changed), so Mosh Clean Lead v0 went on instead; change it in Mix"]);
  });

  it("a refused default on a build without the bundled chain is still reported", async () => {
    const { io: x, snap } = io({ presetsData: { presets: [OWN_ENTRY] }, refuseFile: OWN_ENTRY.file });
    expect((await setupVocalLoop(x, "L", snap)).notes).toEqual(["Your default My Vox couldn't be added (preset is from a newer Mosh)."]);
  });

  it("the bundled Clean Lead as the Lead default is applied once, under its usual note", async () => {
    const { io: x, calls, snap } = io({ presetsData: { presets: [{ ...CLEAN_ENTRY, defaultFor: ["lead"] }] } });
    const r = await setupVocalLoop(x, "L", snap);
    expect(applied(calls)).toEqual([["L", CLEAN_ENTRY.file], ["T", CLEAN_ENTRY.file]]);
    expect(r.notes).toEqual(["Added the Mosh Clean Lead v0 vocal chain; change it in Mix"]);
  });

  it("defaultPresetFor reads a role's default and ignores a broken file", () => {
    expect(defaultPresetFor([CLEAN_ENTRY, OWN_ENTRY], "lead")).toBe(OWN_ENTRY);
    expect(defaultPresetFor([CLEAN_ENTRY, OWN_ENTRY], "adlibs")).toBeUndefined();
    expect(defaultPresetFor([{ ...OWN_ENTRY, valid: false }], "lead")).toBeUndefined();
    expect(defaultPresetFor([{ name: "old", file: "/x.json" }], "lead")).toBeUndefined();   // an engine without defaultFor
  });
});

describe("mirrorLeadChain (the Takes lane gets the Lead's preset, found by its id)", () => {
  type Call = { command: string; args?: Record<string, unknown> };
  const tag = (id: string, name: string, type: string, index: number, params: { index: number; value: number }[] = []) =>
    ({ index, name: type, type, enabled: true, external: false, isInstrument: false, params, preset: { id, name, revision: 0, stage: index } });
  const ownStages = (key = 0.5, scale = 1) => [
    tag("user.my-vox", "My Vox", "moshAutoTune", 0, [{ index: 0, value: key }, { index: 1, value: scale }]),
    tag("user.my-vox", "My Vox", "reverb", 1),
  ];
  const LISTED = [
    { name: "mosh-clean-lead-v0", file: "/p/clean.json", source: "bundled", id: "mosh.clean-lead" },
    { name: "mosh-tuned-lead-v0", file: "/p/tuned.json", source: "bundled", id: "mosh.tuned-lead" },
    { name: "user.my-vox", file: "/u/user.my-vox.json", source: "user", id: "user.my-vox", title: "My Vox", valid: true },
  ];
  /** apply_track_preset of the user's file puts the SAVED chain (Key C, Chromatic) on the track. */
  function fake(tracks: Track[], listed: unknown[] = LISTED, refuse: { command: string; paramIndex?: number; error?: string }[] = []) {
    const calls: Call[] = [];
    const live = JSON.parse(JSON.stringify(tracks)) as Track[];
    const x: VocalSetupIO = {
      run: async (command, args = {}) => {
        calls.push({ command, args });
        const refused = refuse.find((r) => r.command === command && (r.paramIndex === undefined || r.paramIndex === args.paramIndex));
        if (refused) return { ok: false, command, error: refused.error ?? "refused" };
        const t = live.find((y) => y.id === args.trackId);
        if (command === "set_plugin_param" && t) {
          const param = t.plugins?.[args.index as number]?.params.find((q) => q.index === args.paramIndex);
          if (param) param.value = args.value as number;
        }
        if (command === "apply_track_preset" && t) {
          const fresh = args.file === "/u/user.my-vox.json" ? ownStages(0, 0) : [tag("mosh.tuned-lead", "Mosh Tuned Lead v0", "moshAutoTune", 0, [{ index: 0, value: 0 }, { index: 1, value: 0 }])];
          t.plugins = [...(t.plugins ?? []).filter((p) => !p.preset), ...fresh] as unknown as Track["plugins"];
          t.plugins!.forEach((p, i) => { p.index = i; });
        }
        return { ok: true, command };
      },
      query: async (command, args) => { calls.push({ command, args }); return { ok: true, command, data: { presets: listed } }; },
      snapshot: () => ({ tracks: live }) as unknown as Snapshot,
      setMonitor: async () => true,
    };
    return { io: x, calls, live };
  }
  const lane = (id: string, plugins: unknown[] = []) => track(id, { plugins: plugins as Track["plugins"] });
  const writes = (calls: Call[]) => calls.filter((c) => c.command !== "list_presets");

  it("a Lead carrying the singer's own preset gives an empty Takes lane the same file, then its Key and Scale", async () => {
    const f = fake([lane("L", ownStages(5 / 11, 1)), lane("T")]);
    expect(await mirrorLeadChain(f.io, "L", "T", f.io.snapshot()!)).toBeNull();
    // ONE undo step: the apply and the two key writes sit inside one batch, opened only
    // after the preset's file was found (list_presets comes first).
    expect(f.calls.map((c) => c.command)).toEqual(["list_presets", "batch_begin", "apply_track_preset", "set_plugin_param", "set_plugin_param", "batch_end"]);
    expect(writes(f.calls)).toEqual([
      { command: "batch_begin", args: { name: "Vocal chain" } },
      { command: "apply_track_preset", args: { trackId: "T", file: "/u/user.my-vox.json" } },
      { command: "set_plugin_param", args: { trackId: "T", index: 0, paramIndex: 0, value: 5 / 11 } },
      { command: "set_plugin_param", args: { trackId: "T", index: 0, paramIndex: 1, value: 1 } },
      { command: "batch_end", args: {} },
    ]);
  });

  it("a Lead whose preset has no AutoTune needs no batch: the apply is the one step", async () => {
    const dry = [tag("user.my-vox", "My Vox", "reverb", 0)];
    const f = fake([lane("L", dry), lane("T")]);
    expect(await mirrorLeadChain(f.io, "L", "T", f.io.snapshot()!)).toBeNull();
    expect(writes(f.calls).map((c) => c.command)).toEqual(["apply_track_preset"]);
  });

  it("Fix it with a Lead key that differs from the saved file is ONE batch, and a refusal takes it back", async () => {
    const takesTuned = [tag("mosh.tuned-lead", "Mosh Tuned Lead v0", "moshAutoTune", 0, [{ index: 0, value: 0 }, { index: 1, value: 0 }])];
    const f = fake([lane("L", ownStages(5 / 11, 1)), lane("T", takesTuned)]);
    expect(await mirrorLeadChain(f.io, "L", "T", f.io.snapshot()!, { replace: true })).toBeNull();
    expect(writes(f.calls).map((c) => c.command)).toEqual(["batch_begin", "apply_track_preset", "set_plugin_param", "set_plugin_param", "batch_end"]);

    // the Scale write is refused after the apply and the Key landed: end the batch, undo it
    const half = fake([lane("L", ownStages(5 / 11, 1)), lane("T", takesTuned)], LISTED, [{ command: "set_plugin_param", paramIndex: 1, error: "frozen" }]);
    expect(await mirrorLeadChain(half.io, "L", "T", half.io.snapshot()!, { replace: true })).toBe("Vocal chain not added to T: frozen");
    expect(writes(half.calls).map((c) => c.command)).toEqual(["batch_begin", "apply_track_preset", "set_plugin_param", "set_plugin_param", "batch_end", "undo"]);

    // the apply itself is refused: nothing landed, so the batch is ended and NOT undone
    const none = fake([lane("L", ownStages(5 / 11, 1)), lane("T", takesTuned)], LISTED, [{ command: "apply_track_preset", error: "recording" }]);
    expect(await mirrorLeadChain(none.io, "L", "T", none.io.snapshot()!, { replace: true })).toBe("Vocal chain not added to T: recording");
    expect(writes(none.calls).map((c) => c.command)).toEqual(["batch_begin", "apply_track_preset", "batch_end"]);

    // a batch that cannot be opened (one is open already): the commands join that step
    const joined = fake([lane("L", ownStages(5 / 11, 1)), lane("T", takesTuned)], LISTED, [{ command: "batch_begin", error: "a batch is already open" }]);
    expect(await mirrorLeadChain(joined.io, "L", "T", joined.io.snapshot()!, { replace: true })).toBeNull();
    expect(writes(joined.calls).map((c) => c.command)).toEqual(["batch_begin", "apply_track_preset", "set_plugin_param", "set_plugin_param"]);
  });

  it("Fix it on a Takes lane already in step sends nothing: no command, no empty batch", async () => {
    const f = fake([lane("L", ownStages(5 / 11, 1)), lane("T", ownStages(5 / 11, 1))]);
    expect(await mirrorLeadChain(f.io, "L", "T", f.io.snapshot()!, { replace: true })).toBeNull();
    expect(f.calls).toEqual([]);
  });

  it("the Lead's Detune goes with its key: the live voice and the kept one are tuned the same", async () => {
    const detuned = (detune: number) => ownStages(0, 0).map((p) => p.type === "moshAutoTune"
      ? { ...p, params: [...p.params, { index: 9, value: detune }] } : p);
    // Lanes that differ in Detune alone are written, when somebody asks for a mirror. (The
    // checklist does not ask for that difference: a knob in Mix is its own track's.)
    const f = fake([lane("L", detuned(0.4)), lane("T", detuned(0.5))]);
    expect(await mirrorLeadChain(f.io, "L", "T", f.io.snapshot()!, { replace: true })).toBeNull();
    expect(writes(f.calls).filter((c) => c.command === "set_plugin_param"))
      .toEqual([{ command: "set_plugin_param", args: { trackId: "T", index: 0, paramIndex: 9, value: 0.4 } }]);
    const same = fake([lane("L", detuned(0.4)), lane("T", detuned(0.4))]);
    expect(await mirrorLeadChain(same.io, "L", "T", same.io.snapshot()!, { replace: true })).toBeNull();
    expect(same.calls).toEqual([]);
  });

  it("the bundled Tuned Lead is still mirrored, and by file stem on an engine that lists no ids", async () => {
    const tunedLead = [tag("mosh.tuned-lead", "Mosh Tuned Lead v0", "moshAutoTune", 0, [{ index: 0, value: 0 }, { index: 1, value: 0 }])];
    const f = fake([lane("L", tunedLead), lane("T")]);
    await mirrorLeadChain(f.io, "L", "T", f.io.snapshot()!);
    expect(writes(f.calls).filter((c) => !c.command.startsWith("batch_"))).toEqual([{ command: "apply_track_preset", args: { trackId: "T", file: "/p/tuned.json" } }]);
    const old = fake([lane("L", tunedLead), lane("T")], LISTED.slice(0, 2).map(({ name, file }) => ({ name, file })));
    await mirrorLeadChain(old.io, "L", "T", old.io.snapshot()!);
    expect(writes(old.calls).filter((c) => !c.command.startsWith("batch_"))).toEqual([{ command: "apply_track_preset", args: { trackId: "T", file: "/p/tuned.json" } }]);
  });

  it("never touches a Takes lane that already has effects, a Lead with no preset, or a Lead with two", async () => {
    for (const tracks of [
      [lane("L", ownStages()), lane("T", [{ index: 0, name: "EQ", type: "eq", enabled: true, external: false, isInstrument: false, params: [] }])],
      [lane("L"), lane("T")],
      [lane("L", [...ownStages(), tag("mosh.clean-lead", "Mosh Clean Lead v0", "compressor", 2)]), lane("T")],
    ]) {
      const f = fake(tracks);
      expect(await mirrorLeadChain(f.io, "L", "T", f.io.snapshot()!)).toBeNull();
      expect(writes(f.calls)).toEqual([]);
    }
  });

  it("replace (the checklist's Fix it) puts the Lead's preset on a Takes lane that carries another", async () => {
    const f = fake([lane("L", ownStages(5 / 11, 1)), lane("T", [tag("mosh.tuned-lead", "Mosh Tuned Lead v0", "moshAutoTune", 0)])]);
    expect(await mirrorLeadChain(f.io, "L", "T", f.io.snapshot()!, { replace: true })).toBeNull();
    expect(writes(f.calls)[1]).toEqual({ command: "apply_track_preset", args: { trackId: "T", file: "/u/user.my-vox.json" } });
    expect(f.live[1]!.plugins!.map((p) => p.preset?.id)).toEqual(["user.my-vox", "user.my-vox"]);
  });

  it("a preset that is no longer in the library is not applied; replace says so by name", async () => {
    const gone = LISTED.slice(0, 2);
    const quiet = fake([lane("L", ownStages()), lane("T")], gone);
    expect(await mirrorLeadChain(quiet.io, "L", "T", quiet.io.snapshot()!)).toBeNull();
    expect(writes(quiet.calls)).toEqual([]);
    const fix = fake([lane("L", ownStages()), lane("T")], gone);
    // Re-specified 2026-12-03: the note also says the way out (the step is otherwise a dead end).
    expect(await mirrorLeadChain(fix.io, "L", "T", fix.io.snapshot()!, { replace: true }))
      .toBe('My Vox is no longer in your presets, so T kept its own sound. Save the Lead\'s chain again as "My Vox" (Preset, in Mix), then press Fix it.');
    expect(writes(fix.calls)).toEqual([]);   // and no batch was opened for it
    // a listed file that no longer reads is not the preset either
    const broken = fake([lane("L", ownStages()), lane("T")], [...gone, { ...LISTED[2]!, valid: false }]);
    expect(await findPresetFileById(broken.io, "user.my-vox")).toBeUndefined();
  });

  it("presetOf is the one preset a track carries, whatever its id", () => {
    expect(presetOf(lane("L", ownStages()))).toEqual({ id: "user.my-vox", name: "My Vox" });
    expect(presetOf(lane("L"))).toBeNull();
    expect(presetOf(undefined)).toBeNull();
    expect(presetOf(lane("L", [...ownStages(), tag("mosh.clean-lead", "c", "eq", 2)]))).toBeNull();
  });

  it("vocalPresetStageIndices lists every preset stage, whichever preset, highest first, and no untagged effect", () => {
    const mixed = [
      { index: 0, name: "Gate", type: "gate", enabled: true, external: false, isInstrument: false, params: [] },
      tag("user.my-vox", "My Vox", "moshAutoTune", 1), tag("mosh.clean-lead", "c", "eq", 2), tag("user.my-vox", "My Vox", "reverb", 3),
    ];
    expect(vocalPresetStageIndices(lane("L", mixed))).toEqual([3, 2, 1]);
    expect(vocalPresetStageIndices(lane("L"))).toEqual([]);
  });
});

describe("setVoiceKey (the key on whatever AutoTune the Lead and Takes carry)", () => {
  type Call = { command: string; args?: Record<string, unknown> };
  const tuner = (index: number, key: number, scale: number, presetId?: string) => ({
    index, name: "Mosh AutoTune", type: "moshAutoTune", enabled: true, external: false, isInstrument: false,
    params: [{ index: 0, value: key }, { index: 1, value: scale }],
    ...(presetId ? { preset: { id: presetId, name: presetId, revision: 0, stage: 0 } } : {}),
  });
  const fx = (index: number) => ({ index, name: "EQ", type: "eq", enabled: true, external: false, isInstrument: false, params: [] });
  function fake(tracks: Track[], refuseNth?: number) {
    const calls: Call[] = [];
    let params = 0;
    const run = async (command: string, args?: Record<string, unknown>): Promise<CommandResult | null> => {
      calls.push({ command, args });
      if (command === "set_plugin_param" && (params += 1) === refuseNth) return { ok: false, command, error: "track is frozen" };
      return { ok: true, command };
    };
    return { calls, io: { run, snapshot: () => ({ tracks }) as unknown as Snapshot }, names: () => calls.map((c) => c.command) };
  }
  const lane = (id: string, plugins: unknown[], over: Partial<Track> = {}) => track(id, { plugins: plugins as Track["plugins"], ...over });
  const A_MINOR = { keyLabel: "A", scale: "Minor" as const };

  it("one batch: Key then Scale on each lane's tuner, at that lane's own index, whatever preset put it there", async () => {
    const f = fake([lane("L", [tuner(0, 0, 0, "user.my-vox")]), lane("T", [fx(0), tuner(1, 0, 0)])]);
    const r = await setVoiceKey(f.io, { leadId: "L", takesId: "T", key: A_MINOR });
    expect(r).toEqual({ ok: true, error: null, wrote: 4, skipped: [] });
    expect(f.calls).toEqual([
      { command: "batch_begin", args: { name: "Vocal key" } },
      { command: "set_plugin_param", args: { trackId: "L", index: 0, paramIndex: 0, value: 9 / 11 } },
      { command: "set_plugin_param", args: { trackId: "L", index: 0, paramIndex: 1, value: 1 } },
      { command: "set_plugin_param", args: { trackId: "T", index: 1, paramIndex: 0, value: 9 / 11 } },
      { command: "set_plugin_param", args: { trackId: "T", index: 1, paramIndex: 1, value: 1 } },
      { command: "batch_end", args: {} },
    ]);
  });

  it("only what differs is written, and with nothing to write no batch is opened at all", async () => {
    const half = fake([lane("L", [tuner(0, 9 / 11, 0)]), lane("T", [tuner(0, 9 / 11, 1)])]);
    expect((await setVoiceKey(half.io, { leadId: "L", takesId: "T", key: A_MINOR })).wrote).toBe(1);
    expect(half.calls.filter((c) => c.command === "set_plugin_param")).toEqual([
      { command: "set_plugin_param", args: { trackId: "L", index: 0, paramIndex: 1, value: 1 } },
    ]);
    const same = fake([lane("L", [tuner(0, 9 / 11, 1)]), lane("T", [tuner(0, 9 / 11, 1)])]);
    expect(await setVoiceKey(same.io, { leadId: "L", takesId: "T", key: A_MINOR })).toEqual({ ok: true, error: null, wrote: 0, skipped: [] });
    expect(same.calls).toEqual([]);
    const none = fake([lane("L", [fx(0)])]);
    expect((await setVoiceKey(none.io, { leadId: "L", key: A_MINOR })).wrote).toBe(0);
    expect(none.calls).toEqual([]);
  });

  it("a frozen lane is left alone and named; the Lead with no Takes lane is written alone", async () => {
    const f = fake([lane("L", [tuner(0, 0, 0)]), lane("T", [tuner(0, 0, 0)], { frozen: true, name: "Takes" })]);
    const r = await setVoiceKey(f.io, { leadId: "L", takesId: "T", key: A_MINOR });
    expect(r.skipped).toEqual(["Takes"]);
    expect(f.calls.filter((c) => c.command === "set_plugin_param").every((c) => c.args?.trackId === "L")).toBe(true);
    const solo = fake([lane("L", [tuner(0, 0, 0)])]);
    expect((await setVoiceKey(solo.io, { leadId: "L", takesId: null, key: A_MINOR })).wrote).toBe(2);
  });

  it("a refusal ends the batch, and undoes it only when something had landed", async () => {
    const first = fake([lane("L", [tuner(0, 0, 0)])], 1);
    expect(await setVoiceKey(first.io, { leadId: "L", key: A_MINOR })).toMatchObject({ ok: false, error: "track is frozen" });
    expect(first.names()).toEqual(["batch_begin", "set_plugin_param", "batch_end"]);          // nothing landed: no undo
    const second = fake([lane("L", [tuner(0, 0, 0)])], 2);
    expect((await setVoiceKey(second.io, { leadId: "L", key: A_MINOR })).ok).toBe(false);
    expect(second.names()).toEqual(["batch_begin", "set_plugin_param", "set_plugin_param", "batch_end", "undo"]);
  });
});

describe("setInputMonitor", () => {
  it("reads applied, deferred and refused answers honestly", async () => {
    const answer = (data: Record<string, unknown> | undefined, ok = true) =>
      async () => ({ ok, command: "set_input_monitor", data, error: ok ? undefined : "nope" }) as CommandResult;
    expect(await setInputMonitor(answer({ applied: true }), "T", "off")).toEqual({ ok: true, deferred: false, reason: null });
    expect(await setInputMonitor(answer({ applied: false, deferred: true }), "T", "off")).toEqual({ ok: true, deferred: true, reason: null });
    // No input feeds the track yet: the engine keeps the mode and writes it before the input
    // is armed. For the caller (the speaker guard above all) that is a mute that landed.
    expect(await setInputMonitor(answer({ applied: false, queued: true, reason: "no input device" }), "T", "off"))
      .toEqual({ ok: true, deferred: false, reason: null });
    expect(await setInputMonitor(answer({ applied: false, reason: "no input device" }), "T", "off"))
      .toEqual({ ok: false, deferred: false, reason: "no input device" });
    expect(await setInputMonitor(answer(undefined, false), "T", "off")).toEqual({ ok: false, deferred: false, reason: "nope" });
  });
});

describe("switchVocalPreset", () => {
  type Call = { command: string; args?: Record<string, unknown> };
  const CLEAN = "/p/mosh-clean-lead-v0.json";
  const TUNED = "/p/mosh-tuned-lead-v0.json";
  const tagged = (id: string, type: string, index: number, stage = index) =>
    ({ index, name: type, type, enabled: true, external: false, isInstrument: false, params: [], preset: { id, name: id, revision: 1, stage } });
  const plain = (type: string, index: number) =>
    ({ index, name: type, type, enabled: true, external: false, isInstrument: false, params: [] });
  const cleanAt = (...indices: number[]) => indices.map((i, s) => tagged("mosh.clean-lead", s === 0 ? "highpass" : "compressor", i, s));
  const tunedStages = () => [tagged("mosh.tuned-lead", "moshAutoTune", 0), tagged("mosh.tuned-lead", "eq", 1), tagged("mosh.tuned-lead", "compressor", 2)];

  /** A fake engine behind VocalSetupIO: remove_plugin re-indexes, apply_track_preset follows
   *  native's one-preset-per-track and keep-the-AutoTune rules, and the snapshot is live,
   *  as `io.run` refreshing after every ok command makes it in the page. */
  function fakeIo(over: { tracks: Track[]; refuse?: (call: Call, nth: number) => string | null; shipped?: string[] }) {
    const calls: Call[] = [];
    const tracks = JSON.parse(JSON.stringify(over.tracks)) as Track[];
    const counts = new Map<string, number>();
    const shipped = over.shipped ?? ["mosh-clean-lead-v0", "mosh-tuned-lead-v0"];
    const io: VocalSetupIO = {
      run: async (command, args = {}) => {
        calls.push({ command, args });
        const nth = (counts.get(command) ?? 0) + 1;
        counts.set(command, nth);
        const refused = over.refuse?.({ command, args }, nth);
        if (refused) return { ok: false, command, error: refused };
        const t = tracks.find((x) => x.id === args.trackId);
        if (command === "remove_plugin") {
          const at = (t?.plugins ?? []).findIndex((p) => p.index === args.index);
          if (!t || at < 0) return { ok: false, command, error: "plugin not found" };
          t.plugins!.splice(at, 1);
          t.plugins!.forEach((p, i) => { p.index = i; });
        }
        if (command === "apply_track_preset") {
          if (!t) return { ok: false, command, error: "no track" };
          // Native's rules in miniature: one preset per track (every tagged row goes, the
          // chain lands where the first of them was, else at the end), and an AutoTune
          // already on the lane is KEPT when the preset has one (its params, key included,
          // are untouched here; the other stages go around it). Exactly the preset already:
          // a no-op.
          const rack = t.plugins ?? [];
          const tuned = args.file === TUNED;
          const id = tuned ? "mosh.tuned-lead" : "mosh.clean-lead";
          const wanted = tuned ? ["moshAutoTune", "eq", "compressor"] : ["highpass", "compressor"];
          if (rack.length === wanted.length && rack.every((p, i) => p.type === wanted[i] && p.preset?.id === id))
            return { ok: true, command, data: { changed: false } };
          const kept = tuned ? (rack.find((p) => p.type === "moshAutoTune" && !!p.preset) ?? rack.find((p) => p.type === "moshAutoTune")) : undefined;
          const going = rack.filter((p) => !!p.preset && p !== kept);
          const remaining = rack.filter((p) => !going.includes(p));
          const fresh = tuned ? tunedStages() : cleanAt(0, 1);
          if (kept) {
            kept.preset = { id, name: id, revision: 1, stage: 0 };
            const at = remaining.indexOf(kept);
            t.plugins = [...remaining.slice(0, at + 1), ...fresh.slice(1), ...remaining.slice(at + 1)] as Track["plugins"];
          } else {
            const at = going.length ? rack.indexOf(going[0]!) : remaining.length;
            t.plugins = [...remaining.slice(0, at), ...fresh, ...remaining.slice(at)] as Track["plugins"];
          }
          t.plugins!.forEach((p, i) => { p.index = i; });
          return { ok: true, command, data: { changed: true, tunerKept: !!kept } };
        }
        return { ok: true, command };
      },
      query: async (command, args) => {
        calls.push({ command, args });
        const all = [{ name: "mosh-clean-lead-v0", file: CLEAN }, { name: "mosh-tuned-lead-v0", file: TUNED }];
        return { ok: true, command, data: { presets: all.filter((p) => shipped.includes(p.name)) } };
      },
      snapshot: () => ({ tracks }) as unknown as Snapshot,
      setMonitor: async () => true,
    };
    return { io, calls, tracks, names: () => calls.map((c) => c.command) };
  }
  const lane = (id: string, plugins: unknown[]) => track(id, { plugins: plugins as Track["plugins"] });

  it("Tuned with a key: one batch, Tuned applied to each lane (it replaces the old chain itself), Key then Scale on that lane's AutoTune", async () => {
    // Takes carries the producer's Gate first, so its AutoTune lands at index 1, not 0.
    const f = fakeIo({ tracks: [lane("L", cleanAt(0, 1)), lane("T", [plain("gate", 0), ...cleanAt(1, 2)])] });
    const r = await switchVocalPreset(f.io, { leadId: "L", takesId: "T", to: "tuned", key: { keyLabel: "F#/Gb", scale: "Major" } });
    expect(r).toEqual({ ok: true, error: null });
    expect(f.calls).toEqual([
      { command: "list_presets", args: { plugin: "track-chain" } },
      { command: "batch_begin", args: { name: "Tuned Lead" } },
      { command: "apply_track_preset", args: { trackId: "L", file: TUNED } },
      { command: "set_plugin_param", args: { trackId: "L", index: 0, paramIndex: 0, value: 6 / 11 } },
      { command: "set_plugin_param", args: { trackId: "L", index: 0, paramIndex: 1, value: 0.5 } },
      { command: "apply_track_preset", args: { trackId: "T", file: TUNED } },
      { command: "set_plugin_param", args: { trackId: "T", index: 1, paramIndex: 0, value: 6 / 11 } },
      { command: "set_plugin_param", args: { trackId: "T", index: 1, paramIndex: 1, value: 0.5 } },
      { command: "batch_end", args: {} },
    ]);
    expect(f.tracks[1]!.plugins!.map((p) => p.type)).toEqual(["gate", "moshAutoTune", "eq", "compressor"]);
  });

  it("a refused batch_begin touches nothing and says Moshi is busy", async () => {
    const f = fakeIo({ tracks: [lane("L", cleanAt(0, 1)), lane("T", cleanAt(0, 1))], refuse: (c) => (c.command === "batch_begin" ? "agent transaction t1 is open" : null) });
    const r = await switchVocalPreset(f.io, { leadId: "L", takesId: "T", to: "tuned" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("middle of something");
    expect(f.names()).toEqual(["list_presets", "batch_begin"]);
  });

  it("a failure before anything landed ends the batch and does NOT undo (that would revert the previous edit)", async () => {
    const f = fakeIo({ tracks: [lane("L", cleanAt(0, 1)), lane("T", cleanAt(0, 1))], refuse: (c) => (c.command === "remove_plugin" ? "plugin is locked" : null) });
    const r = await switchVocalPreset(f.io, { leadId: "L", takesId: "T", to: "clean" });
    expect(r).toEqual({ ok: false, error: "plugin is locked" });
    expect(f.names()).toEqual(["list_presets", "batch_begin", "remove_plugin", "batch_end"]);
    expect(f.names()).not.toContain("undo");
  });

  it("a failed apply after removals ends the batch, then undoes it exactly once", async () => {
    const f = fakeIo({ tracks: [lane("L", tunedStages()), lane("T", tunedStages())], refuse: (c) => (c.command === "apply_track_preset" ? "cannot apply a preset while recording" : null) });
    const r = await switchVocalPreset(f.io, { leadId: "L", takesId: "T", to: "clean" });
    expect(r).toEqual({ ok: false, error: "cannot apply a preset while recording" });
    expect(f.names()).toEqual(["list_presets", "batch_begin", "remove_plugin", "remove_plugin", "remove_plugin", "apply_track_preset", "batch_end", "undo"]);
    expect(f.names().filter((c) => c === "undo")).toHaveLength(1);
  });

  it("going Tuned, a refused apply on the first lane landed nothing: the batch ends and is NOT undone", async () => {
    const f = fakeIo({ tracks: [lane("L", cleanAt(0, 1)), lane("T", cleanAt(0, 1))], refuse: (c) => (c.command === "apply_track_preset" ? "cannot apply a preset while recording" : null) });
    const r = await switchVocalPreset(f.io, { leadId: "L", takesId: "T", to: "tuned" });
    expect(r).toEqual({ ok: false, error: "cannot apply a preset while recording" });
    expect(f.names()).toEqual(["list_presets", "batch_begin", "apply_track_preset", "batch_end"]);
  });

  it("Tuned over a keyed Tuned Lead: no remove_plugin for the tuner, the same AutoTune keeps its key without opts.key", async () => {
    const keyed = () => {
      const rows = tunedStages();
      rows[0] = { ...rows[0]!, params: [
        { index: 0, name: "Key", value: 5 / 11, display: "F" },
        { index: 1, name: "Scale", value: 1, display: "Minor" },
      ] } as typeof rows[0];
      return rows;
    };
    // Lead is a keyed Tuned Lead plus a producer's Gate; Takes is the bare keyed chain.
    const f = fakeIo({ tracks: [lane("L", [...keyed(), plain("gate", 3)]), lane("T", keyed())] });
    const r = await switchVocalPreset(f.io, { leadId: "L", takesId: "T", to: "tuned" });
    expect(r).toEqual({ ok: true, error: null });
    expect(f.names()).not.toContain("remove_plugin");
    expect(f.names()).not.toContain("set_plugin_param");
    for (const t of f.tracks) {
      const tuners = (t.plugins ?? []).filter((p) => p.type === "moshAutoTune");
      expect(tuners).toHaveLength(1);
      expect(tuners[0]!.params.map((q) => q.value)).toEqual([5 / 11, 1]);
    }
  });

  it("a no-op Tuned apply (changed:false) followed by a refused key write does not undo the previous edit", async () => {
    const f = fakeIo({ tracks: [lane("L", tunedStages())], refuse: (c) => (c.command === "set_plugin_param" ? "plugin is locked" : null) });
    const r = await switchVocalPreset(f.io, { leadId: "L", to: "tuned", key: { keyLabel: "D", scale: "Major" } });
    expect(r).toEqual({ ok: false, error: "plugin is locked" });
    expect(f.names()).toEqual(["list_presets", "batch_begin", "apply_track_preset", "set_plugin_param", "batch_end"]);
  });

  /** Tuned Lead stages whose AutoTune already holds `key` (Key and Scale params as native reads them). */
  const keyedTuned = (key: { keyLabel: string; scale: string }) => {
    const [k, sc] = tunerKeyWrites(key as never).map((w) => w.value);
    const stages = tunedStages();
    stages[0] = { ...stages[0]!, params: [{ index: 0, value: k }, { index: 1, value: sc }] as never };
    return stages;
  };

  it("a keyed Tuned Lead switched to Tuned again writes nothing: no set_plugin_param, so no undo step", async () => {
    const D = { keyLabel: "D", scale: "Major" } as const;
    const f = fakeIo({ tracks: [lane("L", keyedTuned(D)), lane("T", keyedTuned(D))] });
    const r = await switchVocalPreset(f.io, { leadId: "L", takesId: "T", to: "tuned", key: D });
    expect(r).toEqual({ ok: true, error: null });
    expect(f.names()).toEqual(["list_presets", "batch_begin", "apply_track_preset", "apply_track_preset", "batch_end"]);
  });

  it("a no-op apply whose key write LANDED, then a refusal on the next lane, undoes the batch", async () => {
    const D = { keyLabel: "D", scale: "Major" } as const;
    const f = fakeIo({
      tracks: [lane("L", keyedTuned({ keyLabel: "A", scale: "Minor" })), lane("T", cleanAt(0, 1))],
      refuse: (c, nth) => (c.command === "apply_track_preset" && nth === 2 ? "track is frozen" : null),
    });
    const r = await switchVocalPreset(f.io, { leadId: "L", takesId: "T", to: "tuned", key: D });
    expect(r).toEqual({ ok: false, error: "track is frozen" });
    expect(f.names()).toEqual(["list_presets", "batch_begin", "apply_track_preset", "set_plugin_param", "set_plugin_param",
      "apply_track_preset", "batch_end", "undo"]);
  });

  it("a failure on the second lane after the first landed still undoes once, after batch_end", async () => {
    const f = fakeIo({ tracks: [lane("L", cleanAt(0, 1)), lane("T", cleanAt(0, 1))], refuse: (c, nth) => (c.command === "apply_track_preset" && nth === 2 ? "busy" : null) });
    const r = await switchVocalPreset(f.io, { leadId: "L", takesId: "T", to: "clean" });
    expect(r.ok).toBe(false);
    expect(f.names().slice(-2)).toEqual(["batch_end", "undo"]);
    expect(f.names().filter((c) => c === "undo")).toHaveLength(1);
  });

  it("a build without the preset file says so and opens no batch", async () => {
    const f = fakeIo({ tracks: [lane("L", cleanAt(0, 1)), lane("T", cleanAt(0, 1))], shipped: ["mosh-clean-lead-v0"] });
    const r = await switchVocalPreset(f.io, { leadId: "L", takesId: "T", to: "tuned" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("doesn't include");
    expect(f.names()).toEqual(["list_presets"]);
  });

  it("a stacked lane (six tuned stages, two AutoTunes) going Tuned ends as ONE chain: apply replaces it and keeps the first AutoTune", async () => {
    const stacked = [...tunedStages(), ...tunedStages()].map((p, i) => ({ ...p, index: i }));
    const f = fakeIo({ tracks: [lane("L", stacked), lane("T", tunedStages())] });
    const r = await switchVocalPreset(f.io, { leadId: "L", takesId: "T", to: "tuned" });
    expect(r.ok).toBe(true);
    expect(f.names()).not.toContain("remove_plugin");
    expect(f.tracks[0]!.plugins!.map((p) => p.type)).toEqual(["moshAutoTune", "eq", "compressor"]);
    expect(f.names()).not.toContain("set_plugin_param");
  });

  it("a stacked lane going Clean is fully cleared, highest index first, before Clean goes on", async () => {
    const stacked = [...tunedStages(), ...tunedStages()].map((p, i) => ({ ...p, index: i }));
    const f = fakeIo({ tracks: [lane("L", stacked)] });
    const r = await switchVocalPreset(f.io, { leadId: "L", to: "clean" });
    expect(r.ok).toBe(true);
    const lead = f.calls.slice(0, f.calls.findIndex((c) => c.command === "apply_track_preset") + 1);
    expect(lead.filter((c) => c.command === "remove_plugin").map((c) => c.args?.index)).toEqual([5, 4, 3, 2, 1, 0]);
    expect(f.tracks[0]!.plugins!.map((p) => p.type)).toEqual(["highpass", "compressor"]);
  });
});

describe("writeTunerKey / tunerKeyWrites (AutoTune's Key and Scale, shared with the first-beat Accept)", () => {
  type Call = { command: string; args?: Record<string, unknown> };
  const recorder = (refuseNth?: number) => {
    const calls: Call[] = [];
    const run = async (command: string, args?: Record<string, unknown>): Promise<CommandResult | null> => {
      calls.push({ command, args });
      return calls.length === refuseNth ? { ok: false, command, error: "track is frozen" } : { ok: true, command };
    };
    return { calls, run };
  };

  it("writes Key then Scale, normalised over 12 and 3 choices", async () => {
    const r = recorder();
    expect(await writeTunerKey(r.run, "L", 2, { keyLabel: "F", scale: "Minor" })).toEqual({ ok: true, error: null, wrote: 2 });
    expect(r.calls).toEqual([
      { command: "set_plugin_param", args: { trackId: "L", index: 2, paramIndex: 0, value: 5 / 11 } },
      { command: "set_plugin_param", args: { trackId: "L", index: 2, paramIndex: 1, value: 1 } },
    ]);
  });

  it("given the stage's current values, only what differs is written (a float32 round trip is not a difference)", async () => {
    expect(tunerKeyWrites({ keyLabel: "F", scale: "Minor" }, { key: Math.fround(5 / 11), scale: 1 })).toEqual([]);
    expect(tunerKeyWrites({ keyLabel: "F", scale: "Minor" }, { key: Math.fround(5 / 11), scale: 0.5 })).toEqual([{ paramIndex: 1, value: 1 }]);
    expect(tunerKeyWrites({ keyLabel: "F", scale: "Minor" }, { key: 0, scale: 1 })).toEqual([{ paramIndex: 0, value: 5 / 11 }]);
    expect(tunerKeyWrites({ keyLabel: "C", scale: "Major" }, { key: 0, scale: 0 })).toEqual([{ paramIndex: 1, value: 0.5 }]);
    // an unknown current value is always written
    expect(tunerKeyWrites({ keyLabel: "F", scale: "Minor" }, { scale: 1 })).toEqual([{ paramIndex: 0, value: 5 / 11 }]);
    expect(tunerKeyWrites({ keyLabel: "B", scale: "Major" })).toEqual([{ paramIndex: 0, value: 1 }, { paramIndex: 1, value: 0.5 }]);

    const r = recorder();
    expect(await writeTunerKey(r.run, "T", 0, { keyLabel: "F", scale: "Minor" }, { key: 5 / 11, scale: 1 })).toEqual({ ok: true, error: null, wrote: 0 });
    expect(r.calls).toEqual([]);
  });

  it("stops at the first refusal with the engine's words and says how many landed", async () => {
    let r = recorder(1);
    expect(await writeTunerKey(r.run, "L", 0, { keyLabel: "F", scale: "Minor" })).toEqual({ ok: false, error: "track is frozen", wrote: 0 });
    expect(r.calls).toHaveLength(1);
    r = recorder(2);
    expect(await writeTunerKey(r.run, "L", 0, { keyLabel: "F", scale: "Minor" })).toEqual({ ok: false, error: "track is frozen", wrote: 1 });
    const dead = async () => null;
    expect(await writeTunerKey(dead, "L", 0, { keyLabel: "F", scale: "Minor" })).toEqual({ ok: false, error: "Couldn't set the key", wrote: 0 });
  });
});
