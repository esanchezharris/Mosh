import { useCallback, useEffect, useRef, useState } from "react";
import { useEscapeToClose } from "../hooks/useEscapeToClose";
import { useStore } from "../store";

/** The song's name at the left of the top bar (friends round 2, 2026-12-14). Click it, or
 *  press Enter on it, to rename the song: Enter or leaving the field commits through
 *  `rename_project` (the file on disk is renamed; not an undo step), Escape puts the old
 *  name back. While recording the title is not a rename field (renaming saves the song,
 *  which stops the transport and would cut the take; native refuses it too), and a blur
 *  that comes from the window losing focus (Cmd+Tab, a plugin window, a dialog) keeps the
 *  field open instead of writing a half-typed name to disk. The dropdown that used to hang off the title (New, Open, Save, Templates,
 *  Getting started, Settings) lives in the native menu bar now (src/app/MenuModel.h,
 *  v3/nativeMenu.ts); Import audio stays in the browser pane's Files tab. */
export function SongTitle({ title }: { title: string }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const inputRef = useRef<HTMLInputElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const settled = useRef(false);   // Escape or Enter already ended this edit; the blur that follows is not a commit
  const recording = useStore((st) => st.transport.recording);

  const cancel = useCallback(() => {
    settled.current = true;
    setEditing(false);
    setDraft(title);
    requestAnimationFrame(() => buttonRef.current?.focus());
  }, [title]);
  useEscapeToClose(editing, cancel);

  useEffect(() => { if (!editing) setDraft(title); }, [title, editing]);
  useEffect(() => {
    if (!editing) return;
    settled.current = false;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editing]);

  // A blur from the window losing focus left the field open; give it the caret back when
  // the window returns, so Enter, Escape or a click elsewhere ends the edit as usual.
  useEffect(() => {
    if (!editing) return;
    const back = () => { if (!settled.current) inputRef.current?.focus(); };
    window.addEventListener("focus", back);
    return () => window.removeEventListener("focus", back);
  }, [editing]);

  // Recording started while the field was open: drop the edit (nothing is renamed).
  useEffect(() => { if (recording && editing) cancel(); }, [recording, editing, cancel]);

  const commit = () => {
    if (settled.current) return;
    if (useStore.getState().transport.recording) { cancel(); return; }
    settled.current = true;
    setEditing(false);
    const name = draft.trim();
    if (!name || name === title) { setDraft(title); return; }
    // A refusal ("a song called … is already there") reaches the notice line through
    // store.exec itself, like every other failed command.
    void useStore.getState().exec("rename_project", { name });
  };

  if (editing) {
    return (
      <div className="sess-menu">
        <input ref={inputRef} className="sess-title-input" data-testid="v3-song-title-input"
          aria-label="Song name" value={draft} spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            // The window is losing focus (Cmd+Tab, a native plugin window, a dialog): keep
            // the edit open; only Enter or a click elsewhere in the page commits.
            if (!document.hasFocus()) return;
            commit();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); commit(); requestAnimationFrame(() => buttonRef.current?.focus()); }
          }} />
      </div>
    );
  }
  return (
    <div className="sess-menu">
      <button ref={buttonRef} className="sess-trig" type="button" data-testid="v3-song-title"
        title={recording ? "Stop recording to rename the song" : "Rename the song"}
        aria-label={`Song: ${title}. Rename`} aria-disabled={recording || undefined}
        onClick={() => { if (!recording) setEditing(true); }}>
        <b>{title}</b>
      </button>
    </div>
  );
}
