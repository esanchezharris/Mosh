// PR2 decision 6 — the Settings per-track input picker shows the same "Saved, not active
// yet: <reason>" sentence as the Inspector's In menu when a choice is stored but not live.
//
// Same render harness as AudioRouting.noDevice.test.ts.

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AudioRouting } from "./SettingsPanel";
import { useStore } from "../store";
import type { AudioDevices, CommandResult, Snapshot, Track } from "../types";

vi.mock("../bridge", async () => {
  const actual = await vi.importActual<typeof import("../bridge")>("../bridge");
  return { ...actual, onEvent: vi.fn(() => () => {}), pickFiles: vi.fn(), pickSaveFile: vi.fn() };
});

const DEVICES: AudioDevices = {
  types: [{ name: "CoreAudio", outputs: ["External Headphones"], inputs: ["MacBook Pro Microphone"] }],
  current: { type: "CoreAudio", outputDevice: "External Headphones", inputDevice: "MacBook Pro Microphone", sampleRate: 48000, bufferSize: 128 },
  sampleRates: [48000], bufferSizes: [128], defaultBufferSize: 128,
  audioEnabled: true,
};
const WAVE = [
  { deviceID: "in-1-2", name: "Input 1-2", enabled: true, isStereoPair: true },
  { deviceID: "in-5", name: "Input 5", enabled: false, isStereoPair: false },
];

function snap(inputs: Record<string, Track["input"]>): Snapshot {
  const mk = (id: string, name: string) => ({
    id, index: 0, name, type: "audio", clips: [], plugins: [], isInstrument: false,
    ...(inputs[id] ? { input: inputs[id] } : {}),
  });
  return {
    schemaVersion: 1,
    session: { sampleRate: 48000, tempo: 120, timeSigNumerator: 4, timeSigDenominator: 4, metronome: false, length: 16, editFile: "/tmp/d.mosh", audioEnabled: true },
    tracks: [mk("lead", "Lead vocal"), mk("takes", "Takes"), mk("adlib", "Ad-libs")],
    transport: { playing: false, recording: false, position: 0, looping: false, loopStart: 0, loopEnd: 0 },
    master: { volumeDb: 0, pan: 0 },
  } as unknown as Snapshot;
}

describe("AudioRouting — the per-track input picker says when a choice is not live", () => {
  let host: HTMLDivElement;
  let root: Root;
  let reply: (command: string, args?: Record<string, unknown>) => CommandResult;
  const calls: { command: string; args?: Record<string, unknown> }[] = [];

  const render = (snapshot: Snapshot) => {
    act(() => { useStore.setState({ snapshot } as never); });
    act(() => root.render(React.createElement(AudioRouting, { snapshot })));
  };
  const hints = () => Object.fromEntries(
    [...host.querySelectorAll<HTMLElement>('[data-testid="settings-input-hint"]')]
      .map((el) => [el.dataset.trackId, el.textContent]));

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    calls.length = 0;
    reply = (command) => ({ ok: true, command });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    useStore.setState({
      audioDevices: DEVICES,
      waveInputs: WAVE,
      transport: { ...useStore.getState().transport, recording: false },
      exec: vi.fn(async (command: string, args?: Record<string, unknown>) => {
        calls.push({ command, args });
        return reply(command, args);
      }),
      loadAudioDevices: vi.fn(async () => {}),
      loadRouting: vi.fn(async () => {}),
      refresh: vi.fn(async () => {}),
    } as never);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  it("no hint for a live choice, a track with none, or an engine that does not report it", () => {
    render(snap({ lead: { deviceID: "in-1-2", applied: true }, takes: { deviceID: "in-1-2" } }));
    expect(hints()).toEqual({});
  });

  it("a hint under each track whose stored choice is not live", () => {
    render(snap({
      lead: { deviceID: "in-5", applied: false },
      takes: { deviceID: "in-gone", applied: false },
      adlib: { deviceID: "in-1-2", applied: true },
    }));
    expect(hints()).toEqual({
      lead: "Saved, not active yet: that input is switched off",
      takes: "Saved, not active yet: that input is not connected",
    });
  });

  it("the engine's reason for the choice just made is the one shown", async () => {
    reply = (command, args) => command === "set_track_input"
      ? { ok: true, command, data: { trackId: args!.trackId, deviceID: args!.deviceID, applied: false, reason: "audio is not running" } }
      : { ok: true, command };
    render(snap({}));
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Input for Lead vocal"]')!;
    await act(async () => {
      select.value = "in-1-2";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(calls).toContainEqual({ command: "set_track_input", args: { trackId: "lead", deviceID: "in-1-2" } });
    render(snap({ lead: { deviceID: "in-1-2", applied: false }, takes: { deviceID: "in-1-2", applied: false } }));
    expect(hints()).toEqual({
      lead: "Saved, not active yet: audio is not running",
      // Mirrored by the engine; this picker never asked about Takes, so it reads the list.
      takes: "Saved, not active yet: it opens when the track is armed",
    });
  });

  it("the pickers are off while a take rolls", () => {
    render(snap({}));
    const select = () => host.querySelector<HTMLSelectElement>('select[aria-label="Input for Lead vocal"]')!;
    expect(select().disabled).toBe(false);
    act(() => { useStore.setState({ transport: { ...useStore.getState().transport, recording: true } } as never); });
    expect(select().disabled).toBe(true);
  });
});
