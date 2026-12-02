import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lastFileDragPoint, setFileDragHover, setFileDropIntercept, setFileDropRouter, useFileDrop } from "./useFileDrop";
import { useStore } from "../store";
import type { CommandResult } from "../types";

// jsdom's File has no arrayBuffer(); the WebView's does. Read through FileReader instead.
if (typeof File.prototype.arrayBuffer !== "function") {
  File.prototype.arrayBuffer = function arrayBuffer(this: File): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(this);
    });
  };
}

// A drop is offered to the intercept (a screen that wants it for itself), then to the router
// (a shell that places it by where it landed), and only then to the legacy import (selected
// track, playhead).

function Probe({ seen }: { seen: (dragging: boolean) => void }) {
  seen(useFileDrop());
  return null;
}

/** jsdom has no DataTransfer; the hook only reads `types` and `files`. */
function dragEvent(type: string, files: File[], init: { x?: number; y?: number } = {}): DragEvent {
  const e = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
  Object.defineProperty(e, "dataTransfer", { value: { types: ["Files"], files, dropEffect: "none" } });
  Object.defineProperty(e, "clientX", { value: init.x ?? 0 });
  Object.defineProperty(e, "clientY", { value: init.y ?? 0 });
  return e;
}
const wav = () => new File([new Uint8Array([82, 73, 70, 70])], "loop.wav", { type: "audio/wav" });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe("useFileDrop: intercept, then router, then legacy", () => {
  let host: HTMLDivElement;
  let root: Root;
  let exec: ReturnType<typeof vi.fn>;
  let dragging: boolean[];
  let cleanups: (() => void)[];

  beforeEach(async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    dragging = [];
    cleanups = [];
    exec = vi.fn(async (command: string): Promise<CommandResult> => ({ ok: true, command }));
    useStore.setState({ exec: exec as never, refresh: vi.fn(async () => {}), selectedTrackId: "sel" });
    useStore.setState((s) => ({ transport: { ...s.transport, position: 2.5 } }));
    await act(async () => { root.render(React.createElement(Probe, { seen: (d) => dragging.push(d) })); });
  });
  afterEach(() => {
    for (const c of cleanups) c();
    act(() => root.unmount());
    host.remove();
  });

  it("with neither set, the legacy import runs: selected track, playhead", async () => {
    window.dispatchEvent(dragEvent("drop", [wav()]));
    await settle();
    expect(exec).toHaveBeenCalledWith("import_clip_data", { name: "loop.wav", dataBase64: "UklGRg==", trackId: "sel", start: 2.5 });
  });

  it("a router takes the drop instead of the legacy import, with the files and where they fell", async () => {
    const router = vi.fn();
    cleanups.push(setFileDropRouter(router));
    const over = document.createElement("div");
    host.appendChild(over);
    const files = [wav(), new File(["x"], "notes.txt", { type: "text/plain" })];
    over.dispatchEvent(dragEvent("drop", files, { x: 320, y: 90 }));
    await settle();
    expect(router).toHaveBeenCalledTimes(1);
    expect(router.mock.calls[0][0]).toEqual(files);              // non-audio included: the router says so itself
    expect(router.mock.calls[0][1]).toEqual({ x: 320, y: 90, target: over });
    expect(exec).not.toHaveBeenCalled();
  });

  it("an intercept wins over the router", async () => {
    const router = vi.fn();
    const intercept = vi.fn();
    cleanups.push(setFileDropRouter(router), setFileDropIntercept(intercept));
    window.dispatchEvent(dragEvent("drop", [wav()]));
    await settle();
    expect(intercept).toHaveBeenCalledTimes(1);
    expect(router).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it("clearing the intercept hands drops back to the router; clearing the router, back to legacy", async () => {
    const router = vi.fn();
    const clearRouter = setFileDropRouter(router);
    const clearIntercept = setFileDropIntercept(vi.fn());
    clearIntercept();
    window.dispatchEvent(dragEvent("drop", [wav()]));
    await settle();
    expect(router).toHaveBeenCalledTimes(1);
    clearRouter();
    window.dispatchEvent(dragEvent("drop", [wav()]));
    await settle();
    expect(router).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("a stale cleanup does not clear a newer router", async () => {
    const first = vi.fn(), second = vi.fn();
    const clearFirst = setFileDropRouter(first);
    cleanups.push(setFileDropRouter(second));
    clearFirst();
    window.dispatchEvent(dragEvent("drop", [wav()]));
    await settle();
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });

  it("an empty drop reaches nobody, and the drop always prevents the webview's navigation", async () => {
    const router = vi.fn();
    cleanups.push(setFileDropRouter(router));
    const e = dragEvent("drop", []);
    window.dispatchEvent(e);
    await settle();
    expect(e.defaultPrevented).toBe(true);
    expect(router).not.toHaveBeenCalled();
  });

  it("reports the drag's point on each dragover, and null when it leaves, drops, or an intercept owns it", async () => {
    const hover = vi.fn();
    cleanups.push(setFileDragHover(hover));
    const over = document.createElement("div");
    host.appendChild(over);
    await act(async () => { over.dispatchEvent(dragEvent("dragenter", [])); });
    over.dispatchEvent(dragEvent("dragover", [], { x: 10, y: 20 }));
    expect(hover).toHaveBeenLastCalledWith({ x: 10, y: 20, target: over });
    expect(lastFileDragPoint()).toEqual({ x: 10, y: 20, target: over });
    await act(async () => { over.dispatchEvent(dragEvent("dragleave", [])); });
    expect(hover).toHaveBeenLastCalledWith(null);
    expect(lastFileDragPoint()).toBeNull();

    over.dispatchEvent(dragEvent("dragover", [], { x: 30, y: 40 }));
    expect(lastFileDragPoint()).toEqual({ x: 30, y: 40, target: over });
    await act(async () => { over.dispatchEvent(dragEvent("drop", [])); });
    expect(hover).toHaveBeenLastCalledWith(null);

    cleanups.push(setFileDropIntercept(vi.fn()));
    over.dispatchEvent(dragEvent("dragover", [], { x: 50, y: 60 }));
    expect(hover).toHaveBeenLastCalledWith(null);
  });

  it("still says a file drag is over the window", async () => {
    await act(async () => { window.dispatchEvent(dragEvent("dragenter", [])); });
    expect(dragging.at(-1)).toBe(true);
    await act(async () => { window.dispatchEvent(dragEvent("drop", [])); });
    expect(dragging.at(-1)).toBe(false);
  });
});
