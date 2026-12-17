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
//           "on" -- and the engaged loop's Takes lane on "automatic" even while it is not
//           armed, because every loop start arms it and rolls in the same command.
//           Monitoring belongs to the INPUT DEVICE, so the guard mutes once per device; the
//           loop's Lead and Takes lanes are one microphone and share one key. The mute is
//           sent to the track of the device that has the input, whichever track was heard.
//  MUTE     while the output is a loudspeaker and the singer has not overridden it.
//  REMEMBER what it muted and the output it left (`from`). The mute follows the DEVICE: when
//           the microphone moves between the Lead and Takes (the loop's claim), the mute is
//           re-pointed at the lane that carries it now.
//  RESTORE  when the output is headphones again, or is the same device it left -- and only
//           what the guard itself muted, and only if nobody changed it since. The mute is
//           forgotten once the engine has answered the restore, not before.
//  OVERRIDE turning Hear on over speakers is the singer's call: the guard stands down until
//           the output changes. Every output change clears it, so the next unplug mutes again.
//           A lane that merely LOST the microphone reads "automatic" by default: that is not
//           a choice, and is never read as one.
//  NO INPUT a track no input feeds says nothing about its microphone. While another track of
//           the same device has the input, THAT track's mode is the device's (heardMonitorOf,
//           and again in guardObserve): the singer's Hear-off on the Lead is not undone
//           because the Takes lane beside it reads the default.
//  UNKNOWN  a route the hardware does not name (USB, Bluetooth) falls back to the device's
//           name (outputRouteOf), which keeps "MacBook Pro Speakers" muting on older engines.
//  REFUSED  a mute the engine refused is said out loud and tried again as soon as anything
//           about that microphone's tracks changes (or the output moves) -- never in a loop.
//  IN FLIGHT an answer finds its mute by the track it was sent to, whatever key the device
//           has by then (an In pick, or engaging the loop, re-keys a track mid-command).
//  PROJECT  a new project starts from nothing.
//
// A mute sent while a take is rolling is deferred by the engine until the take ends
// (set_input_monitor answers deferred:true); the guard waits for it rather than resending.
// A mute sent to a track no input feeds yet is kept by the engine and applied before the
// input is armed (queued:true); the snapshot shows it as the track's mode meanwhile.

export type GuardRoute = OutputRoute;

/** What the guard needs to know about one track. */
export interface GuardTrack {
  id: string;
  monitor: "off" | "automatic" | "on";
  armed: boolean;
  /** An input feeds the track right now. A track without one reports the DEFAULT monitor
   *  mode ("automatic"), which says nothing about what anyone chose. */
  hasInput: boolean;
  /** The engaged loop's Takes lane: any loop start arms it and rolls at once. */
  willArm?: boolean;
  /** The input device the track's monitoring belongs to. The loop's Lead and Takes lanes
   *  share one; other tracks with no chosen input are each their own key (the snapshot does
   *  not say which device feeds them). */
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
  /** The track the mute was last sent to, or was last seen carrying the microphone. */
  trackId: string;
  /** What to put back. */
  mode: "automatic" | "on";
  /** The output the session was on before the speakers (null: it started on speakers). */
  from: GuardOutput | null;
  /** sending: the mute is in flight. pending: the engine took it (or deferred it to the
   *  end of the take) and the snapshot has not shown "off" yet. muted: the snapshot shows
   *  it off, so a later "on" can only be someone else's doing. restoring: the restore is in
   *  flight. failed: the engine refused the mute; tried again when `sig` no longer matches
   *  the device's tracks, or the output moves. */
  status: "sending" | "pending" | "muted" | "restoring" | "failed";
  /** The device's tracks as they were when the last command for it was sent. */
  sig?: string;
  /** A restore the engine refused: not sent again while the tracks still look like this. */
  restoreRefusedAt?: string;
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

/** A track the microphone is heard through right now -- or will be the instant a loop
 *  start arms it. */
export function isHeardLive(track: Pick<GuardTrack, "monitor" | "armed" | "willArm">): boolean {
  return ((track.armed || track.willArm === true) && track.monitor === "automatic") || track.monitor === "on";
}

const waveDeviceOf = (track: Track | undefined): string =>
  track?.input?.deviceID && track.input.kind !== "midi" ? track.input.deviceID : "";

/** The monitor mode a track is HEARD with. Monitoring belongs to the input device, and the
 *  vocal loop's Lead and Takes lanes are one microphone that sits on one lane at a time: the
 *  lane it is not on has no input, and an engine that reports the default ("automatic") for
 *  such a lane says nothing about the microphone. So a lane of the engaged pair that no
 *  input feeds reads its partner's mode while the partner has the input. (A current engine
 *  already answers this way; a mode queued for an input-less pair is reported on both.) */
export function heardMonitorOf(snapshot: Pick<Snapshot, "tracks" | "loop">, trackId: string | null | undefined): NonNullable<Track["monitor"]> | undefined {
  const track = trackId ? snapshot.tracks.find((t) => t.id === trackId) : undefined;
  if (!track) return undefined;
  const own = track.monitor ?? "automatic";
  const loop = snapshot.loop;
  if (!loop?.engaged || track.hasInput !== false) return own;
  const partnerId = track.id === loop.takesTrackId ? loop.leadTrackId : track.id === loop.leadTrackId ? loop.takesTrackId : "";
  const partner = partnerId && partnerId !== track.id ? snapshot.tracks.find((t) => t.id === partnerId) : undefined;
  return partner && partner.hasInput === true && partner.inputType !== "midi" ? partner.monitor ?? "automatic" : own;
}

/** The guard's view of a snapshot: audio tracks only (a MIDI input makes no feedback). */
export function guardViewOf(snapshot: Pick<Snapshot, "tracks" | "audio" | "loop">, projectEpoch: number): GuardView {
  const audio: Partial<AudioSelection> = snapshot.audio ?? {};
  // The vocal loop's pair is one voice on one microphone (the engine moves it between the
  // lanes), so both lanes are one device to the guard: Takes' choice first, as the claim reads it.
  const loop = snapshot.loop;
  const leadId = loop?.engaged ? loop.leadTrackId ?? "" : "";
  const takesId = loop?.engaged ? loop.takesTrackId ?? "" : "";
  const paired = !!leadId && !!takesId && leadId !== takesId;
  const byId = new Map(snapshot.tracks.map((t) => [t.id, t]));
  const pairDevice = paired ? waveDeviceOf(byId.get(takesId)) || waveDeviceOf(byId.get(leadId)) : "";
  const deviceKeyOf = (track: Track): string => {
    if (paired && (track.id === leadId || track.id === takesId)) return pairDevice ? `device:${pairDevice}` : `pair:${takesId}`;
    const own = waveDeviceOf(track);
    return own ? `device:${own}` : `track:${track.id}`;
  };
  return {
    projectEpoch,
    outputDevice: audio.outputDevice ?? "",
    route: outputRouteOf(audio),
    tracks: snapshot.tracks
      .filter((t) => t.type === "audio" && t.inputType !== "midi" && !t.isGroup && !t.isReturn)
      .map((t) => ({
        id: t.id, monitor: heardMonitorOf(snapshot, t.id) ?? "automatic", armed: t.armed === true,
        // Absent (an older engine, a fixture): an armed track has an input by definition,
        // and for the rest "has one" keeps the reading the guard always made.
        hasInput: t.hasInput !== false,
        ...(paired && t.id === takesId ? { willArm: true } : {}),
        device: deviceKeyOf(t),
      })),
  };
}

/** Does `from` say the output is back where it was? */
function isBack(view: GuardView, from: GuardOutput | null): boolean {
  if (view.route === "speakers") return false;
  if (view.route === "headphones") return true;
  return !!from && from.outputDevice !== "" && from.outputDevice === view.outputDevice;
}

/** Everything about a device's tracks that could change the engine's answer. */
export function guardSig(view: Pick<GuardView, "tracks">, device: string): string {
  return view.tracks.filter((t) => t.device === device)
    .map((t) => `${t.id}:${t.armed ? 1 : 0}:${t.monitor}:${t.hasInput ? 1 : 0}`).join("|");
}

/** A track no input feeds reports the default mode. While another track of the same device
 *  has the input, that track's mode is the microphone's -- for every track of the device. */
function withDeviceModes(view: GuardView): GuardView {
  if (view.tracks.every((t) => t.hasInput)) return view;
  const carrierOf = new Map<string, GuardTrack>();
  for (const t of view.tracks) if (t.hasInput && !carrierOf.has(t.device)) carrierOf.set(t.device, t);
  return {
    ...view,
    tracks: view.tracks.map((t) => {
      const carrier = t.hasInput ? undefined : carrierOf.get(t.device);
      return carrier && carrier.monitor !== t.monitor ? { ...t, monitor: carrier.monitor } : t;
    }),
  };
}

/** One look at the session. Idempotent: the same view twice asks for nothing the second time. */
export function guardObserve(prev: GuardState, seen: GuardView): { state: GuardState; actions: GuardAction[] } {
  const view = withDeviceModes(seen);
  const fresh = prev.projectEpoch !== view.projectEpoch;
  const base: GuardState = fresh ? { ...GUARD_INITIAL, projectEpoch: view.projectEpoch } : prev;
  const now: GuardOutput = { outputDevice: view.outputDevice, route: view.route };
  const moved = !!base.output && (base.output.route !== now.route || base.output.outputDevice !== now.outputDevice);
  let override = moved ? false : base.override;
  const home = now.route === "speakers" ? base.home : now;
  const mutes: Record<string, GuardMute> = {};
  const actions: GuardAction[] = [];
  const byId = new Map(view.tracks.map((t) => [t.id, t]));

  for (const [key, held] of Object.entries(base.mutes)) {
    // The track that carries this microphone NOW: the remembered one while an input still
    // feeds it, else whichever track of the same device has one (the loop's claim moves the
    // microphone between the Lead and Takes), else the remembered one as it is.
    const remembered = byId.get(held.trackId);
    const group = view.tracks.filter((t) => t.device === (remembered?.device ?? key));
    const carrier = (remembered?.hasInput ? remembered : group.find((t) => t.hasInput)) ?? remembered ?? group[0];
    if (!carrier) continue;                                 // every track of it is gone
    const device = carrier.device;                          // a chosen input re-keys the track
    if (mutes[device]) continue;
    const sig = guardSig(view, device);
    // An answer is on its way: guardResult / guardRestored find it by the track it was sent
    // to (inFlightKey), so it may sit under the device's new key meanwhile.
    if (held.status === "sending" || held.status === "restoring") { mutes[device] = held; continue; }
    if (held.status === "failed") { if (!moved && held.sig === sig) mutes[device] = held; continue; }
    const { restoreRefusedAt, ...rest } = held;
    const mute: GuardMute = {
      ...rest, trackId: carrier.id,
      ...(restoreRefusedAt !== undefined && !moved ? { restoreRefusedAt } : {}),   // a new output is a new try
    };
    if (mute.status === "muted" && carrier.monitor !== "off" && carrier.hasInput) {
      // Someone turned it back on since: it is theirs now, and over speakers that is a choice.
      if (view.route === "speakers") override = true;
      continue;
    }
    const landed: GuardMute = mute.status === "pending" && carrier.monitor === "off" ? { ...mute, status: "muted" } : mute;
    if (isBack(view, landed.from)) {
      if (landed.restoreRefusedAt === sig) { mutes[device] = landed; continue; }
      mutes[device] = { ...landed, status: "restoring", sig };
      actions.push({ kind: "restore", device, trackId: landed.trackId, mode: landed.mode });
      continue;
    }
    mutes[device] = landed;
  }

  if (view.route === "speakers" && !override) {
    for (const track of view.tracks) {
      if (!isHeardLive(track) || mutes[track.device]) continue;
      // The mute goes to the track that CARRIES the microphone. A heard-live track no input
      // feeds (it reads its device's mode, or is the Takes lane a loop start will arm) is
      // only where the mute goes when no track of the device has the input: the engine
      // queues a mode sent there and answers ok, which would leave the carrier live.
      const target = track.hasInput ? track : view.tracks.find((c) => c.device === track.device && c.hasInput) ?? track;
      mutes[track.device] = {
        trackId: target.id, mode: target.monitor === "on" ? "on" : "automatic", from: home,
        status: "sending", sig: guardSig(view, track.device),
      };
      actions.push({ kind: "mute", device: track.device, trackId: target.id, outputDevice: view.outputDevice });
    }
  }
  return { state: { projectEpoch: view.projectEpoch, output: now, home, override, mutes }, actions };
}

/** Where the mute a command was sent for lives now. `sentAs` is the device key it had when
 *  the command left; a snapshot since may have re-keyed the track (an In pick, the loop
 *  engaging), and guardObserve moved the entry with it. In flight, an entry keeps the track
 *  it was sent to, so that finds it under any key. */
function inFlightKey(state: GuardState, sentAs: string, trackId: string, status: "sending" | "restoring"): string | null {
  const is = (key: string) => state.mutes[key]?.trackId === trackId && state.mutes[key]?.status === status;
  if (is(sentAs)) return sentAs;
  return Object.keys(state.mutes).find(is) ?? null;
}

/** The engine's answer to a mute the guard sent. `ok` covers applied, deferred and queued. */
export function guardResult(state: GuardState, sentAs: string, trackId: string, ok: boolean): GuardState {
  const device = inFlightKey(state, sentAs, trackId, "sending");
  if (device === null) return state;                                                   // superseded
  return { ...state, mutes: { ...state.mutes, [device]: { ...state.mutes[device], status: ok ? "pending" : "failed" } } };
}

/** The engine's answer to a restore. Only now is the mute forgotten; a refused one stays the
 *  guard's, and is asked for again when the device's tracks change. */
export function guardRestored(state: GuardState, sentAs: string, trackId: string, ok: boolean): GuardState {
  const device = inFlightKey(state, sentAs, trackId, "restoring");
  if (device === null) return state;                                                    // superseded
  const mute = state.mutes[device];
  const { [device]: _done, ...rest } = state.mutes;
  if (ok) return { ...state, mutes: rest };
  return { ...state, mutes: { ...rest, [device]: { ...mute, status: "muted", restoreRefusedAt: mute.sig } } };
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
export function speakerMuteFailedNote(outputDevice: string): string {
  return `Hear myself could not be turned off, and sound is playing through ${outputDevice || "the speakers"}. Turn HEAR off on the track before you record.`;
}

/** Is this workspace notice one of the guard's / the HEAR switch's own notes? Those are
 *  information (role "status"), not errors. A FAILURE is never one: a failed mute, a HEAR
 *  change the engine refused ("Hear myself did not change: …") and a re-pick that did not
 *  open ("Mosh could not switch back to …") stay alerts. */
export function isGuardNote(text: string | null | undefined): boolean {
  if (!text) return false;
  return text.startsWith("Hear myself is off: sound is playing through")
    || text === SPEAKER_MUTE_PENDING_NOTE || text === HEADPHONES_BACK_NOTE || text === HEADPHONES_BACK_PENDING_NOTE
    || text.startsWith("Sound is playing through ") || text.startsWith("Mosh switches back to ")
    || text.startsWith("Hear myself turns ");
}
/** Good news that asks for nothing: shown for a few seconds, then gone by itself
 *  (noteCountdown.ts). Every other note, and every error, stays until it is dismissed. */
export function isSelfDismissingNote(text: string | null | undefined): boolean {
  return text === HEADPHONES_BACK_NOTE || text === HEADPHONES_BACK_PENDING_NOTE;
}
/** A note that is only true while sound plays through the speakers: cleared when it stops. */
export function isSpeakerNote(text: string | null | undefined): boolean {
  if (!text) return false;
  return text.startsWith("Hear myself is off: sound is playing through") || text === SPEAKER_MUTE_PENDING_NOTE
    || text.startsWith("Sound is playing through ") || text.startsWith("Mosh could not switch back to ")
    || text.startsWith("Mosh switches back to ");
}

// ── Turning Hear ON over speakers (friends round 2) ───────────────────────────────────
// The owner's case: headphones replugged, Mosh still on the speakers, HEAR clicked -- and
// the mic fed back through the speakers, because a HEAR click over speakers was the guard's
// silent override. Now every HEAR-on goes through requestHearOn:
//  - not on speakers: Hear goes on, as it always did;
//  - on speakers, and the output the singer chose is plugged in (listed): re-pick it first
//    with set_audio_device {restoreIntended:true}, then Hear goes on once the route has left
//    the speakers. Native decides that re-open by the automatic restore's rules (never
//    during a take, never a device whose bounded open stalled or failed, a probe first), so
//    a click never re-opens the device mid-take; and while a take records the UI does not
//    even ask: it says Mosh switches back when the take ends (the native restore does);
//  - otherwise the first click sends nothing and says why; a second click on the same track
//    within HEAR_CONFIRM_MS turns Hear on anyway (the old override, now deliberate).

export const HEAR_CONFIRM_MS = 5000;

export function hearOverSpeakersNote(outputDevice: string): string {
  return `Sound is playing through ${outputDevice || "the speakers"}, so Hear myself would feed back. Plug in headphones, or click HEAR again to turn it on anyway.`;
}
export function hearRepickFailedNote(intended: string, outputDevice: string): string {
  return `Mosh could not switch back to ${intended}; sound is still playing through ${outputDevice || "the speakers"}. Click HEAR again to turn it on anyway.`;
}
/** HEAR clicked over speakers while a take records, with the chosen output plugged in again:
 *  re-opening the device now would end the take, so the native restore puts it back when
 *  the take ends (planOutputRestore's `wait`). */
export function hearAfterTakeNote(intended: string, outputDevice: string): string {
  return `Mosh switches back to ${intended} when this take ends. Click HEAR again to hear yourself through ${outputDevice || "the speakers"} now anyway.`;
}

/** A first HEAR click over speakers, waiting for its confirming second click. */
export type HearConfirm = { trackId: string; at: number } | null;

export type HearOnPlan =
  | { kind: "on"; override: boolean }
  | { kind: "repick"; outputDevice: string }
  | { kind: "confirm"; note: string };

/** What a HEAR-on click does. `listedOutputs` is the open device type's outputs, or null
 *  when they could not be read (then no re-pick is tried). `recording`: a take is rolling
 *  (the transport records, or the loop is counting in or recording); never a re-pick then,
 *  since re-opening the device would end the take. Pure. */
export function planHearOn(p: {
  route: OutputRoute; outputDevice: string; intendedOutputDevice?: string;
  listedOutputs: readonly string[] | null; pending: HearConfirm; trackId: string; now: number;
  recording?: boolean;
}): HearOnPlan {
  if (p.route !== "speakers") return { kind: "on", override: false };
  if (p.pending && p.pending.trackId === p.trackId && p.now - p.pending.at >= 0 && p.now - p.pending.at <= HEAR_CONFIRM_MS)
    return { kind: "on", override: true };
  const intended = p.intendedOutputDevice ?? "";
  if (intended && intended !== p.outputDevice && (p.listedOutputs ?? []).includes(intended))
    return p.recording
      ? { kind: "confirm", note: hearAfterTakeNote(intended, p.outputDevice) }
      : { kind: "repick", outputDevice: intended };
  return { kind: "confirm", note: hearOverSpeakersNote(p.outputDevice) };
}

/** A take is rolling: the transport records, or the vocal loop counts in or records. */
export function takeRolling(snapshot: Snapshot | null): boolean {
  if (!snapshot) return false;
  const phase = snapshot.loop?.phase;
  return snapshot.transport?.recording === true || phase === "recording" || phase === "count_in";
}

export interface HearOnIO {
  snapshot: () => Snapshot | null;
  /** Read-only and preference commands: list_audio_devices, set_audio_device. */
  exec: (command: string, args?: Record<string, unknown>) => Promise<CommandResult | null>;
  /** Turns the track's monitoring on (set_input_monitor through its usual caller). */
  turnOn: (trackId: string) => Promise<void>;
  now?: () => number;
}

/** The outputs of the open device type, or null. */
async function listedOutputsOf(io: HearOnIO, audio: AudioSelection | undefined): Promise<string[] | null> {
  const r = await io.exec("list_audio_devices", {}).catch(() => null);
  if (!r?.ok) return null;
  const types = (r.data as { types?: { name: string; outputs: string[] }[] } | undefined)?.types ?? [];
  const type = types.find((t) => t.name === audio?.type) ?? types[0];
  return type ? type.outputs : null;
}

/** A HEAR switch was clicked ON for `trackId`. Returns the note to show, or null when Hear
 *  went on. Every HEAR-on in the app goes through here (track header, checklist, Booth). */
export async function requestHearOn(trackId: string, io: HearOnIO): Promise<{ on: boolean; note: string | null }> {
  const now = (io.now ?? Date.now)();
  const audio = io.snapshot()?.audio;
  const route = outputRouteOf(audio);
  const store = useSpeakerGuardStore.getState();
  const pending = store.hearConfirm;
  const needList = route === "speakers" && !!audio?.intendedOutputDevice && audio.intendedOutputDevice !== audio.outputDevice;
  const listedOutputs = needList ? await listedOutputsOf(io, audio) : null;
  const plan = planHearOn({
    route, outputDevice: audio?.outputDevice ?? "", intendedOutputDevice: audio?.intendedOutputDevice,
    listedOutputs, pending, trackId, now, recording: takeRolling(io.snapshot()),
  });
  const turnOn = async () => {
    useSpeakerGuardStore.setState({ hearConfirm: null });
    store.userToggled(trackId, true);
    await io.turnOn(trackId);
    return { on: true, note: null };
  };
  if (plan.kind === "on") return turnOn();
  if (plan.kind === "repick") {
    // restoreIntended: native re-opens it only by the automatic restore's rules (never mid-
    // take, never a stalled or failed device, a bounded probe first) and refuses otherwise.
    const r = await io.exec("set_audio_device", { outputDevice: plan.outputDevice, restoreIntended: true }).catch(() => null);
    const data = r?.ok ? r.data as Partial<AudioSelection> | undefined : undefined;
    // The answer may carry the new route; otherwise trust the device it opened.
    const after = data && (data.outputRoute || data.outputDevice) ? outputRouteOf(data)
      : r?.ok ? outputRouteOf({ outputDevice: plan.outputDevice }) : "speakers";
    if (after !== "speakers") return turnOn();
    useSpeakerGuardStore.setState({ hearConfirm: { trackId, at: now } });
    return { on: false, note: hearRepickFailedNote(plan.outputDevice, audio?.outputDevice ?? "") };
  }
  useSpeakerGuardStore.setState({ hearConfirm: { trackId, at: now } });
  return { on: false, note: plan.note };
}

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
  /** A HEAR click over speakers waiting for its confirming second click (requestHearOn). */
  hearConfirm: HearConfirm;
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
          else say(speakerMuteFailedNote(action.outputDevice));   // never silent: the microphone may be live
          const view = get().view;
          if (view) get().observe(view);                    // the output may have moved meanwhile
        });
      } else {
        void io.setMonitor(action.trackId, action.mode).catch(() => ({ ok: false, deferred: false })).then((r) => {
          const before = get().guard;
          const after = guardRestored(before, action.device, action.trackId, r.ok);
          if (after === before) return;
          set({ guard: after });
          if (r.ok) say(r.deferred ? HEADPHONES_BACK_PENDING_NOTE : HEADPHONES_BACK_NOTE);
          const view = get().view;
          if (view) get().observe(view);                    // the output may have moved meanwhile
        });
      }
    };
    return {
      guard: GUARD_INITIAL, note: null, noteSeq: 0, view: null, hearConfirm: null,
      observe: (view) => {
        const { state, actions } = guardObserve(get().guard, view);
        set({ guard: state, view });
        actions.forEach(run);
      },
      userToggled: (trackId, on) => set((s) => ({ guard: guardUserToggled(s.guard, deviceOf(trackId), on) })),
      adopt: (trackId) => set((s) => ({ guard: guardAdopt(s.guard, deviceOf(trackId), trackId) })),
      reset: () => set({ guard: GUARD_INITIAL, note: null, view: null, hearConfirm: null }),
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
