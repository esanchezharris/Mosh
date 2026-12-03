import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../bridge")>();
  return { ...actual, pickFiles: vi.fn() };
});

import { pickFiles } from "../bridge";
import { SampleBrowser } from "./SampleBrowser";
import { useStore } from "../store";
import type { CommandResult, DirListing, Track } from "../types";
import {
  __resetBeatSuggestForTests, __setBeatListenForTests, mountBeatSuggestHost, setBeatIntake, useBeatSuggest,
} from "../v3/beatSuggestStore";
import { __resetStartMemoryForTests } from "../v3/startMemory";

// The sample browser's two ways in ("Import" on a row, "Choose files…") and the song's
// first beat: the first file that lands is listened to and proposed, a further file is not,
// and while the checklist's Beat step is open the first file is handed to the step instead.

const listing: DirListing = {
  path: "/samples", parent: "/", exists: true, error: null, roots: [],
  entries: [{ name: "drill 140.wav", path: "/samples/drill 140.wav", isDir: false, size: 1000 }],
};

describe("SampleBrowser: Import, Choose files… and the first beat", () => {
  let host: HTMLDivElement;
  let root: Root;
  let calls: { command: string; args: Record<string, unknown> }[];
  let unmountHost: () => void;
  const prompt = () => useBeatSuggest.getState().prompt;
  const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;
  const commands = () => calls.map((c) => c.command).filter((c) => c === "import_clip" || c === "detect_clip_analysis");

  beforeEach(async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.removeItem("mosh.recentSamples.v2");
    __resetBeatSuggestForTests();
    __resetStartMemoryForTests();
    calls = [];
    let nextClip = 1;
    let tracks: Track[] = [];
    const publish = () => useStore.setState({ snapshot: { tracks, session: { tempo: 120 }, transport: {} } as never });
    const engine = async (command: string, args: Record<string, unknown> = {}): Promise<CommandResult> => {
      calls.push({ command, args });
      if (command === "list_directory") return { ok: true, command, data: listing };
      if (command === "import_clip") {
        const name = String(args.file).split("/").pop()!;
        const clip = { id: `clip${nextClip++}`, name, type: "wave", start: 0, length: 8, offset: 0 } as Track["clips"][number];
        const trackId = `new${nextClip}`;
        tracks = [...tracks, { id: trackId, name, clips: [clip], plugins: [] } as unknown as Track];
        return { ok: true, command, data: { clipId: clip.id, trackId, file: String(args.file) } };
      }
      if (command === "detect_clip_analysis") {
        return { ok: true, command, data: { clipId: args.clipId, bpm: 140, bpmConfidence: 0.8, key: { tonic: "F", mode: "minor", confidence: 0.8, margin: 0.2 } } };
      }
      return { ok: true, command };
    };
    __setBeatListenForTests(engine);
    useStore.setState({
      exec: engine as never, refresh: vi.fn(async () => { publish(); }) as never,
      selectedTrackId: null, masterSelected: false, sketchingBeatbox: {}, lastError: null,
    });
    publish();
    useStore.setState((s) => ({ transport: { ...s.transport, recording: false } }));
    unmountHost = mountBeatSuggestHost();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root.render(React.createElement(SampleBrowser)); });
    await settle();
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    unmountHost();
    useStore.setState({ snapshot: null });
    vi.mocked(pickFiles).mockReset();
  });

  it("Import on a row: the song's first beat is listened to once and proposed", async () => {
    await act(async () => { button("Import").click(); });
    await settle();
    expect(commands()).toEqual(["import_clip", "detect_clip_analysis"]);
    expect(calls.find((c) => c.command === "import_clip")!.args).toEqual({ file: "/samples/drill 140.wav", newTrack: true });
    expect(prompt()).toMatchObject({ phase: "ready", clipId: "clip1", fileName: "drill 140.wav" });
  });

  it("Choose files… with two files: both land, only the first is asked about", async () => {
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/a beat.wav", "/music/b vocal.wav"] });
    await act(async () => { button("Choose files…").click(); });
    await settle();
    expect(commands().filter((c) => c === "import_clip")).toHaveLength(2);
    const listens = calls.filter((c) => c.command === "detect_clip_analysis");
    expect(listens.map((c) => c.args)).toEqual([{ clipId: "clip1" }]);
    expect(prompt()).toMatchObject({ clipId: "clip1", fileName: "a beat.wav" });
  });

  it("with the checklist's Beat step open: the first chosen file is the step's beat, the rest are plain imports, and no pop-up", async () => {
    const taken: string[] = [];
    const close = setBeatIntake((file, fileName) => { taken.push(`${file} as ${fileName}`); });
    vi.mocked(pickFiles).mockResolvedValue({ ok: true, files: ["/music/a beat.wav", "/music/b vocal.wav"] });
    await act(async () => { button("Choose files…").click(); });
    await settle();
    expect(taken).toEqual(["/music/a beat.wav as a beat.wav"]);
    expect(commands()).toEqual(["import_clip"]);
    expect(calls.find((c) => c.command === "import_clip")!.args).toMatchObject({ file: "/music/b vocal.wav" });
    expect(prompt()).toBeNull();

    // A listed file's Import button too (the last one: recents sit above the listing).
    await act(async () => { [...host.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "Import").pop()!.click(); });
    await settle();
    expect(taken).toEqual(["/music/a beat.wav as a beat.wav", "/samples/drill 140.wav as drill 140.wav"]);
    expect(commands()).toEqual(["import_clip"]);
    close();
  });
});
