// The dev mock's Mosh Gate speaks the engine's shapes (MoshGatePlugin.cpp, contract §
// plugin_meters): the catalog entry, five parameters with their ranges, the moshFx read-out,
// the live meter frame, and a place in a saved track-chain preset.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_TYPES } from "./agent/commands";
import { __resetMockForTests, mockExecute, mockOnEvent, mockSnapshot } from "./bridge.mock";
import type { CommandResult, GateMeter, Plugin, PluginMeterReading, Snapshot, Track } from "./types";

const run = (command: string, args: Record<string, unknown> = {}) => mockExecute<CommandResult>({ command, args });
const snapshot = () => mockSnapshot<Snapshot>();
const trackById = async (id: string): Promise<Track> => (await snapshot()).tracks.find((t) => t.id === id)!;
const rack = async (id: string): Promise<Plugin[]> => (await trackById(id)).plugins ?? [];
const gateOn = async (id: string): Promise<Plugin> => (await rack(id)).find((p) => p.type === "moshGate")!;
async function newTrack(name = "Vox"): Promise<string> {
  return ((await run("create_track", { name, type: "audio" })).data as { trackId: string }).trackId;
}

beforeEach(() => __resetMockForTests());

describe("bridge.mock: Mosh Gate as the engine sends it", () => {
  it("is in the built-in catalog, and in the agent's type list at the same place as the engine's", async () => {
    const listed = ((await run("list_builtins")).data as { plugins: { type: string; name: string; category: string; isInstrument: boolean }[] }).plugins;
    expect(listed.find((p) => p.type === "moshGate")).toEqual({ type: "moshGate", name: "Mosh Gate", category: "Dynamics", isInstrument: false, builtin: true });
    // kBuiltins ends "highpass", "softclip", "moshGate" (builtins.test.ts pins the whole order to the C++ table).
    expect(BUILTIN_TYPES.slice(-3)).toEqual(["highpass", "softclip", "moshGate"]);
  });

  it("loads with five ranged parameters at the engine's defaults and a gate read-out; one undo removes it", async () => {
    const id = await newTrack();
    const loaded = await run("load_builtin", { trackId: id, type: "moshGate" });
    expect(loaded.ok).toBe(true);
    const gate = await gateOn(id);
    expect(gate).toMatchObject({ name: "Mosh Gate", type: "moshGate", builtin: true, external: false, enabled: true, category: "Dynamics" });
    expect(gate.params.map((p) => [p.index, p.name, p.min, p.max])).toEqual([
      [0, "Threshold", -80, 0], [1, "Attack", 0.1, 100], [2, "Hold", 0, 1000], [3, "Release", 5, 2000], [4, "Range", -80, 0],
    ]);
    const phys = gate.params.map((p) => p.min! + p.value * (p.max! - p.min!));
    [-45, 1, 80, 150, -80].forEach((want, i) => expect(phys[i]).toBeCloseTo(want, 9));
    expect(gate.moshFx).toEqual({ kind: "gate", thresholdDb: -45, rangeDb: -80 });
    expect((await run("undo")).ok).toBe(true);
    expect(await rack(id)).toEqual([]);
  });

  it("set_plugin_param moves a gate parameter", async () => {
    const id = await newTrack();
    await run("load_builtin", { trackId: id, type: "moshGate" });
    expect((await run("set_plugin_param", { trackId: id, index: 0, paramIndex: 4, value: 0.75 })).ok).toBe(true);
    expect((await gateOn(id)).params[4]!.value).toBe(0.75);
    expect((await gateOn(id)).params[0]!.value).toBeCloseTo(35 / 80, 12);      // the others stayed
  });
});

describe("bridge.mock: Mosh Gate on the plugin_meters rail", () => {
  let frames: PluginMeterReading[][];
  let off: () => void;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(5_000_000);
    frames = [];
    off = mockOnEvent("mosh_event", (e) => {
      const ev = e as { type: string; payload?: { plugins?: PluginMeterReading[] } };
      if (ev.type === "plugin_meters") frames.push(ev.payload?.plugins ?? []);
    });
  });
  afterEach(() => { off(); __resetMockForTests(); vi.useRealTimers(); });
  const gates = () => frames.map((f) => f.find((m) => m.type === "moshGate") as GateMeter | undefined).filter(Boolean) as GateMeter[];
  const setParam = (trackId: string, paramIndex: number, value: number) => run("set_plugin_param", { trackId, index: 0, paramIndex, value });

  it("reports level, gain and open: open with 0 dB at the lowest threshold, closed at its Range at the highest", async () => {
    const id = (await snapshot()).tracks[0]!.id;         // a seeded track: its level moves while playing
    await run("load_builtin", { trackId: id, type: "moshGate", index: 0 });
    expect((await rack(id))[0]!.type).toBe("moshGate");
    await setParam(id, 0, 0);                            // threshold -80 dBFS: everything opens it
    await run("set_transport", { action: "play" });
    await vi.advanceTimersByTimeAsync(200);
    const open = gates();
    expect(open.length).toBeGreaterThan(3);
    expect(open[0]).toMatchObject({ trackId: id, index: 0, type: "moshGate", seq: 1 });
    expect(open[0]!.itemId).toMatch(/^m\d+$/);
    expect(open.every((m) => m.open && m.gainDb === 0 && m.levelDb > -80 && m.levelDb <= 0)).toBe(true);
    expect(open.map((m) => m.seq)).toEqual(open.map((_, i) => i + 1));

    // Threshold 0 dBFS: the mock's levels never reach it, so the gate is closed, and its
    // gain is the Range it is set to.
    frames.length = 0;
    await setParam(id, 0, 1);
    await setParam(id, 4, 0.5);                          // range -40 dB
    await vi.advanceTimersByTimeAsync(200);
    const closed = gates();
    expect(closed.length).toBeGreaterThan(3);
    expect(closed.some((m) => m.levelDb < 0)).toBe(true);
    // (a frame whose level is exactly 0 dBFS would open it; none of the rest may)
    expect(closed.filter((m) => m.levelDb < -3).every((m) => !m.open && m.gainDb === -40)).toBe(true);
    expect(closed.filter((m) => m.levelDb < -3).length).toBeGreaterThan(0);

    await run("set_transport", { action: "stop" });
    expect(frames[frames.length - 1]).toEqual([]);
  });

  it("a bypassed gate is not on the rail", async () => {
    const id = (await snapshot()).tracks[0]!.id;
    await run("load_builtin", { trackId: id, type: "moshGate", index: 0 });
    await run("set_transport", { action: "play" });
    await vi.advanceTimersByTimeAsync(200);
    expect(gates().length).toBeGreaterThan(3);          // on the rail while it is on
    await run("bypass_plugin", { trackId: id, index: 0, bypassed: true });
    await vi.advanceTimersByTimeAsync(40);              // let a frame in flight pass
    frames.length = 0;
    await vi.advanceTimersByTimeAsync(200);
    expect(gates()).toEqual([]);
  });
});

describe("bridge.mock: Mosh Gate in a track-chain preset", () => {
  it("a chain with a gate saves, and re-applies on another track with the gate's values", async () => {
    const source = await newTrack("Lead");
    await run("load_builtin", { trackId: source, type: "moshGate" });
    await run("load_builtin", { trackId: source, type: "compressor" });
    await run("set_plugin_param", { trackId: source, index: 0, paramIndex: 0, value: 0.6 });
    await run("set_plugin_param", { trackId: source, index: 0, paramIndex: 4, value: 0.7 });
    const saved = await run("save_track_preset", { trackId: source, name: "Gated Lead" });
    expect(saved.ok).toBe(true);
    expect((saved.data as { stages: { processor: string }[] }).stages.map((s) => s.processor)).toEqual(["moshGate", "compressor"]);

    const target = await newTrack("Double");
    const applied = await run("apply_track_preset", { trackId: target, file: (saved.data as { file: string }).file });
    expect(applied.ok).toBe(true);
    const rows = await rack(target);
    expect(rows.map((p) => p.type)).toEqual(["moshGate", "compressor"]);
    expect(rows[0]!.params.map((p) => p.value)).toEqual((await gateOn(source)).params.map((p) => p.value));
    expect(rows[0]!.params[0]!.value).toBe(0.6);
    expect(rows[0]!.params[4]!.value).toBe(0.7);
    expect(rows[0]!.preset).toMatchObject({ id: "user.gated-lead", stage: 0 });
    expect((await run("undo")).ok).toBe(true);
    expect(await rack(target)).toEqual([]);
  });
});
