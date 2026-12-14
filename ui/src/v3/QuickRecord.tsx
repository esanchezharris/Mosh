import { useStore } from "../store";
import type { LoopState, Snapshot, Track } from "../types";
import {
  loopActionTarget, loopAvailable, loopCountingIn, loopRecording, takeCountLabel, type LoopContext,
} from "./loopPolicy";
import { PADS, isLeadCandidate, pickLeadTrack, type LoopPad } from "./loopPads";
import { useLoopRunner } from "./useLoopRunner";
import { setupVocalLoop, type VocalSetupIO } from "./vocalSetup";
import { speakerGuard } from "./speakerGuard";
import { useStartMemory } from "./startMemory";

// Quick record: the six loop pads as one row of big buttons, directly above the Moshi dock
// (AppV3.tsx), opened from the TopBar. It is the recording loop without leaving the
// workspace: the same commands and the same availability as the phone pad and the Booth
// view (loopPads.ts, loopPolicy.ts), so Keep here is Keep there.
//
// It never changes posture and never creates a track by itself. A song with no Takes lane
// shows one explicit setup button; Record stays dark until that is done.

/** The take Keep, Again and Review act on while stopped. The strip has no take list, so it
 *  is the one last reviewed, else the last one captured — and only while that pass still
 *  exists (an undo or a project reload can take it away). */
export function quickSelected(loop: LoopState | null | undefined): string | null {
  const id = loop?.reviewId ?? loop?.lastId ?? null;
  return id !== null && loop?.contributions.some((part) => part.id === id) ? id : null;
}

/** The track the setup button names: the selected track when it can be a Lead, else the
 *  recording template's Lead while it still exists, else an armed candidate, else the
 *  first. Undefined when the song has no track a voice could land on. */
export function quickLeadTrack(snapshot: Snapshot, selectedTrackId: string | null | undefined,
  rememberedLeadId: string | null | undefined): Track | undefined {
  const loop = snapshot.loop;
  const candidates = snapshot.tracks.filter((t) => isLeadCandidate(t, loop));
  return candidates.find((t) => t.id === selectedTrackId)
    ?? candidates.find((t) => t.id === rememberedLeadId)
    ?? pickLeadTrack(snapshot.tracks, selectedTrackId, loop);
}

/** What the setup button says. */
export const quickSetupLabel = (lead: Track | undefined): string =>
  lead ? `Set up takes on ${lead.name}` : "Add a vocal track";

/** The status line: the last pad's answer, else why the Mac cannot record, else where the
 *  loop stands. */
export function quickStatusText(loop: LoopState | null | undefined, note: string | null): string {
  if (note) return note;
  if (!loop?.engaged) return "This song has no recording lane yet. Set one up to record takes here.";
  if (loop.blockReason) return loop.blockReason;
  if (loopCountingIn(loop)) return "Counting in";
  return takeCountLabel(loop);
}

const padClass = (pad: LoopPad, recording: boolean): string =>
  pad.action === "record" ? `btn recb${recording ? " on" : ""}` : pad.primary ? "btn pri" : "btn";

export function QuickRecord({ snapshot }: { snapshot: Snapshot }) {
  const loop = snapshot.loop;
  const selectedTrackId = useStore((s) => s.selectedTrackId);
  const rememberedLeadId = useStartMemory((s) => s.ids.leadTrackId);
  const recording = loopRecording(loop);
  // A pad that did not do what it says is an error, not a note: it also goes to the
  // workspace's error bar, which is where a singer looking at the arrangement will see it.
  const { pending, note, setNote, run } = useLoopRunner(recording, (text) => useStore.getState().setLastError(text));

  const context: LoopContext = { loop, selected: quickSelected(loop), pending };
  const leadTrack = quickLeadTrack(snapshot, selectedTrackId, rememberedLeadId);

  const press = (pad: LoopPad) => {
    const target = loopActionTarget(pad.action, context);
    // Keep on a take that is ALREADY kept (transport stopped) only resumes recording
    // (cmdLoopKeep): not a reward. Decided from the snapshot before the command runs.
    const keepsSomething = pad.action === "keep"
      && (recording || !loop?.contributions.find((part) => part.id === target)?.keeper);
    void run(pad.command, target ? { targetId: target } : {}).then((result) => {
      const data = result?.data as { applied?: unknown } | undefined;
      if (keepsSomething && result?.ok && data?.applied !== false) useStore.getState().bumpCelebrate();
    });
  };

  // The Booth's explicit setup (vocalSetup.ts): loop_setup on the named Lead, Hear off on
  // speakers, the default chain. With no track a voice could land on, one is added first.
  // Each command is its own undo step.
  const setUp = async () => {
    let leadId = leadTrack?.id;
    if (!leadId) {
      const created = await run("create_track", { name: "Lead vocal" });
      if (!created?.ok) return;
      const trackId = (created.data as { trackId?: unknown } | undefined)?.trackId;
      if (typeof trackId !== "string" || !trackId) { setNote("create_track did not name the new track"); return; }
      leadId = trackId;
    }
    const io: VocalSetupIO = {
      run,
      query: (command, args) => useStore.getState().exec(command, args ?? {}),
      snapshot: () => useStore.getState().snapshot,
      setMonitor: async (takesTrackId, mode) => {
        const result = await run("set_input_monitor", { trackId: takesTrackId, mode });
        const data = result?.ok ? result.data as { applied?: unknown; queued?: unknown } | undefined : undefined;
        return !!result?.ok && (data?.applied !== false || data?.queued === true);   // queued: kept until an input lands on the lane
      },
      speakerMuted: (trackId) => speakerGuard.adopt(trackId),
    };
    const { setup, notes } = await setupVocalLoop(io, leadId, snapshot);
    if (setup?.ok && notes.length > 0) setNote(notes.join(" · "));
  };

  return (
    <section className="quick-rec" data-testid="v3-quick-record" aria-label="Quick record">
      <div className="qr-status">
        <span className="qr-line" data-testid="v3-quick-status" role="status" aria-live="polite">
          {quickStatusText(loop, note)}
        </span>
        {!loop?.engaged && (
          <button type="button" className="btn pri" data-testid="v3-quick-setup" disabled={pending}
            onClick={() => void setUp()}>
            {quickSetupLabel(leadTrack)}
          </button>
        )}
      </div>
      <div className="qr-pads" data-testid="v3-quick-pads">
        {PADS.map((pad) => (
          <button key={pad.action} type="button" className={padClass(pad, recording)}
            data-testid={`v3-quick-pad-${pad.action.replace("_", "-")}`}
            aria-pressed={pad.action === "record" ? recording : undefined}
            disabled={!loopAvailable(pad.action, context)}
            onClick={() => press(pad)}>
            {pad.quickLabel}
          </button>
        ))}
      </div>
    </section>
  );
}
