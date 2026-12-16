import { beforeEach, describe, expect, it } from "vitest";
import { __mockSetTrackChainDefaultForTests, __resetMockForTests, mockExecute, mockSnapshot } from "./bridge.mock";
import type { CommandResult, Plugin, Snapshot } from "./types";
import { mirrorLeadChain, type VocalSetupIO } from "./v3/vocalSetup";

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

  it("a chain with Mosh OTT saves and re-applies with all thirteen of its settings", async () => {
    const source = await newAudioTrack("Ott");
    await run("load_builtin", { trackId: source, type: "moshOTT" });
    // Every parameter off its default, each at a different point.
    const values = Array.from({ length: 13 }, (_, i) => 0.2 + 0.05 * i);
    for (const [paramIndex, value] of values.entries())
      expect((await run("set_plugin_param", { trackId: source, index: 0, paramIndex, value })).ok).toBe(true);
    const saved = await save(source, "Squash");
    expect(saved.ok, saved.error).toBe(true);
    expect((saved.data as { stages: unknown }).stages).toEqual([{ processor: "moshOTT", bypassed: false }]);

    const target = await newAudioTrack("Dub");
    expect((await run("apply_track_preset", { trackId: target, file: (saved.data as { file: string }).file })).ok).toBe(true);
    const [ott] = await rack(target);
    expect(ott!.type).toBe("moshOTT");
    expect(ott!.params).toHaveLength(13);
    ott!.params.forEach((p, i) => expect(p.value, p.name).toBeCloseTo(values[i]!, 6));
    await run("undo");
    expect(await rack(target)).toHaveLength(0);
  });

  it("refuses what a preset cannot hold, in plain words, and saves nothing", async () => {
    const empty = await newAudioTrack("Empty");
    const synth = await newAudioTrack("Keys");
    await run("load_builtin", { trackId: synth, type: "4osc" });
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

// apply_track_preset never stacks (2026-12-02): another preset replaces the one on the
// track, and a rack that already IS the preset is adopted (tagged in place). The native
// half is PRESET-APPLY REPLACE / PRESET-APPLY ADOPT in UserPresetSelfTest.cpp.
describe("bridge.mock — apply_track_preset replaces and adopts like the engine", () => {
  beforeEach(() => __resetMockForTests());

  const save = (trackId: string, name: string) => run("save_track_preset", { trackId, name });
  const apply = (trackId: string, file: string) => run("apply_track_preset", { trackId, file });
  const TUNED = "/presets/track-chain/mosh-tuned-lead-v0.json";
  const tags = async (trackId: string) => (await rack(trackId)).map((p) => `${p.type}@${p.preset?.id ?? ""}`);
  async function trackWithChain(name = "Vox"): Promise<string> {
    const trackId = await newAudioTrack(name);
    await run("load_builtin", { trackId, type: "compressor" });
    await run("load_builtin", { trackId, type: "delay" });
    await run("set_plugin_param", { trackId, index: 0, paramIndex: 2, value: 0.9 });
    return trackId;
  }

  it("another preset replaces every preset stage on the track and keeps the user's own plugin", async () => {
    const source = await trackWithChain("Source");
    const mine = ((await save(source, "Mine")).data as { file: string }).file;
    const trackId = await newAudioTrack();
    await run("load_builtin", { trackId, type: "4bandEq" });
    await apply(trackId, FILE);
    expect(await tags(trackId)).toEqual(["4bandEq@", "highpass@mosh.clean-lead", "compressor@mosh.clean-lead"]);
    const withClean = JSON.stringify(await rack(trackId));

    const swapped = await apply(trackId, mine);
    expect(swapped.data).toMatchObject({ presetId: "user.mine", changed: true, replaced: true, adopted: false });
    expect(await tags(trackId)).toEqual(["4bandEq@", "compressor@user.mine", "delay@user.mine"]);
    expect((await rack(trackId)).map((p) => p.index)).toEqual([0, 1, 2]);

    await run("undo");                                                 // ONE undo: Clean Lead is back exactly
    expect(JSON.stringify(await rack(trackId))).toBe(withClean);
    await run("redo");

    // a leftover of another preset goes too
    await apply(trackId, TUNED);
    expect(await tags(trackId)).toEqual(["4bandEq@", "moshAutoTune@mosh.tuned-lead", "highpass@mosh.tuned-lead", "compressor@mosh.tuned-lead"]);
    await run("remove_plugin", { trackId, index: 2 });
    await apply(trackId, FILE);
    expect(await tags(trackId)).toEqual(["4bandEq@", "highpass@mosh.clean-lead", "compressor@mosh.clean-lead"]);
  });

  it("clicking the preset just saved from this track adopts the chain instead of doubling it", async () => {
    const trackId = await trackWithChain();
    const file = ((await save(trackId, "Night Lead")).data as { file: string }).file;
    await run("rename_track", { trackId, name: "Renamed" });
    const before = await rack(trackId);
    const ids = before.map((p) => p.itemId);

    const adopted = await apply(trackId, file);
    expect(adopted.data).toMatchObject({ presetId: "user.night-lead", changed: true, replaced: false, adopted: true });
    const after = await rack(trackId);
    expect(after).toHaveLength(2);                                     // not four
    expect(after.map((p) => p.itemId)).toEqual(ids);                   // the same plugins, tagged where they stand
    expect(after.map((p) => p.preset)).toEqual([
      { id: "user.night-lead", name: "Night Lead", revision: 0, stage: 0 },
      { id: "user.night-lead", name: "Night Lead", revision: 0, stage: 1 },
    ]);

    const again = await apply(trackId, file);                          // now it is simply the preset: a no-op
    expect(again.data).toMatchObject({ changed: false, replaced: false, adopted: false });

    // exactly one undo step for the adopt, none for the no-op:
    await run("undo");                                                 // one undo takes the tags off…
    expect(JSON.stringify(await rack(trackId))).toBe(JSON.stringify(before));
    await run("undo");                                                 // …and the next reaches the rename
    expect((await snapshot()).tracks.find((t) => t.id === trackId)!.name).toBe("Vox");
  });

  it("does not adopt a chain with other values, or a rack that holds more than the preset", async () => {
    const source = await trackWithChain("Source");
    const file = ((await save(source, "Night Lead")).data as { file: string }).file;

    const other = await newAudioTrack("Other");                        // same effect types, default values
    await run("load_builtin", { trackId: other, type: "compressor" });
    await run("load_builtin", { trackId: other, type: "delay" });
    expect((await apply(other, file)).data).toMatchObject({ changed: true, replaced: false, adopted: false });
    expect(await tags(other)).toEqual(["compressor@", "delay@", "compressor@user.night-lead", "delay@user.night-lead"]);
    await run("undo");
    expect(await tags(other)).toEqual(["compressor@", "delay@"]);

    const longer = await newAudioTrack("Longer");                      // the very same chain behind one more effect
    await run("load_builtin", { trackId: longer, type: "chorus" });
    await run("load_builtin", { trackId: longer, type: "compressor" });
    await run("load_builtin", { trackId: longer, type: "delay" });
    await run("set_plugin_param", { trackId: longer, index: 1, paramIndex: 2, value: 0.9 });
    expect((await apply(longer, file)).data).toMatchObject({ adopted: false });
    expect(await tags(longer)).toEqual(["chorus@", "compressor@", "delay@", "compressor@user.night-lead", "delay@user.night-lead"]);

    // a hand-built Clean Lead IS adopted: bundled presets follow the same rule
    const clean = await newAudioTrack("Clean");
    await apply(clean, FILE);
    const copy = ((await save(clean, "Clean Copy")).data as { file: string }).file;
    const fresh = await newAudioTrack("Fresh");
    await apply(fresh, copy);
    expect(await tags(fresh)).toEqual(["highpass@user.clean-copy", "compressor@user.clean-copy"]);
    // Re-specified 2026-12-03: a rack that IS the clicked preset is adopted whatever tags
    // it carries (it used to be rebuilt as a replace). The same plugins, retagged.
    const ids = (await rack(fresh)).map((p) => p.itemId);
    expect((await apply(fresh, FILE)).data).toMatchObject({ replaced: false, adopted: true });
    expect(await tags(fresh)).toEqual(["highpass@mosh.clean-lead", "compressor@mosh.clean-lead"]);
    expect((await rack(fresh)).map((p) => p.itemId)).toEqual(ids);
  });

  it("a bundled chain plus the producer's own effect, saved and clicked, is adopted, not doubled", async () => {
    const trackId = await newAudioTrack("Lead");
    await apply(trackId, FILE);
    await run("load_builtin", { trackId, type: "moshGate" });
    expect(await tags(trackId)).toEqual(["highpass@mosh.clean-lead", "compressor@mosh.clean-lead", "moshGate@"]);
    const file = ((await save(trackId, "My Lead")).data as { file: string }).file;
    const before = await rack(trackId);

    const adopted = await apply(trackId, file);
    expect(adopted.data).toMatchObject({ presetId: "user.my-lead", changed: true, replaced: false, adopted: true });
    expect(await tags(trackId)).toEqual(["highpass@user.my-lead", "compressor@user.my-lead", "moshGate@user.my-lead"]);   // one Gate
    expect((await rack(trackId)).map((p) => p.itemId)).toEqual(before.map((p) => p.itemId));

    expect((await apply(trackId, file)).data).toMatchObject({ changed: false, adopted: false });   // no second undo step
    await run("undo");                                                 // ONE undo: the old tags are back
    expect(JSON.stringify(await rack(trackId))).toBe(JSON.stringify(before));
  });

  it("the saved preset clicked over its own edited chain replaces the whole rack: no second copy of the added effect", async () => {
    const trackId = await newAudioTrack("Lead");
    await apply(trackId, FILE);
    await run("load_builtin", { trackId, type: "moshGate" });
    const file = ((await save(trackId, "My Lead")).data as { file: string }).file;
    const saved = (await rack(trackId)).map((p) => p.params.map((q) => q.value));
    await run("set_plugin_param", { trackId, index: 2, paramIndex: 0, value: 0.07 });   // a Gate knob moved
    const edited = JSON.stringify(await rack(trackId));
    expect(await tags(trackId)).toEqual(["highpass@mosh.clean-lead", "compressor@mosh.clean-lead", "moshGate@"]);

    const back = await apply(trackId, file);
    expect(back.data).toMatchObject({ presetId: "user.my-lead", changed: true, replaced: true, adopted: false });
    expect(await tags(trackId)).toEqual(["highpass@user.my-lead", "compressor@user.my-lead", "moshGate@user.my-lead"]);   // one Gate, not two
    expect((await rack(trackId)).map((p) => p.params.map((q) => q.value))).toEqual(saved);   // the saved sound
    expect((await rack(trackId)).map((p) => p.index)).toEqual([0, 1, 2]);

    expect((await apply(trackId, file)).data).toMatchObject({ changed: false });   // a no-op now
    await run("undo");                                                 // ONE undo: the edited rack is back
    expect(JSON.stringify(await rack(trackId))).toBe(edited);

    // an untagged rack of the same effects is the producer's own: left alone, preset after it
    const own = await newAudioTrack("Own");
    await run("load_builtin", { trackId: own, type: "highpass" });
    await run("load_builtin", { trackId: own, type: "compressor" });
    await run("load_builtin", { trackId: own, type: "moshGate" });
    expect((await apply(own, file)).data).toMatchObject({ replaced: false, adopted: false });
    expect(await tags(own)).toEqual(["highpass@", "compressor@", "moshGate@",
      "highpass@user.my-lead", "compressor@user.my-lead", "moshGate@user.my-lead"]);
  });
});

// The checklist's "Fix it" for a Lead that carries the singer's own preset
// (vocalSetup.ts mirrorLeadChain with replace) against the mock's real undo history: the
// apply and the Key/Scale writes that follow it are ONE undo step.
describe("bridge.mock — apply_track_preset keeps the AutoTune key (native, 2026-12-14)", () => {
  beforeEach(() => __resetMockForTests());

  const TUNED = "/presets/track-chain/mosh-tuned-lead-v0.json";
  const apply = (trackId: string, file: string) => run("apply_track_preset", { trackId, file });
  const tuners = async (trackId: string) => (await rack(trackId)).filter((p) => p.type === "moshAutoTune");
  const tags = async (trackId: string) => (await rack(trackId)).map((p) => `${p.type}@${p.preset?.id ?? ""}`);
  const param = (p: Plugin | undefined, i: number) => p?.params.find((q) => q.index === i)?.value;
  const setParam = (trackId: string, index: number, paramIndex: number, value: number) =>
    run("set_plugin_param", { trackId, index, paramIndex, value });
  const RETUNE_40 = (40 - 5) / 245;
  const nameOf = async (trackId: string) => (await snapshot()).tracks.find((t) => t.id === trackId)!.name;
  const TUNED_TAGS = ["moshAutoTune@mosh.tuned-lead", "highpass@mosh.tuned-lead", "compressor@mosh.tuned-lead"];

  async function keyedTuned(name = "Lead"): Promise<string> {
    const trackId = await newAudioTrack(name);
    expect((await apply(trackId, TUNED)).ok).toBe(true);
    await setParam(trackId, 0, 0, 5 / 11);    // F
    await setParam(trackId, 0, 1, 1);         // minor
    return trackId;
  }

  it("a keyed Tuned Lead re-applied is a no-op: changed:false, no undo step, one tuner, still F minor", async () => {
    const trackId = await keyedTuned();
    await run("rename_track", { trackId, name: "Lead named" });
    const again = await apply(trackId, TUNED);
    expect(again.ok).toBe(true);
    expect(again.data).toMatchObject({ changed: false, tunerKept: true, keyKept: { root: 5, scale: 2 } });
    const list = await tuners(trackId);
    expect(list).toHaveLength(1);
    expect([param(list[0], 0), param(list[0], 1)]).toEqual([5 / 11, 1]);
    await run("undo");                                   // reaches the rename: the re-apply was no step
    expect(await nameOf(trackId)).toBe("Lead");
  });

  it("Detune is part of the tuning: a detuned Tuned Lead re-applied is a no-op, and an update leaves it alone", async () => {
    const trackId = await keyedTuned();
    await setParam(trackId, 0, 9, 0.4013);                // a slider position between two cents
    const tuner = (await tuners(trackId))[0]!;
    expect(param(tuner, 9)).toBeCloseTo(0.4, 12);         // whole cents, as the engine snaps it
    expect(tuner.params[9]!.display).toBe("-20 cents");
    expect((await apply(trackId, TUNED)).data).toMatchObject({ changed: false, keyKept: { root: 5, scale: 2, detune: -20 } });
    await setParam(trackId, 0, 2, 0.4);
    expect((await apply(trackId, TUNED)).data).toMatchObject({ changed: true, keyKept: { root: 5, scale: 2, detune: -20 } });
    expect([param((await tuners(trackId))[0], 2), param((await tuners(trackId))[0], 9)]).toEqual([RETUNE_40, param(tuner, 9)]);
  });

  it("a saved chain carries its Detune to a NEW tuner, and the song key does not touch it", async () => {
    const source = await keyedTuned("Source");
    await setParam(source, 0, 9, 0.6);
    const file = ((await run("save_track_preset", { trackId: source, name: "Sharp" })).data as { file: string }).file;
    await run("set_key", { tonic: "D", mode: "major" });
    const fresh = await newAudioTrack("Fresh");
    expect((await apply(fresh, file)).data).toMatchObject({ tunerKept: false });
    const t = (await tuners(fresh))[0];
    expect([param(t, 0), param(t, 1), param(t, 9)]).toEqual([2 / 11, 0.5, 0.6]);
    // ...and a bundled chain puts a new one at 0
    const plain = await newAudioTrack("Plain");
    await apply(plain, TUNED);
    expect(param((await tuners(plain))[0], 9)).toBe(0.5);
  });

  it("other AutoTune settings move back in place, the key stays, the same tuner, one undo step", async () => {
    const trackId = await keyedTuned();
    await setParam(trackId, 0, 2, 0.4);
    const itemId = (await tuners(trackId))[0]!.itemId;
    const applied = await apply(trackId, TUNED);
    expect(applied.data).toMatchObject({ changed: true, tunerKept: true, keyKept: { root: 5, scale: 2 } });
    const list = await tuners(trackId);
    expect(list).toHaveLength(1);
    expect(list[0]!.itemId).toBe(itemId);
    expect([param(list[0], 0), param(list[0], 1), param(list[0], 2)]).toEqual([5 / 11, 1, RETUNE_40]);
    expect(await tags(trackId)).toEqual(TUNED_TAGS);
    await run("undo");
    const back = await tuners(trackId);
    expect([param(back[0], 0), param(back[0], 1), param(back[0], 2)]).toEqual([5 / 11, 1, 0.4]);
  });

  it("the user's own AutoTune is taken over, not doubled: tagged in place, key kept, the rest after it", async () => {
    const trackId = await newAudioTrack();
    await run("load_builtin", { trackId, type: "moshAutoTune" });
    await setParam(trackId, 0, 0, 2 / 11);   // D
    await setParam(trackId, 0, 1, 0.5);      // major
    const itemId = (await tuners(trackId))[0]!.itemId;
    const applied = await apply(trackId, TUNED);
    expect(applied.data).toMatchObject({ changed: true, tunerKept: true, keyKept: { root: 2, scale: 1 } });
    const list = await tuners(trackId);
    expect(list).toHaveLength(1);
    expect(list[0]!.itemId).toBe(itemId);
    expect(list[0]!.preset).toMatchObject({ id: "mosh.tuned-lead", stage: 0 });
    expect([param(list[0], 0), param(list[0], 1), param(list[0], 2)]).toEqual([2 / 11, 0.5, RETUNE_40]);
    expect(await tags(trackId)).toEqual(TUNED_TAGS);
    await run("undo");
    expect(await tags(trackId)).toEqual(["moshAutoTune@"]);
  });

  it("a preset without an AutoTune: the user's own tuner stays untouched; a Tuned Lead's tuner goes with it", async () => {
    const mine = await newAudioTrack("Mine");
    await run("load_builtin", { trackId: mine, type: "moshAutoTune" });
    await setParam(mine, 0, 0, 2 / 11);
    const before = JSON.stringify((await tuners(mine))[0]);
    const clean = await apply(mine, FILE);
    expect(clean.data).toMatchObject({ changed: true, tunerKept: false });
    expect(JSON.stringify((await tuners(mine))[0])).toBe(before);
    expect(await tags(mine)).toEqual(["moshAutoTune@", "highpass@mosh.clean-lead", "compressor@mosh.clean-lead"]);

    const lead = await keyedTuned("Lead");
    await apply(lead, FILE);
    expect(await tuners(lead)).toHaveLength(0);
  });

  it("a newly inserted tuner takes the song's explicit key; without one it is the file's C Chromatic", async () => {
    const plain = await newAudioTrack("Plain");
    await apply(plain, TUNED);
    expect([param((await tuners(plain))[0], 0), param((await tuners(plain))[0], 1)]).toEqual([0, 0]);
    await run("set_key", { tonic: "F", mode: "minor" });
    const keyed = await newAudioTrack("Keyed");
    const applied = await apply(keyed, TUNED);
    expect(applied.data).toMatchObject({ tunerKept: false });
    expect([param((await tuners(keyed))[0], 0), param((await tuners(keyed))[0], 1)]).toEqual([5 / 11, 1]);
  });

  it("an automated parameter on the kept tuner is skipped and named, not refused", async () => {
    const trackId = await newAudioTrack();
    await run("load_builtin", { trackId, type: "moshAutoTune" });
    await run("add_automation_point", { trackId, pluginIndex: 0, paramIndex: 2, time: 0, value: 0.5 });
    const retune = param((await tuners(trackId))[0], 2);
    const applied = await apply(trackId, TUNED);
    expect(applied.ok).toBe(true);
    expect(applied.data).toMatchObject({ tunerKept: true, skipped: ["retune"] });
    expect(param((await tuners(trackId))[0], 2)).toBe(retune);
    expect(await tuners(trackId)).toHaveLength(1);
  });
});

describe("bridge.mock — Fix it for a custom preset is one undo step", () => {
  beforeEach(() => __resetMockForTests());

  it("one undo takes the Takes lane back to exactly what it was", async () => {
    const lead = await newAudioTrack("Lead");
    await run("load_builtin", { trackId: lead, type: "moshAutoTune" });
    await run("load_builtin", { trackId: lead, type: "compressor" });
    const file = ((await run("save_track_preset", { trackId: lead, name: "My Vox" })).data as { file: string }).file;
    expect((await run("apply_track_preset", { trackId: lead, file })).data).toMatchObject({ adopted: true });
    // the key moves on the Lead after the save (a beat's key was accepted): F, Minor
    await run("set_plugin_param", { trackId: lead, index: 0, paramIndex: 0, value: 5 / 11 });
    await run("set_plugin_param", { trackId: lead, index: 0, paramIndex: 1, value: 1 });
    await run("set_plugin_param", { trackId: lead, index: 0, paramIndex: 9, value: 0.4 });   // and so does its Detune
    const takes = await newAudioTrack("Takes");
    await run("apply_track_preset", { trackId: takes, file: "/presets/track-chain/mosh-tuned-lead-v0.json" });
    const before = JSON.stringify(await rack(takes));

    let live = await snapshot();
    const io: VocalSetupIO = {
      run: async (command, args) => { const r = await run(command, args ?? {}); live = await snapshot(); return r; },
      query: (command, args) => run(command, args ?? {}),
      snapshot: () => live,
      setMonitor: async () => true,
    };
    expect(await mirrorLeadChain(io, lead, takes, live, { replace: true })).toBeNull();
    const after = await rack(takes);
    expect(after.map((p) => p.preset?.id)).toEqual(["user.my-vox", "user.my-vox"]);
    const tuner = after.find((p) => p.type === "moshAutoTune")!;
    expect(tuner.params.find((q) => q.index === 0)!.value).toBeCloseTo(5 / 11);
    expect(tuner.params.find((q) => q.index === 1)!.value).toBe(1);
    expect(tuner.params.find((q) => q.index === 9)!.value).toBeCloseTo(0.4);

    await run("undo");                                                 // ONE undo, not four
    expect(JSON.stringify(await rack(takes))).toBe(before);
  });

  // Natively the id-less batch is lazy: one that holds nothing is no undo step. The mock
  // used to push its step at batch_begin, so a refused apply left a dead one behind.
  it("a Fix it whose apply is refused leaves no undo step behind", async () => {
    const lead = await newAudioTrack("Lead");
    await run("load_builtin", { trackId: lead, type: "moshAutoTune" });
    const file = ((await run("save_track_preset", { trackId: lead, name: "My Vox" })).data as { file: string }).file;
    await run("apply_track_preset", { trackId: lead, file });
    const takes = await newAudioTrack("Takes");
    await run("rename_track", { trackId: takes, name: "Takes 2" });    // the step an undo must reach

    let live = await snapshot();
    const sent: string[] = [];
    const io: VocalSetupIO = {
      run: async (command, args) => {
        sent.push(command);
        if (command === "apply_track_preset") return { ok: false, command, error: "refused for the test" };
        const r = await run(command, args ?? {}); live = await snapshot(); return r;
      },
      query: (command, args) => run(command, args ?? {}),
      snapshot: () => live,
      setMonitor: async () => true,
    };
    expect(await mirrorLeadChain(io, lead, takes, live, { replace: true })).toBe("Vocal chain not added to Takes 2: refused for the test");
    expect(sent).toEqual(["batch_begin", "apply_track_preset", "batch_end"]);   // the batch really was opened, and nothing undone

    await run("undo");                                                 // reaches the rename, not a dead step
    expect((await snapshot()).tracks.find((t) => t.id === takes)!.name).toBe("Takes");
  });

  it("an empty batch is no undo step and keeps the redo tail; one that changed something is one step", async () => {
    const trackId = await newAudioTrack("Vox");
    await run("rename_track", { trackId, name: "A" });
    await run("rename_track", { trackId, name: "B" });
    await run("undo");                                                 // "B" is now redoable
    const name = async () => (await snapshot()).tracks.find((t) => t.id === trackId)!.name;

    expect((await run("batch_begin", { name: "Nothing" })).ok).toBe(true);
    expect((await run("batch_end")).ok).toBe(true);
    await run("redo");
    expect(await name()).toBe("B");                                    // the redo tail survived the empty batch
    await run("undo");
    await run("undo");
    expect(await name()).toBe("Vox");                                  // two undos reach the start: no dead step in between
    await run("redo");
    expect(await name()).toBe("A");

    await run("batch_begin", { name: "Two renames" });
    await run("rename_track", { trackId, name: "C" });
    await run("rename_track", { trackId, name: "D" });
    await run("batch_end");
    await run("undo");                                                 // a batch that changed something is still ONE step
    expect(await name()).toBe("A");
  });
});

// set_default_track_preset, list_presets' defaultFor and the template that reads them
// mirror native cmdSetDefaultTrackPreset / cmdNewProject (PRESET-DEFAULT and
// PRESET-DEFAULT FALLBACK in UserPresetSelfTest.cpp).
describe("bridge.mock — set_default_track_preset and the vocal template mirror the engine", () => {
  beforeEach(() => __resetMockForTests());

  type Listed = { name: string; file: string; source: string; defaultFor: string[] };
  type Song = { leadTrackId: string; takesTrackId: string; adlibTrackId: string; leadPreset: string; takesPreset: string;
    adlibPreset: string; leadPresetSource: string; adlibPresetSource: string };
  const chains = async () => ((await run("list_presets", { plugin: "track-chain" })).data as { presets: Listed[] }).presets;
  const defaultFor = async () => Object.fromEntries((await chains()).map((p) => [p.name, p.defaultFor]));
  const setDefault = (role: unknown, file: unknown) => run("set_default_track_preset", { role, file });
  const tags = async (trackId: string) => (await rack(trackId)).map((p) => `${p.type}@${p.preset?.id ?? ""}`);
  const newSong = async () => (await run("new_project", { template: "vocal" })).data as Song;
  const TUNED_TAGS = ["moshAutoTune@mosh.tuned-lead", "highpass@mosh.tuned-lead", "compressor@mosh.tuned-lead"];
  const CLEAN_TAGS = ["highpass@mosh.clean-lead", "compressor@mosh.clean-lead"];
  /** Two user presets: "Lead Mine" (compressor, delay) and "Adlib Mine" (chorus). */
  async function twoPresets(): Promise<{ lead: string; adlib: string }> {
    const a = await newAudioTrack("A");
    await run("load_builtin", { trackId: a, type: "compressor" });
    await run("load_builtin", { trackId: a, type: "delay" });
    await run("set_plugin_param", { trackId: a, index: 0, paramIndex: 2, value: 0.9 });
    const b = await newAudioTrack("B");
    await run("load_builtin", { trackId: b, type: "chorus" });
    return {
      lead: ((await run("save_track_preset", { trackId: a, name: "Lead Mine" })).data as { file: string }).file,
      adlib: ((await run("save_track_preset", { trackId: b, name: "Adlib Mine" })).data as { file: string }).file,
    };
  }

  it("sets, reports and clears a default without an undo step", async () => {
    const { lead, adlib } = await twoPresets();
    const trackId = await newAudioTrack("Probe");
    await run("rename_track", { trackId, name: "Probe Renamed" });
    const song = JSON.stringify((await snapshot()).tracks);

    const set = await setDefault("lead", lead);
    expect(set.ok).toBe(true);
    expect(set.data).toEqual({
      role: "lead", changed: true,
      defaults: { lead: { name: "user.lead-mine", title: "Lead Mine", file: lead, source: "user", valid: true }, adlibs: null },
    });
    const log = ((await run("get_command_log", { limit: 1 })).data as { entries: { command: string; undoable: boolean }[] }).entries;
    expect(log[0]).toMatchObject({ command: "set_default_track_preset", undoable: false });
    expect(JSON.stringify((await snapshot()).tracks)).toBe(song);
    expect(await defaultFor()).toEqual({ "mosh-clean-lead-v0": [], "mosh-tuned-lead-v0": [], "user.lead-mine": ["lead"], "user.adlib-mine": [] });

    // a bundled preset can be a default; one preset can hold both roles
    expect((await setDefault("adlibs", FILE)).data).toMatchObject({ defaults: { adlibs: { name: "mosh-clean-lead-v0", source: "bundled" } } });
    expect((await setDefault("adlibs", lead)).ok).toBe(true);
    expect((await defaultFor())["user.lead-mine"]).toEqual(["lead", "adlibs"]);
    expect((await setDefault("adlibs", lead)).data).toMatchObject({ changed: false });
    expect((await setDefault("adlibs", adlib)).ok).toBe(true);

    await run("undo");                                                 // the rename: no default command left a step
    expect((await snapshot()).tracks.find((t) => t.id === trackId)!.name).toBe("Probe");
    expect((await defaultFor())["user.lead-mine"]).toEqual(["lead"]);   // …and undo does not touch the defaults

    const cleared = await setDefault("lead", null);
    expect(cleared.data).toMatchObject({ role: "lead", changed: true, defaults: { lead: null, adlibs: { name: "user.adlib-mine" } } });
    expect((await setDefault("lead", null)).data).toMatchObject({ changed: false });
    expect(await defaultFor()).toMatchObject({ "user.lead-mine": [], "user.adlib-mine": ["adlibs"] });
  });

  it("refuses a role or a file it cannot use, and sets nothing", async () => {
    const { lead } = await twoPresets();
    const refusals: [unknown, unknown, RegExp][] = [
      [undefined, lead, /role must be/],
      ["takes", lead, /role must be/],
      ["lead", 7, /file must be/],
      ["lead", "user.lead-mine.json", /file must be/],
      ["lead", "/somewhere/else/user.lead-mine.json", /not a track preset in the library/],
      ["lead", "/presets/4osc/mosh-bass.json", /not a track preset in the library/],
      ["lead", "/presets-user/track-chain/deeper/user.lead-mine.json", /not a track preset in the library/],
      ["lead", "/presets-user/track-chain/user.never-saved.json", /preset file not found/],
    ];
    for (const [role, file, why] of refusals) {
      const r = await setDefault(role, file);
      expect(r.ok, `${String(role)} ${String(file)}`).toBe(false);
      expect(r.error).toMatch(why);
    }
    expect(Object.values(await defaultFor()).every((roles) => roles.length === 0)).toBe(true);
  });

  it("a new recording song starts with the defaults, on Lead, Takes and Ad-libs", async () => {
    const { lead, adlib } = await twoPresets();
    await setDefault("lead", lead);
    await setDefault("adlibs", adlib);

    const d = await newSong();
    expect([d.leadPreset, d.takesPreset, d.adlibPreset]).toEqual(["user.lead-mine", "user.lead-mine", "user.adlib-mine"]);
    expect([d.leadPresetSource, d.adlibPresetSource]).toEqual(["user-default", "user-default"]);
    expect(await tags(d.leadTrackId)).toEqual(["compressor@user.lead-mine", "delay@user.lead-mine"]);
    expect(await tags(d.takesTrackId)).toEqual(await tags(d.leadTrackId));
    expect((await rack(d.leadTrackId))[0]!.params[2]!.value).toBeCloseTo(0.9);   // the saved value, not the default
    expect(await tags(d.adlibTrackId)).toEqual(["chorus@user.adlib-mine"]);
    expect((await defaultFor())["user.lead-mine"]).toEqual(["lead"]);   // a new song changes no default

    await setDefault("lead", null);
    const back = await newSong();
    expect([back.leadPreset, back.takesPreset, back.leadPresetSource]).toEqual(["mosh.tuned-lead", "mosh.tuned-lead", "bundled"]);
    expect([back.adlibPreset, back.adlibPresetSource]).toEqual(["user.adlib-mine", "user-default"]);
    expect(await tags(back.leadTrackId)).toEqual(TUNED_TAGS);
  });

  it("a default that names nothing falls back to the bundled chain and says so", async () => {
    const { adlib } = await twoPresets();
    await setDefault("adlibs", adlib);
    __mockSetTrackChainDefaultForTests("lead", "user.gone");           // what a stale defaults.json holds

    const d = await newSong();
    expect([d.leadPreset, d.takesPreset, d.leadPresetSource]).toEqual(["mosh.tuned-lead", "mosh.tuned-lead", "bundled-fallback"]);
    expect([d.adlibPreset, d.adlibPresetSource]).toEqual(["user.adlib-mine", "user-default"]);
    expect(await tags(d.leadTrackId)).toEqual(TUNED_TAGS);
    expect(await tags(d.takesTrackId)).toEqual(TUNED_TAGS);
    // set_default reports the dangling role as null
    expect((await setDefault("adlibs", adlib)).data).toMatchObject({ defaults: { lead: null } });

    __mockSetTrackChainDefaultForTests("adlibs", "user.also-gone");
    const both = await newSong();
    expect([both.leadPresetSource, both.adlibPresetSource]).toEqual(["bundled-fallback", "bundled-fallback"]);
    expect(await tags(both.adlibTrackId)).toEqual(CLEAN_TAGS);
  });

  it("deleting the default preset clears the role, so the next song is plain bundled", async () => {
    const { lead, adlib } = await twoPresets();
    await setDefault("lead", lead);
    await setDefault("adlibs", lead);
    expect((await run("delete_track_preset", { file: adlib })).data).toMatchObject({ clearedDefaults: [] });
    const gone = await run("delete_track_preset", { file: lead });
    expect(gone.data).toMatchObject({ clearedDefaults: ["lead", "adlibs"] });
    const d = await newSong();
    expect([d.leadPreset, d.leadPresetSource, d.adlibPreset, d.adlibPresetSource]).toEqual(["mosh.tuned-lead", "bundled", "mosh.clean-lead", "bundled"]);
  });
});
