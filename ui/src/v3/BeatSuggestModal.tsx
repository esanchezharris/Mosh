import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useStore } from "../store";
import { useEscapeToClose } from "../hooks/useEscapeToClose";
import type { Snapshot } from "../types";
import { tunedTrackHolding, tunerLanes } from "./beatSuggest";
import { BeatSuggestForm, BeatSuggestLine, SUGGEST_BEAT_IDS, readBeatForm } from "./BeatSuggestForm";
import {
  acceptBeatSuggest, closeStaleBeatSuggest, editBeatSuggest, keepBeatSuggest, mountBeatSuggestHost, useBeatSuggest,
} from "./beatSuggestStore";
import { resolveIds } from "./startFlow";
import { useStartMemory } from "./startMemory";
import { hearScale, sameScaleKey, scaleTransportStopped, stopScale, storeScaleIO, useScalePreview } from "./scalePreview";

// The first-beat pop-up (owner, 2026-12-01: "give a pop up window that asks if we want to
// accept the suggestions"). It appears once, for the song's first beat (beatSuggestStore.ts
// decides), over the workspace, in the Settings dialog's chrome (DESIGN.md §5): what was
// heard, the same tempo-and-key form the checklist's Beat step uses (BeatSuggestForm), a
// primary button that names what it writes, and "Keep current".
//
// Keep current, the scrim, × and Esc run no command. Nothing can be accepted while a take
// is being recorded. An engine refusal is shown in the engine's own words.

const FOCUSABLE = "button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex='-1'])";
const names = (list: string[]) => list.join(" and ");

export function BeatSuggestModal({ snapshot }: { snapshot: Snapshot }) {
  const prompt = useBeatSuggest((s) => s.prompt);
  const projectEpoch = useStore((s) => s.projectEpoch);
  const recording = useStore((s) => s.transport.recording) || !!snapshot.transport?.recording;
  const remembered = useStartMemory((s) => s.ids);
  const dialogRef = useRef<HTMLDivElement>(null);
  const open = prompt !== null;
  const token = prompt?.token;
  const hearing = useScalePreview((s) => (s.hearing?.owner === "popup" ? s.hearing : null));
  const [hearNote, setHearNote] = useState<string | null>(null);
  const formKey = prompt && prompt.phase === "ready" ? readBeatForm(prompt.form, snapshot.session.tempo ?? 120) : null;
  const clipStart = prompt ? snapshot.tracks.flatMap((t) => t.clips).find((c) => c.id === prompt.clipId)?.start ?? 0 : 0;

  useEffect(() => mountBeatSuggestHost(), []);
  // "Hear the scale" ends with the pop-up: Keep, ×, Esc, the scrim and Accept all close it.
  useEffect(() => {
    if (open) return;
    setHearNote(null);
    void stopScale(storeScaleIO, "popup");
  }, [open]);
  useEffect(() => () => { void stopScale(storeScaleIO, "popup"); }, []);
  // The transport stopped some other way: the engine already ended the scale.
  // The live transport: the snapshot's only changes on a refresh, so a TopBar or Space stop
  // would never reach it.
  const playing = useStore((s) => s.transport.playing);
  useEffect(() => { if (!playing && hearing) scaleTransportStopped(); }, [playing]);   // eslint-disable-line react-hooks/exhaustive-deps
  // A key or scale change while hearing plays the new scale; No key stops it.
  const keySig = formKey?.key ? `${formKey.key.tonic}/${formKey.key.mode}` : "";
  useEffect(() => {
    if (!hearing || !prompt || !formKey) return;
    if (!formKey.key) { void stopScale(storeScaleIO, "popup"); return; }
    if (sameScaleKey(hearing.key, formKey.key)) return;
    void hearScale(storeScaleIO, "popup", { key: formKey.key, clipId: prompt.clipId, clipStart, bpm: formKey.bpm }).then(setHearNote);
  }, [keySig]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEscapeToClose(open, keepBeatSuggest);
  // Another project, or the import was undone: the suggestion is about a beat that is gone.
  // Judged against the store's own snapshot, which is never behind the one passed down.
  useEffect(() => { closeStaleBeatSuggest(useStore.getState().snapshot, projectEpoch); }, [snapshot, projectEpoch, token]);
  // Focus starts on "Keep current": the choice that changes nothing.
  useEffect(() => {
    if (token === undefined) return;
    const trigger = document.activeElement;
    const keep = dialogRef.current?.querySelector<HTMLElement>(`[data-testid="${SUGGEST_BEAT_IDS.keep}"]`);
    (keep ?? dialogRef.current)?.focus();
    return () => { if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus(); };
  }, [token]);

  if (!prompt) return null;

  const trapFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const controls = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE));
    const first = controls[0];
    const last = controls.at(-1);
    const active = document.activeElement;
    if (!first || !last) {
      event.preventDefault();
      dialog.focus();
    } else if (event.shiftKey && (active === first || !dialog.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  };

  const toggleHear = () => {
    if (hearing) { void stopScale(storeScaleIO, "popup"); return; }
    if (!formKey?.key) return;
    void hearScale(storeScaleIO, "popup", { key: formKey.key, clipId: prompt.clipId, clipStart, bpm: formKey.bpm }).then(setHearNote);
  };
  const listening = prompt.phase === "listening";
  const sessionTempo = snapshot.session.tempo ?? 120;
  const chosenKey = listening ? null : readBeatForm(prompt.form, sessionTempo).key;
  const { lanes, skipped } = tunerLanes(snapshot, resolveIds(snapshot, remembered));
  const tunedHolder = tunedTrackHolding(snapshot, prompt.clipId);

  return (
    <div className="modal-root" data-testid="v3-beat-suggest" data-phase={prompt.phase}>
      <div className="scrim" data-testid="v3-beat-suggest-scrim" onClick={keepBeatSuggest} />
      <div ref={dialogRef} className="modal glass beat-suggest" role="dialog" aria-label="Your beat's tempo and key"
        aria-modal="true" tabIndex={-1} onKeyDown={trapFocus}>
        <div className="modal-hd">
          <b>Your beat</b>
          <button type="button" className="icon-x" aria-label="Close" data-testid="v3-beat-suggest-close" onClick={keepBeatSuggest}>×</button>
        </div>
        <div className="modal-body">
          <p className="set-hint beat-suggest-file" data-testid="v3-beat-suggest-file">{prompt.fileName}</p>
          <BeatSuggestForm ids={SUGGEST_BEAT_IDS} value={prompt.form} onChange={editBeatSuggest}
            fallbackTempo={sessionTempo} disabled={listening || prompt.busy || recording}
            line={listening || !prompt.proposal ? "Listening to your beat…" : <BeatSuggestLine proposal={prompt.proposal} />}
            proposal={prompt.proposal} onHearScale={toggleHear} hearing={!!hearing}
            onAccept={() => void acceptBeatSuggest()} onKeep={keepBeatSuggest}>
            {hearing && hearNote && <p className="set-hint" data-testid="v3-beat-suggest-hear-note">{hearNote}</p>}
            {prompt.error && (
              <p className="start-warn" role="alert" data-testid="v3-beat-suggest-error">{prompt.error}</p>
            )}
            {recording && <p className="set-hint warn" data-testid="v3-beat-suggest-recording">Stop the take first.</p>}
            {chosenKey && lanes.length > 0 && (
              <p className="set-hint" data-testid="v3-beat-suggest-tuner">
                {/* "Recording" is a track name, not an activity: name them as tracks. */}
                The tuning on the {names(lanes.map((l) => l.name))} {lanes.length > 1 ? "tracks" : "track"} follows this key.
              </p>
            )}
            {chosenKey && skipped.length > 0 && (
              <p className="set-hint" data-testid="v3-beat-suggest-frozen">
                {names(skipped)} {skipped.length > 1 ? "are" : "is"} frozen, so the tuning there keeps its key.
              </p>
            )}
            {tunedHolder && (
              <p className="set-hint" data-testid="v3-beat-suggest-tuned">
                The beat is on {tunedHolder}, which is tuned — drag it to its own track.
              </p>
            )}
          </BeatSuggestForm>
        </div>
      </div>
    </div>
  );
}
