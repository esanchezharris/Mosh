import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SongTitle } from "./SongTitle";
import { TopBar } from "./TopBar";
import { useV3 } from "./shellState";
import { useStore } from "../store";
import type { Snapshot } from "../types";
import { escapeStackDepth, pushEscapeHandler } from "../hooks/escapeStack";
import { useStartMemory } from "./startMemory";

vi.mock("../menuActions", () => ({ runAction: vi.fn() }));

function snap(): Snapshot {
  return {
    schemaVersion: 1,
    session: { sampleRate: 48000, tempo: 120, length: 16, editFile: "/mock/song.mosh", metronome: false },
    tracks: [],
  } as unknown as Snapshot;
}

describe("v3 song title (rename) + top bar", () => {
  let host: HTMLDivElement;
  let root: Root;
  const exec = vi.fn(async (_c: string, _a?: object) => ({ ok: true }) as { ok: boolean; error?: string });
  const q = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T>(sel);
  const type = (input: HTMLInputElement, value: string) => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => { set.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  const key = (el: Element, k: string) => act(() => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  });

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    exec.mockClear();
    useV3.setState({ posture: "studio", historyOpen: false, settingsOpen: false });
    useStore.setState({ exec: exec as never, lastError: null, transport: { playing: false, recording: false, position: 0, looping: false } as never });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    expect(escapeStackDepth()).toBe(0);
  });

  const edit = () => {
    act(() => root.render(React.createElement(SongTitle, { title: "song" })));
    act(() => q<HTMLButtonElement>('[data-testid="v3-song-title"]')!.click());
    const input = q<HTMLInputElement>('[data-testid="v3-song-title-input"]')!;
    expect(input).not.toBeNull();
    return input;
  };

  it("shows the name as a button with no dropdown: no File menu, no Import audio", () => {
    act(() => root.render(React.createElement(SongTitle, { title: "song" })));
    expect(q('[data-testid="v3-song-title"]')?.textContent).toBe("song");
    expect(q('[data-testid="v3-file-trigger"]')).toBeNull();
    expect(q('[data-testid="v3-file-menu"]')).toBeNull();
    expect(host.textContent).not.toMatch(/Import audio/);
  });

  it("a click opens a field prefilled with the name and focused; Enter renames once", () => {
    const input = edit();
    expect(input.value).toBe("song");
    expect(document.activeElement).toBe(input);
    type(input, "  Night drive ");
    key(input, "Enter");
    expect(exec.mock.calls).toEqual([["rename_project", { name: "Night drive" }]]);
    expect(q('[data-testid="v3-song-title-input"]')).toBeNull();
  });

  it("leaving the field commits too", () => {
    const input = edit();
    type(input, "Blur name");
    // A click elsewhere in the page: the window keeps focus.
    const spy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      act(() => input.blur());
    } finally { spy.mockRestore(); }
    expect(exec.mock.calls).toEqual([["rename_project", { name: "Blur name" }]]);
  });

  it("a blur from the window losing focus (Cmd+Tab) keeps the field open and renames nothing", () => {
    const input = edit();
    type(input, "Half typ");
    const spy = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    try {
      act(() => input.blur());
    } finally { spy.mockRestore(); }
    expect(exec).not.toHaveBeenCalled();
    const field = q<HTMLInputElement>('[data-testid="v3-song-title-input"]')!;
    expect(field.value).toBe("Half typ");
    // The window comes back: the field has the caret again.
    act(() => window.dispatchEvent(new Event("focus")));
    expect(document.activeElement).toBe(field);
  });

  it("while recording the title does not open a rename field", () => {
    useStore.setState({ transport: { playing: true, recording: true, position: 0, looping: false } as never });
    act(() => root.render(React.createElement(SongTitle, { title: "song" })));
    const button = q<HTMLButtonElement>('[data-testid="v3-song-title"]')!;
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.title).toMatch(/Stop recording/);
    act(() => button.click());
    expect(q('[data-testid="v3-song-title-input"]')).toBeNull();
    expect(exec).not.toHaveBeenCalled();
  });

  it("recording that starts while the field is open drops the edit; nothing is renamed", () => {
    const input = edit();
    type(input, "Mid take");
    act(() => useStore.setState({ transport: { playing: true, recording: true, position: 0, looping: false } as never }));
    expect(q('[data-testid="v3-song-title-input"]')).toBeNull();
    act(() => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    expect(exec).not.toHaveBeenCalled();
  });

  it("Escape puts the old name back and sends nothing", () => {
    const input = edit();
    type(input, "Never mind");
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(exec).not.toHaveBeenCalled();
    expect(q('[data-testid="v3-song-title"]')?.textContent).toBe("song");
  });

  it("an empty or unchanged name sends nothing", () => {
    let input = edit();
    type(input, "   ");
    key(input, "Enter");
    input = (act(() => q<HTMLButtonElement>('[data-testid="v3-song-title"]')!.click()), q<HTMLInputElement>('[data-testid="v3-song-title-input"]')!);
    key(input, "Enter");
    expect(exec).not.toHaveBeenCalled();
  });

  // A refusal's reason reaches the notice line through store.exec (every failed command
  // does); e2e/v3-session.spec.ts proves it on screen for rename_project.
  it("Enter then the blur that follows sends one rename, not two", () => {
    const input = edit();
    type(input, "Once");
    // Enter and a blur in the same turn, before React re-renders the field away (focus
    // moving to the title button can do this): the second end must not rename again.
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(exec.mock.calls).toEqual([["rename_project", { name: "Once" }]]);
  });

  it("a newer overlay above the field gets Escape first", () => {
    const input = edit();
    const upper = vi.fn();
    const pop = pushEscapeHandler(upper);
    try {
      act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
      expect(upper).toHaveBeenCalledOnce();
      expect(q('[data-testid="v3-song-title-input"]')).toBe(input);
    } finally { pop(); }
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  });

  it("the top bar keeps History and Start, has no Undo button, and titles the song from its file", () => {
    act(() => root.render(React.createElement(TopBar, { snapshot: snap() })));
    expect(q('[data-testid="v3-history"]')).not.toBeNull();
    expect(q('[data-testid="v3-song-title"]')?.textContent).toBe("song");
    expect([...host.querySelectorAll("button")].some((b) => b.textContent === "Undo")).toBe(false);
    useStore.setState({ view: "mixer" });
    act(() => useStartMemory.getState().dismiss());
    act(() => q<HTMLButtonElement>('[data-testid="v3-start-trigger"]')!.click());
    expect(useStartMemory.getState().open).toBe(true);
    expect(useStore.getState().view).toBe("arrange");
  });
});
