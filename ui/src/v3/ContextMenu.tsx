import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { pickFiles, pickSaveFile } from "../bridge";
import { pushEscapeHandler } from "../hooks/escapeStack";
import { duplicateClips, removeClips } from "../clipGroup";
import { runAction, type RunActionOptions } from "../menuActions";
import { useStore } from "../store";
import { isTrackLockedByOther } from "../multiplayer/sync";
import { useAgentTaskLive } from "./agentTask";
import { chainCommands } from "./pluginChain";
import { useV3, type V3ContextMenu } from "./shellState";

/** Gap kept between the menu and the window edge. */
export const MENU_EDGE_PX = 6;

/** Where a `width` x `height` menu asked for at (x, y) is drawn so all of it stays inside a
 *  `viewW` x `viewH` window: pushed back from the right and bottom edges, never past the
 *  top-left. Pure; the menu measures itself and calls this before the first paint. */
export function clampMenu(x: number, y: number, width: number, height: number, viewW: number, viewH: number, edge = MENU_EDGE_PX): { x: number; y: number } {
  const fit = (at: number, size: number, view: number) => Math.max(edge, Math.min(at, view - size - edge));
  return { x: fit(x, width, viewW), y: fit(y, height, viewH) };
}

type ClipMenu = Extract<V3ContextMenu, { kind: "clip" }>;
type ArrangeMenu = Extract<V3ContextMenu, { kind: "arrange" }>;
type PluginMenu = Extract<V3ContextMenu, { kind: "plugin" }>;

// The V3 context menu: one component, one open menu at a time (useV3.context), branching on
// its kind. It closes on Escape (the shared Escape stack, so it is the topmost thing Escape
// closes), on a pointer press anywhere outside it, when the pointer leaves it, and after any
// item runs. No item may use window.confirm / window.prompt: JUCE's macOS WKWebView
// delegate implements neither (confirm answers false, prompt null), so a dialog-gated item does
// nothing in the packaged app. Delete (a clip) and Delete track are each one undo step, so ⌘Z
// is their safety net and neither asks to confirm; there is no track Rename here until V3 has
// an inline field for it.
export function ContextMenu() {
  const ctx = useV3((s) => s.context);
  const setContext = useV3((s) => s.setContext);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const open = ctx !== null;

  useEffect(() => {
    if (!open) return;
    const close = () => useV3.getState().setContext(null);
    const disposeEscape = pushEscapeHandler(close);
    // Capture phase: a press on something that stops propagation (a clip does) still closes.
    const onDown = (e: Event) => {
      if (e.target instanceof Node && ref.current?.contains(e.target)) return;
      close();
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => { disposeEscape(); window.removeEventListener("pointerdown", onDown, true); };
  }, [open, ctx]);

  // Keep the whole menu on screen. Measured with offsetWidth / offsetHeight (layout size),
  // which the opening scale transition does not shrink.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !ctx) { setPos(null); return; }
    const next = clampMenu(ctx.x, ctx.y, el.offsetWidth, el.offsetHeight, window.innerWidth, window.innerHeight);
    setPos((cur) => (cur && cur.x === next.x && cur.y === next.y ? cur : next));
  }, [ctx]);

  if (!ctx || !open) return null;
  const close = () => setContext(null);
  // x / y are viewport px; the menu is positioned inside the shell, so take off the shell's
  // own origin (0,0 in the app, but not assumed).
  const origin = ref.current?.offsetParent?.getBoundingClientRect();
  const at = pos ?? { x: ctx.x, y: ctx.y };

  return (
    <div ref={ref} className="ctx-menu open" role="menu" data-testid="v3-context" data-kind={ctx.kind}
      style={{ top: at.y - (origin?.top ?? 0), left: at.x - (origin?.left ?? 0) }} onMouseLeave={close}
      onContextMenu={(e) => e.preventDefault()}>
      {ctx.kind === "clip" ? <ClipItems ctx={ctx} close={close} />
        : ctx.kind === "plugin" ? <PluginItems ctx={ctx} close={close} />
        : <ArrangeItems ctx={ctx} close={close} />}
    </div>
  );
}

function ClipItems({ ctx, close }: { ctx: ClipMenu; close: () => void }) {
  const exec = useStore((s) => s.exec);
  const frozen = useStore((s) => s.snapshot?.tracks.find((t) => t.id === ctx.trackId)?.frozen === true);
  // Duplicate and Delete act on the whole selection when the clip is part of one (a
  // right-click on a selected clip keeps it); everything else here is this clip or its track.
  const selection = useStore((s) => s.selection);
  const ids = selection.has(ctx.clipId) ? [...selection] : [ctx.clipId];
  const many = ids.length > 1 ? ` ${ids.length} clips` : "";
  // Freeze and Bounce go through the shared menu actions (the Edit-menu path): they refresh after
  // the engine answers, surface a refusal through lastError, freeze_track toggles to unfreeze on a
  // frozen track, and bounce_track always carries a mode (engine and mock refuse one without).
  const action = (id: "freeze_track" | "bounce_track", opts: RunActionOptions) => {
    void runAction(id, { store: useStore.getState(), pickFiles, pickSaveFile }, opts);
    close();
  };
  return (
    <>
      {ctx.time !== undefined && (
        <button type="button" className="mi" data-testid="v3-context-split"
          onClick={() => { void exec("split_clip", { clipId: ctx.clipId, time: ctx.time }); close(); }}>
          <span>Split here</span>
        </button>
      )}
      <button type="button" className="mi" data-testid="v3-context-duplicate"
        onClick={() => { void duplicateClips(useStore.getState(), ids); close(); }}>
        <span>Duplicate{many}</span><kbd>⌘D</kbd>
      </button>
      <button type="button" className="mi" data-testid="v3-context-freeze"
        onClick={() => action("freeze_track", { trackId: ctx.trackId })}>
        <span>{frozen ? "Unfreeze" : "Freeze"}</span>
      </button>
      <button type="button" className="mi" data-testid="v3-context-bounce"
        onClick={() => action("bounce_track", { trackId: ctx.trackId, mode: "newTrack" })}>
        <span>Bounce to new track</span>
      </button>
      <div className="sep" />
      <button type="button" className="mi danger" data-testid="v3-context-delete"
        onClick={() => { void removeClips(useStore.getState(), ids); if (many) useStore.getState().clearSelection(); close(); }}>
        <span>Delete{many}</span><kbd>⌫</kbd>
      </button>
    </>
  );
}

/** The arrangement's own menu: a right-click on a track header, a lane outside its clips, or
 *  the empty space under the rows. The same two actions as the "+ Audio track" / "+ MIDI
 *  track" buttons above the tracks, with the same wait while Moshi holds an undo step. On a
 *  row it also offers a red Delete track: remove_track, one undo step, no confirm. It deletes
 *  that row only, never the vocal lane it is paired with (the loop disengages and ⌘Z
 *  re-engages it). It waits while Moshi works, while another person holds the track, and
 *  while recording (the engine refuses a delete of the track being recorded onto too). */
function ArrangeItems({ ctx, close }: { ctx: ArrangeMenu; close: () => void }) {
  const taskLive = useAgentTaskLive();
  const agentBusy = useStore((s) => s.agentBusy);
  const track = useStore((s) => (ctx.trackId ? s.snapshot?.tracks.find((t) => t.id === ctx.trackId) : undefined));
  const lockedByOther = useStore((s) => isTrackLockedByOther(track, s.locksByLogicalId, s.mp.selfPeer));
  const recording = useStore((s) => s.transport.recording);
  const editLocked = taskLive || agentBusy;
  const add = (id: "insert_audio_track" | "insert_midi_track") => {
    void runAction(id, { store: useStore.getState(), pickFiles, pickSaveFile });
    close();
  };
  const wait = editLocked ? "Moshi is working — add a track when it finishes" : undefined;
  const deleteWhy = editLocked ? "Moshi is working — delete the track when it finishes"
    : lockedByOther ? "Someone else is working on this track"
    : recording ? "Stop recording first"
    : undefined;
  const deleteTrack = () => {
    const trackId = track?.id;
    close();
    if (!trackId) return;
    void useStore.getState().exec("remove_track", { trackId }).then((r) => {
      if (r?.ok && useStore.getState().selectedTrackId === trackId) useStore.setState({ selectedTrackId: null });
    });
  };
  return (
    <>
      <button type="button" className="mi" role="menuitem" data-testid="v3-context-add-audio"
        disabled={editLocked} title={wait} onClick={() => add("insert_audio_track")}>
        <span>Add audio track</span>
      </button>
      <button type="button" className="mi" role="menuitem" data-testid="v3-context-add-midi"
        disabled={editLocked} title={wait} onClick={() => add("insert_midi_track")}>
        <span>Add MIDI track</span>
      </button>
      {track && (
        <>
          <div className="sep" />
          <button type="button" className="mi danger" role="menuitem" data-testid="v3-context-delete-track"
            disabled={deleteWhy !== undefined} title={deleteWhy} onClick={deleteTrack}>
            <span>Delete track</span>
          </button>
        </>
      )}
    </>
  );
}

/** A plugin row's menu, opened from the row's header in the inspector. Move up / Move down
 *  are the header's Alt+Up / Alt+Down (one reorder_plugin to the visible neighbour's chain
 *  index) and are disabled at the ends of the chain; Remove is one undo step. A track the
 *  engine will not edit (frozen) answers through lastError, as the drag does. */
function PluginItems({ ctx, close }: { ctx: PluginMenu; close: () => void }) {
  const exec = useStore((s) => s.exec);
  // A track's rack or the master bus: the same three items, each chain's own commands.
  const cmds = chainCommands(ctx.chain);
  const move = (toIndex: number | undefined) => {
    if (toIndex !== undefined) void exec(...cmds.reorder(ctx.index, toIndex));
    close();
  };
  return (
    <>
      <button type="button" className="mi" role="menuitem" data-testid="v3-context-plugin-up"
        disabled={ctx.prevIndex === undefined} onClick={() => move(ctx.prevIndex)}>
        <span>Move up</span><kbd>⌥↑</kbd>
      </button>
      <button type="button" className="mi" role="menuitem" data-testid="v3-context-plugin-down"
        disabled={ctx.nextIndex === undefined} onClick={() => move(ctx.nextIndex)}>
        <span>Move down</span><kbd>⌥↓</kbd>
      </button>
      <div className="sep" />
      <button type="button" className="mi danger" role="menuitem" data-testid="v3-context-plugin-remove"
        onClick={() => { void exec(...cmds.remove(ctx.index)); close(); }}>
        <span>Remove</span>
      </button>
    </>
  );
}
