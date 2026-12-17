import { beforeEach, describe, expect, it } from "vitest";
import type { CommandResult, Snapshot } from "../types";
import {
  HEADPHONES_BACK_NOTE, HEAR_CONFIRM_MS, __resetSpeakerGuardForTests, hearAfterTakeNote, hearOverSpeakersNote, hearRepickFailedNote,
  isGuardNote, isSpeakerNote, planHearOn, requestHearOn, speakerMuteFailedNote, speakerMutedNote, useSpeakerGuardStore,
} from "./speakerGuard";

// Friends round 2 (the owner's feedback): a HEAR click over speakers fed the mic into the
// speakers. Now: over speakers, re-pick the chosen output when it is plugged in; otherwise
// the first click only says why, and a second click within HEAR_CONFIRM_MS turns Hear on.

const SPEAKERS = "MacBook Pro Speakers";
const PHONES = "External Headphones";

describe("planHearOn", () => {
  const base = { outputDevice: SPEAKERS, listedOutputs: [SPEAKERS, PHONES], pending: null, trackId: "7", now: 10_000 } as const;
  it("off the speakers: on, with no override", () => {
    expect(planHearOn({ ...base, route: "headphones", outputDevice: PHONES })).toEqual({ kind: "on", override: false });
    expect(planHearOn({ ...base, route: "unknown", outputDevice: "Scarlett 2i2" })).toEqual({ kind: "on", override: false });
  });
  it("over speakers with the chosen output plugged in: re-pick it", () => {
    expect(planHearOn({ ...base, route: "speakers", intendedOutputDevice: PHONES })).toEqual({ kind: "repick", outputDevice: PHONES });
  });
  it("while a take records: never a re-pick (re-opening the device would end the take); the note says when", () => {
    expect(planHearOn({ ...base, route: "speakers", intendedOutputDevice: PHONES, recording: true }))
      .toEqual({ kind: "confirm", note: hearAfterTakeNote(PHONES, SPEAKERS) });
    // the deliberate second click still turns it on
    expect(planHearOn({ ...base, route: "speakers", intendedOutputDevice: PHONES, recording: true,
      pending: { trackId: "7", at: 9_000 } })).toEqual({ kind: "on", override: true });
  });
  it("over speakers with the chosen output missing, or none chosen: confirm first", () => {
    expect(planHearOn({ ...base, route: "speakers", intendedOutputDevice: PHONES, listedOutputs: [SPEAKERS] }))
      .toEqual({ kind: "confirm", note: hearOverSpeakersNote(SPEAKERS) });
    expect(planHearOn({ ...base, route: "speakers", listedOutputs: null, intendedOutputDevice: PHONES }).kind).toBe("confirm");
    expect(planHearOn({ ...base, route: "speakers" }).kind).toBe("confirm");
    expect(planHearOn({ ...base, route: "speakers", intendedOutputDevice: SPEAKERS }).kind).toBe("confirm");   // chose the speakers
  });
  it("a second click on the same track inside the window turns it on (override); later, or elsewhere, asks again", () => {
    const pending = { trackId: "7", at: 10_000 };
    expect(planHearOn({ ...base, route: "speakers", pending, now: 10_000 + HEAR_CONFIRM_MS })).toEqual({ kind: "on", override: true });
    expect(planHearOn({ ...base, route: "speakers", pending, now: 10_001 + HEAR_CONFIRM_MS }).kind).toBe("confirm");
    expect(planHearOn({ ...base, route: "speakers", pending, trackId: "8", now: 10_500 }).kind).toBe("confirm");
  });
  it("the window is about five seconds", () => {
    expect(HEAR_CONFIRM_MS).toBeGreaterThanOrEqual(4000);
    expect(HEAR_CONFIRM_MS).toBeLessThanOrEqual(6000);
  });
});

describe("requestHearOn", () => {
  beforeEach(() => __resetSpeakerGuardForTests());

  function rig(audio: Snapshot["audio"], answers: Partial<Record<string, CommandResult | null>> = {},
               session: { recording?: boolean; phase?: string } = {}) {
    const calls: { command: string; args: Record<string, unknown> }[] = [];
    const turnedOn: string[] = [];
    let clock = 50_000;
    const io = {
      snapshot: () => ({ audio, transport: { recording: session.recording === true },
        ...(session.phase ? { loop: { phase: session.phase } } : {}) } as unknown as Snapshot),
      exec: async (command: string, args?: Record<string, unknown>) => {
        calls.push({ command, args: args ?? {} });
        return answers[command] ?? { ok: true, command, data: {} };
      },
      turnOn: async (trackId: string) => { turnedOn.push(trackId); },
      now: () => clock,
    };
    return { io, calls, turnedOn, tick: (ms: number) => { clock += ms; } };
  }
  const listed = { ok: true, command: "list_audio_devices", data: { types: [{ name: "CoreAudio", outputs: [SPEAKERS, PHONES] }] } };

  it("on headphones it just turns Hear on", async () => {
    const r = rig({ type: "CoreAudio", outputDevice: PHONES, inputDevice: "", sampleRate: 48000, bufferSize: 256, outputRoute: "headphones" });
    expect(await requestHearOn("7", r.io)).toEqual({ on: true, note: null });
    expect(r.turnedOn).toEqual(["7"]);
    expect(r.calls).toEqual([]);
  });

  it("over speakers with nothing chosen: the first click sends nothing; the second turns it on", async () => {
    const r = rig({ type: "CoreAudio", outputDevice: SPEAKERS, inputDevice: "", sampleRate: 48000, bufferSize: 256, outputRoute: "speakers" });
    expect(await requestHearOn("7", r.io)).toEqual({ on: false, note: hearOverSpeakersNote(SPEAKERS) });
    expect(r.turnedOn).toEqual([]);
    expect(r.calls).toEqual([]);
    r.tick(1200);
    expect(await requestHearOn("7", r.io)).toEqual({ on: true, note: null });
    expect(r.turnedOn).toEqual(["7"]);
    expect(useSpeakerGuardStore.getState().hearConfirm).toBeNull();
    expect(useSpeakerGuardStore.getState().guard.override).toBe(false);   // no output seen yet: nothing to stand down
  });

  it("the confirm window expires", async () => {
    const r = rig({ type: "CoreAudio", outputDevice: SPEAKERS, inputDevice: "", sampleRate: 48000, bufferSize: 256, outputRoute: "speakers" });
    await requestHearOn("7", r.io);
    r.tick(HEAR_CONFIRM_MS + 1);
    expect((await requestHearOn("7", r.io)).on).toBe(false);
    expect(r.turnedOn).toEqual([]);
  });

  it("over speakers with the chosen headphones plugged in: switch back to them, then Hear goes on", async () => {
    const r = rig({ type: "CoreAudio", outputDevice: SPEAKERS, inputDevice: "", sampleRate: 48000, bufferSize: 256, outputRoute: "speakers", intendedOutputDevice: PHONES },
      { list_audio_devices: listed, set_audio_device: { ok: true, command: "set_audio_device", data: { outputDevice: PHONES, outputRoute: "headphones" } } });
    expect(await requestHearOn("7", r.io)).toEqual({ on: true, note: null });
    expect(r.calls.map((c) => c.command)).toEqual(["list_audio_devices", "set_audio_device"]);
    // restoreIntended: native decides the re-open by the automatic restore's rules.
    expect(r.calls[1].args).toEqual({ outputDevice: PHONES, restoreIntended: true });
    expect(r.turnedOn).toEqual(["7"]);
  });

  // The review's scenario: headphones pulled mid-take (the guard turned Hear off), plugged
  // back in while the take still records (native's restore waits), then HEAR. A re-pick
  // would close and re-open the device mid-take and end it.
  it.each([
    ["the transport records", { recording: true }],
    ["the loop counts in", { phase: "count_in" }],
    ["the loop records", { phase: "recording" }],
  ])("while %s, a HEAR click over speakers sends no set_audio_device", async (_what, session) => {
    const r = rig({ type: "CoreAudio", outputDevice: SPEAKERS, inputDevice: "", sampleRate: 48000, bufferSize: 256, outputRoute: "speakers", intendedOutputDevice: PHONES },
      { list_audio_devices: listed, set_audio_device: { ok: true, command: "set_audio_device", data: { outputDevice: PHONES, outputRoute: "headphones" } } }, session);
    expect(await requestHearOn("7", r.io)).toEqual({ on: false, note: hearAfterTakeNote(PHONES, SPEAKERS) });
    expect(r.calls.map((c) => c.command)).not.toContain("set_audio_device");
    expect(r.turnedOn).toEqual([]);
    expect(isGuardNote(hearAfterTakeNote(PHONES, SPEAKERS))).toBe(true);
  });

  it("a re-pick that leaves the speakers open does not turn Hear on: it asks for the second click", async () => {
    const r = rig({ type: "CoreAudio", outputDevice: SPEAKERS, inputDevice: "", sampleRate: 48000, bufferSize: 256, outputRoute: "speakers", intendedOutputDevice: PHONES },
      { list_audio_devices: listed, set_audio_device: { ok: false, command: "set_audio_device", error: "could not open" } });
    expect(await requestHearOn("7", r.io)).toEqual({ on: false, note: hearRepickFailedNote(PHONES, SPEAKERS) });
    expect(r.turnedOn).toEqual([]);
  });
});

describe("guard notes", () => {
  it("tells the guard's information from errors, and which notes only hold over speakers", () => {
    expect(isGuardNote(speakerMutedNote(SPEAKERS))).toBe(true);
    expect(isGuardNote(HEADPHONES_BACK_NOTE)).toBe(true);
    expect(isGuardNote(hearOverSpeakersNote(SPEAKERS))).toBe(true);
    expect(isGuardNote(speakerMuteFailedNote(SPEAKERS))).toBe(false);   // a real warning stays an alert
    // A failed HEAR change and a failed re-pick are failures: alerts, not calm status.
    expect(isGuardNote("Hear myself did not change: no such track")).toBe(false);
    expect(isGuardNote(hearRepickFailedNote(PHONES, SPEAKERS))).toBe(false);
    expect(isGuardNote("Export failed: disk full")).toBe(false);
    expect(isSpeakerNote(speakerMutedNote(SPEAKERS))).toBe(true);
    expect(isSpeakerNote(hearOverSpeakersNote(SPEAKERS))).toBe(true);
    expect(isSpeakerNote(HEADPHONES_BACK_NOTE)).toBe(false);
  });
});
