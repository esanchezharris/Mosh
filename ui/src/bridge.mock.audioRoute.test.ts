import { beforeEach, describe, expect, it } from "vitest";
import {
  __mockOutputHardwareChangedForTests, __mockOutputReturnedForTests, __resetMockForTests, mockExecute, mockOnEvent,
  mockOutputRouteFor, mockSnapshot,
} from "./bridge.mock";
import type { AudioRouteEvent, CommandResult, Snapshot } from "./types";

// Mirrors MoshOps.AudioRoute.cpp: snapshot.audio.outputRoute, the "audio_route" event when
// the route or the open output's name moves, and the intended output -- the device picked
// by hand, which a hardware change does not rewrite.
const exec = (command: string, args: Record<string, unknown> = {}) =>
  mockExecute<CommandResult>({ command, args });
const audio = async () => (await mockSnapshot<Snapshot>()).audio!;

function listen(): { routes: AudioRouteEvent[]; invalidations: () => number; off: () => void } {
  const routes: AudioRouteEvent[] = [];
  let invalidated = 0;
  const off = mockOnEvent("mosh_event", (e) => {
    const event = e as { type: string; payload?: unknown };
    if (event.type === "audio_route") routes.push(event.payload as AudioRouteEvent);
    if (event.type === "snapshot_invalidated") invalidated += 1;
  });
  return { routes, invalidations: () => invalidated, off };
}

describe("bridge mock: the output route", () => {
  beforeEach(() => __resetMockForTests());

  it("derives the route from the output's name", () => {
    expect(mockOutputRouteFor("MacBook Pro Speakers")).toBe("speakers");
    expect(mockOutputRouteFor("Built-in Output")).toBe("speakers");
    expect(mockOutputRouteFor("External Headphones")).toBe("headphones");
    expect(mockOutputRouteFor("Scarlett 2i2")).toBe("unknown");
    expect(mockOutputRouteFor("")).toBe("unknown");
  });

  it("the snapshot carries outputRoute, and no intended output until one is picked", async () => {
    const a = await audio();
    expect(a.outputDevice).toBe("MacBook Pro Speakers");
    expect(a.outputRoute).toBe("speakers");
    expect(a.intendedOutputDevice).toBeUndefined();
  });

  it("set_audio_device changes the route, says so once, and records the intention", async () => {
    const heard = listen();
    expect((await exec("set_audio_device", { outputDevice: "External Headphones" })).ok).toBe(true);
    expect(heard.routes).toEqual([{ outputRoute: "headphones", outputDevice: "External Headphones" }]);
    const a = await audio();
    expect(a.outputRoute).toBe("headphones");
    expect(a.intendedOutputDevice).toBe("External Headphones");

    // The same device again, or an input-only change: nothing moved, so no event.
    await exec("set_audio_device", { outputDevice: "External Headphones" });
    await exec("set_audio_device", { inputDevice: "Scarlett 2i2" });
    expect(heard.routes).toHaveLength(1);
    heard.off();
  });

  it("an unplug moves the open output but not the intended one; the event comes alone", async () => {
    await exec("set_audio_device", { outputDevice: "External Headphones" });
    const heard = listen();

    __mockOutputHardwareChangedForTests("MacBook Pro Speakers");   // headphones pulled
    expect(heard.routes).toEqual([{ outputRoute: "speakers", outputDevice: "MacBook Pro Speakers" }]);
    expect(heard.invalidations()).toBe(0);   // the listener does its own one refresh
    let a = await audio();
    expect(a.outputDevice).toBe("MacBook Pro Speakers");
    expect(a.outputRoute).toBe("speakers");
    expect(a.intendedOutputDevice).toBe("External Headphones");

    __mockOutputHardwareChangedForTests("External Headphones");    // plugged back in
    expect(heard.routes).toHaveLength(2);
    expect(heard.routes[1]).toEqual({ outputRoute: "headphones", outputDevice: "External Headphones" });
    a = await audio();
    expect(a.outputRoute).toBe("headphones");

    __mockOutputHardwareChangedForTests("External Headphones");    // nothing moved
    expect(heard.routes).toHaveLength(2);
    heard.off();
  });

  it("picking the speakers by hand replaces the intention", async () => {
    await exec("set_audio_device", { outputDevice: "External Headphones" });
    await exec("set_audio_device", { outputDevice: "MacBook Pro Speakers" });
    const a = await audio();
    expect(a.intendedOutputDevice).toBe("MacBook Pro Speakers");
    expect(a.outputRoute).toBe("speakers");
  });

  it("a reset forgets the device, the route and the intention", async () => {
    await exec("set_audio_device", { outputDevice: "External Headphones" });
    __resetMockForTests();
    const a = await audio();
    expect(a.outputDevice).toBe("MacBook Pro Speakers");
    expect(a.outputRoute).toBe("speakers");
    expect(a.intendedOutputDevice).toBeUndefined();
  });

  // Friends round 2 (START-speakers): headphones open at launch, never picked by hand. The
  // unplug makes them the intention (native lostOutputToAdopt), so the replug re-opens them.
  it("the lost output becomes the intention, and plugging it back in re-opens it", async () => {
    __mockOutputHardwareChangedForTests("External Headphones");     // open, as at launch
    expect((await audio()).intendedOutputDevice).toBeUndefined();   // opened, never picked
    __mockOutputHardwareChangedForTests("MacBook Pro Speakers");     // pulled: JUCE falls back
    let a = await audio();
    expect(a.outputRoute).toBe("speakers");
    expect(a.intendedOutputDevice).toBe("External Headphones");
    const listed = (await exec("list_audio_devices")).data as { types: { outputs: string[] }[] };
    expect(listed.types[0].outputs).toEqual(["MacBook Pro Speakers"]);   // gone from the list
    const heard = listen();
    __mockOutputReturnedForTests("External Headphones");
    heard.off();
    a = await audio();
    expect(a.outputDevice).toBe("External Headphones");
    expect(heard.routes).toEqual([{ outputRoute: "headphones", outputDevice: "External Headphones" }]);
  });

  it("an intention on file is never replaced by a loss; a returning output that is not it stays closed", async () => {
    await exec("set_audio_device", { outputDevice: "MacBook Pro Speakers" });
    __mockOutputHardwareChangedForTests("External Headphones");
    __mockOutputHardwareChangedForTests("MacBook Pro Speakers");
    expect((await audio()).intendedOutputDevice).toBe("MacBook Pro Speakers");
    __mockOutputReturnedForTests("External Headphones");
    expect((await audio()).outputDevice).toBe("MacBook Pro Speakers");
  });

  // A HEAR click asks for the chosen output back with {restoreIntended:true}; native decides
  // by the automatic restore's rules (audio::restoreOnRequestRefusal): never mid-take.
  it("set_audio_device {restoreIntended} is refused while a take records, and allowed after it", async () => {
    __mockOutputHardwareChangedForTests("External Headphones");
    __mockOutputHardwareChangedForTests("MacBook Pro Speakers");               // pulled: adopted as the intention
    __mockOutputReturnedForTests("External Headphones", { restore: false });   // back, but the restore waits (mid-take)
    await exec("set_transport", { action: "record" });
    const refused = await exec("set_audio_device", { outputDevice: "External Headphones", restoreIntended: true });
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/^A take is recording/);
    expect((await audio()).outputDevice).toBe("MacBook Pro Speakers");          // the device was not re-opened
    await exec("set_transport", { action: "stop" });
    const other = await exec("set_audio_device", { outputDevice: "MacBook Pro Speakers", restoreIntended: true });
    expect(other.ok).toBe(false);                                                // only the chosen output
    const back = await exec("set_audio_device", { outputDevice: "External Headphones", restoreIntended: true });
    expect(back.ok).toBe(true);
    expect((await audio()).outputDevice).toBe("External Headphones");
  });

  it("set_audio_device answers with the selection it opened, route included (as native)", async () => {
    const r = await exec("set_audio_device", { outputDevice: "External Headphones" });
    expect(r.data).toMatchObject({ outputDevice: "External Headphones", outputRoute: "headphones", intendedOutputDevice: "External Headphones" });
  });
});
