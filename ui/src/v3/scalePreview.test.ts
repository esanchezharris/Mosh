import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandResult, Transport } from "../types";
import type { BeatKey } from "./beatSuggest";
import { __resetScalePreviewForTests, hearScale, sameScaleKey, scaleTransportStopped, stopScale, useScalePreview, type ScaleIO } from "./scalePreview";

// "Hear the scale" against a scripted engine: what it sends, when it starts and stops the
// transport, and when the button flips back.

type Call = [string, Record<string, unknown>];

function makeIO(opts: { playing?: boolean; position?: number; endsAt?: number; audible?: boolean; refuse?: string; hold?: string } = {}) {
  const calls: Call[] = [];
  const transport: Transport = { playing: !!opts.playing, recording: false, position: opts.position ?? 0, looping: false, loopStart: 0, loopEnd: 0 };
  let release: (() => void) | null = null;
  const held = opts.hold ? new Promise<void>((r) => { release = r; }) : null;
  const io: ScaleIO = {
    run: vi.fn(async (command: string, args: Record<string, unknown> = {}): Promise<CommandResult> => {
      calls.push([command, args]);
      if (held && command === opts.hold) await held;
      if (command === "set_transport") {
        if (args.action === "play") { transport.playing = true; transport.position = Number(args.position ?? 0); }
        if (args.action === "stop") transport.playing = false;
        return { ok: true, command };
      }
      if (command === "preview_scale") {
        if (args.action === "stop") return { ok: true, command, data: { stopped: true } };
        if (opts.refuse) return { ok: false, command, error: opts.refuse };
        return { ok: true, command, data: { audible: opts.audible ?? true, reason: opts.audible === false ? "no audio device" : undefined, endsAt: opts.endsAt ?? 6, startsAt: 2 } };
      }
      return { ok: false, command, error: "unexpected" };
    }) as unknown as ScaleIO["run"],
    transport: () => transport,
  };
  return { io, calls, transport, release: () => release?.() };
}

const G_MAJOR: BeatKey = { tonic: "G", mode: "major" };
const E_MINOR: BeatKey = { tonic: "E", mode: "minor" };
const hearing = () => useScalePreview.getState().hearing;

describe("scalePreview", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __resetScalePreviewForTests();
  });
  afterEach(() => {
    __resetScalePreviewForTests();
    vi.useRealTimers();
  });

  it("with the transport stopped: plays from the beat's start, then the scale; stop stops both", async () => {
    const { io, calls, transport } = makeIO();
    expect(await hearScale(io, "popup", { key: G_MAJOR, clipId: "c1", clipStart: 4, bpm: 88 })).toBeNull();
    expect(calls).toEqual([
      ["set_transport", { action: "play", position: 4 }],
      ["preview_scale", { action: "start", tonic: "G", mode: "major", bpm: 88, clipId: "c1" }],
    ]);
    expect(hearing()).toEqual({ owner: "popup", key: G_MAJOR });
    calls.length = 0;
    await stopScale(io, "popup");
    expect(calls).toEqual([["preview_scale", { action: "stop" }], ["set_transport", { action: "stop" }]]);
    expect(transport.playing).toBe(false);
    expect(hearing()).toBeNull();
  });

  it("with the transport already playing: sends only preview_scale, and stopping leaves the beat playing", async () => {
    const { io, calls, transport } = makeIO({ playing: true, position: 10 });
    await hearScale(io, "checklist", { key: E_MINOR, clipStart: 0, bpm: 120 });
    expect(calls.map((c) => c[0])).toEqual(["preview_scale"]);
    expect(calls[0][1]).not.toHaveProperty("clipId");
    calls.length = 0;
    await stopScale(io, "checklist");
    expect(calls).toEqual([["preview_scale", { action: "stop" }]]);
    expect(transport.playing).toBe(true);
  });

  it("a key change re-issues start without a second play, and the eventual stop still stops the transport it started", async () => {
    const { io, calls } = makeIO();
    await hearScale(io, "popup", { key: G_MAJOR, clipStart: 0, bpm: 88 });
    calls.length = 0;
    await hearScale(io, "popup", { key: E_MINOR, clipStart: 0, bpm: 88 });
    expect(calls.map((c) => c[0])).toEqual(["preview_scale"]);
    expect(hearing()?.key).toEqual(E_MINOR);
    calls.length = 0;
    await stopScale(io, "popup");
    expect(calls.map((c) => [c[0], c[1].action])).toEqual([["preview_scale", "stop"], ["set_transport", "stop"]]);
  });

  it("the button flips back when the last note has rung out (endsAt), stopping what it started", async () => {
    const { io, calls } = makeIO({ position: 0, endsAt: 6 });
    await hearScale(io, "popup", { key: G_MAJOR, clipStart: 0, bpm: 88 });
    calls.length = 0;
    await vi.advanceTimersByTimeAsync(6100);
    expect(hearing()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    expect(hearing()).toBeNull();
    expect(calls.map((c) => [c[0], c[1].action])).toEqual([["preview_scale", "stop"], ["set_transport", "stop"]]);
  });

  it("a stop for the other owner does nothing", async () => {
    const { io, calls } = makeIO();
    await hearScale(io, "popup", { key: G_MAJOR, clipStart: 0, bpm: 88 });
    calls.length = 0;
    await stopScale(io, "checklist");
    expect(calls).toEqual([]);
    expect(hearing()?.owner).toBe("popup");
  });

  it("a stop that lands while the beat is still starting: no scale is sent, and the beat it started is stopped", async () => {
    const { io, calls, release } = makeIO({ hold: "set_transport" });
    const started = hearScale(io, "popup", { key: G_MAJOR, clipStart: 0, bpm: 88 });
    await Promise.resolve();
    const stopped = stopScale(io, "popup");
    release();
    await started;
    await stopped;
    expect(calls.filter((c) => c[0] === "preview_scale").map((c) => c[1].action)).toEqual(["stop"]);
    expect(calls.filter((c) => c[0] === "set_transport").map((c) => c[1].action)).toEqual(["play", "stop"]);
    expect(hearing()).toBeNull();
  });

  it("an engine refusal stops the transport it started and says why", async () => {
    const { io, calls } = makeIO({ refuse: "no clip: 9" });
    expect(await hearScale(io, "popup", { key: G_MAJOR, clipId: "9", clipStart: 0, bpm: 88 })).toBe("no clip: 9");
    expect(calls.map((c) => [c[0], c[1].action])).toEqual([["set_transport", "play"], ["preview_scale", "start"], ["set_transport", "stop"]]);
    expect(hearing()).toBeNull();
  });

  it("no audio device: hearing anyway, and the engine's reason is returned for the hint", async () => {
    const { io } = makeIO({ audible: false });
    expect(await hearScale(io, "popup", { key: G_MAJOR, clipStart: 0, bpm: 88 })).toBe("no audio device");
    expect(hearing()).not.toBeNull();
  });

  it("the transport stopped elsewhere: the button goes back and nothing is sent", async () => {
    const { io, calls } = makeIO();
    await hearScale(io, "popup", { key: G_MAJOR, clipStart: 0, bpm: 88 });
    calls.length = 0;
    scaleTransportStopped();
    expect(hearing()).toBeNull();
    await stopScale(io, "popup");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toEqual([]);
  });

  it("sameScaleKey compares tonic and mode", () => {
    expect(sameScaleKey(G_MAJOR, { ...G_MAJOR })).toBe(true);
    expect(sameScaleKey(G_MAJOR, { ...G_MAJOR, mode: "minor" })).toBe(false);
    expect(sameScaleKey(null, G_MAJOR)).toBe(false);
  });
});
