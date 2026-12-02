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
// window so App can paint a "drop to import" affordance.
//
// The import at the bottom of onDrop (selected track, playhead) is the LEGACY path: it
// runs only when no intercept and no router is registered. V3 registers a router.

const AUDIO_EXTENSIONS = [".wav", ".aif", ".aiff", ".flac", ".mp3", ".ogg"];

// A screen that wants dropped files for itself (the V3 Start page's Beat step: the beat
// must land on the Backing track at bar 1, never on the selected track at the playhead)
// registers an intercept. While one is set, a drop goes to it INSTEAD of the default
// import, non-audio files included, so the screen can say "that isn't an audio file".
export type FileDropIntercept = (files: File[]) => void;
let dropIntercept: FileDropIntercept | null = null;

/** Set (or clear with null) the drop intercept. Returns a cleanup that clears it only if
 *  it is still the one set, so two screens never clear each other's. */
export function setFileDropIntercept(handler: FileDropIntercept | null): () => void {
  dropIntercept = handler;
  return () => { if (dropIntercept === handler) dropIntercept = null; };
}

// A shell that places a drop by WHERE it was dropped (V3: the lane or header under the
// pointer, else a new track; see v3/fileDrop.ts) registers a router. Order on a drop:
// the intercept if one is set, else the router if one is set, else the legacy import below
// (the selected track at the playhead). The router gets every dropped file, non-audio
// included, so it can say so in plain words.
export interface FileDropPoint {
  /** Viewport px of the pointer. */
  x: number;
  y: number;
  /** The element under the pointer, or null when there is none. */
  target: Element | null;
}
export type FileDropRouter = (files: File[], point: FileDropPoint) => void;
let dropRouter: FileDropRouter | null = null;

/** Set (or clear with null) the drop router. Returns a cleanup that clears it only if it
 *  is still the one set. */
export function setFileDropRouter(handler: FileDropRouter | null): () => void {
  dropRouter = handler;
  return () => { if (dropRouter === handler) dropRouter = null; };
}

// Hover feedback for the router's owner: where a file drag is right now (each dragover),
// and null when it leaves the window, is dropped, or an intercept owns the drop.
export type FileDragHover = (point: FileDropPoint | null) => void;
let dragHover: FileDragHover | null = null;
let lastDragPoint: FileDropPoint | null = null;

/** Set (or clear with null) the hover listener. Returns a cleanup, as the setters above. */
export function setFileDragHover(handler: FileDragHover | null): () => void {
  dragHover = handler;
  return () => { if (dragHover === handler) dragHover = null; };
}

/** The last dragover point of the file drag in progress, null when none is. */
export function lastFileDragPoint(): FileDropPoint | null {
  return lastDragPoint;
}

function reportHover(point: FileDropPoint | null): void {
  lastDragPoint = point;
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

export function useFileDrop(): boolean {
  const [dragging, setDragging] = useState(false);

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
      reportHover(dropIntercept ? null : dropPointOf(e));
    };

    const onDragEnter = (e: DragEvent) => {
      if (!dragHasFiles(e)) return;
      e.preventDefault();
      depth += 1;
      setDragging(true);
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
      // Guard navigation even for non-audio drops; only import audio files.
      e.preventDefault();
      depth = 0;
      setDragging(false);
      reportHover(null);

      const files = e.dataTransfer?.files;
      if (!files || files.length === 0) return;

      if (dropIntercept) {
        dropIntercept(Array.from(files));
        return;
      }

      if (dropRouter) {
        dropRouter(Array.from(files), dropPointOf(e));
        return;
      }

      void (async () => {
        const store = useStore.getState();
        let imported = 0;
        for (let i = 0; i < files.length; i += 1) {
          const file = files[i];
          if (!looksLikeAudio(file)) continue; // ignore non-audio silently
          try {
            const buf = await file.arrayBuffer();
            const dataBase64 = toBase64(new Uint8Array(buf));
            await store.exec("import_clip_data", {
              name: file.name,
              dataBase64,
              trackId: useStore.getState().selectedTrackId ?? undefined,
              start: useStore.getState().transport.position,
            });
            imported += 1;
          } catch (err) {
            useStore.setState({ lastError: `drop import failed: ${String(err)}` });
          }
        }
        if (imported > 0) await useStore.getState().refresh();
      })();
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

  return dragging;
}
