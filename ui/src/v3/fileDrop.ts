import { useEffect } from "react";
import { targetTrackId, useStore } from "../store";
import { dropPointOf, looksLikeAudio, setFileDragHover, setFileDropRouter, toBase64, type FileDropPoint } from "../hooks/useFileDrop";
import { isTrackLockedByOther } from "../multiplayer/sync";
import { activeSampleDrag, addRecentSample, endSampleDrag, importedFilePath } from "../ui/sampleBrowserUtil";
import type { CommandResult, Track } from "../types";
import { agentTaskLive } from "./agentTask";
import { beatAmongLanded, notifyAudioImported, offerToBeatStep } from "./beatSuggestStore";
import { DROP_CAP_BYTES, looksLikeAudioName } from "./beatImport";
import { useV3 } from "./shellState";
import { resolveIds } from "./startFlow";
import { useStartMemory } from "./startMemory";
import { secondsAtLaneX } from "./timeline";

// Where a dropped audio file lands in the V3 workspace (owner rule, 2026-12-01).
//
// The place it is dropped decides, never the selected track:
//   - the lane of an audio track           -> that track, at the pointer's time (snapped)
//   - the header of an audio track         -> that track, at the playhead (snapped)
//   - a MIDI / instrument / drum row,
//     or the empty space under the rows    -> a NEW audio track (pointer time when the
//                                             pointer is over the lane area, else bar 1)
//   - anywhere else in the window          -> a NEW audio track at bar 1
//   - a dialog or floating window          -> refused, in plain words
// Several files at once: the first goes on the target, each further one on its own new
// audio track at the same start, and the whole drop is one undo step.
//
// This file is the rule (pure: acceptsAudioDrop, dropLanding, planFileDrop), the DOM
// hit-test (resolveDropHit) and the hook that wires both to hooks/useFileDrop's router.
// Every mutation is import_clip_data / import_clip through the store's exec.
//
// An import that landed is announced to the first-beat suggestion (beatSuggestStore.ts
// notifyAudioImported), with the song as it was before: it decides whether this was the
// song's first beat and, if so, asks about its tempo and key. Of several files, the first
// that is long enough to be a beat (beatAmongLanded), else the first.

type DropTrack = Pick<Track, "id" | "name" | "type" | "clips" | "plugins" | "isInstrument" | "isGroup" | "isReturn" | "frozen" | "active">;

/** Whether an audio file may be put on this track: a plain audio track that holds no MIDI,
 *  hosts no instrument, is not frozen, and is not held by another peer. */
export function acceptsAudioDrop(track: DropTrack | null | undefined, lockedByOther = false): boolean {
  if (!track || lockedByOther) return false;
  if (track.isGroup || track.isReturn || track.frozen || track.active === false) return false;
  if (track.type !== "audio") return false;
  if (track.isInstrument || track.plugins?.some((p) => p.isInstrument)) return false;
  if (track.clips.some((c) => c.type === "midi")) return false;
  return true;
}

/** What the pointer is over. `time` is the session time under the pointer in seconds
 *  (unsnapped), or null when the pointer is not over the lane area. */
export type DropHit =
  | { kind: "track"; trackId: string; zone: "lane" | "header"; time: number | null }
  | { kind: "empty"; time: number | null }     // inside the arrangement, on no track row
  | { kind: "outside" }                        // elsewhere in the window
  | { kind: "overlay" };                       // a dialog, menu or floating window

export const OVERLAY_REFUSAL = "Close this window first, then drop the file on a track.";
export const RECORDING_REFUSAL = "Stop recording first, then drop the file.";
export const MOSHI_REFUSAL = "Moshi is working. Drop the file when it finishes.";
export const NOT_AUDIO_NOTE = "isn't an audio file. Mosh takes .wav, .mp3, .aiff, .flac or .ogg.";
export const TOO_BIG_NOTE = "is too big to drop. Use Import audio… and Choose files instead.";

/** Where the first file of a drop lands. */
export type DropLanding =
  | { kind: "track"; trackId: string; trackName: string; start: number }
  | { kind: "new"; start: number }
  | { kind: "refuse"; reason: string };

export interface DropContext {
  tracks: readonly DropTrack[];
  /** Ids of tracks another peer holds (read-only here). */
  lockedTrackIds?: ReadonlySet<string>;
  playhead: number;
  snapTime: (t: number) => number;
}

const at = (ctx: DropContext, t: number | null): number => (t === null ? 0 : Math.max(0, ctx.snapTime(Math.max(0, t))));

/** The rule above, for one pointer position. Never reads the selected track. */
export function dropLanding(hit: DropHit, ctx: DropContext): DropLanding {
  if (hit.kind === "overlay") return { kind: "refuse", reason: OVERLAY_REFUSAL };
  if (hit.kind === "outside") return { kind: "new", start: 0 };
  if (hit.kind === "empty") return { kind: "new", start: at(ctx, hit.time) };
  const track = ctx.tracks.find((t) => t.id === hit.trackId);
  if (track && acceptsAudioDrop(track, ctx.lockedTrackIds?.has(track.id) ?? false)) {
    const start = hit.zone === "lane" && hit.time !== null ? at(ctx, hit.time) : at(ctx, ctx.playhead);
    return { kind: "track", trackId: track.id, trackName: track.name, start };
  }
  // A row that cannot take audio (MIDI, instrument, drum, frozen, a peer's): a new track,
  // at the pointer's time when it is over the lane, else bar 1.
  return { kind: "new", start: hit.zone === "lane" ? at(ctx, hit.time) : 0 };
}

/** The veil's words while a file is dragged over this spot. */
export function dropLabel(landing: DropLanding): string {
  if (landing.kind === "track") return `Add to ${landing.trackName}`;
  if (landing.kind === "new") return "New audio track";
  return landing.reason;
}

export interface DropFile { name: string; size: number; audio: boolean }
export interface PlannedImport {
  /** Index into the dropped files. */
  file: number;
  /** Exactly one of trackId / newTrack is set. */
  trackId?: string;
  newTrack?: true;
  start: number;
}
export type DropPlan =
  | { ok: true; imports: PlannedImport[]; notes: string[] }
  | { ok: false; reason: string };

/** Turn a drop into the imports to send. A file that is not audio, or is over the size cap,
 *  is skipped with a note and the rest still land. Pure. */
export function planFileDrop(input: { files: readonly DropFile[]; hit: DropHit; capBytes?: number } & DropContext): DropPlan {
  const landing = dropLanding(input.hit, input);
  if (landing.kind === "refuse") return { ok: false, reason: landing.reason };
  const cap = input.capBytes ?? DROP_CAP_BYTES;
  const notes: string[] = [];
  const good: number[] = [];
  input.files.forEach((f, i) => {
    if (!f.audio) notes.push(`${f.name} ${NOT_AUDIO_NOTE}`);
    else if (f.size > cap) notes.push(`${f.name} ${TOO_BIG_NOTE}`);
    else good.push(i);
  });
  if (good.length === 0) {
    return { ok: false, reason: notes.length === 1 ? notes[0] : notes.length > 1 ? "None of those files could be added. Mosh takes .wav, .mp3, .aiff, .flac or .ogg." : "Nothing to add." };
  }
  const imports = good.map((file, n): PlannedImport => (
    n === 0 && landing.kind === "track"
      ? { file, trackId: landing.trackId, start: landing.start }
      : { file, newTrack: true, start: landing.start }
  ));
  return { ok: true, imports, notes };
}

/** What an import command answered, when it landed: the new clip and the track it is on. */
export function importedClip(result: CommandResult | null | undefined): { clipId: string; trackId: string | null } | null {
  if (!result?.ok) return null;
  const data = result.data as { clipId?: unknown; trackId?: unknown } | undefined;
  if (typeof data?.clipId !== "string" || data.clipId === "") return null;
  return { clipId: data.clipId, trackId: typeof data.trackId === "string" ? data.trackId : null };
}

/** The target half of an import command's args. */
export const importTargetArgs = (p: Pick<PlannedImport, "trackId" | "newTrack">): { trackId: string } | { newTrack: true } =>
  (p.trackId ? { trackId: p.trackId } : { newTrack: true });

// ── DOM hit-test ─────────────────────────────────────────────────────────────────────────

const OVERLAY_SELECTOR = '.modal-root, [role="dialog"], [aria-modal="true"], [role="menu"], .lab';
const ARRANGEMENT_SELECTOR = '[data-testid="v3-arrangement"]';

/** What a pointer position is over, read from the DOM the Arrangement renders. */
export function resolveDropHit(point: FileDropPoint, pxPerSec: number): DropHit {
  const target = point.target;
  if (!target) return { kind: "outside" };
  if (target.closest(OVERLAY_SELECTOR)) return { kind: "overlay" };
  const arrangement = target.closest(ARRANGEMENT_SELECTOR);
  if (!arrangement) return { kind: "outside" };
  const timeOn = (lane: Element | null): number | null => {
    if (!lane) return null;
    const left = lane.getBoundingClientRect().left;
    return point.x >= left ? secondsAtLaneX(point.x - left, pxPerSec) : null;
  };
  const row = target.closest("[data-track-id]");
  const trackId = row?.getAttribute("data-track-id");
  if (row && trackId) {
    const time = timeOn(row.querySelector(".lane"));
    const zone = target.closest(".hd") || time === null ? "header" : "lane";
    return { kind: "track", trackId, zone, time: zone === "lane" ? time : null };
  }
  // No row under the pointer: the empty space. Every lane shares one left edge and scroll.
  return { kind: "empty", time: target.closest(".tracks") ? timeOn(arrangement.querySelector(".lane")) : null };
}

// ── wiring ───────────────────────────────────────────────────────────────────────────────

function dropContext(): DropContext {
  const s = useStore.getState();
  const tracks = s.snapshot?.tracks ?? [];
  const locked = new Set(tracks.filter((t) => isTrackLockedByOther(t, s.locksByLogicalId, s.mp.selfPeer)).map((t) => t.id));
  return { tracks, lockedTrackIds: locked, playhead: s.transport.position, snapTime: s.snapTime };
}

/** Why nothing may be dropped right now, or null. A drop while recording would cut into the
 *  take's undo step; one while Moshi holds a transaction would fold into Moshi's. */
export function dropRefusal(): string | null {
  const s = useStore.getState();
  if (s.transport.recording) return RECORDING_REFUSAL;
  if (s.agentBusy || agentTaskLive()) return MOSHI_REFUSAL;
  return null;
}

const say = (message: string) => useStore.getState().setLastError(message);

/** A drop of OS files at a point: plan, read every file, then import (one undo step). */
export async function routeFileDrop(files: File[], point: FileDropPoint): Promise<void> {
  const refusal = dropRefusal();
  if (refusal) { say(refusal); return; }
  const store = useStore.getState();
  const plan = planFileDrop({
    files: files.map((f) => ({ name: f.name, size: f.size, audio: looksLikeAudio(f) })),
    hit: resolveDropHit(point, store.pxPerSec),
    ...dropContext(),
  });
  if (!plan.ok) { say(plan.reason); return; }
  const notes = [...plan.notes];

  // Read and encode EVERY file before the first command: the undo batch below must not sit
  // open across file reads.
  const ready: { p: PlannedImport; name: string; dataBase64: string }[] = [];
  for (const p of plan.imports) {
    const f = files[p.file];
    try {
      ready.push({ p, name: f.name, dataBase64: toBase64(new Uint8Array(await f.arrayBuffer())) });
    } catch {
      notes.push(`${f.name} couldn't be read.`);
    }
  }
  if (ready.length > 0) {
    // The session may have changed while the files were read.
    const late = dropRefusal();
    if (late) { say(late); return; }
    // The song as it is just before the first import: what "the first beat" is judged against.
    const before = useStore.getState().snapshot;
    const landedAll: { clipId: string; trackId: string | null; fileName: string }[] = [];
    const send = async (exec: (command: string, args?: Record<string, unknown>) => Promise<CommandResult>) => {
      for (const r of ready) {
        const result = await exec("import_clip_data", { name: r.name, dataBase64: r.dataBase64, ...importTargetArgs(r.p), start: r.p.start });
        if (!result?.ok) notes.push(`${r.name} wasn't added: ${result?.error ?? "the import failed"}`);
        const landed = importedClip(result);
        if (landed) landedAll.push({ ...landed, fileName: r.name });
      }
    };
    if (ready.length > 1) await store.runAtomic("drop audio", send);
    else await send(store.exec);
    await useStore.getState().refresh();
    // Of several files one is asked about: the first long enough to be a beat, else the first.
    const landed = beatAmongLanded(landedAll, before);
    if (landed) void notifyAudioImported({ ...landed, before });
  }
  if (notes.length > 0) say(notes.join(" "));
}

/** A row dragged out of Mosh's own sample browser, dropped on the arrangement: the same
 *  rule, as an import by path. */
export async function routeSampleDrop(path: string, point: FileDropPoint): Promise<void> {
  const refusal = dropRefusal();
  if (refusal) { say(refusal); return; }
  const store = useStore.getState();
  const name = path.split(/[\\/]/).pop() ?? path;
  const plan = planFileDrop({
    files: [{ name, size: 0, audio: looksLikeAudioName(name) }],
    hit: resolveDropHit(point, store.pxPerSec),
    ...dropContext(),
  });
  if (!plan.ok) { say(plan.reason); return; }
  // While the checklist's Beat step is open the row is the song's beat, wherever on the
  // arrangement it was let go (as for a file dropped from the desktop).
  if (await offerToBeatStep(path, name)) { addRecentSample(path); return; }
  const p = plan.imports[0];
  const before = store.snapshot;
  const result = await store.exec("import_clip", { file: path, ...importTargetArgs(p), startSeconds: p.start });
  const imported = importedFilePath(result);
  if (imported) addRecentSample(imported);
  else say(`${name} wasn't added: ${result?.error ?? "the import failed"}`);
  await useStore.getState().refresh();
  const landed = importedClip(result);
  if (landed) void notifyAudioImported({ ...landed, fileName: name, before });
}

/** The sample browser's Import button and "Choose files…": no pointer, so the selected
 *  track when it can take audio, else a new audio track. */
export function importTargetForSelection(): { trackId: string } | { newTrack: true } {
  const s = useStore.getState();
  // With the Master row selected no track is selected, so the file gets its own track.
  const target = targetTrackId(s);
  const track = target ? s.snapshot?.tracks.find((t) => t.id === target) : undefined;
  const lockedOut = (t: Track) => isTrackLockedByOther(t, s.locksByLogicalId, s.mp.selfPeer);
  // The loop's takes lane ("Recording", the top of a new vocal song and so selected from the
  // start) only catches takes: a file brought in while it is selected never lands there. It
  // goes on the song's Beat track while that is still empty, else on a track of its own
  // (friends round 2: the first beat landed on the tuned takes lane).
  const takesId = s.snapshot?.loop?.takesTrackId;
  if (track && takesId && track.id === takesId) {
    const beatId = resolveIds(s.snapshot, useStartMemory.getState().ids).backingTrackId;
    const beat = beatId ? s.snapshot?.tracks.find((t) => t.id === beatId) : undefined;
    return beat && beat.id !== takesId && beat.clips.length === 0 && acceptsAudioDrop(beat, lockedOut(beat))
      ? { trackId: beat.id } : { newTrack: true };
  }
  return track && acceptsAudioDrop(track, lockedOut(track)) ? { trackId: track.id } : { newTrack: true };
}

/** Whether the drag in flight is a sample-browser row. Read from the module state the rows
 *  set on dragstart (ui/sampleBrowserUtil), NOT from dataTransfer.types: WebKit hides
 *  custom payload types during dragover, so in the packaged app that check never matched.
 *  An OS file drag ("Files") is never a sample row, whatever a stale state says. */
export function sampleDragInFlight(e: Pick<DragEvent, "dataTransfer">): boolean {
  if (activeSampleDrag() === null) return false;
  return !Array.from(e.dataTransfer?.types ?? []).includes("Files");
}

/** Mount once in the V3 shell: OS file drops are routed by where they land, the row (or
 *  the arrangement, for a new track) under a drag is marked, and sample-browser rows can be
 *  dropped on the arrangement. */
export function useV3FileDrop(): void {
  useEffect(() => {
    const setHover = useV3.getState().setDropHover;
    const hover = (point: FileDropPoint | null) => {
      if (!point) { setHover(null); return; }
      const refusal = dropRefusal();
      if (refusal) { setHover({ target: "refuse", label: refusal }); return; }
      const landing = dropLanding(resolveDropHit(point, useStore.getState().pxPerSec), dropContext());
      setHover({ target: landing.kind === "track" ? landing.trackId : landing.kind === "new" ? "new" : "refuse", label: dropLabel(landing) });
    };
    const clearRouter = setFileDropRouter((files, point) => { void routeFileDrop(files, point); });
    const clearHover = setFileDragHover(hover);

    // In-app sample rows. Only over the arrangement: the sampler's cells and the drum pads
    // take the same drag for themselves, on their own elements, and neither is inside it.
    // (defaultPrevented says nothing here: useFileDrop's window listener prevents every
    // drop first, to stop the webview navigating to a dropped file.)
    const overArrangement = (e: DragEvent) => sampleDragInFlight(e)
      && e.target instanceof Element && !!e.target.closest(ARRANGEMENT_SELECTOR);
    const onDragOver = (e: DragEvent) => {
      if (!sampleDragInFlight(e)) return;
      if (!overArrangement(e)) { setHover(null); return; }
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      hover(dropPointOf(e));
    };
    const onDrop = (e: DragEvent) => {
      if (!sampleDragInFlight(e)) return;
      setHover(null);
      const over = overArrangement(e);
      // The path is the one the row announced. Either way this drag is over.
      const path = activeSampleDrag();
      endSampleDrag();
      if (!over || !path) return;
      e.preventDefault();
      void routeSampleDrop(path, dropPointOf(e));
    };
    const onDragEnd = () => { endSampleDrag(); setHover(null); };
    // A row detached mid-drag never delivers its dragend (not to React, not to window), so
    // its path would stay announced and the next in-page drag (a plugin header, selected
    // text) would be read as that sample. Every new drag therefore starts clean: this
    // capture listener runs before the row's own dragstart announces its path.
    const onDragStart = () => { endSampleDrag(); };
    window.addEventListener("dragstart", onDragStart, true);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragend", onDragEnd);
    return () => {
      clearRouter();
      clearHover();
      setHover(null);
      window.removeEventListener("dragstart", onDragStart, true);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("dragend", onDragEnd);
    };
  }, []);
}
