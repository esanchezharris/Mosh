import { useEffect, useState } from "react";
import { useStore } from "../store";

// BRW-007 — drag-and-drop audio import for the JUCE WebView.
//
// A native juce::FileDragAndDropTarget overlay CANNOT win the OS drag hit-test
// over the embedded WKWebView NSView, so the path-based native approach was
// reverted. The working approach is bytes-over-bridge: the WKWebView DOES fire
// the HTML5 'drop' event with File objects (it only withholds the filesystem
// PATH, not the file contents). We read the dropped bytes via the File API,
// base64-encode them, and send them to the headless `import_clip_data` command,
// which decodes + validates + inserts a real (undoable) clip. The swappable
// seam is preserved: bytes go in via a MoshOps command, not native DnD.
//
// Mounted once from App. Returns whether a file drag is currently over the
// window, and whether App should paint its full-window "drop to import" veil.
//
// This hook only receives the drop. WHERE it lands is the registered router's decision
// (V3: v3/fileDrop.ts), or an intercept's. With neither registered the drop is refused
// with a plain note: it never falls back to the selected track.

const AUDIO_EXTENSIONS = [".wav", ".aif", ".aiff", ".flac", ".mp3", ".ogg"];

// A screen that wants dropped files for itself (the V3 checklist's Beat step: the beat
// must land on the Beat track at bar 1, never on the selected track at the playhead)
// registers an intercept. While one is set, a drop goes to it INSTEAD of the default
// import, non-audio files included, so the screen can say "that isn't an audio file".
// With a `zone` only drops whose target is in the zone go to it; a drop elsewhere is the
// router's, as if no intercept were set (2026-12-14: only the checklist takes the beat, a
// drop on the arrangement lands where it is dropped). `hidesVeil` keeps the window-wide
// drop veil away while the pointer is where the intercept takes the drop (its zone, or
// everywhere without one): the screen lights its own drop target there, and over the rest
// of the window the router's veil still names where the file will land.
export type FileDropIntercept = (files: File[]) => void;
export interface FileDropInterceptOptions {
  /** Takes the drop when this answers true for the element under the pointer. Omit: everywhere. */
  zone?: (target: Element | null) => boolean;
  /** The app's full-window veil stays hidden while the drag is where this intercept takes it. */
  hidesVeil?: boolean;
}
interface Intercept { handler: FileDropIntercept; opts: FileDropInterceptOptions }
let dropIntercept: Intercept | null = null;

/** Set (or clear with null) the drop intercept. Returns a cleanup that clears it only if
 *  it is still the one set, so two screens never clear each other's. */
export function setFileDropIntercept(handler: FileDropIntercept | null, opts: FileDropInterceptOptions = {}): () => void {
  const mine = handler ? { handler, opts } : null;
  dropIntercept = mine;
  return () => { if (dropIntercept === mine) dropIntercept = null; };
}

/** The intercept, when it takes a drop on `target`. */
function interceptFor(target: Element | null): Intercept | null {
  if (!dropIntercept) return null;
  return !dropIntercept.opts.zone || dropIntercept.opts.zone(target) ? dropIntercept : null;
}

// A shell that places a drop by WHERE it was dropped (V3: the lane or header under the
// pointer, else a new track; see v3/fileDrop.ts) registers a router. Order on a drop:
// the intercept if one is set, else the router if one is set, else the drop is refused
// (NO_DROP_TARGET_NOTE). The router gets every dropped file, non-audio included, so it
// can say so in plain words.
export interface FileDropPoint {
  /** Viewport px of the pointer. */
  x: number;
  y: number;
  /** The element under the pointer, or null when there is none. */
  target: Element | null;
}
export type FileDropRouter = (files: File[], point: FileDropPoint) => void;
let dropRouter: FileDropRouter | null = null;

/** Said when files are dropped and nothing is registered to place them. */
export const NO_DROP_TARGET_NOTE = "Files can't be dropped here.";

/** Set (or clear with null) the drop router. Returns a cleanup that clears it only if it
 *  is still the one set. */
export function setFileDropRouter(handler: FileDropRouter | null): () => void {
  dropRouter = handler;
  return () => { if (dropRouter === handler) dropRouter = null; };
}

// Hover feedback for the router's owner: where a file drag is right now (each dragover),
// and null when it leaves the window, is dropped, or an intercept owns the drop there.
export type FileDragHover = (point: FileDropPoint | null) => void;
let dragHover: FileDragHover | null = null;

/** Set (or clear with null) the hover listener. Returns a cleanup, as the setters above. */
export function setFileDragHover(handler: FileDragHover | null): () => void {
  dragHover = handler;
  return () => { if (dragHover === handler) dragHover = null; };
}

function reportHover(point: FileDropPoint | null): void {
  dragHover?.(point);
}

/** Where a drag event is: its coordinates and the element under them. A real drag targets
 *  that element; an event dispatched on window (tests) is resolved from its point. */
export function dropPointOf(e: { clientX: number; clientY: number; target: EventTarget | null }): FileDropPoint {
  const x = e.clientX, y = e.clientY;
  let target: Element | null = typeof Element !== "undefined" && e.target instanceof Element ? e.target : null;
  if (!target && typeof document !== "undefined" && typeof document.elementFromPoint === "function") {
    target = document.elementFromPoint(x, y);
  }
  return { x, y, target };
}

export function looksLikeAudio(file: File): boolean {
  const name = file.name.toLowerCase();
  if (AUDIO_EXTENSIONS.some((ext) => name.endsWith(ext))) return true;
  return file.type.startsWith("audio/");
}

// Robust chunked base64 encoder. Encoding a large Uint8Array via
// String.fromCharCode(...arr) spreads every byte as an argument and overflows
// the call stack on big files; chunk it so each fromCharCode call stays small.
export function toBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000; // 32 KB per chunk — well under the arg-count limit
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, i + CHUNK);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function dragHasFiles(e: DragEvent): boolean {
  const types = e.dataTransfer?.types;
  if (!types) return false;
  // DataTransfer.types is a DOMStringList/array — "Files" is present for OS file drags.
  return Array.prototype.indexOf.call(types, "Files") !== -1;
}

export interface FileDragState {
  /** A file drag is over the window. */
  dragging: boolean;
  /** …and the app's full-window veil should show (no intercept that hides it). */
  veil: boolean;
}

/** Whether the window-wide veil shows with the pointer over `target`: not where an
 *  intercept that hides it takes the drop. */
function veilAt(target: Element | null): boolean {
  return !interceptFor(target)?.opts.hidesVeil;
}

export function useFileDrop(): FileDragState {
  const [state, setState] = useState<FileDragState>({ dragging: false, veil: false });
  const setDragging = (on: boolean, target: Element | null = null) => {
    const next = on ? { dragging: true, veil: veilAt(target) } : { dragging: false, veil: false };
    setState((prev) => (prev.dragging === next.dragging && prev.veil === next.veil ? prev : next));
  };

  useEffect(() => {
    // Depth counter so nested dragenter/dragleave over children don't flicker
    // the overlay off while the drag is still inside the window.
    let depth = 0;

    const onDragOver = (e: DragEvent) => {
      if (!dragHasFiles(e)) return;
      // REQUIRED: stops the WKWebView from navigating to the dropped file:///
      // URL, and is what enables the subsequent 'drop' event to fire.
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      const point = dropPointOf(e);
      reportHover(interceptFor(point.target) ? null : point);
      setDragging(true, point.target);   // the veil follows the pointer in and out of a zone
    };

    const onDragEnter = (e: DragEvent) => {
      if (!dragHasFiles(e)) return;
      e.preventDefault();
      depth += 1;
      setDragging(true, dropPointOf(e).target);
    };

    const onDragLeave = (e: DragEvent) => {
      if (!dragHasFiles(e)) return;
      depth -= 1;
      if (depth <= 0) {
        depth = 0;
        setDragging(false);
        reportHover(null);
      }
    };

    const onDrop = (e: DragEvent) => {
      // Guard navigation for every drop, whatever was dropped.
      e.preventDefault();
      depth = 0;
      setDragging(false);
      reportHover(null);

      const files = e.dataTransfer?.files;
      if (!files || files.length === 0) return;

      const point = dropPointOf(e);
      const intercept = interceptFor(point.target);
      if (intercept) {
        intercept.handler(Array.from(files));
        return;
      }

      if (dropRouter) {
        dropRouter(Array.from(files), point);
        return;
      }

      // Nothing is registered to place the files: say so. Never the selected track.
      useStore.getState().setLastError(NO_DROP_TARGET_NOTE);
    };

    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  return state;
}
