// Who owns the keyboard: a field you type words into keeps its keys (Space types a space),
// everything else (buttons, checkboxes, radios, selects, sliders, the page) gives Space to
// the transport. Shared by the Space guard and the native-menu Edit guard in
// hooks/useKeyboardShortcuts.ts.

/** <input> types that take typed text. Range, checkbox, radio, button, color, file are not. */
export const TEXT_INPUT_TYPES: ReadonlySet<string> =
  new Set(["", "text", "search", "email", "url", "number", "tel", "password"]);

/** True for an element the user types text into: a text-type <input>, a <textarea>, or
 *  anything contentEditable. A disabled or read-only field still counts: it is still a
 *  text field, and stealing its keys would surprise more than it helps. */
export function isTextEntryElement(el: EventTarget | null | undefined): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) return TEXT_INPUT_TYPES.has(el.type.toLowerCase());
  if (el.isContentEditable) return true;
  // jsdom does not compute isContentEditable; read the attribute too.
  const ce = el.getAttribute("contenteditable");
  return ce === "" || ce === "true" || ce === "plaintext-only";
}

/** True while a text-entry element owns focus (range sliders and checkboxes are NOT text). */
export function textEntryFocused(el: Element | null = document.activeElement): boolean {
  return isTextEntryElement(el);
}

// The Settings key-rebind recorder (settings/SettingsPanel.tsx) listens for the NEXT keydown
// in capture phase on window. The Space guard is also capture-phase on window and was added
// first, so it would win and Space could never be bound. The recorder raises this while it
// waits; the guard stands down. A count, not a boolean: each waiting recorder holds one.
let rebindRecorders = 0;
export function beginKeyRebindRecording(): void { rebindRecorders += 1; }
export function endKeyRebindRecording(): void { rebindRecorders = Math.max(0, rebindRecorders - 1); }
export function keyRebindRecording(): boolean { return rebindRecorders > 0; }
