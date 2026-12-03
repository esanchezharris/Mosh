import { beforeEach, describe, expect, it } from "vitest";
import { __resetMockForTests, mockExecute, mockSnapshot } from "./bridge.mock";
import type { CommandResult, Plugin, Snapshot } from "./types";

// The mock's apply_track_preset mirrors native cmdApplyTrackPreset's CONTRACT (the same
// refusals, one undo step, ownership tags, no duplicate on re-apply). The native half —
// that the chain really is those DSP stages with those values — is proven in
// src/app/selftest/VocalPresetSelfTest.cpp, not here.

const run = (command: string, args: Record<string, unknown> = {}) => mockExecute<CommandResult>({ command, args });
const snapshot = () => mockSnapshot<Snapshot>();
const FILE = "/presets/track-chain/mosh-clean-lead-v0.json";

async function newAudioTrack(name = "Vox"): Promise<string> {
  const r = await run("create_track", { name });
  expect(r.ok).toBe(true);
  return (r.data as { trackId: string }).trackId;
}
async function rack(trackId: string): Promise<Plugin[]> {
  return (await snapshot()).tracks.find((t) => t.id === trackId)!.plugins ?? [];
}
const owned = (plugins: Plugin[]) => plugins.filter((p) => p.preset?.id === "mosh.clean-lead");

describe("bridge.mock — apply_track_preset mirrors the engine", () => {
  beforeEach(() => __resetMockForTests());

  it("the library lists the bundled track-chain preset under its own key", async () => {
    const listed = await run("list_presets", { plugin: "track-chain" });
    expect(listed.ok).toBe(true);
    const presets = (listed.data as { presets: { plugin: string; name: string; file: string }[] }).presets;
    expect(presets).toEqual([
      { plugin: "track-chain", name: "mosh-clean-lead-v0", file: FILE, source: "bundled",
        valid: true, id: "mosh.clean-lead", title: "Mosh Clean Lead v0", defaultFor: [] },
      { plugin: "track-chain", name: "mosh-tuned-lead-v0", file: "/presets/track-chain/mosh-tuned-lead-v0.json", source: "bundled",
        valid: true, id: "mosh.tuned-lead", title: "Mosh Tuned Lead v0", defaultFor: [] },
    ]);
    // an instrument patch entry keeps its four fields: the extras are track-chain only
    const all = (await run("list_presets")).data as { presets: Record<string, unknown>[] };
    const patch = all.presets.find((p) => p.plugin === "4osc")!;
    expect(Object.keys(patch).sort()).toEqual(["file", "name", "plugin", "source"]);
    // bundled first, then the user's
    const sources = all.presets.map((p) => p.source);
    expect(sources.indexOf("user")).toBeGreaterThan(sources.lastIndexOf("bundled"));
    // …and the instrument pickers, which filter by their own key, never see it
    const fosc = (await run("list_presets", { plugin: "4osc" })).data as { presets: { plugin: string }[] };
    expect(fosc.presets.every((p) => p.plugin === "4osc")).toBe(true);
  });

  it("applies the whole chain as one undo step: high-pass then compressor, tagged, with every parameter", async () => {
    const trackId = await newAudioTrack();
    expect(await rack(trackId)).toHaveLength(0);                       // anti-vacuity baseline

    const applied = await run("apply_track_preset", { trackId, file: FILE });
    expect(applied.ok).toBe(true);
    expect(applied.data).toMatchObject({ presetId: "mosh.clean-lead", name: "Mosh Clean Lead v0", revision: 0, changed: true, replaced: false });

    const rows = owned(await rack(trackId));
    expect(rows.map((p) => p.type)).toEqual(["highpass", "compressor"]);
    expect(rows.map((p) => p.preset?.stage)).toEqual([0, 1]);
    expect(rows.every((p) => p.enabled && p.builtin && !p.isInstrument)).toBe(true);
    expect(rows[0]!.params.map((p) => p.display)).toEqual(["80 Hz"]);
    expect(rows[1]!.params).toHaveLength(6);                          // native has six; the trim is the fifth
    expect(rows[1]!.params[1]!.display).toBe("2.50 : 1");

    expect((await run("undo")).ok).toBe(true);
    expect(await rack(trackId)).toHaveLength(0);                       // ONE undo removes both stages
  });

  it("re-applying an untouched preset is a no-op that leaves no undo step", async () => {
    const trackId = await newAudioTrack();
    await run("rename_track", { trackId, name: "Lead" });
    await run("apply_track_preset", { trackId, file: FILE });

    const again = await run("apply_track_preset", { trackId, file: FILE });
    expect(again.ok).toBe(true);
    expect((again.data as { changed: boolean }).changed).toBe(false);
    expect(owned(await rack(trackId))).toHaveLength(2);                // not four

    await run("undo");                                                 // undoes the ONE apply…
    expect(await rack(trackId)).toHaveLength(0);
    await run("undo");                                                 // …and this reaches the rename
    expect((await snapshot()).tracks.find((t) => t.id === trackId)!.name).not.toBe("Lead");
  });

  it("re-applying over an edited chain replaces only the preset's own rows and keeps the user's plugin", async () => {
    const trackId = await newAudioTrack();
    expect((await run("load_builtin", { trackId, type: "4bandEq" })).ok).toBe(true);
    await run("apply_track_preset", { trackId, file: FILE });
    const comp = owned(await rack(trackId))[1]!;
    const presetAttack = comp.params[2]!.value;
    await run("set_plugin_param", { trackId, index: comp.index, paramIndex: 2, value: 0.9 });
    expect(owned(await rack(trackId))[1]!.params[2]!.value).toBeCloseTo(0.9);

    const reset = await run("apply_track_preset", { trackId, file: FILE });
    expect(reset.data).toMatchObject({ changed: true, replaced: true });
    const after = await rack(trackId);
    expect(after.map((p) => p.type)).toEqual(["4bandEq", "highpass", "compressor"]);
    expect(after.map((p) => p.index)).toEqual([0, 1, 2]);
    expect(owned(after)[1]!.params[2]!.value).toBeCloseTo(presetAttack);
    expect(after[0]!.preset).toBeUndefined();                          // the user's EQ is never adopted
  });

  it("refuses, without mutating, everything the engine refuses", async () => {
    const audio = await newAudioTrack();
    const synth = await newAudioTrack("Keys");
    await run("load_builtin", { trackId: synth, type: "4osc" });
    const before = JSON.stringify((await snapshot()).tracks);

    const cases: [Record<string, unknown>, RegExp][] = [
      [{ file: FILE }, /trackId is required/],
      [{ trackId: "nope", file: FILE }, /no track/],
      [{ trackId: synth, file: FILE }, /hosts an instrument/],
      [{ trackId: audio, file: "/presets/4osc/mosh-bass.json" }, /preset file not found/],
      [{ trackId: audio, file: "" }, /preset file not found/],
    ];
    for (const [args, why] of cases) {
      const r = await run("apply_track_preset", args);
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(why);
    }
    expect(JSON.stringify((await snapshot()).tracks)).toBe(before);
  });

  it("the instrument seam refuses a track-chain file by name", async () => {
    const synth = await newAudioTrack("Keys");
    await run("load_builtin", { trackId: synth, type: "4osc" });
    const r = await run("load_preset", { trackId: synth, file: FILE });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/track preset/);
  });
});

// save_track_preset / delete_track_preset mirror native cmdSaveTrackPreset and
// cmdDeleteTrackPreset: the same refusals, nothing in the song changes, and a taken name
// comes back with data the menu can offer Replace from. That the saved FILE re-applies
// exactly is the native selftest's (UserPresetSelfTest.cpp PRESET-SAVE).
describe("bridge.mock — save_track_preset and delete_track_preset mirror the engine", () => {
  beforeEach(() => __resetMockForTests());

  type Listed = { plugin: string; name: string; file: string; source: string; id?: string; title?: string; valid?: boolean };
  const chains = async () =>
    ((await run("list_presets", { plugin: "track-chain" })).data as { presets: Listed[] }).presets;
  const userChains = async () => (await chains()).filter((p) => p.source === "user");
  const save = (trackId: string, name: unknown, extra: Record<string, unknown> = {}) =>
    run("save_track_preset", { trackId, name, ...extra });
  /** A track with a compressor (attack moved) and a bypassed delay. */
  async function trackWithChain(name = "Vox"): Promise<string> {
    const trackId = await newAudioTrack(name);
    await run("load_builtin", { trackId, type: "compressor" });
    await run("load_builtin", { trackId, type: "delay" });
    await run("set_plugin_param", { trackId, index: 0, paramIndex: 2, value: 0.9 });
    await run("bypass_plugin", { trackId, index: 1, bypassed: true });
    return trackId;
  }

  it("saves the chain under the name's slug and changes nothing in the song", async () => {
    const trackId = await trackWithChain();
    expect((await rack(trackId)).map((p) => p.enabled)).toEqual([true, false]);   // the bypass landed
    const before = JSON.stringify((await snapshot()).tracks);
    expect(await userChains()).toEqual([]);                                       // anti-vacuity baseline

    const saved = await save(trackId, "  My Vox!  ");
    expect(saved.ok).toBe(true);
    expect(saved.data).toEqual({
      id: "user.my-vox", name: "My Vox!", file: "/presets-user/track-chain/user.my-vox.json",
      revision: 0, overwritten: false,
      stages: [{ processor: "compressor", bypassed: false }, { processor: "delay", bypassed: true }],
    });
    expect(JSON.stringify((await snapshot()).tracks)).toBe(before);               // no retagging, no edit

    const log = ((await run("get_command_log", { limit: 1 })).data as { entries: { command: string; undoable: boolean }[] }).entries;
    expect(log[0]).toMatchObject({ command: "save_track_preset", undoable: false });
    await run("undo");                                                            // reaches the bypass, not a save step
    expect((await rack(trackId)).map((p) => p.enabled)).toEqual([true, true]);

    const listed = await chains();
    expect(listed.map((p) => p.source)).toEqual(["bundled", "bundled", "user"]);
    expect(listed[2]).toEqual({
      plugin: "track-chain", name: "user.my-vox", file: "/presets-user/track-chain/user.my-vox.json", source: "user",
      valid: true, id: "user.my-vox", title: "My Vox!", defaultFor: [],
    });
  });

  it("a saved preset applies to another track as one undo step with the saved values", async () => {
    const source = await trackWithChain();
    const file = ((await save(source, "Night Lead")).data as { file: string }).file;
    await run("set_plugin_param", { trackId: source, index: 0, paramIndex: 2, value: 0.1 });   // later edits are not in the file

    const target = await newAudioTrack("Dub");
    const applied = await run("apply_track_preset", { trackId: target, file });
    expect(applied.ok).toBe(true);
    expect(applied.data).toMatchObject({ presetId: "user.night-lead", name: "Night Lead", revision: 0, changed: true, replaced: false });
    const rows = await rack(target);
    expect(rows.map((p) => p.type)).toEqual(["compressor", "delay"]);
    expect(rows.map((p) => p.enabled)).toEqual([true, false]);
    expect(rows[0]!.params[2]!.value).toBeCloseTo(0.9);
    expect(rows.map((p) => p.preset)).toEqual([
      { id: "user.night-lead", name: "Night Lead", revision: 0, stage: 0 },
      { id: "user.night-lead", name: "Night Lead", revision: 0, stage: 1 },
    ]);
    expect((await rack(source)).every((p) => p.preset === undefined)).toBe(true);  // saving tagged nothing

    const again = await run("apply_track_preset", { trackId: target, file });
    expect((again.data as { changed: boolean }).changed).toBe(false);
    expect(await rack(target)).toHaveLength(2);
    await run("undo");
    expect(await rack(target)).toHaveLength(0);
  });

  it("refuses what a preset cannot hold, in plain words, and saves nothing", async () => {
    const empty = await newAudioTrack("Empty");
    const synth = await newAudioTrack("Keys");
    await run("load_builtin", { trackId: synth, type: "4osc" });
    const ott = await newAudioTrack("Ott");
    await run("load_builtin", { trackId: ott, type: "moshOTT" });
    const third = await newAudioTrack("Third");
    await run("load_builtin", { trackId: third, type: "compressor" });
    const catalog = ((await run("list_plugins")).data as { plugins: { id: string; name: string; isInstrument: boolean }[] }).plugins;
    const effect = catalog.find((p) => !p.isInstrument)!;
    expect((await run("load_plugin", { trackId: third, pluginId: effect.id })).ok).toBe(true);
    const automated = await newAudioTrack("Auto");
    await run("load_builtin", { trackId: automated, type: "delay" });
    await run("add_automation_point", { trackId: automated, pluginIndex: 0, paramIndex: 0, time: 1, value: 0.5 });
    const autoParam = (await rack(automated))[0]!.params[0]!.name;
    const limiter = await newAudioTrack("Limit");
    await run("load_builtin", { trackId: limiter, type: "compressor" });
    await run("set_plugin_param", { trackId: limiter, index: 0, paramIndex: 1, value: 0 });
    const full = await newAudioTrack("Full");
    for (let i = 0; i < 9; ++i) await run("load_builtin", { trackId: full, type: "phaser" });
    const good = await trackWithChain("Good");
    const before = JSON.stringify((await snapshot()).tracks);

    const cases: [Record<string, unknown>, string | RegExp][] = [
      [{ name: "x" }, /trackId is required/],
      [{ trackId: "nope", name: "x" }, "no track: nope"],
      [{ trackId: synth, name: "x" }, /hosts an instrument/],
      [{ trackId: good }, "give the preset a name"],
      [{ trackId: good, name: "   " }, "give the preset a name"],
      [{ trackId: good, name: 7 }, "give the preset a name"],
      [{ trackId: good, name: "n".repeat(65) }, "a preset name is at most 64 characters"],
      [{ trackId: empty, name: "x" }, "Can't save: this track has no effects yet."],
      [{ trackId: full, name: "x" }, "Can't save: this track has 9 effects and a preset holds at most 8."],
      [{ trackId: third, name: "x" }, `Can't save: ${effect.name} is a third-party plugin. Presets hold Mosh's built-in effects only.`],
      [{ trackId: ott, name: "x" }, "Can't save: Mosh OTT can't be saved in a preset yet. Take it off the track, save, and add it back."],
      [{ trackId: automated, name: "x" }, `Can't save: ${autoParam} on Delay is automated`],
      [{ trackId: limiter, name: "x" }, /^Can't save: the Compressor's ratio is at its maximum \(infinity to 1\)/],
    ];
    for (const [args, why] of cases) {
      const r = await run("save_track_preset", args);
      expect(r.ok, JSON.stringify(args)).toBe(false);
      if (typeof why === "string") expect(r.error).toBe(why);
      else expect(r.error).toMatch(why);
    }
    expect(await userChains()).toEqual([]);
    expect(JSON.stringify((await snapshot()).tracks)).toBe(before);
    expect((await save(good, "n".repeat(64))).ok).toBe(true);            // the limit itself is fine
  });

  it("a taken name is refused with what the menu needs to offer Replace, and overwrite replaces it", async () => {
    const trackId = await trackWithChain();
    expect((await save(trackId, "My Vox")).ok).toBe(true);

    // a different display name with the same slug collides, as in the engine
    const clash = await save(trackId, "my vox!");
    expect(clash.ok).toBe(false);
    expect(clash.error).toBe("preset exists: My Vox");
    expect(clash.data).toEqual({ exists: true, existingTitle: "My Vox", id: "user.my-vox", file: "/presets-user/track-chain/user.my-vox.json" });
    expect((await userChains()).map((p) => p.title)).toEqual(["My Vox"]);

    await run("bypass_plugin", { trackId, index: 0, bypassed: true });
    const replaced = await save(trackId, "my vox!", { overwrite: true });
    expect(replaced.data).toMatchObject({ id: "user.my-vox", name: "my vox!", revision: 1, overwritten: true,
      stages: [{ processor: "compressor", bypassed: true }, { processor: "delay", bypassed: true }] });
    expect((await userChains()).map((p) => p.title)).toEqual(["my vox!"]);       // one file, not two

    // overwrite on a free name is an ordinary first save
    expect((await save(trackId, "Other", { overwrite: true })).data).toMatchObject({ revision: 0, overwritten: false });
    // a name with nothing to keep still saves, under the engine's hash slug
    expect((await save(trackId, "!!!")).data).toMatchObject({ id: "user.preset-2d53a722" });
  });

  it("deletes only the user's own preset files", async () => {
    const trackId = await trackWithChain();
    const file = ((await save(trackId, "Gone Soon")).data as { file: string }).file;
    const keep = ((await save(trackId, "Keeper")).data as { file: string }).file;
    const before = JSON.stringify((await snapshot()).tracks);

    const refusals: [unknown, string | RegExp][] = [
      [undefined, /file is required/],
      ["user.gone-soon.json", /file is required/],
      [FILE, "Built-in presets can't be deleted."],
      ["/presets/4osc/mosh-bass.json", "Built-in presets can't be deleted."],
      ["/presets-user/4osc/user.gone-soon.json", /not a preset in your library/],
      ["/presets-user/track-chain/deeper/user.gone-soon.json", /not a preset in your library/],
      ["/presets-user/track-chain/user.gone-soon.txt", /not a preset in your library/],
      ["/presets-user/track-chain/user.never-saved.json", /preset file not found/],
    ];
    for (const [arg, why] of refusals) {
      const r = await run("delete_track_preset", arg === undefined ? {} : { file: arg });
      expect(r.ok, String(arg)).toBe(false);
      if (typeof why === "string") expect(r.error).toBe(why);
      else expect(r.error).toMatch(why);
    }
    expect((await chains()).map((p) => p.name)).toEqual(["mosh-clean-lead-v0", "mosh-tuned-lead-v0", "user.gone-soon", "user.keeper"]);

    const gone = await run("delete_track_preset", { file });
    expect(gone.ok).toBe(true);
    expect(gone.data).toEqual({ file, name: "Gone Soon", clearedDefaults: [] });
    const log = ((await run("get_command_log", { limit: 1 })).data as { entries: { command: string; undoable: boolean }[] }).entries;
    expect(log[0]).toMatchObject({ command: "delete_track_preset", undoable: false });
    expect((await userChains()).map((p) => p.file)).toEqual([keep]);
    expect(JSON.stringify((await snapshot()).tracks)).toBe(before);

    // gone means gone: it cannot be applied or deleted again
    expect((await run("apply_track_preset", { trackId, file })).error).toMatch(/preset file not found/);
    expect((await run("delete_track_preset", { file })).error).toMatch(/preset file not found/);
  });
});
