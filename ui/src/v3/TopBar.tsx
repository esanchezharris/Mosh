import { useStore } from "../store";
import { aiToolsOf } from "../aiTools";
import { pickFiles, pickSaveFile } from "../bridge";
import { tempoMapFrom, secondsToBBSMap } from "../time";
import { projectLabel } from "../projectFile";
import { runAction } from "../menuActions";
import type { Snapshot } from "../types";
import { TRAINING_TRIGGER_ID, useV3 } from "./shellState";
import { SongTitle } from "./SongTitle";
import { useStartMemory } from "./startMemory";
import { IconClick, IconCountIn, IconLoop } from "./icons";
import { RecPill } from "./LiveTake";

export function TopBar({ snapshot }: { snapshot: Snapshot }) {
  const exec = useStore((s) => s.exec);
  const t = useStore((s) => s.transport);
  const historyOpen = useV3((s) => s.historyOpen);
  const setHistoryOpen = useV3((s) => s.setHistoryOpen);
  const mpOpen = useV3((s) => s.mpOpen);
  const setMpOpen = useV3((s) => s.setMpOpen);
  const phoneOpen = useV3((s) => s.phoneOpen);
  const setPhoneOpen = useV3((s) => s.setPhoneOpen);
  const trainingOpen = useV3((s) => s.trainingOpen);
  const setTrainingOpen = useV3((s) => s.setTrainingOpen);
  const phonePaired = useStore((s) => !!s.remoteStatus?.pairing);
  const posture = useV3((s) => s.posture);
  const setPosture = useV3((s) => s.setPosture);
  const quickRecordOpen = useV3((s) => s.quickRecordOpen) && posture === "studio";
  const setQuickRecordOpen = useV3((s) => s.setQuickRecordOpen);
  const checklistOpen = useStartMemory((s) => s.open) && posture === "studio";
  const mpActive = useStore((s) => s.mp.active);
  const bbs = secondsToBBSMap(tempoMapFrom(snapshot.session), t.position);
  const name = projectLabel(snapshot.session.editFile) || "untitled";
  const rec = !!t.recording;
  const countIn = snapshot.session.countInBars ?? snapshot.session.project?.countInBars ?? 0;
  const clickOn = !!snapshot.session.metronome;

  return (
    <div className="top" data-testid="v3-topbar">
      <SongTitle title={name} />
      <div className="tp">
        <button type="button" className={`rec${rec ? " on" : ""}`} aria-label="Record"
          data-testid="v3-record"
          onClick={() => void useStore.getState().toggleRecord()} />
        <button type="button" aria-label={t.playing ? "Pause" : "Play"} data-testid="v3-play"
          onClick={() => void exec("set_transport", { action: "toggle" })}>{t.playing ? "Ⅱ" : "▶"}</button>
        <button type="button" aria-label="Stop" data-testid="v3-stop"
          onClick={() => void exec("set_transport", { action: "stop" })}>■</button>
        <span className="time">{bbs}</span>
        <span className="bpm">{Math.round(snapshot.session.tempo ?? 120)}</span>
      </div>
      <RecPill snapshot={snapshot} />
      <div className="row tools">
        <button type="button" className="ibtn" title="Loop" aria-label="Loop" aria-pressed={!!t.looping}
          onClick={() => void runAction("loop_toggle", { store: useStore.getState(), pickFiles, pickSaveFile })}>
          <IconLoop />
        </button>
        <label className="count-in" title="Count-in before recording">
          <IconCountIn />
          <select aria-label="Count-in" value={countIn}
            onChange={(e) => void exec("set_count_in", { bars: Number(e.target.value) })}>
            <option value={0}>Count-in off</option><option value={1}>1 bar</option><option value={2}>2 bars</option>
          </select>
        </label>
        <button type="button" className="ibtn" title="Click" aria-label="Click" aria-pressed={clickOn}
          onClick={() => void exec("set_metronome", { enabled: !clickOn })}>
          <IconClick />
        </button>
        {/* Snap, grid division and zoom live in the timeline corner (Arrangement.tsx) now. */}
      </div>
      <div className="spacer" />
      {/* The strip lives in the workspace only (AppV3.tsx); it never switches views. */}
      {posture === "studio" && <button type="button" className={`btn ghost${quickRecordOpen ? " on" : ""}`}
        data-testid="v3-quick-record-trigger" aria-expanded={quickRecordOpen}
        title="Big Record, Keep, Again, Review, Play all and Stop buttons above the Moshi bar"
        onClick={() => setQuickRecordOpen(!quickRecordOpen)}>Quick record</button>}
      <button type="button" className={`btn ghost${checklistOpen ? " on" : ""}`} data-testid="v3-start-trigger"
        aria-pressed={checklistOpen} title="Getting started: your beat, your voice, your phone"
        onClick={() => {
          if (checklistOpen) { useStartMemory.getState().close(); return; }
          useStore.getState().setView("arrange");
          setPosture("studio");
          useStartMemory.getState().reopen();
        }}>Start</button>
      <button type="button" className={`btn ghost${mpActive ? " on" : ""}`} data-testid="v3-mp-trigger"
        aria-haspopup="dialog" aria-expanded={mpOpen} title={mpActive ? "Session is shared — room code and roster" : "Start or join a multiplayer session"}
        onClick={() => setMpOpen(!mpOpen)}>{mpActive ? "Shared" : "Invite"}</button>
      <button type="button" className={`btn ghost${phonePaired ? " on" : ""}`} data-testid="v3-phone-trigger"
        aria-haspopup="dialog" aria-expanded={phoneOpen}
        title={phonePaired ? "The phone pad is running — show the QR" : "Pair an iPhone as a recording pad"}
        onClick={() => setPhoneOpen(!phoneOpen)}>Phone</button>
      {/* LoRA training runs on the Stable Audio 3 stack, which Mosh never installs. */}
      {aiToolsOf(snapshot).sa3 && <button type="button" className="btn ghost" id={TRAINING_TRIGGER_ID} data-testid="v3-training-trigger"
        aria-haspopup="dialog" aria-expanded={trainingOpen}
        title="Train a LoRA on your own music, audition it in the LoRA Lab, keep the take you like"
        onClick={() => setTrainingOpen(!trainingOpen)}>LoRA</button>}
      <button type="button" className="btn ghost" data-testid="v3-history"
        aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}>History</button>
    </div>
  );
}
