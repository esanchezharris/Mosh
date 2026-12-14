import { useEffect } from "react";
import { targetTrackId, useStore } from "../store";
import { pickFiles, pickSaveFile, onEvent, nativeMenuPresent, brainChat } from "../bridge";
import { runAction, type ActionCtx, type ActionId } from "../menuActions";
import { EditorAction as EA } from "../interaction/actions";
import { liveKeymap } from "../interaction/config";
import { isAriaValueControl, isEditableTarget, resolveKey } from "../interaction/keymap";
import { unshiftForQwerty } from "../interaction/qwertyMidi";
import { qwertyState } from "./useQwertyMidi";
import { useLive } from "../liveState";
import { useV3 } from "../v3/shellState";
import { SHELL_MENU_ACTIONS } from "../v3/nativeMenu";
import { editorKeyFocused } from "./editorFocus";
import { isTextEntryElement, keyRebindRecording, textEntryFocused } from "../interaction/textEntry";

const ctx = (): ActionCtx => ({ store: useStore.getState(), pickFiles, pickSaveFile, chat: brainChat });

// Actions the WebView layer yields to the native menu when one is present (the menu
// fires them with its key-equivalent, so a keystroke lands exactly once). PLAY_PAUSE
// is deliberately NOT in this set: the transport menu item carries NO Space
// key-equivalent (a modifier-less equivalent would hijack the key from the DOM), so
// Space must be handled right here — see MenuController.cpp's transportPlayPause.
//
// SETTINGS (⌘,) joined on 2026-12-14 when the application menu gained Settings… ⌘,: the
// menu's key-equivalent and this keydown both fired, so ⌘, opened and at once closed it.
const NATIVE_MENU_ACTIONS = new Set<string>([EA.UNDO, EA.REDO, EA.CUT, EA.COPY, EA.PASTE, EA.SAVE, EA.SETTINGS]);

// An EMPTY Moshi prompt passes Space to the transport (nothing to type yet). The classic/v2
// composer is `.agent-composer`; the V3 dock field is `v3-moshi-field`.
const emptyAgentPrompt = (target: EventTarget | null): boolean =>
  target instanceof HTMLInputElement &&
  (!!target.closest(".agent-composer") || target.matches('[data-testid="v3-moshi-field"]')) &&
  target.value.trim() === "";
const emptyAgentPromptSpace = (target: EventTarget | null, action: string): boolean =>
  action === EA.PLAY_PAUSE && emptyAgentPrompt(target);

// A focused range slider owns its arrows (a fader nudge) but has no Space behaviour of its
// own, so play/pause passes through — Space after touching a fader plays. This is the
// bubble-phase rule for a play key that is NOT Space-shaped; Space itself is taken earlier
// by the capture-phase Space guard at the bottom of this hook, for every non-text control.
const rangeSliderSpace = (target: EventTarget | null, action: string): boolean =>
  action === EA.PLAY_PAUSE
  && ((target instanceof HTMLInputElement && target.type === "range") || isAriaValueControl(target));

// Native-menu Edit actions (⌘Z/⇧⌘Z/⌘X/⌘C/⌘V in the packaged app arrive as mosh_menu events,
// not keydowns, so the editable-target guard in onKey never sees them). While a text field
// that OWNS its edit keys has focus they belong to the field: no session undo/redo and no clip
// cut/copy/paste. A field owns them when it sits inside the V3 shell (AppV3's `.v3-shell`
// root) or opts in with `data-owns-edit-keys` (the V3 dock field, and the Re-Imagine prompt
// and seed, which Pro Tools shares). Every other shell keeps main's behaviour: its inputs
// commit on Enter and keep focus, so the menu's ⌘Z must still undo that edit.
const TEXT_EDIT_MENU_ACTIONS = new Set<string>(["undo", "redo", "cut", "copy", "paste"]);
const OWNS_EDIT_KEYS = ".v3-shell, [data-owns-edit-keys]";

/** A focused text-entry element that owns the native-menu Edit actions (see above). */
function editKeysOwnedByField(el: Element | null = document.activeElement): boolean {
  return textEntryFocused(el) && !!el?.closest(OWNS_EDIT_KEYS);
}

/** Best effort only: WKWebView may ignore script-issued execCommand (and jsdom has none).
 *  What matters is the early return in the caller — the session is never touched. Paste
 *  is a no-op (script paste needs clipboard access the WebView does not grant). */
function textFieldEdit(action: string): void {
  if (action === "paste") return;
  try {
    if (typeof document.execCommand === "function") document.execCommand(action);
  } catch { /* ignored — the field keeps its text */ }
}

const nativeButtonActivation = (target: EventTarget | null, event: KeyboardEvent): boolean =>
  target instanceof HTMLButtonElement
  && (event.key === "Enter" || event.key === " " || /^(space|spacebar)$/i.test(event.key));

// The arrangement-vs-editor keymap gates below used to read "a clip editor is open"
// (editingClipId set) — true when the piano roll was MODAL and always focused. The
// live shell docks the editor non-modally and the dock now FOLLOWS the clip
// selection, so editingClipId is almost always set there. Live's actual scope is
// FOCUS: the editor owns its note-level keys (0, ⌘1..4, ⌘U, ⌘A, Delete, nudge)
// only while the pointer/keyboard context is inside it; the arrangement keeps them
// otherwise. The modal mounts (classic/v2) focus the roll on open and the backdrop
// keeps focus inside, so this check is true there exactly as before — v2/classic
// semantics unchanged by construction.
const dispatch = (id: ActionId) => runAction(id, ctx());

const NATIVE_EDIT_KEYS: Partial<Record<ActionId, string>> = {
  cut: "x",
  copy: "c",
  paste: "v",
};

function forwardNativeEditAction(action: ActionId): boolean {
  const key = NATIVE_EDIT_KEYS[action];
  const owner = document.activeElement;
  if (!key || !(owner instanceof HTMLElement)
    || owner.dataset.moshEditOwner !== "protools-automation") return false;
  owner.dispatchEvent(new KeyboardEvent("keydown", {
    key,
    metaKey: true,
    bubbles: true,
    cancelable: true,
  }));
  return true;
}   // EditorAction ids are the native menu's action ids too (mosh_menu below).

export function useKeyboardShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const km = liveKeymap();
      if (!km[EA.SETTINGS]) km[EA.SETTINGS] = "Mod+,";
      let action = resolveKey(km, e);
      // While the computer MIDI keyboard is on it CLAIMS its letters (in capture phase, so
      // an unmodified A never reaches here). Ableton's escape hatch is to add Shift — so a
      // Shift+<owned key> event, which the instrument deliberately ignores, is retried
      // here without the Shift. That is what keeps Shift+S meaning solo rather than
      // meaning nothing at all.
      if (!action) {
        const alt = unshiftForQwerty(e, qwertyState.active);
        if (alt) action = resolveKey(km, alt);
      }
      if (!action) return;
      // Packaged WKWebView sometimes retargets a focused range input's Arrow keydown
      // to window. The DOM focus owner is still authoritative: inspector controls keep
      // their arrows until focus actually returns to the arrangement.
      const ownsKeys = (el: EventTarget | null) => isEditableTarget(el) || isTextEntryElement(el);
      const keyboardOwner = ownsKeys(e.target) ? e.target : document.activeElement;
      if (ownsKeys(keyboardOwner)
        && !emptyAgentPromptSpace(keyboardOwner, action)
        && !rangeSliderSpace(keyboardOwner, action)) return;
      // Enter activates a focused native button. Let the browser synthesize its click
      // instead of also running a mapped DAW command (Pro Tools maps Enter to
      // Return-to-Zero). Custom clip buttons stop propagation in their own key handler,
      // so arrangement-level keyboard behavior is unchanged. Space only gets this far
      // when it is NOT the play key (the Space guard below takes it otherwise); then it
      // keeps its native button click too.
      if (nativeButtonActivation(e.target, e) || nativeButtonActivation(keyboardOwner, e)) return;
      if (nativeMenuPresent() && NATIVE_MENU_ACTIONS.has(action)) return;

      const s = useStore.getState();
      const prevent = () => e.preventDefault();

      switch (action) {
        case EA.UNDO: prevent(); void dispatch("undo"); break;
        case EA.REDO: prevent(); void dispatch("redo"); break;
        case EA.PLAY_PAUSE: prevent(); void dispatch("play_pause"); break;
        case EA.CONTINUE_PLAY: prevent(); void dispatch("continue_play"); break;
        case EA.SETTINGS:
          prevent();
          {
            const v3 = useV3.getState();
            v3.setSettingsOpen(!v3.settingsOpen);
          }
          break;
        // A — Live's Automation Mode: the global automation-lane VIEW toggle (the
        // top-bar button's key). UI-local state in useLive — the lanes themselves
        // are a later wave; NOT the record-mode command (set_track_automation_mode).
        case EA.AUTOMATION_VIEW:
          prevent();
          useLive.getState().toggleAutomationView();
          break;
        case EA.RECORD: prevent(); void dispatch("record"); break;
        case EA.SAVE: prevent(); void dispatch("save"); break;
        case EA.DELETE:
          if (s.automationTrackId) break;
          if (s.editingClipId && editorKeyFocused()) break;
          if (s.selection.size === 0) break;
          prevent();
          void dispatch("delete");
          break;
        case EA.COPY: if (s.selection.size) { prevent(); void dispatch("copy"); } break;
        case EA.CUT: if (s.selection.size) { prevent(); void dispatch("cut"); } break;
        case EA.PASTE: if (s.clipboard) { prevent(); void dispatch("paste"); } break;
        case EA.DUPLICATE: if (s.selection.size) { prevent(); void dispatch("duplicate"); } break;
        case EA.GROUP: prevent(); void dispatch("group"); break;
        // FU-CLIP-NUDGE — no-op with no clip selected; suppressed while a clip
        // editor modal (piano-roll/automation) is open, matching DELETE above.
        case EA.NUDGE_LEFT:
          if (s.automationTrackId) break;
          if (s.editingClipId && editorKeyFocused()) break;
          if (s.selection.size === 0) break;
          prevent();
          void dispatch("nudge_left");
          break;
        case EA.NUDGE_RIGHT:
          if (s.automationTrackId) break;
          if (s.editingClipId && editorKeyFocused()) break;
          if (s.selection.size === 0) break;
          prevent();
          void dispatch("nudge_right");
          break;
        case EA.TO_START: prevent(); void dispatch("to_start"); break;
        case EA.TO_END: prevent(); void dispatch("to_end"); break;
        case EA.TOOL_MOVE: void dispatch("tool_move"); break;
        case EA.TOOL_SPLIT: void dispatch("tool_split"); break;
        case EA.TOOL_RANGE: void dispatch("tool_range"); break;
        case EA.SPLIT: prevent(); void dispatch("split"); break;
        // ── Live-12 arrangement keys (SPEC §8; ableton preset) ──────────────────
        // Loop and zoom are always safe; the grid/snap/deactivate keys are gated off
        // while a clip editor is open because the editor's OWN layer binds the same
        // combos for its own grid/notes (Cmd+1..4, 0) — same precedent as DELETE and
        // NUDGE above. RENAME is deliberately absent here: its only surface today is
        // the live shell's inline clip rename (ui/src/live/useLiveKeys.ts resolves it
        // through the same keymap), so a shared dispatch would be a dead key in the
        // other shells.
        case EA.LOOP_TOGGLE: prevent(); void dispatch("loop_toggle"); break;
        case EA.ZOOM_IN: prevent(); void dispatch("zoom_in"); break;
        case EA.ZOOM_OUT: prevent(); void dispatch("zoom_out"); break;
        case EA.GRID_NARROW:
          if (s.editingClipId && editorKeyFocused()) break;
          prevent(); void dispatch("grid_narrow"); break;
        case EA.GRID_WIDEN:
          if (s.editingClipId && editorKeyFocused()) break;
          prevent(); void dispatch("grid_widen"); break;
        case EA.GRID_TRIPLET:
          if (s.editingClipId && editorKeyFocused()) break;   // the FOCUSED editor owns Mod+3 for its own grid
          prevent(); void dispatch("grid_triplet"); break;
        case EA.CONSOLIDATE:
          if (s.editingClipId && editorKeyFocused()) break;
          if (s.selection.size === 0) break;
          prevent(); void dispatch("consolidate"); break;
        // ⇧⌘J — Crop Clip: ARRANGEMENT-context only in Live 12 (absent from the MIDI
        // editor's Edit menu), so a FOCUSED editor swallows nothing and we gate the same
        // way; with no clip selected the key is inert (DELETE/CONSOLIDATE precedent).
        case EA.CROP:
          if (s.editingClipId && editorKeyFocused()) break;
          if (s.selection.size === 0) break;
          prevent(); void dispatch("crop_clip"); break;
        // ⌘B — Bounce to New Track: a track command; inert with no track selected
        // (the engine renders offline and owns the group/return/master refusals).
        case EA.BOUNCE:
          if (s.editingClipId && editorKeyFocused()) break;
          if (!targetTrackId(s)) break;
          prevent(); void dispatch("bounce_track"); break;
        // ⌥⇧⌘F — Freeze Track: a track command (toggle — unfreezes a frozen track);
        // inert with no track selected, same gate as bounce.
        case EA.FREEZE_TRACK:
          if (s.editingClipId && editorKeyFocused()) break;
          if (!targetTrackId(s)) break;
          prevent(); void dispatch("freeze_track"); break;
        case EA.SNAP_TOGGLE:
          if (s.editingClipId && editorKeyFocused()) break;
          prevent(); void dispatch("snap_toggle"); break;
        case EA.DEACTIVATE:
          if (s.automationTrackId) break;
          if (s.editingClipId && editorKeyFocused()) break;
          if (s.selection.size === 0) break;
          prevent(); void dispatch("deactivate"); break;
        // Wave 0 (menus.json) — quantize + the selection keys are gated to the
        // arrangement while an editor is open (its own layer binds the same combos
        // for notes); the creation keys are safe anywhere.
        case EA.QUANTIZE:
          if (s.editingClipId && editorKeyFocused()) break;
          if (s.selection.size === 0) break;
          prevent(); void dispatch("quantize"); break;
        case EA.SELECT_ALL:
          if (s.automationTrackId) break;
          if (s.editingClipId && editorKeyFocused()) break;
          prevent(); void dispatch("select_all"); break;
        case EA.INVERT_SELECTION:
          if (s.automationTrackId) break;
          if (s.editingClipId && editorKeyFocused()) break;
          prevent(); void dispatch("invert_selection"); break;
        case EA.SELECT_LOOP: prevent(); void dispatch("select_loop"); break;
        case EA.INSERT_AUDIO_TRACK: prevent(); void dispatch("insert_audio_track"); break;
        case EA.INSERT_MIDI_TRACK: prevent(); void dispatch("insert_midi_track"); break;
        case EA.INSERT_MIDI_CLIP: prevent(); void dispatch("insert_midi_clip"); break;
        // Keymap-audit wave — the cross-track nudge is gated exactly like the ←/→
        // one (a FOCUSED editor owns arrows for note transpose; the arrangement
        // otherwise). Ungroup / Insert Silence / Create Fade have no editor conflict.
        case EA.NUDGE_UP:
          if (s.automationTrackId) break;
          if (s.editingClipId && editorKeyFocused()) break;
          if (s.selection.size === 0) break;
          prevent();
          void dispatch("nudge_up");
          break;
        case EA.NUDGE_DOWN:
          if (s.automationTrackId) break;
          if (s.editingClipId && editorKeyFocused()) break;
          if (s.selection.size === 0) break;
          prevent();
          void dispatch("nudge_down");
          break;
        case EA.UNGROUP: prevent(); void dispatch("ungroup"); break;
        case EA.INSERT_SILENCE: prevent(); void dispatch("insert_silence"); break;
        case EA.CREATE_FADE:
          if (s.selection.size === 0) break;
          prevent(); void dispatch("create_fade"); break;
        case EA.FELT_WRONG: prevent(); void dispatch("felt_wrong"); break;
        // REC-001 — ⇧⌘C. prevent() matters: the browser's own Copy would otherwise
        // also fire on the Mod+C half of the chord in some WebKit builds.
        case EA.CAPTURE_MIDI: prevent(); void dispatch("capture_midi"); break;
        default: break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // The Space guard. Space (play/pause) and Shift+Space (continue play) belong to the
  // transport wherever focus sits: a button, a checkbox, a radio, a <select>, a slider or
  // the page. Only a field you type words into keeps them. Without this, clicking the Grid
  // menu or "+ Audio track" and then pressing Space re-opens the menu or adds another track
  // instead of playing.
  //
  // Capture phase on window, so it runs before any element handler (one that calls
  // stopPropagation cannot hide the key) and before the browser's default action:
  // preventDefault on the keydown stops a <select> opening and a button or checkbox arming
  // its click, and the matching keyup is prevented too so no click is synthesised. The event
  // is stopped here, so the bubble-phase handler above never sees a guarded Space and the
  // transport is toggled exactly once.
  useEffect(() => {
    let swallowKeyup = false;
    const isSpace = (e: KeyboardEvent) => e.key === " " || e.code === "Space" || /^(space|spacebar)$/i.test(e.key);
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isSpace(e) || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      // The Settings recorder is waiting for the next key: Space must reach it to be bound.
      if (keyRebindRecording()) return;
      const action = resolveKey(liveKeymap(), e);
      if (action !== EA.PLAY_PAUSE && action !== EA.CONTINUE_PLAY) return;   // Space rebound away
      // WKWebView can retarget a keydown to window; the focus owner is then authoritative.
      const owner = isTextEntryElement(e.target) ? e.target : document.activeElement;
      // A text field keeps Space, except the EMPTY Moshi field (nothing to type yet).
      if (isTextEntryElement(owner) && !emptyAgentPrompt(owner)) return;
      e.preventDefault();
      e.stopPropagation();
      swallowKeyup = true;
      if (e.repeat) return;   // a held Space is one press, not a play/pause flutter
      void dispatch(action === EA.PLAY_PAUSE ? "play_pause" : "continue_play");
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (!swallowKeyup || !isSpace(e)) return;
      swallowKeyup = false;
      e.preventDefault();   // a focused button or checkbox clicks on Space keyup
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
    };
  }, []);

  useEffect(() => {
    return onEvent("mosh_menu", (raw) => {
      const p = (raw ?? {}) as { action?: ActionId; file?: string };
      if (!p.action) return;
      // The shell's own intents (New Vocal Song, Full Studio, the checklist, Settings) are
      // handled by useV3NativeMenu (v3/nativeMenu.ts); they are not runAction ids.
      if (SHELL_MENU_ACTIONS.has(p.action)) return;
      if (forwardNativeEditAction(p.action)) return;
      if (TEXT_EDIT_MENU_ACTIONS.has(p.action) && editKeysOwnedByField()) {
        textFieldEdit(p.action);
        return;
      }
      void runAction(p.action, ctx(), p.file ? { file: p.file } : {});
    });
  }, []);
}
