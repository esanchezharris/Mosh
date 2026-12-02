import { create } from "zustand";
import { useStore } from "../store";
import type { AudioSelection, CommandResult, OutputRoute, Snapshot, Track } from "../types";
import { outputRouteOf, setInputMonitor } from "./vocalSetup";

// The speaker guard: no live microphone into loudspeakers.
//
// ONE guard for the whole app (RecordingSetup mounts its hook; the Booth, the checklist and
// the track header's HEAR switch only read it and tell it what the singer chose). It used to
// be two ref-based instances that each watched one lane, so a Lead armed by hand was never
// seen, and anything the guard turned off stayed off after the headphones came back.
//
// The rules, all in `guardObserve` / `guardUserToggled` / `guardResult` below (pure):
//
//  WATCH    every audio track that is heard live: (armed && monitor "automatic") || monitor
//           "on". Monitoring belongs to the INPUT DEVICE, so the guard mutes once per device.
//  MUTE     while the output is a loudspeaker and the singer has not overridden it.
//  REMEMBER what it muted and the output it left (`from`).
//  RESTORE  when the output is headphones again, or is the same device it left -- and only
//           what the guard itself muted, and only if nobody changed it since.
//  OVERRIDE turning Hear on over speakers is the singer's call: the guard stands down until
//           the output changes. Every output change clears it, so the next unplug mutes again.
//  UNKNOWN  a route the hardware does not name (USB, Bluetooth) falls back to the device's
//           name (outputRouteOf), which keeps "MacBook Pro Speakers" muting on older engines.
//  PROJECT  a new project starts from nothing.
//
// A mute sent while a take is rolling is deferred by the engine until the take ends
// (set_input_monitor answers deferred:true); the guard waits for it rather than resending.

export type GuardRoute = OutputRoute;

/** What the guard needs to know about one track. */
export interface GuardTrack {
  id: string;
  monitor: "off" | "automatic" | "on";
  armed: boolean;
  /** The input device the track's monitoring belongs to. Tracks with no chosen input are
   *  each their own key: the snapshot does not say which device feeds them. */
  device: string;
}

export interface GuardView {
  projectEpoch: number;
  outputDevice: string;
  route: GuardRoute;
  tracks: GuardTrack[];
}

export interface GuardOutput { outputDevice: string; route: GuardRoute }

export interface GuardMute {
  trackId: string;
  /** What to put back. */
  mode: "automatic" | "on";
  /** The output the session was on before the speakers (null: it started on speakers). */
  from: GuardOutput | null;
  /** sending: the command is in flight. pending: the engine took it (or deferred it to the
   *  end of the take) and the snapshot has not shown "off" yet. muted: the snapshot shows
   *  it off, so a later "on" can only be someone else's doing. failed: the engine refused;
   *  not retried until the output changes. */
  status: "sending" | "pending" | "muted" | "failed";
}

export interface GuardState {
  projectEpoch: number | null;
  /** The output last observed (null before the first observation). */
  output: GuardOutput | null;
  /** The last output that was not a loudspeaker. */
  home: GuardOutput | null;
  override: boolean;
  /** Keyed by input device (GuardTrack.device). */
  mutes: Record<string, GuardMute>;
}

export type GuardAction =
  | { kind: "mute"; device: string; trackId: string; outputDevice: string }
  | { kind: "restore"; device: string; trackId: string; mode: "automatic" | "on" };

export const GUARD_INITIAL: GuardState = { projectEpoch: null, output: null, home: null, override: false, mutes: {} };

/** A track the microphone is heard through right now. */
export function isHeardLive(track: Pick<GuardTrack, "monitor" | "armed">): boolean {
  return (track.armed && track.monitor === "automatic") || track.monitor === "on";
}

const deviceKeyOf = (track: Track): string =>
  track.input?.deviceID && track.input.kind !== "midi" ? `device:${track.input.deviceID}` : `track:${track.id}`;

/** The guard's view of a snapshot: audio tracks only (a MIDI input makes no feedback). */
export function guardViewOf(snapshot: Pick<Snapshot, "tracks" | "audio">, projectEpoch: number): GuardView {
  const audio: Partial<AudioSelection> = snapshot.audio ?? {};
  return {
    projectEpoch,
    outputDevice: audio.outputDevice ?? "",
    route: outputRouteOf(audio),
    tracks: snapshot.tracks
      .filter((t) => t.type === "audio" && t.inputType !== "midi" && !t.isGroup && !t.isReturn)
      .map((t) => ({ id: t.id, monitor: t.monitor ?? "automatic", armed: t.armed === true, device: deviceKeyOf(t) })),
  };
}

/** Does `from` say the output is back where it was? */
function isBack(view: GuardView, from: GuardOutput | null): boolean {
  if (view.route === "speakers") return false;
  if (view.route === "headphones") return true;
  return !!from && from.outputDevice !== "" && from.outputDevice === view.outputDevice;
}

/** One look at the session. Idempotent: the same view twice asks for nothing the second time. */
export function guardObserve(prev: GuardState, view: GuardView): { state: GuardState; actions: GuardAction[] } {
  const fresh = prev.projectEpoch !== view.projectEpoch;
  const base: GuardState = fresh ? { ...GUARD_INITIAL, projectEpoch: view.projectEpoch } : prev;
  const now: GuardOutput = { outputDevice: view.outputDevice, route: view.route };
  const moved = !!base.output && (base.output.route !== now.route || base.output.outputDevice !== now.outputDevice);
  let override = moved ? false : base.override;
  const home = now.route === "speakers" ? base.home : now;
  const mutes: Record<string, GuardMute> = {};
  const actions: GuardAction[] = [];
  const byId = new Map(view.tracks.map((t) => [t.id, t]));

  for (const [device, mute] of Object.entries(base.mutes)) {
    const track = byId.get(mute.trackId);
    if (!track) continue;                                   // the track is gone
    if (mute.status === "failed") { if (!moved) mutes[device] = mute; continue; }
    if (mute.status === "sending") { mutes[device] = mute; continue; }
    if (mute.status === "muted" && track.monitor !== "off") {
      // Someone turned it back on since: it is theirs now, and over speakers that is a choice.
      if (view.route === "speakers") override = true;
      continue;
    }
    const seen: GuardMute = mute.status === "pending" && track.monitor === "off" ? { ...mute, status: "muted" } : mute;
    if (isBack(view, seen.from)) {
      actions.push({ kind: "restore", device, trackId: seen.trackId, mode: seen.mode });
      continue;
    }
    mutes[device] = seen;
  }

  if (view.route === "speakers" && !override) {
    for (const track of view.tracks) {
      if (!isHeardLive(track) || mutes[track.device]) continue;
      mutes[track.device] = { trackId: track.id, mode: track.monitor === "on" ? "on" : "automatic", from: home, status: "sending" };
      actions.push({ kind: "mute", device: track.device, trackId: track.id, outputDevice: view.outputDevice });
    }
  }
  return { state: { projectEpoch: view.projectEpoch, output: now, home, override, mutes }, actions };
}

/** The engine's answer to a mute the guard sent. `ok` covers applied and deferred. */
export function guardResult(state: GuardState, device: string, trackId: string, ok: boolean): GuardState {
  const mute = state.mutes[device];
  if (!mute || mute.trackId !== trackId || mute.status !== "sending") return state;   // superseded
  return { ...state, mutes: { ...state.mutes, [device]: { ...mute, status: ok ? "pending" : "failed" } } };
}

/** The singer used a Hear switch on `device`. Whatever the guard held for it is theirs now;
 *  turning it ON over speakers stands the guard down until the output changes. */
export function guardUserToggled(state: GuardState, device: string, on: boolean): GuardState {
  const { [device]: _dropped, ...mutes } = state.mutes;
  return { ...state, mutes, override: state.override || (on && state.output?.route === "speakers") };
}

/** A setup recipe turned Hear off on speakers before the guard could (startSong.ts,
 *  vocalSetup.ts): the guard owns that mute, so headphones bring it back. */
export function guardAdopt(state: GuardState, device: string, trackId: string): GuardState {
  if (state.mutes[device]) return state;
  return { ...state, mutes: { ...state.mutes, [device]: { trackId, mode: "automatic", from: state.home, status: "pending" } } };
}

// ── The notes, in the singer's words ────────────────────────────────────────────────

export function speakerMutedNote(outputDevice: string): string {
  return `Hear myself is off: sound is playing through ${outputDevice || "the speakers"}. Plug headphones in and it comes back on.`;
}
export const SPEAKER_MUTE_PENDING_NOTE = "Sound moved to the speakers: Hear myself turns off when this take ends.";
export const HEADPHONES_BACK_NOTE = "Headphones are back — Hear myself is on";
export const HEADPHONES_BACK_PENDING_NOTE = "Headphones are back — Hear myself turns on when this take ends";

// ── The one instance ────────────────────────────────────────────────────────────────

export interface GuardIO {
  setMonitor: (trackId: string, mode: "off" | "automatic" | "on") => Promise<{ ok: boolean; deferred: boolean }>;
}

export interface SpeakerGuardStore {
  guard: GuardState;
  /** The latest thing the guard did, for whoever shows status (`noteSeq` moves each time). */
  note: string | null;
  noteSeq: number;
  /** The session as last seen; `null` before the first look. */
  view: GuardView | null;
  observe: (view: GuardView) => void;
  /** A Hear switch was used by hand on this track (`on`: it was turned on). */
  userToggled: (trackId: string, on: boolean) => void;
  /** A setup recipe muted this track because of the speakers. */
  adopt: (trackId: string) => void;
  reset: () => void;
}

/** Build a guard over `io`. The app uses `useSpeakerGuardStore`; tests build their own. */
export function createSpeakerGuard(io: GuardIO) {
  return create<SpeakerGuardStore>((set, get) => {
    const say = (note: string) => set((s) => ({ note, noteSeq: s.noteSeq + 1 }));
    const deviceOf = (trackId: string): string =>
      get().view?.tracks.find((t) => t.id === trackId)?.device ?? `track:${trackId}`;
    const run = (action: GuardAction) => {
      if (action.kind === "mute") {
        void io.setMonitor(action.trackId, "off").catch(() => ({ ok: false, deferred: false })).then((r) => {
          const before = get().guard;
          const after = guardResult(before, action.device, action.trackId, r.ok);
          if (after === before) return;                     // the singer or a new project took over
          set({ guard: after });
          if (r.ok) say(r.deferred ? SPEAKER_MUTE_PENDING_NOTE : speakerMutedNote(action.outputDevice));
          const view = get().view;
          if (view) get().observe(view);                    // the output may have moved meanwhile
        });
      } else {
        void io.setMonitor(action.trackId, action.mode).catch(() => ({ ok: false, deferred: false })).then((r) => {
          if (r.ok) say(r.deferred ? HEADPHONES_BACK_PENDING_NOTE : HEADPHONES_BACK_NOTE);
        });
      }
    };
    return {
      guard: GUARD_INITIAL, note: null, noteSeq: 0, view: null,
      observe: (view) => {
        const { state, actions } = guardObserve(get().guard, view);
        set({ guard: state, view });
        actions.forEach(run);
      },
      userToggled: (trackId, on) => set((s) => ({ guard: guardUserToggled(s.guard, deviceOf(trackId), on) })),
      adopt: (trackId) => set((s) => ({ guard: guardAdopt(s.guard, deviceOf(trackId), trackId) })),
      reset: () => set({ guard: GUARD_INITIAL, note: null, view: null }),
    };
  });
}

const liveIO: GuardIO = {
  setMonitor: async (trackId, mode) => {
    const exec = (command: string, args?: Record<string, unknown>): Promise<CommandResult | null> =>
      useStore.getState().exec(command, args ?? {});
    const r = await setInputMonitor(exec, trackId, mode);
    return { ok: r.ok, deferred: r.deferred };
  },
};

export const useSpeakerGuardStore = createSpeakerGuard(liveIO);

/** For callers outside React (the HEAR switch, the setup recipes). */
export const speakerGuard = {
  userToggled: (trackId: string, on: boolean) => useSpeakerGuardStore.getState().userToggled(trackId, on),
  adopt: (trackId: string) => useSpeakerGuardStore.getState().adopt(trackId),
};

/** Test hook. */
export function __resetSpeakerGuardForTests() { useSpeakerGuardStore.getState().reset(); useSpeakerGuardStore.setState({ noteSeq: 0 }); }
