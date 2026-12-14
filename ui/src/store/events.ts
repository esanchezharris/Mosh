// Event-rail handlers for the store's single "mosh_event" subscription (see
// store.ts init(), which stays the dispatcher: order + conditions live THERE and
// are load-bearing). Each handler is the verbatim body of one former init()
// branch, taking the event plus only the zustand set/get it actually uses.
// transport / levels / spectrum deliberately bypass the snapshot — they are the
// 30 Hz telemetry rails and must never re-create the snapshot object.
import type { StoreApi } from "zustand";
import {
  sendLevelKey,
  type MoshEvent,
  type Transport,
  type Level,
  type RenderQA,
  type SendLevel,
} from "../types";
import { isTrackPatch, applyTrackPatch } from "../snapshotPatch";
import { pruneOfflineLocks, type PeerInfo, type PeerPresence } from "../multiplayer/sync";
// Type-only imports from the store module (erased at compile time — no runtime cycle).
import type { State, Spectrum } from "../store";
import type { TunerReading, PluginMeterReading, LiveTakeWave, Snapshot, AudioRouteEvent, AudioStallEvent } from "../types";
import { pluginKey, tunerKey } from "../ui/tuner";

type Set = StoreApi<State>["setState"];
type Get = StoreApi<State>["getState"];

export function onSnapshotInvalidated(ev: MoshEvent, set: Set, get: Get): void {
  // Scoped patch: splice one changed track in place, skipping the full O(project) re-pull.
  if (isTrackPatch(ev.payload)) {
    const snap = get().snapshot;
    const patched = snap ? applyTrackPatch(snap, ev.payload) : null;
    if (patched) { set({ snapshot: patched, ...(adoptLiveTakes(patched, get()) ?? {}) }); return; }
  }
  void get().refresh();   // full invalidation (or a scoped target not in the snapshot → resync)
}

/** A well-formed "audio_stall" payload, or null. */
export function audioStallOf(payload: unknown): AudioStallEvent | null {
  const p = payload as Partial<AudioStallEvent> | null | undefined;
  if (!p || typeof p.id !== "string" || typeof p.reportPath !== "string") return null;
  if (p.kind !== "callback_stuck" && p.kind !== "playhead_stuck") return null;
  return { id: p.id, kind: p.kind, reportPath: p.reportPath, sinceMs: Number(p.sinceMs) || 0 };
}

/** The stall id of a well-formed "audio_stall_recovered" payload {id}, or null. */
export function audioStallRecoveredIdOf(payload: unknown): string | null {
  const id = (payload as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" && id !== "" ? id : null;
}

/** A well-formed "audio_route" payload, or null. */
export function audioRouteOf(payload: unknown): AudioRouteEvent | null {
  const p = payload as Partial<AudioRouteEvent> | null | undefined;
  if (!p || typeof p.outputDevice !== "string") return null;
  if (p.outputRoute !== "speakers" && p.outputRoute !== "headphones" && p.outputRoute !== "unknown") return null;
  return { outputRoute: p.outputRoute, outputDevice: p.outputDevice };
}

/** `snapshot` with the route event's two fields written over its audio block. */
export function withAudioRoute(snapshot: Snapshot, route: AudioRouteEvent): Snapshot {
  if (!snapshot.audio) return snapshot;
  if (snapshot.audio.outputRoute === route.outputRoute && snapshot.audio.outputDevice === route.outputDevice) return snapshot;
  return { ...snapshot, audio: { ...snapshot.audio, ...route } };
}

export function onAudioRoute(ev: MoshEvent, set: Set, get: Get): void {
  // Headphones pulled or plugged back in. The event comes WITHOUT a snapshot_invalidated,
  // and the speaker guard must not wait a round trip while a live mic plays into speakers:
  // the payload is written into the snapshot right here (so the guard and every "plug in
  // headphones" line react at once), then ONE refresh brings the rest (the input the
  // fallback closed, intendedOutputDevice). `audioRouteSeq` lets a refresh that was already
  // in flight keep these two fields instead of putting the old output back.
  const route = audioRouteOf(ev.payload);
  if (route) {
    set((s) => ({
      audioRoute: route,
      audioRouteSeq: s.audioRouteSeq + 1,
      ...(s.snapshot ? { snapshot: withAudioRoute(s.snapshot, route) } : {}),
    }));
  }
  void get().refresh();
}

export function onTransport(ev: MoshEvent, set: Set): void {
  // Targeted set — does NOT touch the snapshot (so the tree doesn't churn).
  set({ transport: ev.payload as Transport });
}

export function onLevels(ev: MoshEvent, set: Set): void {
  // Targeted set (no snapshot refetch) — same lightweight path as transport.
  const p = ev.payload as {
    tracks?: { id: string; l: number; r: number }[];
    master?: Level;
    sends?: SendLevel[];
  };
  const tracks: Record<string, Level> = {};
  for (const t of p.tracks ?? []) tracks[t.id] = { l: t.l, r: t.r };
  const sendLevels: Record<string, Level> = {};
  for (const send of p.sends ?? []) {
    sendLevels[sendLevelKey(send.trackId, send.bus)] = { l: send.l, r: send.r };
  }
  set({ levels: { tracks, master: p.master ?? { l: -100, r: -100 } }, sendLevels });
}

export function onMuteAutomation(ev: MoshEvent, set: Set): void {
  // CAP-AUT-006 — the mute button's follow-the-curve rail. Targeted set, no snapshot
  // refetch (same lightweight path as transport/levels). The backend sends the FULL set
  // of automated tracks every tick and one final empty payload on the falling edge, so
  // rebuilding the map wholesale is what clears a deleted curve — merging would leave
  // the last track that had one stuck lit forever.
  const p = ev.payload as { tracks?: { id: string; muted: boolean }[] };
  const muteAutomation: Record<string, boolean> = {};
  for (const t of p.tracks ?? []) muteAutomation[t.id] = !!t.muted;
  set({ muteAutomation });
}

export function onTuner(ev: MoshEvent, set: Set): void {
  // The tuner's live note display. Same rule as the mute rail above: every payload is
  // the FULL set of tuners hearing a pitch, so the map is rebuilt, not merged, and the
  // empty payload on the falling edge is what clears the display.
  const p = ev.payload as { tuners?: Partial<TunerReading>[] } | undefined;
  const tuners: Record<string, TunerReading> = {};
  for (const t of p?.tuners ?? []) {
    if (typeof t.trackId !== "string" || typeof t.index !== "number") continue;
    if (!(Number(t.inputHz) > 0) || !(Number(t.targetHz) > 0)) continue;
    tuners[tunerKey(t.trackId, t.index)] = {
      trackId: t.trackId, index: t.index, inputHz: Number(t.inputHz), targetHz: Number(t.targetHz),
      confidence: Number(t.confidence) || 0,
    };
  }
  set({ tuners });
}

export function onPluginMeters(ev: MoshEvent, set: Set): void {
  // Live plugin meters. Same rule as the tuner rail: every payload is the FULL set of
  // plugins with fresh readings, so the map is rebuilt, and the empty payload on the
  // falling edge is what clears the meters.
  const p = ev.payload as { plugins?: Partial<PluginMeterReading>[] } | undefined;
  const pluginMeters: Record<string, PluginMeterReading> = {};
  for (const m of p?.plugins ?? []) {
    if (!m || typeof m.trackId !== "string" || typeof m.index !== "number" || typeof m.type !== "string") continue;
    pluginMeters[pluginKey(m.trackId, m.index)] = m as PluginMeterReading;
  }
  set({ pluginMeters });
}

/** How many finished takes wait for their clip at once. A take that never lands (a
 *  discarded recording) is pushed out by newer ones instead of being kept for ever. */
export const REC_WAVE_DONE_CAP = 8;

/** How many columns a finished take's picture is handed to its clip with. */
const HANDOFF_COLUMNS = 800;

const finite = (v: unknown, fallback: number): number => (Number.isFinite(Number(v)) ? Number(v) : fallback);

/** Min/max-pool `bins` down to at most `columns` pairs. Each column covers a whole run of
 *  bins, so a peak is never dropped, only merged with its neighbours. */
export function poolBins(bins: readonly (readonly [number, number])[], columns: number): [number, number][] {
  const max = Math.max(1, Math.floor(columns));
  if (bins.length <= max) return bins.map(([lo, hi]) => [lo, hi]);
  const out: [number, number][] = [];
  for (let c = 0; c < max; c++) {
    const from = Math.floor((c * bins.length) / max);
    const to = Math.max(from + 1, Math.floor(((c + 1) * bins.length) / max));
    let lo = 0, hi = 0;
    for (let i = from; i < to; i++) { lo = Math.min(lo, bins[i][0]); hi = Math.max(hi, bins[i][1]); }
    out.push([lo, hi]);
  }
  return out;
}

/** The bins of a take that are part of the take: nothing before the punch-in. */
export function binsFromPunchIn(take: Pick<LiveTakeWave, "bins" | "startSec" | "punchInSec" | "secPerBin">): [number, number][] {
  const skip = take.secPerBin > 0 ? Math.max(0, Math.ceil((take.punchInSec - take.startSec) / take.secPerBin - 1e-6)) : 0;
  return skip > 0 ? take.bins.slice(skip) : take.bins;
}

export function onRecWave(ev: MoshEvent, set: Set): void {
  // The take being recorded, growing. Each frame carries only NEW bins for each lane
  // (`from` is where they go), so this rail accumulates, unlike the meters. A new `key` on
  // a lane is a new take: Keep and Again finalize one take and start the next inside one
  // command, so there is no `ended` between them and the key is the only sign. A take that
  // stops growing (new key, or `ended`) is not thrown away: it waits in recWaveDone for its
  // clip, and adoptLiveTakes gives the clip its picture.
  const p = ev.payload as { takes?: Partial<LiveTakeWave & { from: number }>[]; ended?: boolean } | undefined;
  set((s) => {
    const recWave = { ...s.recWave };
    let done = s.recWaveDone;
    const retire = (take: LiveTakeWave) => {
      if (take.file && take.bins.length > 0) done = [...done, take].slice(-REC_WAVE_DONE_CAP);
    };
    for (const t of p?.takes ?? []) {
      if (!t || typeof t.trackId !== "string" || !t.trackId || typeof t.key !== "string" || !t.key) continue;
      const prev = recWave[t.trackId];
      const same = !!prev && prev.key === t.key;
      if (prev && !same) retire(prev);
      const have = same ? prev.bins : [];
      const from = Math.max(0, Math.floor(finite(t.from, have.length)));
      const incoming: [number, number][] = [];
      for (const b of Array.isArray(t.bins) ? t.bins : []) {
        const lo = finite((b as unknown[] | undefined)?.[0], 0), hi = finite((b as unknown[] | undefined)?.[1], 0);
        incoming.push([Math.min(lo, hi), Math.max(lo, hi)]);
      }
      // A frame that was missed leaves a hole: it is drawn as silence, never closed up, so
      // every later bin stays at its own time. A frame that overlaps replaces what it covers.
      const secPerBin = finite(t.secPerBin, same ? prev.secPerBin : 0.04);
      const kept = from < have.length ? have.slice(0, from) : have;
      const gap: [number, number][] = Array.from({ length: from - kept.length }, () => [0, 0]);
      recWave[t.trackId] = {
        trackId: t.trackId,
        key: t.key,
        file: typeof t.file === "string" ? t.file : (same ? prev.file : ""),
        startSec: finite(t.startSec, same ? prev.startSec : 0),
        punchInSec: finite(t.punchInSec, same ? prev.punchInSec : finite(t.startSec, 0)),
        secPerBin: secPerBin > 0 ? secPerBin : 0.04,
        bins: gap.length === 0 && incoming.length === 0 && same ? have : [...kept, ...gap, ...incoming],
      };
    }
    if (p?.ended) {
      for (const take of Object.values(recWave)) retire(take);
      return { recWave: {}, recWaveDone: done };
    }
    return { recWave, recWaveDone: done };
  });
}

/** Hand a recorded take's picture to the clip it became. The clip is found by source file
 *  (the engine records straight into the file the clip plays), so it does not matter which
 *  track the clip is on: Keep lands it on the Lead. Works in both orders: a take that
 *  already stopped growing waits in recWaveDone; a take whose clip shows up in a snapshot
 *  BEFORE its `ended` / next key arrives is still in recWave, and its clip existing means it
 *  is over. The peaks are seeded WITHOUT their source key, so ensurePeaks still fetches the
 *  real ones and replaces these. Returns the state to set, or null when nothing matched. */
export function adoptLiveTakes(
  snapshot: Pick<Snapshot, "tracks">,
  s: Pick<State, "recWave" | "recWaveDone" | "peaks" | "peaksSourceKey">,
): Pick<State, "recWave" | "recWaveDone" | "peaks"> | null {
  const waiting = new Map<string, LiveTakeWave>();
  for (const take of s.recWaveDone) if (take.file) waiting.set(take.file, take);
  for (const take of Object.values(s.recWave)) if (take.file && take.bins.length > 0) waiting.set(take.file, take);
  if (waiting.size === 0) return null;
  const adopted = new Set<string>();
  const peaks = { ...s.peaks };
  for (const track of snapshot.tracks) for (const clip of track.clips) {
    if (clip.type !== "wave" || !clip.sourceFile) continue;
    const take = waiting.get(clip.sourceFile);
    if (!take) continue;
    adopted.add(clip.sourceFile);
    // Real peaks for this very file are already here: nothing to seed.
    if (peaks[clip.id] && s.peaksSourceKey[clip.id] === clip.sourceFile) continue;
    const bins = binsFromPunchIn(take);
    if (bins.length > 0) peaks[clip.id] = poolBins(bins, HANDOFF_COLUMNS);
  }
  if (adopted.size === 0) return null;
  const recWave: Record<string, LiveTakeWave> = {};
  for (const [trackId, take] of Object.entries(s.recWave)) if (!adopted.has(take.file)) recWave[trackId] = take;
  return { recWave, recWaveDone: s.recWaveDone.filter((take) => !adopted.has(take.file)), peaks };
}

export function onSpectrum(ev: MoshEvent, set: Set): void {
  // Master Goertzel feed (Moshi reactivity) — targeted set, no snapshot refetch.
  const p = ev.payload as Partial<Spectrum>;
  set({ spectrum: { bands: p.bands ?? [], level: p.level ?? 0, flux: p.flux ?? 0 } });
}

export function onPluginScanProgress(ev: MoshEvent, set: Set, get: Get): void {
  // INS-005 — async (AU) rescan lifecycle. On done, refresh the catalog list.
  // FIT-003 — the backend now emits periodic samples with a live running `count`
  // + `elapsedMs` (decimated ~2/s) for the whole sweep, not just start/done; both
  // fields are optional so this stays compatible with any older {format,done}-only
  // sender (e.g. a stale mock).
  const p = ev.payload as {
    format: string;
    done: boolean;
    count?: number;
    elapsedMs?: number;
    quarantined?: string[];
  };
  if (p.done) {
    const quarantined = p.quarantined ?? [];
    const quarantineError = quarantined.length > 0
      ? `${p.format.toUpperCase()} scan quarantined ${quarantined.join(", ")} because ${quarantined.length === 1 ? "it" : "they"} stopped responding.`
      : undefined;
    set({ scanProgress: null, ...(quarantineError ? { lastError: quarantineError } : {}) });
    void get().refreshPluginList();
    void get().refreshPluginBlocklist();
  } else {
    set({ scanProgress: { format: p.format, done: false, count: p.count, elapsedMs: p.elapsedMs } });
  }
}

export function onTranscribeStatus(ev: MoshEvent, set: Set): void {
  // Audio→MIDI status for a SOURCE clip: working | done | error. On done the
  // backend's snapshot_invalidated (from add_midi_clip) reveals the new track.
  const p = ev.payload as { clipId: string; state: string; error?: string };
  set((s) => {
    const next = { ...s.transcribing };
    if (p.state === "working") next[p.clipId] = true;
    else delete next[p.clipId];
    return { transcribing: next };
  });
  if (p.state === "error") set({ lastError: p.error ?? "transcription failed" });
}

export function onBuildLyricsStatus(ev: MoshEvent, set: Set): void {
  // Mumble-take status for a SOURCE clip: working | done | error. On done the
  // backend's snapshot_invalidated reveals the new lyric sheet (Inspector → Lyrics).
  const p = ev.payload as { clipId: string; state: string; error?: string };
  set((s) => {
    const next = { ...s.buildingLyrics };
    if (p.state === "working") next[p.clipId] = true;
    else delete next[p.clipId];
    return { buildingLyrics: next };
  });
  if (p.state === "error") set({ lastError: p.error ?? "could not build lyrics from the take" });
}

export function onSkeletonStatus(ev: MoshEvent, set: Set): void {
  // Mumble→skeleton status for a SOURCE clip: working | done | error. Mirrors
  // build_lyrics_status above — was previously unhandled, so "Build flow from this
  // take" showed no spinner and swallowed its error silently (guest-degradation
  // pass: a venv-less guest Mac hits this constantly). On done the backend's
  // snapshot_invalidated reveals the new lyric sheet (Inspector → Lyrics).
  const p = ev.payload as { clipId: string; state: string; error?: string };
  set((s) => {
    const next = { ...s.buildingSkeleton };
    if (p.state === "working") next[p.clipId] = true;
    else delete next[p.clipId];
    return { buildingSkeleton: next };
  });
  if (p.state === "error") set({ lastError: p.error ?? "could not build a flow from the take" });
}

export function onSketchStatus(ev: MoshEvent, set: Set): void {
  // Sketch Phase 0 (beatbox → drum) status for a SOURCE FILE PATH: working | done |
  // error. Keyed by file, not clipId — sketch_beatbox lands a brand-new track+clip,
  // so there is no existing clip to key against (mirrors transcribe_status/
  // skeleton_status otherwise). The command is install-gated and does NOT degrade
  // gracefully (service/server.py's /sketch returns a 503 "sketch_unavailable (run
  // service/sketch/setup-sketch.sh)" when the venv is absent) — surface that exact,
  // honest message rather than swallowing it or leaving the UI hung. On done the
  // backend's snapshot_invalidated (from add_midi_clip) reveals the new drum track.
  const p = ev.payload as { file: string; state: string; error?: string };
  set((s) => {
    const next = { ...s.sketchingBeatbox };
    if (p.state === "working") next[p.file] = true;
    else delete next[p.file];
    return { sketchingBeatbox: next };
  });
  if (p.state === "error") set({ lastError: p.error ?? "could not sketch a beat from that take" });
}

export function onLayerRenderProgress(ev: MoshEvent, set: Set): void {
  const p = ev.payload as { clipId: string; progress: number };
  set((s) => ({ renderProgress: { ...s.renderProgress, [p.clipId]: p.progress } }));
}

export function onLayerStatus(ev: MoshEvent, set: Set, get: Get): void {
  const p = ev.payload as { clipId?: string; qa?: RenderQA; status?: string };
  if (p?.clipId) {
    // A render resolves here (ready / error / cache-hit — anything but the "rendering"
    // submit tick). Clear its progress entry (the leak: it was only ever spread-added)
    // and land the quality readout.
    const terminal = p.status !== "rendering";
    set((s) => {
      const patch: Partial<State> = {};
      if (p.qa) patch.qaByClip = { ...s.qaByClip, [p.clipId!]: p.qa as RenderQA };
      if (terminal && p.clipId! in s.renderProgress) {
        const renderProgress = { ...s.renderProgress };
        delete renderProgress[p.clipId!];
        patch.renderProgress = renderProgress;
      }
      return patch;
    });
  }
  void get().refresh();
}

export function onMpState(ev: MoshEvent, set: Set, get: Get): void {
  // MP-001 — session + roster + lock table (the native poll loop pushes the
  // relay's {peers, locks} here). Targeted set, no snapshot refetch.
  const p = ev.payload as {
    active: boolean; roomCode?: string | null; selfPeer?: string | null;
    peers?: Record<string, Partial<PeerInfo>>; locks?: Record<string, string>;
  };
  const peers: Record<string, PeerInfo> = {};
  for (const [id, v] of Object.entries(p.peers ?? {}))
    peers[id] = { name: v.name ?? id, color: v.color ?? "#888888", online: v.online ?? true };
  set((s) => {
    const peerPresence: Record<string, PeerPresence> = {};
    if (p.active) {
      for (const [peerId, presence] of Object.entries(s.peerPresence))
        if (peers[peerId]?.online) peerPresence[peerId] = presence;
    }
    return {
      mp: { active: p.active, roomCode: p.roomCode ?? null, selfPeer: p.selfPeer ?? null, connected: p.active },
      peers,
      peerPresence,
      // Drop a lock whose owner has dropped/gone offline so no stale read-only
      // badge survives the owner (defense-in-depth with the relay's lease GC).
      locksByLogicalId: pruneOfflineLocks(p.locks ?? {}, peers, p.selfPeer ?? null),
    };
  });
  // MP-003 — piggyback the idle-checkpoint check on this already-~4/s-while-active
  // event rather than a dedicated timer (see mpIdleCheckpointTick's own doc
  // comment). A no-op on almost every tick (the clock hasn't elapsed yet).
  if (p.active) void get().mpIdleCheckpointTick();
}

export function onPeerSelection(ev: MoshEvent, set: Set): void {
  // The other peer's current track/clip selection (the highlight we draw).
  const p = ev.payload as { peerId: string; trackId?: string | null; clipId?: string | null };
  set((s) => ({
    peerSelection: { ...s.peerSelection, [p.peerId]: { trackId: p.trackId ?? null, clipId: p.clipId ?? null } },
  }));
}

export function onPeerPresence(ev: MoshEvent, set: Set): void {
  const p = ev.payload as { peerId?: string; position?: number; playing?: boolean; recording?: boolean };
  const peerId = p.peerId;
  if (!peerId) return;
  set((s) => {
    if (peerId === s.mp.selfPeer) return {};
    return {
      peerPresence: {
        ...s.peerPresence,
        [peerId]: {
          position: Number(p.position ?? 0),
          playing: Boolean(p.playing),
          recording: Boolean(p.recording),
          updatedAtMs: Date.now(),
        },
      },
    };
  });
}

export function onMpCommitDone(ev: MoshEvent, set: Set): void {
  // PR-2 adversarial-review BLOCKER: previously had NO frontend consumer at all
  // (dropped silently by the lack of an else-if branch here) — a failed stem
  // upload (commit-on-move via syncActiveTrack, or a manual commit) left a
  // track's audio sourceMissing for the peer with no visible signal to the
  // producer that anything went wrong. Surface it: clear the "uploading"
  // marker either way; on failure, keep a "failed — retry" entry (cleared by a
  // later successful commit of the same logicalId, in syncActiveTrack/
  // retryFailedCommit) AND raise the shared lastError toast + a console
  // warning (belt-and-suspenders — the error bar can be dismissed/missed).
  const p = ev.payload as { logicalId?: string; ok?: boolean; error?: string };
  const lid = p.logicalId;
  if (!lid) return;
  if (p.ok) {
    set((s) => {
      const pendingCommits = { ...s.pendingCommits };
      const failedCommits = { ...s.failedCommits };
      delete pendingCommits[lid];
      delete failedCommits[lid];
      return { pendingCommits, failedCommits };
    });
  } else {
    const message = p.error || "stem upload failed — the peer may not receive this track's audio";
    console.warn("[mp] mp_commit_done: commit failed for", lid, "-", message);
    set((s) => {
      const pendingCommits = { ...s.pendingCommits };
      delete pendingCommits[lid];
      return {
        pendingCommits,
        failedCommits: { ...s.failedCommits, [lid]: message },
        lastError: message,
      };
    });
  }
}
