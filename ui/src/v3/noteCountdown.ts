import { useEffect, useRef } from "react";
import { create } from "zustand";
import { isSelfDismissingNote, useSpeakerGuardStore } from "./speakerGuard";

// Notes that leave on their own (friends round 3). Which ones do is speakerGuard.ts's
// isSelfDismissingNote; this is the one clock behind it, for each place a note is shown.
//
// The clock lives here and not in the component that shows the note, so a re-render, a
// re-mount or a trip to another view never starts it again. Both the removal (a timer) and
// the ring around the × (AppV3.tsx WorkspaceNotice) are read from it, so they cannot disagree.

export const NOTE_LEAVES_MS = 6000;

/** The three lines a guard note can sit on: the workspace notice (store.lastError), the
 *  checklist's note (startMemory.note) and the Booth's line (useLoopRunner's note). */
export type NoteSlot = "workspace" | "checklist" | "booth";

export interface Countdown {
  text: string;
  /** Which saying of the note this is (the guard's noteSeq); null when the guard did not say it last. */
  seq: number | null;
  /** Time left when it last started or stopped. */
  leftMs: number;
  /** When it last started, or null while it is held. */
  since: number | null;
  /** Moves every time the clock starts, stops or restarts. */
  run: number;
}

interface NoteCountdownStore {
  counts: Partial<Record<NoteSlot, Countdown>>;
  held: Partial<Record<NoteSlot, boolean>>;
  /** `slot` now shows `text` (null: nothing). A note that leaves on its own starts counting;
   *  the same note already counting carries on, unless it was said again (`seq` moved);
   *  anything else stops the clock. `clear` takes the note away if it is still there. */
  show: (slot: NoteSlot, text: string | null, seq: number | null, clear: (text: string) => void) => void;
  /** Hold the clock (the pointer is on the notice, or the keyboard on its ×), or let it run. */
  hold: (slot: NoteSlot, held: boolean) => void;
}

const timers = new Map<NoteSlot, ReturnType<typeof setTimeout>>();
const clearers = new Map<NoteSlot, (text: string) => void>();
let runs = 0;

/** Time left right now. */
export function msLeft(c: Countdown, now = Date.now()): number {
  return Math.max(0, Math.min(NOTE_LEAVES_MS, c.since === null ? c.leftMs : c.leftMs - (now - c.since)));
}

export const useNoteCountdown = create<NoteCountdownStore>((set, get) => {
  const put = (slot: NoteSlot, c: Countdown | undefined) => {
    const timer = timers.get(slot);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(slot);
    if (c && c.since !== null) {
      timers.set(slot, setTimeout(() => {
        put(slot, undefined);
        clearers.get(slot)?.(c.text);
      }, c.leftMs));
    }
    set((s) => ({ counts: { ...s.counts, [slot]: c } }));
  };
  return {
    counts: {}, held: {},
    show: (slot, text, seq, clear) => {
      clearers.set(slot, clear);
      const now = get().counts[slot];
      if (!text || !isSelfDismissingNote(text)) { if (now) put(slot, undefined); return; }
      if (now && now.text === text && (seq === null || seq === now.seq)) return;
      put(slot, { text, seq, leftMs: NOTE_LEAVES_MS, since: get().held[slot] ? null : Date.now(), run: ++runs });
    },
    hold: (slot, held) => {
      if (!!get().held[slot] === held) return;
      set((s) => ({ held: { ...s.held, [slot]: held } }));
      const c = get().counts[slot];
      if (c) put(slot, { ...c, leftMs: msLeft(c), since: held ? null : Date.now(), run: ++runs });
    },
  };
});

/** Mount this where a note is shown. `clear(text)` must take the note away only if it is
 *  still `text`: somebody else's message is never ours to remove. */
export function useSelfDismissingNote(slot: NoteSlot, text: string | null, clear: (text: string) => void): void {
  const seq = useSpeakerGuardStore((s) => (text !== null && s.note === text ? s.noteSeq : null));
  const latest = useRef(clear);
  latest.current = clear;
  useEffect(() => {
    useNoteCountdown.getState().show(slot, text, seq, (gone) => latest.current(gone));
  }, [slot, text, seq]);
}

/** Test hook. */
export function __resetNoteCountdownForTests() {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear(); clearers.clear();
  useNoteCountdown.setState({ counts: {}, held: {} });
}
