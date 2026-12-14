import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WorkspaceNotice } from "./AppV3";
import { StartMarker, RulerMarker, useScrub } from "./Playhead";
import { useStore } from "../store";
import { hearOverSpeakersNote } from "./speakerGuard";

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
