import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useKeyboardShortcuts } from "./useKeyboardShortcuts";
import { useStore } from "../store";
import { nativeMenuPresent } from "../bridge";
import type { CommandResult } from "../types";
import { useSettings } from "../settings/store";
import { useLive } from "../liveState";
import { useV3 } from "../v3/shellState";
import { endKeyRebindRecording, keyRebindRecording } from "../interaction/textEntry";
import { SettingsPanel } from "../settings/SettingsPanel";

const bridgeMock = vi.hoisted(() => ({
  eventHandlers: new Map<string, (raw: unknown) => void>(),
}));

vi.mock("../bridge", async () => {
  const actual = await vi.importActual<typeof import("../bridge")>("../bridge");
  return {
    ...actual,
    onEvent: vi.fn((type: string, cb: (raw: unknown) => void) => {
      bridgeMock.eventHandlers.set(type, cb);
      return () => bridgeMock.eventHandlers.delete(type);
    }),
    nativeMenuPresent: vi.fn(() => false),
    pickFiles: vi.fn(async () => ({ ok: true, files: ["/picked/open.mosh"] })),
    pickSaveFile: vi.fn(async () => ({ ok: true, file: "/picked/save.mosh" })),
  };
});

function Harness() {
  useKeyboardShortcuts();
  return React.createElement("div", { "data-testid": "harness" });
}

describe("useKeyboardShortcuts", () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalExec = useStore.getState().exec;
  const execCalls: { command: string; args?: Record<string, unknown> }[] = [];

  beforeEach(() => {
    // These tests pin MOSH-bundle behavior; the live shell's default bundle
    // would otherwise change every gesture/feel result.
    useSettings.setState({ values: { gestureTable: "mosh", keymap: "mosh" }, keyOverrides: {} });
    useV3.setState({ settingsOpen: false });
    useLive.setState({ settingsOpen: false });
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    execCalls.length = 0;
    bridgeMock.eventHandlers.clear();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    useStore.setState({
      exec: vi.fn(async (command: string, args?: Record<string, unknown>): Promise<CommandResult> => {
        execCalls.push({ command, args });
        if (command === "arm_track")
          return { ok: true, command, data: { applied: true, armed: true } };
        if (command === "set_transport" && args?.action === "record")
          return { ok: true, command, data: { recording: true } };
        return { ok: true, command };
      }),
    });
  });

  afterEach(() => {
    useSettings.setState({ values: {}, keyOverrides: {} });
    useV3.setState({ settingsOpen: false });
    useLive.setState({ settingsOpen: false });
    act(() => root.unmount());
    host.remove();
    while (keyRebindRecording()) endKeyRebindRecording();
    useStore.setState({
      exec: originalExec,
      selection: new Set<string>(),
      editingClipId: null,
      automationTrackId: null,
      snapshot: null,
      clipboard: null,
      selectedTrackId: null,
      masterSelected: false,
      lastError: null,
    });
    vi.restoreAllMocks();
  });

  it("dispatches Space to the transport from the app-level shortcut hook", async () => {
    act(() => {
      root.render(React.createElement(Harness));
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    });

    await vi.waitFor(() =>
      expect(execCalls).toContainEqual({ command: "set_transport", args: { action: "toggle" } }),
    );
  });

  it.each(["mosh", "protools", "ableton"])("opens V3 Settings with Mod+, when the keymap is %s (no native menu: the browser dev lane)", (keymap) => {
    // Given: V3 is active with a selected keymap and no native menu (with one, the
    // application menu's Settings… ⌘, owns the chord: see the next test).
    useSettings.setState({ values: { keymap } });
    vi.mocked(nativeMenuPresent).mockReturnValue(false);
    act(() => root.render(React.createElement(Harness)));

    // When: the advertised Settings shortcut is pressed.
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true })));

    // Then: only the V3 overlay opens.
    expect(useV3.getState().settingsOpen).toBe(true);
    expect(useLive.getState().settingsOpen).toBe(false);
  });

  it("yields Mod+, to the native menu when one is present, so Settings opens exactly once", () => {
    // The application menu's Settings… ⌘, is a real key-equivalent (MenuModel.h): the
    // menu fires open_settings and this keydown must not ALSO toggle (open, then close).
    vi.mocked(nativeMenuPresent).mockReturnValue(true);
    act(() => root.render(React.createElement(Harness)));
    const ev = new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true });
    act(() => { window.dispatchEvent(ev); });
    expect(useV3.getState().settingsOpen).toBe(false);
    expect(ev.defaultPrevented).toBe(false);
    vi.mocked(nativeMenuPresent).mockReturnValue(false);
  });

  it.each(["new_vocal_song", "template_studio", "open_checklist", "open_settings"])(
    "leaves the shell intent %s to the V3 shell (no runAction, no command)", async (action) => {
      act(() => root.render(React.createElement(Harness)));
      act(() => { bridgeMock.eventHandlers.get("mosh_menu")?.({ action }); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(execCalls).toEqual([]);
      expect(useV3.getState().settingsOpen).toBe(false);   // useV3NativeMenu (not mounted here) opens it
    });

  it("closes V3 Settings when its shortcut is pressed again", () => {
    // Given: V3 Settings is already open.
    useSettings.setState({ values: {} });
    useV3.setState({ settingsOpen: true });
    act(() => root.render(React.createElement(Harness)));

    // When: the Settings shortcut is pressed.
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true })));

    // Then: the same overlay closes.
    expect(useV3.getState().settingsOpen).toBe(false);
    expect(useLive.getState().settingsOpen).toBe(false);
  });

  it("keeps the V3 Settings shortcut rebound when an explicit key override exists", () => {
    // Given: Settings has been rebound to a different chord.
    useSettings.setState({ values: { keymap: "mosh" }, keyOverrides: { mosh: { "key.settings": "Mod+Shift+," } } });
    act(() => root.render(React.createElement(Harness)));

    // When: the default shortcut is pressed.
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true })));

    // Then: the default does not override the user's choice.
    expect(useV3.getState().settingsOpen).toBe(false);
  });

  it("routes an explicit V3 Settings rebind to the V3 overlay", () => {
    // Given: Settings has been rebound to a different chord.
    useSettings.setState({ values: { keymap: "mosh" }, keyOverrides: { mosh: { "key.settings": "Mod+Shift+," } } });
    act(() => root.render(React.createElement(Harness)));

    // When: the rebound shortcut is pressed.
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, shiftKey: true, bubbles: true })));

    // Then: it opens V3 Settings without changing the Live overlay.
    expect(useV3.getState().settingsOpen).toBe(true);
    expect(useLive.getState().settingsOpen).toBe(false);
  });

  it("dispatches Space from the focused empty Moshi prompt", async () => {
    act(() => {
      root.render(React.createElement(Harness));
    });
    const promptWrap = document.createElement("div");
    promptWrap.className = "agent-composer";
    const prompt = document.createElement("input");
    promptWrap.appendChild(prompt);
    document.body.appendChild(promptWrap);
    prompt.focus();

    act(() => {
      prompt.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
    });

    await vi.waitFor(() =>
      expect(execCalls).toContainEqual({ command: "set_transport", args: { action: "toggle" } }),
    );
    promptWrap.remove();
  });

  it("does not hijack Space while the Moshi prompt has text", () => {
    act(() => {
      root.render(React.createElement(Harness));
    });
    const promptWrap = document.createElement("div");
    promptWrap.className = "agent-composer";
    const prompt = document.createElement("input");
    prompt.value = "make the drums";
    promptWrap.appendChild(prompt);
    document.body.appendChild(promptWrap);
    prompt.focus();

    act(() => {
      prompt.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
    });

    expect(execCalls).toEqual([]);
    promptWrap.remove();
  });

  // jsdom never synthesises a click from a key event, so "the button was not clicked" could
  // not fail here. What this pins is the mechanism: both key events are prevented, which is
  // what stops the click in a real browser (e2e/v3-keys-dock.spec.ts proves the outcome).
  it("Space plays from a focused native button, and prevents the keydown and keyup that would click it", async () => {
    act(() => {
      root.render(React.createElement(Harness));
    });
    const button = document.createElement("button");
    document.body.appendChild(button);
    button.focus();
    const down = new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true });
    const up = new KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true, cancelable: true });

    act(() => { button.dispatchEvent(down); });
    act(() => { button.dispatchEvent(up); });

    await vi.waitFor(() =>
      expect(execCalls).toContainEqual({ command: "set_transport", args: { action: "toggle" } }),
    );
    expect(execCalls.filter((c) => c.command === "set_transport")).toHaveLength(1);
    expect(down.defaultPrevented).toBe(true);   // the button never arms its click
    expect(up.defaultPrevented).toBe(true);     // and the keyup cannot synthesise one
    button.remove();
  });

  it("does not hijack Enter from a focused native button", () => {
    useSettings.setState({ values: { gestureTable: "protools", keymap: "protools" } });
    act(() => {
      root.render(React.createElement(Harness));
    });
    const button = document.createElement("button");
    document.body.appendChild(button);
    button.focus();
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });

    act(() => {
      button.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(false);
    expect(execCalls).toEqual([]);
    button.remove();
  });

  it("does not hijack Enter when native button activation unmounts the button", () => {
    useSettings.setState({ values: { gestureTable: "protools", keymap: "protools" } });
    act(() => {
      root.render(React.createElement(Harness));
    });
    const button = document.createElement("button");
    document.body.appendChild(button);
    button.addEventListener("keydown", () => button.remove());
    button.focus();
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });

    act(() => {
      button.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(false);
    expect(execCalls).toEqual([]);
  });

  it("handles Space in the WebView even when the native menu is present (the menu carries no Space equivalent)", async () => {
    // The transport menu item carries NO Space key-equivalent (a modifier-less
    // equivalent hijacks the key from the DOM — MenuController.cpp), so PLAY_PAUSE
    // is not in NATIVE_MENU_ACTIONS and the web layer must act on it directly.
    vi.mocked(nativeMenuPresent).mockReturnValue(true);
    act(() => {
      root.render(React.createElement(Harness));
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    });
    // play_pause rides the transport-action QUEUE (async) — flush it before asserting.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(execCalls).toContainEqual({ command: "set_transport", args: { action: "toggle" } });
  });

  it("keeps Delete in the WebView when the native menu is present", () => {
    vi.mocked(nativeMenuPresent).mockReturnValue(true);
    useStore.setState({ selection: new Set(["clip-1"]) });
    act(() => {
      root.render(React.createElement(Harness));
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    });

    expect(execCalls).toContainEqual({ command: "remove_clip", args: { clipId: "clip-1" } });
  });

  it("keeps native-menu Delete inside a focused modal piano roll", async () => {
    useStore.setState({ selection: new Set(["clip-1"]), editingClipId: "clip-1" });
    const roll = document.createElement("div");
    roll.setAttribute("data-testid", "piano-roll");
    const editorControl = document.createElement("button");
    roll.appendChild(editorControl);
    document.body.appendChild(roll);
    editorControl.focus();
    act(() => root.render(React.createElement(Harness)));

    act(() => {
      bridgeMock.eventHandlers.get("mosh_menu")?.({ action: "delete" });
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(execCalls.some((call) => call.command === "remove_clip")).toBe(false);
    roll.remove();
  });

  it("lets native-menu Delete reach the arrangement beside an unfocused docked roll", async () => {
    useStore.setState({ selection: new Set(["clip-1"]), editingClipId: "clip-1" });
    const roll = document.createElement("div");
    roll.setAttribute("data-testid", "piano-roll");
    document.body.appendChild(roll);
    const arrangementClip = document.createElement("button");
    document.body.appendChild(arrangementClip);
    arrangementClip.focus();
    act(() => root.render(React.createElement(Harness)));

    act(() => {
      bridgeMock.eventHandlers.get("mosh_menu")?.({ action: "delete" });
    });

    await vi.waitFor(() =>
      expect(execCalls).toContainEqual({ command: "remove_clip", args: { clipId: "clip-1" } }),
    );
    roll.remove();
    arrangementClip.remove();
  });

  it("forwards native Cut, Copy, and Paste to a focused Pro Tools automation editor", () => {
    const automationLane = document.createElement("button");
    automationLane.dataset.moshEditOwner = "protools-automation";
    const received: string[] = [];
    automationLane.addEventListener("keydown", (event) => {
      received.push(event.key);
      event.preventDefault();
      event.stopPropagation();
    });
    document.body.appendChild(automationLane);
    automationLane.focus();
    act(() => root.render(React.createElement(Harness)));

    act(() => {
      bridgeMock.eventHandlers.get("mosh_menu")?.({ action: "cut" });
      bridgeMock.eventHandlers.get("mosh_menu")?.({ action: "copy" });
      bridgeMock.eventHandlers.get("mosh_menu")?.({ action: "paste" });
    });

    expect(received).toEqual(["x", "c", "v"]);
    expect(execCalls).toEqual([]);
    automationLane.remove();
  });

  it("dispatches Record through the app action dispatcher", async () => {
    useStore.setState({
      selectedTrackId: "record-track",
      snapshot: {
        session: {},
        tracks: [{ id: "record-track", type: "audio", clips: [] }],
      } as unknown as import("../types").Snapshot,
    });
    act(() => {
      root.render(React.createElement(Harness));
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "R", bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(execCalls).toEqual([
      { command: "arm_track", args: { trackId: "record-track", armed: true } },
      { command: "set_transport", args: { action: "record" } },
    ]);
  });

  it("dispatches Duplicate through the app action dispatcher", () => {
    useStore.setState({ selection: new Set(["clip-1"]) });
    act(() => {
      root.render(React.createElement(Harness));
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "D", metaKey: true, bubbles: true }));
    });

    expect(execCalls).toContainEqual({ command: "duplicate_clip", args: { clipId: "clip-1" } });
  });

  it("copies the selected arrangement clip and pastes it at the playhead", async () => {
    const clip = { id: "clip-1", name: "Hook", type: "block", start: 2, length: 2 };
    useStore.setState({
      selection: new Set(["clip-1"]),
      selectedTrackId: "t1",
      clipboard: null,
      transport: { playing: false, recording: false, position: 6, looping: false, loopStart: 0, loopEnd: 0 },
      snapshot: {
        session: {},
        tracks: [{ id: "t1", clips: [clip] }],
      } as unknown as import("../types").Snapshot,
    });
    act(() => root.render(React.createElement(Harness)));
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "c", metaKey: true, bubbles: true }));
    });
    expect(useStore.getState().clipboard?.clips.map((c) => c.clip.id)).toEqual(["clip-1"]);

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "v", metaKey: true, bubbles: true }));
    });
    await vi.waitFor(() => expect(execCalls).toContainEqual({
      command: "paste_clip",
      args: { trackId: "t1", start: 6, clip },
    }));
  });

  // FU-CLIP-NUDGE — fine clip nudge: fixed-increment move_clip, independent of
  // drag/snap, bound to the plain arrow keys (unbound everywhere else).
  it("dispatches ArrowRight to nudge the selected clip forward by one grid-division step", () => {
    useStore.setState({
      selection: new Set(["clip-1"]),
      snapshot: {
        session: {}, // 120bpm 4/4 default → "1/4" grid step = 0.5s
        tracks: [{ id: "t1", clips: [{ id: "clip-1", start: 2, length: 2 }] }],
      } as unknown as import("../types").Snapshot,
    });
    act(() => {
      root.render(React.createElement(Harness));
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });

    expect(execCalls).toContainEqual({ command: "move_clip", args: { clipId: "clip-1", start: 2.5 } });
  });

  it("dispatches ArrowLeft to nudge the selected clip backward, clamped at 0", () => {
    useStore.setState({
      selection: new Set(["clip-1"]),
      snapshot: {
        session: {},
        tracks: [{ id: "t1", clips: [{ id: "clip-1", start: 0.2, length: 2 }] }],
      } as unknown as import("../types").Snapshot,
    });
    act(() => {
      root.render(React.createElement(Harness));
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });

    expect(execCalls).toContainEqual({ command: "move_clip", args: { clipId: "clip-1", start: 0 } });
  });

  it("does not nudge a selected clip when a range slider owns focus but WebKit targets window", () => {
    useStore.setState({
      selection: new Set(["clip-1"]),
      snapshot: {
        session: {},
        tracks: [{ id: "t1", clips: [{ id: "clip-1", start: 2, length: 2 }] }],
      } as unknown as import("../types").Snapshot,
    });
    act(() => {
      root.render(React.createElement(Harness));
    });
    const slider = document.createElement("input");
    slider.type = "range";
    slider.setAttribute("aria-label", "Send level");
    document.body.appendChild(slider);
    slider.focus();

    // The packaged WKWebView can report this keydown at window even though the range
    // input remains document.activeElement. The focused inspector control owns arrows;
    // the app-level clip-nudge layer must yield to it.
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });

    const activeElement = document.activeElement;
    const movedClip = execCalls.some((c) => c.command === "move_clip");
    slider.remove();
    expect(activeElement).toBe(slider);
    expect(movedClip).toBe(false);
  });

  it("nudge is a no-op with nothing selected", () => {
    act(() => {
      root.render(React.createElement(Harness));
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });

    expect(execCalls.some((c) => c.command === "move_clip")).toBe(false);
  });

  it("suppresses nudge while a clip editor (piano-roll/automation) modal is open", () => {
    useStore.setState({
      selection: new Set(["clip-1"]),
      editingClipId: "clip-1",
      snapshot: {
        session: {},
        tracks: [{ id: "t1", clips: [{ id: "clip-1", start: 2, length: 2 }] }],
      } as unknown as import("../types").Snapshot,
    });
    // The gate is focus-scoped (editorKeyFocused): the modal roll always has focus
    // inside it. Model that by focusing an element inside a piano-roll node.
    const roll = document.createElement("div");
    roll.setAttribute("data-testid", "piano-roll");
    const inner = document.createElement("button");
    roll.appendChild(inner);
    document.body.appendChild(roll);
    inner.focus();
    act(() => {
      root.render(React.createElement(Harness));
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });

    expect(execCalls.some((c) => c.command === "move_clip")).toBe(false);
    roll.remove();
  });

  it("nudge reaches the arrangement while the editor is open but NOT focused (docked selection-follow)", () => {
    useStore.setState({
      selection: new Set(["clip-1"]),
      editingClipId: "clip-1",   // docked editor open, focus on the arrangement (body)
      snapshot: {
        session: {},
        tracks: [{ id: "t1", clips: [{ id: "clip-1", start: 2, length: 2 }] }],
      } as unknown as import("../types").Snapshot,
    });
    (document.activeElement as HTMLElement | null)?.blur?.();
    act(() => {
      root.render(React.createElement(Harness));
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });

    expect(execCalls.some((c) => c.command === "move_clip")).toBe(true);
  });

  it("preserves native menu open_project file payloads", () => {
    act(() => {
      root.render(React.createElement(Harness));
    });

    act(() => {
      bridgeMock.eventHandlers.get("mosh_menu")?.({ action: "open_project", file: "/recent/native.mosh" });
    });

    expect(execCalls).toContainEqual({ command: "open_project", args: { file: "/recent/native.mosh" } });
  });

  // ── demo readiness (2026-09-23) ─────────────────────────────────────────────────
  // A2: a focused slider keeps its arrows (test above) but not Space — Space after a fader
  // move plays. Checkbox/radio keep their native Space toggle in every shell.
  const flushQueue = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const toggle = { command: "set_transport", args: { action: "toggle" } };

  it("A2: Space plays while a range slider owns focus", async () => {
    act(() => root.render(React.createElement(Harness)));
    const slider = document.createElement("input");
    slider.type = "range";
    document.body.appendChild(slider);
    slider.focus();
    const event = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });

    act(() => { slider.dispatchEvent(event); });
    await flushQueue();

    const focused = document.activeElement;
    slider.remove();
    expect(focused).toBe(slider);
    expect(execCalls).toContainEqual(toggle);
    expect(event.defaultPrevented).toBe(true);
  });

  // As above: jsdom would not toggle the box either way; the prevented events are the proof.
  it.each(["checkbox", "radio"])("Space plays from a focused %s, and prevents the keydown and keyup that would toggle it", async (type) => {
    act(() => root.render(React.createElement(Harness)));
    const box = document.createElement("input");
    box.type = type;
    document.body.appendChild(box);
    box.focus();
    const down = new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true });
    const up = new KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true, cancelable: true });

    act(() => { box.dispatchEvent(down); });
    act(() => { box.dispatchEvent(up); });
    await flushQueue();

    box.remove();
    expect(execCalls).toEqual([toggle]);
    expect(down.defaultPrevented).toBe(true);
    expect(up.defaultPrevented).toBe(true);
  });

  it("Space plays from a focused select, and prevents the keydown that would open its menu", async () => {
    act(() => root.render(React.createElement(Harness)));
    const select = document.createElement("select");
    select.append(new Option("1/4", "4"), new Option("1/8", "8"));
    document.body.appendChild(select);
    select.focus();
    const down = new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true });

    act(() => { select.dispatchEvent(down); });
    await flushQueue();

    select.remove();
    expect(execCalls).toEqual([toggle]);
    expect(down.defaultPrevented).toBe(true);
  });

  it("Space plays even when the focused control stops propagation (capture beats stopPropagation)", async () => {
    act(() => root.render(React.createElement(Harness)));
    const button = document.createElement("button");
    const own = vi.fn((e: Event) => e.stopPropagation());
    button.addEventListener("keydown", own);
    document.body.appendChild(button);
    button.focus();
    const down = new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true });

    act(() => { button.dispatchEvent(down); });
    await flushQueue();

    button.remove();
    expect(execCalls).toEqual([toggle]);
    expect(down.defaultPrevented).toBe(true);
    expect(own).not.toHaveBeenCalled();   // the guard stopped the event before it got there
  });

  it("Shift+Space from a focused button continues play", async () => {
    act(() => root.render(React.createElement(Harness)));
    const button = document.createElement("button");
    const clicked = vi.fn();
    button.addEventListener("click", clicked);
    document.body.appendChild(button);
    button.focus();
    const down = new KeyboardEvent("keydown", { key: " ", code: "Space", shiftKey: true, bubbles: true, cancelable: true });

    act(() => { button.dispatchEvent(down); });
    await flushQueue();

    button.remove();
    expect(execCalls).toEqual([{ command: "set_transport", args: { action: "continue" } }]);
    expect(down.defaultPrevented).toBe(true);
    expect(clicked).not.toHaveBeenCalled();
  });

  it("a held Space is one press: repeats are swallowed, not dispatched", async () => {
    act(() => root.render(React.createElement(Harness)));
    const button = document.createElement("button");
    document.body.appendChild(button);
    button.focus();
    const first = new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true });
    const held = new KeyboardEvent("keydown", { key: " ", code: "Space", repeat: true, bubbles: true, cancelable: true });

    act(() => { button.dispatchEvent(first); });
    act(() => { button.dispatchEvent(held); });
    act(() => { button.dispatchEvent(held); });
    await flushQueue();

    button.remove();
    expect(execCalls).toEqual([toggle]);
    expect(held.defaultPrevented).toBe(true);
  });

  it.each(["text", "number", "search"])("Space stays with a focused %s input", async (type) => {
    act(() => root.render(React.createElement(Harness)));
    const field = document.createElement("input");
    field.type = type;
    document.body.appendChild(field);
    field.focus();
    const down = new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true });
    const up = new KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true, cancelable: true });

    act(() => { field.dispatchEvent(down); });
    act(() => { field.dispatchEvent(up); });
    await flushQueue();

    field.remove();
    expect(execCalls).toEqual([]);
    expect(down.defaultPrevented).toBe(false);
    expect(up.defaultPrevented).toBe(false);
  });

  it("Space stays with a focused textarea and a contentEditable element", async () => {
    act(() => root.render(React.createElement(Harness)));
    const area = document.createElement("textarea");
    const rich = document.createElement("div");
    rich.setAttribute("contenteditable", "true");
    rich.tabIndex = 0;
    document.body.append(area, rich);
    const events: KeyboardEvent[] = [];
    for (const el of [area, rich]) {
      el.focus();
      const down = new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true });
      events.push(down);
      act(() => { el.dispatchEvent(down); });
    }
    await flushQueue();

    area.remove();
    rich.remove();
    expect(execCalls).toEqual([]);
    expect(events.map((e) => e.defaultPrevented)).toEqual([false, false]);
  });

  it("Mod/Ctrl/Alt+Space is not the guard's: a focused button keeps it", async () => {
    act(() => root.render(React.createElement(Harness)));
    const button = document.createElement("button");
    document.body.appendChild(button);
    button.focus();
    const events = [{ metaKey: true }, { ctrlKey: true }, { altKey: true }].map((mod) =>
      new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true, ...mod }));

    for (const e of events) act(() => { button.dispatchEvent(e); });
    await flushQueue();

    button.remove();
    expect(execCalls).toEqual([]);
    expect(events.map((e) => e.defaultPrevented)).toEqual([false, false, false]);
  });

  // The REAL Settings key control (settings/SettingsPanel.tsx), not a stand-in: clicking it
  // raises the rebind flag and installs its recorder. Remove either line there and this fails.
  it("stands down while the Settings key control is recording, so Space can be bound to it", async () => {
    const settingsSnapshot = {
      schemaVersion: 1,
      session: { sampleRate: 48000, tempo: 120, editFile: "/mock/song.mosh", key: { tonic: "C", mode: "major" } },
      tracks: [],
      transport: { playing: false, recording: false, position: 0, looping: false, loopStart: 0, loopEnd: 0 },
    } as unknown as import("../types").Snapshot;
    // The shortcut hook mounts first, as in the app: its Space guard is the EARLIER capture listener.
    act(() => root.render(React.createElement(React.Fragment, null,
      React.createElement(Harness),
      React.createElement(SettingsPanel, { snapshot: settingsSnapshot }))));
    await flushQueue();
    const transport = () => execCalls.filter((c) => c.command === "set_transport");
    const control = host.querySelector<HTMLButtonElement>('button.btn.tc[aria-label="Record"]');
    expect(control).not.toBeNull();
    expect(useSettings.getState().keyOverrides.mosh?.["key.record"]).toBeUndefined();

    act(() => { control!.click(); });
    expect(keyRebindRecording()).toBe(true);
    control!.focus();
    const space = new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true });
    act(() => { control!.dispatchEvent(space); });
    await flushQueue();

    expect(useSettings.getState().keyOverrides.mosh?.["key.record"]).toBe("Space");   // the recorder got Space
    expect(transport()).toEqual([]);                                                  // the transport did not
    expect(space.defaultPrevented).toBe(true);
    expect(keyRebindRecording()).toBe(false);
    act(() => root.render(React.createElement(Harness)));   // the panel leaves before teardown resets settings
  });

  it("with no recorder waiting, Space on the Settings key control is the transport's", async () => {
    const settingsSnapshot = {
      schemaVersion: 1,
      session: { sampleRate: 48000, tempo: 120, editFile: "/mock/song.mosh", key: { tonic: "C", mode: "major" } },
      tracks: [],
      transport: { playing: false, recording: false, position: 0, looping: false, loopStart: 0, loopEnd: 0 },
    } as unknown as import("../types").Snapshot;
    act(() => root.render(React.createElement(React.Fragment, null,
      React.createElement(Harness),
      React.createElement(SettingsPanel, { snapshot: settingsSnapshot }))));
    await flushQueue();
    const control = host.querySelector<HTMLButtonElement>('button.btn.tc[aria-label="Record"]')!;
    control.focus();
    act(() => { control.dispatchEvent(new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true })); });
    await flushQueue();
    expect(execCalls.filter((c) => c.command === "set_transport")).toEqual([toggle]);
    expect(useSettings.getState().keyOverrides.mosh?.["key.record"]).toBeUndefined();
    act(() => root.render(React.createElement(Harness)));
  });

  it("when Space is rebound away from play, a focused button keeps its native Space", async () => {
    useSettings.setState({ keyOverrides: { mosh: { "key.play_pause": "P" } } });
    act(() => root.render(React.createElement(Harness)));
    const button = document.createElement("button");
    document.body.appendChild(button);
    button.focus();
    const down = new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true, cancelable: true });

    act(() => { button.dispatchEvent(down); });
    await flushQueue();

    button.remove();
    expect(execCalls).toEqual([]);
    expect(down.defaultPrevented).toBe(false);
  });

  function v3DockField(value: string): { dock: HTMLDivElement; field: HTMLInputElement } {
    const dock = document.createElement("div");
    dock.setAttribute("data-testid", "v3-moshi-dock");
    const field = document.createElement("input");
    field.setAttribute("data-testid", "v3-moshi-field");
    field.value = value;
    dock.appendChild(field);
    document.body.appendChild(dock);
    field.focus();
    return { dock, field };
  }

  it("A2: Space from the focused EMPTY V3 dock field plays", async () => {
    act(() => root.render(React.createElement(Harness)));
    const { dock, field } = v3DockField("");
    const event = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });

    act(() => { field.dispatchEvent(event); });
    await flushQueue();

    dock.remove();
    expect(execCalls).toContainEqual(toggle);
    expect(event.defaultPrevented).toBe(true);   // no stray space typed into the field
  });

  it("A2: Space types into the V3 dock field once it has text", async () => {
    act(() => root.render(React.createElement(Harness)));
    const { dock, field } = v3DockField("turn the");
    const event = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });

    act(() => { field.dispatchEvent(event); });
    await flushQueue();

    dock.remove();
    expect(execCalls).toEqual([]);
    expect(event.defaultPrevented).toBe(false);
  });

  // A9: in the packaged app ⌘Z/⇧⌘Z/⌘X/⌘C/⌘V arrive as native-menu events, not keydowns. While
  // a V3 text field (or a field that opts in with data-owns-edit-keys) has focus they must not
  // touch the session or the clip clipboard. Other shells keep main's behaviour: their inputs
  // commit on Enter and KEEP focus, so ⌘Z from the menu must still undo that edit.
  const menu = (action: string) => act(() => { bridgeMock.eventHandlers.get("mosh_menu")?.({ action }); });

  type Where = "v3" | "opt-in" | "other-shell";
  function focusText(tag: "input" | "textarea", type = "text", value = "abc", where: Where = "v3"): HTMLElement {
    const el = document.createElement(tag);
    if (el instanceof HTMLInputElement) el.type = type;
    el.value = value;
    if (where === "v3") {
      // the V3 root (AppV3.tsx) is .v3-shell; the field sits a few levels inside it
      const shell = document.createElement("div");
      shell.className = "v3-shell";
      const pane = document.createElement("div");
      pane.appendChild(el);
      shell.appendChild(pane);
      document.body.appendChild(shell);
    } else {
      if (where === "opt-in") el.setAttribute("data-owns-edit-keys", "");
      document.body.appendChild(el);
    }
    el.focus();
    return el;
  }
  const removeField = (el: HTMLElement) => (el.closest(".v3-shell") ?? el).remove();

  it.each([
    ["a text input", "input", "text", "abc"],
    ["an empty text input", "input", "text", ""],
    ["a search input", "input", "search", "kick"],
    ["a number input", "input", "number", "90"],
    ["a textarea", "textarea", "text", "notes"],
  ] as const)("A9: native-menu Undo/Redo with %s focused in V3 performs no session undo", async (_label, tag, type, value) => {
    act(() => root.render(React.createElement(Harness)));
    const el = focusText(tag, type, value);

    menu("undo");
    menu("redo");
    await flushQueue();

    const focused = document.activeElement;
    removeField(el);
    expect(focused).toBe(el);
    expect(execCalls.map((c) => c.command)).not.toContain("undo");
    expect(execCalls.map((c) => c.command)).not.toContain("redo");
  });

  it("A9: a field outside V3 that opts in (data-owns-edit-keys, e.g. the shared Re-Imagine prompt) is guarded too", async () => {
    act(() => root.render(React.createElement(Harness)));
    const el = focusText("input", "text", "warm tape", "opt-in");
    expect(el.closest(".v3-shell")).toBeNull();   // anti-vacuity: guarded by the attribute alone

    menu("undo");
    menu("redo");
    await flushQueue();

    removeField(el);
    expect(execCalls.map((c) => c.command)).not.toContain("undo");
    expect(execCalls.map((c) => c.command)).not.toContain("redo");
  });

  it.each([
    ["a Pro Tools track-name input", "input", "text", "Lead Vox"],
    ["a Pro Tools clip-gain number input", "input", "number", "-3"],
  ] as const)("A9 scope: native-menu Undo/Redo with %s focused (another shell) still undo/redo the session, as on main", async (_label, tag, type, value) => {
    act(() => root.render(React.createElement(Harness)));
    const el = focusText(tag, type, value, "other-shell");

    menu("undo");
    await vi.waitFor(() => expect(execCalls.map((c) => c.command)).toContain("undo"));
    menu("redo");
    await vi.waitFor(() => expect(execCalls.map((c) => c.command)).toContain("redo"));
    removeField(el);
  });

  it("A9 scope: native-menu Copy with a text field focused in another shell still copies the selected clip, as on main", async () => {
    clipFixture();
    act(() => root.render(React.createElement(Harness)));
    const el = focusText("input", "text", "Lead Vox", "other-shell");

    menu("copy");

    removeField(el);
    expect(useStore.getState().clipboard?.clips.map((c) => c.clip.id)).toEqual(["clip-1"]);
  });

  it("A9: native-menu Undo with a range slider focused still undoes the session (fader case)", async () => {
    act(() => root.render(React.createElement(Harness)));
    const slider = document.createElement("input");
    slider.type = "range";
    document.body.appendChild(slider);
    slider.focus();

    menu("undo");
    await vi.waitFor(() => expect(execCalls).toContainEqual({ command: "undo", args: undefined }));
    slider.remove();
  });

  const clipFixture = () => {
    const clip = { id: "clip-1", name: "Hook", type: "block", start: 2, length: 2 };
    useStore.setState({
      selection: new Set(["clip-1"]),
      selectedTrackId: "t1",
      clipboard: null,
      transport: { playing: false, recording: false, position: 6, looping: false, loopStart: 0, loopEnd: 0 },
      snapshot: { session: {}, tracks: [{ id: "t1", clips: [clip] }] } as unknown as import("../types").Snapshot,
    });
  };

  it("A9: native-menu Copy/Cut with a text field focused never copy or cut the selected clip", async () => {
    clipFixture();
    act(() => root.render(React.createElement(Harness)));
    const el = focusText("input", "text", "turn the drums");

    menu("copy");
    menu("cut");
    await flushQueue();

    removeField(el);
    expect(useStore.getState().clipboard).toBeNull();
    expect(useStore.getState().selection.has("clip-1")).toBe(true);
    expect(execCalls.map((c) => c.command)).not.toContain("remove_clip");
  });

  it("A9: native-menu Paste into an EMPTY focused text field pastes no clip", async () => {
    clipFixture();
    act(() => root.render(React.createElement(Harness)));
    act(() => useStore.getState().copySelection());
    expect(useStore.getState().clipboard?.clips.map((c) => c.clip.id)).toEqual(["clip-1"]);   // a clip IS on the clipboard
    const el = focusText("input", "text", "");

    menu("paste");
    await flushQueue();

    removeField(el);
    expect(execCalls.map((c) => c.command)).not.toContain("paste_clip");
  });

  it("A9: native-menu Copy then Paste with no text field focused still copy and paste the clip", async () => {
    clipFixture();
    (document.activeElement as HTMLElement | null)?.blur?.();
    act(() => root.render(React.createElement(Harness)));

    menu("copy");
    expect(useStore.getState().clipboard?.clips.map((c) => c.clip.id)).toEqual(["clip-1"]);
    menu("paste");
    await vi.waitFor(() => expect(execCalls.map((c) => c.command)).toContain("paste_clip"));
  });

  // The first-run checklist sits OVER the workspace and never takes its keys: clip and
  // selection edits keep working by key (↓, ⌘A) and by the packaged app's Edit menu.
  describe("V3 workspace with the first-run checklist", () => {
    const startFixture = () => {
      // The ableton keymap binds ↓ (nudge_down) and ⌘A (select_all); mosh's core does not,
      // so under it these keys would be inert anyway and the block would go untested.
      useSettings.setState({ values: { gestureTable: "mosh", keymap: "ableton" }, keyOverrides: {} });
      const t1 = { id: "t1", name: "Backing", type: "audio", clips: [{ id: "clip-1", name: "Beat", type: "wave", start: 0, length: 2 }] };
      const t2 = { id: "t2", name: "Vocal", type: "audio", clips: [{ id: "clip-2", name: "Vox", type: "wave", start: 4, length: 2 }] };
      useStore.setState({
        selection: new Set(["clip-1"]),
        selectedTrackId: "t1",
        clipboard: null,
        editingClipId: null,
        automationTrackId: null,
        snapshot: { session: {}, tracks: [t1, t2] } as unknown as import("../types").Snapshot,
      });
      (document.activeElement as HTMLElement | null)?.blur?.();
    };
    const key = (init: KeyboardEventInit) =>
      act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });

    afterEach(() => { useV3.setState({ posture: "studio" }); });

    it("in posture studio the same ArrowDown, ⌘A and menu Cut still dispatch", async () => {
      startFixture();
      useV3.setState({ posture: "studio" });
      act(() => root.render(React.createElement(Harness)));

      key({ key: "ArrowDown" });
      await vi.waitFor(() => expect(execCalls).toContainEqual({ command: "move_clip", args: { clipId: "clip-1", trackId: "t2" } }));

      key({ key: "a", metaKey: true });
      await flushQueue();
      expect([...useStore.getState().selection].sort()).toEqual(["clip-1", "clip-2"]);

      useStore.setState({ selection: new Set(["clip-1"]) });
      menu("cut");
      await vi.waitFor(() => expect(execCalls.map((c) => c.command)).toContain("remove_clip"));
      expect(useStore.getState().clipboard?.clips.map((c) => c.clip.id)).toEqual(["clip-1"]);
    });
  });


  // V3's Master row: selecting it leaves selectedTrackId as it was (so leaving the master
  // restores the selection). Every track-targeted action reads store.targetTrackId, so none
  // of them reaches the track that was selected before, which no row shows as selected.
  describe("with the Master row selected, track-targeted actions do not reach the hidden selection", () => {
    const clip = { id: "clip-1", name: "Hook", type: "block", start: 2, length: 2 };
    const menu = (action: string) => act(() => { bridgeMock.eventHandlers.get("mosh_menu")?.({ action }); });
    const key = (init: KeyboardEventInit) => {
      const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      act(() => { window.dispatchEvent(e); });
      return e;
    };
    const commands = () => execCalls.map((c) => c.command).filter((c) => c !== "get_snapshot");
    const arrange = (masterSelected: boolean) => {
      // ⇧⌘M, ⌘B and ⌥⇧⌘F are bound in the Ableton keymap (the Mosh one leaves them to the menu).
      useSettings.setState({ values: { gestureTable: "mosh", keymap: "ableton" }, keyOverrides: {} });
      useStore.setState({
        selection: new Set<string>(),
        selectedTrackId: "t2",
        masterSelected,
        clipboard: null,
        refresh: vi.fn(async () => {}),
        transport: { playing: false, recording: false, position: 6, looping: false, loopStart: 0, loopEnd: 0 },
        snapshot: {
          session: { tempo: 120 },
          tracks: [{ id: "t1", name: "Beat", clips: [clip] }, { id: "t2", name: "Lead vocal", clips: [] }],
        } as unknown as import("../types").Snapshot,
      });
      act(() => root.render(React.createElement(Harness)));
    };

    it("⇧⌘M adds a MIDI clip to the selected track, and nothing with the Master row selected", async () => {
      arrange(false);
      key({ key: "M", metaKey: true, shiftKey: true });
      await vi.waitFor(() => expect(execCalls.find((c) => c.command === "add_midi_clip")?.args).toMatchObject({ trackId: "t2", start: 6 }));

      execCalls.length = 0;
      act(() => useStore.getState().selectMaster());
      expect(useStore.getState().selectedTrackId).toBe("t2");      // still there, hidden
      key({ key: "M", metaKey: true, shiftKey: true });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(commands()).toEqual([]);
    });

    it("⌘V pastes one clip onto the selected track, and onto its own track with the Master row selected", async () => {
      arrange(false);
      useStore.setState({ selection: new Set(["clip-1"]) });
      key({ key: "c", metaKey: true });
      key({ key: "v", metaKey: true });
      await vi.waitFor(() => expect(execCalls).toContainEqual({ command: "paste_clip", args: { trackId: "t2", start: 6, clip } }));

      execCalls.length = 0;
      act(() => useStore.getState().selectMaster());
      key({ key: "v", metaKey: true });
      await vi.waitFor(() => expect(execCalls.some((c) => c.command === "paste_clip")).toBe(true));
      expect(execCalls.filter((c) => c.command === "paste_clip")).toEqual([{ command: "paste_clip", args: { trackId: "t1", start: 6, clip } }]);
    });

    it("⌘B and ⌥⇧⌘F act on the selected track, and are inert with the Master row selected", async () => {
      arrange(false);
      const bounce = key({ key: "b", metaKey: true });
      await vi.waitFor(() => expect(execCalls).toContainEqual({ command: "bounce_track", args: { trackId: "t2", mode: "newTrack" } }));
      expect(bounce.defaultPrevented).toBe(true);
      key({ key: "F", code: "KeyF", metaKey: true, shiftKey: true, altKey: true });
      await vi.waitFor(() => expect(execCalls).toContainEqual({ command: "freeze_track", args: { trackId: "t2" } }));

      execCalls.length = 0;
      act(() => useStore.getState().selectMaster());
      const inert = key({ key: "b", metaKey: true });
      key({ key: "F", code: "KeyF", metaKey: true, shiftKey: true, altKey: true });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(commands()).toEqual([]);
      expect(inert.defaultPrevented).toBe(false);
    });

    it("the native menu's Bounce, Freeze, Group and Insert MIDI Clip are refused the same way", async () => {
      arrange(true);
      menu("bounce_track");
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(useStore.getState().lastError).toBe("Bounce: no track selected");
      menu("freeze_track");
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(useStore.getState().lastError).toBe("Freeze: no track selected");
      menu("group");
      menu("ungroup");
      menu("insert_midi_clip");
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(commands()).toEqual([]);

      // The same menu items with a track selected do reach it.
      act(() => useStore.getState().setSelectedTrack("t2"));
      execCalls.length = 0;
      menu("group");
      await vi.waitFor(() => expect(execCalls).toContainEqual({ command: "create_group_track", args: { trackIds: ["t2"] } }));
    });
  });
});
