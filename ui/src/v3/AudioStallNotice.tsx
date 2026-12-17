import { useState } from "react";
import { useStore } from "../store";
import { revealAudioStallReport } from "../bridge";
import type { AudioStallEvent, Snapshot } from "../types";

/** The stall the notice is about, or null: this run's "audio_stall" event first, else the
 *  snapshot's session.lastAudioStall (a stall nobody dismissed, possibly from the last
 *  launch), unless the producer dismissed that one here. It is `recovered` when either the
 *  live event or the snapshot (same id) says the audio came back. Pure, for tests. */
export function audioStallToShow(
  snapshot: Snapshot | null,
  live: AudioStallEvent | null,
  dismissedId: string | null,
): AudioStallEvent | null {
  const pending = snapshot?.session.lastAudioStall ?? null;
  const stall = live ?? pending;
  if (!stall || stall.id === dismissedId) return null;
  const recovered = Boolean(stall.recovered) || (pending?.id === stall.id && Boolean(pending.recovered));
  return recovered === Boolean(stall.recovered) ? stall : { ...stall, recovered };
}

/** The notice's words. A stuck callback cannot be recovered in-process (freeing the
 *  playback context would deadlock on the locks the callback holds), so while it is stuck
 *  it says restart. One that came back by itself is worded as past. */
export function audioStallMessage(stall: AudioStallEvent, live: boolean): string {
  if (stall.kind === "playhead_stuck") {
    if (!live) return "Last time, the playhead stopped moving while playing. A report was saved.";
    return stall.recovered
      ? "The playhead stopped for a moment and moved again. A report was saved."
      : "The playhead stopped moving. Your work is autosaved; restart Mosh if it does not come back.";
  }
  if (!live) return "Last time, audio stopped responding. A report was saved.";
  return stall.recovered
    ? "Audio stopped for a moment and came back. A report was saved."
    : "Audio stopped responding. Your work is autosaved; restart Mosh.";
}

/** Friends round 2 — the audio-stall watchdog's notice: one calm line over the workspace
 *  with "Reveal report" (shows the report in Finder) and "Dismiss" (dismiss_audio_stall). */
export function AudioStallNotice() {
  const snapshot = useStore((s) => s.snapshot);
  const live = useStore((s) => s.audioStall);
  const dismissedId = useStore((s) => s.audioStallDismissedId);
  const dismiss = useStore((s) => s.dismissAudioStall);
  // The Reveal error belongs to the stall it was about: this component stays mounted (it
  // renders nothing between stalls), so a later stall must not open showing it.
  const [revealError, setRevealError] = useState<{ id: string; text: string } | null>(null);
  const stall = audioStallToShow(snapshot, live, dismissedId);
  if (!stall) return null;

  const onReveal = async () => {
    const r = await revealAudioStallReport();
    setRevealError(r.ok ? null : { id: stall.id, text: r.error ?? "Could not show the report." });
  };
  const suspects = snapshot?.session.lastAudioStall?.id === stall.id
    ? snapshot.session.lastAudioStall.suspects ?? [] : [];
  const error = revealError?.id === stall.id ? revealError.text : null;

  return (
    <div className="v3-recovery warn" role="alert" data-testid="audio-stall-notice" data-kind={stall.kind}
      data-recovered={stall.recovered ? "true" : "false"}>
      <div className="v3-recovery-line">
        <span className="v3-recovery-lead">{audioStallMessage(stall, live?.id === stall.id)}</span>
        {suspects.length > 0 && (
          <>
            <span className="v3-recovery-sep" aria-hidden="true">·</span>
            <span data-testid="audio-stall-suspects">Plugins in the song: {suspects.join(", ")}</span>
          </>
        )}
        {error && (
          <>
            <span className="v3-recovery-sep" aria-hidden="true">·</span>
            <span data-testid="audio-stall-reveal-error">{error}</span>
          </>
        )}
        <span className="v3-recovery-fill" />
        <button type="button" className="btn sm" onClick={() => void onReveal()} data-testid="audio-stall-reveal">
          Reveal report
        </button>
        <button type="button" className="btn sm ghost" onClick={() => void dismiss()} data-testid="audio-stall-dismiss">
          Dismiss
        </button>
      </div>
    </div>
  );
}
