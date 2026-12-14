import { useEffect } from "react";
import { onEvent } from "../bridge";
import { useStore } from "../store";
import { useV3 } from "./shellState";
import { useStartMemory } from "./startMemory";
import { createRecordingSong } from "./startSong";

/** The native menu bar's SHELL intents (src/app/MenuModel.h shellActions()): view changes and
 *  dialogs the V3 shell handles itself. They are never MoshOps commands, and the shared
 *  mosh_menu dispatcher (useKeyboardShortcuts.ts) skips them rather than hand them to
 *  runAction. Until 2026-12-14 these were rows of the song title's dropdown (FileMenu.tsx). */
export const SHELL_MENU_ACTIONS: ReadonlySet<string> = new Set([
  "new_vocal_song",
  "template_studio",
  "open_checklist",
  "open_settings",
]);

/** The workspace, in the studio posture (what Templates › Full Studio and the checklist need). */
function showStudio(): void {
  useStore.getState().setView("arrange");
  useV3.getState().setPosture("studio");
}

/** Run one shell intent. Returns false for anything that is not one. */
export function runShellMenuAction(action: string): boolean {
  switch (action) {
    // TPL-001: the recording template. The same function the Start page runs, so the mic is
    // asked for first and Hear myself stays off on laptop speakers.
    case "new_vocal_song": void createRecordingSong(); return true;
    case "template_studio": showStudio(); return true;
    // The first-run checklist (StartChecklist.tsx): beat, voice, phone.
    case "open_checklist": showStudio(); useStartMemory.getState().reopen(); return true;
    // Idempotent: ⌘, on an open Settings leaves it open (the keyboard layer toggles, but it
    // yields ⌘, to the native menu when one is present, so the key fires this once).
    case "open_settings": useV3.getState().setSettingsOpen(true); return true;
    default: return false;
  }
}

/** Mounted once by AppV3: the shell's half of the native menu bar. */
export function useV3NativeMenu(): void {
  useEffect(() => onEvent("mosh_menu", (raw) => {
    const action = (raw as { action?: unknown } | null)?.action;
    if (typeof action === "string" && SHELL_MENU_ACTIONS.has(action)) runShellMenuAction(action);
  }), []);
}
