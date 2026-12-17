import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { flushSync } from "react-dom";
import { pickFiles, pickSaveFile } from "../bridge";
import { runAction } from "../menuActions";
import { useStore } from "../store";
import { isDrumClip } from "../ui/clipRenderers";
import { moveClips } from "../clipGroup";
import { commitClipDrag, rowAt, type DragPos, type RowRect } from "../ui/clipDrag";
import { classifyClipRegion } from "../interaction/region";
import { resolveGesture } from "../interaction/gestures";
import { liveFeel, liveGestureTable } from "../interaction/config";
import { passedDragThreshold } from "../interaction/feel";
import { EditorAction as EA, type Mods } from "../interaction/actions";
import { pushEscapeHandler } from "../hooks/escapeStack";
import { beatPx, clipBeats, clipBox, gridBeatCount, gridDensity, gridMarks, laneContentPx, secondsAtLaneX, visibleBeatWindow, type GridMark } from "./timeline";
import { Playhead, RulerMarker, StartMarker } from "./Playhead";
import { SectionStrip } from "./SectionStrip";
import { isMacCtrlClick } from "../platform";
import { SelectionBox } from "./SelectionBox";
import { attachTimelineZoom, zoomScrollLeft } from "./timelineZoom";
import { isTrackLockedByOther, lockOwnerOfTrack } from "../multiplayer/sync";
import type { Clip, Snapshot, Track } from "../types";
import { useV3 } from "./shellState";
import { clipRowHit, type ClipRowHit } from "./clipTrackDrag";
import { SilhouetteWave } from "./waves/SilhouetteWave";
import { DrumsClip, MelodyClip } from "./midi/MidiClips";
import { dropChords, dropDrumBeat } from "./beats";
import { useAgentTaskLive } from "./agentTask";
import { IconSnap, IconZoomIn, IconZoomOut } from "./icons";
import { SNAP_DIVISIONS, type SnapDiv } from "../time";
import { setInputMonitor } from "./vocalSetup";
import { isGuardNote, requestHearOn, speakerGuard } from "./speakerGuard";
import { useStartMemory } from "./startMemory";
import { LiveTake } from "./LiveTake";

/** The track header's Hear switch: live mic through this track, on or off. Either way it
 *  is the singer's own choice now, so the speaker guard will not put back what it muted
 *  here. Turning it ON goes through requestHearOn: over speakers it first switches back to
 *  the singer's chosen output when that is plugged in, else asks for a second click before
 *  it feeds the speakers (friends round 2). */
export async function toggleHearTrack(track: Pick<Track, "id" | "monitor">): Promise<void> {
  const store = useStore.getState();
  const set = async (trackId: string, target: "off" | "automatic") => {
    const r = await setInputMonitor(store.exec, trackId, target);
    if (r.deferred) store.setLastError(`Hear myself turns ${target === "off" ? "off" : "on"} when this take ends.`);
    else if (!r.ok) store.setLastError(`Hear myself did not change: ${r.reason}`);
  };
  if (track.monitor !== "off") {
    speakerGuard.userToggled(track.id, false);
    await set(track.id, "off");
    return;
  }
  const said = await requestHearOn(track.id, {
    snapshot: () => useStore.getState().snapshot, exec: store.exec,
    turnOn: async (trackId) => {
      useStartMemory.getState().setNote(null);   // the guard's "Hear myself is off" note is now stale
      if (isGuardNote(useStore.getState().lastError)) store.setLastError(null);
      await set(trackId, "automatic");
    },
  });
  if (said.note) store.setLastError(said.note);
}

const modsOf = (e: { shiftKey?: boolean; altKey?: boolean; metaKey?: boolean; ctrlKey?: boolean }): Mods =>
  ({ shift: !!e.shiftKey, alt: !!e.altKey, meta: !!(e.metaKey || e.ctrlKey) });
const capturePointer = (el: Element, id: number) => { try { (el as HTMLElement).setPointerCapture(id); } catch { /* no-op */ } };
const releasePointer = (el: Element, id: number) => { try { (el as HTMLElement).releasePointerCapture(id); } catch { /* no-op */ } };
const MIN_LEN = 0.05;
type DragKind = "move" | "trim-l" | "trim-r";

/** A clip being dragged over ANOTHER track's row. Lanes clip their overflow, so the clip
 *  itself cannot be drawn outside its own lane: the destination row draws this ghost
 *  instead and the clip dims in place. `refused` is why that row will not take it (then no
 *  ghost is drawn and letting go moves nothing). Lives in Arrangement's own state: it is a
 *  pointer gesture's picture, gone on pointer-up, and nothing outside the arrangement reads it. */
interface ClipGhost {
  clipId: string;
  trackId: string;
  start: number;
  length: number;
  name: string;
  refused?: string;
}
/** Several selected clips being dragged: where each is drawn (clip id → start, seconds). Kept
 *  until the move is in the snapshot, so a half-moved group is never seen. */
type GroupStarts = ReadonlyMap<string, number>;
type GroupSetter = Dispatch<SetStateAction<GroupStarts | null>>;

/** The selected clips that move when one of them is dragged, or null when it is dragged
 *  alone. Clips on a track another person holds stay where they are. */
function dragGroup(clipId: string): GroupStarts | null {
  const st = useStore.getState();
  if (st.selection.size < 2 || !st.selection.has(clipId)) return null;
  const starts = new Map<string, number>();
  for (const t of st.snapshot?.tracks ?? [])
    if (!isTrackLockedByOther(t, st.locksByLogicalId, st.mp.selfPeer))
      for (const c of t.clips) if (st.selection.has(c.id)) starts.set(c.id, c.start);
  return starts.size > 1 ? starts : null;
}

const sameGhost = (a: ClipGhost | null, b: ClipGhost | null): boolean =>
  a === b || (!!a && !!b && a.clipId === b.clipId && a.trackId === b.trackId && a.start === b.start
    && a.length === b.length && a.refused === b.refused);

/** The row a dragged clip is over, measured now (rows move when the list scrolls), and
 *  whether that row takes this clip. Null on the clip's own row, between rows and off the list. */
function clipRowHitAt(clip: Clip, fromTrackId: string, clientY: number, rowsEl: Element | null): ClipRowHit | null {
  if (!rowsEl) return null;
  const rects: RowRect[] = [];
  for (const el of Array.from(rowsEl.querySelectorAll('[data-testid="v3-track"]'))) {
    const id = el.getAttribute("data-track-id");
    if (!id) continue;
    const r = el.getBoundingClientRect();
    rects.push({ id, top: r.top, bottom: r.bottom });
  }
  const st = useStore.getState();
  const tracks = st.snapshot?.tracks ?? [];
  const locked = new Set(tracks.filter((t) => isTrackLockedByOther(t, st.locksByLogicalId, st.mp.selfPeer)).map((t) => t.id));
  return clipRowHit({ clipType: clip.type, fromTrackId, overTrackId: rowAt(clientY, rects), tracks, lockedTrackIds: locked });
}

/** requestAnimationFrame, falling back to a macrotask where it doesn't exist (matches
 *  protools/proToolsZoom.ts's deferScroll) — returns a canceller. Used to throttle the
 *  scroll-driven grid/ruler window to at most one state update per frame, so a fast trackpad
 *  fling firing many native "scroll" events doesn't storm React with a setState per event. */
function scheduleFrame(cb: () => void): () => void {
  if (typeof requestAnimationFrame === "function") {
    const id = requestAnimationFrame(cb);
    return () => cancelAnimationFrame(id);
  }
  const id = window.setTimeout(cb, 0);
  return () => window.clearTimeout(id);
}

function Ruler({ marks, widthPx, pxPerSec, beatLabels }: { marks: GridMark[]; widthPx: number; pxPerSec: number; beatLabels: boolean }) {
  const exec = useStore((s) => s.exec);
  const snapTime = useStore((s) => s.snapTime);
  // Click-to-seek, as v2's lane ruler: the pointer's x on the lane scale, snapped to the grid.
  const seek = (e: React.MouseEvent<HTMLDivElement>) => {
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left;
    void exec("set_transport", { position: snapTime(secondsAtLaneX(x, pxPerSec)) });
  };
  // The ruler draws the SAME marks as the lanes (gridMarks): a tick at each one on the bottom
  // edge, the bar number / beat label just right of it. Zoomed out the marks thin themselves.
  return (
    <div className="ruler" style={{ width: widthPx }} data-testid="v3-ruler"
      data-beat-labels={beatLabels ? "1" : "0"} title="Click to move the playhead" onClick={seek}>
      {marks.map((m) => (
        <span key={m.beat} className="rmark" style={{ left: m.x }}>
          <i className={`tick${m.bar ? " bar" : ""}`} data-beat={m.beat} />
          <span className={`rn ${m.bar ? "bar" : "beat"}`}>{m.bar ? m.barNo : `.${(m.beat % 4) + 1}`}</span>
        </span>
      ))}
    </div>
  );
}

const DIV_LABEL: Record<SnapDiv, string> = { bar: "Bar", "1/4": "1/4", "1/8": "1/8", "1/16": "1/16", "1/32": "1/32" };

/** The corner over the track headers, left of the sections and ruler: the timeline's own view
 *  controls — snap on/off, the grid division clips snap to, and zoom — next to the thing they act on. */
function TimelineCorner() {
  const snap = useStore((s) => s.snap);
  const setSnap = useStore((s) => s.setSnap);
  const snapDivision = useStore((s) => s.snapDivision);
  const setSnapDivision = useStore((s) => s.setSnapDivision);
  const zoom = (action: "zoom_in" | "zoom_out") => void runAction(action, { store: useStore.getState(), pickFiles, pickSaveFile });
  return (
    <div className="tl-corner" data-testid="v3-timeline-corner" role="toolbar" aria-label="Timeline view">
      <button type="button" className="ibtn" title="Snap to grid" aria-label="Snap" aria-pressed={!!snap} onClick={() => setSnap(!snap)}>
        <IconSnap />
      </button>
      <select className="grid-div" aria-label="Grid" title="Grid: what clips and the playhead snap to" value={snapDivision}
        onChange={(e) => setSnapDivision(e.target.value as SnapDiv)}>
        {SNAP_DIVISIONS.map((d) => <option key={d} value={d}>{DIV_LABEL[d]}</option>)}
      </select>
      <span className="tl-sp" />
      <button type="button" className="ibtn" title="Zoom out (⌘−, or pinch)" aria-label="Zoom out" data-testid="v3-zoom-out" onClick={() => zoom("zoom_out")}>
        <IconZoomOut />
      </button>
      <button type="button" className="ibtn" title="Zoom in (⌘+, or pinch)" aria-label="Zoom in" data-testid="v3-zoom-in" onClick={() => zoom("zoom_in")}>
        <IconZoomIn />
      </button>
    </div>
  );
}

function LaneGrid({ marks }: { marks: GridMark[] }) {
  return (
    <div className="lane-grid" aria-hidden="true" data-testid="v3-lane-grid">
      {marks.map((m) => <i key={m.beat} className={m.bar ? "bar" : "beat"} data-beat={m.beat} style={{ left: m.x }} />)}
    </div>
  );
}

function TrackRow({ track, snapshot, marks, lanePx, pxPerSec, ghost, onGhost, group, onGroup }: {
  track: Track; snapshot: Snapshot; marks: GridMark[]; lanePx: number; pxPerSec: number;
  ghost: ClipGhost | null; onGhost: (ghost: ClipGhost | null) => void;
  group: GroupStarts | null; onGroup: GroupSetter;
}) {
  const exec = useStore((s) => s.exec);
  const selectedTrackId = useStore((s) => s.selectedTrackId);
  // Is a take being recorded onto THIS lane? A boolean on purpose: the take's bins arrive 30
  // times a second and must re-render only LiveTake, never this row.
  const recordingHere = useStore((s) => s.transport.recording && (track.armed || !!s.recWave[track.id]));
  const ensurePeaks = useStore((s) => s.ensurePeaks);
  const peaks = useStore((s) => s.peaks);
  const selection = useStore((s) => s.selection);
  const locks = useStore((s) => s.locksByLogicalId);
  const selfPeer = useStore((s) => s.mp.selfPeer);
  const peers = useStore((s) => s.peers);
  const setContext = useV3((s) => s.setContext);
  // A file dragged over the window lands HERE if it were dropped now (fileDrop.ts).
  const dropTarget = useV3((s) => s.dropHover?.target === track.id);
  // Multiplayer: a track a PEER holds is read-only here (the backend lock guard is the
  // authority; this is the badge and the disabled controls, same as ui/Arrange.tsx).
  const lockOwner = lockOwnerOfTrack(track, locks);
  const lockedByOther = lockOwner !== null && lockOwner !== selfPeer;
  const lockName = lockedByOther ? (peers[lockOwner]?.name || lockOwner) : null;
  // While the Master row is selected no track shows as selected (store.masterSelected).
  const sel = useStore((s) => !s.masterSelected) && selectedTrackId === track.id;
  const tempo = snapshot.session.tempo;
  const clips = track.clips.filter((c) => !c.hidden);
  const isMidiTrack = track.type === "midi" || track.type === "drum" || clips.some((c) => c.type === "midi");
  // A clip dragged here from another row: its ghost, or a refusal mark. Once the snapshot
  // shows the clip on this track the real clip is drawn and the ghost stands down.
  const ghostHere = ghost && ghost.trackId === track.id && !clips.some((c) => c.id === ghost.clipId) ? ghost : null;
  const ghostBox = ghostHere && !ghostHere.refused ? clipBox(ghostHere, pxPerSec) : null;

  useEffect(() => {
    for (const c of clips) if (c.type === "wave") ensurePeaks(c.id);
  }, [clips, ensurePeaks]);

  return (
    <div className={`trk${sel ? " sel" : ""}${recordingHere ? " recording" : ""}`} data-testid="v3-track" data-track-id={track.id}
      data-locked-by={lockedByOther ? lockOwner : undefined} data-mute={track.mute || undefined}
      data-drop-target={dropTarget || undefined}
      data-clip-drop={ghostHere ? (ghostHere.refused ? "refused" : "ok") : undefined}>
      {/* The whole header box selects the track, not just the name: the name is a small
          target and the padding around it looked clickable. The buttons inside (the name, R,
          HEAR, M, S) keep their own action and nothing else. */}
      <div className="hd" data-testid="v3-track-header" onClick={(e) => {
        if ((e.target as Element).closest("button")) return;
        useStore.getState().setSelectedTrack(track.id);
        useStore.getState().clearSelection();
      }}>
        <button type="button" className="track-name" aria-label={`Select track ${track.name}`} aria-pressed={sel}
          onClick={() => { useStore.getState().setSelectedTrack(track.id); useStore.getState().clearSelection(); }}><b>{track.name}</b></button>
        {isMidiTrack ? <span className="midi-tag">MIDI</span> : null}
        {lockName ? <span className="lock" data-testid="v3-track-lock" title={`Locked by ${lockName}`}>{lockName}</span> : null}
        {recordingHere ? <span className="rec-tag" data-testid="v3-track-rec" title="Recording onto this track"><i className="rec-dot" aria-hidden="true" />REC</span> : null}
        <div className="ctl">
          <button type="button" className={track.armed ? "arm" : ""} aria-label="Arm" disabled={lockedByOther}
            onClick={() => void exec("arm_track", { trackId: track.id, armed: !track.armed })}>R</button>
          {track.armed && !isMidiTrack ? (
            <button type="button" className="hear" data-testid="v3-track-hear" aria-label="Hear myself"
              aria-pressed={track.monitor !== "off"} disabled={lockedByOther}
              title={track.monitor !== "off"
                ? "You hear your mic live through this track. Turn it off when you are not on headphones."
                : "Your mic is not played back live. Turn it on to hear yourself (headphones only)."}
              onClick={() => void toggleHearTrack(track)}>HEAR</button>
          ) : null}
          <button type="button" aria-pressed={!!track.mute} aria-label="Mute" disabled={lockedByOther}
            onClick={() => void exec("set_track_mute", { trackId: track.id, mute: !track.mute })}>M</button>
          <button type="button" aria-pressed={!!track.solo} aria-label="Solo" disabled={lockedByOther}
            onClick={() => void exec("set_track_solo", { trackId: track.id, solo: !track.solo })}>S</button>
        </div>
      </div>
      <div className="lane" style={{ width: lanePx }} onClick={(e) => {
        useStore.getState().setSelectedTrack(track.id);
        useStore.getState().clearSelection();
        // A plain click on empty lane also moves the playhead there, snapped like the ruler
        // (friends round 2: Record then starts where you clicked). Clips stop their own
        // clicks; nothing moves mid-take or on a modified click.
        const st = useStore.getState();
        if (st.transport.recording || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
        const x = e.clientX - e.currentTarget.getBoundingClientRect().left - e.currentTarget.clientLeft;
        void st.exec("set_transport", { position: st.snapTime(secondsAtLaneX(x, pxPerSec)) });
      }}>
        <LaneGrid marks={marks} />
        {clips.map((clip) => (
          <ClipBody key={clip.id} clip={clip} pxPerSec={pxPerSec} tempo={tempo}
            selected={selection.has(clip.id)}
            peaks={peaks[clip.id]}
            editable={!lockedByOther}
            trackId={track.id}
            lifted={!!ghost && ghost.clipId === clip.id && !ghost.refused}
            onGhost={onGhost}
            groupStart={group?.get(clip.id)}
            onGroup={onGroup}
            onSelect={() => {
              useStore.getState().setSelectedTrack(track.id);
              useStore.getState().select([clip.id]);
            }}
            onContext={(x, y, time) => setContext({ kind: "clip", x, y, clipId: clip.id, trackId: track.id, time })}
          />
        ))}
        {/* The take being recorded here, growing. Clips already on an armed lane keep their
            own colour: only this is drawn live. */}
        <LiveTake trackId={track.id} armed={!!track.armed} pxPerSec={pxPerSec} />
        {ghostHere && ghostBox ? (
          <div className="clip ghost" aria-hidden="true" data-testid="v3-clip-ghost" data-clip-id={ghostHere.clipId}
            data-clip-start={ghostHere.start} style={{ left: ghostBox.left, width: ghostBox.width }}>
            <span className="clip-name">{ghostHere.name}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ClipBody({
  clip, pxPerSec, tempo, selected, peaks, editable = true, trackId, lifted = false, onGhost, groupStart, onGroup, onSelect, onContext,
}: {
  clip: Clip;
  /** The track this clip is on. */
  trackId: string;
  /** Dimmed in place while its ghost sits in another row. */
  lifted?: boolean;
  onGhost: (ghost: ClipGhost | null) => void;
  /** Where this clip is drawn while the group it is in is dragged. */
  groupStart?: number;
  onGroup: GroupSetter;
  pxPerSec: number;
  tempo: number | undefined;
  selected: boolean;
  peaks?: [number, number][];
  editable?: boolean;
  onSelect: () => void;
  onContext: (x: number, y: number, time: number) => void;
}) {
  const exec = useStore((s) => s.exec);
  const snapTime = useStore((s) => s.snapTime);
  const ripple = useStore((s) => s.ripple);
  // Optimistic move / trim preview — the same shape and commit path as v2's ClipView
  // (ui/clipDrag.ts): the preview stays until the snapshot lands, or reverts on refusal.
  const [preview, setPreview] = useState<DragPos | null>(null);
  useEffect(() => { setPreview(null); }, [clip.start, clip.length, clip.offset]);
  const drag = useRef<{ kind: DragKind; startX: number; startY: number; engaged: boolean; orig: DragPos; epoch: number; row: ClipRowHit | null;
    /** Set when a selected clip of several is pressed: a drag moves them all, a click picks this one. */
    group: GroupStarts | null; groupTo: GroupStarts | null;
    /** Shift or ⌘ held: the press added this clip, and letting go keeps the rest selected. */
    additive: boolean } | null>(null);
  const escDispose = useRef<(() => void) | null>(null);
  const shown = preview ?? { start: groupStart ?? clip.start, length: clip.length, offset: clip.offset };
  const { left, width } = clipBox(shown, pxPerSec);
  // Notes are laid out on the clip's exact beat length (it follows the drag preview too).
  const { lengthBeats } = clipBeats(shown, tempo);
  const midi = clip.type === "midi";
  const drums = midi && isDrumClip(clip.notes);
  const edit = () => { onSelect(); if (midi && editable) useStore.getState().openPianoRoll(clip.id); };
  const timeAt = (e: { clientX: number; currentTarget: EventTarget & Element }) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return Math.max(0, shown.start + (e.clientX - rect.left) / pxPerSec);
  };
  const cancelDrag = () => { drag.current = null; setPreview(null); onGhost(null); onGroup(null); escDispose.current?.(); escDispose.current = null; };

  // The clip can go away under the drag (Delete, undo, a friend, another song): no
  // pointer-up reaches it then, and what it was showing for the others must go with it.
  useEffect(() => () => { if (drag.current) cancelDrag(); }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (e.button !== 0 || !editable || isMacCtrlClick(e)) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const localX = e.clientX - rect.left;
    // A clip drawn narrow (a whole song zoomed into the window) keeps a middle to move it by:
    // the trim zones never take more than a quarter each.
    const edgePx = Math.min(liveFeel().edgeGrabPx, rect.width / 4);
    const region = classifyClipRegion({ x: localX, y: e.clientY - rect.top, width: rect.width, height: rect.height, edgeGrabPx: edgePx, headerPx: 0 });
    const mods = modsOf(e);
    const table = liveGestureTable();
    const clickAction = resolveGesture(table, { region, gesture: "click", mods, tool: "move" });
    const dragAction = resolveGesture(table, { region, gesture: "drag", mods, tool: "move" });
    const additive = clickAction === EA.ADDITIVE_SELECT;
    if (additive) useStore.getState().select([clip.id], true);
    const group = additive || clickAction === EA.SELECT ? dragGroup(clip.id) : null;
    if (clickAction === EA.SELECT && !group) onSelect();
    let kind: DragKind | null = null;
    if (dragAction === EA.MOVE) kind = "move";
    else if (dragAction === EA.TRIM || dragAction === EA.STRETCH) kind = localX <= edgePx ? "trim-l" : "trim-r";
    if (!kind && group && !additive) onSelect();
    if (!kind) return;            // e.g. a table whose body drag is a time selection — V3 has no range band
    capturePointer(e.currentTarget, e.pointerId);
    drag.current = { kind, startX: e.clientX, startY: e.clientY, engaged: false,
      orig: { start: clip.start, length: clip.length, offset: clip.offset }, epoch: useStore.getState().projectEpoch, row: null, group, groupTo: null, additive };
    escDispose.current?.();
    escDispose.current = pushEscapeHandler(cancelDrag);
  };
  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current; if (!d) return;
    const dx = e.clientX - d.startX, dy = e.clientY - d.startY;
    const threshold = liveFeel().dragThreshold;
    if (!d.engaged) { if (!passedDragThreshold(dx, dy, threshold)) return; d.engaged = true; }
    const delta = dx / pxPerSec, o = d.orig;
    const t = (raw: number) => e.altKey ? raw : snapTime(raw);   // Option bypasses snap for this gesture
    if (d.kind === "move" && d.group) {
      // Every selected clip goes the same distance in time and stays on its track. The
      // earliest one stops at 0 and the rest stop with it. The pressed clip is the one snapped.
      const delta = Math.abs(dx) <= threshold ? 0 : Math.max(-Math.min(...d.group.values()), t(o.start + dx / pxPerSec) - o.start);
      d.groupTo = delta === 0 ? null : new Map([...d.group].map(([id, start]) => [id, start + delta]));
      onGroup(d.groupTo);
      return;
    }
    if (d.kind === "move") {
      // Sideways is time, up and down is the track; a drag can do both. A drag that has not
      // gone sideways keeps the clip's own start (no preview), so straight up or down moves
      // the clip to the other track at the same time. With ripple on the clip stays on its
      // track: ripple carries this track's later clips, which means nothing on another one.
      const start = Math.abs(dx) <= threshold ? null : Math.max(0, t(o.start + delta));
      const row = ripple ? null : clipRowHitAt(clip, trackId, e.clientY, e.currentTarget.closest(".rows"));
      d.row = row;
      setPreview(start === null ? null : { ...o, start });
      onGhost(row ? { clipId: clip.id, trackId: row.trackId, start: start ?? o.start, length: o.length, name: clip.name,
        refused: row.kind === "refused" ? row.reason : undefined } : null);
      return;
    }
    if (Math.abs(dx) <= threshold) { setPreview(null); return; }
    if (d.kind === "trim-r") setPreview({ ...o, length: Math.max(MIN_LEN, t(o.start + o.length + delta) - o.start) });
    else {
      const start = Math.max(0, Math.min(o.start + o.length - MIN_LEN, t(o.start + delta)));
      const used = start - o.start;
      setPreview({ start, length: o.length - used, offset: Math.max(0, o.offset + used) });
    }
  };
  const onUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current; drag.current = null;
    escDispose.current?.(); escDispose.current = null;
    releasePointer(e.currentTarget, e.pointerId);
    if (!d) return;
    if (!d.engaged) { if (d.group && !d.additive) onSelect(); return; }
    if (useStore.getState().projectEpoch !== d.epoch) { setPreview(null); onGhost(null); onGroup(null); return; }
    if (d.kind === "move" && d.group) {
      const to = d.groupTo;
      if (!to) return;                 // brought back to where it was: nothing to send
      const store = useStore.getState();
      // Drawn where they were let go until the snapshot has them there (or has refused them).
      void moveClips(store, to).then(() => store.refresh()).finally(() => onGroup((now) => (now === to ? null : now)));
      return;
    }
    const row = d.kind === "move" ? d.row : null;
    if (row?.kind === "refused") {
      // Let go over a row that will not take this clip: nothing moves, not even in time.
      setPreview(null); onGhost(null);
      useStore.getState().setLastError(row.reason);
      return;
    }
    if (!row) { onGhost(null); commitClipDrag(d.kind, preview, d.orig.start, clip.id, exec, setPreview, ripple); return; }
    // Another row: one move_clip carries the track and the time. The ghost stays until the
    // snapshot shows the clip there; a refusal clears the ghost and the preview together.
    const to = row.trackId;
    commitClipDrag("move", preview, d.orig.start, clip.id,
      (command, args) => exec(command, args).then((r) => { if (r.ok) useStore.getState().setSelectedTrack(to); return r; }),
      (p) => { setPreview(p); if (p === null) onGhost(null); }, false, to);
  };
  return (
    <div className={`clip${selected ? " hl" : ""}${drag.current?.engaged ? " dragging" : ""}${lifted ? " lifted" : ""}`} style={{ left, width }}
      data-testid="v3-clip" data-clip-id={clip.id} data-clip-start={shown.start} data-clip-length={shown.length}
      role="button" tabIndex={0}
      title={midi ? "Double-click or press Enter to edit MIDI" : clip.name}
      aria-label={`${clip.name}, ${clip.type === "wave" ? "audio" : "MIDI"} clip`} aria-pressed={selected}
      onKeyDown={(e) => {
        // Enter only: Space bubbles to the app keymap (play/pause), so Space after a clip click plays.
        if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); edit(); }
      }}
      onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={cancelDrag}
      onDoubleClick={(e) => { e.stopPropagation(); edit(); }}
      onClick={(e) => { e.stopPropagation(); }}
      onContextMenu={(e) => { e.preventDefault(); if (!dragGroup(clip.id)) onSelect(); onContext(e.clientX, e.clientY, snapTime(timeAt(e))); }}>
      <span className="clip-name" title={clip.name}>{clip.name}</span>
      {drums ? <DrumsClip notes={clip.notes} beats={lengthBeats} />
        : midi ? <MelodyClip notes={clip.notes} beats={lengthBeats} />
        : <SilhouetteWave peaks={peaks} selected={selected} />}
    </div>
  );
}

/** The Master row, under the tracks: the one way to the master bus. Selecting it turns the
 *  inspector and the plugin browser to the master (store.masterSelected); selecting any
 *  track turns them back. It has no lane, takes no clip and no dropped file. */
function MasterRow() {
  const sel = useStore((s) => s.masterSelected);
  const pick = () => { useStore.getState().selectMaster(); useStore.getState().clearSelection(); };
  return (
    <div className={`master-row${sel ? " sel" : ""}`} data-testid="v3-master-row"
      onClick={(e) => { if (!(e.target as Element).closest("button")) pick(); }}>
      <button type="button" className="track-name" aria-label="Select master" aria-pressed={sel} onClick={pick}><b>Master</b></button>
    </div>
  );
}

export function Arrangement({ snapshot }: { snapshot: Snapshot }) {
  const selectedTrackId = useStore((s) => s.selectedTrackId);
  const masterSelected = useStore((s) => s.masterSelected);
  // With the Master row selected no track is the target of "+ MIDI clip".
  const selectedTrack = masterSelected ? undefined : snapshot.tracks.find((track) => track.id === selectedTrackId);
  const canAddMidi = !!selectedTrack && (selectedTrack.type === "midi" || selectedTrack.type === "drum"
    || selectedTrack.clips.some((clip) => clip.type === "midi")
    || selectedTrack.plugins?.some((plugin) => plugin.isInstrument));
  const run = (action: "insert_audio_track" | "insert_midi_track" | "insert_midi_clip") => void runAction(action, { store: useStore.getState(), pickFiles, pickSaveFile });
  const pxPerSec = useStore((s) => s.pxPerSec);
  // While Moshi holds an open undo transaction a click that edits would fold into the agent's
  // undo step, so every edit button here waits. Two windows: a loop task (useTaskStore.current,
  // one transaction for the whole task) and a dock batch (runAgentBatch: fast path, studio
  // skills, section rework), which holds a native batch with agentBusy set and no task live.
  const taskLive = useAgentTaskLive();
  const agentBusy = useStore((s) => s.agentBusy);
  const editLocked = taskLive || agentBusy;
  // A dragged file would make a new audio track if dropped now (fileDrop.ts).
  const dropNew = useV3((s) => s.dropHover?.target === "new");
  // The clip being dragged to another row, if any (see ClipGhost). Written on every pointer
  // move of that drag, so an unchanged answer keeps the same object and renders nothing.
  const [clipGhost, setClipGhostState] = useState<ClipGhost | null>(null);
  const setClipGhost = useCallback((next: ClipGhost | null) => setClipGhostState((now) => (sameGhost(now, next) ? now : next)), []);
  // A new snapshot is the answer to the move (or anything else that changed the session):
  // whatever the ghost was promising is now either real or stale.
  useEffect(() => { setClipGhostState(null); }, [snapshot]);
  // Several selected clips being dragged together (GroupStarts).
  const [group, setGroup] = useState<GroupStarts | null>(null);
  const locked = (what: string) => `Moshi is working — ${what} when it finishes`;
  const beatWidth = beatPx(snapshot.session.tempo, pxPerSec);
  const tracks = snapshot.tracks.filter((t) => !t.isReturn && t.active !== false);
  // Lanes are laid out in px at the shared zoom (store.pxPerSec — the scale v2 and Pro Tools
  // zoom too) inside the .tracks scroller; headers stay put (sticky) and the ruler follows the
  // lane scroll so bar numbers sit over their beats at every zoom.
  const scrollerRef = useRef<HTMLDivElement>(null);
  const rulerRef = useRef<HTMLDivElement>(null);
  const [viewportPx, setViewportPx] = useState(1100);
  useLayoutEffect(() => {
    const el = scrollerRef.current; if (!el) return;
    const measure = () => setViewportPx(Math.max(200, el.clientWidth - 8 * 2 - 154));
    measure();
    if (typeof ResizeObserver === "undefined") return;   // jsdom
    const ro = new ResizeObserver(measure); ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // The scrolled-into-view range, in lane px. Kept in state (not read imperatively) so the
  // windowed grid/ruler marks below track it, but the state write is throttled to once per
  // animation frame (scheduleFrame) — a raw per-"scroll"-event setState would storm React on a
  // trackpad fling. Before this, a long session (500+ bars) put every bar/beat mark for the
  // WHOLE content width in the DOM regardless of scroll position: thousands of nodes that a
  // macOS accessibility walk timed out on, even with CPU idle (FINDINGS.md "New (minor)").
  const [scrollLeftPx, setScrollLeftPx] = useState(0);
  const scrollFrame = useRef<(() => void) | null>(null);
  useEffect(() => () => scrollFrame.current?.(), []);
  const lanePx = laneContentPx(snapshot.session, pxPerSec, viewportPx);
  const beats = gridBeatCount(snapshot.session, pxPerSec, lanePx);   // beats across the lane
  // One set of grid marks for every lane and the ruler, snapped to this display's pixels, and
  // windowed to what's scrolled into view (+ overscan) instead of the whole session — a mark's
  // position never changes, this only bounds how many are ever mounted.
  const visibleWindow = visibleBeatWindow(scrollLeftPx, viewportPx, beatWidth, beats);
  const marks = gridMarks(beats, beatWidth, typeof window === "undefined" ? 1 : window.devicePixelRatio || 1, visibleWindow);
  const beatLabels = gridDensity(beatWidth).beats;
  const onScroll = () => {
    if (rulerRef.current && scrollerRef.current) rulerRef.current.style.transform = `translateX(${-scrollerRef.current.scrollLeft}px)`;
    if (scrollFrame.current) return;   // an update is already scheduled for this frame
    scrollFrame.current = scheduleFrame(() => {
      scrollFrame.current = null;
      setScrollLeftPx(scrollerRef.current?.scrollLeft ?? 0);
    });
  };
  // Two-finger (pinch) zoom and ⌘-scroll over the ruler and the lanes: timelineZoom.ts. The
  // zoom and the scroll that keeps the pointed-at time in place are one commit: the grid
  // window is rendered for the NEW scroll, then, once the new content width is laid out and
  // before anything is painted, the scroll itself and the ruler with it.
  const headRef = useRef<HTMLDivElement>(null);
  const zoomTo = useRef<number | null>(null);
  const viewportRef = useRef(viewportPx);
  viewportRef.current = viewportPx;
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (zoomTo.current === null || !el) return;
    el.scrollLeft = zoomTo.current;
    zoomTo.current = null;
    if (rulerRef.current) rulerRef.current.style.transform = `translateX(${-el.scrollLeft}px)`;
  });
  useEffect(() => {
    const scroller = scrollerRef.current, head = headRef.current;
    if (!scroller || !head) return;
    return attachTimelineZoom([head, scroller], {
      pxPerSec: () => useStore.getState().pxPerSec,
      // The ruler row does not scroll, and its left edge is the lanes' (LANE_LEFT_PX). The
      // ruler strip is a whole number of CSS px wide (lanePx), so how wide it is drawn says
      // exactly what the "UI scale" setting makes of one.
      view: () => {
        const ruler = rulerRef.current;
        const drawn = ruler ? ruler.getBoundingClientRect().width / ruler.offsetWidth : 1;
        return {
          laneLeft: ruler?.parentElement?.getBoundingClientRect().left ?? 0,
          scrollLeft: scroller.scrollLeft,
          scale: Number.isFinite(drawn) && drawn > 0 ? drawn : 1,
        };
      },
      apply: (z) => {
        const { snapshot: song, setPxPerSec } = useStore.getState();
        if (!song) return;
        const left = zoomScrollLeft(z, laneContentPx(song.session, z.px, viewportRef.current), viewportRef.current);
        zoomTo.current = left;
        flushSync(() => { setScrollLeftPx(left); setPxPerSec(z.px); });
      },
      sensitivity: () => liveFeel().zoomSensitivity,
      frame: scheduleFrame,
    });
  }, []);
  return (
    <div className="main" data-testid="v3-arrangement" data-px-per-sec={pxPerSec}>
      <div className="workspace-head" role="toolbar" aria-label="Tracks">
        <button type="button" className="btn sm" data-testid="v3-add-audio" disabled={editLocked}
          title={editLocked ? locked("add a track") : undefined}
          onClick={() => run("insert_audio_track")}>+ Audio track</button>
        <button type="button" className="btn sm" data-testid="v3-add-midi" disabled={editLocked}
          title={editLocked ? locked("add a track") : undefined}
          onClick={() => run("insert_midi_track")}>+ MIDI track</button>
        <button type="button" className="btn sm" data-testid="v3-add-drum-beat" disabled={editLocked}
          title={editLocked ? locked("add a beat")
            : "A drum track with the bundled kit: fills the loop while Loop is on, else four bars from bar 1 in an empty session or from the bar at the playhead — one undo step"}
          onClick={() => void dropDrumBeat()}>+ Drum beat</button>
        <button type="button" className="btn sm" data-testid="v3-add-chords" disabled={editLocked}
          title={editLocked ? locked("add chords")
            : "A Keys track with a four-bar chord progression (Am, F, C, G) — opens its presets; one undo step"}
          onClick={() => void dropChords()}>+ Chords</button>
        <button type="button" className="btn sm" data-testid="v3-add-midi-clip" disabled={!canAddMidi || editLocked}
          title={editLocked ? locked("add a clip") : canAddMidi ? "Add one bar at the playhead" : "Select a MIDI track first"}
          onClick={() => run("insert_midi_clip")}>+ MIDI clip</button>
        <button type="button" className="btn sm" data-testid="v3-import-audio" onClick={() => { useV3.getState().setPane("browser"); useV3.getState().setBrowserTab("files"); }}>Import audio…</button>
      </div>
      <div className="arr-head" ref={headRef}>
        <TimelineCorner />
        <div className="ruler-clip">
          <div className="ruler-scroll" ref={rulerRef} style={{ width: lanePx }}>
            <SectionStrip sections={snapshot.sections} tempo={snapshot.session.tempo} pxPerSec={pxPerSec} />
            <Ruler marks={marks} widthPx={lanePx} pxPerSec={pxPerSec} beatLabels={beatLabels} />
            {tracks.length > 0 && <StartMarker />}
            {tracks.length > 0 && <RulerMarker />}
          </div>
        </div>
      </div>
      {/* ONE contextmenu handler for the whole arrangement body: track headers, lanes and the
          empty space under the rows. A clip opens its own menu and prevents the event first,
          so this stands down for it. */}
      <div className="tracks" ref={scrollerRef} onScroll={onScroll} data-drop-target={dropNew ? "new" : undefined} onContextMenu={(e) => {
        const target = e.target as Element;
        if (e.defaultPrevented || target.closest('[data-testid="v3-clip"]')) return;
        e.preventDefault();
        // On a row (header or lane), the menu names that track and selects it, so the row
        // reads as the one Delete track acts on. The Master row and the empty space are no row.
        const trackId = target.closest('[data-testid="v3-track"]')?.getAttribute("data-track-id") ?? undefined;
        if (trackId) useStore.getState().setSelectedTrack(trackId);
        useV3.getState().setContext({ kind: "arrange", x: e.clientX, y: e.clientY, ...(trackId ? { trackId } : {}) });
      }}>
        {tracks.length === 0 && <div className="workspace-empty"><b>Start your session</b><p>Add an audio track to record, a MIDI track to write notes, drop in a drum beat or a chord progression, or import audio from the browser.</p></div>}
        <div className="rows">
          {tracks.map((t) => <TrackRow key={t.id} track={t} snapshot={snapshot} marks={marks} lanePx={lanePx} pxPerSec={pxPerSec} ghost={clipGhost} onGhost={setClipGhost} group={group} onGroup={setGroup} />)}
          {tracks.length > 0 && <Playhead />}
          <SelectionBox scrollerRef={scrollerRef} frame={scheduleFrame} />
        </div>
        <MasterRow />
      </div>
    </div>
  );
}
