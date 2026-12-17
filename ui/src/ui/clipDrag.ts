// Commit an optimistic clip drag (move / trim) to the backend, reverting the
// local preview if the command is REJECTED.
//
// On success the preview is intentionally left in place: the ensuing
// snapshot_invalidated → refresh updates the clip's props, which clears the
// preview via the [clip.start, clip.length, clip.offset] effect. On FAILURE
// there is no snapshot change, so without an explicit revert the preview would
// stay stuck showing a move/trim the backend rejected (a visual desync between
// the UI and the real edit). This helper closes that gap and is unit-testable.

export interface DragPos {
  start: number;
  length: number;
  offset: number;
}

// Matches the store's ExecFn (resolves to a CommandResult, typed loosely here).
type Exec = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

const rejected = (r: unknown): boolean => !(r as { ok?: boolean } | null)?.ok;

// CAP-CLP-017 — RIPPLE mode is a shell-level toggle (store.ripple), so it reaches the
// backend as one extra argument on the command a gesture already issues: move_clip and
// trim_clip both take {ripple:true} and carry every later clip on the same track. It is
// threaded as an explicit parameter rather than read from the store here so this helper
// stays a pure function (its unit tests call it with no store at all), and it is OMITTED
// entirely when off — the native default is false, and not sending the key keeps a
// ripple-off drag byte-identical to the command this shipped with.
//
// Cross-track move (2026-12-01): `toTrackId` names the row the clip was dropped on when
// that is not its own. It rides on the same move_clip as the time move, so the two are one
// undo step. Ripple is left out of that command: the engine refuses ripple across a track
// change, and the caller does not offer another row while ripple is on. A drag that only
// went up or down has no preview, and sends `start: origStart`.
export function commitClipDrag(
  kind: "move" | "trim-l" | "trim-r" | "stretch",
  preview: DragPos | null,
  origStart: number,
  clipId: string,
  exec: Exec,
  setPreview: (p: DragPos | null) => void,
  ripple = false,
  toTrackId?: string,
): void {
  const rippleArg = ripple ? { ripple: true } : {};
  if (kind === "stretch") {
    // Time-stretch (warp) to the dragged length instead of trimming the source.
    if (preview && preview.length > 0) {
      void exec("stretch_clip", { clipId, length: preview.length }).then((r) => {
        if (rejected(r)) setPreview(null); // rejected → revert the stretch preview
      });
    } else {
      setPreview(null);
    }
    return;
  }
  if (kind === "move" && toTrackId) {
    void exec("move_clip", { clipId, start: preview ? preview.start : origStart, trackId: toTrackId }).then((r) => {
      if (rejected(r)) setPreview(null); // refused → the clip is back where it was
    });
    return;
  }
  if (kind === "move") {
    if (preview && Math.abs(preview.start - origStart) > 1e-4) {
      void exec("move_clip", { clipId, start: preview.start, ...rippleArg }).then((r) => {
        if (rejected(r)) setPreview(null); // command rejected → snap back immediately
      });
    } else {
      setPreview(null); // negligible move → drop the preview, no command
    }
    return;
  }

  // trim-l / trim-r
  if (preview) {
    void exec("trim_clip", {
      clipId,
      start: preview.start,
      length: preview.length,
      offset: preview.offset,
      ...rippleArg,
    }).then((r) => {
      if (rejected(r)) setPreview(null); // command rejected → revert the trim preview
    });
  }
}

/** One track row's vertical extent on screen (client px), top to bottom. */
export interface RowRect {
  id: string;
  top: number;
  bottom: number;
}

/** The row under a pointer's `clientY`, or null when it is over none (the gap between two
 *  rows, above the first, below the last, or a row with no height). Pure: the caller
 *  measures the rows. A row owns its top edge and not its bottom one, so two rows that
 *  touch never both claim a pointer. */
export function rowAt(clientY: number, rows: readonly RowRect[]): string | null {
  if (!Number.isFinite(clientY)) return null;
  for (const r of rows) if (r.bottom > r.top && clientY >= r.top && clientY < r.bottom) return r.id;
  return null;
}
