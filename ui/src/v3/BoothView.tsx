import { useEffect, useRef, useState } from "react";
import { useStore } from "../store";
import type { Snapshot } from "../types";
import { useV3 } from "./shellState";
import { SilhouetteWave } from "./waves/SilhouetteWave";
import {
  contributionLabel, loopActionTarget, loopAvailable, loopRecording, loopTarget, loopTargetLabel, takeCountLabel,
} from "./loopPolicy";
import { PADS, pickLeadTrack } from "./loopPads";
import { useLoopRunner } from "./useLoopRunner";
import { phoneStatusLine } from "./phoneStatus";
import { outputRouteOf, setupVocalLoop, type VocalSetupIO } from "./vocalSetup";
import { useSelfDismissingNote } from "./noteCountdown";
import { heardMonitorOf, requestHearOn, speakerGuard, useSpeakerGuardStore } from "./speakerGuard";
import { InputMeter } from "./InputMeter";

// The Booth is the DESKTOP phone pad: the same eleven commands, the same availability
// model (loopPolicy.ts, a port of ui/src/phonepad/src/policy.ts), so a producer who
// learns one has learned the other. Keep promotes a pass to the Lead track and rolls
// straight into the next; Again deletes the pass from the song (one undo step brings it
// back, and its recording file stays in the song's Recordings folder) and rewinds to
// record it again. Neither ever deletes audio files.
//
// It does NOT create tracks on its own: entering the Booth is a navigation, not an edit,
// so the un-engaged state offers the setup rather than performing it.
//
// The setup a producer DOES click starts a first-time singer somewhere sensible
// (vocalSetup.ts): a fresh Lead with no effects gets the default vocal chain on Lead and
// Takes, and a Mac playing through its own speakers starts with Hear myself off -- a live
// mic into laptop speakers howls.

// The pads and the Lead pick live in loopPads.ts (shared with the quick record strip).

export function BoothView({ snapshot }: { snapshot: Snapshot }) {
  const loop = snapshot.loop;
  const exec = useStore((s) => s.exec);
  const selectedTrackId = useStore((s) => s.selectedTrackId);
  const pairing = useStore((s) => s.remoteStatus?.pairing);
  const ensurePeaks = useStore((s) => s.ensurePeaks);
  const peaks = useStore((s) => s.peaks);
  const setPosture = useV3((s) => s.setPosture);
  const setPhoneOpen = useV3((s) => s.setPhoneOpen);

  const [selected, setSelected] = useState<string | null>(null);
  const [bar, setBar] = useState("1");
  const [leadIn, setLeadIn] = useState("");

  const recording = loopRecording(loop);
  // The pads' runner (useLoopRunner.ts): one command in flight, its answer as the note, and
  // a "recording from bar N" answer dropped when the take ends from outside the Booth.
  const { pending, note, setNote, clearNote, run } = useLoopRunner(recording);
  useSelfDismissingNote("booth", note, clearNote);   // "Headphones are back" leaves on its own
  const context = { loop, selected, pending };
  const targetId = loopTarget(loop, selected);
  const shown = loop?.contributions.find((part) => part.id === targetId);
  const shownClipId = shown?.clipId;

  useEffect(() => { if (shownClipId) ensurePeaks(shownClipId); }, [shownClipId, ensurePeaks]);
  // A pass that no longer exists (undo, project reload) must not keep driving the pads.
  useEffect(() => {
    if (selected && !loop?.contributions.some((part) => part.id === selected)) setSelected(null);
  }, [loop, selected]);

  const leadTrack = pickLeadTrack(snapshot.tracks, selectedTrackId, loop);
  // Monitoring is read from the SNAPSHOT (the engine resets it to automatic at every launch,
  // so local state would lie after a relaunch) and belongs to the shared input device.
  const takesTrack = loop?.engaged ? snapshot.tracks.find((t) => t.id === loop.takesTrackId) : undefined;
  // The microphone may sit on the Lead (armed by hand): the Takes lane has no input then, and
  // the mode that counts is the pair's (heardMonitorOf), or the switch would stay lit and
  // send "off" for ever.
  const takesMonitor = takesTrack ? heardMonitorOf(snapshot, takesTrack.id) : undefined;
  const hearingMyself = takesMonitor !== undefined && takesMonitor !== "off";
  // 2026-09-24 finding c -- a mode change sent mid-take comes back {applied:false,
  // deferred:true}: the snapshot honestly keeps showing the OLD mode until the take ends, so
  // this is the only thing that tells the producer their click registered. Cleared once the
  // snapshot's actual mode catches up (the deferred change landed) or the Takes track goes
  // away (session/project changed under it).
  const [pendingMonitor, setPendingMonitor] = useState<"off" | "automatic" | "on" | null>(null);
  useEffect(() => {
    if (pendingMonitor !== null && (takesMonitor === undefined || takesMonitor === pendingMonitor)) setPendingMonitor(null);
  }, [pendingMonitor, takesMonitor]);

  const outputDevice = snapshot.audio?.outputDevice ?? "";

  // No track can be the Lead (an empty session, or only the drum beat): make one. Two
  // existing commands, create_track then loop_setup, so each stays its own undo step.
  const addVocalTrack = async () => {
    const created = await run("create_track", { name: "Vocal" });
    if (!created?.ok) return;
    const trackId = (created.data as { trackId?: unknown } | undefined)?.trackId;
    if (typeof trackId !== "string" || !trackId) { setNote("create_track did not name the new track"); return; }
    await setupLoop(trackId);
  };

  // One monitoring change, honest about its outcome. Returns true when it applied (or is
  // pending until the take ends).
  const setMonitor = async (takesTrackId: string, targetMode: "off" | "automatic"): Promise<boolean> => {
    const result = await run("set_input_monitor", { trackId: takesTrackId, mode: targetMode });
    const data = result?.ok ? result.data as { applied?: unknown; deferred?: unknown; queued?: unknown; reason?: unknown } | undefined : undefined;
    // No input feeds the lane yet: the engine keeps the mode (the snapshot shows it) and
    // writes it on the input before the lane is armed.
    if (data?.queued === true) return true;
    if (data?.deferred === true) {
      // Recording is still rolling (2026-09-24 finding c): the change is honestly pending,
      // not applied -- show that instead of a toggle that looks like it did nothing.
      setPendingMonitor(targetMode);
      return true;
    }
    if (data?.applied === false) {
      setNote(`Monitoring unchanged: ${typeof data.reason === "string" && data.reason ? data.reason : "the engine did not apply it"}`);
      return false;
    }
    return !!result?.ok;
  };

  // The speaker guard is RecordingSetup's (one for the whole app, speakerGuard.ts): the
  // Booth shows what it did and tells it when the producer uses the switch by hand.
  const onSpeakers = outputRouteOf(snapshot.audio) === "speakers";
  const guardNoteSeq = useSpeakerGuardStore((s) => s.noteSeq);
  const guardNoteSeen = useRef(guardNoteSeq);
  useEffect(() => {
    if (guardNoteSeen.current === guardNoteSeq) return;
    guardNoteSeen.current = guardNoteSeq;
    const guardNote = useSpeakerGuardStore.getState().note;
    if (guardNote) setNote(guardNote);
  }, [guardNoteSeq, setNote]);

  const toggleHearMyself = async () => {
    if (!loop?.takesTrackId) return;
    if (hearingMyself) {
      speakerGuard.userToggled(loop.takesTrackId, false);
      await setMonitor(loop.takesTrackId, "off");
      return;
    }
    // Over speakers: back to the chosen output when it is plugged in, else a second click.
    const said = await requestHearOn(loop.takesTrackId, {
      snapshot: () => useStore.getState().snapshot,
      exec: (command, args) => exec(command, args ?? {}),
      turnOn: async (trackId) => { await setMonitor(trackId, "automatic"); },
    });
    if (said.note) setNote(said.note);
  };

  // The same recipe the Start page runs (vocalSetup.ts): loop_setup, then Hear myself off on
  // speakers, then the default chain on Lead and Takes -- each its own undo step.
  const setupLoop = async (leadId: string) => {
    const io: VocalSetupIO = {
      run,
      query: (command, args) => exec(command, args ?? {}),
      snapshot: () => useStore.getState().snapshot,
      setMonitor,
      speakerMuted: (trackId) => speakerGuard.adopt(trackId),
    };
    const { notes } = await setupVocalLoop(io, leadId, snapshot);
    if (notes.length > 0) setNote(notes.join(" · "));
  };

  const line = note ?? (loop?.blockReason || null);
  const phoneLine = phoneStatusLine(loop, pairing);

  return (
    <div className="booth-stage" data-testid="v3-booth">
      <div className="booth-main">
        <div className="hero-wrap">
          <div className="hero-lane" data-testid="v3-booth-hero">
            <SilhouetteWave
              peaks={shownClipId ? peaks[shownClipId] : undefined}
              selected
              live={recording}
              className="cwave bigwave"
            />
          </div>
        </div>

        {onSpeakers && (
          <div className="set-hint" role="alert" data-testid="v3-booth-speakers">
            Sound is playing through {outputDevice}. Plug in headphones before you sing: the
            mic hears the speakers and feeds back.
          </div>
        )}

        {!loop?.engaged ? (
          <div className="booth-pads">
            <div className="set-hint">
              Pick the track you sing on, and Moshi keeps a recording lane beside it for your takes. Nothing is recorded over.
            </div>
            <button type="button" className="btn pri" data-testid="v3-booth-setup" disabled={pending}
              onClick={() => void (leadTrack ? setupLoop(leadTrack.id) : addVocalTrack())}>
              {leadTrack ? `Use ${leadTrack.name} as Lead` : "Add a Vocal track"}
            </button>
          </div>
        ) : (
          <>
            <div className="take-count" data-testid="v3-booth-take-count" aria-live="polite">{takeCountLabel(loop)}</div>
            <div className="booth-pads" data-testid="v3-booth-pads">
              {PADS.map((pad) => (
                <button key={pad.testId} type="button"
                  className={`btn${pad.primary ? " pri" : ""}${pad.action === "record" && recording ? " on" : ""}`}
                  data-testid={pad.testId} disabled={!loopAvailable(pad.action, context)}
                  onClick={() => {
                    const target = loopActionTarget(pad.action, context);
                    // Keep on a take that is ALREADY kept (transport stopped) only resumes
                    // recording (cmdLoopKeep): not a reward. Decide from the snapshot first.
                    const keepsSomething = pad.action === "keep"
                      && (recording || !loop?.contributions.find((part) => part.id === target)?.keeper);
                    void run(pad.command, target ? { targetId: target } : {}).then((result) => {
                      // Tier 1: a landed Keep is the reward moment -- the splat laughs once.
                      if (keepsSomething && result?.ok) useStore.getState().bumpCelebrate();
                    });
                  }}>
                  {pad.action === "hear"
                    ? (recording ? "Review Current Recording" : "Review Selected Take")
                    : pad.label}
                </button>
              ))}
            </div>

            <div className="booth-monitor-row">
              <button type="button" className={`btn${hearingMyself ? " on" : ""}`} data-testid="v3-booth-monitor"
                aria-pressed={hearingMyself} disabled={!takesTrack || pending}
                title={pendingMonitor !== null
                  ? "Recording in progress -- will apply when the take ends"
                  : "Monitoring applies to the whole input device"}
                onClick={() => void toggleHearMyself()}>
                Hear myself: {hearingMyself ? "On" : "Off"}
                {pendingMonitor !== null ? ` (pending ${pendingMonitor === "off" ? "Off" : "On"})` : ""}
              </button>
              <InputMeter trackId={takesTrack?.id} monitoring={hearingMyself} />
            </div>

            {/* Engineering readouts stay one click away: useful to a producer steering
                passes, noise on a shared screen. */}
            <details className="booth-details" data-testid="v3-booth-details">
              <summary>Details</summary>
              <div className="booth-readout">
                <span data-testid="v3-loop-target">Target · {loopTargetLabel(loop, selected)}</span>
                <span className="set-hint">
                  bar {loop.listening.bar.toFixed(1)} · Entry {loop.listening.entryQn === null ? "—" : `${loop.listening.entryQn} qn`}
                  {" "}· Lead {loop.listening.leadQn} qn
                </span>
              </div>

              <div className="booth-forms">
                <button type="button" className="btn sm" data-testid="v3-loop-home"
                  disabled={!loopAvailable("home", context)} onClick={() => void run("loop_home")}>Start</button>
                <label className="set-hint">
                  Go to bar
                  <input className="field" type="number" min={1} value={bar} data-testid="v3-loop-bar"
                    disabled={!loopAvailable("navigate", context)} onChange={(e) => setBar(e.target.value)} />
                </label>
                <button type="button" className="btn sm" data-testid="v3-loop-go"
                  disabled={!loopAvailable("navigate", context)}
                  onClick={() => void run("loop_navigate", { bar: Number(bar) })}>Go</button>
                <label className="set-hint">
                  Lead-in qn
                  <input className="field" type="number" min={0} max={256}
                    value={leadIn === "" ? String(loop.listening.leadQn) : leadIn} data-testid="v3-loop-lead"
                    disabled={!loopAvailable("lead_in", context)} onChange={(e) => setLeadIn(e.target.value)} />
                </label>
                <button type="button" className="btn sm" data-testid="v3-loop-set-lead"
                  disabled={!loopAvailable("lead_in", context)}
                  onClick={() => void run("loop_lead_in", { leadQn: Number(leadIn === "" ? loop.listening.leadQn : leadIn) })}>
                  Set
                </button>
              </div>
            </details>
          </>
        )}

        <div className="row" style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button type="button" className="btn ghost" data-testid="v3-booth-studio"
            onClick={() => setPosture("studio")}>← Studio</button>
          {/* Only once a phone is paired or attached — until then the TopBar's Phone pairs one. */}
          {phoneLine && (
            <button type="button" className={`btn ghost${pairing ? " on" : ""}`} data-testid="v3-booth-phone"
              onClick={() => setPhoneOpen(true)}>Phone</button>
          )}
          {phoneLine && <span className="booth-phone-status" data-testid="v3-booth-phone-status">{phoneLine}</span>}
        </div>
        {line && <div className="set-hint" role="status" data-testid="v3-booth-note">{line}</div>}
      </div>

      <aside className="booth-parts" data-testid="v3-booth-parts">
        <span className="sec">Parts</span>
        {(loop?.contributions.length ?? 0) === 0 && <div className="set-hint">Nothing recorded yet</div>}
        {(loop?.contributions ?? []).map((part) => (
          <button key={part.id} type="button" data-testid="v3-loop-part"
            className={`take${part.keeper ? " kept" : ""}${part.rejected ? " rejected" : ""}${part.id === selected ? " sel" : ""}`}
            disabled={recording || pending}
            aria-pressed={part.id === selected}
            onClick={() => setSelected(part.id === selected ? null : part.id)}>
            <b>{contributionLabel(part)}</b>
          </button>
        ))}
      </aside>
    </div>
  );
}
