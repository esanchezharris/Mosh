import { useStore } from "../store";
import { useSettings } from "../settings/store";
import { isNative } from "../bridge";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { useV3NativeMenu } from "./nativeMenu";
import { useQwertyMidi } from "../hooks/useQwertyMidi";
import { useFileDrop } from "../hooks/useFileDrop";
import { useNativeContextMenuGuard } from "../hooks/useNativeContextMenuGuard";
import { formatPeerError } from "../multiplayer/peerErrors";
import { RecoveryNotice } from "../ui/RecoveryNotice";
import { AudioDeviceNotice } from "../ui/AudioDeviceNotice";
import { AudioStallNotice } from "./AudioStallNotice";
import { FeltWrongDialog } from "../ui/FeltWrongDialog";
import { MissingMediaBanner } from "../ui/MissingMediaBanner";
import { useV3 } from "./shellState";
import { colorwayAttr } from "./colorway";
import { TopBar } from "./TopBar";
import { LeftRail } from "./LeftRail";
import { Arrangement } from "./Arrangement";
import { MixInspector } from "./MixInspector";
import { MoshiDock } from "./MoshiDock";
import { QuickRecord } from "./QuickRecord";
import { isGuardNote } from "./speakerGuard";
import { MultiplayerLauncher } from "./MultiplayerLauncher";
import { PhoneLauncher } from "./PhoneLauncher";
import { TrainingLauncher } from "./TrainingLauncher";
import { LoraLab } from "../ui/LoraLab";
import { HistoryFlyout } from "./HistoryFlyout";
import { SettingsModal } from "./SettingsModal";
import { AiToolsLauncher } from "./AiToolsCard";
import { BrowserPane } from "./BrowserPane";
import { PluginsPane } from "./PluginsPane";
import { BoothView } from "./BoothView";
import { Mixer } from "../ui/Mixer";
import { PianoRoll } from "../ui/PianoRoll";
import { MoshTipProvider } from "../chrome/Tooltip";
import { ContextMenu } from "./ContextMenu";
import { StartChecklist } from "./StartChecklist";
import { RecordingSetup } from "./RecordingSetup";
import { useV3FileDrop } from "./fileDrop";
import { BeatSuggestModal } from "./BeatSuggestModal";
import "./shell.css";

export function AppV3() {
  const snapshot = useStore((s) => s.snapshot);
  const lastError = useStore((s) => s.lastError);
  const peers = useStore((s) => s.peers);
  const displayError = lastError ? formatPeerError(lastError, peers) : null;
  const view = useStore((s) => s.view);
  const pane = useV3((s) => s.pane);
  const posture = useV3((s) => s.posture);
  const quickRecordOpen = useV3((s) => s.quickRecordOpen);
  const colorway = colorwayAttr(useSettings((s) => s.get("colorway")));

  useKeyboardShortcuts();
  useV3NativeMenu();
  useNativeContextMenuGuard();
  useQwertyMidi();
  // The veil stays away while the checklist's Beat step owns drops: its card lights instead.
  const { veil } = useFileDrop();
  // Where a dropped file lands is decided by what it is dropped on (fileDrop.ts); the veil
  // says which track, or that a new one will be made.
  useV3FileDrop();
  const dropHover = useV3((s) => s.dropHover);

  if (!isNative()) {
    return (
      <div className="v3-shell" data-testid="v3-shell" data-colorway={colorway}>
        <div className="v2-boot">
          <h2>MOSH</h2>
          <p>Running outside the engine. Launch the Mosh app to drive the backend.</p>
        </div>
      </div>
    );
  }

  return (
    <MoshTipProvider delay={350}>
    <div className="v3-shell" data-testid="v3-shell" data-colorway={colorway} data-posture={posture}>
      {snapshot && <TopBar snapshot={snapshot} />}
      {displayError && <WorkspaceNotice text={displayError} guard={isGuardNote(lastError)} />}
      <RecoveryNotice compact />
      <AudioDeviceNotice />
      <AudioStallNotice />
      <MissingMediaBanner />
      <FeltWrongDialog />
      <div className={`body${posture === "booth" ? " booth-morph" : ""}`}>
        <LeftRail />
        {pane === "browser" && <BrowserPane />}
        {pane === "plugins" && <PluginsPane />}
        <div className="col-main">
          {snapshot
            ? (posture === "booth" ? <BoothView snapshot={snapshot} /> : view === "mixer"
              ? <div className="v3-mixer" data-testid="v3-mixer">
                  <div className="workspace-head">
                    <b>Mixer</b>
                    <button type="button" className="btn sm" onClick={() => useStore.getState().setView("arrange")}>Back to arrangement</button>
                  </div>
                  <Mixer snapshot={snapshot} showMoshi={false} />
                </div>
              : <Arrangement snapshot={snapshot} />)
            : <div className="main"><div className="set-hint" style={{ padding: 16 }}>Loading session…</div></div>}
          {/* A sibling of the dock, never a child: the dock goes inert while recording
              (.prompt.safe), and these are the buttons you need then. */}
          {snapshot && posture === "studio" && quickRecordOpen && <QuickRecord snapshot={snapshot} />}
          <MoshiDock />
        </div>
        {snapshot && posture === "studio" && <MixInspector snapshot={snapshot} />}
      </div>
      {/* The friends-first setup: the song is made at launch, the checklist sits over the
          workspace (never over the Booth view) and is not a modal. */}
      {snapshot && <RecordingSetup snapshot={snapshot} />}
      {snapshot && posture === "studio" && <StartChecklist snapshot={snapshot} />}
      {veil && (
        <div className="drop-veil" data-testid="v3-drop-veil" aria-hidden="true"
          data-drop-target={dropHover?.target}><span>{dropHover?.label ?? "Drop to add audio"}</span></div>
      )}
      <HistoryFlyout />
      {snapshot && <SettingsModal snapshot={snapshot} />}
      {/* The first beat's tempo and key, once per song (beatSuggestStore.ts). */}
      {snapshot && <BeatSuggestModal snapshot={snapshot} />}
      <MultiplayerLauncher />
      <PhoneLauncher />
      <TrainingLauncher />
      <AiToolsLauncher />
      {/* The LoRA Lab is a floating window over the workspace, as in v2: training runs
          for minutes and the producer keeps working (and listening) while it does. */}
      <LoraLab />
      <ContextMenu />
      <PianoRoll />
    </div>
    </MoshTipProvider>
  );
}

/** The workspace's one notice line (lastError): a styled bar that wraps inside the window,
 *  with a dismiss. The speaker guard's and the HEAR switch's notes are information (role
 *  "status", a calm tint); anything else is an error (role "alert"). */
export function WorkspaceNotice({ text, guard }: { text: string; guard: boolean }) {
  return (
    <div className="v3-notice" data-testid="v3-notice" data-kind={guard ? "info" : "error"} role={guard ? "status" : "alert"}>
      <span className="v3-notice-text">{text}</span>
      <button type="button" className="v3-notice-x" data-testid="v3-notice-dismiss" aria-label="Dismiss"
        onClick={() => useStore.getState().setLastError(null)}>×</button>
    </div>
  );
}
