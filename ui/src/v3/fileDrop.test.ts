import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acceptsAudioDrop, dropLabel, dropLanding, dropRefusal, importTargetArgs, importTargetForSelection, planFileDrop,
  resolveDropHit, routeFileDrop, routeSampleDrop, sampleDragInFlight, useV3FileDrop,
  MOSHI_REFUSAL, OVERLAY_REFUSAL, RECORDING_REFUSAL, type DropContext, type DropHit,
} from "./fileDrop";
import { activeSampleDrag, beginSampleDrag, endSampleDrag } from "../ui/sampleBrowserUtil";
import { useV3 } from "./shellState";
import {
  __resetBeatSuggestForTests, __setBeatListenForTests, beatAmongLanded, keepBeatSuggest, mountBeatSuggestHost, setBeatIntake, useBeatSuggest,
} from "./beatSuggestStore";
import { __resetStartMemoryForTests, useStartMemory } from "./startMemory";
import { DROP_CAP_BYTES } from "./beatImport";
import { useStore } from "../store";
import { useTaskStore } from "../agent/loop/taskStore";
import type { CommandResult, Track } from "../types";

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

// Where a dropped audio file lands in the V3 workspace: the place it is dropped decides,
// never the selected track.

const track = (id: string, extra: Partial<Track> = {}): Track =>
  ({ id, index: 0, name: id, type: "audio", clips: [], plugins: [], ...extra } as Track);
const midiClip = { id: "m1", name: "m", type: "midi", start: 0, length: 1, offset: 0 } as Track["clips"][number];
const waveClip = { id: "w1", name: "w", type: "wave", start: 0, length: 1, offset: 0 } as Track["clips"][number];

const TRACKS: Track[] = [
  track("beat", { name: "Beat", clips: [waveClip] }),
  track("vox", { name: "Lead vocal" }),
  track("keys", { name: "Keys", plugins: [{ isInstrument: true } as never] }),
  track("drums", { name: "Drums", type: "drum" }),
  track("midi", { name: "Bassline", type: "midi" }),
];
// A half-second grid, so snapping is visible in every expectation.
const snapHalf = (t: number) => Math.round(t * 2) / 2;
const ctx = (extra: Partial<DropContext> = {}): DropContext => ({ tracks: TRACKS, playhead: 4.2, snapTime: snapHalf, ...extra });
const wav = (name = "loop.wav", size = 1000) => ({ name, size, audio: true });

describe("acceptsAudioDrop", () => {
  it("takes a plain audio track, empty or holding audio", () => {
    expect(acceptsAudioDrop(TRACKS[0])).toBe(true);
    expect(acceptsAudioDrop(TRACKS[1])).toBe(true);
  });
  it.each([
    ["an instrument track (a plugin that is an instrument)", track("k", { plugins: [{ isInstrument: true } as never] })],
    ["an instrument track (isInstrument)", track("k", { isInstrument: true })],
    ["a drum track", track("d", { type: "drum" })],
    ["a MIDI track", track("m", { type: "midi" })],
    ["an audio track that already holds a MIDI clip", track("a", { clips: [midiClip] })],
    ["a group", track("g", { type: "group", isGroup: true })],
    ["a return", track("r", { isReturn: true })],
    ["a frozen track", track("f", { frozen: true })],
    ["an inactive track", track("i", { active: false })],
  ])("refuses %s", (_what, t) => {
    expect(acceptsAudioDrop(t)).toBe(false);
  });
  it("refuses a track another peer holds, and no track at all", () => {
    expect(acceptsAudioDrop(TRACKS[1], true)).toBe(false);
    expect(acceptsAudioDrop(null)).toBe(false);
    expect(acceptsAudioDrop(undefined)).toBe(false);
  });
});

describe("dropLanding", () => {
  it("a lane of an audio track: that track, at the pointer's time, snapped", () => {
    expect(dropLanding({ kind: "track", trackId: "vox", zone: "lane", time: 7.3 }, ctx()))
      .toEqual({ kind: "track", trackId: "vox", trackName: "Lead vocal", start: 7.5 });
  });
  it("the header of an audio track: that track, at the playhead, snapped", () => {
    expect(dropLanding({ kind: "track", trackId: "vox", zone: "header", time: null }, ctx()))
      .toEqual({ kind: "track", trackId: "vox", trackName: "Lead vocal", start: 4 });
  });
  it.each(["keys", "drums", "midi"])("a %s row: a new audio track, at the pointer's time over its lane and bar 1 over its header", (id) => {
    expect(dropLanding({ kind: "track", trackId: id, zone: "lane", time: 2.2 }, ctx())).toEqual({ kind: "new", start: 2 });
    expect(dropLanding({ kind: "track", trackId: id, zone: "header", time: null }, ctx())).toEqual({ kind: "new", start: 0 });
  });
  it("a track another peer holds, or a row that is gone: a new audio track", () => {
    expect(dropLanding({ kind: "track", trackId: "vox", zone: "lane", time: 1 }, ctx({ lockedTrackIds: new Set(["vox"]) })))
      .toEqual({ kind: "new", start: 1 });
    expect(dropLanding({ kind: "track", trackId: "gone", zone: "lane", time: 1 }, ctx())).toEqual({ kind: "new", start: 1 });
  });
  it("empty arrangement space: a new audio track at the pointer's time over the lane area, else bar 1", () => {
    expect(dropLanding({ kind: "empty", time: 9.8 }, ctx())).toEqual({ kind: "new", start: 10 });
    expect(dropLanding({ kind: "empty", time: null }, ctx())).toEqual({ kind: "new", start: 0 });
  });
  it("outside the arrangement: a new audio track at bar 1, whatever the playhead says", () => {
    expect(dropLanding({ kind: "outside" }, ctx({ playhead: 33 }))).toEqual({ kind: "new", start: 0 });
  });
  it("a dialog or floating window: refused in plain words", () => {
    expect(dropLanding({ kind: "overlay" }, ctx())).toEqual({ kind: "refuse", reason: OVERLAY_REFUSAL });
  });
  it("never lands before the start of the song", () => {
    expect(dropLanding({ kind: "track", trackId: "vox", zone: "lane", time: -3 }, ctx({ snapTime: (t) => t - 1 })).kind).toBe("track");
    expect((dropLanding({ kind: "empty", time: 0.1 }, ctx({ snapTime: (t) => t - 1 })) as { start: number }).start).toBe(0);
  });
  it("labels the veil", () => {
    expect(dropLabel({ kind: "track", trackId: "vox", trackName: "Lead vocal", start: 0 })).toBe("Add to Lead vocal");
    expect(dropLabel({ kind: "new", start: 0 })).toBe("New audio track");
    expect(dropLabel({ kind: "refuse", reason: OVERLAY_REFUSAL })).toBe(OVERLAY_REFUSAL);
  });
});

describe("planFileDrop", () => {
  const lane: DropHit = { kind: "track", trackId: "vox", zone: "lane", time: 3 };

  it("one file on a lane is one import onto that track", () => {
    expect(planFileDrop({ files: [wav()], hit: lane, ...ctx() }))
      .toEqual({ ok: true, imports: [{ file: 0, trackId: "vox", start: 3 }], notes: [] });
  });
  it("several files: the first on the target, each further one on its own new track at the same start", () => {
    expect(planFileDrop({ files: [wav("a.wav"), wav("b.wav"), wav("c.wav")], hit: lane, ...ctx() })).toEqual({
      ok: true, notes: [],
      imports: [{ file: 0, trackId: "vox", start: 3 }, { file: 1, newTrack: true, start: 3 }, { file: 2, newTrack: true, start: 3 }],
    });
  });
  it("several files on empty space: every one on its own new track", () => {
    const plan = planFileDrop({ files: [wav("a.wav"), wav("b.wav")], hit: { kind: "empty", time: 1 }, ...ctx() });
    expect(plan).toMatchObject({ ok: true, imports: [{ file: 0, newTrack: true, start: 1 }, { file: 1, newTrack: true, start: 1 }] });
  });
  it("a bad file is skipped with a note and the rest land; the first GOOD file takes the target", () => {
    const plan = planFileDrop({
      files: [{ name: "notes.txt", size: 10, audio: false }, wav("a.wav"), wav("huge.wav", DROP_CAP_BYTES + 1), wav("b.wav")],
      hit: lane, ...ctx(),
    });
    expect(plan).toEqual({
      ok: true,
      imports: [{ file: 1, trackId: "vox", start: 3 }, { file: 3, newTrack: true, start: 3 }],
      notes: [
        "notes.txt isn't an audio file. Mosh takes .wav, .mp3, .aiff, .flac or .ogg.",
        "huge.wav is too big to drop. Use Import audio… and Choose files instead.",
      ],
    });
  });
  it("uses the checklist's size cap, inclusive", () => {
    expect(planFileDrop({ files: [wav("edge.wav", DROP_CAP_BYTES)], hit: lane, ...ctx() }).ok).toBe(true);
    expect(planFileDrop({ files: [wav("over.wav", DROP_CAP_BYTES + 1)], hit: lane, ...ctx() }))
      .toEqual({ ok: false, reason: "over.wav is too big to drop. Use Import audio… and Choose files instead." });
  });
  it("nothing usable: a refusal that names the one file, or sums up several", () => {
    expect(planFileDrop({ files: [{ name: "a.txt", size: 1, audio: false }], hit: lane, ...ctx() }))
      .toEqual({ ok: false, reason: "a.txt isn't an audio file. Mosh takes .wav, .mp3, .aiff, .flac or .ogg." });
    const many = planFileDrop({ files: [{ name: "a.txt", size: 1, audio: false }, { name: "b.pdf", size: 1, audio: false }], hit: lane, ...ctx() });
    expect(many).toEqual({ ok: false, reason: "None of those files could be added. Mosh takes .wav, .mp3, .aiff, .flac or .ogg." });
    expect(planFileDrop({ files: [], hit: lane, ...ctx() })).toEqual({ ok: false, reason: "Nothing to add." });
  });
  it("on an overlay nothing is planned, good files or not", () => {
    expect(planFileDrop({ files: [wav()], hit: { kind: "overlay" }, ...ctx() })).toEqual({ ok: false, reason: OVERLAY_REFUSAL });
  });
  it("importTargetArgs is exactly one of trackId / newTrack", () => {
    expect(importTargetArgs({ trackId: "vox" })).toEqual({ trackId: "vox" });
    expect(importTargetArgs({ newTrack: true })).toEqual({ newTrack: true });
  });
});

// ── the DOM hit-test and the router, against a hand-built arrangement ────────────────────

/** jsdom has no layout: give every lane the same left edge (header 160 px wide). */
function buildArrangement(): HTMLElement {
  document.body.innerHTML = `
    <div id="top">top bar</div>
    <div data-testid="v3-arrangement">
      <div class="workspace-head" id="toolbar"></div>
      <div class="tracks" id="tracks">
        <div class="rows">
          <div class="trk" data-track-id="vox"><div class="hd" id="vox-hd"><button id="vox-name">Lead</button></div><div class="lane" id="vox-lane"><div data-testid="v3-clip" id="vox-clip"></div></div></div>
          <div class="trk" data-track-id="keys"><div class="hd" id="keys-hd"></div><div class="lane" id="keys-lane"></div></div>
        </div>
      </div>
    </div>
    <div class="modal-root"><div role="dialog" id="dialog"><button id="dialog-btn">x</button></div></div>
    <div class="ctx-menu" role="menu" id="menu"></div>`;
  for (const lane of Array.from(document.querySelectorAll(".lane"))) {
    (lane as HTMLElement).getBoundingClientRect = () => ({ left: 160, top: 0, right: 1160, bottom: 72, width: 1000, height: 72, x: 160, y: 0, toJSON: () => ({}) });
  }
  return document.body;
}
const el = (id: string) => document.getElementById(id)!;

describe("resolveDropHit", () => {
  beforeEach(() => { buildArrangement(); });
  afterEach(() => { document.body.innerHTML = ""; });

  it("a lane: the track, and the time under the pointer at this zoom", () => {
    expect(resolveDropHit({ x: 360, y: 10, target: el("vox-lane") }, 100)).toEqual({ kind: "track", trackId: "vox", zone: "lane", time: 2 });
    expect(resolveDropHit({ x: 260, y: 10, target: el("vox-lane") }, 50)).toEqual({ kind: "track", trackId: "vox", zone: "lane", time: 2 });
  });
  it("a clip on the lane is still the lane", () => {
    expect(resolveDropHit({ x: 460, y: 10, target: el("vox-clip") }, 100)).toMatchObject({ trackId: "vox", zone: "lane", time: 3 });
  });
  it("the header, or a button inside it: the track's header zone, no time", () => {
    expect(resolveDropHit({ x: 40, y: 10, target: el("vox-hd") }, 100)).toEqual({ kind: "track", trackId: "vox", zone: "header", time: null });
    expect(resolveDropHit({ x: 40, y: 10, target: el("vox-name") }, 100)).toEqual({ kind: "track", trackId: "vox", zone: "header", time: null });
  });
  it("the space under the rows: empty, with the pointer's time over the lane area and none left of it", () => {
    expect(resolveDropHit({ x: 660, y: 300, target: el("tracks") }, 100)).toEqual({ kind: "empty", time: 5 });
    expect(resolveDropHit({ x: 80, y: 300, target: el("tracks") }, 100)).toEqual({ kind: "empty", time: null });
  });
  it("the arrangement's toolbar: empty, bar 1", () => {
    expect(resolveDropHit({ x: 660, y: 5, target: el("toolbar") }, 100)).toEqual({ kind: "empty", time: null });
  });
  it("elsewhere in the window, or nowhere: outside", () => {
    expect(resolveDropHit({ x: 5, y: 5, target: el("top") }, 100)).toEqual({ kind: "outside" });
    expect(resolveDropHit({ x: 5, y: 5, target: null }, 100)).toEqual({ kind: "outside" });
  });
  it("a dialog or a menu: overlay", () => {
    expect(resolveDropHit({ x: 5, y: 5, target: el("dialog-btn") }, 100)).toEqual({ kind: "overlay" });
    expect(resolveDropHit({ x: 5, y: 5, target: el("menu") }, 100)).toEqual({ kind: "overlay" });
  });
});

describe("routeFileDrop / routeSampleDrop", () => {
  let calls: { command: string; args: Record<string, unknown> }[];
  let answers: Record<string, CommandResult>;
  const file = (name: string, type = "audio/wav") => new File([new Uint8Array([82, 73, 70, 70])], name, { type });

  beforeEach(() => {
    buildArrangement();
    calls = [];
    answers = {};
    const exec = vi.fn(async (command: string, args: Record<string, unknown> = {}): Promise<CommandResult> => {
      calls.push({ command, args });
      return answers[command] ?? { ok: true, command, data: { file: "/imports/x.wav" } };
    });
    useStore.setState({
      exec: exec as never,
      refresh: vi.fn(async () => {}),
      snapshot: { tracks: [track("vox", { name: "Lead vocal" }), track("keys", { plugins: [{ isInstrument: true } as never] })], session: { tempo: 120 } } as never,
      selectedTrackId: "keys",                        // never used by a drop
      pxPerSec: 100,
      snap: false,
      lastError: null,
      agentBusy: false,
    });
    useStore.setState((s) => ({ transport: { ...s.transport, position: 6, recording: false } }));
    useTaskStore.setState({ current: null });
  });
  afterEach(() => { document.body.innerHTML = ""; useStore.setState({ snapshot: null, lastError: null }); });

  const commands = () => calls.map((c) => c.command);

  it("one file on a lane: one import_clip_data on that track at the pointer's time, no batch", async () => {
    await routeFileDrop([file("take.wav")], { x: 460, y: 10, target: el("vox-lane") });
    expect(commands()).toEqual(["import_clip_data"]);
    expect(calls[0].args).toEqual({ name: "take.wav", dataBase64: "UklGRg==", trackId: "vox", start: 3 });
    expect(useStore.getState().lastError).toBeNull();
    expect(useStore.getState().refresh).toHaveBeenCalled();
  });

  it("the header: that track, at the playhead", async () => {
    await routeFileDrop([file("take.wav")], { x: 40, y: 10, target: el("vox-hd") });
    expect(calls[0].args).toMatchObject({ trackId: "vox", start: 6 });
  });

  it("an instrument row, the empty space and the top bar: newTrack, never the selected track", async () => {
    await routeFileDrop([file("a.wav")], { x: 360, y: 10, target: el("keys-lane") });
    await routeFileDrop([file("b.wav")], { x: 660, y: 300, target: el("tracks") });
    await routeFileDrop([file("c.wav")], { x: 5, y: 5, target: el("top") });
    expect(calls.map((c) => c.args)).toEqual([
      { name: "a.wav", dataBase64: "UklGRg==", newTrack: true, start: 2 },
      { name: "b.wav", dataBase64: "UklGRg==", newTrack: true, start: 5 },
      { name: "c.wav", dataBase64: "UklGRg==", newTrack: true, start: 0 },
    ]);
    expect(calls.some((c) => c.args.trackId === "keys")).toBe(false);
  });

  it("the selected track changes nothing: the same drop sends the same commands whichever track is selected", async () => {
    const drop = async (selectedTrackId: string | null) => {
      calls.length = 0;
      useStore.setState({ selectedTrackId });
      await routeFileDrop([file("a.wav")], { x: 460, y: 10, target: el("vox-lane") });   // an audio lane
      await routeFileDrop([file("b.wav")], { x: 360, y: 10, target: el("keys-lane") });  // an instrument row
      await routeFileDrop([file("c.wav")], { x: 5, y: 5, target: el("top") });           // outside the arrangement
      return calls.map((c) => ({ ...c }));
    };
    const withVox = await drop("vox");
    expect(withVox.map((c) => c.args)).toEqual([
      { name: "a.wav", dataBase64: "UklGRg==", trackId: "vox", start: 3 },
      { name: "b.wav", dataBase64: "UklGRg==", newTrack: true, start: 2 },
      { name: "c.wav", dataBase64: "UklGRg==", newTrack: true, start: 0 },
    ]);
    expect(await drop("keys")).toEqual(withVox);
    expect(await drop(null)).toEqual(withVox);
  });

  it("a file that cannot be read is skipped with a note and the rest still land", async () => {
    const broken = file("broken.wav");
    broken.arrayBuffer = async () => { throw new Error("gone"); };
    await routeFileDrop([broken, file("ok.wav")], { x: 260, y: 10, target: el("vox-lane") });
    // The plan put broken.wav on the lane and ok.wav on its own new track; only ok.wav is sent.
    expect(calls).toEqual([{ command: "import_clip_data", args: { name: "ok.wav", dataBase64: "UklGRg==", newTrack: true, start: 1 } }]);
    expect(useStore.getState().lastError).toBe("broken.wav couldn't be read.");
    expect(useStore.getState().refresh).toHaveBeenCalled();
  });

  it("only an unreadable file: the note, and no command at all", async () => {
    const broken = file("broken.wav");
    broken.arrayBuffer = async () => { throw new Error("gone"); };
    await routeFileDrop([broken], { x: 260, y: 10, target: el("vox-lane") });
    expect(calls).toEqual([]);
    expect(useStore.getState().lastError).toBe("broken.wav couldn't be read.");
    expect(useStore.getState().refresh).not.toHaveBeenCalled();
  });

  it("recording that starts while the files are being read refuses the drop: checked again after the reads", async () => {
    const slow = file("slow.wav");
    const read = slow.arrayBuffer.bind(slow);
    slow.arrayBuffer = async () => {
      // The first check has passed by now; the session changes under the read.
      useStore.setState((s) => ({ transport: { ...s.transport, recording: true } }));
      return read();
    };
    await routeFileDrop([slow, file("b.wav")], { x: 260, y: 10, target: el("vox-lane") });
    expect(calls).toEqual([]);                             // no batch_begin, no import
    expect(useStore.getState().lastError).toBe(RECORDING_REFUSAL);
  });

  it("several files are one undo step: every file is read first, then batch_begin, the imports, batch_end", async () => {
    const order: string[] = [];
    const tracked = (name: string) => {
      const f = file(name);
      const read = f.arrayBuffer.bind(f);
      f.arrayBuffer = async () => { order.push(`read ${name}`); return read(); };
      return f;
    };
    const exec = useStore.getState().exec as unknown as ReturnType<typeof vi.fn>;
    exec.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
      order.push(command); calls.push({ command, args });
      return { ok: true, command };
    });
    await routeFileDrop([tracked("a.wav"), tracked("b.wav")], { x: 260, y: 10, target: el("vox-lane") });
    expect(order).toEqual(["read a.wav", "read b.wav", "batch_begin", "import_clip_data", "import_clip_data", "batch_end"]);
    expect(calls[0].args).toEqual({ name: "drop audio" });
    expect(calls[1].args).toMatchObject({ name: "a.wav", trackId: "vox", start: 1 });
    expect(calls[2].args).toMatchObject({ name: "b.wav", newTrack: true, start: 1 });
    expect(calls[2].args).not.toHaveProperty("trackId");
  });

  it("a non-audio file among good ones is skipped with a note; a refused import is reported and the rest land", async () => {
    answers.import_clip_data = { ok: false, command: "import_clip_data", error: "not a supported audio file" };
    await routeFileDrop([file("lyrics.txt", "text/plain"), file("a.wav")], { x: 260, y: 10, target: el("vox-lane") });
    expect(commands()).toEqual(["import_clip_data"]);
    expect(useStore.getState().lastError).toBe(
      "lyrics.txt isn't an audio file. Mosh takes .wav, .mp3, .aiff, .flac or .ogg. a.wav wasn't added: not a supported audio file");
  });

  it("only a non-audio file: a plain note and no command", async () => {
    await routeFileDrop([file("lyrics.txt", "text/plain")], { x: 260, y: 10, target: el("vox-lane") });
    expect(calls).toEqual([]);
    expect(useStore.getState().lastError).toContain("lyrics.txt isn't an audio file");
  });

  it("on a dialog: refused, no command", async () => {
    await routeFileDrop([file("a.wav")], { x: 5, y: 5, target: el("dialog-btn") });
    expect(calls).toEqual([]);
    expect(useStore.getState().lastError).toBe(OVERLAY_REFUSAL);
  });

  it("while recording: refused, no command", async () => {
    useStore.setState((s) => ({ transport: { ...s.transport, recording: true } }));
    expect(dropRefusal()).toBe(RECORDING_REFUSAL);
    await routeFileDrop([file("a.wav")], { x: 260, y: 10, target: el("vox-lane") });
    await routeSampleDrop("/samples/kick.wav", { x: 260, y: 10, target: el("vox-lane") });
    expect(calls).toEqual([]);
    expect(useStore.getState().lastError).toBe(RECORDING_REFUSAL);
  });

  it("while Moshi holds a transaction (a dock batch, or a live task): refused, no command", async () => {
    useStore.setState({ agentBusy: true });
    await routeFileDrop([file("a.wav")], { x: 260, y: 10, target: el("vox-lane") });
    expect(useStore.getState().lastError).toBe(MOSHI_REFUSAL);
    useStore.setState({ agentBusy: false, lastError: null });
    useTaskStore.setState({ current: {} as never });
    expect(dropRefusal()).toBe(MOSHI_REFUSAL);
    await routeFileDrop([file("a.wav")], { x: 260, y: 10, target: el("vox-lane") });
    expect(calls).toEqual([]);
    expect(useStore.getState().lastError).toBe(MOSHI_REFUSAL);
    useTaskStore.setState({ current: null });
  });

  it("a sample-browser row on a lane is import_clip by path, with the same rule", async () => {
    await routeSampleDrop("/samples/kick.wav", { x: 460, y: 10, target: el("vox-lane") });
    await routeSampleDrop("/samples/kick.wav", { x: 460, y: 10, target: el("keys-lane") });
    expect(calls).toEqual([
      { command: "import_clip", args: { file: "/samples/kick.wav", trackId: "vox", startSeconds: 3 } },
      { command: "import_clip", args: { file: "/samples/kick.wav", newTrack: true, startSeconds: 3 } },
    ]);
  });

  it("the browser's Import button: the selected track when it takes audio, else a new track", () => {
    useStore.setState({ selectedTrackId: "vox" });
    expect(importTargetForSelection()).toEqual({ trackId: "vox" });
    useStore.setState({ selectedTrackId: "keys" });
    expect(importTargetForSelection()).toEqual({ newTrack: true });
    useStore.setState({ selectedTrackId: null });
    expect(importTargetForSelection()).toEqual({ newTrack: true });
    useStore.setState({ selectedTrackId: "gone" });
    expect(importTargetForSelection()).toEqual({ newTrack: true });
  });

  it("the browser's Import button with the loop's takes lane selected: the empty Beat track, else a new track", () => {
    const loop = { engaged: true, leadTrackId: "vox", takesTrackId: "takes" };
    const songTracks = (beatClips: Track["clips"]) => [
      track("takes", { name: "Recording" }), track("vox", { name: "Lead vocal" }),
      track("adlibs", { name: "Ad-libs" }), track("song-beat", { name: "Beat", clips: beatClips }),
    ];
    useStartMemory.setState({ ids: { backingTrackId: "song-beat", leadTrackId: "vox", takesTrackId: "takes" } });
    useStore.setState({ selectedTrackId: "takes", masterSelected: false, snapshot: { tracks: songTracks([]), loop } as never });
    expect(importTargetForSelection()).toEqual({ trackId: "song-beat" });
    // The Beat track already holds a beat: the file gets a track of its own, still not the takes lane.
    useStore.setState({ snapshot: { tracks: songTracks([waveClip]), loop } as never });
    expect(importTargetForSelection()).toEqual({ newTrack: true });
    // Any other selected audio track keeps the old rule.
    useStore.setState({ selectedTrackId: "adlibs" });
    expect(importTargetForSelection()).toEqual({ trackId: "adlibs" });
    useStartMemory.setState({ ids: { backingTrackId: null, leadTrackId: null, takesTrackId: null } });
    useStore.setState({ selectedTrackId: null, snapshot: null });
  });

  it("the browser's Import button with the Master row selected: a new track, not the hidden selection", () => {
    useStore.setState({ selectedTrackId: "vox", masterSelected: true });
    expect(importTargetForSelection()).toEqual({ newTrack: true });
    useStore.setState({ masterSelected: false });
    expect(importTargetForSelection()).toEqual({ trackId: "vox" });
  });
});

// ── every import that lands is announced to the first-beat suggestion ───────────────────
describe("routeFileDrop / routeSampleDrop announce what landed (beatSuggestStore.notifyAudioImported)", () => {
  let calls: { command: string; args: Record<string, unknown> }[];
  let refuseImport: (name: string) => boolean;
  let unmountHost: () => void;
  const file = (name: string) => new File([new Uint8Array([82, 73, 70, 70])], name, { type: "audio/wav" });
  const prompt = () => useBeatSuggest.getState().prompt;
  const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0)); };

  beforeEach(() => {
    buildArrangement();
    __resetBeatSuggestForTests();
    __resetStartMemoryForTests();
    calls = [];
    refuseImport = () => false;
    let nextClip = 1;
    // A small engine: an import puts a wave clip on its track (a new track for newTrack) and
    // answers with the clip and the track, as native does.
    let tracks: Track[] = [track("vox", { name: "Lead vocal" }), track("keys", { plugins: [{ isInstrument: true } as never] })];
    const publish = () => useStore.setState({ snapshot: { tracks, session: { tempo: 120 }, transport: {} } as never });
    const engine = async (command: string, args: Record<string, unknown> = {}): Promise<CommandResult> => {
      calls.push({ command, args });
      if (command === "import_clip_data" || command === "import_clip") {
        const name = command === "import_clip" ? String(args.file).split("/").pop()! : String(args.name);
        if (refuseImport(name)) return { ok: false, command, error: "not a supported audio file" };
        // A file named kick… is a 0.4 s one-shot, one named bar… a 1.71 s one-bar loop; the rest are 4 s.
        const length = /^kick/.test(name) ? 0.4 : /^bar/.test(name) ? 1.71 : 4;
        const clip = { id: `clip${nextClip++}`, name, type: "wave", start: 0, length, offset: 0 } as Track["clips"][number];
        const trackId = typeof args.trackId === "string" ? args.trackId : `new${nextClip}`;
        tracks = tracks.some((t) => t.id === trackId)
          ? tracks.map((t) => (t.id === trackId ? { ...t, clips: [...t.clips, clip] } : t))
          : [...tracks, track(trackId, { name, clips: [clip] })];
        return { ok: true, command, data: { clipId: clip.id, trackId, file: `/imports/${name}` } };
      }
      if (command === "detect_clip_analysis") {
        await new Promise((r) => setTimeout(r, 0));   // it answers after the drop has finished, as the worker does
        return { ok: true, command, data: { clipId: args.clipId, bpm: 140, bpmConfidence: 0.8, key: { tonic: "F", mode: "minor", confidence: 0.8, margin: 0.2 } } };
      }
      return { ok: true, command };
    };
    // Edits go through the store's exec, which (like the real one) clears the error bar on
    // a success; the listening read goes straight to the engine, as it does over the bridge.
    const exec = vi.fn(async (command: string, args: Record<string, unknown> = {}): Promise<CommandResult> => {
      const result = await engine(command, args);
      if (result.ok) useStore.setState({ lastError: null });
      return result;
    });
    __setBeatListenForTests(engine);
    useStore.setState({
      exec: exec as never, refresh: vi.fn(async () => { publish(); }) as never,
      selectedTrackId: "keys", pxPerSec: 100, snap: false, lastError: null, agentBusy: false,
    });
    publish();
    useStore.setState((s) => ({ transport: { ...s.transport, position: 6, recording: false } }));
    useTaskStore.setState({ current: null });
    unmountHost = mountBeatSuggestHost();
  });
  afterEach(() => { unmountHost(); document.body.innerHTML = ""; useStore.setState({ snapshot: null, lastError: null }); });

  it("a first beat dropped on a lane is listened to once and proposed", async () => {
    await routeFileDrop([file("drill.wav")], { x: 460, y: 10, target: el("vox-lane") });
    await settle();
    expect(calls.map((c) => c.command)).toEqual(["import_clip_data", "detect_clip_analysis"]);
    expect(calls[1].args).toEqual({ clipId: "clip1" });
    expect(prompt()).toMatchObject({ phase: "ready", clipId: "clip1", fileName: "drill.wav", form: { bpmText: "140", keyLabel: "F", scale: "Minor" } });
  });

  it("several files at once: only the first that landed is asked about, after the batch has closed", async () => {
    await routeFileDrop([file("a.wav"), file("b.wav"), file("c.wav")], { x: 660, y: 300, target: el("tracks") });
    await settle();
    expect(calls.map((c) => c.command)).toEqual([
      "batch_begin", "import_clip_data", "import_clip_data", "import_clip_data", "batch_end", "detect_clip_analysis",
    ]);
    expect(prompt()).toMatchObject({ clipId: "clip1", fileName: "a.wav" });
  });

  it("a one-shot dropped together with the beat: the beat is the one asked about, not the kick that landed first", async () => {
    await routeFileDrop([file("kick.wav"), file("beat.wav")], { x: 660, y: 300, target: el("tracks") });
    await settle();
    expect(calls.filter((c) => c.command === "detect_clip_analysis").map((c) => c.args)).toEqual([{ clipId: "clip2" }]);
    expect(prompt()).toMatchObject({ phase: "ready", clipId: "clip2", fileName: "beat.wav" });
  });

  it("only one-shots dropped: the first is reported, nothing is raised, and a beat dropped later still asks", async () => {
    await routeFileDrop([file("kick.wav"), file("kick2.wav")], { x: 660, y: 300, target: el("tracks") });
    await settle();
    expect(prompt()).toBeNull();
    expect(calls.some((c) => c.command === "detect_clip_analysis")).toBe(false);
    await routeFileDrop([file("beat.wav")], { x: 660, y: 300, target: el("tracks") });
    await settle();
    expect(prompt()).toMatchObject({ clipId: "clip3", fileName: "beat.wav" });
  });

  it("a one-bar loop under 2 s on a track of its own is a one-shot: the longer file beside it is asked about", async () => {
    // On a new track (the empty space) the 1.71 s loop is under the floor: the 4 s file after it is asked about.
    await routeFileDrop([file("bar140.wav"), file("pad.wav")], { x: 660, y: 300, target: el("tracks") });
    await settle();
    expect(prompt()).toMatchObject({ clipId: "clip2", fileName: "pad.wav" });
  });

  it("an 808 over the Beat lane's 1 s floor does not stand in for the beat dropped beside it", () => {
    const beat = track("beat", { name: "Beat" });
    const before = { tracks: [beat, track("vox", { name: "Lead vocal" })] } as never;
    const clip = (id: string, length: number) => ({ id, name: id, type: "wave", start: 0, length, offset: 0 }) as Track["clips"][number];
    useStore.setState({ snapshot: { tracks: [{ ...beat, clips: [clip("c808", 1.2)] }, track("new1", { clips: [clip("cbeat", 4)] })], session: { tempo: 120 }, transport: {} } as never });
    const landed = [{ clipId: "c808", trackId: "beat" }, { clipId: "cbeat", trackId: "new1" }];
    expect(beatAmongLanded(landed, before)?.clipId).toBe("cbeat");
    // Alone with a shorter one-shot, the 1.2 s clip on the Beat lane is still the one picked.
    useStore.setState({ snapshot: { tracks: [{ ...beat, clips: [clip("c808", 1.2)] }, track("new1", { clips: [clip("ckick", 0.4)] })], session: { tempo: 120 }, transport: {} } as never });
    expect(beatAmongLanded([{ clipId: "ckick", trackId: "new1" }, { clipId: "c808", trackId: "beat" }], before)?.clipId).toBe("c808");
  });

  it("the first file refused: the next one that landed is the one asked about", async () => {
    refuseImport = (name) => name === "a.wav";
    await routeFileDrop([file("a.wav"), file("b.wav")], { x: 660, y: 300, target: el("tracks") });
    await settle();
    expect(prompt()).toMatchObject({ clipId: "clip1", fileName: "b.wav" });
    expect(useStore.getState().lastError).toContain("a.wav wasn't added");
  });

  it("a first beat dropped on a track HEADER is asked about too (it lands at the playhead)", async () => {
    await routeFileDrop([file("drill.wav")], { x: 40, y: 10, target: el("vox-hd") });
    await settle();
    expect(calls.map((c) => c.command)).toEqual(["import_clip_data", "detect_clip_analysis"]);
    expect(calls[0].args).toMatchObject({ trackId: "vox", start: 6 });
    expect(prompt()).toMatchObject({ phase: "ready", clipId: "clip1", fileName: "drill.wav" });
  });

  it("the drop's own notes are still in the error bar after the beat has been listened to", async () => {
    // A beat and a cover image in one drop: the image is skipped with a note, and the
    // analysis answers a moment later. Its success must not wipe the note.
    const cover = new File([new Uint8Array([1, 2, 3])], "cover.png", { type: "image/png" });
    await routeFileDrop([file("beat.wav"), cover], { x: 460, y: 10, target: el("vox-lane") });
    const note = useStore.getState().lastError;
    expect(note).toContain("cover.png");
    expect(prompt()?.phase).toBe("listening");
    await settle();
    expect(prompt()).toMatchObject({ phase: "ready", clipId: "clip1" });
    expect(useStore.getState().lastError).toBe(note);
  });

  it("with the checklist's Beat step open a dragged browser row is handed to the step, not imported here", async () => {
    const taken: string[] = [];
    const close = setBeatIntake((path, name) => { taken.push(`${path} as ${name}`); });
    await routeSampleDrop("/samples/dark loop.wav", { x: 460, y: 10, target: el("vox-lane") });
    await settle();
    expect(taken).toEqual(["/samples/dark loop.wav as dark loop.wav"]);
    expect(calls).toEqual([]);
    expect(prompt()).toBeNull();
    // A drop on a dialog is still refused before anything is offered.
    await routeSampleDrop("/samples/dark loop.wav", { x: 10, y: 10, target: el("dialog-btn") });
    expect(taken).toHaveLength(1);
    close();
    await routeSampleDrop("/samples/dark loop.wav", { x: 460, y: 10, target: el("vox-lane") });
    await settle();
    expect(calls.map((c) => c.command)).toEqual(["import_clip", "detect_clip_analysis"]);
  });

  it("an import that did not land announces nothing", async () => {
    refuseImport = () => true;
    await routeFileDrop([file("a.wav")], { x: 460, y: 10, target: el("vox-lane") });
    await routeSampleDrop("/samples/kick.wav", { x: 460, y: 10, target: el("vox-lane") });
    await settle();
    expect(calls.map((c) => c.command)).toEqual(["import_clip_data", "import_clip"]);
    expect(prompt()).toBeNull();
  });

  it("a sample-browser row dragged in is announced the same way, and a later drop is silent", async () => {
    await routeSampleDrop("/samples/dark loop.wav", { x: 460, y: 10, target: el("vox-lane") });
    await settle();
    expect(prompt()).toMatchObject({ phase: "ready", clipId: "clip1", fileName: "dark loop.wav" });
    keepBeatSuggest();
    calls = [];
    await routeFileDrop([file("vocal.wav")], { x: 460, y: 10, target: el("vox-lane") });
    await routeSampleDrop("/samples/kick.wav", { x: 660, y: 300, target: el("tracks") });
    await settle();
    expect(calls.map((c) => c.command)).toEqual(["import_clip_data", "import_clip"]);   // no second listen
    expect(prompt()).toBeNull();
  });
});

// ── an in-app sample drag, as WebKit shows it ────────────────────────────────────────────
// WebKit hides custom payload types while a drag is in flight, so `dataTransfer.types` on a
// dragover never names the sample MIME in the packaged app. The sample browser's rows
// announce the drag in module state instead (ui/sampleBrowserUtil); these events carry NO
// sample MIME in `types`, and the drop still routes.
describe("useV3FileDrop: a sample-browser row dragged onto the arrangement", () => {
  let calls: { command: string; args: Record<string, unknown> }[];
  let unmount: () => void;
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  /** A drag event as WebKit delivers it mid-flight: no custom type listed, payload unreadable. */
  const drag = (type: string, target: Element, x: number, types: string[] = [], data = "") => {
    const e = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(e, "dataTransfer", { value: { types, files: [], dropEffect: "none", getData: () => data } });
    Object.defineProperty(e, "clientX", { value: x });
    Object.defineProperty(e, "clientY", { value: 10 });
    act(() => { target.dispatchEvent(e); });
    return e;
  };
  function Mount() { useV3FileDrop(); return null; }

  beforeEach(async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    buildArrangement();
    calls = [];
    const exec = vi.fn(async (command: string, args: Record<string, unknown> = {}): Promise<CommandResult> => {
      calls.push({ command, args });
      return { ok: true, command, data: { file: "/imports/kick.wav" } };
    });
    useStore.setState({
      exec: exec as never, refresh: vi.fn(async () => {}),
      snapshot: { tracks: [track("vox", { name: "Lead vocal" }), track("keys", { plugins: [{ isInstrument: true } as never] })], session: { tempo: 120 } } as never,
      selectedTrackId: "keys", pxPerSec: 100, snap: false, lastError: null, agentBusy: false,
    });
    useStore.setState((s) => ({ transport: { ...s.transport, position: 6, recording: false } }));
    useTaskStore.setState({ current: null });
    useV3.setState({ dropHover: null });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => { root.render(React.createElement(Mount)); });
    unmount = () => act(() => root.unmount());
  });
  afterEach(() => { unmount(); endSampleDrag(); document.body.innerHTML = ""; useStore.setState({ snapshot: null, lastError: null }); });

  it("with no sample drag announced, a drag that lists no types is not ours: no hover, no import", async () => {
    const over = drag("dragover", el("vox-lane"), 460);
    expect(over.defaultPrevented).toBe(false);
    expect(useV3.getState().dropHover).toBeNull();
    drag("drop", el("vox-lane"), 460);
    await settle();
    expect(calls).toEqual([]);
  });

  it("an announced drag marks the lane on dragover and lands there on drop, with no sample type in the event", async () => {
    beginSampleDrag("/samples/kick.wav");
    expect(sampleDragInFlight({ dataTransfer: { types: [] } as never })).toBe(true);
    const over = drag("dragover", el("vox-lane"), 460);
    expect(over.defaultPrevented).toBe(true);              // what lets the drop fire at all
    expect(useV3.getState().dropHover).toEqual({ target: "vox", label: "Add to Lead vocal" });
    drag("dragover", el("keys-lane"), 460);
    expect(useV3.getState().dropHover).toEqual({ target: "new", label: "New audio track" });

    drag("drop", el("vox-lane"), 460);
    await settle();
    expect(calls).toEqual([{ command: "import_clip", args: { file: "/samples/kick.wav", trackId: "vox", startSeconds: 3 } }]);
    expect(useV3.getState().dropHover).toBeNull();
    expect(activeSampleDrag()).toBeNull();                 // the drag is over
  });

  it("outside the arrangement the drag is left alone (the sampler's cells and the drum pads take it)", async () => {
    beginSampleDrag("/samples/kick.wav");
    const over = drag("dragover", el("top"), 5);
    expect(over.defaultPrevented).toBe(false);
    expect(useV3.getState().dropHover).toBeNull();
    drag("drop", el("top"), 5);
    await settle();
    expect(calls).toEqual([]);
    expect(activeSampleDrag()).toBeNull();
  });

  it("a cancelled drag (dragend with no drop) clears the hover and the state", () => {
    beginSampleDrag("/samples/kick.wav");
    drag("dragover", el("vox-lane"), 460);
    expect(useV3.getState().dropHover).not.toBeNull();
    drag("dragend", el("top"), 5);
    expect(useV3.getState().dropHover).toBeNull();
    expect(activeSampleDrag()).toBeNull();
  });

  it("a new in-page drag starts clean: a stale announcement (its row unmounted mid-drag) is not carried over", async () => {
    beginSampleDrag("/samples/kick.wav");                  // the row vanished; no dragend ever came
    drag("dragstart", el("top"), 5);                       // some other drag begins (a plugin header)
    expect(activeSampleDrag()).toBeNull();
    const over = drag("dragover", el("vox-lane"), 460);
    expect(over.defaultPrevented).toBe(false);
    drag("drop", el("vox-lane"), 460);
    await settle();
    expect(calls).toEqual([]);
  });

  it("an OS file drag is never taken for a sample row, even with a stale announcement", () => {
    beginSampleDrag("/samples/kick.wav");
    expect(sampleDragInFlight({ dataTransfer: { types: ["Files"] } as never })).toBe(false);
    const over = drag("dragover", el("vox-lane"), 460, ["Files"]);
    expect(over.defaultPrevented).toBe(false);             // this hook leaves it to useFileDrop's listener
  });
});
