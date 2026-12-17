import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MixInspector, acceptsTrackPreset, inspectorHasForbiddenTabs, pluginDropIndex, trackPresetLabel } from "./MixInspector";
import { useStore } from "../store";
import { ContextMenu } from "./ContextMenu";
import { useV3 } from "./shellState";
import type { CommandResult, Plugin, Snapshot, Track } from "../types";
import { PANELS } from "./panels/registry";
import { builtinPlugin } from "../mock/builtins";
import type { PanelDef, PanelProps, SummaryContext } from "./panels/types";

vi.mock("../ui/GenDrawer", () => ({ GenDrawer: () => React.createElement("div", { "data-testid": "v3-gen" }, "gen") }));

function snapshot(): Snapshot {
  const plugin = {
    index: 0, name: "Serum", type: "VST3", enabled: true, external: true, isInstrument: true, params: [],
  } as Plugin;
  const track = {
    id: "t1", index: 0, name: "Keys", type: "audio", volumeDb: 0, pan: 0,
    mute: false, solo: false, clips: [], plugins: [plugin],
  } as unknown as Track;
  return { schemaVersion: 1, session: { sampleRate: 48000, tempo: 120, length: 16 }, tracks: [track] } as unknown as Snapshot;
}

describe("v3 Mix inspector", () => {
  let host: HTMLDivElement;
  let root: Root;
  const calls: { command: string; args?: Record<string, unknown> }[] = [];

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    calls.length = 0;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    useStore.setState({
      snapshot: snapshot(),
      selectedTrackId: "t1",
      masterSelected: false,
      waveInputs: null,
      midiInputs: null,
      trackOutputs: null,
      exec: vi.fn(async (command: string, args?: Record<string, unknown>): Promise<CommandResult> => {
        calls.push({ command, args });
        return { ok: true, command };
      }),
      loadRouting: vi.fn(async () => {}),
      loadMidiInputs: vi.fn(async () => {}),
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    act(() => useV3.setState({ context: null }));
  });

  it("draws its sliders as the knob-less V3 range (.rng with the fill published as --pct)", () => {
    act(() => root.render(React.createElement(MixInspector, { snapshot: snapshot() })));
    const vol = host.querySelector<HTMLInputElement>('input[aria-label="Vol"]')!;
    expect(vol.type).toBe("range");
    expect(vol.classList.contains("rng")).toBe(true);
    expect(vol.style.getPropertyValue("--pct")).toBe("90.91%");      // 0 dB inside −60..6
    const pan = host.querySelector<HTMLInputElement>('input[aria-label="Pan"]')!;
    expect(pan.style.getPropertyValue("--pct")).toBe("50.00%");      // centre
    expect(host.querySelectorAll('input[type="range"]:not(.rng)')).toHaveLength(0);
  });

  it("is Mix-only stacked sections with no FX/Lyrics tabs", () => {
    act(() => root.render(React.createElement(MixInspector, { snapshot: snapshot() })));
    expect(host.querySelector('[data-testid="v3-inspector"]')).not.toBeNull();
    expect(host.querySelector('[role="tablist"]')).toBeNull();
    expect(inspectorHasForbiddenTabs(host)).toBe(false);
    expect(host.textContent).toMatch(/Levels/);
    expect(host.textContent).toMatch(/Re-Imagine/);
    expect(host.textContent).not.toMatch(/Send|Bus/);   // out of the interface since 2026-12-16
    expect(host.textContent).toMatch(/Plugins/);
  });

  it("Open Editor calls open_plugin_editor", () => {
    act(() => root.render(React.createElement(MixInspector, { snapshot: snapshot() })));
    const btn = host.querySelector<HTMLButtonElement>('[data-testid="v3-open-editor"]');
    expect(btn).not.toBeNull();
    act(() => btn!.click());
    expect(calls).toContainEqual({ command: "open_plugin_editor", args: { trackId: "t1", index: 0 } });
  });

  it("a native plugin's parameter rows read the engine's display text (units), not the raw 0-1 value", () => {
    const snap = snapshot();
    const eq = {
      index: 1, name: "Level", type: "volume", enabled: true, external: false, builtin: true, isInstrument: false,
      params: [
        { index: 0, name: "Level 1", value: 0.85, display: "-3.2 dB" },
        { index: 1, name: "Pan", value: 0.5 },                         // no display text: the value stays
      ],
    } as unknown as Plugin;
    snap.tracks[0]!.plugins = [...(snap.tracks[0]!.plugins ?? []), eq];
    useStore.setState({ snapshot: snap });
    act(() => root.render(React.createElement(MixInspector, { snapshot: snap })));
    const row = host.querySelector<HTMLElement>('[data-testid="v3-plugin"][data-plugin-index="1"]');
    expect(row).not.toBeNull();
    const values = [...row!.querySelectorAll(".fader .v")].map((el) => el.textContent);
    expect(values).toEqual(["-3.2 dB", "0.50"]);
    expect(row!.textContent).not.toContain("0.85");
  });

  describe("AutoTune's Detune row", () => {
    const show = (detune: number) => {
      const snap = snapshot();
      const tuner = builtinPlugin("moshAutoTune", 0)!;
      tuner.params[9] = { ...tuner.params[9]!, value: (detune + 100) / 200, display: `${detune > 0 ? "+" : ""}${detune} cents` };
      snap.tracks[0]!.plugins = [tuner];
      useStore.setState({ snapshot: snap });
      act(() => root.render(React.createElement(MixInspector, { snapshot: snap })));
      return host.querySelector<HTMLInputElement>('input[aria-label="Detune"]')!;
    };
    const slide = (el: HTMLInputElement, to: number) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, String(to));
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const pointer = (el: HTMLInputElement, type: string) => act(() => { el.dispatchEvent(new Event(type, { bubbles: true })); });
    const sent = () => calls.filter((c) => c.command === "set_plugin_param").map((c) => c.args!);

    it("is a whole-cent slider either side of 0, reading the engine's signed cents", () => {
      const el = show(-20);
      expect([el.min, el.max, el.step, el.value]).toEqual(["-100", "100", "1", "-20"]);
      expect(el.getAttribute("aria-valuetext")).toBe("-20 cents");
      expect(el.closest(".fader")!.querySelector(".v")!.textContent).toBe("-20 cents");
      expect(el.classList.contains("mid")).toBe(true);
      expect(host.querySelector('input[aria-label="Retune speed"]')!.classList.contains("mid")).toBe(false);
    });

    it("an arrow key is one cent, sent as the engine's 0-1 value", () => {
      const el = show(-20);
      slide(el, -19);                                   // what the browser does for one arrow press
      expect(sent()).toHaveLength(1);
      expect(sent()[0]).toMatchObject({ trackId: "t1", index: 0, paramIndex: 9 });
      expect(sent()[0]!.value).toBeCloseTo(81 / 200, 12);
      slide(el, 1);                                     // the keys do not catch on 0
      expect(sent()[1]!.value).toBeCloseTo(101 / 200, 12);
    });

    it("a drag is one gesture and catches on exactly 0", () => {
      const el = show(-20);
      pointer(el, "pointerdown");
      slide(el, -10);
      slide(el, 2);
      pointer(el, "pointerup");
      expect(sent().at(-1)!.value).toBe(0.5);
      expect(new Set(sent().map((a) => a.gesture)).size).toBe(1);
      expect(typeof sent()[0]!.gesture).toBe("string");
    });

    it("a double click goes back to 0, and does nothing when it is there already", () => {
      pointer(show(-20), "dblclick");
      expect(sent().map((a) => [a.paramIndex, a.value])).toEqual([[9, 0.5]]);
    });

    /** A whole double click whose presses land at `at`, `gapMs` apart. */
    const doubleClick = (el: HTMLInputElement, at: number, gapMs = 120) => {
      for (const press of [0, 1]) {
        pointer(el, "pointerdown");
        if (press === 0) slide(el, at);                 // the browser jumps the cap to the press
        pointer(el, "pointerup");
        act(() => { vi.advanceTimersByTime(press === 0 ? gapMs : 10); });
      }
      pointer(el, "dblclick");
    };

    describe("double-clicked off the cap", () => {
      beforeEach(() => { vi.useFakeTimers(); });
      afterEach(() => { vi.useRealTimers(); });

      it("only ever sends 0: the clicked place is never heard and is no undo step", () => {
        const el = show(-20);
        doubleClick(el, 50);
        expect(el.value).toBe("0");
        act(() => { vi.advanceTimersByTime(2000); });
        expect(sent().map((a) => a.value)).toEqual([0.5]);
      });

      it("slowly, the click has been sent: the reset joins its undo step", () => {
        doubleClick(show(-20), 50, 450);
        expect(sent().map((a) => a.value)).toEqual([0.75, 0.5]);
        expect(new Set(sent().map((a) => a.gesture)).size).toBe(1);
      });

      it("at 0 already, it sends nothing at all and shows 0", () => {
        const el = show(0);
        doubleClick(el, 50);
        expect(el.value).toBe("0");
        act(() => { vi.advanceTimersByTime(2000); });
        expect(sent()).toEqual([]);
      });

      it("a single click still lands where it was, a moment later; a drag is sent as it moves", () => {
        const el = show(-20);
        pointer(el, "pointerdown"); slide(el, 50); pointer(el, "pointerup");
        expect(el.value).toBe("50");
        expect(sent()).toEqual([]);
        act(() => { vi.advanceTimersByTime(260); });
        expect(sent().map((a) => a.value)).toEqual([0.75]);
        pointer(el, "pointerdown"); slide(el, 20); slide(el, 30);
        act(() => { vi.advanceTimersByTime(40); });
        expect(sent().map((a) => a.value)).toEqual([0.75, 0.65]);
        pointer(el, "pointerup");
      });

      it("a click is not lost when the row goes away at once", () => {
        const el = show(-20);
        pointer(el, "pointerdown"); slide(el, 50); pointer(el, "pointerup");
        act(() => root.render(null));
        expect(sent().map((a) => a.value)).toEqual([0.75]);
      });
    });

    it("a double click at 0 sends nothing (it would be an undo step that undoes nothing)", () => {
      pointer(show(0), "dblclick");
      expect(sent()).toEqual([]);
    });
  });

  // ── drag a plugin above or below another to reorder the chain ──
  // jsdom lays nothing out (every box is 0×0 at the origin), so a pointer at y = -1 is in
  // the upper half of a row and y = +1 in the lower half.
  function chain(): Snapshot {
    const snap = snapshot();
    const native = (index: number, name: string) => ({
      index, name, type: name.toLowerCase(), enabled: true, external: false, builtin: true, isInstrument: false, params: [],
    }) as unknown as Plugin;
    snap.tracks[0]!.plugins = [native(1, "Tune"), native(2, "Filter"), native(3, "Comp")];
    return snap;
  }
  function fire(el: Element, type: string, clientY = 0) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { clientY, dataTransfer: { setData: vi.fn(), effectAllowed: "", dropEffect: "" } });
    act(() => { el.dispatchEvent(event); });
    return event;
  }
  const row = (index: number) => host.querySelector<HTMLElement>(`[data-testid="v3-plugin"][data-plugin-index="${index}"]`)!;
  const handle = (index: number) => row(index).querySelector<HTMLElement>('[data-testid="v3-plugin-handle"]')!;
  const reorders = () => calls.filter((c) => c.command === "reorder_plugin").map((c) => c.args);

  // The card's entry animation plays once. A reorder moves the card's DOM node, and a moved
  // node restarts a CSS animation unless something turns it off: the card says when it has
  // settled, and shell.css keys `animation: none` on that.
  it("a card is settled once its own entry animation ends, and stays settled when the chain is reordered", () => {
    const snap = chain();
    snap.tracks[0]!.plugins!.forEach((p, i) => { (p as { itemId?: string }).itemId = `item-${i}`; });
    useStore.setState({ snapshot: snap });
    act(() => root.render(React.createElement(MixInspector, { snapshot: snap })));
    expect(row(1).hasAttribute("data-settled")).toBe(false);   // still settling in: the animation may run

    fire(handle(1), "animationend");                           // a child's animation bubbling through is not the card's
    expect(row(1).hasAttribute("data-settled")).toBe(false);
    fire(row(1), "animationend");
    expect(row(1).hasAttribute("data-settled")).toBe(true);
    expect(row(2).hasAttribute("data-settled")).toBe(false);   // each card on its own

    // The same card, moved to the end of the chain: still settled (so nothing replays).
    const moved = chain();
    const [tune, filter, comp] = snap.tracks[0]!.plugins!;
    moved.tracks[0]!.plugins = [{ ...filter!, index: 1 }, { ...comp!, index: 2 }, { ...tune!, index: 3 }];
    useStore.setState({ snapshot: moved });
    act(() => root.render(React.createElement(MixInspector, { snapshot: moved })));
    expect(row(3).textContent).toContain("Tune");
    expect(row(3).hasAttribute("data-settled")).toBe(true);
    expect(row(1).hasAttribute("data-settled")).toBe(false);
  });

  it("dragging a plugin's header below another row moves it there", () => {
    const snap = chain();
    useStore.setState({ snapshot: snap });
    act(() => root.render(React.createElement(MixInspector, { snapshot: snap })));
    expect(handle(1).getAttribute("draggable")).toBe("true");

    fire(handle(1), "dragstart");
    const over = fire(row(3), "dragover", 1);
    expect(over.defaultPrevented).toBe(true);                 // the row accepts the drop
    expect(row(3).getAttribute("data-drop")).toBe("below");   // and shows where it will land
    fire(row(3), "drop", 1);
    expect(reorders()).toEqual([{ trackId: "t1", index: 1, toIndex: 3 }]);
    expect(row(3).hasAttribute("data-drop")).toBe(false);
  });

  it("dragging above the first row moves a plugin to the top", () => {
    const snap = chain();
    useStore.setState({ snapshot: snap });
    act(() => root.render(React.createElement(MixInspector, { snapshot: snap })));
    fire(handle(3), "dragstart");
    fire(row(1), "dragover", -1);
    expect(row(1).getAttribute("data-drop")).toBe("above");
    fire(row(1), "drop", -1);
    expect(reorders()).toEqual([{ trackId: "t1", index: 3, toIndex: 1 }]);
  });

  it("a drop that changes nothing sends nothing, and a drag that did not start here is ignored", () => {
    const snap = chain();
    useStore.setState({ snapshot: snap });
    act(() => root.render(React.createElement(MixInspector, { snapshot: snap })));

    // Something else dragged over the row (a file, a clip): not ours.
    const foreign = fire(row(2), "dragover", 1);
    expect(foreign.defaultPrevented).toBe(false);
    fire(row(2), "drop", 1);

    // Dropped on itself, and dropped just below the row already directly above it.
    fire(handle(2), "dragstart");
    fire(row(2), "drop", 1);
    fire(handle(2), "dragstart");
    fire(row(1), "drop", 1);
    fire(handle(2), "dragend");
    expect(reorders()).toEqual([]);

    // After dragend the row no longer accepts a drop.
    expect(fire(row(3), "dragover", 1).defaultPrevented).toBe(false);
  });

  it("Alt+Up and Alt+Down on a plugin's header move it without a pointer", () => {
    const snap = chain();
    useStore.setState({ snapshot: snap });
    act(() => root.render(React.createElement(MixInspector, { snapshot: snap })));
    const key = (index: number, k: string, altKey: boolean) =>
      act(() => { handle(index).dispatchEvent(new KeyboardEvent("keydown", { key: k, altKey, bubbles: true, cancelable: true })); });

    key(2, "ArrowDown", true);
    key(2, "ArrowUp", true);
    key(1, "ArrowUp", true);      // already first: nothing to move past
    key(3, "ArrowDown", true);    // already last
    key(2, "ArrowDown", false);   // without Alt it is ordinary navigation
    expect(reorders()).toEqual([
      { trackId: "t1", index: 2, toIndex: 3 },
      { trackId: "t1", index: 2, toIndex: 1 },
    ]);
  });

  // ── right-click a plugin's header: Move up / Move down / Remove ──
  describe("plugin row menu", () => {
    const menu = () => host.querySelector<HTMLElement>('[data-testid="v3-context"]');
    const item = (id: "up" | "down" | "remove") => host.querySelector<HTMLButtonElement>(`[data-testid="v3-context-plugin-${id}"]`)!;
    const rightClick = (el: Element) => {
      const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 30, clientY: 40 });
      act(() => { el.dispatchEvent(e); });
      return e;
    };
    const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
    const removes = () => calls.filter((c) => c.command === "remove_plugin").map((c) => c.args);
    const open = () => {
      const snap = chain();
      useStore.setState({ snapshot: snap });
      act(() => root.render(React.createElement(React.Fragment, null,
        React.createElement(MixInspector, { snapshot: snap }), React.createElement(ContextMenu))));
    };

    it("opens from the header only, at the pointer, and takes the native menu's place", () => {
      open();
      expect(menu()).toBeNull();
      // The body of the row (its controls) is not the handle: no plugin menu from there.
      const body = rightClick(row(2));
      expect(body.defaultPrevented).toBe(false);
      expect(menu()).toBeNull();

      const e = rightClick(handle(2));
      expect(e.defaultPrevented).toBe(true);
      expect(useV3.getState().context).toEqual({
        kind: "plugin", x: 30, y: 40, chain: { kind: "track", trackId: "t1" }, index: 2, prevIndex: 1, nextIndex: 3,
      });
      expect(menu()!.getAttribute("data-kind")).toBe("plugin");
      expect([...menu()!.querySelectorAll(".mi span")].map((el) => el.textContent)).toEqual(["Move up", "Move down", "Remove"]);
      expect(item("up").disabled).toBe(false);
      expect(item("down").disabled).toBe(false);
      expect(calls.filter((c) => c.command !== "list_presets")).toEqual([]);   // opening the menu changes nothing
    });

    it("Move up and Move down send one reorder_plugin to the neighbour's chain index, then close", () => {
      open();
      rightClick(handle(2));
      click(item("up"));
      expect(menu()).toBeNull();
      rightClick(handle(2));
      click(item("down"));
      expect(menu()).toBeNull();
      expect(reorders()).toEqual([
        { trackId: "t1", index: 2, toIndex: 1 },
        { trackId: "t1", index: 2, toIndex: 3 },
      ]);
      expect(removes()).toEqual([]);
    });

    it("Move up is disabled on the first plugin and Move down on the last; a disabled item sends nothing", () => {
      open();
      rightClick(handle(1));
      expect(item("up").disabled).toBe(true);
      expect(item("down").disabled).toBe(false);
      click(item("up"));
      expect(menu()).not.toBeNull();        // a disabled item neither runs nor closes

      rightClick(handle(3));
      expect(item("up").disabled).toBe(false);
      expect(item("down").disabled).toBe(true);
      click(item("down"));
      expect(reorders()).toEqual([]);
    });

    it("a chain of one has nowhere to move: both moves disabled, Remove still offered", () => {
      const snap = snapshot();
      useStore.setState({ snapshot: snap });
      act(() => root.render(React.createElement(React.Fragment, null,
        React.createElement(MixInspector, { snapshot: snap }), React.createElement(ContextMenu))));
      rightClick(handle(0));
      expect(item("up").disabled).toBe(true);
      expect(item("down").disabled).toBe(true);
      expect(item("remove").disabled).toBe(false);
    });

    it("Remove sends one remove_plugin for that row and closes", () => {
      open();
      rightClick(handle(3));
      click(item("remove"));
      expect(removes()).toEqual([{ trackId: "t1", index: 3 }]);
      expect(reorders()).toEqual([]);
      expect(menu()).toBeNull();
    });
  });

  // ── the Master row is selected: the inspector is the master bus ──
  describe("master mode", () => {
    const native = (index: number, name: string, extra: Partial<Plugin> = {}) => ({
      index, name, type: name.toLowerCase(), enabled: true, external: false, builtin: true, isInstrument: false, params: [], ...extra,
    }) as unknown as Plugin;
    function masterSnap(plugins: Plugin[] = [native(0, "Tune"), native(1, "Filter"), native(2, "Comp")]): Snapshot {
      const snap = snapshot();
      snap.master = { volumeDb: -3, pan: 0.25, plugins };
      return snap;
    }
    const render = (snap: Snapshot, withMenu = false) => {
      useStore.setState({ snapshot: snap, masterSelected: true });
      act(() => root.render(React.createElement(React.Fragment, null,
        React.createElement(MixInspector, { snapshot: snap }), withMenu ? React.createElement(ContextMenu) : null)));
    };
    const setRange = (input: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      act(() => { input.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    const sent = () => calls.filter((c) => c.command !== "list_presets");

    it("shows the master's level and pan and its chain, and nothing that belongs to a track", () => {
      render(masterSnap());
      const insp = host.querySelector<HTMLElement>('[data-testid="v3-inspector"]')!;
      expect(insp.getAttribute("data-target")).toBe("master");
      expect(insp.hasAttribute("data-track-id")).toBe(false);
      expect(host.querySelector('[data-testid="v3-fader-vol"]')!.textContent).toBe("-3.0 dB");
      expect(host.querySelector('[data-testid="v3-fader-pan"]')!.textContent).toBe("R 25");
      expect([...host.querySelectorAll('[data-testid="v3-plugin"]')].map((el) => el.getAttribute("data-plugin-type")))
        .toEqual(["tune", "filter", "comp"]);
      // Out, In, Sends, Re-Imagine and the track preset are a track's.
      expect(host.querySelector('[aria-label="Output"]')).toBeNull();
      expect(host.querySelector('[aria-label="Input"]')).toBeNull();
      expect(host.querySelector('[data-testid="v3-old-sends"]')).toBeNull();
      expect(host.querySelector('[data-testid="v3-gen"]')).toBeNull();
      expect(host.querySelector('[data-testid="v3-track-preset"]')).toBeNull();
      expect([...host.querySelectorAll(".sec")].map((el) => el.textContent)).toEqual(["Master levels", "Master plugins"]);
      expect(host.textContent).not.toContain("Serum");   // the selected track's own plugin
    });

    it("the faders send set_master_volume and set_master_pan, never a track command", () => {
      render(masterSnap());
      setRange(host.querySelector<HTMLInputElement>('input[aria-label="Vol"]')!, "-6");
      setRange(host.querySelector<HTMLInputElement>('input[aria-label="Pan"]')!, "-0.5");
      expect(sent()).toEqual([
        { command: "set_master_volume", args: { db: -6 } },
        { command: "set_master_pan", args: { pan: -0.5 } },
      ]);
    });

    it("bypass, drag reorder and Alt+Down go to the master commands", () => {
      render(masterSnap());
      act(() => row(1).querySelector<HTMLButtonElement>('[aria-label="Bypass"]')!.click());
      fire(handle(0), "dragstart");
      fire(row(2), "dragover", 1);
      expect(row(2).getAttribute("data-drop")).toBe("below");
      fire(row(2), "drop", 1);
      const key = new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true });
      act(() => { handle(1).dispatchEvent(key); });
      expect(sent()).toEqual([
        { command: "bypass_master_plugin", args: { index: 1, bypassed: true } },
        { command: "reorder_master_plugin", args: { index: 0, toIndex: 2 } },
        { command: "reorder_master_plugin", args: { index: 1, toIndex: 2 } },
      ]);
    });

    it("a drag that began on a track's chain is not accepted by a master row", () => {
      const snap = masterSnap();
      snap.tracks[0]!.plugins = [native(5, "Tune"), native(6, "Filter")];
      useStore.setState({ snapshot: snap, masterSelected: false });
      act(() => root.render(React.createElement(MixInspector, { snapshot: snap })));
      fire(handle(5), "dragstart");                       // a drag on the TRACK's chain
      act(() => useStore.setState({ masterSelected: true }));
      const over = fire(row(1), "dragover", 1);
      expect(over.defaultPrevented).toBe(false);
      fire(row(1), "drop", 1);
      fire(document.body, "dragend");
      expect(sent()).toEqual([]);
    });

    it("the row menu opens on the master chain and its items send the master commands", () => {
      render(masterSnap(), true);
      const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 30, clientY: 40 });
      act(() => { handle(1).dispatchEvent(e); });
      expect(useV3.getState().context).toEqual({
        kind: "plugin", x: 30, y: 40, chain: { kind: "master" }, index: 1, prevIndex: 0, nextIndex: 2,
      });
      const item = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="v3-context-plugin-${id}"]`)!;
      act(() => item("up").click());
      act(() => { handle(1).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
      act(() => item("remove").click());
      act(() => { handle(0).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
      expect(item("up").disabled).toBe(true);
      expect(sent()).toEqual([
        { command: "reorder_master_plugin", args: { index: 1, toIndex: 0 } },
        { command: "remove_master_plugin", args: { index: 1 } },
      ]);
    });

    it("Open Editor on a hosted plugin is open_master_plugin_editor; + Add plugin opens the browser", () => {
      render(masterSnap([{ index: 0, name: "Limiter", type: "VST3", enabled: true, external: true, isInstrument: false, params: [] } as unknown as Plugin]));
      act(() => host.querySelector<HTMLButtonElement>('[data-testid="v3-open-editor"]')!.click());
      expect(sent()).toEqual([{ command: "open_master_plugin_editor", args: { index: 0 } }]);
      act(() => useV3.setState({ pane: "none" }));
      act(() => host.querySelector<HTMLButtonElement>('[data-testid="v3-add-plugin"]')!.click());
      expect(useV3.getState().pane).toBe("plugins");
      act(() => useV3.setState({ pane: "none" }));
    });

    it("a panel that needs a track stands down for every plain control; one that does not is drawn and sets master params", () => {
      const seen: { props?: PanelProps; drawn: string[] } = { drawn: [] };
      const panel = (name: string, needsTrack: boolean): PanelDef => ({
        title: `${name} title`, needsTrack,
        Panel: (props) => { seen.drawn.push(name); if (!needsTrack) seen.props = props; return React.createElement("span", { "data-testid": `panel-${name}` }); },
        Mini: () => React.createElement("span", { "data-testid": `mini-${name}` }),
        summary: () => `${name} summary`,
      });
      PANELS.probeMetered = panel("metered", true);
      PANELS.probePlain = panel("plain", false);
      try {
        const params = [0, 1, 2, 3, 4, 5].map((i) => ({ index: i, name: `P${i}`, value: 0.5, display: `${i} u` }));
        render(masterSnap([
          native(0, "Metered", { type: "probeMetered", params } as Partial<Plugin>),
          native(1, "Plain", { type: "probePlain", params } as Partial<Plugin>),
        ]));
        // needsTrack: no panel, all six parameters as plain rows (not the short list of four), a hint.
        expect(host.querySelector('[data-testid="panel-metered"]')).toBeNull();
        expect(seen.drawn).toEqual(["plain"]);
        expect(row(0).hasAttribute("data-plain")).toBe(true);
        expect(row(0).querySelectorAll('[data-testid="v3-plugin-param"]')).toHaveLength(6);
        expect(row(0).querySelector('[data-testid="v3-plugin-hint"]')!.textContent).toContain("plain controls");
        expect(row(0).querySelector(".hdr .nm")!.textContent).toBe("metered title");   // the title stays
        // A plain row's slider is set_master_plugin_param (a keyboard nudge: no drag, no gesture).
        setRange(row(0).querySelector<HTMLInputElement>('[data-param-index="4"] input')!, "0.75");
        // The other panel is drawn as on a track, and its setParam is the master's, gesture and all.
        expect(row(1).hasAttribute("data-plain")).toBe(false);
        expect(host.querySelector('[data-testid="panel-plain"]')).not.toBeNull();
        expect(seen.props!.trackId).toBe("master");
        expect(seen.props!.run).toBeUndefined();
        act(() => seen.props!.setParam(2, 0.25, { gesture: "ui-x-1" }));
        act(() => seen.props!.setState("mode", "highpass"));        // a track command: goes nowhere on the master
        const params4 = sent().filter((c) => c.command === "set_master_plugin_param").map((c) => c.args);
        expect(params4[0]).toMatchObject({ index: 0, paramIndex: 4, value: 0.75 });
        expect(params4[1]).toEqual({ index: 1, paramIndex: 2, value: 0.25, gesture: "ui-x-1" });
        expect(sent().some((c) => c.command === "set_plugin_state" || c.command === "set_plugin_param")).toBe(false);
        // Minimized: the needsTrack row keeps its summary but not its (metered) thumbnail.
        act(() => row(0).querySelector<HTMLButtonElement>('[data-testid="v3-plugin-minimize"]')!.click());
        act(() => row(1).querySelector<HTMLButtonElement>('[data-testid="v3-plugin-minimize"]')!.click());
        expect(row(0).querySelector('[data-testid="v3-plugin-summary"] .sum')!.textContent).toBe("metered summary");
        expect(host.querySelector('[data-testid="mini-metered"]')).toBeNull();
        expect(host.querySelector('[data-testid="mini-plain"]')).not.toBeNull();
        act(() => row(0).querySelector<HTMLButtonElement>('[data-testid="v3-plugin-minimize"]')!.click());
        act(() => row(1).querySelector<HTMLButtonElement>('[data-testid="v3-plugin-minimize"]')!.click());
      } finally {
        delete PANELS.probeMetered;
        delete PANELS.probePlain;
      }
    });

    it("the same needsTrack panel is drawn on a track", () => {
      PANELS.probeMetered = { needsTrack: true, Panel: () => React.createElement("span", { "data-testid": "panel-metered" }), summary: () => "" };
      try {
        const snap = snapshot();
        snap.tracks[0]!.plugins = [native(0, "Metered", { type: "probeMetered" } as Partial<Plugin>)];
        useStore.setState({ snapshot: snap });
        act(() => root.render(React.createElement(MixInspector, { snapshot: snap })));
        expect(host.querySelector('[data-testid="panel-metered"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="v3-plugin"]')!.hasAttribute("data-plain")).toBe(false);
      } finally {
        delete PANELS.probeMetered;
      }
    });

    it("every panel that calls setState or reads a track's meter rail is marked needsTrack", () => {
      // The flag is the rule (decision 10): these are the panels that use set_plugin_state,
      // the plugin-meter / tuner rail, or the sampler's track commands today.
      const marked = Object.entries(PANELS).filter(([, d]) => d?.needsTrack).map(([type]) => type).sort();
      expect(marked).toEqual(["4osc", "chorus", "compressor", "delay", "highpass", "lowpass", "moshAutoTune", "moshGate", "moshOTT",
        "moshXFeedback", "phaser", "sampler", "softclip"].sort());
    });
  });

  it("hands a panel its track, a run() scoped to that track, and its summary the track", async () => {
    const seen: { props?: PanelProps; ctx?: SummaryContext } = {};
    const def: PanelDef = {
      Panel: (props) => { seen.props = props; return null; },
      summary: (_plugin, ctx) => { seen.ctx = ctx; return "probe summary"; },
    };
    PANELS.probeInstrument = def;
    try {
      const snap = snapshot();
      snap.tracks[0]!.plugins = [{ index: 0, name: "Probe", type: "probeInstrument", enabled: true, external: false, builtin: true, isInstrument: true, params: [] } as unknown as Plugin];
      useStore.setState({ snapshot: snap });
      act(() => root.render(React.createElement(MixInspector, { snapshot: snap })));
      expect(seen.props?.track?.id).toBe("t1");
      expect(seen.props?.trackId).toBe("t1");
      // the row adds THIS track's id to the commands that take one (a panel cannot aim
      // one elsewhere), and leaves the read-only path commands alone
      await act(async () => { await seen.props!.run!("set_drum_pad", { note: 36, gainDb: -3 }); });
      await act(async () => { await seen.props!.run!("clear_drum_pad", { note: 38, trackId: "other" } as never); });
      await act(async () => { await seen.props!.run!("file_peaks", { path: "/a.wav", buckets: 64 }); });
      await act(async () => { await seen.props!.run!("list_drum_kits", {}); });
      expect(calls.slice(-4)).toEqual([
        { command: "set_drum_pad", args: { note: 36, gainDb: -3, trackId: "t1" } },
        { command: "clear_drum_pad", args: { note: 38, trackId: "t1" } },
        { command: "file_peaks", args: { path: "/a.wav", buckets: 64 } },
        { command: "list_drum_kits", args: {} },
      ]);
      // minimized: the summary is given the track too
      const row = host.querySelector<HTMLElement>('[data-testid="v3-plugin"]')!;
      act(() => row.querySelector<HTMLButtonElement>('[data-testid="v3-plugin-minimize"]')!.click());
      expect(row.querySelector('[data-testid="v3-plugin-summary"]')!.textContent).toBe("probe summary");
      expect(seen.ctx?.track?.id).toBe("t1");
      act(() => row.querySelector<HTMLButtonElement>('[data-testid="v3-plugin-minimize"]')!.click());
    } finally {
      delete PANELS.probeInstrument;
    }
  });

  it("an instrument panel that owns its presets replaces the row's preset menu", async () => {
    const exec = vi.fn(async (command: string): Promise<CommandResult> => (command === "list_presets"
      ? { ok: true, command, data: { presets: [{ name: "mosh-bass", file: "/presets/4osc/mosh-bass.json" }] } }
      : { ok: true, command }));
    useStore.setState({ exec });
    const snap = snapshot();
    snap.tracks[0]!.plugins = [{ index: 0, name: "4OSC", type: "4osc", enabled: true, external: false, builtin: true, isInstrument: true, params: [] } as unknown as Plugin];
    useStore.setState({ snapshot: snap });
    await act(async () => { root.render(React.createElement(MixInspector, { snapshot: snap })); });
    expect(host.querySelectorAll('[data-testid="preset-pick"]')).toHaveLength(1);       // the row's own menu
    const original = PANELS["4osc"]!;
    PANELS["4osc"] = { ...original, ownsPresets: true, Panel: () => React.createElement("span", { "data-testid": "own-presets" }) };
    try {
      await act(async () => { root.render(React.createElement(MixInspector, { snapshot: { ...snap } })); });
      expect(host.querySelector('[data-testid="own-presets"]')).not.toBeNull();
      expect(host.querySelectorAll('[data-testid="preset-pick"]')).toHaveLength(0);
    } finally {
      PANELS["4osc"] = original;
    }
  });

  it("pluginDropIndex is the index a plugin ends up at once it has left its old slot", () => {
    expect(pluginDropIndex(1, 3, "below")).toBe(3);
    expect(pluginDropIndex(1, 3, "above")).toBe(2);
    expect(pluginDropIndex(3, 1, "above")).toBe(1);
    expect(pluginDropIndex(3, 1, "below")).toBe(2);
    // No change: onto itself, just below its upper neighbour, just above its lower one.
    expect(pluginDropIndex(2, 2, "above")).toBeNull();
    expect(pluginDropIndex(2, 2, "below")).toBeNull();
    expect(pluginDropIndex(2, 1, "below")).toBeNull();
    expect(pluginDropIndex(2, 3, "above")).toBeNull();
  });
});

// Track-chain presets ("Mosh Clean Lead v0") — the manual entry point in the Plugins group.
describe("v3 Mix inspector — vocal preset", () => {
  const FILE = "/presets/track-chain/mosh-clean-lead-v0.json";
  let host: HTMLDivElement;
  let root: Root;
  let calls: { command: string; args?: Record<string, unknown> }[];
  let applyResult: CommandResult;

  function vocalSnapshot(over: Partial<Track> = {}, recording = false): Snapshot {
    const track = {
      id: "vox", index: 0, name: "Vox", type: "audio", volumeDb: 0, pan: 0,
      mute: false, solo: false, clips: [], plugins: [], ...over,
    } as unknown as Track;
    const second = {
      id: "beat", index: 1, name: "Beat", type: "audio", volumeDb: 0, pan: 0,
      mute: false, solo: false, clips: [], plugins: [],
    } as unknown as Track;
    return {
      schemaVersion: 1, session: { sampleRate: 48000, tempo: 120, length: 16 },
      transport: { recording, playing: false, positionSec: 0 }, tracks: [track, second],
    } as unknown as Snapshot;
  }

  async function mount(snap: Snapshot, selectedTrackId: string | null = "vox") {
    await act(async () => {
      useStore.setState({ snapshot: snap, selectedTrackId });
      root.render(React.createElement(MixInspector, { snapshot: snap }));
    });
  }
  // The Preset button (TrackPresetMenu.tsx; its own behaviour is TrackPresetMenu.test.ts).
  const picker = () => host.querySelector<HTMLButtonElement>('[data-testid="v3-track-preset"]');
  const openMenu = async () => { await act(async () => { picker()!.click(); }); };
  const applyRows = () => [...host.querySelectorAll<HTMLButtonElement>('[data-testid="v3-track-preset-apply"]')];

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    calls = [];
    applyResult = { ok: true, command: "apply_track_preset" };
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    useStore.setState({
      waveInputs: null, midiInputs: null, trackOutputs: null,
      exec: vi.fn(async (command: string, args?: Record<string, unknown>): Promise<CommandResult> => {
        calls.push({ command, args });
        if (command === "list_presets")
          return { ok: true, command, data: { presets: [{ plugin: "track-chain", name: "mosh-clean-lead-v0", file: FILE, source: "bundled" }] } };
        if (command === "apply_track_preset") return applyResult;
        return { ok: true, command };
      }),
      loadRouting: vi.fn(async () => {}),
      loadMidiInputs: vi.fn(async () => {}),
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("offers the bundled preset on the selected audio track and applies it to THAT track id", async () => {
    await mount(vocalSnapshot());
    expect(calls).toContainEqual({ command: "list_presets", args: { plugin: "track-chain" } });
    const button = picker();
    expect(button).not.toBeNull();
    expect(button!.textContent).toBe("Preset");
    expect(button!.disabled).toBe(false);
    await openMenu();
    expect(applyRows().map((b) => b.textContent)).toEqual(["Mosh Clean Lead v0"]);

    await act(async () => { applyRows()[0]!.click(); });
    expect(calls).toContainEqual({ command: "apply_track_preset", args: { trackId: "vox", file: FILE } });
    expect(host.querySelector('[data-testid="v3-track-preset-error"]')).toBeNull();
  });

  it("is not offered when no track is selected — the inspector's first-track fallback must not carry a preset", async () => {
    await mount(vocalSnapshot(), null);
    expect(host.querySelector('[data-testid="v3-inspector"]')!.getAttribute("data-track-id")).toBe("vox"); // the fallback IS showing
    expect(picker()).toBeNull();
    await mount(vocalSnapshot(), "gone");                 // a stale selection is not a selection either
    expect(picker()).toBeNull();
  });

  it("is not offered on tracks the engine would refuse", async () => {
    const synth = { index: 0, name: "4OSC", type: "4osc", enabled: true, external: false, builtin: true, isInstrument: true, params: [] } as unknown as Plugin;
    for (const over of [{ isInstrument: true }, { plugins: [synth] }, { type: "drum" }, { isReturn: true }, { isGroup: true }, { frozen: true }] as Partial<Track>[]) {
      await mount(vocalSnapshot(over));
      expect(picker()).toBeNull();
      expect(acceptsTrackPreset(vocalSnapshot(over).tracks[0]!)).toBe(false);
    }
    expect(acceptsTrackPreset(vocalSnapshot().tracks[0]!)).toBe(true);
  });

  // Re-specified for the menu: the button stays live while recording (saving a chain is
  // allowed then); it is APPLYING a preset that is disabled, with the reason.
  it("applying is disabled, with the reason, while recording", async () => {
    await mount(vocalSnapshot({}, true));
    expect(picker()!.disabled).toBe(false);
    await openMenu();
    expect(applyRows()).toHaveLength(1);
    expect(applyRows()[0]!.disabled).toBe(true);
    expect(applyRows()[0]!.title).toMatch(/Stop recording/);
    expect(host.querySelector('[data-testid="v3-track-preset-recording"]')!.textContent).toMatch(/Stop recording/);
    await act(async () => { applyRows()[0]!.click(); });
    expect(calls.some((c) => c.command === "apply_track_preset")).toBe(false);
  });

  it("shows the engine's refusal when an apply fails", async () => {
    applyResult = { ok: false, command: "apply_track_preset", error: "cannot apply a preset while recording -- stop recording first" };
    await mount(vocalSnapshot());
    await openMenu();
    await act(async () => { applyRows()[0]!.click(); });
    const alert = host.querySelector('[data-testid="v3-track-preset-error"]');
    expect(alert?.getAttribute("role")).toBe("alert");
    expect(alert?.textContent).toMatch(/while recording/);
  });

  it("a preset's rows name the preset; a compressor, preset or not, gets its panel with every control reachable", async () => {
    const params = (n: number) => Array.from({ length: n }, (_, i) => ({ index: i, name: `P${i}`, value: 0.5, display: `${i} dB` }));
    const tag = (stage: number) => ({ id: "mosh.clean-lead", name: "Mosh Clean Lead v0", revision: 0, stage });
    const plugins = [
      { index: 0, name: "Compressor", type: "compressor", enabled: true, external: false, builtin: true, isInstrument: false, params: params(6) },
      { index: 1, name: "High-Pass", type: "highpass", enabled: true, external: false, builtin: true, isInstrument: false, params: params(1), preset: tag(0) },
      { index: 2, name: "Compressor", type: "compressor", enabled: true, external: false, builtin: true, isInstrument: false, params: params(6), preset: tag(1) },
    ] as unknown as Plugin[];
    await mount(vocalSnapshot({ plugins }));
    const row = (i: number) => host.querySelector<HTMLElement>(`[data-testid="v3-plugin"][data-plugin-index="${i}"]`)!;
    expect(row(0).querySelector('[data-testid="v3-plugin-preset"]')).toBeNull();
    expect(row(1).querySelector('[data-testid="v3-plugin-preset"]')!.textContent).toBe("Preset: Mosh Clean Lead v0");
    // Both compressors draw the compressor panel instead of plain sliders: the threshold is
    // a handle on the curve, then ratio, attack, release and makeup dials (the inert
    // sidechain gain sits behind "more"). So every control the preset set is on screen.
    for (const i of [0, 2]) {
      expect(row(i).querySelector('[data-testid="pp-compressor"]')).not.toBeNull();
      expect(row(i).querySelectorAll('input[type="range"]')).toHaveLength(0);
      const sliders = [...row(i).querySelectorAll('[role="slider"]')].map((el) => el.getAttribute("aria-label"));
      expect(sliders).toEqual(expect.arrayContaining(["Threshold", "Ratio", "Attack", "Release", "Makeup"]));
    }
    expect(row(2).querySelector('[data-testid="pp-compressor-more"]')).not.toBeNull();
    // A type with no panel of its own keeps the plain rows: the high-pass has one now, so
    // that rule is pinned in the panels' own tests and in pluginParams.test.ts.
    // the existing per-row bypass still drives bypass_plugin on the owned row
    await act(async () => { row(2).querySelector<HTMLButtonElement>('button[aria-label="Bypass"]')!.click(); });
    expect(calls).toContainEqual({ command: "bypass_plugin", args: { trackId: "vox", index: 2, bypassed: true } });
  });

  it("labels a library file stem as a name", () => {
    expect(trackPresetLabel("mosh-clean-lead-v0")).toBe("Mosh Clean Lead v0");
    expect(trackPresetLabel("mosh-telephone-v12")).toBe("Mosh Telephone v12");
  });
});

// PR2 decision 6 — the owner: "the input ('In') setting on the vocal track doesn't actually
// change anything". The menu now says when a choice is only saved, and where a paired Lead's
// takes are recorded.
describe("v3 Mix inspector: the In menu on a vocal pair", () => {
  let host: HTMLDivElement;
  let root: Root;
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  let reply: (command: string, args?: Record<string, unknown>) => CommandResult;

  const WAVE = [
    { deviceID: "in-1-2", name: "Input 1-2", enabled: true, isStereoPair: true },
    { deviceID: "in-5", name: "Input 5", enabled: false, isStereoPair: false },
  ];
  function pairSnapshot(leadInput?: Track["input"], loop: boolean = true): Snapshot {
    const mk = (id: string, name: string, input?: Track["input"]) => ({
      id, index: 0, name, type: "audio", volumeDb: 0, pan: 0, mute: false, solo: false,
      clips: [], plugins: [], isInstrument: false, ...(input ? { input } : {}),
    }) as unknown as Track;
    return {
      schemaVersion: 1, session: { sampleRate: 48000, tempo: 120, length: 16 },
      tracks: [mk("lead", "Lead vocal", leadInput), mk("takes", "Lead vocal \u00b7 Takes", leadInput), mk("adlib", "Ad-libs")],
      ...(loop ? { loop: { engaged: true, phase: "idle", leadTrackId: "lead", takesTrackId: "takes" } } : {}),
    } as unknown as Snapshot;
  }
  const render = (snap: Snapshot, selected = "lead") => {
    act(() => { useStore.setState({ snapshot: snap, selectedTrackId: selected }); });
    act(() => root.render(React.createElement(MixInspector, { snapshot: snap })));
  };
  const hint = () => host.querySelector('[data-testid="v3-input-hint"]')?.textContent ?? null;
  const caption = () => host.querySelector('[data-testid="v3-input-records-to"]')?.textContent ?? null;
  const select = () => host.querySelector<HTMLSelectElement>('select[aria-label="Input"]')!;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    calls.length = 0;
    reply = (command) => ({ ok: true, command });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    useStore.setState({
      masterSelected: false,
      waveInputs: WAVE,
      midiInputs: null,
      trackOutputs: null,
      transport: { ...useStore.getState().transport, recording: false },
      exec: vi.fn(async (command: string, args?: Record<string, unknown>): Promise<CommandResult> => {
        calls.push({ command, args });
        return reply(command, args);
      }),
      loadRouting: vi.fn(async () => {}),
      loadMidiInputs: vi.fn(async () => {}),
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("says where a paired Lead records, and nothing of the kind on any other track", () => {
    render(pairSnapshot());
    expect(caption()).toBe("Records to Lead vocal \u00b7 Takes");
    render(pairSnapshot(), "takes");
    expect(caption()).toBeNull();
    render(pairSnapshot(), "adlib");
    expect(caption()).toBeNull();
    render(pairSnapshot(undefined, false));   // a song with no loop pair
    expect(caption()).toBeNull();
  });

  it("shows no hint while the choice is live, or on an engine that does not report it", () => {
    render(pairSnapshot({ deviceID: "in-1-2", name: "Input 1-2", applied: true }));
    expect(hint()).toBeNull();
    render(pairSnapshot({ deviceID: "in-1-2", name: "Input 1-2" }));
    expect(hint()).toBeNull();
    render(pairSnapshot());
    expect(hint()).toBeNull();
  });

  it("says a stored choice is not active, with the reason read off the input list", () => {
    render(pairSnapshot({ deviceID: "in-gone", applied: false }));
    expect(hint()).toBe("Saved, not active yet: that input is not connected");
    render(pairSnapshot({ deviceID: "in-5", name: "Input 5", applied: false }));
    expect(hint()).toBe("Saved, not active yet: that input is switched off");
    render(pairSnapshot({ deviceID: "in-1-2", name: "Input 1-2", applied: false }));
    expect(hint()).toBe("Saved, not active yet: it opens when the track is armed");
  });

  it("uses the engine's own reason for the choice just made, and drops it for another choice", async () => {
    reply = (command, args) => command === "set_track_input"
      ? { ok: true, command, data: { trackId: "lead", deviceID: args!.deviceID, applied: false, reason: "audio is not running" } }
      : { ok: true, command };
    render(pairSnapshot({ deviceID: "in-1-2", name: "Input 1-2", applied: true }));
    await act(async () => {
      select().value = "in-5";
      select().dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(calls).toContainEqual({ command: "set_track_input", args: { trackId: "lead", deviceID: "in-5" } });
    // The snapshot the engine publishes next carries the same fact.
    render(pairSnapshot({ deviceID: "in-5", name: "Input 5", applied: false }));
    expect(hint()).toBe("Saved, not active yet: audio is not running");
    // A later snapshot with a different stored choice is not described by that old reason.
    render(pairSnapshot({ deviceID: "in-gone", applied: false }));
    expect(hint()).toBe("Saved, not active yet: that input is not connected");
  });

  it("an applied choice clears the note", async () => {
    reply = (command, args) => command === "set_track_input"
      ? { ok: true, command, data: { trackId: "lead", deviceID: args!.deviceID, applied: true, appliedTo: "takes", mirroredTo: "takes" } }
      : { ok: true, command };
    render(pairSnapshot({ deviceID: "in-5", name: "Input 5", applied: false }));
    expect(hint()).not.toBeNull();
    await act(async () => {
      select().value = "in-1-2";
      select().dispatchEvent(new Event("change", { bubbles: true }));
    });
    render(pairSnapshot({ deviceID: "in-1-2", name: "Input 1-2", applied: true }));
    expect(hint()).toBeNull();
  });

  it("the menu is off while a take rolls (the engine refuses the change)", () => {
    render(pairSnapshot());
    expect(select().disabled).toBe(false);
    act(() => { useStore.setState({ transport: { ...useStore.getState().transport, recording: true } }); });
    expect(select().disabled).toBe(true);
    expect(select().title).toBe("Stop recording before changing the input");
  });
});
