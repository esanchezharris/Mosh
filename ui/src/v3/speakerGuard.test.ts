import { describe, expect, it } from "vitest";
import type { Snapshot, Track } from "../types";
import {
  GUARD_INITIAL, HEADPHONES_BACK_NOTE, HEADPHONES_BACK_PENDING_NOTE, SPEAKER_MUTE_PENDING_NOTE,
  createSpeakerGuard, guardAdopt, guardObserve, guardResult, guardUserToggled, guardViewOf, isHeardLive,
  speakerMutedNote,
  type GuardAction, type GuardRoute, type GuardState, type GuardTrack, type GuardView,
} from "./speakerGuard";
import { outputRouteOf } from "./vocalSetup";

// The speaker guard's rules (speakerGuard.ts), one at a time, against the pure reducer;
// then the store around it, which sends the commands and says what it did.

const SPEAKERS = "MacBook Pro Speakers";
const PHONES = "External Headphones";
const USB = "Scarlett 2i2";

const t = (id: string, over: Partial<GuardTrack> = {}): GuardTrack =>
  ({ id, monitor: "automatic", armed: true, device: `track:${id}`, ...over });
const view = (outputDevice: string, route: GuardRoute, tracks: GuardTrack[], projectEpoch = 1): GuardView =>
  ({ projectEpoch, outputDevice, route, tracks });

/** Feed views through the reducer, answering every mute as applied and showing the result
 *  in the next view the caller gives. Returns the state and every action asked for. */
function drive(start: GuardState, views: GuardView[]): { state: GuardState; actions: GuardAction[] } {
  let state = start;
  const all: GuardAction[] = [];
  for (const v of views) {
    const step = guardObserve(state, v);
    state = step.state;
    for (const a of step.actions) if (a.kind === "mute") state = guardResult(state, a.device, a.trackId, true);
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
        { id: "1", monitor: "automatic", armed: true, device: "device:mic" },
        { id: "2", monitor: "on", armed: false, device: "device:mic" },
        { id: "3", monitor: "automatic", armed: true, device: "track:3" },
      ],
    });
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

  it("a refused mute is not retried until the output changes", () => {
    const first = guardObserve(GUARD_INITIAL, view(SPEAKERS, "speakers", [t("12")]));
    const failed = guardResult(first.state, "track:12", "12", false);
    expect(guardObserve(failed, view(SPEAKERS, "speakers", [t("12")])).actions).toEqual([]);
    const phones = guardObserve(failed, view(PHONES, "headphones", [t("12")]));
    expect(phones.actions).toEqual([]);                     // nothing was muted, nothing to restore
    expect(guardObserve(phones.state, view(SPEAKERS, "speakers", [t("12")])).actions).toHaveLength(1);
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

  it("a refused mute says nothing and is not sent again", async () => {
    const { calls, store } = make(() => ({ ok: false, deferred: false }));
    store.getState().observe(view(SPEAKERS, "speakers", [t("12")]));
    await settle();
    store.getState().observe(view(SPEAKERS, "speakers", [t("12")]));
    await settle();
    expect(calls).toHaveLength(1);
    expect(store.getState().note).toBeNull();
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
