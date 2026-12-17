import { useEffect, useMemo, useRef } from "react";
import { useStore } from "../store";
import { NOTE_LEAVES_MS, msLeft, useNoteCountdown, useSelfDismissingNote, type Countdown } from "./noteCountdown";

/** The ring around the ×, draining as the note's time runs out. Drawn from the clock itself
 *  (noteCountdown.ts): every start, stop and restart is a new `run`, placed at the time that
 *  is really left, so the ring and the removal cannot drift apart. */
function LeavingRing({ count }: { count: Countdown }) {
  // Once per run: after that the animation itself moves it on.
  const elapsed = useMemo(() => NOTE_LEAVES_MS - msLeft(count), [count.run]);
  return (
    <svg key={count.run} className="v3-notice-ring" data-testid="v3-notice-ring" data-paused={count.since === null ? "1" : undefined}
      viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r="9" pathLength={1} style={{
        animationDuration: `${NOTE_LEAVES_MS}ms`, animationDelay: `${-elapsed}ms`,
        animationPlayState: count.since === null ? "paused" : "running",
      }} />
    </svg>
  );
}

/** The workspace's one notice line (lastError): a styled bar that wraps inside the window,
 *  with a dismiss. The speaker guard's and the HEAR switch's notes are information (role
 *  "status", a calm tint); anything else is an error (role "alert"). "Headphones are back"
 *  needs nothing from the singer, so it leaves on its own after a few seconds; the pointer on
 *  the notice, or the keyboard on its ×, holds it. So does a pressed pointer anywhere: the
 *  line takes room, so its leaving moves every track row up, and a clip being dragged
 *  sideways would land on the row that slid under it. Everything else stays until dismissed. */
export function WorkspaceNotice({ text, guard }: { text: string; guard: boolean }) {
  useSelfDismissingNote("workspace", text, (gone) => {
    if (useStore.getState().lastError === gone) useStore.getState().setLastError(null);
  });
  const count = useNoteCountdown((s) => s.counts.workspace);
  const on = useRef({ pointer: false, focus: false, pressed: false });
  const hold = (part: Partial<typeof on.current>) => {
    Object.assign(on.current, part);
    useNoteCountdown.getState().hold("workspace", on.current.pointer || on.current.focus || on.current.pressed);
  };
  useEffect(() => {
    // `buttons` on every pointer event, so a press from before the notice came up counts, and
    // a release that was never reported (a native menu, another app) is found by the next move.
    const onPointer = (e: PointerEvent) => hold({ pressed: e.type !== "pointercancel" && e.buttons !== 0 });
    const types = ["pointerdown", "pointermove", "pointerup", "pointercancel"] as const;
    for (const type of types) window.addEventListener(type, onPointer, true);
    return () => { for (const type of types) window.removeEventListener(type, onPointer, true); };
  }, []);
  // Dismissed under the pointer: no leave event comes, and the next notice must not start held.
  useEffect(() => () => useNoteCountdown.getState().hold("workspace", false), []);
  return (
    <div className="v3-notice" data-testid="v3-notice" data-kind={guard ? "info" : "error"} role={guard ? "status" : "alert"}
      onMouseEnter={() => hold({ pointer: true })} onMouseLeave={() => hold({ pointer: false })}>
      <span className="v3-notice-text">{text}</span>
      <button type="button" className="v3-notice-x" data-testid="v3-notice-dismiss" aria-label="Dismiss"
        onFocus={() => hold({ focus: true })} onBlur={() => hold({ focus: false })}
        onClick={() => useStore.getState().setLastError(null)}>
        {count && count.text === text && <LeavingRing count={count} />}×</button>
    </div>
  );
}
