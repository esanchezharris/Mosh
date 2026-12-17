import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Arrangement } from "./Arrangement";
import { ContextMenu, MENU_EDGE_PX, clampMenu } from "./ContextMenu";
import { useV3 } from "./shellState";
import { useStore } from "../store";
import { escapeStackDepth } from "../hooks/escapeStack";
import { suppressNativeContextMenu, useNativeContextMenuGuard } from "../hooks/useNativeContextMenuGuard";
import type { CommandResult, Snapshot } from "../types";

vi.mock("../bridge", async (original) => ({ ...await original<typeof import("../bridge")>(), onEvent: vi.fn(() => () => {}) }));

const snapshot: Snapshot = {
  schemaVersion: 1,
  session: { key: { tonic: "A", mode: "minor" }, tempo: 120, timeSigNumerator: 4, timeSigDenominator: 4, sampleRate: 48000, length: 4, editFile: "ctx.mosh", countInBars: 0 },
  tracks: [{ id: "keys", index: 0, name: "Keys", type: "audio", clips: [{ id: "melody", name: "Melody", type: "midi", start: 0, offset: 0, length: 4, hasRenderLayer: false, notes: [] }] },
    { id: "audio", index: 1, name: "Audio", type: "audio", clips: [] }],
  transport: { playing: false, recording: false, looping: false, position: 0, loopStart: 0, loopEnd: 4 },
};

describe("clampMenu", () => {
  it("leaves a menu that fits where it was asked for", () => {
    expect(clampMenu(100, 80, 160, 120, 1440, 900)).toEqual({ x: 100, y: 80 });
  });
  it("pulls a menu back from the right and bottom edges, keeping the edge gap", () => {
    expect(clampMenu(1400, 880, 160, 120, 1440, 900)).toEqual({ x: 1440 - 160 - MENU_EDGE_PX, y: 900 - 120 - MENU_EDGE_PX });
  });
  it("never goes past the top-left, even when the menu is larger than the window", () => {
    expect(clampMenu(-20, -5, 160, 120, 1440, 900)).toEqual({ x: MENU_EDGE_PX, y: MENU_EDGE_PX });
    expect(clampMenu(50, 50, 400, 300, 200, 100)).toEqual({ x: MENU_EDGE_PX, y: MENU_EDGE_PX });
  });
});

describe("V3 context menu", () => {
  let host: HTMLDivElement;
  let root: Root;
  const original = useStore.getState();
  const shell = useV3.getState();
  const exec = vi.fn(async (command: string, _args?: Record<string, unknown>): Promise<CommandResult> => ({ ok: true, command, data: { trackId: "new" } }));
  const q = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector);
  const menu = () => q<HTMLDivElement>('[data-testid="v3-context"]');
  const rightClick = (el: Element, init: MouseEventInit = {}) => {
    const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 50, ...init });
    act(() => { el.dispatchEvent(e); });
    return e;
  };
  const App = () => React.createElement(React.Fragment, null,
    React.createElement(Arrangement, { snapshot }), React.createElement(ContextMenu));

  beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    exec.mockClear();
    useStore.setState({ snapshot, view: "arrange", selection: new Set(), selectedTrackId: "keys", agentBusy: false, exec, refresh: vi.fn(async () => {}), ensurePeaks: vi.fn() });
    useV3.setState({ context: null });
    act(() => root.render(React.createElement(App)));
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); useStore.setState(original); useV3.setState(shell); });

  it("a right-click on a lane opens the arrange menu for that row: the two add-track items, then a red Delete track", () => {
    const e = rightClick(q('[data-track-id="audio"] .lane')!);
    expect(e.defaultPrevented).toBe(true);
    expect(useV3.getState().context).toEqual({ kind: "arrange", x: 40, y: 50, trackId: "audio" });
    expect(menu()?.getAttribute("data-kind")).toBe("arrange");
    expect([...menu()!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Add audio track", "Add MIDI track", "Delete track"]);
    const del = q<HTMLButtonElement>('[data-testid="v3-context-delete-track"]')!;
    expect(del.classList.contains("danger")).toBe(true);
    expect(del.disabled).toBe(false);
    expect(useStore.getState().selectedTrackId).toBe("audio");   // the row reads as the one targeted
  });

  it("the empty space under the rows and the Master row offer no Delete track", () => {
    rightClick(q(".tracks")!);
    expect(useV3.getState().context).toEqual({ kind: "arrange", x: 40, y: 50 });
    expect(q('[data-testid="v3-context-delete-track"]')).toBeNull();
    act(() => useV3.getState().setContext(null));
    const master = q('[data-testid="v3-master-row"]') ?? q(".master-row");
    expect(master).not.toBeNull();
    rightClick(master!);
    expect(useV3.getState().context).toMatchObject({ kind: "arrange" });
    expect((useV3.getState().context as { trackId?: string }).trackId).toBeUndefined();
    expect(q('[data-testid="v3-context-delete-track"]')).toBeNull();
  });

  it("Delete track sends remove_track for that row once, closes, and clears a selection of it", async () => {
    rightClick(q('[data-track-id="audio"] .hd')!);
    await act(async () => { q<HTMLButtonElement>('[data-testid="v3-context-delete-track"]')!.click(); });
    expect(exec.mock.calls).toEqual([["remove_track", { trackId: "audio" }]]);
    expect(menu()).toBeNull();
    expect(useStore.getState().selectedTrackId).toBeNull();
  });

  it("Delete track waits while Moshi works, while another person holds the track, and while recording", () => {
    const open = () => { act(() => useV3.getState().setContext(null)); rightClick(q('[data-track-id="audio"] .hd')!); return q<HTMLButtonElement>('[data-testid="v3-context-delete-track"]')!; };
    act(() => useStore.setState({ agentBusy: true }));
    let del = open();
    expect(del.disabled).toBe(true);
    expect(del.title).toContain("Moshi is working");
    act(() => del.click());
    expect(exec).not.toHaveBeenCalled();

    act(() => useStore.setState({
      agentBusy: false,
      snapshot: { ...snapshot, tracks: snapshot.tracks.map((t) => (t.id === "audio" ? { ...t, logicalId: "L-audio" } : t)) },
      locksByLogicalId: { "L-audio": "peer-b" },
      mp: { ...useStore.getState().mp, selfPeer: "peer-a" },
    }));
    del = open();
    expect(del.disabled).toBe(true);
    expect(del.title).toContain("Someone else");

    act(() => useStore.setState({ locksByLogicalId: {}, transport: { ...snapshot.transport, recording: true } }));
    del = open();
    expect(del.disabled).toBe(true);
    expect(del.title).toBe("Stop recording first");
    act(() => del.click());
    expect(exec).not.toHaveBeenCalled();
  });

  it("a right-click on a track header and on the empty space under the rows open it too", () => {
    rightClick(q('[data-track-id="keys"] .hd')!);
    expect(useV3.getState().context).toMatchObject({ kind: "arrange" });
    expect(menu()?.getAttribute("data-kind")).toBe("arrange");
    act(() => useV3.getState().setContext(null));
    expect(menu()).toBeNull();
    rightClick(q(".tracks")!);
    expect(useV3.getState().context).toMatchObject({ kind: "arrange" });
    expect(menu()?.getAttribute("data-kind")).toBe("arrange");
  });

  it("a right-click on a clip still opens the clip menu, not the arrange menu", () => {
    const e = rightClick(q('[data-clip-id="melody"]')!);
    expect(e.defaultPrevented).toBe(true);
    expect(useV3.getState().context).toMatchObject({ kind: "clip", clipId: "melody", trackId: "keys" });
    expect(menu()?.getAttribute("data-kind")).toBe("clip");
    expect(q('[data-testid="v3-context-delete"]')).not.toBeNull();
    expect(q('[data-testid="v3-context-add-audio"]')).toBeNull();
  });

  it("Add audio track runs the same action as the + Audio track button and closes the menu", async () => {
    rightClick(q(".tracks")!);
    await act(async () => { q<HTMLButtonElement>('[data-testid="v3-context-add-audio"]')!.click(); });
    expect(exec.mock.calls).toEqual([["create_track", { name: "Audio" }]]);
    expect(menu()).toBeNull();
  });

  it("Add MIDI track runs the MIDI track action", async () => {
    rightClick(q(".tracks")!);
    await act(async () => { q<HTMLButtonElement>('[data-testid="v3-context-add-midi"]')!.click(); });
    expect(exec.mock.calls.map((c) => c[0])).toEqual(["create_track", "add_midi_clip"]);
    expect(exec.mock.calls[1]?.[1]).toMatchObject({ trackId: "new" });
    expect(menu()).toBeNull();
  });

  it("the add items wait while Moshi holds an undo step", () => {
    act(() => useStore.setState({ agentBusy: true }));
    rightClick(q(".tracks")!);
    const add = q<HTMLButtonElement>('[data-testid="v3-context-add-audio"]')!;
    expect(add.disabled).toBe(true);
    expect(q<HTMLButtonElement>('[data-testid="v3-context-add-midi"]')!.disabled).toBe(true);
    act(() => add.click());
    expect(exec).not.toHaveBeenCalled();
  });

  it("Escape closes the menu through the shared Escape stack, and only while it is open", () => {
    const depth = escapeStackDepth();
    rightClick(q(".tracks")!);
    expect(escapeStackDepth()).toBe(depth + 1);
    const key = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { window.dispatchEvent(key); });
    expect(key.defaultPrevented).toBe(true);
    expect(menu()).toBeNull();
    expect(escapeStackDepth()).toBe(depth);
  });

  it("a pointer press outside closes it; a press inside does not", () => {
    rightClick(q(".tracks")!);
    act(() => { menu()!.querySelector("button")!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
    expect(menu()).not.toBeNull();
    // A clip stops pointerdown from bubbling; the menu listens in capture, so it still closes.
    act(() => { q('[data-clip-id="melody"]')!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 2 })); });
    expect(menu()).toBeNull();
  });

  it("is drawn inside the window when asked for at the bottom-right corner", () => {
    const w = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(160);
    const h = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(70);
    try {
      rightClick(q(".tracks")!, { clientX: window.innerWidth - 2, clientY: window.innerHeight - 2 });
      expect(menu()!.style.left).toBe(`${window.innerWidth - 160 - MENU_EDGE_PX}px`);
      expect(menu()!.style.top).toBe(`${window.innerHeight - 70 - MENU_EDGE_PX}px`);
    } finally { w.mockRestore(); h.mockRestore(); }
  });

  it("a plugin row's menu moves and removes on its track; Escape closes it without a command", () => {
    const open = () => act(() => useV3.getState().setContext({ kind: "plugin", x: 1, y: 2, chain: { kind: "track", trackId: "keys" }, index: 3, nextIndex: 5 }));
    open();
    expect(menu()!.getAttribute("data-kind")).toBe("plugin");
    expect(q<HTMLButtonElement>('[data-testid="v3-context-plugin-up"]')!.disabled).toBe(true);
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(menu()).toBeNull();
    expect(exec).not.toHaveBeenCalled();

    open();
    act(() => q('[data-testid="v3-context-plugin-down"]')!.click());
    expect(exec.mock.calls).toEqual([["reorder_plugin", { trackId: "keys", index: 3, toIndex: 5 }]]);
    expect(menu()).toBeNull();
    open();
    act(() => q('[data-testid="v3-context-plugin-remove"]')!.click());
    expect(exec.mock.calls[1]).toEqual(["remove_plugin", { trackId: "keys", index: 3 }]);
  });

  it("a plugin row on the master chain sends the master commands (no track id)", () => {
    const openMaster = () => act(() => useV3.getState().setContext({ kind: "plugin", x: 1, y: 2, chain: { kind: "master" }, index: 1, prevIndex: 0 }));
    openMaster();
    expect(menu()!.getAttribute("data-kind")).toBe("plugin");
    expect(q<HTMLButtonElement>('[data-testid="v3-context-plugin-down"]')!.disabled).toBe(true);
    exec.mockClear();
    act(() => q('[data-testid="v3-context-plugin-up"]')!.click());
    expect(menu()).toBeNull();
    openMaster();
    act(() => q('[data-testid="v3-context-plugin-remove"]')!.click());
    expect(exec.mock.calls).toEqual([
      ["reorder_master_plugin", { index: 1, toIndex: 0 }],
      ["remove_master_plugin", { index: 1 }],
    ]);
  });
});

describe("native context menu guard", () => {
  let host: HTMLDivElement;
  const Guard = () => { useNativeContextMenuGuard(); return null; };
  const fire = (el: Element) => {
    const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    el.dispatchEvent(e);
    return e;
  };
  beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div"); document.body.append(host);
    host.innerHTML = '<div id="plain"><button id="btn">b</button><input id="range" type="range"><select id="sel"></select></div>'
      + '<input id="text" type="text"><textarea id="area"></textarea><div id="ce" contenteditable="true"></div>';
  });
  afterEach(() => { host.remove(); });

  it("does nothing until it is mounted, and nothing after it unmounts", () => {
    expect(fire(host.querySelector("#plain")!).defaultPrevented).toBe(false);
    const mount = document.createElement("div"); document.body.append(mount);
    const r = createRoot(mount);
    act(() => r.render(React.createElement(Guard)));
    expect(fire(host.querySelector("#plain")!).defaultPrevented).toBe(true);
    act(() => r.unmount()); mount.remove();
    expect(fire(host.querySelector("#plain")!).defaultPrevented).toBe(false);
  });

  it("suppresses the webview menu on the page, buttons, sliders and selects", () => {
    window.addEventListener("contextmenu", suppressNativeContextMenu);
    try {
      for (const id of ["plain", "btn", "range", "sel"]) expect(fire(host.querySelector(`#${id}`)!).defaultPrevented, id).toBe(true);
      expect(fire(document.body).defaultPrevented).toBe(true);
    } finally { window.removeEventListener("contextmenu", suppressNativeContextMenu); }
  });

  it("leaves the system menu (cut / copy / paste) on fields you type into", () => {
    window.addEventListener("contextmenu", suppressNativeContextMenu);
    try {
      for (const id of ["text", "area", "ce"]) expect(fire(host.querySelector(`#${id}`)!).defaultPrevented, id).toBe(false);
    } finally { window.removeEventListener("contextmenu", suppressNativeContextMenu); }
  });
});
