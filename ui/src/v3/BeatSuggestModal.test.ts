import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __resetMockForTests, mockExecute, mockSnapshot } from "../bridge.mock";
import { escapeStackDepth } from "../hooks/escapeStack";
import { useStore } from "../store";
import type { CommandResult, Snapshot } from "../types";
import { BeatSuggestModal } from "./BeatSuggestModal";
import {
  __resetBeatSuggestForTests, __setBeatListenForTests, acceptBeatSuggest, beatAmongLanded, closeStaleBeatSuggest, editBeatSuggest, keepBeatSuggest,
  mountBeatSuggestHost, notifyAudioImported, offerToBeatStep, setBeatIntake, useBeatSuggest,
} from "./beatSuggestStore";
import { __resetStartMemoryForTests, useStartMemory } from "./startMemory";

// The first-beat pop-up against the in-memory mock engine (real batches, real undo): when
// an import raises it, what it runs, and what it hands to the checklist. Every command the
// app sends goes through the logged engine below: edits by way of the store's exec, which
// (like the real one) writes a refusal to the app's error bar and clears the bar on a
// success; the listening read straight to the engine, as it goes straight over the bridge.

type Call = { command: string; args: Record<string, unknown> };
const BEAT = "/mock/beats/night-drive.wav";   // 88 BPM, F minor; neither is in the name

let calls: Call[];
let refuse: ((call: Call) => string | null) | null;
let hold: { command: string; gate: Promise<void> } | null;
/** The commands that went through the store's exec (the ones that touch the error bar). */
let viaStoreExec: string[];
const commands = () => calls.map((c) => c.command);
const mutations = () => commands().filter((c) => c !== "detect_clip_analysis");

// As the store's refresh: the snapshot, and the live transport seeded from it (all but
// `recording`, which the tests set by hand: the mock cannot record).
const sync = async () => {
  const snapshot = await mockSnapshot<Snapshot>();
  const recording = useStore.getState().transport.recording;
  useStore.setState({ snapshot, ...(snapshot.transport ? { transport: { ...snapshot.transport, recording } } : {}) });
};
const snap = () => useStore.getState().snapshot!;
const named = (name: string) => snap().tracks.find((t) => t.name === name)!;
const prompt = () => useBeatSuggest.getState().prompt;
const beatMemory = () => useStartMemory.getState().beat;

/** An import the way the app's routes do it: the song before, the command, a refresh, the notify. */
async function importFile(file: string, target: { trackId: string } | { newTrack: true }, notify = true) {
  const before = snap();
  const result = await useStore.getState().exec("import_clip", { file, ...target, startSeconds: 0 });
  await sync();
  const data = result.data as { clipId: string; trackId: string };
  const done = notify
    ? notifyAudioImported({ clipId: data.clipId, trackId: data.trackId, fileName: file.split("/").pop()!, before })
    : Promise.resolve();
  return { ...data, done };
}

/** A gate that holds one command until the test opens it. */
function gateOn(command: string): () => void {
  let open!: () => void;
  hold = { command, gate: new Promise<void>((resolve) => { open = resolve; }) };
  return () => { hold = null; open(); };
}

const KEY_LABELS = ["C", "C#/Db", "D", "D#/Eb", "E", "F", "F#/Gb", "G", "G#/Ab", "A", "A#/Bb", "B"];
const SCALES = ["Chromatic", "Major", "Minor"];
function tunerOn(name: string): string {
  const tuner = named(name).plugins!.find((p) => p.type === "moshAutoTune")!;
  const value = (i: number) => tuner.params.find((p) => p.index === i)!.value;
  return `${KEY_LABELS[Math.round(value(0) * 11)]} ${SCALES[Math.round(value(1) * 2)]}`;
}

beforeEach(async () => {
  window.localStorage.clear();
  __resetMockForTests();
  __resetBeatSuggestForTests();
  __resetStartMemoryForTests();
  calls = [];
  refuse = null;
  hold = null;
  const engine = async (command: string, args: Record<string, unknown> = {}): Promise<CommandResult> => {
    const call = { command, args };
    calls.push(call);
    if (hold?.command === command) await hold.gate;
    const refused = refuse?.(call);
    return refused ? { ok: false, command, error: refused } : mockExecute<CommandResult>({ command, args });
  };
  viaStoreExec = [];
  __setBeatListenForTests(engine);
  useStore.setState({
    exec: (async (command: string, args: Record<string, unknown> = {}): Promise<CommandResult> => {
      viaStoreExec.push(command);
      const result = await engine(command, args);
      useStore.setState({ lastError: result.ok ? null : (result.error ?? `${command} failed`) });   // as store.exec does
      return result;
    }) as never,
    refresh: sync as never,
    projectEpoch: 7,
    lastError: null,
  });
  useStore.setState((s) => ({ transport: { ...s.transport, recording: false } }));
  await mockExecute({ command: "new_project", args: { template: "vocal" } });
  await sync();
});
afterEach(() => { useStore.setState({ snapshot: null }); });

describe("notifyAudioImported: which import raises the suggestion", () => {
  it("raises nothing where no pop-up is mounted (another shell)", async () => {
    const beat = await importFile(BEAT, { trackId: named("Beat").id });
    await beat.done;
    expect(prompt()).toBeNull();
    expect(commands()).toEqual(["import_clip"]);
  });

  it("the first beat: listening at once, then what was heard, having run only the read", async () => {
    const unmount = mountBeatSuggestHost();
    const answer = gateOn("detect_clip_analysis");
    const beat = await importFile(BEAT, { trackId: named("Beat").id });
    expect(prompt()).toMatchObject({ phase: "listening", clipId: beat.clipId, fileName: "night-drive.wav", epoch: 7, proposal: null });
    answer();
    await beat.done;
    expect(prompt()).toMatchObject({
      phase: "ready", error: null, busy: false,
      form: { bpmText: "88", keyLabel: "F", scale: "Minor" },
      proposal: { tempo: { bpm: 88, source: "detected", sure: true }, key: { tonic: "F", mode: "minor", sure: true } },
    });
    expect(commands()).toEqual(["import_clip", "detect_clip_analysis"]);
    expect(calls[1].args).toEqual({ clipId: beat.clipId });
    expect(snap().session.tempo).toBe(120);
    unmount();
    expect(prompt()).toBeNull();
  });

  it("a song with no audio yet: the first clip asks wherever it lands, even on a new track", async () => {
    mountBeatSuggestHost();
    const beat = await importFile(BEAT, { newTrack: true });
    await beat.done;
    expect(prompt()).toMatchObject({ phase: "ready", clipId: beat.clipId });
  });

  it("every later import is silent: a second beat on Beat, and a vocal on another track", async () => {
    mountBeatSuggestHost();
    const first = await importFile(BEAT, { trackId: named("Beat").id });
    await first.done;
    keepBeatSuggest();
    calls = [];
    await (await importFile(BEAT, { trackId: named("Beat").id })).done;
    await (await importFile("/Users/you/vocal_take.wav", { trackId: named("Ad-libs").id })).done;
    expect(prompt()).toBeNull();
    expect(commands()).toEqual(["import_clip", "import_clip"]);
  });

  it("audio elsewhere first, then the first clip on the empty Beat track: that one asks", async () => {
    mountBeatSuggestHost();
    const vocal = await importFile("/Users/you/guitar.wav", { newTrack: true }, false);
    expect(vocal.clipId).toBeTruthy();
    await (await importFile("/Users/you/kick.wav", { trackId: named("Lead vocal").id })).done;
    expect(prompt()).toBeNull();                       // not the Beat track, and not the first audio
    const beat = await importFile(BEAT, { trackId: named("Beat").id });
    await beat.done;
    expect(prompt()).toMatchObject({ phase: "ready", clipId: beat.clipId });
  });

  it("a song is asked once: a beat on a new track, then another on the still-empty Beat track", async () => {
    mountBeatSuggestHost();
    const first = await importFile(BEAT, { newTrack: true });
    await first.done;
    expect(prompt()).toMatchObject({ phase: "ready", clipId: first.clipId });
    await acceptBeatSuggest();
    expect(prompt()).toBeNull();
    expect(snap().session.tempo).toBe(88);
    expect(named("Beat").clips).toHaveLength(0);
    calls = [];
    await (await importFile("/Users/you/loop 140bpm Gmin.wav", { trackId: named("Beat").id })).done;
    expect(prompt()).toBeNull();
    expect(commands()).toEqual(["import_clip"]);     // not listened to, nothing offered
    expect(snap().session.tempo).toBe(88);
  });

  it("the beat that was asked about is undone: the next first beat asks again", async () => {
    mountBeatSuggestHost();
    const first = await importFile(BEAT, { newTrack: true });
    await first.done;
    keepBeatSuggest();
    await mockExecute({ command: "undo", args: {} });   // the wrong file: take it back out
    await sync();
    const second = await importFile(BEAT, { trackId: named("Beat").id });
    await second.done;
    expect(prompt()).toMatchObject({ phase: "ready", clipId: second.clipId });
  });

  it("a take recorded first does not make the beat a later one, on a track of its own", async () => {
    mountBeatSuggestHost();
    // A scratch take on the takes lane (a wave clip there), not announced: it was recorded.
    // Found by the loop's pair, never by name (the template calls it "Recording").
    const takes = snap().tracks.find((t) => t.id === snap().loop!.takesTrackId)!;
    await importFile("/Users/you/take 1.wav", { trackId: takes.id }, false);
    expect(snap().tracks.find((t) => t.id === takes.id)!.clips).toHaveLength(1);
    const beat = await importFile(BEAT, { newTrack: true });
    await beat.done;
    expect(prompt()).toMatchObject({ phase: "ready", clipId: beat.clipId, form: { bpmText: "88" } });
  });

  it("a take on Ad-libs is singing too: the beat after it is still the first beat", async () => {
    mountBeatSuggestHost();
    const adlibs = named("Ad-libs");
    await importFile("/Users/you/adlib take.wav", { trackId: adlibs.id }, false);
    expect(named("Ad-libs").clips).toHaveLength(1);
    const beat = await importFile(BEAT, { newTrack: true });
    await beat.done;
    expect(prompt()).toMatchObject({ phase: "ready", clipId: beat.clipId, form: { bpmText: "88" } });
  });

  it("a key heard with a tiny margin: the line asks, the form still fills its scale, and Use writes that key (the owner's case)", async () => {
    mountBeatSuggestHost();
    __setBeatListenForTests(async (command, args) => {
      calls.push({ command, args: args ?? {} });
      return { ok: true, command, data: { clipId: args?.clipId, bpm: 88, bpmConfidence: 0.8, key: { tonic: "D", mode: "major", confidence: 0.5, margin: 0.01 } } };
    });
    const tunerBefore = tunerOn("Lead vocal");
    await (await importFile(BEAT, { trackId: named("Beat").id })).done;
    expect(prompt()).toMatchObject({ phase: "ready", proposal: { key: { tonic: "D", mode: "major", sure: false } }, form: { bpmText: "88", keyLabel: "D", scale: "Major" } });
    calls = [];
    await acceptBeatSuggest();
    expect(commands()[0]).toBe("batch_begin");
    expect(commands()).toContain("set_tempo");
    expect(commands().at(-1)).toBe("set_key");
    expect(tunerBefore).not.toBe("D Major");
    expect(tunerOn("Lead vocal")).toBe("D Major");
    expect(tunerOn("Recording")).toBe("D Major");
    expect(snap().session.key).toMatchObject({ tonic: "D", mode: "major", explicit: true });
  });

  it("a one-bar 140 BPM loop (1.71 s) on the Beat track is the beat: it asks, and of several landed it is the one picked", async () => {
    mountBeatSuggestHost();
    const shorten = (clipId: string, length: number) => useStore.setState({
      snapshot: { ...snap(), tracks: snap().tracks.map((t) => ({ ...t, clips: t.clips.map((c) => (c.id === clipId ? { ...c, length } : c)) })) },
    });
    const before = snap();
    const beatTrack = named("Beat").id;
    const a = (await useStore.getState().exec("import_clip", { file: "/Users/you/loop.wav", trackId: beatTrack, startSeconds: 0 })).data as { clipId: string; trackId: string };
    const b = (await useStore.getState().exec("import_clip", { file: "/Users/you/loop2.wav", newTrack: true, startSeconds: 0 })).data as { clipId: string; trackId: string };
    await sync();
    shorten(a.clipId, 1.71);
    shorten(b.clipId, 1.71);
    // The same length: a beat on the Beat track, a one-shot on a track of its own.
    expect(beatAmongLanded([b, a], before)).toBe(a);
    expect(beatAmongLanded([a, b], before)).toBe(a);
    expect(beatAmongLanded([b], before)).toBe(b);
    expect(beatAmongLanded([], before)).toBeNull();
    // Neither long enough: the first.
    shorten(a.clipId, 0.5);
    expect(beatAmongLanded([b, a], before)).toBe(b);
    shorten(a.clipId, 1.71);
    await notifyAudioImported({ ...a, fileName: "loop.wav", before });
    expect(prompt()).toMatchObject({ phase: "ready", clipId: a.clipId });
  });

  it("a one-shot raises nothing and does not use up the song's suggestion", async () => {
    mountBeatSuggestHost();
    // A kick, 0.4 s long (the mock imports everything at 4 s, so shorten it as the engine would report it).
    const before = snap();
    const result = await useStore.getState().exec("import_clip", { file: "/Users/you/kick.wav", newTrack: true, startSeconds: 0 });
    await sync();
    const kick = result.data as { clipId: string; trackId: string };
    useStore.setState({
      snapshot: { ...snap(), tracks: snap().tracks.map((t) => ({ ...t, clips: t.clips.map((c) => (c.id === kick.clipId ? { ...c, length: 0.4 } : c)) })) },
    });
    const shortSong = snap();
    await notifyAudioImported({ ...kick, fileName: "kick.wav", before });
    expect(prompt()).toBeNull();
    expect(commands()).toEqual(["import_clip"]);

    // The beat, on a new track, with the kick already in the song.
    const beatResult = await useStore.getState().exec("import_clip", { file: BEAT, newTrack: true, startSeconds: 0 });
    const beat = beatResult.data as { clipId: string; trackId: string };
    await sync();
    await notifyAudioImported({ ...beat, fileName: "night-drive.wav", before: shortSong });
    expect(prompt()).toMatchObject({ phase: "ready", clipId: beat.clipId });
  });

  it("with the checklist's Beat step open nothing is raised: the step owns the first beat", async () => {
    mountBeatSuggestHost();
    const taken: string[] = [];
    const close = setBeatIntake((file, fileName) => { taken.push(`${file} as ${fileName}`); });
    // The browser's Import and a dragged row offer the file to the step first...
    expect(await offerToBeatStep("/samples/dark loop.wav", "dark loop.wav")).toBe(true);
    expect(taken).toEqual(["/samples/dark loop.wav as dark loop.wav"]);
    // ...and an import that lands anyway (a second chosen file) is not asked about.
    await (await importFile(BEAT, { newTrack: true })).done;
    expect(prompt()).toBeNull();
    expect(commands()).toEqual(["import_clip"]);
    close();
    // The step closed: nothing takes the file, and the first beat asks.
    expect(await offerToBeatStep("/samples/dark loop.wav", "dark loop.wav")).toBe(false);
    expect(taken).toHaveLength(1);
    await mockExecute({ command: "undo", args: {} });
    await sync();
    const beat = await importFile(BEAT, { newTrack: true });
    await beat.done;
    expect(prompt()).toMatchObject({ phase: "ready", clipId: beat.clipId });
  });

  it("listening leaves the app's error bar alone: the drop's own note is still there when the answer comes", async () => {
    mountBeatSuggestHost();
    const answer = gateOn("detect_clip_analysis");
    const beat = await importFile(BEAT, { trackId: named("Beat").id });
    // What routeFileDrop does right after starting the announcement.
    useStore.getState().setLastError("cover.png isn't an audio file.");
    answer();
    await beat.done;
    expect(prompt()).toMatchObject({ phase: "ready", form: { bpmText: "88" } });
    expect(useStore.getState().lastError).toBe("cover.png isn't an audio file.");
    expect(viaStoreExec).toEqual(["import_clip"]);              // the read did not go through the store's exec
    expect(commands()).toEqual(["import_clip", "detect_clip_analysis"]);
  });

  it("a beat that could not be listened to says so in the pop-up only, not in the error bar", async () => {
    mountBeatSuggestHost();
    refuse = (c) => (c.command === "detect_clip_analysis" ? "cannot read the audio file" : null);
    await (await importFile(BEAT, { trackId: named("Beat").id })).done;
    expect(prompt()).toMatchObject({ phase: "ready", error: "cannot read the audio file" });
    expect(useStore.getState().lastError).toBeNull();
    keepBeatSuggest();
    expect(useStore.getState().lastError).toBeNull();
  });

  it("never over an open suggestion, and never while a take is being recorded", async () => {
    mountBeatSuggestHost();
    const first = await importFile(BEAT, { newTrack: true });
    await first.done;
    const token = prompt()!.token;
    await (await importFile(BEAT, { trackId: named("Beat").id })).done;   // the empty Beat track, but one is open
    expect(prompt()).toMatchObject({ token, clipId: first.clipId });

    keepBeatSuggest();
    await mockExecute({ command: "new_project", args: { template: "vocal" } });
    await sync();
    useStore.setState((s) => ({ transport: { ...s.transport, recording: true } }));
    calls = [];
    await (await importFile(BEAT, { trackId: named("Beat").id })).done;
    expect(prompt()).toBeNull();
    expect(commands()).toEqual(["import_clip"]);
  });

  it("a beat that could not be listened to still opens the form, with the engine's words", async () => {
    mountBeatSuggestHost();
    refuse = (c) => (c.command === "detect_clip_analysis" ? "cannot read the audio file" : null);
    await (await importFile(BEAT, { trackId: named("Beat").id })).done;
    expect(prompt()).toMatchObject({
      phase: "ready", error: "cannot read the audio file",
      proposal: { tempo: { source: "session", bpm: 120 }, key: null },
      form: { bpmText: "120", scale: "none" },
    });
  });

  it("the import undone, or the project replaced, while listening: the answer opens nothing", async () => {
    mountBeatSuggestHost();
    let answer = gateOn("detect_clip_analysis");
    let beat = await importFile(BEAT, { trackId: named("Beat").id });
    await mockExecute({ command: "undo", args: {} });
    await sync();
    answer();
    await beat.done;
    expect(prompt()).toBeNull();

    answer = gateOn("detect_clip_analysis");
    beat = await importFile(BEAT, { trackId: named("Beat").id });
    expect(prompt()?.phase).toBe("listening");
    useStore.setState({ projectEpoch: 8 });
    answer();
    await beat.done;
    expect(prompt()).toBeNull();
    expect(beatMemory().clipId).toBeNull();
  });
});

describe("Keep current", () => {
  it("runs no command, leaves no undo step, and hands what was heard to the checklist's Beat step", async () => {
    mountBeatSuggestHost();
    const beat = await importFile(BEAT, { trackId: named("Beat").id });
    await beat.done;
    const before = JSON.stringify(snap());
    calls = [];
    keepBeatSuggest();
    expect(prompt()).toBeNull();
    expect(calls).toEqual([]);
    await sync();
    expect(JSON.stringify(snap())).toBe(before);
    // The import is still the newest undo step: one undo removes the beat.
    await mockExecute({ command: "undo", args: {} });
    await sync();
    expect(named("Beat").clips).toHaveLength(0);

    expect(beatMemory()).toMatchObject({
      clipId: beat.clipId, fileName: "night-drive.wav", bpmText: "88", confirmed: false, adopted: false,
      proposal: { tempo: { bpm: 88 }, key: { tonic: "F", mode: "minor" } },
    });
    expect(useStartMemory.getState().progress.beat).toBe("todo");
    expect(useStartMemory.getState().epoch).toBe(7);     // so a new project forgets it
  });

  it("pressed while still listening: it closes, the late answer does not reopen it, and the Beat step still gets it", async () => {
    mountBeatSuggestHost();
    const answer = gateOn("detect_clip_analysis");
    const beat = await importFile(BEAT, { trackId: named("Beat").id });
    keepBeatSuggest();
    expect(prompt()).toBeNull();
    expect(beatMemory().proposal).toBeNull();
    answer();
    await beat.done;
    expect(prompt()).toBeNull();
    expect(mutations()).toEqual(["import_clip"]);
    expect(beatMemory()).toMatchObject({ clipId: beat.clipId, bpmText: "88", proposal: { key: { tonic: "F" } } });
  });

  it("a beat that is not on the Beat track is not the checklist's beat", async () => {
    mountBeatSuggestHost();
    await (await importFile(BEAT, { trackId: named("Lead vocal").id })).done;
    keepBeatSuggest();
    expect(beatMemory()).toMatchObject({ clipId: null, proposal: null });
  });
});

describe("closeStaleBeatSuggest", () => {
  it("closes when the clip is gone or the project changed, and otherwise leaves it open", async () => {
    mountBeatSuggestHost();
    await (await importFile(BEAT, { trackId: named("Beat").id })).done;
    closeStaleBeatSuggest(snap(), 7);
    expect(prompt()).not.toBeNull();
    closeStaleBeatSuggest(snap(), 8);
    expect(prompt()).toBeNull();

    await mockExecute({ command: "new_project", args: { template: "vocal" } });
    await sync();
    await (await importFile(BEAT, { trackId: named("Beat").id })).done;
    expect(prompt()).not.toBeNull();
    await mockExecute({ command: "undo", args: {} });
    await sync();
    closeStaleBeatSuggest(snap(), 7);
    expect(prompt()).toBeNull();
    expect(beatMemory().clipId).toBeNull();            // a stale close hands nothing over
  });
});

describe("Accept", () => {
  it("one batch for tempo and both tuners, then the song's key; the Beat step is done", async () => {
    mountBeatSuggestHost();
    const beat = await importFile(BEAT, { trackId: named("Beat").id });
    await beat.done;
    const tunerBefore = tunerOn("Lead vocal");
    const loopBefore = { ...snap().transport };
    calls = [];
    await acceptBeatSuggest();
    expect(commands()).toEqual([
      "batch_begin", "set_tempo", "set_plugin_param", "set_plugin_param", "set_plugin_param", "set_plugin_param", "batch_end", "set_key",
    ]);
    expect(calls[0].args).toEqual({ name: "Beat tempo and key" });
    expect(calls[1].args).toEqual({ bpm: 88 });
    expect(calls.at(-1)!.args).toEqual({ tonic: "F", mode: "minor" });
    expect(prompt()).toBeNull();
    expect(snap().session.tempo).toBe(88);
    expect(snap().session.key).toMatchObject({ tonic: "F", mode: "minor", explicit: true });
    expect(tunerOn("Lead vocal")).toBe("F Minor");
    expect(tunerOn("Recording")).toBe("F Minor");
    // No loop change from the pop-up.
    expect(snap().transport).toMatchObject({ looping: loopBefore.looping, loopStart: loopBefore.loopStart, loopEnd: loopBefore.loopEnd });

    expect(beatMemory()).toMatchObject({ clipId: beat.clipId, confirmed: true, confirmedBpm: 88, adopted: true, bpmText: "88" });
    expect(useStartMemory.getState().progress.beat).toBe("done");

    // One undo: tempo and tuner together; the key stays. A second removes the beat.
    await mockExecute({ command: "undo", args: {} });
    await sync();
    expect(snap().session.tempo).toBe(120);
    expect(tunerOn("Lead vocal")).toBe(tunerBefore);
    expect(tunerOn("Recording")).toBe(tunerBefore);
    expect(snap().session.key).toMatchObject({ tonic: "F", mode: "minor", explicit: true });
    expect(named("Beat").clips).toHaveLength(1);
    await mockExecute({ command: "undo", args: {} });
    await sync();
    expect(named("Beat").clips).toHaveLength(0);
  });

  it("applies what the form says after an edit: half the tempo, another key", async () => {
    mountBeatSuggestHost();
    await (await importFile(BEAT, { trackId: named("Beat").id })).done;
    editBeatSuggest({ bpmText: "44" });
    editBeatSuggest({ keyLabel: "G", scale: "Major" });
    calls = [];
    await acceptBeatSuggest();
    expect(calls.find((c) => c.command === "set_tempo")!.args).toEqual({ bpm: 44 });
    expect(calls.at(-1)).toEqual({ command: "set_key", args: { tonic: "G", mode: "major" } });
    expect(tunerOn("Lead vocal")).toBe("G Major");
    expect(beatMemory()).toMatchObject({ confirmedBpm: 44, bpmText: "44" });
  });

  it("No key: tempo only, no tuner write, no set_key", async () => {
    mountBeatSuggestHost();
    await (await importFile(BEAT, { trackId: named("Beat").id })).done;
    const tunerBefore = tunerOn("Lead vocal");
    editBeatSuggest({ scale: "none" });
    calls = [];
    await acceptBeatSuggest();
    expect(commands()).toEqual(["batch_begin", "set_tempo", "batch_end"]);
    expect(tunerOn("Lead vocal")).toBe(tunerBefore);
    expect(snap().session.key.explicit).toBe(false);
  });

  it("a refusal stays in the pop-up in the engine's words, and nothing is marked done", async () => {
    mountBeatSuggestHost();
    await (await importFile(BEAT, { trackId: named("Beat").id })).done;
    refuse = (c) => (c.command === "set_tempo" ? "tempo is locked by a peer" : null);
    await acceptBeatSuggest();
    expect(prompt()).toMatchObject({ phase: "ready", busy: false, error: "tempo is locked by a peer" });
    expect(snap().session.tempo).toBe(120);
    expect(beatMemory().confirmed).toBe(false);
    expect(useStartMemory.getState().progress.beat).toBe("todo");
    // Editing the form clears the old refusal; a second try goes through.
    editBeatSuggest({ bpmText: "88" });
    expect(prompt()!.error).toBeNull();
    refuse = null;
    await acceptBeatSuggest();
    expect(prompt()).toBeNull();
    expect(snap().session.tempo).toBe(88);
  });

  it("a refusal shown in the pop-up does not stay in the app's error bar after Keep current", async () => {
    mountBeatSuggestHost();
    await (await importFile(BEAT, { trackId: named("Beat").id })).done;
    // Refused at the first step, so no later success would clear the bar by itself.
    refuse = (c) => (c.command === "batch_begin" ? "a render is running" : null);
    await acceptBeatSuggest();
    expect(prompt()).toMatchObject({ phase: "ready", busy: false, error: "a render is running" });
    expect(useStore.getState().lastError).toBeNull();
    keepBeatSuggest();
    expect(prompt()).toBeNull();
    expect(useStore.getState().lastError).toBeNull();

    // Refused at the LAST step (set_key, after the batch landed): the same.
    await mockExecute({ command: "new_project", args: { template: "vocal" } });
    await sync();
    refuse = null;
    await (await importFile(BEAT, { trackId: named("Beat").id })).done;
    expect(prompt()?.phase).toBe("ready");
    refuse = (c) => (c.command === "set_key" ? "the key is locked by a peer" : null);
    await acceptBeatSuggest();
    expect(prompt()).toMatchObject({ error: "the key is locked by a peer" });
    expect(useStore.getState().lastError).toBeNull();
  });

  it("a refused Accept leaves the error bar as it was: the drop's note survives the clean-up commands", async () => {
    mountBeatSuggestHost();
    await (await importFile(BEAT, { trackId: named("Beat").id })).done;
    // A note from the drop that raised the pop-up, still showing.
    const note = "cover.png isn't an audio file. Mosh takes .wav, .mp3, .aiff, .flac or .ogg.";
    useStore.setState({ lastError: note });
    // Refused in the MIDDLE of the batch: batch_end then undo succeed, and each success clears the bar.
    refuse = (c) => (c.command === "set_plugin_param" ? "the track is locked by a peer" : null);
    await acceptBeatSuggest();
    expect(commands().slice(-2)).toEqual(["batch_end", "undo"]);
    expect(prompt()).toMatchObject({ phase: "ready", busy: false, error: "the track is locked by a peer" });
    expect(useStore.getState().lastError).toBe(note);
    expect(snap().session.tempo).toBe(120);
    // An Accept that goes through clears the bar as any successful edit does.
    refuse = null;
    await acceptBeatSuggest();
    expect(prompt()).toBeNull();
    expect(useStore.getState().lastError).toBeNull();
  });

  it("does nothing while a take is being recorded, while listening, or with no tempo typed", async () => {
    mountBeatSuggestHost();
    const answer = gateOn("detect_clip_analysis");
    const beat = await importFile(BEAT, { trackId: named("Beat").id });
    calls = [];
    await acceptBeatSuggest();                            // still listening
    answer();
    await beat.done;
    useStore.setState((s) => ({ transport: { ...s.transport, recording: true } }));
    await acceptBeatSuggest();                            // recording
    useStore.setState((s) => ({ transport: { ...s.transport, recording: false } }));
    editBeatSuggest({ bpmText: "" });
    await acceptBeatSuggest();                            // nothing typed
    expect(mutations()).toEqual([]);
    expect(prompt()).not.toBeNull();
  });

  it("on a beat that is not on the Beat track: the song is set, the checklist's Beat step is not touched", async () => {
    mountBeatSuggestHost();
    await (await importFile(BEAT, { trackId: named("Ad-libs").id })).done;
    await acceptBeatSuggest();
    expect(snap().session.tempo).toBe(88);
    expect(beatMemory()).toMatchObject({ clipId: null, confirmed: false });
    expect(useStartMemory.getState().progress.beat).toBe("todo");
  });
});

// ── the pop-up itself ────────────────────────────────────────────────────────────────────

describe("BeatSuggestModal", () => {
  let host: HTMLDivElement;
  let root: Root;
  let trigger: HTMLButtonElement;
  const q = <T extends HTMLElement>(testId: string) => host.querySelector<T>(`[data-testid="${testId}"]`);
  const rerender = () => act(() => root.render(React.createElement(BeatSuggestModal, { snapshot: snap() })));
  /** Run store work and let React see the result (the snapshot prop included). */
  const settle = async (work: () => Promise<unknown> | void) => {
    await act(async () => { await work(); });
    rerender();
  };

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement("div");
    document.body.appendChild(host);
    trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    root = createRoot(host);
    rerender();
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    trigger.remove();
    expect(escapeStackDepth()).toBe(0);
    expect(prompt()).toBeNull();                          // unmounting the host closes any prompt
  });

  it("renders nothing until a first beat lands; then a dialog that names what Accept writes", async () => {
    expect(q("v3-beat-suggest")).toBeNull();
    await settle(async () => { await (await importFile("/mock/beats/night-drive.wav", { trackId: named("Beat").id })).done; });

    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(q("v3-beat-suggest")!.dataset.phase).toBe("ready");
    expect(q("v3-beat-suggest-line")!.textContent).toBe("Suggested: 88 BPM, F minor.");
    expect(q("v3-beat-suggest-file")!.textContent).toBe("night-drive.wav");
    expect(q<HTMLInputElement>("v3-beat-suggest-bpm")!.value).toBe("88");
    expect(q<HTMLSelectElement>("v3-beat-suggest-key")!.value).toBe("F");
    expect(q<HTMLSelectElement>("v3-beat-suggest-scale")!.value).toBe("Minor");
    expect(q("v3-beat-suggest-accept")!.textContent).toBe("Use 88 BPM, F minor");
    expect(q("v3-beat-suggest-keep")!.textContent).toBe("Keep current");
    expect(q("v3-beat-suggest-tuner")!.textContent).toBe("The tuning on the Lead vocal and Recording tracks follows this key.");
    expect(q("v3-beat-suggest-tuned")).toBeNull();        // the beat is on Beat, which is not tuned
    expect(q("v3-beat-suggest-error")).toBeNull();
    // Focus starts on the choice that changes nothing.
    expect(document.activeElement).toBe(q("v3-beat-suggest-keep"));
  });

  it("÷2, ×2 and the menus change the form, and the button's label follows", async () => {
    await settle(async () => { await (await importFile("/mock/beats/night-drive.wav", { trackId: named("Beat").id })).done; });
    act(() => q<HTMLButtonElement>("v3-beat-suggest-half")!.click());
    expect(q<HTMLInputElement>("v3-beat-suggest-bpm")!.value).toBe("44");
    expect(q("v3-beat-suggest-accept")!.textContent).toBe("Use 44 BPM, F minor");
    act(() => q<HTMLButtonElement>("v3-beat-suggest-double")!.click());
    act(() => q<HTMLButtonElement>("v3-beat-suggest-double")!.click());
    expect(q("v3-beat-suggest-accept")!.textContent).toBe("Use 176 BPM, F minor");
    act(() => editBeatSuggest({ scale: "none" }));
    expect(q("v3-beat-suggest-accept")!.textContent).toBe("Use 176 BPM");
    expect(q("v3-beat-suggest-tuner")).toBeNull();        // no key: nothing is written to the tuning
    // The Key menu stays live on No key; picking a key there brings the heard key's scale.
    const key = q<HTMLSelectElement>("v3-beat-suggest-key")!;
    expect(key.disabled).toBe(false);
    act(() => {
      key.value = "G";
      key.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(q<HTMLSelectElement>("v3-beat-suggest-scale")!.value).toBe("Minor");   // night-drive was heard in F minor
    expect(q("v3-beat-suggest-accept")!.textContent).toBe("Use 176 BPM, G minor");
    expect(mutations()).toEqual(["import_clip"]);         // editing the form runs nothing
  });

  it("Hear the scale: off on No key; starts the beat and the scale, then Keep current stops both", async () => {
    await settle(async () => { await (await importFile("/mock/beats/night-drive.wav", { trackId: named("Beat").id })).done; });
    const hear = () => q<HTMLButtonElement>("v3-beat-suggest-hear")!;
    expect(hear().textContent).toBe("▶ Hear the scale");
    act(() => editBeatSuggest({ scale: "none" }));
    expect(hear().disabled).toBe(true);
    act(() => editBeatSuggest({ scale: "Minor" }));
    expect(hear().disabled).toBe(false);
    calls = [];
    await settle(async () => { hear().click(); await new Promise((r) => setTimeout(r, 0)); });
    const start = calls.find((c) => c.command === "preview_scale");
    expect(commands().filter((c) => c !== "get_snapshot")).toEqual(["set_transport", "preview_scale"]);
    expect(calls[0].args).toMatchObject({ action: "play", position: 0 });
    expect(start!.args).toMatchObject({ action: "start", tonic: "F", mode: "minor", bpm: 88, clipId: prompt()!.clipId });
    expect(hear().textContent).toBe("■ Stop");
    expect(q("v3-beat-suggest-hear-note")!.textContent).toBe("no audio device in the mock");
    // a key change while hearing plays the new scale; the transport is already rolling
    calls = [];
    await settle(async () => { editBeatSuggest({ scale: "Major" }); await new Promise((r) => setTimeout(r, 0)); });
    rerender();
    await settle(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(calls.filter((c) => c.command !== "get_snapshot")).toEqual([
      { command: "preview_scale", args: expect.objectContaining({ action: "start", tonic: "F", mode: "major" }) },
    ]);
    calls = [];
    await settle(async () => { q<HTMLElement>("v3-beat-suggest-keep")!.click(); await new Promise((r) => setTimeout(r, 0)); });
    expect(q("v3-beat-suggest")).toBeNull();
    expect(commands().filter((c) => c !== "get_snapshot")).toEqual(["preview_scale", "set_transport"]);
    expect(calls[0].args).toEqual({ action: "stop" });
  });

  it("Hear the scale: a stop from elsewhere (the live transport, no refresh) flips the button back, and Hear plays the beat again", async () => {
    await settle(async () => { await (await importFile("/mock/beats/night-drive.wav", { trackId: named("Beat").id })).done; });
    const hear = () => q<HTMLButtonElement>("v3-beat-suggest-hear")!;
    await settle(async () => { hear().click(); await new Promise((r) => setTimeout(r, 0)); });
    expect(hear().textContent).toBe("■ Stop");
    expect(snap().transport?.playing).toBe(true);
    // The TopBar's ■ or Space: set_transport stop, seen only as a "transport" event. The
    // snapshot is not refreshed and still says playing.
    await mockExecute({ command: "set_transport", args: { action: "stop" } });
    await settle(async () => { useStore.setState((s) => ({ transport: { ...s.transport, playing: false } })); });
    expect(snap().transport?.playing).toBe(true);
    expect(hear().textContent).toBe("▶ Hear the scale");
    calls = [];
    await settle(async () => { hear().click(); await new Promise((r) => setTimeout(r, 0)); });
    expect(commands().filter((c) => c !== "get_snapshot")).toEqual(["set_transport", "preview_scale"]);
    expect(calls[0].args).toMatchObject({ action: "play" });
  });

  it.each([
    ["Esc", () => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); })],
    ["the scrim", () => act(() => q<HTMLElement>("v3-beat-suggest-scrim")!.click())],
    ["×", () => act(() => q<HTMLElement>("v3-beat-suggest-close")!.click())],
    ["Keep current", () => act(() => q<HTMLElement>("v3-beat-suggest-keep")!.click())],
  ])("%s closes it without running a command, and focus goes back", async (_what, close) => {
    await settle(async () => { await (await importFile("/mock/beats/night-drive.wav", { trackId: named("Beat").id })).done; });
    calls = [];
    close();
    expect(q("v3-beat-suggest")).toBeNull();
    expect(calls).toEqual([]);
    expect(snap().session.tempo).toBe(120);
    expect(document.activeElement).toBe(trigger);
  });

  it("while listening: says so, nothing can be accepted, Keep current still works", async () => {
    const answer = gateOn("detect_clip_analysis");
    let done!: Promise<void>;
    await settle(async () => { done = (await importFile("/mock/beats/night-drive.wav", { trackId: named("Beat").id })).done; });
    expect(q("v3-beat-suggest")!.dataset.phase).toBe("listening");
    expect(q("v3-beat-suggest-line")!.textContent).toBe("Listening to your beat…");
    expect(q<HTMLButtonElement>("v3-beat-suggest-accept")!.disabled).toBe(true);
    expect(q<HTMLInputElement>("v3-beat-suggest-bpm")!.disabled).toBe(true);
    expect(q<HTMLButtonElement>("v3-beat-suggest-keep")!.disabled).toBe(false);
    await settle(async () => { answer(); await done; });
    expect(q("v3-beat-suggest-line")!.textContent).toBe("Suggested: 88 BPM, F minor.");
    expect(q<HTMLButtonElement>("v3-beat-suggest-accept")!.disabled).toBe(false);
  });

  it("while a take is being recorded Accept is disabled and says why; Keep current is not", async () => {
    await settle(async () => { await (await importFile("/mock/beats/night-drive.wav", { trackId: named("Beat").id })).done; });
    expect(q("v3-beat-suggest-recording")).toBeNull();
    act(() => useStore.setState((s) => ({ transport: { ...s.transport, recording: true } })));
    expect(q<HTMLButtonElement>("v3-beat-suggest-accept")!.disabled).toBe(true);
    expect(q("v3-beat-suggest-recording")!.textContent).toBe("Stop the take first.");
    expect(q<HTMLButtonElement>("v3-beat-suggest-keep")!.disabled).toBe(false);
    act(() => useStore.setState((s) => ({ transport: { ...s.transport, recording: false } })));
    expect(q<HTMLButtonElement>("v3-beat-suggest-accept")!.disabled).toBe(false);
  });

  it("an engine refusal is shown verbatim and the pop-up stays", async () => {
    await settle(async () => { await (await importFile("/mock/beats/night-drive.wav", { trackId: named("Beat").id })).done; });
    refuse = (c) => (c.command === "set_plugin_param" ? "plugin not found" : null);
    await settle(async () => { q<HTMLButtonElement>("v3-beat-suggest-accept")!.click(); await acceptSettled(); });
    expect(q("v3-beat-suggest-error")!.textContent).toBe("plugin not found");
    expect(q("v3-beat-suggest-error")!.getAttribute("role")).toBe("alert");
    expect(snap().session.tempo).toBe(120);               // the batch was undone: the tempo with it
  });

  it("a beat dropped on a tuned vocal lane says so; a frozen tuned lane is named as left alone", async () => {
    await settle(async () => { await (await importFile("/mock/beats/night-drive.wav", { trackId: named("Lead vocal").id })).done; });
    expect(q("v3-beat-suggest-tuned")!.textContent).toBe("The beat is on Lead vocal, which is tuned — drag it to its own track.");
    expect(q("v3-beat-suggest-frozen")).toBeNull();

    // Freeze the Takes lane (the mock, like the engine, only freezes a track that holds a clip).
    const takesId = named("Recording").id;
    expect((await mockExecute<CommandResult>({ command: "add_test_tone_clip", args: { trackId: takesId, start: 0, seconds: 2 } })).ok).toBe(true);
    expect((await mockExecute<CommandResult>({ command: "freeze_track", args: { trackId: takesId } })).ok).toBe(true);
    await settle(sync);
    expect(named("Recording").frozen).toBe(true);
    expect(q("v3-beat-suggest-frozen")!.textContent).toBe("Recording is frozen, so the tuning there keeps its key.");
    expect(q("v3-beat-suggest-tuner")!.textContent).toBe("The tuning on the Lead vocal track follows this key.");
  });

  it("the import undone under it, or another project: it closes by itself", async () => {
    await settle(async () => { await (await importFile("/mock/beats/night-drive.wav", { trackId: named("Beat").id })).done; });
    expect(q("v3-beat-suggest")).not.toBeNull();
    await mockExecute({ command: "undo", args: {} });
    await settle(sync);
    expect(q("v3-beat-suggest")).toBeNull();

    await settle(async () => { await (await importFile("/mock/beats/night-drive.wav", { trackId: named("Beat").id })).done; });
    expect(q("v3-beat-suggest")).not.toBeNull();
    act(() => useStore.setState({ projectEpoch: 8 }));
    expect(q("v3-beat-suggest")).toBeNull();
    act(() => useStore.setState({ projectEpoch: 7 }));
  });

  it("Tab stays inside the dialog", async () => {
    await settle(async () => { await (await importFile("/mock/beats/night-drive.wav", { trackId: named("Beat").id })).done; });
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    const tab = (shiftKey = false) => act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true }));
    });
    q<HTMLElement>("v3-beat-suggest-keep")!.focus();      // the last control
    tab();
    expect(document.activeElement).toBe(q("v3-beat-suggest-close"));   // wrapped to the first
    tab(true);
    expect(document.activeElement).toBe(q("v3-beat-suggest-keep"));
    expect(dialog.contains(document.activeElement)).toBe(true);
  });
});

/** Wait until the Accept in flight has finished (it is not awaited by the click). */
async function acceptSettled(): Promise<void> {
  for (let i = 0; i < 200 && useBeatSuggest.getState().prompt?.busy; i += 1) await new Promise((r) => setTimeout(r, 0));
}
