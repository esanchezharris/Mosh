// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetMockForTests, mockExecute, mockSnapshot } from "../bridge.mock";
import { escapeStackDepth } from "../hooks/escapeStack";
import { useStore } from "../store";
import type { CommandResult, Plugin, Snapshot } from "../types";
import { TrackPresetMenu, presetTitle, saveBlocker, trackPresetLabel, type TrackPresetEntry } from "./TrackPresetMenu";

// The inspector's Preset menu. Two engines stand behind it here:
//   - the in-memory mock (bridge.mock.ts), which mirrors the native commands' contract, for
//     the flows where what the engine answers matters (save, Replace, defaults, delete);
//   - a scripted one, for answers the mock cannot be made to give.
// Every assertion reads the commands that were sent or what the menu renders.

type Call = { command: string; args: Record<string, unknown> };

const CLEAN = "/presets/track-chain/mosh-clean-lead-v0.json";
const TUNED = "/presets/track-chain/mosh-tuned-lead-v0.json";
const fx = (over: Partial<Plugin> = {}): Plugin =>
  ({ index: 0, name: "Compressor", type: "compressor", enabled: true, external: false, builtin: true, isInstrument: false, params: [], ...over }) as unknown as Plugin;

describe("trackPresetLabel / presetTitle / saveBlocker", () => {
  it("a file stem reads as a title, and a saved name wins over it", () => {
    expect(trackPresetLabel("mosh-clean-lead-v0")).toBe("Mosh Clean Lead v0");
    expect(presetTitle({ name: "user.my-vox", title: "My Vox!" })).toBe("My Vox!");
    expect(presetTitle({ name: "mosh-tuned-lead-v0" })).toBe("Mosh Tuned Lead v0");
    expect(presetTitle({ name: "mosh-tuned-lead-v0", title: "  " })).toBe("Mosh Tuned Lead v0");
  });

  it("Save is held back, with the reason, for an empty chain or one holding a plugin a preset cannot carry", () => {
    expect(saveBlocker([])).toMatch(/nothing to save/);
    expect(saveBlocker([fx()])).toBeNull();
    expect(saveBlocker([fx(), fx({ name: "Serum FX", external: true, builtin: false })]))
      .toBe("Serum FX is a third-party plugin. Presets hold Mosh's built-in effects only.");
    expect(saveBlocker([fx({ name: "Voice model", rave: {} as Plugin["rave"] })])).toMatch(/^Voice model can't be saved in a preset/);
  });
});

describe("TrackPresetMenu", () => {
  let host: HTMLDivElement;
  let root: Root;
  let calls: Call[];

  const el = <T extends HTMLElement = HTMLElement>(id: string, within: ParentNode = host) => within.querySelector<T>(`[data-testid="${id}"]`);
  const all = <T extends HTMLElement = HTMLElement>(id: string, within: ParentNode = host) => [...within.querySelectorAll<T>(`[data-testid="${id}"]`)];
  const must = <T extends HTMLElement = HTMLElement>(id: string, within: ParentNode = host): T => {
    const found = el<T>(id, within);
    if (!found) throw new Error(`missing [data-testid="${id}"]`);
    return found;
  };
  const settle = async () => { for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  const click = async (target: HTMLElement) => { await act(async () => { target.click(); }); await settle(); };
  const type = async (value: string) => {
    const input = must<HTMLInputElement>("v3-track-preset-name");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const pressEnter = async () => {
    await act(async () => { must("v3-track-preset-name").closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await settle();
  };
  const escape = async () => {
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    await settle();
  };
  const sent = (command: string) => calls.filter((c) => c.command === command).map((c) => c.args);
  const rowFor = (title: string) => {
    const found = all("v3-track-preset-row").find((r) => must("v3-track-preset-apply", r).querySelector(".nm")!.textContent === title);
    if (!found) throw new Error(`no preset row titled ${title}`);
    return found;
  };
  const titles = (group: string) => all("v3-track-preset-apply", host.querySelector(`[data-group="${group}"]`) ?? document.createElement("div"))
    .map((b) => b.querySelector(".nm")!.textContent);
  const chips = (title: string) => all("v3-track-preset-chip", rowFor(title)).map((c) => c.textContent);

  /** Mount against a scripted engine. */
  async function mountScripted(answer: (call: Call) => CommandResult | undefined, props: { trackId?: string; recording?: boolean; plugins?: Plugin[] } = {}) {
    useStore.setState({
      exec: vi.fn(async (command: string, args: Record<string, unknown> = {}): Promise<CommandResult> => {
        const call = { command, args };
        calls.push(call);
        return answer(call) ?? { ok: true, command };
      }) as never,
    });
    await act(async () => {
      root.render(React.createElement(TrackPresetMenu, { trackId: props.trackId ?? "vox", recording: props.recording ?? false, plugins: props.plugins ?? [fx()] }));
    });
    await settle();
  }
  const listing = (presets: TrackPresetEntry[]) => (call: Call): CommandResult | undefined =>
    call.command === "list_presets" ? { ok: true, command: call.command, data: { presets } } : undefined;
  const BUNDLED: TrackPresetEntry[] = [
    { name: "mosh-clean-lead-v0", file: CLEAN, source: "bundled", id: "mosh.clean-lead", title: "Mosh Clean Lead v0", valid: true, defaultFor: [] },
    { name: "mosh-tuned-lead-v0", file: TUNED, source: "bundled" },   // an older engine: no id, no title
  ];

  /** Mount against the mock engine, on a fresh audio track carrying the Clean Lead chain. */
  async function mountOnMock(): Promise<{ trackId: string; rack: () => Promise<Plugin[]>; remount: () => Promise<void> }> {
    const run = async (command: string, args: Record<string, unknown> = {}): Promise<CommandResult> => {
      calls.push({ command, args });
      return mockExecute<CommandResult>({ command, args });
    };
    const made = await mockExecute<CommandResult>({ command: "create_track", args: { name: "Vox" } });
    const trackId = (made.data as { trackId: string }).trackId;
    await mockExecute<CommandResult>({ command: "apply_track_preset", args: { trackId, file: CLEAN } });
    const rack = async () => (await mockSnapshot<Snapshot>()).tracks.find((t) => t.id === trackId)!.plugins ?? [];
    useStore.setState({ exec: vi.fn(run) as never });
    const remount = async () => {
      const plugins = await rack();
      await act(async () => { root.render(React.createElement(TrackPresetMenu, { trackId, recording: false, plugins })); });
      await settle();
    };
    await remount();
    return { trackId, rack, remount };
  }
  const saveAs = async (name: string) => {
    await click(must("v3-track-preset-save"));
    await type(name);
    await click(must("v3-track-preset-save-ok"));
  };

  const initialStore = useStore.getState();
  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    __resetMockForTests();
    calls = [];
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
    useStore.setState(initialStore, true);
    __resetMockForTests();
    vi.restoreAllMocks();
  });

  // ── the button and the list ─────────────────────────────────────────────────────────
  it("the button says Preset and is there with zero presets, so Save is always reachable", async () => {
    await mountScripted(listing([]));
    const button = must<HTMLButtonElement>("v3-track-preset");
    expect(button.textContent).toBe("Preset");
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(el("v3-track-preset-menu")).toBeNull();
    await click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    // Re-specified 2026-12-03: a disclosure showing a labelled group of buttons, not an ARIA
    // menu (it has no arrow-key movement, and holds a form).
    expect(must("v3-track-preset-menu").getAttribute("role")).toBe("group");
    expect(must("v3-track-preset-menu").getAttribute("aria-label")).toBe("Track presets");
    expect(button.getAttribute("aria-controls")).toBe(must("v3-track-preset-menu").id);
    expect(button.hasAttribute("aria-haspopup")).toBe(false);
    expect(must("v3-track-preset-empty").textContent).toBe("No presets yet.");
    expect(all("v3-track-preset-row")).toHaveLength(0);
    expect(must<HTMLButtonElement>("v3-track-preset-save").disabled).toBe(false);
  });

  it("a listing that fails still leaves the button and Save", async () => {
    await mountScripted((call) => (call.command === "list_presets" ? { ok: false, command: call.command, error: "disk" } : undefined));
    await click(must("v3-track-preset"));
    expect(must<HTMLButtonElement>("v3-track-preset-save").disabled).toBe(false);
  });

  it("lists Mosh's presets and the user's own in two groups, by the name each was saved under", async () => {
    await mountScripted(listing([...BUNDLED,
      { name: "user.my-vox", file: "/u/track-chain/user.my-vox.json", source: "user", id: "user.my-vox", title: "My Vox!", valid: true, defaultFor: ["lead"] }]));
    await click(must("v3-track-preset"));
    expect(calls.filter((c) => c.command === "list_presets").every((c) => c.args.plugin === "track-chain")).toBe(true);
    expect(titles("Mosh")).toEqual(["Mosh Clean Lead v0", "Mosh Tuned Lead v0"]);
    expect(titles("Yours")).toEqual(["My Vox!"]);
    expect(chips("My Vox!")).toEqual(["Lead default"]);
    expect(chips("Mosh Clean Lead v0")).toEqual([]);
    expect(rowFor("My Vox!").dataset.source).toBe("user");
    expect(rowFor("Mosh Clean Lead v0").dataset.source).toBe("bundled");
  });

  it("with no presets of the user's own there is no Yours group", async () => {
    await mountScripted(listing(BUNDLED));
    await click(must("v3-track-preset"));
    expect(all("v3-track-preset-group").map((g) => g.dataset.group)).toEqual(["Mosh"]);
  });

  // ── apply ───────────────────────────────────────────────────────────────────────────
  it("a row applies that preset to THIS track and closes the menu", async () => {
    await mountScripted(listing(BUNDLED), { trackId: "lead-7" });
    await click(must("v3-track-preset"));
    await click(must("v3-track-preset-apply", rowFor("Mosh Tuned Lead v0")));
    expect(sent("apply_track_preset")).toEqual([{ trackId: "lead-7", file: TUNED }]);
    expect(el("v3-track-preset-menu")).toBeNull();
    expect(el("v3-track-preset-error")).toBeNull();
  });

  it("a refused apply shows the engine's words inline and keeps the menu open", async () => {
    await mountScripted((call) => listing(BUNDLED)(call)
      ?? (call.command === "apply_track_preset" ? { ok: false, command: call.command, error: "this track hosts an instrument" } : undefined));
    await click(must("v3-track-preset"));
    await click(must("v3-track-preset-apply", rowFor("Mosh Clean Lead v0")));
    const alert = must("v3-track-preset-error");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toBe("this track hosts an instrument");
    expect(el("v3-track-preset-menu")).not.toBeNull();
  });

  it("while recording, applying is disabled with the reason, and saving is not", async () => {
    await mountScripted(listing(BUNDLED), { recording: true });
    await click(must("v3-track-preset"));
    const apply = must<HTMLButtonElement>("v3-track-preset-apply", rowFor("Mosh Clean Lead v0"));
    expect(apply.disabled).toBe(true);
    expect(apply.title).toBe("Stop recording to apply a preset");
    expect(must("v3-track-preset-recording").textContent).toBe("Stop recording to apply a preset.");
    await click(apply);
    expect(sent("apply_track_preset")).toEqual([]);
    expect(must<HTMLButtonElement>("v3-track-preset-save").disabled).toBe(false);
  });

  it("a preset file that no longer reads cannot be applied or made a default, and can still be deleted", async () => {
    await mountScripted(listing([{ name: "user.old", file: "/u/track-chain/user.old.json", source: "user", valid: false, error: "bad schema" }]));
    await click(must("v3-track-preset"));
    const row = rowFor("User.old");
    expect(must<HTMLButtonElement>("v3-track-preset-apply", row).disabled).toBe(true);
    expect(must("v3-track-preset-broken", row).textContent).toContain("bad schema");
    await click(must("v3-track-preset-more", row));
    expect(must<HTMLButtonElement>("v3-track-preset-default-lead", row).disabled).toBe(true);
    await click(must("v3-track-preset-delete", row));
    await click(must("v3-track-preset-delete-confirm", row));
    expect(sent("delete_track_preset")).toEqual([{ file: "/u/track-chain/user.old.json" }]);
  });

  // ── save ────────────────────────────────────────────────────────────────────────────
  it("Save names the chain in an inline field (no dialog), saves it, and lists it under Yours", async () => {
    const prompt = vi.spyOn(window, "prompt").mockReturnValue(null);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { trackId, rack } = await mountOnMock();
    const before = JSON.stringify(await rack());
    await click(must("v3-track-preset"));
    expect(titles("Yours")).toEqual([]);                                  // baseline: nothing saved yet
    await click(must("v3-track-preset-save"));
    const input = must<HTMLInputElement>("v3-track-preset-name");
    expect(input.maxLength).toBe(64);
    expect(document.activeElement).toBe(input);
    expect(must<HTMLButtonElement>("v3-track-preset-save-ok").disabled).toBe(true);   // nothing typed
    await type("  My Vox  ");
    await pressEnter();
    expect(sent("save_track_preset")).toEqual([{ trackId, name: "My Vox" }]);
    expect(must("v3-track-preset-note").textContent).toBe("Saved “My Vox”.");
    expect(el("v3-track-preset-name")).toBeNull();                        // the field went away
    expect(titles("Yours")).toEqual(["My Vox"]);                          // re-listed, without reopening
    expect(JSON.stringify(await rack())).toBe(before);                    // the song did not change
    expect(prompt).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("a taken name is the engine's call: Replace appears from its exists flag and resends with overwrite", async () => {
    const { trackId } = await mountOnMock();
    await click(must("v3-track-preset"));
    await saveAs("My Vox");
    // A different string that the engine files under the same name.
    await saveAs("my vox!");
    expect(el("v3-track-preset-error")).toBeNull();                       // not an error: a question
    expect(must("v3-track-preset-replace-ask").textContent).toBe("Replace “My Vox”?");
    expect(el("v3-track-preset-save-ok")).toBeNull();
    expect(sent("save_track_preset")).toEqual([{ trackId, name: "My Vox" }, { trackId, name: "my vox!" }]);

    await click(must("v3-track-preset-replace"));
    expect(sent("save_track_preset")[2]).toEqual({ trackId, name: "my vox!", overwrite: true });
    expect(must("v3-track-preset-note").textContent).toBe("Replaced “my vox!”.");
    expect(titles("Yours")).toEqual(["my vox!"]);                         // one preset, renamed; not two
  });

  it("typing a new name takes the Replace question back", async () => {
    await mountOnMock();
    await click(must("v3-track-preset"));
    await saveAs("My Vox");
    await saveAs("My Vox");
    expect(el("v3-track-preset-replace")).not.toBeNull();
    await type("Other");
    expect(el("v3-track-preset-replace")).toBeNull();
    await click(must("v3-track-preset-save-ok"));
    expect(titles("Yours")).toEqual(["My Vox", "Other"]);
  });

  it("an error without the exists flag is shown as an error, never as Replace, even when a listed preset has that name", async () => {
    await mountScripted((call) => listing([{ name: "user.my-vox", file: "/u/x.json", source: "user", title: "My Vox" }])(call)
      ?? (call.command === "save_track_preset" ? { ok: false, command: call.command, error: "Can't save: Threshold on Compressor is automated" } : undefined));
    await click(must("v3-track-preset"));
    await saveAs("My Vox");
    expect(must("v3-track-preset-error").textContent).toBe("Can't save: Threshold on Compressor is automated");
    expect(el("v3-track-preset-replace")).toBeNull();
    expect(must<HTMLInputElement>("v3-track-preset-name").value).toBe("My Vox");   // still there to fix and retry
  });

  it("Save is disabled, with the reason, for an empty chain and for a third-party plugin", async () => {
    await mountScripted(listing(BUNDLED), { plugins: [] });
    await click(must("v3-track-preset"));
    expect(must<HTMLButtonElement>("v3-track-preset-save").disabled).toBe(true);
    expect(must("v3-track-preset-save-why").textContent).toMatch(/nothing to save/);
    await act(async () => { root.render(React.createElement(TrackPresetMenu, { trackId: "vox", recording: false, plugins: [fx({ name: "Serum FX", external: true })] })); });
    expect(must<HTMLButtonElement>("v3-track-preset-save").disabled).toBe(true);
    expect(must("v3-track-preset-save-why").textContent).toContain("Serum FX is a third-party plugin");
    await act(async () => { root.render(React.createElement(TrackPresetMenu, { trackId: "vox", recording: false, plugins: [fx()] })); });
    expect(must<HTMLButtonElement>("v3-track-preset-save").disabled).toBe(false);
    expect(el("v3-track-preset-save-why")).toBeNull();
  });

  // ── Escape and outside clicks ───────────────────────────────────────────────────────
  it("Escape backs out one level at a time: the name field, then the menu", async () => {
    await mountScripted(listing(BUNDLED));
    expect(escapeStackDepth()).toBe(0);
    await click(must("v3-track-preset"));
    await click(must("v3-track-preset-save"));
    await type("Half typed");
    await escape();
    expect(el("v3-track-preset-name")).toBeNull();
    expect(el("v3-track-preset-menu")).not.toBeNull();
    expect(sent("save_track_preset")).toEqual([]);
    await escape();
    expect(el("v3-track-preset-menu")).toBeNull();
    expect(escapeStackDepth()).toBe(0);
    // and the half-typed name is not waiting in the field next time
    await click(must("v3-track-preset"));
    await click(must("v3-track-preset-save"));
    expect(must<HTMLInputElement>("v3-track-preset-name").value).toBe("");
  });

  it("closing hands keyboard focus back: Escape and applying to the Preset button, leaving the name field to the Save entry", async () => {
    await mountScripted(listing(BUNDLED));
    const button = must<HTMLButtonElement>("v3-track-preset");

    // Escape from a row
    await click(button);
    must("v3-track-preset-apply", rowFor("Mosh Clean Lead v0")).focus();
    await escape();
    expect(el("v3-track-preset-menu")).toBeNull();
    expect(document.activeElement).toBe(button);

    // applying a row
    button.blur();
    await click(button);
    const apply = must("v3-track-preset-apply", rowFor("Mosh Clean Lead v0"));
    apply.focus();
    await click(apply);
    expect(el("v3-track-preset-menu")).toBeNull();
    expect(document.activeElement).toBe(button);

    // the name field: Escape leaves it for the Save entry, a second Escape for the button
    await click(button);
    await click(must("v3-track-preset-save"));
    expect(document.activeElement).toBe(must("v3-track-preset-name"));
    await escape();
    expect(document.activeElement).toBe(must("v3-track-preset-save"));
    await escape();
    expect(document.activeElement).toBe(button);

    // a successful save unmounts the field: focus lands on the Save entry, not the page
    await click(button);
    await click(must("v3-track-preset-save"));
    await type("Kept");
    await pressEnter();
    expect(el("v3-track-preset-name")).toBeNull();
    expect(document.activeElement).toBe(must("v3-track-preset-save"));

    // a press outside closes without pulling focus back to the button
    const elsewhere = document.createElement("button");
    document.body.appendChild(elsewhere);
    must("v3-track-preset-save").focus();
    elsewhere.focus();
    await act(async () => { elsewhere.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(el("v3-track-preset-menu")).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });

  it("nothing in it claims to be a menu item, and a default toggle is a pressed button", async () => {
    await mountScripted(listing([{ ...BUNDLED[0]!, defaultFor: ["lead"] }]));
    await click(must("v3-track-preset"));
    await click(must("v3-track-preset-more", rowFor("Mosh Clean Lead v0")));
    expect(host.querySelectorAll('[role="menu"], [role="menuitem"]')).toHaveLength(0);
    const lead = must("v3-track-preset-default-lead"), adlibs = must("v3-track-preset-default-adlibs");
    expect([lead.tagName, lead.getAttribute("role"), lead.getAttribute("aria-pressed")]).toEqual(["BUTTON", null, "true"]);
    expect(adlibs.getAttribute("aria-pressed")).toBe("false");
  });

  it("a press outside the menu closes it; a press inside does not", async () => {
    await mountScripted(listing(BUNDLED));
    await click(must("v3-track-preset"));
    await act(async () => { must("v3-track-preset-menu").dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(el("v3-track-preset-menu")).not.toBeNull();
    await act(async () => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(el("v3-track-preset-menu")).toBeNull();
  });

  // ── defaults ────────────────────────────────────────────────────────────────────────
  it("Use as default toggles per role: the command names the role and the file, then null to stop", async () => {
    await mountOnMock();
    await click(must("v3-track-preset"));
    await saveAs("My Vox");
    const file = rowFor("My Vox").dataset.file!;
    expect(chips("My Vox")).toEqual([]);                                  // baseline
    await click(must("v3-track-preset-more", rowFor("My Vox")));
    const lead = () => must<HTMLButtonElement>("v3-track-preset-default-lead", rowFor("My Vox"));
    expect(lead().textContent).toBe("Use as default for Lead vocal");
    expect(lead().getAttribute("aria-pressed")).toBe("false");

    await click(lead());
    expect(sent("set_default_track_preset")).toEqual([{ role: "lead", file }]);
    expect(chips("My Vox")).toEqual(["Lead default"]);
    expect(lead().textContent).toBe("Stop using as default for Lead vocal");
    expect(lead().getAttribute("aria-pressed")).toBe("true");
    expect(must("v3-track-preset-note").textContent).toBe("New songs start Lead vocal with My Vox.");

    await click(must("v3-track-preset-default-adlibs", rowFor("My Vox")));
    expect(sent("set_default_track_preset")[1]).toEqual({ role: "adlibs", file });
    expect(chips("My Vox")).toEqual(["Lead default", "Ad-libs default"]);

    await click(lead());
    expect(sent("set_default_track_preset")[2]).toEqual({ role: "lead", file: null });
    expect(chips("My Vox")).toEqual(["Ad-libs default"]);
    // The mock really holds it: a fresh listing says the same.
    const listed = (await mockExecute<CommandResult>({ command: "list_presets", args: { plugin: "track-chain" } })).data as { presets: TrackPresetEntry[] };
    expect(listed.presets.find((p) => p.file === file)!.defaultFor).toEqual(["adlibs"]);
  });

  it("a Mosh preset can be a default too, and has no Delete", async () => {
    await mountOnMock();
    await click(must("v3-track-preset"));
    await click(must("v3-track-preset-more", rowFor("Mosh Clean Lead v0")));
    expect(el("v3-track-preset-delete", rowFor("Mosh Clean Lead v0"))).toBeNull();
    await click(must("v3-track-preset-default-lead", rowFor("Mosh Clean Lead v0")));
    expect(sent("set_default_track_preset")).toEqual([{ role: "lead", file: CLEAN }]);
    expect(chips("Mosh Clean Lead v0")).toEqual(["Lead default"]);
  });

  // ── delete ──────────────────────────────────────────────────────────────────────────
  it("Delete asks inline first; Cancel sends nothing, Delete removes the preset and says its default went with it", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await mountOnMock();
    await click(must("v3-track-preset"));
    await saveAs("My Vox");
    const file = rowFor("My Vox").dataset.file!;
    await click(must("v3-track-preset-more", rowFor("My Vox")));
    await click(must("v3-track-preset-default-lead", rowFor("My Vox")));

    await click(must("v3-track-preset-delete", rowFor("My Vox")));
    expect(must("v3-track-preset-delete-ask").textContent).toContain("Delete “My Vox”? This can't be undone.");
    expect(sent("delete_track_preset")).toEqual([]);
    await click(must("v3-track-preset-delete-cancel"));
    expect(el("v3-track-preset-delete-ask")).toBeNull();
    expect(sent("delete_track_preset")).toEqual([]);
    expect(titles("Yours")).toEqual(["My Vox"]);

    await click(must("v3-track-preset-delete", rowFor("My Vox")));
    await click(must("v3-track-preset-delete-confirm"));
    expect(sent("delete_track_preset")).toEqual([{ file }]);
    expect(titles("Yours")).toEqual([]);
    expect(must("v3-track-preset-note").textContent).toBe("Deleted “My Vox”. New songs go back to the Mosh default on Lead vocal.");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("a refused delete shows the engine's words and keeps the row", async () => {
    await mountScripted((call) => listing([{ name: "user.a", file: "/u/a.json", source: "user", title: "A" }])(call)
      ?? (call.command === "delete_track_preset" ? { ok: false, command: call.command, error: "not a preset in your library: /u/a.json" } : undefined));
    await click(must("v3-track-preset"));
    await click(must("v3-track-preset-more", rowFor("A")));
    await click(must("v3-track-preset-delete", rowFor("A")));
    await click(must("v3-track-preset-delete-confirm"));
    expect(must("v3-track-preset-error").textContent).toBe("not a preset in your library: /u/a.json");
    expect(titles("Yours")).toEqual(["A"]);
  });

  // Delete… unmounts itself when its question appears, and the question's buttons unmount
  // when pressed. Each time, focus has to land somewhere in the menu, not on the page.
  const USER_A = listing([{ name: "user.a", file: "/u/a.json", source: "user", title: "A" },
    { name: "user.b", file: "/u/b.json", source: "user", title: "B" }]);
  const askToDelete = async (title: string) => {
    await click(must("v3-track-preset"));
    await click(must("v3-track-preset-more", rowFor(title)));
    const trigger = must("v3-track-preset-delete", rowFor(title));
    trigger.focus();
    await click(trigger);
  };

  it("asking to delete moves focus to the question's Cancel, not its Delete", async () => {
    await mountScripted(USER_A);
    await askToDelete("B");
    expect(document.activeElement).toBe(must("v3-track-preset-delete-cancel"));
  });

  it("Cancel, and Escape, hand focus back to that row's Delete…", async () => {
    await mountScripted(USER_A);
    await askToDelete("B");
    await click(must("v3-track-preset-delete-cancel"));
    expect(el("v3-track-preset-delete-ask")).toBeNull();
    expect(document.activeElement).toBe(must("v3-track-preset-delete", rowFor("B")));   // B's, not A's

    await click(must("v3-track-preset-delete", rowFor("B")));
    await escape();
    expect(el("v3-track-preset-menu")).not.toBeNull();
    expect(document.activeElement).toBe(must("v3-track-preset-delete", rowFor("B")));
  });

  it("a delete that went through hands focus to the Preset button; a refused one back to the row", async () => {
    await mountOnMock();
    await click(must("v3-track-preset"));
    await saveAs("My Vox");
    await click(must("v3-track-preset-more", rowFor("My Vox")));
    await click(must("v3-track-preset-delete", rowFor("My Vox")));
    const confirm = must("v3-track-preset-delete-confirm");
    confirm.focus();
    await click(confirm);
    expect(titles("Yours")).toEqual([]);
    expect(document.activeElement).toBe(must("v3-track-preset"));

    await act(async () => { root.unmount(); });
    root = createRoot(host);
    calls = [];
    await mountScripted((call) => USER_A(call)
      ?? (call.command === "delete_track_preset" ? { ok: false, command: call.command, error: "no" } : undefined));
    await askToDelete("A");
    await click(must("v3-track-preset-delete-confirm"));
    expect(must("v3-track-preset-error").textContent).toBe("no");
    expect(document.activeElement).toBe(must("v3-track-preset-delete", rowFor("A")));
  });

  // ── the saved preset is the chain ───────────────────────────────────────────────────
  it("the preset just saved applies to its own track without doubling the chain", async () => {
    const { trackId, rack } = await mountOnMock();
    await click(must("v3-track-preset"));
    await saveAs("My Vox");
    const types = (await rack()).map((p) => p.type);
    expect(types).toEqual(["highpass", "compressor"]);
    const file = rowFor("My Vox").dataset.file!;
    await click(must("v3-track-preset-apply", rowFor("My Vox")));
    expect(sent("apply_track_preset")).toEqual([{ trackId, file }]);
    expect((await rack()).map((p) => p.type)).toEqual(types);            // replaced, not stacked
    expect((await rack()).every((p) => p.preset?.id === "user.my-vox")).toBe(true);
  });
});
