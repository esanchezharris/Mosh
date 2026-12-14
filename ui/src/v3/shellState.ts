import { create } from "zustand";

export type V3Pane = "none" | "browser" | "plugins";
/** studio: the arrangement (where the first-run checklist, StartChecklist.tsx, sits over
 *  the workspace). booth: the recording loop view, kept in the code but not reachable from
 *  the menus while its redesign is pending. */
export type V3Posture = "studio" | "booth";
export type V3BrowserTab = "files" | "midi" | "presets";

/** The top bar's LoRA button: the training dialog hands focus back to it on close. */
export const TRAINING_TRIGGER_ID = "v3-training-trigger";

/** Which plugin chain a plugin-row menu acts on: a track's, or the master's. */
export type V3PluginChain = { kind: "track"; trackId: string } | { kind: "master" };

/** The one V3 context menu (ContextMenu.tsx). x / y are viewport px where it was asked for;
 *  the menu clamps itself inside the window.
 *  - clip: a clip's own menu (Split here, Duplicate, Freeze, Bounce, Delete).
 *  - arrange: the arrangement background or a track row outside its clips (add a track;
 *    on a row, trackId names it and the menu also offers Delete track).
 *  - plugin: a plugin row's header in the inspector (move up / down, remove). index is the
 *    plugin's raw chain index; prevIndex / nextIndex are its visible neighbours', absent at
 *    the ends. */
export type V3ContextMenu =
  | {
    kind: "clip"; x: number; y: number; clipId: string; trackId: string;
    /** Session seconds under the pointer when the menu opened (snapped) — for Split here. */
    time?: number;
  }
  | { kind: "arrange"; x: number; y: number; trackId?: string }
  | { kind: "plugin"; x: number; y: number; chain: V3PluginChain; index: number; prevIndex?: number; nextIndex?: number };

/** Where the file (or sample-browser row) being dragged would land right now (fileDrop.ts):
 *  a track id, "new" for a new audio track, or "refuse". label is the veil's words. */
export interface V3DropHover { target: string; label: string }

interface V3ShellState {
  pane: V3Pane;
  posture: V3Posture;
  browserTab: V3BrowserTab;
  fileOpen: boolean;
  historyOpen: boolean;
  settingsOpen: boolean;
  mpOpen: boolean;
  /** The Moshi phone-pad pairing dialog (PhoneLauncher). */
  phoneOpen: boolean;
  /** LoRA training tools: sources, the way into the LoRA Lab, the library (TrainingLauncher). */
  trainingOpen: boolean;
  /** The "Add AI tools" setup card as a dialog (AiToolsLauncher), opened from the dock. */
  aiToolsOpen: boolean;
  /** The quick record strip above the Moshi dock (QuickRecord.tsx). View state only: not a
   *  dialog, so opening a menu or a launcher leaves it where it is. */
  quickRecordOpen: boolean;
  context: V3ContextMenu | null;
  dropHover: V3DropHover | null;
  setDropHover: (hover: V3DropHover | null) => void;
  setPane: (pane: V3Pane) => void;
  togglePane: (pane: Exclude<V3Pane, "none">) => void;
  setPosture: (posture: V3Posture) => void;
  setBrowserTab: (tab: V3BrowserTab) => void;
  setFileOpen: (open: boolean) => void;
  setHistoryOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setMpOpen: (open: boolean) => void;
  setPhoneOpen: (open: boolean) => void;
  setTrainingOpen: (open: boolean) => void;
  setAiToolsOpen: (open: boolean) => void;
  setQuickRecordOpen: (open: boolean) => void;
  setContext: (ctx: V3ContextMenu | null) => void;
}

export const useV3 = create<V3ShellState>((set, get) => ({
  pane: "none",
  posture: "studio",
  browserTab: "files",
  fileOpen: false,
  historyOpen: false,
  settingsOpen: false,
  mpOpen: false,
  phoneOpen: false,
  trainingOpen: false,
  aiToolsOpen: false,
  quickRecordOpen: false,
  context: null,
  dropHover: null,
  // Called on every dragover: write only when the answer changed.
  setDropHover: (dropHover) => {
    const now = get().dropHover;
    if (now === dropHover || (now && dropHover && now.target === dropHover.target && now.label === dropHover.label)) return;
    set({ dropHover });
  },
  setPane: (pane) => set({ pane }),
  togglePane: (pane) => set({ pane: get().pane === pane ? "none" : pane }),
  setPosture: (posture) => set({ posture, fileOpen: false }),
  setBrowserTab: (browserTab) => set({ browserTab }),
  setFileOpen: (fileOpen) => set({ fileOpen, historyOpen: false, settingsOpen: false, mpOpen: false, phoneOpen: false, trainingOpen: false, context: null }),
  setHistoryOpen: (historyOpen) => set({ historyOpen, fileOpen: false, settingsOpen: false, mpOpen: false, phoneOpen: false, trainingOpen: false, context: null }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen, fileOpen: false, historyOpen: false, mpOpen: false, phoneOpen: false, trainingOpen: false, context: null }),
  setMpOpen: (mpOpen) => set({ mpOpen, fileOpen: false, historyOpen: false, settingsOpen: false, phoneOpen: false, trainingOpen: false, context: null }),
  setPhoneOpen: (phoneOpen) => set({ phoneOpen, fileOpen: false, historyOpen: false, settingsOpen: false, mpOpen: false, trainingOpen: false, context: null }),
  setTrainingOpen: (trainingOpen) => set({ trainingOpen, fileOpen: false, historyOpen: false, settingsOpen: false, mpOpen: false, phoneOpen: false, context: null }),
  setAiToolsOpen: (aiToolsOpen) => set({ aiToolsOpen, fileOpen: false, historyOpen: false, settingsOpen: false, mpOpen: false, phoneOpen: false, trainingOpen: false, context: null }),
  setQuickRecordOpen: (quickRecordOpen) => set({ quickRecordOpen }),
  setContext: (context) => set({ context, fileOpen: false, historyOpen: false }),
}));

// Dev/e2e handle, like store.ts's __moshStore: the Booth view has no menu entry while its
// redesign is pending, so its own specs enter it through here. Never set in production.
if (
  (import.meta.env.MODE === "development" || import.meta.env.MODE === "e2e" || import.meta.env.MODE === "test")
  && typeof window !== "undefined"
) {
  (window as unknown as { __moshV3?: typeof useV3 }).__moshV3 = useV3;
}
