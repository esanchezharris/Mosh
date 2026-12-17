import { useEffect, useState, type RefObject } from "react";
import { pushEscapeHandler } from "../hooks/escapeStack";
import { liveFeel } from "../interaction/config";
import { passedDragThreshold } from "../interaction/feel";
import { isMacCtrlClick } from "../platform";
import { useStore } from "../store";
import { boxBetween, edgeScroll, sameIds, touches, type Box, type Pt } from "./boxGeometry";

/** What a press belongs to instead of the box: a clip's own drag, and the headers. */
const NOT_EMPTY = '[data-testid="v3-clip"], .hd, .master-row, button, input, select, a';

interface Drag {
  pointerId: number;
  /** The press and the pointer, in client px. */
  from: Pt; at: Pt;
  /** The press in the rows' own px, fixed once the drag starts. */
  anchor: Pt; bounds: Box;
  engaged: boolean;
  /** A move has come since the press. A press on a scrollbar sends none. */
  moved: boolean;
  /** Shift or ⌘ held at the press: add to what was selected. */
  additive: boolean;
  /** The selection at the press, for adding to and for Escape. */
  before: ReadonlySet<string>;
  epoch: number;
}

/** Press on empty timeline and drag: a box that selects every clip it touches (owner,
 *  2026-12-16). Selection is view state, so this sends no command; the playhead and the
 *  selected track stay where they were, unlike a click on the same spot. A clip on a track
 *  another person holds is left out, as it is for a click. Escape puts the selection back.
 *
 *  Drawn inside `.rows`, the scroller's content, so the box scrolls with the clips. */
export function SelectionBox({ scrollerRef, frame }: {
  scrollerRef: RefObject<HTMLDivElement | null>;
  frame: (cb: () => void) => () => void;
}) {
  const [box, setBox] = useState<Box | null>(null);
  useEffect(() => {
    const scroller = scrollerRef.current;
    const rows = scroller?.querySelector<HTMLElement>(".rows");
    if (!scroller || !rows) return;
    let drag: Drag | null = null;
    let disposeEscape: (() => void) | null = null;
    let cancelFrame: (() => void) | null = null;
    let lostUp: ReturnType<typeof setTimeout> | null = null;
    // The click the browser sends after a drag would seek and clear the selection.
    let swallowClick = false;

    // Client px to the rows' px. The "UI scale" setting zooms the page, so one is not the other.
    const toRows = () => {
      const r = rows.getBoundingClientRect();
      const k = rows.offsetWidth > 0 && r.width > 0 ? r.width / rows.offsetWidth : 1;
      return { x: (v: number) => (v - r.left) / k, y: (v: number) => (v - r.top) / k, k };
    };

    const update = () => {
      const d = drag;
      if (!d?.engaged) return;
      if (useStore.getState().projectEpoch !== d.epoch) { end(); return; }
      const to = toRows();
      const next = boxBetween(d.anchor, { x: to.x(d.at.x), y: to.y(d.at.y) }, d.bounds);
      const ids = new Set(d.additive ? d.before : []);
      for (const el of rows.querySelectorAll<HTMLElement>('.trk:not([data-locked-by]) [data-testid="v3-clip"]')) {
        const r = el.getBoundingClientRect();
        if (el.dataset.clipId && touches(next, { left: to.x(r.left), right: to.x(r.right), top: to.y(r.top), bottom: to.y(r.bottom) }))
          ids.add(el.dataset.clipId);
      }
      setBox(next);
      if (!sameIds(ids, useStore.getState().selection)) useStore.setState({ selection: ids });
    };

    const end = () => {
      drag = null;
      disposeEscape?.(); disposeEscape = null;
      cancelFrame?.(); cancelFrame = null;
      if (lostUp !== null) clearTimeout(lostUp); lostUp = null;
      setBox(null);
    };
    const cancel = () => {
      const d = drag;
      end();
      if (d?.engaged && useStore.getState().projectEpoch === d.epoch) useStore.setState({ selection: new Set(d.before) });
    };

    // Past an edge of the view the timeline scrolls; its scroll event then updates the box.
    const scrollTick = () => {
      if (!drag?.engaged) return;
      const view = scroller.getBoundingClientRect();
      const header = rows.querySelector(".hd")?.getBoundingClientRect();
      scroller.scrollLeft += edgeScroll(drag.at.x, header?.right ?? view.left, view.right);
      scroller.scrollTop += edgeScroll(drag.at.y, view.top, view.bottom);
      cancelFrame = frame(scrollTick);
    };

    const onAnyDown = (e: PointerEvent) => {
      // The same pointer down again: the last press is over, though its pointer-up never came.
      if (drag && e.pointerId === drag.pointerId) finish();
      swallowClick = false;
    };
    const onClick = (e: MouseEvent) => {
      if (!swallowClick || e.detail === 0) return;   // detail 0: a key press on a button
      swallowClick = false;
      e.stopPropagation(); e.preventDefault();
    };
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || e.pointerType === "touch" || drag || isMacCtrlClick(e)) return;
      if (!(e.target instanceof Element) || e.target.closest(NOT_EMPTY)) return;
      const st = useStore.getState();
      const at = { x: e.clientX, y: e.clientY };
      drag = {
        pointerId: e.pointerId, from: at, at, anchor: at, bounds: { left: 0, top: 0, right: 0, bottom: 0 }, engaged: false, moved: false,
        additive: e.shiftKey || e.metaKey || e.ctrlKey, before: new Set(st.selection), epoch: st.projectEpoch,
      };
      const to = toRows();
      const view = scroller.getBoundingClientRect();
      drag.anchor = { x: to.x(at.x), y: to.y(at.y) };
      // The scroller's whole content: the box never makes it any bigger.
      drag.bounds = {
        left: 0, right: rows.offsetWidth, top: 0,
        bottom: Math.max(rows.offsetHeight, to.y(view.top) - scroller.scrollTop + scroller.scrollHeight),
      };
    };
    const advance = (e: PointerEvent) => {
      if (!drag) return;
      drag.at = { x: e.clientX, y: e.clientY };
      if (!drag.engaged) {
        if (!passedDragThreshold(drag.at.x - drag.from.x, drag.at.y - drag.from.y, liveFeel().dragThreshold)) return;
        drag.engaged = true;
        swallowClick = true;
        disposeEscape = pushEscapeHandler(cancel);
        cancelFrame = frame(scrollTick);
      }
      update();
    };
    const finish = () => {
      const engaged = !!drag?.engaged;
      end();
      // Through the store's own action once, so a multiplayer session learns of it.
      if (engaged) useStore.getState().select([...useStore.getState().selection]);
    };
    const onMove = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.pointerId) return;
      drag.moved = true;
      // No button down: let go somewhere we were not told about, or (WebKit reports the button
      // as it is NOW, not as it was at the move) a drag that waited behind a busy app, whose
      // pointer-up is next in line. Give that one a moment; it knows where the drag ended.
      if (e.buttons === 0) { lostUp ??= setTimeout(finish, 100); return; }
      advance(e);
    };
    const onUp = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.pointerId) return;
      if (drag.moved) advance(e);
      finish();
    };
    const onCancel = (e: PointerEvent) => { if (drag && e.pointerId === drag.pointerId) cancel(); };
    // A menu opened by any other route while the button is down: no box starts.
    const onMenu = () => { if (drag && !drag.engaged) end(); };

    window.addEventListener("pointerdown", onAnyDown, true);
    window.addEventListener("click", onClick, true);
    window.addEventListener("contextmenu", onMenu, true);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    scroller.addEventListener("pointerdown", onDown);
    scroller.addEventListener("scroll", update);
    return () => {
      cancel();
      window.removeEventListener("pointerdown", onAnyDown, true);
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("contextmenu", onMenu, true);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      scroller.removeEventListener("pointerdown", onDown);
      scroller.removeEventListener("scroll", update);
    };
  }, [scrollerRef, frame]);
  if (!box) return null;
  return <div className="select-box" data-testid="v3-select-box" aria-hidden="true"
    style={{ left: box.left, top: box.top, width: box.right - box.left, height: box.bottom - box.top }} />;
}
