// Telemetry slice — the 30 Hz rails (transport / levels / spectrum) that
// deliberately live OUTSIDE the snapshot (CLAUDE.md Stage 2 correction): a moving
// playhead or meter tick must never re-create the snapshot object, so the whole
// tree doesn't re-render 30×/s. Fed by the per-rail handlers in store/events.ts
// (onTransport / onLevels / onSpectrum); refresh() seeds `transport` from the
// snapshot for the structural fields (recording / loop region). Pure state — the
// rails have no actions of their own.
import type { StateCreator } from "zustand";
import type { Transport, Level, TunerReading, PluginMeterReading, LiveTakeWave, AudioRouteEvent } from "../types";
// Type-only imports from the store module (erased at compile time — no runtime cycle).
import type { State, Spectrum } from "../store";

export type TelemetrySlice = {
  // Live level meters (Wave 9) — fed by the 30Hz "levels" event, NOT the snapshot.
  levels: { tracks: Record<string, Level>; master: Level };

  // Optional per-send final-branch readings from the same event. Kept separate so
  // legacy consumers retain the exact `levels` object contract.
  sendLevels: Record<string, Level>;

  // CAP-AUT-006 — the mute button's live automation state, fed by the 30Hz
  // "mute_automation" event. Keyed by trackId; PRESENCE means "this track's mute is
  // automated", the value means "the curve has it closed at the playhead right now".
  // Same rail discipline as `levels`: a mute edge crossing the playhead must not
  // re-create the snapshot object. Read it through ui/muteState.ts, never inline.
  muteAutomation: Record<string, boolean>;

  // What each Mosh AutoTune is hearing, fed by the 30Hz "tuner" event. Keyed by
  // ui/tuner.ts tunerKey(trackId, chain index). Only tuners hearing a pitch right now
  // are present; the engine sends one empty payload when the last one stops.
  tuners: Record<string, TunerReading>;

  // Live plugin meters (compressor and clipper gain reduction, OTT bands, X-FDBK cuts),
  // fed by the 30Hz "plugin_meters" event. Keyed by pluginKey(trackId, chain index); only
  // plugins that are on and processed audio since the previous frame are present.
  pluginMeters: Record<string, PluginMeterReading>;

  // The take being recorded on each lane, as far as it has got: fed by the "rec_wave"
  // event (store/events.ts onRecWave), keyed by trackId. Drawn by v3/LiveTake.tsx, which
  // subscribes to its own lane so the arrangement does not re-render as the take grows.
  recWave: Record<string, LiveTakeWave>;
  // Takes that have stopped growing and are waiting for their clip to show up in a
  // snapshot (adoptLiveTakes hands the picture over by source file). Newest last, capped.
  recWaveDone: LiveTakeWave[];
  /** The latest "audio_route" event (null before the first), and how many have arrived.
   *  The event is already written into snapshot.audio; these exist so a snapshot fetched
   *  around the event cannot put the old output back (store.ts refreshSnapshot). */
  audioRoute: AudioRouteEvent | null;
  audioRouteSeq: number;

  // Live spectral feed (Moshi reactivity) — fed by the 30Hz "spectrum" event (master
  // Goertzel). bands = per-band energy 0..1 (low→high); level/flux 0..1. Pure telemetry
  // like `levels`; never a command, no audio concepts leak across the seam (just numbers).
  spectrum: Spectrum;

  // Live transport — fed by the 30Hz "transport" event (NOT folded into the
  // snapshot, so a moving playhead never re-creates the snapshot object and the
  // whole tree no longer re-renders 30×/s). Seeded from the snapshot on refresh
  // for the structural fields (recording / loop region).
  transport: Transport;
  reconcileTransport: (transport: Partial<Transport>) => void;
};

export const createTelemetrySlice: StateCreator<State, [], [], TelemetrySlice> = (set) => ({
  levels: { tracks: {}, master: { l: -100, r: -100 } },
  sendLevels: {},
  muteAutomation: {},
  tuners: {},
  pluginMeters: {},
  recWave: {},
  recWaveDone: [],
  audioRoute: null,
  audioRouteSeq: 0,
  spectrum: { bands: [], level: 0, flux: 0 },
  transport: { playing: false, recording: false, position: 0, looping: false, loopStart: 0, loopEnd: 0 },
  reconcileTransport: (transport) => set((state) => ({
    transport: { ...state.transport, ...transport },
  })),
});
