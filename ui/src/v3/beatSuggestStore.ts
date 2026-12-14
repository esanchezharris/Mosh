import { create } from "zustand";
import { executeCommand } from "../bridge";
import { useStore } from "../store";
import type { CommandResult, Snapshot } from "../types";
import { formatBpm, type Exec } from "./beatImport";
import {
  MIN_BEAT_SECONDS, acceptSuggestion, analyseBeat, beatFloorSeconds, isFirstBeat, proposeBeat, type BeatProposal, type FirstBeatInput,
} from "./beatSuggest";
import { NO_KEY, beatFormKey, readBeatForm, type BeatFormValue } from "./BeatSuggestForm";
import { isAdlibTrackName, resolveIds, trackById } from "./startFlow";
import { useStartMemory } from "./startMemory";

// The first-beat pop-up's state and its one trigger (owner, 2026-12-01: "auto-detect the
// key and tempo of the beat when a beat is dragged in ... and give a pop up window that
// asks if we want to accept the suggestions"; first beat only).
//
// Every way audio gets into the workspace calls notifyAudioImported after its import
// landed: a file dropped from the desktop (v3/fileDrop.ts routeFileDrop: lane, header or
// empty space; of several files, the first long enough to be a beat, else the first), a
// row dragged out of the sample browser (routeSampleDrop), and the browser's Import
// button / "Choose files…"
// (ui/SampleBrowser.tsx). While the checklist's Beat step is open the first beat is the
// checklist's, whichever way it comes in, and nothing is raised here: a desktop drop is
// taken by hooks/useFileDrop's intercept, and the browser's Import and a dragged browser
// row are offered to the Beat step first (offerToBeatStep below). It shows the same form
// inline.
//
// React-free. Listening is detect_clip_analysis (a read, sent straight over the bridge so
// it leaves the app's error bar alone). Keep, the scrim and Esc run no command at all.
// Accept is acceptSuggestion (beatSuggest.ts): one undo step.

export interface AudioImported {
  /** The new clip (the import's own answer). */
  clipId: string;
  /** The track it landed on (the import's own answer). */
  trackId: string | null | undefined;
  fileName: string;
  /** The song as it was BEFORE this import. */
  before: FirstBeatInput["before"];
}

export interface BeatPrompt {
  /** Identity of this prompt: a late answer for an earlier one never touches a newer one. */
  token: number;
  /** The project it belongs to (store.projectEpoch at the import). */
  epoch: number;
  clipId: string;
  fileName: string;
  /** "listening" until detect_clip_analysis answered. */
  phase: "listening" | "ready";
  proposal: BeatProposal | null;
  form: BeatFormValue;
  /** The engine's own words: the beat could not be listened to, or Accept was refused. */
  error: string | null;
  /** Accept is running. */
  busy: boolean;
}

export const useBeatSuggest = create<{ prompt: BeatPrompt | null }>(() => ({ prompt: null }));

const EMPTY_FORM: BeatFormValue = { bpmText: "", keyLabel: "C", scale: NO_KEY };

// The pop-up only exists in the V3 shell. With no host mounted an import raises nothing,
// so a prompt can never sit open where nobody can see or close it.
let hosts = 0;
/** Called by the mounted pop-up; returns its unmount. */
export function mountBeatSuggestHost(): () => void {
  hosts += 1;
  return () => {
    hosts = Math.max(0, hosts - 1);
    if (hosts === 0) useBeatSuggest.setState({ prompt: null });
  };
}

// ── listening ────────────────────────────────────────────────────────────────────────────

const overBridge: Exec = (command, args) => executeCommand<CommandResult>({ command, args: args ?? {} });
let listen: Exec = overBridge;

/** detect_clip_analysis for the pop-up and for the checklist's Beat step. A read, so it
 *  does not go through the store's exec: that one writes every refusal to the app's error
 *  bar and clears the bar on every success, and a read that answers 0.2 s after a drop
 *  would wipe the drop's own notes ("cover.png isn't an audio file") before anyone could
 *  read them. What it hears, or why it could not, is shown where it was asked for. */
export const listenToBeat: Exec = (command, args) => listen(command, args);

/** Test hook: route the read through a fake engine (null puts the bridge back). */
export function __setBeatListenForTests(fn: Exec | null): void {
  listen = fn ?? overBridge;
}

// ── the checklist's open Beat step ───────────────────────────────────────────────────────

/** Takes a file by path as the song's beat (the checklist's addBeat). */
export type BeatIntake = (file: string, fileName: string) => void | Promise<void>;
/** Takes a clip that already landed on the Beat track as the song's beat: the step listens
 *  to it and proposes its tempo and key inline (a desktop file dropped on the Beat lane
 *  while the step is open, rather than on the checklist's card). */
export type BeatAdopt = (clipId: string, fileName: string) => void | Promise<void>;
let beatIntake: BeatIntake | null = null;
let beatAdopt: BeatAdopt | null = null;

/** Called by the checklist while its Beat step is open; returns the undo. */
export function setBeatIntake(intake: BeatIntake, adopt?: BeatAdopt): () => void {
  beatIntake = intake;
  beatAdopt = adopt ?? null;
  return () => {
    if (beatIntake !== intake) return;
    beatIntake = null;
    beatAdopt = null;
  };
}

/** The sample browser's Import and a dragged browser row ask here first. With the Beat
 *  step open the file is the beat: it goes on the Beat track and the step proposes its
 *  tempo and key inline, exactly as for a file dropped from the desktop. True when taken. */
export async function offerToBeatStep(file: string, fileName: string): Promise<boolean> {
  const intake = beatIntake;
  if (!intake) return false;
  try { await intake(file, fileName); } catch { /* the Beat step says what went wrong */ }
  return true;
}

// ── the prompt ───────────────────────────────────────────────────────────────────────────

let nextToken = 1;
// The beat this song's one suggestion was raised for. While that clip is still in the song
// no later import asks again; once it is gone (the import undone, the clip deleted) the
// next first beat may. Not saved with the project: after a relaunch a song that already
// has a beat is covered by isFirstBeat's own rule.
let askedFor: { epoch: number; clipId: string } | null = null;
const current = () => useBeatSuggest.getState().prompt;
const patchPrompt = (token: number, patch: Partial<BeatPrompt>) => {
  const prompt = current();
  if (prompt?.token === token) useBeatSuggest.setState({ prompt: { ...prompt, ...patch } });
};
const closePrompt = (token: number) => {
  if (current()?.token === token) useBeatSuggest.setState({ prompt: null });
};

const clipExists = (snapshot: Snapshot | null | undefined, clipId: string) =>
  !!snapshot?.tracks.some((t) => t.clips.some((c) => c.id === clipId));

/** The checklist's Beat track, when the clip is on it now. */
function beatTrackHolding(clipId: string): boolean {
  const snapshot = useStore.getState().snapshot;
  const beatTrackId = resolveIds(snapshot, useStartMemory.getState().ids).backingTrackId;
  return !!beatTrackId && !!trackById(snapshot, beatTrackId)?.clips.some((c) => c.id === clipId);
}

/** Put a fact about this song's beat into the checklist's memory. The memory is dropped
 *  when the project changes only once it knows which project it belongs to. */
function rememberBeat(patch: Parameters<ReturnType<typeof useStartMemory.getState>["patchBeat"]>[0]): void {
  const memory = useStartMemory.getState();
  if (memory.epoch === null) memory.patch({ epoch: useStore.getState().projectEpoch });
  memory.patchBeat(patch);
}

/** Keep current on a beat that sits on the Beat track: the Beat step shows what was heard
 *  without listening again. Nothing is marked done. */
function handKept(p: Pick<BeatPrompt, "clipId" | "fileName" | "proposal" | "form">): void {
  if (!p.proposal || !beatTrackHolding(p.clipId)) return;
  rememberBeat({
    clipId: p.clipId, fileName: p.fileName, proposal: p.proposal,
    bpmText: p.form.bpmText || formatBpm(p.proposal.tempo.bpm),
    confirmed: false, confirmedBpm: null, adopted: false, skipped: false,
  });
}

/** Of the clips one drop landed, the one to ask about: the first that is long enough to be
 *  a beat where it sits (beatFloorSeconds), else the first. A kick dropped together with
 *  the beat must not stand in for it: under the floor it raises nothing, and the beat
 *  beside it would then be "a beat before" for every later import. Reads the clips'
 *  lengths from the store's snapshot, so call it after the refresh that follows the drop. */
export function beatAmongLanded<T extends { clipId: string; trackId: string | null | undefined }>(landed: readonly T[], before: FirstBeatInput["before"]): T | null {
  if (landed.length < 2) return landed[0] ?? null;
  const snapshot = useStore.getState().snapshot;
  const beatTrackId = resolveIds(before as Snapshot | null | undefined, useStartMemory.getState().ids).backingTrackId;
  const lengthOf = (l: T) => snapshot?.tracks.flatMap((t) => t.clips).find((c) => c.id === l.clipId)?.length;
  const longEnough = (l: T) => {
    const length = lengthOf(l);
    const track = before?.tracks.find((t) => t.id === l.trackId);
    return typeof length === "number" && length >= beatFloorSeconds(track, beatTrackId);
  };
  // A clip that clears the general floor beats one that only clears the Beat track's lower
  // floor: an 808 dropped on the Beat lane beside the beat must not stand in for it.
  const clearlyABeat = (l: T) => { const length = lengthOf(l); return typeof length === "number" && length >= MIN_BEAT_SECONDS; };
  return landed.find(clearlyABeat) ?? landed.find(longEnough) ?? landed[0];
}

/** An import landed. Raises the suggestion when it is the song's first beat (isFirstBeat),
 *  listens to it, and fills the form with what was heard. Never throws. */
export async function notifyAudioImported(imported: AudioImported): Promise<void> {
  if (!imported.clipId) return;
  const store = useStore.getState();
  const ids = resolveIds(imported.before as Snapshot | null | undefined, useStartMemory.getState().ids);
  // The checklist's open Beat step owns the first beat (it has its own inline form). A file
  // dropped on the Beat lane itself is the beat too: the step listens to it there.
  if (beatIntake !== null) {
    const adopt = beatAdopt;
    if (adopt && ids.backingTrackId && imported.trackId === ids.backingTrackId) {
      try { await adopt(imported.clipId, imported.fileName); } catch { /* the Beat step says what went wrong */ }
    }
    return;
  }
  if (hosts === 0) return;
  // Singing lanes: the Lead, its Takes lane, and the template's Ad-libs (known by name).
  const adlibIds = (imported.before?.tracks ?? []).filter((t) => isAdlibTrackName(t.name)).map((t) => t.id);
  const landedClip = store.snapshot?.tracks.flatMap((t) => t.clips).find((c) => c.id === imported.clipId);
  const first = isFirstBeat({
    before: imported.before, landedTrackId: imported.trackId, beatTrackId: ids.backingTrackId,
    landedSeconds: landedClip?.length,
    vocalTrackIds: [ids.leadTrackId, ids.takesTrackId, ...adlibIds],
    asked: askedFor !== null && askedFor.epoch === store.projectEpoch
      && clipExists(imported.before as Snapshot | null | undefined, askedFor.clipId),
    promptOpen: current() !== null,
    recording: store.transport.recording || !!store.snapshot?.transport?.recording,
  });
  if (!first || !clipExists(store.snapshot, imported.clipId)) return;

  const token = nextToken++;
  const epoch = store.projectEpoch;
  const { clipId, fileName } = imported;
  askedFor = { epoch, clipId };
  useBeatSuggest.setState({
    prompt: { token, epoch, clipId, fileName, phase: "listening", proposal: null, form: EMPTY_FORM, error: null, busy: false },
  });

  const heard = await analyseBeat(listenToBeat, clipId);
  const now = useStore.getState();
  // The project changed, or the import was undone, while the beat was being listened to.
  if (now.projectEpoch !== epoch || !clipExists(now.snapshot, clipId)) { closePrompt(token); return; }
  const proposal = proposeBeat(heard, fileName, now.snapshot?.session.tempo ?? 120);
  const form: BeatFormValue = { bpmText: formatBpm(proposal.tempo.bpm), ...beatFormKey(proposal, now.snapshot?.session.key) };
  if (current()?.token !== token) {
    // "Keep current" was pressed before the answer came: nothing reopens. What was heard
    // still goes to the Beat step, so it does not have to listen again.
    if (heard.ok) handKept({ clipId, fileName, proposal, form });
    return;
  }
  patchPrompt(token, { phase: "ready", proposal, form, error: heard.ok ? null : heard.error });
}

/** An edit of the pop-up's form. */
export function editBeatSuggest(patch: Partial<BeatFormValue>): void {
  const prompt = current();
  if (!prompt || prompt.phase !== "ready" || prompt.busy) return;
  useBeatSuggest.setState({ prompt: { ...prompt, form: { ...prompt.form, ...patch }, error: null } });
}

/** "Keep current", the scrim, Esc and ×: close. Runs NO command. */
export function keepBeatSuggest(): void {
  const prompt = current();
  if (!prompt || prompt.busy) return;
  useBeatSuggest.setState({ prompt: null });
  handKept(prompt);
}

/** Close a prompt whose song or clip is gone (another project, or the import was undone). */
export function closeStaleBeatSuggest(snapshot: Snapshot | null | undefined, projectEpoch: number): void {
  const prompt = current();
  if (!prompt || prompt.busy) return;
  if (projectEpoch !== prompt.epoch || !clipExists(snapshot, prompt.clipId)) useBeatSuggest.setState({ prompt: null });
}

/** One edit, the engine's own result; the snapshot is fresh before the next step reads it.
 *  A refusal is shown in the pop-up, so it is taken back out of the app's error bar (the
 *  store's exec puts every refusal there): otherwise "Keep current", which runs nothing,
 *  would leave the bar showing an error for a change that was declined. (The commands that
 *  clean up after a refusal, batch_end and undo, succeed and so clear the bar again;
 *  acceptBeatSuggest puts back what it showed before Accept.) */
async function run(command: string, args: Record<string, unknown> = {}): Promise<CommandResult | null> {
  try {
    const barBefore = useStore.getState().lastError;
    const result = await useStore.getState().exec(command, args);
    if (result.ok) await useStore.getState().refresh();
    else if (useStore.getState().lastError === (result.error ?? `${command} failed`)) useStore.getState().setLastError(barBefore);
    return result;
  } catch {
    return null;
  }
}

/** "Use 140 BPM, F minor": acceptSuggestion with what the form says. A refusal stays in the
 *  pop-up, in the engine's own words. On the Beat track it also settles the checklist's
 *  Beat step. Nothing happens while a take is being recorded. */
export async function acceptBeatSuggest(): Promise<void> {
  const prompt = current();
  if (!prompt || prompt.phase !== "ready" || prompt.busy) return;
  const store = useStore.getState();
  if (store.transport.recording || store.snapshot?.transport?.recording) return;
  const reading = readBeatForm(prompt.form, store.snapshot?.session.tempo ?? 120);
  if (!reading.bpmTyped) return;
  const { token } = prompt;
  patchPrompt(token, { busy: true, error: null });
  // What the error bar says now (a note from the drop, say). A refused Accept is shown in
  // the pop-up; the bar must read afterwards exactly as it did before.
  const barBefore = store.lastError;
  const ids = resolveIds(store.snapshot, useStartMemory.getState().ids);
  const accepted = await acceptSuggestion({ run, snapshot: () => useStore.getState().snapshot },
    { bpm: reading.bpm, key: reading.key, ids });
  if (!accepted.ok) {
    useStore.getState().setLastError(barBefore);
    patchPrompt(token, { busy: false, error: accepted.error ?? "That couldn't be applied." });
    return;
  }
  closePrompt(token);
  if (useStore.getState().projectEpoch !== prompt.epoch || !beatTrackHolding(prompt.clipId)) return;
  // The beat is on the Beat track and its tempo is confirmed: the Beat step is done, as
  // found (the pop-up sets no loop range, so it does not ask for the checklist's).
  rememberBeat({
    clipId: prompt.clipId, fileName: prompt.fileName, proposal: prompt.proposal, bpmText: formatBpm(reading.bpm),
    confirmed: true, confirmedBpm: reading.bpm, adopted: true, skipped: false,
  });
  useStartMemory.getState().setItem("beat", "done");
}

/** Test hook: no prompt, no host. */
export function __resetBeatSuggestForTests(): void {
  hosts = 0;
  nextToken = 1;
  askedFor = null;
  beatIntake = null;
  beatAdopt = null;
  listen = overBridge;
  useBeatSuggest.setState({ prompt: null });
}
