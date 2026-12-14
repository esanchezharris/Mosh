import { describe, expect, it } from "vitest";
import type { Snapshot, Track } from "../types";
import {
  GUARD_INITIAL, HEADPHONES_BACK_NOTE, HEADPHONES_BACK_PENDING_NOTE, SPEAKER_MUTE_PENDING_NOTE,
  createSpeakerGuard, guardAdopt, guardObserve, guardRestored, guardResult, guardUserToggled, guardViewOf, heardMonitorOf, isHeardLive,
  speakerMuteFailedNote, speakerMutedNote,
  type GuardAction, type GuardRoute, type GuardState, type GuardTrack, type GuardView,
} from "./speakerGuard";
import { outputRouteOf } from "./vocalSetup";

// The speaker guard's rules (speakerGuard.ts), one at a time, against the pure reducer;
// then the store around it, which sends the commands and says what it did.

const SPEAKERS = "MacBook Pro Speakers";
const PHONES = "External Headphones";
const USB = "Scarlett 2i2";

const t = (id: string, over: Partial<GuardTrack> = {}): GuardTrack =>
  ({ id, monitor: "automatic", armed: true, hasInput: true, device: `track:${id}`, ...over });
const view = (outputDevice: string, route: GuardRoute, tracks: GuardTrack[], projectEpoch = 1): GuardView =>
  ({ projectEpoch, outputDevice, route, tracks });

/** Feed views through the reducer, answering every mute and every restore as applied and
 *  showing the result in the next view the caller gives. Returns the state and every action
 *  asked for. */
function drive(start: GuardState, views: GuardView[]): { state: GuardState; actions: GuardAction[] } {
  let state = start;
  const all: GuardAction[] = [];
  for (const v of views) {
    const step = guardObserve(state, v);
    state = step.state;
    for (const a of step.actions)
      state = a.kind === "mute" ? guardResult(state, a.device, a.trackId, true) : guardRestored(state, a.device, a.trackId, true);
    all.push(...step.actions);
  }
  return { state, actions: all };
}

describe("which tracks the microphone is heard through", () => {
  it.each([
    [{ armed: true, monitor: "automatic" }, true],
    [{ armed: false, monitor: "automatic" }, false],   // automatic only monitors an armed track
    [{ armed: false, monitor: "on" }, true],           // "on" is heard whether armed or not
    [{ armed: true, monitor: "on" }, true],
    [{ armed: true, monitor: "off" }, false],
    [{ armed: false, monitor: "off" }, false],
    // The engaged loop's Takes lane: any loop start arms it and rolls in the same command.
    [{ armed: false, willArm: true, monitor: "automatic" }, true],
    [{ armed: false, willArm: true, monitor: "off" }, false],
  ] as const)("%o → %s", (track, heard) => expect(isHeardLive(track)).toBe(heard));
});

describe("the route the guard reads", () => {
  it("takes the engine's answer when it names one", () => {
    expect(outputRouteOf({ outputRoute: "speakers", outputDevice: "LG TV" })).toBe("speakers");
    expect(outputRouteOf({ outputRoute: "headphones", outputDevice: SPEAKERS })).toBe("headphones");
  });
  it("uses the device's name as the tiebreak when the engine says unknown", () => {
    expect(outputRouteOf({ outputRoute: "unknown", outputDevice: SPEAKERS })).toBe("speakers");
    expect(outputRouteOf({ outputRoute: "unknown", outputDevice: "Built-in Output" })).toBe("speakers");
    expect(outputRouteOf({ outputRoute: "unknown", outputDevice: USB })).toBe("unknown");
    // The engine looked at the hardware and would not call it headphones: neither does the name.
    expect(outputRouteOf({ outputRoute: "unknown", outputDevice: "Headphone Amp" })).toBe("unknown");
  });
  it("reads an engine that sends no route by name, both ways", () => {
    expect(outputRouteOf({ outputDevice: SPEAKERS })).toBe("speakers");
    expect(outputRouteOf({ outputDevice: PHONES })).toBe("headphones");
    expect(outputRouteOf({ outputDevice: USB })).toBe("unknown");
    expect(outputRouteOf(undefined)).toBe("unknown");
  });
});

describe("guardViewOf", () => {
  const track = (id: string, over: Partial<Track> = {}): Track =>
    ({ id, index: 0, name: id, type: "audio", clips: [], plugins: [], ...over }) as unknown as Track;
  it("keeps audio tracks, groups them by chosen input device, and reads the route", () => {
    const snap = {
      tracks: [
        track("1", { armed: true, monitor: "automatic", input: { deviceID: "mic", kind: "wave" } }),
        track("2", { monitor: "on", input: { deviceID: "mic", kind: "wave" } }),
        track("3", { armed: true }),
        track("4", { type: "midi", armed: true, monitor: "on" }),
        track("5", { armed: true, monitor: "on", inputType: "midi" }),
        track("6", { isGroup: true, type: "audio", monitor: "on" }),
      ],
      audio: { type: "CoreAudio", outputDevice: USB, inputDevice: "", sampleRate: 48000, bufferSize: 128, outputRoute: "unknown" },
    } as unknown as Snapshot;
    expect(guardViewOf(snap, 7)).toEqual({
      projectEpoch: 7, outputDevice: USB, route: "unknown",
      tracks: [
        { id: "1", monitor: "automatic", armed: true, hasInput: true, device: "device:mic" },
        { id: "2", monitor: "on", armed: false, hasInput: true, device: "device:mic" },
        { id: "3", monitor: "automatic", armed: true, hasInput: true, device: "track:3" },
      ],
    });
  });
  it("reads the engaged loop's Lead and Takes lanes as ONE microphone, and Takes as about to be armed", () => {
    const audio = { type: "CoreAudio", outputDevice: SPEAKERS, inputDevice: "", sampleRate: 48000, bufferSize: 128, outputRoute: "speakers" };
    const loop = { engaged: true, leadTrackId: "11", takesTrackId: "12" };
    const noChoice = { tracks: [track("11", { hasInput: false }), track("12", { armed: true, hasInput: true }), track("13")], audio, loop } as unknown as Snapshot;
    expect(guardViewOf(noChoice, 1).tracks).toEqual([
      { id: "11", monitor: "automatic", armed: false, hasInput: false, device: "pair:12" },
      { id: "12", monitor: "automatic", armed: true, hasInput: true, willArm: true, device: "pair:12" },
      { id: "13", monitor: "automatic", armed: false, hasInput: true, device: "track:13" },
    ]);
    // A chosen input names the pair's device: Takes' choice first, as the loop's claim reads it.
    const chosen = { tracks: [track("11", { input: { deviceID: "usb", kind: "wave" } }), track("12", { input: { deviceID: "mic", kind: "wave" } })], audio, loop } as unknown as Snapshot;
    expect(guardViewOf(chosen, 1).tracks.map((x) => x.device)).toEqual(["device:mic", "device:mic"]);
    const leadOnly = { tracks: [track("11", { input: { deviceID: "usb", kind: "wave" } }), track("12")], audio, loop } as unknown as Snapshot;
    expect(guardViewOf(leadOnly, 1).tracks.map((x) => x.device)).toEqual(["device:usb", "device:usb"]);
    // A loop that is not engaged pairs nothing.
    const idle = { tracks: [track("11"), track("12")], audio, loop: { ...loop, engaged: false } } as unknown as Snapshot;
    expect(guardViewOf(idle, 1).tracks.map((x) => [x.device, x.willArm])).toEqual([["track:11", undefined], ["track:12", undefined]]);
  });
  it("a pair lane with no input reads the mode of the lane that has the microphone", () => {
    const audio = { type: "CoreAudio", outputDevice: SPEAKERS, inputDevice: "", sampleRate: 48000, bufferSize: 128, outputRoute: "speakers" };
    const loop = { engaged: true, leadTrackId: "11", takesTrackId: "12" };
    // The microphone is on the Lead (armed by hand) with Hear off; Takes has no input, and
    // an engine that only read the track's own instance reports its default.
    const onLead = { tracks: [
      track("11", { armed: true, hasInput: true, monitor: "off" }),
      track("12", { hasInput: false, monitor: "automatic" }),
      track("13", { hasInput: false, monitor: "automatic" }),
    ], audio, loop } as unknown as Snapshot;
    expect(guardViewOf(onLead, 1).tracks.map((x) => [x.id, x.monitor])).toEqual([["11", "off"], ["12", "off"], ["13", "automatic"]]);
    expect(heardMonitorOf(onLead, "12")).toBe("off");
    expect(heardMonitorOf(onLead, "11")).toBe("off");
    expect(heardMonitorOf(onLead, "13")).toBe("automatic");       // not in the pair: its own
    expect(heardMonitorOf(onLead, "nope")).toBeUndefined();
    // The mirror: the microphone on Takes, the Lead reads through it.
    const onTakes = { tracks: [track("11", { hasInput: false }), track("12", { hasInput: true, monitor: "on" })], audio, loop } as unknown as Snapshot;
    expect(heardMonitorOf(onTakes, "11")).toBe("on");
    // Neither lane has an input: each reads its own (a queued mode is reported on both).
    const none = { tracks: [track("11", { hasInput: false, monitor: "off" }), track("12", { hasInput: false, monitor: "automatic" })], audio, loop } as unknown as Snapshot;
    expect(heardMonitorOf(none, "12")).toBe("automatic");
    // A lane that HAS an input is never overruled, and a keyboard on the partner is no microphone.
    const both = { tracks: [track("11", { hasInput: true, monitor: "off" }), track("12", { hasInput: true, monitor: "automatic" })], audio, loop } as unknown as Snapshot;
    expect(heardMonitorOf(both, "12")).toBe("automatic");
    const keys = { tracks: [track("11", { hasInput: true, monitor: "off", inputType: "midi" }), track("12", { hasInput: false })], audio, loop } as unknown as Snapshot;
    expect(heardMonitorOf(keys, "12")).toBe("automatic");
    // A loop that is not engaged pairs nothing.
    expect(heardMonitorOf({ ...onLead, loop: { ...loop, engaged: false } } as unknown as Snapshot, "12")).toBe("automatic");
  });
  it("a snapshot with no audio block is an unknown route, never speakers", () => {
    expect(guardViewOf({ tracks: [] } as unknown as Snapshot, 1)).toEqual({ projectEpoch: 1, outputDevice: "", route: "unknown", tracks: [] });
  });
});

describe("the guard's rules", () => {
  it("mutes a live microphone when the output becomes the speakers", () => {
    const { state, actions } = drive(GUARD_INITIAL, [
      view(PHONES, "headphones", [t("12")]),
      view(SPEAKERS, "speakers", [t("12")]),
    ]);
    expect(actions).toEqual([{ kind: "mute", device: "track:12", trackId: "12", outputDevice: SPEAKERS }]);
    expect(state.mutes["track:12"]).toMatchObject({ trackId: "12", mode: "automatic", from: { outputDevice: PHONES, route: "headphones" } });
  });

  it("does nothing on headphones, and nothing when nothing is heard live", () => {
    expect(drive(GUARD_INITIAL, [view(PHONES, "headphones", [t("12")])]).actions).toEqual([]);
    expect(drive(GUARD_INITIAL, [
      view(SPEAKERS, "speakers", [t("12", { monitor: "off" }), t("13", { armed: false })]),
    ]).actions).toEqual([]);
  });

  it("the owner's session: the Lead is armed by hand and heard, the Takes lane is not armed", () => {
    const lead = t("11");
    const takes = t("12", { armed: false });
    const { actions } = drive(GUARD_INITIAL, [
      view(PHONES, "headphones", [lead, takes]),
      view(SPEAKERS, "speakers", [lead, takes]),
    ]);
    // The old guard looked at the Takes lane only, saw it unarmed, and did nothing.
    expect(actions).toEqual([{ kind: "mute", device: "track:11", trackId: "11", outputDevice: SPEAKERS }]);
  });

  it("a session that opens on speakers with a live microphone is muted at the first look", () => {
    const { state, actions } = drive(GUARD_INITIAL, [view(SPEAKERS, "speakers", [t("12")])]);
    expect(actions).toHaveLength(1);
    expect(state.mutes["track:12"].from).toBeNull();
  });

  it("mutes once per input device, and every device that is heard", () => {
    const tracks = [
      t("1", { device: "device:mic" }), t("2", { device: "device:mic", monitor: "on", armed: false }),
      t("3", { device: "device:usb", monitor: "on" }),
    ];
    const { actions } = drive(GUARD_INITIAL, [view(SPEAKERS, "speakers", tracks)]);
    expect(actions).toEqual([
      { kind: "mute", device: "device:mic", trackId: "1", outputDevice: SPEAKERS },
      { kind: "mute", device: "device:usb", trackId: "3", outputDevice: SPEAKERS },
    ]);
  });

  it("is idempotent: the same view again asks for nothing, even before the mute lands", () => {
    const first = guardObserve(GUARD_INITIAL, view(SPEAKERS, "speakers", [t("12")]));
    expect(first.actions).toHaveLength(1);
    expect(guardObserve(first.state, view(SPEAKERS, "speakers", [t("12")])).actions).toEqual([]);   // still sending
    const answered = guardResult(first.state, "track:12", "12", true);
    expect(guardObserve(answered, view(SPEAKERS, "speakers", [t("12")])).actions).toEqual([]);      // snapshot not caught up
    expect(guardObserve(answered, view(SPEAKERS, "speakers", [t("12")])).state.override).toBe(false);
  });

  it("restores Hear when headphones come back", () => {
    const { state, actions } = drive(GUARD_INITIAL, [
      view(PHONES, "headphones", [t("12")]),
      view(SPEAKERS, "speakers", [t("12")]),
      view(SPEAKERS, "speakers", [t("12", { monitor: "off" })]),
      view(PHONES, "headphones", [t("12", { monitor: "off" })]),
    ]);
    expect(actions.at(-1)).toEqual({ kind: "restore", device: "track:12", trackId: "12", mode: "automatic" });
    expect(state.mutes).toEqual({});
  });

  it("restores the mode it found: a track monitoring 'on' goes back to 'on'", () => {
    const { actions } = drive(GUARD_INITIAL, [
      view(PHONES, "headphones", [t("12", { monitor: "on", armed: false })]),
      view(SPEAKERS, "speakers", [t("12", { monitor: "on", armed: false })]),
      view(PHONES, "headphones", [t("12", { monitor: "off", armed: false })]),
    ]);
    expect(actions.at(-1)).toEqual({ kind: "restore", device: "track:12", trackId: "12", mode: "on" });
  });

  it("restores when an output the hardware cannot name comes back by the same name", () => {
    const { actions } = drive(GUARD_INITIAL, [
      view(USB, "unknown", [t("12")]),
      view(SPEAKERS, "speakers", [t("12")]),
      view(SPEAKERS, "speakers", [t("12", { monitor: "off" })]),
      view(USB, "unknown", [t("12", { monitor: "off" })]),
    ]);
    expect(actions.map((a) => a.kind)).toEqual(["mute", "restore"]);
  });

  it("does not restore onto a different output it cannot name", () => {
    const { state, actions } = drive(GUARD_INITIAL, [
      view(USB, "unknown", [t("12")]),
      view(SPEAKERS, "speakers", [t("12")]),
      view(SPEAKERS, "speakers", [t("12", { monitor: "off" })]),
      view("Some Bluetooth Thing", "unknown", [t("12", { monitor: "off" })]),
    ]);
    expect(actions.map((a) => a.kind)).toEqual(["mute"]);
    expect(state.mutes["track:12"]).toBeDefined();          // still the guard's: headphones would restore it
    const later = guardObserve(state, view(PHONES, "headphones", [t("12", { monitor: "off" })]));
    expect(later.actions.map((a) => a.kind)).toEqual(["restore"]);
  });

  it("never restores what the guard did not mute", () => {
    const { actions } = drive(GUARD_INITIAL, [
      view(PHONES, "headphones", [t("12", { monitor: "off" })]),    // the singer had it off
      view(SPEAKERS, "speakers", [t("12", { monitor: "off" })]),
      view(PHONES, "headphones", [t("12", { monitor: "off" })]),
    ]);
    expect(actions).toEqual([]);
  });

  it("a Hear switch used by hand takes the mute away from the guard: off is not restored", () => {
    let { state } = drive(GUARD_INITIAL, [
      view(PHONES, "headphones", [t("12")]),
      view(SPEAKERS, "speakers", [t("12")]),
      view(SPEAKERS, "speakers", [t("12", { monitor: "off" })]),
    ]);
    state = guardUserToggled(state, "track:12", true);      // the singer turns it on over speakers…
    state = guardObserve(state, view(SPEAKERS, "speakers", [t("12")])).state;
    state = guardUserToggled(state, "track:12", false);     // …and off again
    state = guardObserve(state, view(SPEAKERS, "speakers", [t("12", { monitor: "off" })])).state;
    const back = guardObserve(state, view(PHONES, "headphones", [t("12", { monitor: "off" })]));
    expect(back.actions).toEqual([]);
  });

  it("turning Hear on over speakers stands the guard down until the output changes", () => {
    let { state } = drive(GUARD_INITIAL, [
      view(SPEAKERS, "speakers", [t("12")]),
      view(SPEAKERS, "speakers", [t("12", { monitor: "off" })]),
    ]);
    state = guardUserToggled(state, "track:12", true);
    expect(state.override).toBe(true);
    const still = guardObserve(state, view(SPEAKERS, "speakers", [t("12")]));
    expect(still.actions).toEqual([]);                      // not turned back off
    // Headphones in, then out again: the override is gone and the guard mutes.
    const plugged = guardObserve(still.state, view(PHONES, "headphones", [t("12")]));
    expect(plugged.state.override).toBe(false);
    expect(plugged.actions).toEqual([]);
    const pulled = guardObserve(plugged.state, view(SPEAKERS, "speakers", [t("12")]));
    expect(pulled.actions).toEqual([{ kind: "mute", device: "track:12", trackId: "12", outputDevice: SPEAKERS }]);
  });

  it("turning Hear on over HEADPHONES is not an override: the next unplug still mutes", () => {
    let state = guardObserve(GUARD_INITIAL, view(PHONES, "headphones", [t("12", { monitor: "off" })])).state;
    state = guardUserToggled(state, "track:12", true);
    expect(state.override).toBe(false);
    state = guardObserve(state, view(PHONES, "headphones", [t("12")])).state;
    expect(guardObserve(state, view(SPEAKERS, "speakers", [t("12")])).actions).toHaveLength(1);
  });

  it("the override clears when the output's NAME changes, even between two speakers", () => {
    let state = guardObserve(GUARD_INITIAL, view(SPEAKERS, "speakers", [t("12", { monitor: "off" })])).state;
    state = guardUserToggled(state, "track:12", true);
    const moved = guardObserve(state, view("LG TV", "speakers", [t("12")]));
    expect(moved.actions).toEqual([{ kind: "mute", device: "track:12", trackId: "12", outputDevice: "LG TV" }]);
  });

  it("a guard-muted track that reads on again over speakers (the Inspector, Moshi) is someone's choice", () => {
    const { state } = drive(GUARD_INITIAL, [
      view(SPEAKERS, "speakers", [t("12")]),
      view(SPEAKERS, "speakers", [t("12", { monitor: "off" })]),
    ]);
    const on = guardObserve(state, view(SPEAKERS, "speakers", [t("12")]));
    expect(on.actions).toEqual([]);                         // no fight
    expect(on.state.override).toBe(true);
    expect(on.state.mutes).toEqual({});
  });

  it("a mute deferred to the end of the take is waited for, not resent, and still restored", () => {
    const first = guardObserve(GUARD_INITIAL, view(SPEAKERS, "speakers", [t("12")]));
    const deferred = guardResult(first.state, "track:12", "12", true);
    // The take is still rolling: the snapshot keeps showing the old mode.
    const rolling = guardObserve(deferred, view(SPEAKERS, "speakers", [t("12")]));
    expect(rolling.actions).toEqual([]);
    expect(rolling.state.override).toBe(false);
    // Headphones go back in before the take ends: put the mode back (the engine drops the
    // deferred change when asked for the mode it already has).
    const back = guardObserve(rolling.state, view(PHONES, "headphones", [t("12")]));
    expect(back.actions).toEqual([{ kind: "restore", device: "track:12", trackId: "12", mode: "automatic" }]);
  });

  it("a refused mute is not resent while nothing changes, and is tried again when the output moves", () => {
    const first = guardObserve(GUARD_INITIAL, view(SPEAKERS, "speakers", [t("12")]));
    const failed = guardResult(first.state, "track:12", "12", false);
    expect(guardObserve(failed, view(SPEAKERS, "speakers", [t("12")])).actions).toEqual([]);
    expect(guardObserve(failed, view(SPEAKERS, "speakers", [t("12")])).actions).toEqual([]);   // no loop
    const phones = guardObserve(failed, view(PHONES, "headphones", [t("12")]));
    expect(phones.actions).toEqual([]);                     // nothing was muted, nothing to restore
    expect(guardObserve(phones.state, view(SPEAKERS, "speakers", [t("12")])).actions).toHaveLength(1);
  });

  // The Apple Silicon unplug: the fallback to the speakers closes the input too, and the
  // route event reaches the guard while the tracks are still the old ones (armed, heard).
  it("a mute refused because the input had just closed does not block the next one", () => {
    const first = guardObserve(GUARD_INITIAL, view(SPEAKERS, "speakers", [t("12")]));
    expect(first.actions).toHaveLength(1);
    let state = guardResult(first.state, "track:12", "12", false);          // "no input device"
    // The refresh: the track lost its input, and reads unarmed / automatic by default.
    const closed = guardObserve(state, view(SPEAKERS, "speakers", [t("12", { armed: false, hasInput: false })]));
    expect(closed.actions).toEqual([]);
    expect(closed.state.mutes).toEqual({});                 // the refusal is forgotten, not kept as a block
    // The next arm reopens the input: still on speakers, so it is muted. This is the retry
    // the old guard never made (it waited for the OUTPUT to change).
    const armed = guardObserve(closed.state, view(SPEAKERS, "speakers", [t("12")]));
    expect(armed.actions).toEqual([{ kind: "mute", device: "track:12", trackId: "12", outputDevice: SPEAKERS }]);
    state = guardResult(armed.state, "track:12", "12", true);
    expect(state.mutes["track:12"].status).toBe("pending");
  });

  it("mutes the engaged loop's Takes lane before it is armed: a loop start arms and rolls at once", () => {
    const lead = t("11", { armed: false, hasInput: false, device: "pair:12" });
    const takes = t("12", { armed: false, willArm: true, device: "pair:12" });
    const { actions } = drive(GUARD_INITIAL, [view(SPEAKERS, "speakers", [lead, takes])]);
    expect(actions).toEqual([{ kind: "mute", device: "pair:12", trackId: "12", outputDevice: SPEAKERS }]);
    // An ordinary unarmed track on automatic is still left alone.
    expect(drive(GUARD_INITIAL, [view(SPEAKERS, "speakers", [t("13", { armed: false })])]).actions).toEqual([]);
  });

  // The microphone is on the Lead, armed by hand, and the singer has Hear OFF. The Takes
  // lane beside it has no input, so its "automatic" is a default, not a live microphone:
  // the guard must not "mute" it and then turn Hear ON when the headphones return.
  it("leaves the singer's Hear-off alone when the input-less Takes lane reads the default", () => {
    const lead = t("11", { monitor: "off", device: "pair:12" });
    const takes = t("12", { armed: false, hasInput: false, willArm: true, device: "pair:12" });
    const { state, actions } = drive(GUARD_INITIAL, [
      view(PHONES, "headphones", [lead, takes]),
      view(SPEAKERS, "speakers", [lead, takes]),
      view(PHONES, "headphones", [lead, takes]),
    ]);
    expect(actions).toEqual([]);                            // no mute, so nothing to restore
    expect(state.mutes).toEqual({});
    // The microphone is still muted when it IS on beside that lane: a loop start would move
    // it to Takes with that mode. The mute goes to the lane that has it now.
    const leadOn = t("11", { armed: false, device: "pair:12" });
    expect(drive(GUARD_INITIAL, [view(SPEAKERS, "speakers", [leadOn, takes])]).actions)
      .toEqual([{ kind: "mute", device: "pair:12", trackId: "11", outputDevice: SPEAKERS }]);
  });

  // A mode sent to a track no input feeds is only QUEUED by the engine (it answers ok): the
  // microphone stays as it was on the track that carries it. So the mute goes to the carrier.
  describe("the mute is sent to the track that carries the microphone", () => {
    const mic = { device: "device:mic" };

    it("an input-less track first, the carrier monitoring 'on' second: the carrier is muted", () => {
      // Both tracks chose the same input; it sits on track 2, whose mode is "on". Track 1
      // has no input and reports the default.
      const first = t("1", { ...mic, armed: false, hasInput: false });
      const carrier = t("2", { ...mic, armed: false, monitor: "on" });
      const { state, actions } = drive(GUARD_INITIAL, [
        view(PHONES, "headphones", [first, carrier]),
        view(SPEAKERS, "speakers", [first, carrier]),
      ]);
      expect(actions).toEqual([{ kind: "mute", device: "device:mic", trackId: "2", outputDevice: SPEAKERS }]);
      expect(state.mutes["device:mic"]).toMatchObject({ trackId: "2", mode: "on", status: "pending" });
      // It lands on the carrier, and the headphones put "on" back there.
      const landed = [first, t("2", { ...mic, armed: false, monitor: "off" })];
      const back = drive(state, [view(SPEAKERS, "speakers", landed), view(PHONES, "headphones", landed)]);
      expect(back.actions).toEqual([{ kind: "restore", device: "device:mic", trackId: "2", mode: "on" }]);
    });

    it("the engaged pair without the input, a third armed track on the same device: the third is muted", () => {
      // The pair's chosen input is the one Ad-libs is armed on, so neither lane has it.
      const lead = t("11", { ...mic, armed: false, hasInput: false });
      const takes = t("12", { ...mic, armed: false, hasInput: false, willArm: true });
      const adlibs = t("13", mic);
      const { state, actions } = drive(GUARD_INITIAL, [view(SPEAKERS, "speakers", [lead, takes, adlibs])]);
      expect(actions).toEqual([{ kind: "mute", device: "device:mic", trackId: "13", outputDevice: SPEAKERS }]);
      expect(state.mutes["device:mic"]).toMatchObject({ trackId: "13", mode: "automatic" });
    });

    it("no track of the device has the input: the heard track takes it, for the engine to queue", () => {
      const lead = t("11", { ...mic, armed: false, hasInput: false });
      const takes = t("12", { ...mic, armed: false, hasInput: false, willArm: true });
      expect(drive(GUARD_INITIAL, [view(SPEAKERS, "speakers", [lead, takes])]).actions)
        .toEqual([{ kind: "mute", device: "device:mic", trackId: "12", outputDevice: SPEAKERS }]);
    });

    it("a carrier on another device is not taken for this one's", () => {
      const takes = t("12", { device: "pair:12", armed: false, hasInput: false, willArm: true });
      const other = t("13", { device: "device:usb" });
      expect(drive(GUARD_INITIAL, [view(SPEAKERS, "speakers", [takes, other])]).actions).toEqual([
        { kind: "mute", device: "pair:12", trackId: "12", outputDevice: SPEAKERS },
        { kind: "mute", device: "device:usb", trackId: "13", outputDevice: SPEAKERS },
      ]);
    });
  });

  // The owner's state: the Lead is armed by hand over speakers, then a loop start moves the
  // microphone to the Takes lane. The Lead then has no input and reads "automatic" by default.
  describe("a mute follows the microphone between the Lead and Takes", () => {
    const pair = { device: "pair:12" };
    const leadLive = t("11", pair);
    const takesIdle = t("12", { ...pair, armed: false, hasInput: false });
    const leadMuted = t("11", { ...pair, monitor: "off" });
    const leadGone = t("11", { ...pair, armed: false, hasInput: false });                 // lost the mic: default mode
    const takesMuted = t("12", { ...pair, monitor: "off", willArm: true });

    it("mute on the Lead → claim to Takes → headphones back restores Hear on Takes", () => {
      const { state, actions } = drive(GUARD_INITIAL, [
        view(PHONES, "headphones", [leadLive, takesIdle]),
        view(SPEAKERS, "speakers", [leadLive, takesIdle]),
        view(SPEAKERS, "speakers", [leadMuted, takesIdle]),
        view(SPEAKERS, "speakers", [leadGone, takesMuted]),      // loop_record claimed the microphone
      ]);
      expect(actions).toEqual([{ kind: "mute", device: "pair:12", trackId: "11", outputDevice: SPEAKERS }]);
      expect(state.override).toBe(false);                        // nobody turned anything on
      expect(state.mutes["pair:12"]).toMatchObject({ trackId: "12", status: "muted", mode: "automatic" });
      const back = guardObserve(state, view(PHONES, "headphones", [leadGone, takesMuted]));
      expect(back.actions).toEqual([{ kind: "restore", device: "pair:12", trackId: "12", mode: "automatic" }]);
    });

    it("the mirror: muted through Takes, then the Lead is armed by hand", () => {
      const takesLive = t("12", { ...pair, willArm: true });
      const { state } = drive(GUARD_INITIAL, [
        view(PHONES, "headphones", [leadGone, takesLive]),
        view(SPEAKERS, "speakers", [leadGone, takesLive]),
        view(SPEAKERS, "speakers", [leadGone, takesMuted]),
        // arm_track on the Lead moves the microphone there; Takes reads its default again.
        view(SPEAKERS, "speakers", [leadMuted, t("12", { ...pair, armed: false, hasInput: false, willArm: true })]),
      ]);
      expect(state.override).toBe(false);
      expect(state.mutes["pair:12"]).toMatchObject({ trackId: "11", status: "muted" });
      const back = guardObserve(state, view(PHONES, "headphones", [leadMuted, t("12", { ...pair, armed: false, hasInput: false, willArm: true })]));
      expect(back.actions).toEqual([{ kind: "restore", device: "pair:12", trackId: "11", mode: "automatic" }]);
    });

    it("a lane with NO input reading 'automatic' is never taken for someone turning Hear on", () => {
      // Neither lane has the microphone for a moment (the input closed): keep the mute.
      const { state } = drive(GUARD_INITIAL, [
        view(SPEAKERS, "speakers", [leadLive, takesIdle]),
        view(SPEAKERS, "speakers", [leadMuted, takesIdle]),
        view(SPEAKERS, "speakers", [leadGone, takesIdle]),
      ]);
      expect(state.override).toBe(false);
      expect(state.mutes["pair:12"]).toMatchObject({ status: "muted" });
    });

    it("a lane that HAS the microphone and reads on again is still the singer's choice", () => {
      const { state } = drive(GUARD_INITIAL, [
        view(SPEAKERS, "speakers", [leadLive, takesIdle]),
        view(SPEAKERS, "speakers", [leadMuted, takesIdle]),
        view(SPEAKERS, "speakers", [leadGone, t("12", { ...pair, willArm: true })]),   // Takes has it, and it is on
      ]);
      expect(state.override).toBe(true);
      expect(state.mutes).toEqual({});
    });
  });

  it("keeps the mute until the engine has answered the restore, and asks again after a refusal", () => {
    const muted = drive(GUARD_INITIAL, [
      view(PHONES, "headphones", [t("12")]),
      view(SPEAKERS, "speakers", [t("12")]),
      view(SPEAKERS, "speakers", [t("12", { monitor: "off" })]),
    ]).state;
    const back = guardObserve(muted, view(PHONES, "headphones", [t("12", { monitor: "off" })]));
    expect(back.actions.map((a) => a.kind)).toEqual(["restore"]);
    expect(back.state.mutes["track:12"]).toMatchObject({ status: "restoring" });    // not forgotten yet
    expect(guardObserve(back.state, view(PHONES, "headphones", [t("12", { monitor: "off" })])).actions).toEqual([]);   // in flight: once

    // Refused (the track had lost its input): still the guard's, not asked again in a loop…
    const refused = guardRestored(back.state, "track:12", "12", false);
    expect(refused.mutes["track:12"]).toMatchObject({ status: "muted" });
    const same = guardObserve(refused, view(PHONES, "headphones", [t("12", { monitor: "off" })]));
    expect(same.actions).toEqual([]);
    // …and asked again as soon as the track changes (an input lands on it).
    const changed = guardObserve(same.state, view(PHONES, "headphones", [t("12", { monitor: "off", armed: false })]));
    expect(changed.actions).toEqual([{ kind: "restore", device: "track:12", trackId: "12", mode: "automatic" }]);
    expect(guardRestored(changed.state, "track:12", "12", true).mutes).toEqual({});

    // A refused restore is also tried again when the output goes away and comes back.
    const out = guardObserve(same.state, view(SPEAKERS, "speakers", [t("12", { monitor: "off" })]));
    expect(out.actions).toEqual([]);
    expect(guardObserve(out.state, view(PHONES, "headphones", [t("12", { monitor: "off" })])).actions.map((a) => a.kind)).toEqual(["restore"]);
  });

  it("a late restore answer for a mute the singer already took over changes nothing", () => {
    const muted = drive(GUARD_INITIAL, [view(SPEAKERS, "speakers", [t("12")]), view(SPEAKERS, "speakers", [t("12", { monitor: "off" })])]).state;
    const back = guardObserve(muted, view(PHONES, "headphones", [t("12", { monitor: "off" })])).state;
    const taken = guardUserToggled(back, "track:12", false);
    expect(guardRestored(taken, "track:12", "12", true)).toBe(taken);
  });

  it("a mute still in flight when the headphones return is restored once it has landed", () => {
    const first = guardObserve(GUARD_INITIAL, view(SPEAKERS, "speakers", [t("12")]));
    const back = guardObserve(first.state, view(PHONES, "headphones", [t("12")]));
    expect(back.actions).toEqual([]);                       // nothing to restore yet
    const landed = guardResult(back.state, "track:12", "12", true);
    expect(guardObserve(landed, view(PHONES, "headphones", [t("12")])).actions.map((a) => a.kind)).toEqual(["restore"]);
  });

  it("a late answer for a mute the singer already took over changes nothing", () => {
    const first = guardObserve(GUARD_INITIAL, view(SPEAKERS, "speakers", [t("12")]));
    const taken = guardUserToggled(first.state, "track:12", true);
    expect(guardResult(taken, "track:12", "12", true)).toBe(taken);
  });

  // A snapshot can change a track's device key while a command for it is in flight: an In
  // pick (device:A → device:B), or the loop engaging on a track with no chosen input
  // (track:X → pair:T). The answer must still find its mute.
  describe("an answer finds its mute after the device was re-keyed mid-flight", () => {
    const before = t("12");                                 // key track:12
    const after = t("12", { device: "pair:12" });
    const afterMuted = t("12", { device: "pair:12", monitor: "off" });

    it("a mute", () => {
      const sent = guardObserve(GUARD_INITIAL, view(SPEAKERS, "speakers", [before]));
      expect(sent.actions).toEqual([{ kind: "mute", device: "track:12", trackId: "12", outputDevice: SPEAKERS }]);
      const rekeyed = guardObserve(sent.state, view(SPEAKERS, "speakers", [after]));
      expect(rekeyed.actions).toEqual([]);                  // still in flight: not sent twice
      expect(Object.keys(rekeyed.state.mutes)).toEqual(["pair:12"]);
      const answered = guardResult(rekeyed.state, "track:12", "12", true);   // the key it was SENT under
      expect(answered.mutes["pair:12"]).toMatchObject({ trackId: "12", status: "pending" });
      // Not stranded: the snapshot shows it off, and the headphones bring it back.
      const landed = guardObserve(answered, view(SPEAKERS, "speakers", [afterMuted]));
      expect(landed.state.mutes["pair:12"]).toMatchObject({ status: "muted" });
      expect(guardObserve(landed.state, view(PHONES, "headphones", [afterMuted])).actions)
        .toEqual([{ kind: "restore", device: "pair:12", trackId: "12", mode: "automatic" }]);
      // A refusal is seen too.
      expect(guardResult(rekeyed.state, "track:12", "12", false).mutes["pair:12"]).toMatchObject({ status: "failed" });
    });

    it("a restore", () => {
      const muted = drive(GUARD_INITIAL, [
        view(PHONES, "headphones", [before]),
        view(SPEAKERS, "speakers", [before]),
        view(SPEAKERS, "speakers", [t("12", { monitor: "off" })]),
      ]).state;
      const sent = guardObserve(muted, view(PHONES, "headphones", [t("12", { monitor: "off" })]));
      expect(sent.actions).toEqual([{ kind: "restore", device: "track:12", trackId: "12", mode: "automatic" }]);
      const rekeyed = guardObserve(sent.state, view(PHONES, "headphones", [afterMuted]));
      expect(rekeyed.actions).toEqual([]);
      expect(rekeyed.state.mutes["pair:12"]).toMatchObject({ status: "restoring" });
      expect(guardRestored(rekeyed.state, "track:12", "12", true).mutes).toEqual({});
      // Refused: the guard keeps it under the key the device has NOW, and asks again later.
      const refused = guardRestored(rekeyed.state, "track:12", "12", false);
      expect(Object.keys(refused.mutes)).toEqual(["pair:12"]);
      expect(refused.mutes["pair:12"]).toMatchObject({ status: "muted" });
    });

    it("an answer never lands on another track's mute", () => {
      const sent = guardObserve(GUARD_INITIAL, view(SPEAKERS, "speakers", [before, t("13")]));
      const taken = guardUserToggled(sent.state, "track:12", false);       // 12's mute is the singer's now
      expect(guardResult(taken, "track:12", "12", true)).toBe(taken);      // 13's stays "sending"
      expect(taken.mutes["track:13"]).toMatchObject({ status: "sending" });
    });
  });

  it("forgets a mute whose track is gone", () => {
    const { state } = drive(GUARD_INITIAL, [view(SPEAKERS, "speakers", [t("12")])]);
    expect(guardObserve(state, view(SPEAKERS, "speakers", [])).state.mutes).toEqual({});
  });

  it("a new project starts from nothing: no restore of the old song's mute, no override", () => {
    let { state } = drive(GUARD_INITIAL, [
      view(PHONES, "headphones", [t("12")]),
      view(SPEAKERS, "speakers", [t("12")]),
      view(SPEAKERS, "speakers", [t("12", { monitor: "off" })]),
    ]);
    state = { ...state, override: true };
    const next = guardObserve(state, view(PHONES, "headphones", [t("12", { monitor: "off" })], 2));
    expect(next.actions).toEqual([]);
    expect(next.state).toMatchObject({ projectEpoch: 2, override: false, mutes: {} });
  });

  it("a mute a setup recipe made on speakers is the guard's to restore", () => {
    let state = guardObserve(GUARD_INITIAL, view(SPEAKERS, "speakers", [t("12", { monitor: "off" })])).state;
    state = guardAdopt(state, "track:12", "12");
    const back = guardObserve(state, view(PHONES, "headphones", [t("12", { monitor: "off" })]));
    expect(back.actions).toEqual([{ kind: "restore", device: "track:12", trackId: "12", mode: "automatic" }]);
  });
});

describe("the guard store", () => {
  type Call = { trackId: string; mode: string };
  const make = (answer: (call: Call) => { ok: boolean; deferred: boolean } = () => ({ ok: true, deferred: false })) => {
    const calls: Call[] = [];
    const store = createSpeakerGuard({
      setMonitor: async (trackId, mode) => { calls.push({ trackId, mode }); return answer({ trackId, mode }); },
    });
    return { calls, store };
  };
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  it("sends one mute, says why, and restores with the headphones note", async () => {
    const { calls, store } = make();
    store.getState().observe(view(PHONES, "headphones", [t("12")]));
    store.getState().observe(view(SPEAKERS, "speakers", [t("12")]));
    store.getState().observe(view(SPEAKERS, "speakers", [t("12")]));    // a second snapshot before the answer
    await settle();
    expect(calls).toEqual([{ trackId: "12", mode: "off" }]);
    expect(store.getState().note).toBe(speakerMutedNote(SPEAKERS));
    expect(store.getState().note).toMatch(/^Hear myself is off/);
    const seq = store.getState().noteSeq;

    store.getState().observe(view(SPEAKERS, "speakers", [t("12", { monitor: "off" })]));
    store.getState().observe(view(PHONES, "headphones", [t("12", { monitor: "off" })]));
    await settle();
    expect(calls).toEqual([{ trackId: "12", mode: "off" }, { trackId: "12", mode: "automatic" }]);
    expect(store.getState().note).toBe(HEADPHONES_BACK_NOTE);
    expect(store.getState().noteSeq).toBe(seq + 1);
  });

  it("says a mute or a restore waits for the take when the engine defers it", async () => {
    const { store } = make(() => ({ ok: true, deferred: true }));
    store.getState().observe(view(SPEAKERS, "speakers", [t("12")]));
    await settle();
    expect(store.getState().note).toBe(SPEAKER_MUTE_PENDING_NOTE);
    store.getState().observe(view(PHONES, "headphones", [t("12")]));
    await settle();
    expect(store.getState().note).toBe(HEADPHONES_BACK_PENDING_NOTE);
  });

  it("a refused mute is said out loud, not resent while nothing changes, and resent when the track does", async () => {
    let refuse = true;
    const { calls, store } = make(() => ({ ok: !refuse, deferred: false }));
    store.getState().observe(view(SPEAKERS, "speakers", [t("12")]));
    await settle();
    store.getState().observe(view(SPEAKERS, "speakers", [t("12")]));
    await settle();
    expect(calls).toHaveLength(1);
    expect(store.getState().note).toBe(speakerMuteFailedNote(SPEAKERS));
    expect(store.getState().note).toMatch(/could not be turned off/);
    // The input closed with the output (the refresh), then the singer arms again.
    store.getState().observe(view(SPEAKERS, "speakers", [t("12", { armed: false, hasInput: false })]));
    await settle();
    expect(calls).toHaveLength(1);
    refuse = false;
    store.getState().observe(view(SPEAKERS, "speakers", [t("12")]));
    await settle();
    expect(calls).toEqual([{ trackId: "12", mode: "off" }, { trackId: "12", mode: "off" }]);
    expect(store.getState().note).toBe(speakerMutedNote(SPEAKERS));
  });

  it("a refused restore keeps the mute, says nothing false, and goes again when the track changes", async () => {
    let refuseRestore = true;
    const { calls, store } = make((call) => ({ ok: call.mode === "off" || !refuseRestore, deferred: false }));
    store.getState().observe(view(SPEAKERS, "speakers", [t("12")]));
    await settle();
    store.getState().observe(view(SPEAKERS, "speakers", [t("12", { monitor: "off" })]));
    store.getState().observe(view(PHONES, "headphones", [t("12", { monitor: "off" })]));
    await settle();
    expect(calls.map((c) => c.mode)).toEqual(["off", "automatic"]);
    expect(store.getState().note).toBe(speakerMutedNote(SPEAKERS));           // no "Headphones are back" for a restore that did not land
    expect(store.getState().guard.mutes["track:12"]).toMatchObject({ status: "muted" });
    store.getState().observe(view(PHONES, "headphones", [t("12", { monitor: "off" })]));
    await settle();
    expect(calls).toHaveLength(2);                                            // not hammered
    refuseRestore = false;
    store.getState().observe(view(PHONES, "headphones", [t("12", { monitor: "off", armed: false })]));
    await settle();
    expect(calls.map((c) => c.mode)).toEqual(["off", "automatic", "automatic"]);
    expect(store.getState().note).toBe(HEADPHONES_BACK_NOTE);
    expect(store.getState().guard.mutes).toEqual({});
  });

  it("userToggled finds the track's device, and only overrides on speakers", async () => {
    const { calls, store } = make();
    const mic = { device: "device:mic" };
    store.getState().observe(view(SPEAKERS, "speakers", [t("11", mic), t("12", { ...mic, armed: false })]));
    await settle();
    expect(calls).toEqual([{ trackId: "11", mode: "off" }]);
    store.getState().observe(view(SPEAKERS, "speakers", [t("11", { ...mic, monitor: "off" }), t("12", { ...mic, monitor: "off", armed: false })]));
    // The singer uses the OTHER lane's switch: same device, so the guard's mute is theirs now.
    store.getState().userToggled("12", true);
    expect(store.getState().guard.override).toBe(true);
    expect(store.getState().guard.mutes).toEqual({});
    store.getState().observe(view(SPEAKERS, "speakers", [t("11", mic), t("12", { ...mic, armed: false })]));
    await settle();
    expect(calls).toHaveLength(1);                          // not muted again
  });

  it("a mute answered after its track was re-keyed is not stranded: the headphones still restore it", async () => {
    let release: (() => void) | null = null;
    const calls: Call[] = [];
    const store = createSpeakerGuard({
      setMonitor: async (trackId, mode) => {
        calls.push({ trackId, mode });
        if (mode === "off") await new Promise<void>((resolve) => { release = resolve; });
        return { ok: true, deferred: false };
      },
    });
    store.getState().observe(view(PHONES, "headphones", [t("12")]));
    store.getState().observe(view(SPEAKERS, "speakers", [t("12")]));                       // mute sent under track:12
    store.getState().observe(view(SPEAKERS, "speakers", [t("12", { device: "device:usb" })]));   // an In pick, mid-flight
    release!();
    await settle(); await settle();
    expect(store.getState().guard.mutes["device:usb"]).toMatchObject({ status: "pending" });
    expect(store.getState().note).toBe(speakerMutedNote(SPEAKERS));
    store.getState().observe(view(SPEAKERS, "speakers", [t("12", { device: "device:usb", monitor: "off" })]));
    store.getState().observe(view(PHONES, "headphones", [t("12", { device: "device:usb", monitor: "off" })]));
    await settle();
    expect(calls).toEqual([{ trackId: "12", mode: "off" }, { trackId: "12", mode: "automatic" }]);
    expect(store.getState().guard.mutes).toEqual({});
  });

  it("a mute that lands after the headphones are back is put right without another look", async () => {
    let release: (() => void) | null = null;
    const calls: Call[] = [];
    const store = createSpeakerGuard({
      setMonitor: async (trackId, mode) => {
        calls.push({ trackId, mode });
        if (mode === "off") await new Promise<void>((resolve) => { release = resolve; });
        return { ok: true, deferred: false };
      },
    });
    store.getState().observe(view(SPEAKERS, "speakers", [t("12")]));
    store.getState().observe(view(PHONES, "headphones", [t("12")]));
    expect(calls).toEqual([{ trackId: "12", mode: "off" }]);
    release!();
    await settle(); await settle();
    expect(calls).toEqual([{ trackId: "12", mode: "off" }, { trackId: "12", mode: "automatic" }]);
  });
});
