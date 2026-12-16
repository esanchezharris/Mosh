import { beforeEach, describe, expect, it } from "vitest";
import { executeCommand } from "./bridge";
import { __resetMockForTests } from "./bridge.mock";
import { useStore } from "./store";
import type { CommandResult } from "./types";

// Detune is one setting for the vocal loop's Lead / Takes pair (owner, 2026-12-16), as in
// MoshOps::linkedDetuneTuner; the native half is StartFlowSelfTest's DETUNE LINK checks.

const exec = (command: string, args: Record<string, unknown> = {}) =>
  executeCommand<CommandResult<Record<string, unknown>>>({ command, args });
const snap = async () => { await useStore.getState().refresh(); return useStore.getState().snapshot!; };
const tuner = async (trackId: string) => {
  const plugins = (await snap()).tracks.find((t) => t.id === trackId)!.plugins ?? [];
  const at = plugins.findIndex((p) => p.type === "moshAutoTune");
  return { index: plugins[at]?.index ?? at, params: plugins[at]?.params ?? [] };
};
const value = async (trackId: string, id: string) =>
  (await tuner(trackId)).params.find((p) => p.name.toLowerCase().startsWith(id))?.value;
const set = async (trackId: string, paramIndex: number, v: number, gesture?: string) =>
  exec("set_plugin_param", { trackId, index: (await tuner(trackId)).index, paramIndex, value: v, ...(gesture ? { gesture } : {}) });

describe("a Detune set on one vocal lane is on the other", () => {
  let lead = "", takes = "", other = "";
  beforeEach(async () => {
    __resetMockForTests();
    const make = async (name: string) => (await exec("create_track", { name })).data!.trackId as string;
    lead = await make("Lead vocal"); other = await make("Ad-libs");
    takes = (await exec("loop_setup", { trackId: lead })).data!.takesTrackId as string;
    for (const trackId of [lead, takes, other])
      expect((await exec("load_builtin", { trackId, type: "moshAutoTune", index: 0 })).ok).toBe(true);
    expect(await value(lead, "detune")).toBe(0.5);
  });

  it("both ways round, a drag is one undo step, and a track outside the pair is untouched", async () => {
    const first = await set(takes, 9, 0.4, "drag");
    expect(first.data?.linkedTrackId).toBe(lead);
    await set(takes, 9, 0.35, "drag");
    expect([await value(lead, "detune"), await value(takes, "detune"), await value(other, "detune")]).toEqual([0.35, 0.35, 0.5]);
    await exec("undo");
    expect([await value(lead, "detune"), await value(takes, "detune")]).toEqual([0.5, 0.5]);
    expect((await set(lead, 9, 0.6)).data?.linkedTrackId).toBe(takes);
    expect(await value(takes, "detune")).toBe(0.6);
    expect((await set(other, 9, 0.1)).data?.linkedTrackId).toBeUndefined();
    expect(await value(lead, "detune")).toBe(0.6);
  });

  it("links nothing else", async () => {
    const before = await value(takes, "retune");
    expect((await set(lead, 2, 0.9)).data?.linkedTrackId).toBeUndefined();
    expect(await value(lead, "retune")).not.toBe(before);
    expect(await value(takes, "retune")).toBe(before);
  });

  it("not in a multiplayer session, where a person holds one track at a time", async () => {
    expect((await exec("mp_create_session", {})).ok).toBe(true);
    expect((await set(takes, 9, 0.4)).data?.linkedTrackId).toBeUndefined();
    expect([await value(lead, "detune"), await value(takes, "detune")]).toEqual([0.5, 0.4]);
  });

  it("a new AutoTune on one lane starts at the other lane's Detune", async () => {
    await set(takes, 9, 0.35);
    expect((await exec("remove_plugin", { trackId: lead, index: (await tuner(lead)).index })).ok).toBe(true);
    expect((await exec("load_builtin", { trackId: lead, type: "moshAutoTune" })).ok).toBe(true);
    expect(await value(lead, "detune")).toBe(0.35);
    expect((await exec("remove_plugin", { trackId: other, index: (await tuner(other)).index })).ok).toBe(true);
    expect((await exec("load_builtin", { trackId: other, type: "moshAutoTune" })).ok).toBe(true);
    expect(await value(other, "detune")).toBe(0.5);
  });
});
