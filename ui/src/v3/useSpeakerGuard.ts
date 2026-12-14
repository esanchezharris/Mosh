import { useEffect } from "react";
import { useStore } from "../store";
import type { Snapshot } from "../types";
import { guardViewOf, useSpeakerGuardStore } from "./speakerGuard";
import { useStartMemory } from "./startMemory";

// The speaker guard's one mount (RecordingSetup.tsx calls this; nothing else may). The
// rules and the state live in speakerGuard.ts: this only shows the guard each snapshot and
// puts what it says where the singer will read it.

export function useSpeakerGuard(snapshot: Snapshot): void {
  const projectEpoch = useStore((s) => s.projectEpoch);
  const transitioning = useStore((s) => s.projectTransitioning);

  // Every snapshot, including the one the "audio_route" event patches in place before its
  // refresh lands (store/events.ts onAudioRoute): that is what makes the mute immediate.
  useEffect(() => {
    if (transitioning) return;
    useSpeakerGuardStore.getState().observe(guardViewOf(snapshot, projectEpoch));
  }, [snapshot, projectEpoch, transitioning]);

  // What the guard did, said once: in the checklist while it is open, otherwise in the
  // workspace's notice line (the same place the HEAR switch reports to).
  const noteSeq = useSpeakerGuardStore((s) => s.noteSeq);
  useEffect(() => {
    const note = useSpeakerGuardStore.getState().note;
    if (noteSeq === 0 || !note) return;
    if (useStartMemory.getState().open) useStartMemory.getState().setNote(note);
    else useStore.getState().setLastError(note);
  }, [noteSeq]);
}
