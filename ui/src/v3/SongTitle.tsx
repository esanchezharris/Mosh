import { useCallback, useEffect, useRef, useState } from "react";
import { useEscapeToClose } from "../hooks/useEscapeToClose";
import { useStore } from "../store";

/** The song's name at the left of the top bar (friends round 2, 2026-12-14). Click it, or
 *  press Enter on it, to rename the song: Enter or leaving the field commits through
 *  `rename_project` (the file on disk is renamed; not an undo step), Escape puts the old
 *  name back. The dropdown that used to hang off the title (New, Open, Save, Templates,
 *  Getting started, Settings) lives in the native menu bar now (src/app/MenuModel.h,
 *  v3/nativeMenu.ts); Import audio stays in the browser pane's Files tab. */
export function SongTitle({ title }: { title: string }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const inputRef = useRef<HTMLInputElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const settled = useRef(false);   // Escape or Enter already ended this edit; the blur that follows is not a commit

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

  const commit = () => {
    if (settled.current) return;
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
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); commit(); requestAnimationFrame(() => buttonRef.current?.focus()); }
          }} />
      </div>
    );
  }
  return (
    <div className="sess-menu">
      <button ref={buttonRef} className="sess-trig" type="button" data-testid="v3-song-title"
        title="Rename the song" aria-label={`Song: ${title}. Rename`}
        onClick={() => setEditing(true)}>
        <b>{title}</b>
      </button>
    </div>
  );
}
