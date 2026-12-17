import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_DROP_TARGET_NOTE, setFileDragHover, setFileDropIntercept, setFileDropRouter, useFileDrop, type FileDragState } from "./useFileDrop";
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
// (a shell that places it by where it landed). With neither registered it is refused with a
// plain note: it never lands on the selected track.

function Probe({ seen }: { seen: (state: FileDragState) => void }) {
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

describe("useFileDrop: intercept, then router, else refused", () => {
  let host: HTMLDivElement;
  let root: Root;
  let exec: ReturnType<typeof vi.fn>;
  let dragging: boolean[];
  let veils: boolean[];
  let cleanups: (() => void)[];

  beforeEach(async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    dragging = [];
    veils = [];
    cleanups = [];
    exec = vi.fn(async (command: string): Promise<CommandResult> => ({ ok: true, command }));
    useStore.setState({ exec: exec as never, refresh: vi.fn(async () => {}), selectedTrackId: "sel", lastError: null });
    useStore.setState((s) => ({ transport: { ...s.transport, position: 2.5 } }));
    await act(async () => { root.render(React.createElement(Probe, { seen: (d) => { dragging.push(d.dragging); veils.push(d.veil); } })); });
  });
  afterEach(() => {
    for (const c of cleanups) c();
    act(() => root.unmount());
    host.remove();
  });

  it("with neither set, the drop is refused with a plain note and nothing is imported", async () => {
    const e = dragEvent("drop", [wav()]);
    window.dispatchEvent(e);
    await settle();
    expect(e.defaultPrevented).toBe(true);
    expect(exec).not.toHaveBeenCalled();                 // a track IS selected: it is not used
    expect(useStore.getState().lastError).toBe(NO_DROP_TARGET_NOTE);
  });

  it("a router takes the drop, with the files and where they fell", async () => {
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

  it("clearing the intercept hands drops back to the router; clearing the router, drops are refused", async () => {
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
    expect(exec).not.toHaveBeenCalled();
    expect(useStore.getState().lastError).toBe(NO_DROP_TARGET_NOTE);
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
    await act(async () => { over.dispatchEvent(dragEvent("dragleave", [])); });
    expect(hover).toHaveBeenLastCalledWith(null);

    over.dispatchEvent(dragEvent("dragover", [], { x: 30, y: 40 }));
    expect(hover).toHaveBeenLastCalledWith({ x: 30, y: 40, target: over });
    await act(async () => { over.dispatchEvent(dragEvent("drop", [])); });
    expect(hover).toHaveBeenLastCalledWith(null);

    cleanups.push(setFileDropIntercept(vi.fn()));
    over.dispatchEvent(dragEvent("dragover", [], { x: 50, y: 60 }));
    expect(hover).toHaveBeenLastCalledWith(null);
  });

  it("a zoned intercept takes drops in its zone; elsewhere the router places them and the hover is reported", async () => {
    const router = vi.fn();
    const intercept = vi.fn();
    const hover = vi.fn();
    const card = document.createElement("aside");
    card.dataset.zone = "checklist";
    const inside = document.createElement("div");
    card.appendChild(inside);
    const lane = document.createElement("div");
    host.append(card, lane);
    cleanups.push(setFileDropRouter(router), setFileDragHover(hover),
      setFileDropIntercept(intercept, { zone: (t) => !!t?.closest('[data-zone="checklist"]'), hidesVeil: true }));

    inside.dispatchEvent(dragEvent("dragover", [], { x: 5, y: 5 }));
    expect(hover).toHaveBeenLastCalledWith(null);                       // the card owns it: no lane outline
    lane.dispatchEvent(dragEvent("dragover", [], { x: 300, y: 80 }));
    expect(hover).toHaveBeenLastCalledWith({ x: 300, y: 80, target: lane });

    inside.dispatchEvent(dragEvent("drop", [wav()], { x: 5, y: 5 }));
    await settle();
    expect(intercept).toHaveBeenCalledTimes(1);
    expect(router).not.toHaveBeenCalled();

    lane.dispatchEvent(dragEvent("drop", [wav()], { x: 300, y: 80 }));
    await settle();
    expect(intercept).toHaveBeenCalledTimes(1);
    expect(router).toHaveBeenCalledTimes(1);
    expect(router.mock.calls[0][1]).toEqual({ x: 300, y: 80, target: lane });
  });

  it("the veil shows for a file drag unless the intercept hides it", async () => {
    await act(async () => { window.dispatchEvent(dragEvent("dragenter", [])); });
    expect([dragging.at(-1), veils.at(-1)]).toEqual([true, true]);
    await act(async () => { window.dispatchEvent(dragEvent("drop", [])); });
    expect([dragging.at(-1), veils.at(-1)]).toEqual([false, false]);

    const clear = setFileDropIntercept(vi.fn(), { hidesVeil: true });
    await act(async () => { window.dispatchEvent(dragEvent("dragenter", [])); });
    expect([dragging.at(-1), veils.at(-1)]).toEqual([true, false]);
    await act(async () => { window.dispatchEvent(dragEvent("drop", [])); });
    clear();
    // an intercept that does not hide it keeps the veil
    cleanups.push(setFileDropIntercept(vi.fn()));
    await act(async () => { window.dispatchEvent(dragEvent("dragenter", [])); });
    expect([dragging.at(-1), veils.at(-1)]).toEqual([true, true]);
    await act(async () => { window.dispatchEvent(dragEvent("drop", [])); });
  });

  it("a zoned intercept hides the veil only while the drag is over its zone", async () => {
    const card = document.createElement("aside");
    card.dataset.zone = "checklist";
    const inside = document.createElement("div");
    card.appendChild(inside);
    const lane = document.createElement("div");
    host.append(card, lane);
    cleanups.push(setFileDropRouter(vi.fn()),
      setFileDropIntercept(vi.fn(), { zone: (t) => !!t?.closest('[data-zone="checklist"]'), hidesVeil: true }));
    // in over the arrangement: the router places the file, so its veil names where
    await act(async () => { lane.dispatchEvent(dragEvent("dragenter", [], { x: 300, y: 80 })); });
    expect([dragging.at(-1), veils.at(-1)]).toEqual([true, true]);
    // over the checklist: the card lights instead, no veil
    await act(async () => { inside.dispatchEvent(dragEvent("dragover", [], { x: 5, y: 5 })); });
    expect([dragging.at(-1), veils.at(-1)]).toEqual([true, false]);
    // and back out over a lane: the veil again
    await act(async () => { lane.dispatchEvent(dragEvent("dragover", [], { x: 300, y: 80 })); });
    expect([dragging.at(-1), veils.at(-1)]).toEqual([true, true]);
    await act(async () => { lane.dispatchEvent(dragEvent("drop", [], { x: 300, y: 80 })); });
    expect([dragging.at(-1), veils.at(-1)]).toEqual([false, false]);
  });

  it("still says a file drag is over the window", async () => {
    await act(async () => { window.dispatchEvent(dragEvent("dragenter", [])); });
    expect(dragging.at(-1)).toBe(true);
    await act(async () => { window.dispatchEvent(dragEvent("drop", [])); });
    expect(dragging.at(-1)).toBe(false);
  });
});
