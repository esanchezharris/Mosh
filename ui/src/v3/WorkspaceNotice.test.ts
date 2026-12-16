import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceNotice } from "./WorkspaceNotice";
import { StartMarker, RulerMarker, useScrub } from "./Playhead";
import { useStore } from "../store";
import {
  HEADPHONES_BACK_NOTE, HEADPHONES_BACK_PENDING_NOTE, SPEAKER_MUTE_PENDING_NOTE, hearOverSpeakersNote, isGuardNote,
  isSelfDismissingNote, speakerMuteFailedNote, speakerMutedNote, useSpeakerGuardStore, __resetSpeakerGuardForTests,
} from "./speakerGuard";
import { NOTE_LEAVES_MS, __resetNoteCountdownForTests } from "./noteCountdown";

// Friends round 2: the workspace notice (it was an unstyled .v2-errbar flush against the
// window edge, role alert, no dismiss) and the start marker on the ruler.

describe("v3 workspace notice", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); useStore.setState({ lastError: null }); });

  it("a guard note is a status with the calm tint and a dismiss that clears it", () => {
    useStore.setState({ lastError: hearOverSpeakersNote("MacBook Pro Speakers") });
    act(() => root.render(React.createElement(WorkspaceNotice, { text: useStore.getState().lastError!, guard: true })));
    const bar = host.querySelector<HTMLElement>("[data-testid=v3-notice]")!;
    expect(bar.className).toBe("v3-notice");
    expect(bar.getAttribute("role")).toBe("status");
    expect(bar.dataset.kind).toBe("info");
    expect(host.querySelector(".v2-errbar")).toBeNull();
    act(() => host.querySelector<HTMLButtonElement>("[data-testid=v3-notice-dismiss]")!.click());
    expect(useStore.getState().lastError).toBeNull();
  });

  it("anything else is an alert", () => {
    act(() => root.render(React.createElement(WorkspaceNotice, { text: "Export failed", guard: false })));
    const bar = host.querySelector<HTMLElement>("[data-testid=v3-notice]")!;
    expect(bar.getAttribute("role")).toBe("alert");
    expect(bar.dataset.kind).toBe("error");
  });
});

// Friends round 3: "Headphones are back" leaves on its own; the ring round the × shows when.
describe("a notice that leaves on its own", () => {
  let host: HTMLDivElement;
  let root: Root;
  const Line = () => {
    const text = useStore((s) => s.lastError);
    return text ? React.createElement(WorkspaceNotice, { text, guard: isGuardNote(text) }) : null;
  };
  const mount = () => { root = createRoot(host); act(() => root.render(React.createElement(Line))); };
  /** As useSpeakerGuard does it: the guard says the note, the notice line shows it. */
  const say = (note: string) => act(() => {
    useSpeakerGuardStore.setState((s) => ({ note, noteSeq: s.noteSeq + 1 }));
    useStore.setState({ lastError: note });
  });
  const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  const shown = () => useStore.getState().lastError;
  const bar = () => host.querySelector<HTMLElement>("[data-testid=v3-notice]")!;
  const x = () => host.querySelector<HTMLButtonElement>("[data-testid=v3-notice-dismiss]")!;
  const ring = () => host.querySelector<SVGElement>("[data-testid=v3-notice-ring]");
  const ringStyle = () => ring()!.querySelector("circle")!.style;
  const point = (type: "mouseover" | "mouseout") => act(() => { bar().dispatchEvent(new MouseEvent(type, { bubbles: true })); });

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    __resetSpeakerGuardForTests();
    __resetNoteCountdownForTests();
    useStore.setState({ lastError: null });
    host = document.createElement("div");
    document.body.appendChild(host);
    mount();
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); useStore.setState({ lastError: null }); vi.useRealTimers(); });

  it("only good news does: every other note and every error stays", () => {
    expect(NOTE_LEAVES_MS).toBe(6000);
    expect([HEADPHONES_BACK_NOTE, HEADPHONES_BACK_PENDING_NOTE].map(isSelfDismissingNote)).toEqual([true, true]);
    for (const text of [speakerMutedNote("MacBook Pro Speakers"), SPEAKER_MUTE_PENDING_NOTE, hearOverSpeakersNote("MacBook Pro Speakers"),
      speakerMuteFailedNote("MacBook Pro Speakers"), "Export failed"]) {
      expect(isSelfDismissingNote(text)).toBe(false);
      say(text);
      expect(ring()).toBeNull();
      pass(60_000);
      expect(shown()).toBe(text);
    }
    expect(isSelfDismissingNote(null)).toBe(false);
  });

  it.each([HEADPHONES_BACK_NOTE, HEADPHONES_BACK_PENDING_NOTE])("%s goes after six seconds, with a ring draining until then", (note) => {
    say(note);
    expect(ringStyle().animationDuration).toBe("6000ms");
    expect(ringStyle().animationDelay).toBe("0ms");
    expect(ringStyle().animationPlayState).toBe("running");
    expect(x().getAttribute("aria-label")).toBe("Dismiss");
    pass(5999);
    expect(shown()).toBe(note);
    pass(1);
    expect(shown()).toBeNull();
    expect(host.querySelector("[data-testid=v3-notice]")).toBeNull();
  });

  it("the pointer on it stops the ring and the clock together, and both go on from there", () => {
    say(HEADPHONES_BACK_NOTE);
    pass(2500);
    point("mouseover");
    expect(ringStyle().animationPlayState).toBe("paused");
    expect(ringStyle().animationDelay).toBe("-2500ms");
    pass(30_000);
    expect(shown()).toBe(HEADPHONES_BACK_NOTE);
    point("mouseout");
    expect(ringStyle().animationPlayState).toBe("running");
    expect(ringStyle().animationDelay).toBe("-2500ms");
    pass(3499);
    expect(shown()).toBe(HEADPHONES_BACK_NOTE);
    pass(1);
    expect(shown()).toBeNull();
  });

  it("the keyboard on its × holds it too, also after the pointer has left", () => {
    say(HEADPHONES_BACK_NOTE);
    act(() => x().focus());
    point("mouseover"); point("mouseout");
    pass(30_000);
    expect(shown()).toBe(HEADPHONES_BACK_NOTE);
    act(() => x().blur());
    pass(6000);
    expect(shown()).toBeNull();
  });

  it("a pressed pointer anywhere holds it: its leaving would move the rows under a clip drag", () => {
    const pointer = (type: string, buttons: number) => act(() => {
      document.body.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { buttons }));
    });
    say(HEADPHONES_BACK_NOTE);
    pass(2000);
    pointer("pointerdown", 1);
    expect(ringStyle().animationPlayState).toBe("paused");
    pointer("pointermove", 1);
    pass(30_000);
    expect(shown()).toBe(HEADPHONES_BACK_NOTE);
    pointer("pointerup", 0);
    expect(ringStyle().animationPlayState).toBe("running");
    pass(3999);
    expect(shown()).toBe(HEADPHONES_BACK_NOTE);
    pass(1);
    expect(shown()).toBeNull();

    // Pressed before the note came up; and a release nobody reported.
    say(HEADPHONES_BACK_NOTE);
    pointer("pointermove", 1);
    pass(30_000);
    expect(shown()).toBe(HEADPHONES_BACK_NOTE);
    pointer("pointermove", 0);
    pass(6000);
    expect(shown()).toBeNull();
  });

  it("never takes away what replaced it", () => {
    say(HEADPHONES_BACK_NOTE);
    pass(3000);
    act(() => useStore.setState({ lastError: "Export failed" }));
    expect(ring()).toBeNull();
    pass(60_000);
    expect(shown()).toBe("Export failed");
  });

  it("put back after an error covered it, it gets its whole time", () => {
    say(HEADPHONES_BACK_NOTE);
    pass(3000);
    act(() => useStore.setState({ lastError: "Export failed" }));
    pass(2000);
    act(() => useStore.setState({ lastError: HEADPHONES_BACK_NOTE }));
    expect(ringStyle().animationDelay).toBe("0ms");
    pass(5999);
    expect(shown()).toBe(HEADPHONES_BACK_NOTE);
    pass(1);
    expect(shown()).toBeNull();
  });

  it("said again it starts again; re-renders and re-mounts do not", () => {
    say(HEADPHONES_BACK_NOTE);
    pass(4000);
    say(HEADPHONES_BACK_NOTE);
    expect(ringStyle().animationDelay).toBe("0ms");
    pass(4000);
    expect(shown()).toBe(HEADPHONES_BACK_NOTE);
    const before = ring();
    act(() => root.render(React.createElement(Line)));
    expect(ring()).toBe(before);
    act(() => root.unmount());
    mount();
    expect(ringStyle().animationDelay).toBe("-4000ms");
    pass(1999);
    expect(shown()).toBe(HEADPHONES_BACK_NOTE);
    pass(1);
    expect(shown()).toBeNull();
  });

  it("dismissed under the pointer it is gone at once, and the next one is not born held", () => {
    say(HEADPHONES_BACK_NOTE);
    point("mouseover");
    act(() => x().click());
    expect(shown()).toBeNull();
    say(HEADPHONES_BACK_NOTE);
    expect(ringStyle().animationPlayState).toBe("running");
    pass(6000);
    expect(shown()).toBeNull();
  });
});

describe("v3 start marker", () => {
  let host: HTMLDivElement;
  let root: Root;
  const base = { playing: false, recording: false, position: 0, looping: false, loopStart: 0, loopEnd: 0 };
  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    useStore.setState({ pxPerSec: 80 });
    useScrub.setState({ scrub: null });
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });
  const render = () => act(() => root.render(React.createElement("div", null,
    React.createElement(StartMarker), React.createElement(RulerMarker))));
  const marker = () => host.querySelector<HTMLElement>("[data-testid=v3-start-marker]")!;
  const head = () => host.querySelector<HTMLElement>("[data-testid=v3-ruler-marker]")!;

  it("sits where play started while playing, and on the playhead when stopped", () => {
    useStore.setState({ transport: { ...base, playing: true, position: 6, startMarker: 2 } });
    render();
    expect(marker().style.left).toBe("160px");
    expect(head().style.left).toBe("480px");
    act(() => useStore.setState({ transport: { ...base, position: 3, startMarker: 3 } }));
    expect(marker().style.left).toBe("240px");
    // An older backend sends no startMarker: the playhead stands in.
    act(() => useStore.setState({ transport: { ...base, position: 1.5 } }));
    expect(marker().style.left).toBe("120px");
  });

  it("a drag in progress draws the drag, not the telemetry; while playing only the dragged handle moves", () => {
    useStore.setState({ transport: { ...base, playing: true, position: 6, startMarker: 2 } });
    render();
    act(() => useScrub.setState({ scrub: { kind: "marker", sec: 4 } }));
    expect(marker().style.left).toBe("320px");
    expect(head().style.left).toBe("480px");
    act(() => useScrub.setState({ scrub: { kind: "playhead", sec: 1 } }));
    expect(head().style.left).toBe("80px");
    expect(marker().style.left).toBe("160px");
  });

  it("is not draggable while recording", () => {
    useStore.setState({ transport: { ...base, playing: true, recording: true, position: 6, startMarker: 2 } });
    render();
    expect(marker().dataset.disabled).toBe("1");
    expect(head().dataset.disabled).toBe("1");
  });
});
