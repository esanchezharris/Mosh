import { create } from "zustand";
import { useStore } from "../store";
import type { CommandResult, Snapshot } from "../types";
import { formatBpm } from "./beatImport";
import {
  acceptSuggestion, analyseBeat, isFirstBeat, proposeBeat, type BeatProposal, type FirstBeatInput,
} from "./beatSuggest";
import { NO_KEY, beatFormKey, readBeatForm, type BeatFormValue } from "./BeatSuggestForm";
import { resolveIds, trackById } from "./startFlow";
import { useStartMemory } from "./startMemory";

// The first-beat pop-up's state and its one trigger (owner, 2026-12-01: "auto-detect the
// key and tempo of the beat when a beat is dragged in ... and give a pop up window that
// asks if we want to accept the suggestions"; first beat only).
//
// Every way audio gets into the workspace calls notifyAudioImported after its import
// landed: a file dropped from the desktop (v3/fileDrop.ts routeFileDrop: lane, header or
// empty space; of several files, the first), a row dragged out of the sample browser
// (routeSampleDrop), and the browser's Import button / "Choose files…"
// (ui/SampleBrowser.tsx). The checklist's open Beat step takes the drop for itself
// (hooks/useFileDrop's intercept) and shows the same form inline, so it never gets here.
//
// React-free. Listening is detect_clip_analysis (a read). Keep, the scrim and Esc run no
// command at all. Accept is acceptSuggestion (beatSuggest.ts): one undo step.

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

let nextToken = 1;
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

/** An import landed. Raises the suggestion when it is the song's first beat (isFirstBeat),
 *  listens to it, and fills the form with what was heard. Never throws. */
export async function notifyAudioImported(imported: AudioImported): Promise<void> {
  if (hosts === 0 || !imported.clipId) return;
  const store = useStore.getState();
  const beatTrackId = resolveIds(imported.before as Snapshot | null | undefined, useStartMemory.getState().ids).backingTrackId;
  const first = isFirstBeat({
    before: imported.before, landedTrackId: imported.trackId, beatTrackId,
    promptOpen: current() !== null,
    recording: store.transport.recording || !!store.snapshot?.transport?.recording,
  });
  if (!first || !clipExists(store.snapshot, imported.clipId)) return;

  const token = nextToken++;
  const epoch = store.projectEpoch;
  const { clipId, fileName } = imported;
  useBeatSuggest.setState({
    prompt: { token, epoch, clipId, fileName, phase: "listening", proposal: null, form: EMPTY_FORM, error: null, busy: false },
  });

  const heard = await analyseBeat((command, args) => useStore.getState().exec(command, args ?? {}), clipId);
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

/** One edit, the engine's own result; the snapshot is fresh before the next step reads it. */
async function run(command: string, args: Record<string, unknown> = {}): Promise<CommandResult | null> {
  try {
    const result = await useStore.getState().exec(command, args);
    if (result.ok) await useStore.getState().refresh();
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
  const ids = resolveIds(store.snapshot, useStartMemory.getState().ids);
  const accepted = await acceptSuggestion({ run, snapshot: () => useStore.getState().snapshot },
    { bpm: reading.bpm, key: reading.key, ids });
  if (!accepted.ok) {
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
  useBeatSuggest.setState({ prompt: null });
}
