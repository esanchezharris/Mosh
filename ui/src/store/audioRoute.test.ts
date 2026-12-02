import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../bridge", async () => ({
  ...(await vi.importActual<typeof import("../bridge")>("../bridge")),
  isNative: () => true,
  getSnapshot: vi.fn(),
}));

import { getSnapshot } from "../bridge";
import { useStore } from "../store";
import type { Snapshot } from "../types";
import { audioRouteOf, onAudioRoute, withAudioRoute } from "./events";

// The "audio_route" rail (events.ts onAudioRoute): the payload is written into the snapshot
// at once, ONE refresh follows, and a snapshot fetched around the event cannot put the old
// output back.

const snap = (outputDevice: string, outputRoute?: string): Snapshot => ({
  schemaVersion: 1, session: { sampleRate: 48000, tempo: 120, length: 16 }, tracks: [],
  transport: { playing: false, recording: false, position: 0, looping: false, loopStart: 0, loopEnd: 0 },
  audio: { type: "CoreAudio", outputDevice, inputDevice: "Mic", sampleRate: 48000, bufferSize: 128, ...(outputRoute ? { outputRoute } : {}) },
}) as unknown as Snapshot;
const route = (outputRoute: string, outputDevice: string) => ({ type: "audio_route", payload: { outputRoute, outputDevice } });
const fire = (event: { type: string; payload?: unknown }) => onAudioRoute(event, useStore.setState, useStore.getState);

describe("audio_route", () => {
  beforeEach(() => {
    vi.mocked(getSnapshot).mockReset();
    useStore.setState({ snapshot: snap("External Headphones", "headphones"), audioRoute: null, audioRouteSeq: 0,
      projectTransitioning: false });
  });

  it("accepts only a whole payload", () => {
    expect(audioRouteOf({ outputRoute: "speakers", outputDevice: "X" })).toEqual({ outputRoute: "speakers", outputDevice: "X" });
    expect(audioRouteOf({ outputRoute: "loud", outputDevice: "X" })).toBeNull();
    expect(audioRouteOf({ outputRoute: "speakers" })).toBeNull();
    expect(audioRouteOf(null)).toBeNull();
  });

  it("withAudioRoute keeps the same object when nothing moved, and never invents an audio block", () => {
    const s = snap("External Headphones", "headphones");
    expect(withAudioRoute(s, { outputRoute: "headphones", outputDevice: "External Headphones" })).toBe(s);
    const bare = { ...s, audio: undefined } as unknown as Snapshot;
    expect(withAudioRoute(bare, { outputRoute: "speakers", outputDevice: "X" })).toBe(bare);
  });

  it("writes the payload into the snapshot before any refresh answers, and refreshes exactly once", async () => {
    let answer: (s: Snapshot) => void = () => undefined;
    vi.mocked(getSnapshot).mockImplementation(() => new Promise<Snapshot>((resolve) => { answer = resolve as (s: Snapshot) => void; }) as never);
    fire(route("speakers", "MacBook Pro Speakers"));
    // Synchronously: the guard reads this without waiting for the engine.
    expect(useStore.getState().snapshot!.audio).toMatchObject({ outputRoute: "speakers", outputDevice: "MacBook Pro Speakers", inputDevice: "Mic" });
    expect(getSnapshot).toHaveBeenCalledTimes(1);
    answer({ ...snap("MacBook Pro Speakers", "speakers"), audio: { ...snap("MacBook Pro Speakers", "speakers").audio!, inputDevice: "" } });
    await vi.waitFor(() => expect(useStore.getState().snapshot!.audio!.inputDevice).toBe(""));
    expect(getSnapshot).toHaveBeenCalledTimes(1);
  });

  it("a malformed payload changes nothing by itself but still asks for the truth", () => {
    vi.mocked(getSnapshot).mockResolvedValue(snap("External Headphones", "headphones") as never);
    const before = useStore.getState().snapshot;
    fire({ type: "audio_route", payload: { outputRoute: "loud" } });
    expect(useStore.getState().snapshot).toBe(before);
    expect(useStore.getState().audioRouteSeq).toBe(0);
    expect(getSnapshot).toHaveBeenCalledTimes(1);
  });

  it("a snapshot that was already being fetched when the route moved does not put the old output back", async () => {
    const answers: ((s: Snapshot) => void)[] = [];
    vi.mocked(getSnapshot).mockImplementation(() => new Promise<Snapshot>((resolve) => { answers.push(resolve as (s: Snapshot) => void); }) as never);
    const early = useStore.getState().refresh();                      // in flight: will answer "headphones"
    fire(route("speakers", "MacBook Pro Speakers"));                  // the plug is pulled
    answers[0](snap("External Headphones", "headphones"));            // the stale answer lands
    await early;
    expect(useStore.getState().snapshot!.audio).toMatchObject({ outputRoute: "speakers", outputDevice: "MacBook Pro Speakers" });
    // The event's own refresh then brings the engine's full answer.
    expect(answers).toHaveLength(2);
    answers[1]({ ...snap("MacBook Pro Speakers", "speakers"), audio: { ...snap("MacBook Pro Speakers", "speakers").audio!, inputDevice: "" } });
    await vi.waitFor(() => expect(useStore.getState().snapshot!.audio!.inputDevice).toBe(""));
  });

  it("a later snapshot with no route event in between is believed as it is", async () => {
    vi.mocked(getSnapshot).mockResolvedValue(snap("Scarlett 2i2", "unknown") as never);
    useStore.setState({ audioRoute: { outputRoute: "speakers", outputDevice: "MacBook Pro Speakers" }, audioRouteSeq: 3 });
    await useStore.getState().refresh();
    expect(useStore.getState().snapshot!.audio).toMatchObject({ outputRoute: "unknown", outputDevice: "Scarlett 2i2" });
  });
});
