import { clampPxPerSec } from "../zoomRange";

// Two-finger zoom on the timeline (friends round 3). Three inputs, one set of maths:
//  - the packaged app is a WKWebView: a trackpad pinch arrives as WebKit GestureEvents
//    (gesturestart / gesturechange with a CUMULATIVE `scale` / gestureend), never as a wheel;
//  - Chromium (the dev lane, the e2e suite) sends the same pinch as ctrlKey wheel events;
//  - ⌘ + scroll, for a mouse.
// A plain two-finger swipe is none of these and is left to the browser's own scrolling.
//
// The listeners are native and non-passive: React's onWheel cannot preventDefault, and
// without it Chromium zooms the whole page.

/** A zoom in progress. The anchor (the time under the pointer, and how far from the lane's
 *  left edge it sits) is taken ONCE, when the gesture starts: every step places the view from
 *  it, so rounding in the browser's scrollLeft never adds up over a long pinch. */
export interface ZoomSession {
  /** The session second that must stay put. */
  anchorSec: number;
  /** Its distance from the visible lane's left edge, px. */
  anchorX: number;
  /** The zoom this session has reached, px per second (always inside the zoom range). */
  px: number;
}

/** Start a zoom at a pointer. Left of the lane (over the sticky headers) it anchors at the
 *  lane's visible left edge. `clientX` and `laneLeft` are window px; `scrollLeft` and
 *  `pxPerSec` are the page's own (CSS) px, which the "UI scale" setting draws `scale` window
 *  px wide. A session is in CSS px throughout. */
export function beginZoom(p: { clientX: number; laneLeft: number; scrollLeft: number; pxPerSec: number; scale?: number }): ZoomSession {
  const anchorX = Math.max(0, p.clientX - p.laneLeft) / (p.scale ?? 1);
  return { anchorX, anchorSec: (Math.max(0, p.scrollLeft) + anchorX) / p.pxPerSec, px: p.pxPerSec };
}

/** One step. The zoom is clamped as it goes, so turning round after running into an end
 *  answers at once instead of first unwinding the overshoot. A nonsense factor changes nothing. */
export function zoomBy(s: ZoomSession, factor: number): ZoomSession {
  if (!Number.isFinite(factor) || factor <= 0 || factor === 1) return s;
  const px = clampPxPerSec(s.px * factor);
  return px === s.px ? s : { ...s, px };
}

/** The scroll that keeps the anchor under the pointer at the session's zoom. Never negative,
 *  never past the end of the content (`lanePx` wide, `viewportPx` of it visible). */
export function zoomScrollLeft(s: ZoomSession, lanePx: number, viewportPx: number): number {
  const max = Math.max(0, lanePx - viewportPx);
  return Math.min(max, Math.max(0, s.anchorSec * s.px - s.anchorX));
}

/** Pixels per wheel line / page, for a mouse that reports those (WheelEvent.deltaMode 1 / 2). */
const LINE_PX = 16;
const PAGE_PX = 400;
/** The most one wheel event may zoom, as |ln factor|: a mouse notch with ctrl held is 100+
 *  px where a pinch step is a few, and must not jump the view. */
const MAX_WHEEL_STEP = 0.35;

/** What one wheel event multiplies the zoom by. A Chromium pinch encodes its scale as
 *  deltaY = -100 ln(scale), so ctrl undoes exactly that; ⌘ + scroll is gentler. Up is in. */
export function wheelZoomFactor(e: { deltaY: number; deltaMode: number; ctrlKey: boolean }, sensitivity = 1): number {
  const dy = e.deltaY * (e.deltaMode === 1 ? LINE_PX : e.deltaMode === 2 ? PAGE_PX : 1);
  const step = -dy * (e.ctrlKey ? 0.01 : 0.0025) * sensitivity;
  if (!Number.isFinite(step)) return 1;
  return Math.exp(Math.max(-MAX_WHEEL_STEP, Math.min(MAX_WHEEL_STEP, step)));
}

/** WebKit's GestureEvent, as far as it is used here (not in lib.dom). `scale` is cumulative
 *  from gesturestart, where it is 1. */
interface GestureLike extends Event { scale: number; clientX: number }

export interface ZoomIO {
  pxPerSec: () => number;
  /** Where the lanes are: lane second 0's client x at scroll 0, the scroll, and how many
   *  window px one CSS px is drawn (1 when not given). Reads layout, so it is asked once per
   *  gesture. */
  view: () => { laneLeft: number; scrollLeft: number; scale?: number };
  /** Draw this zoom. At most once per animation frame. */
  apply: (session: ZoomSession) => void;
  sensitivity?: () => number;
  now?: () => number;
  /** Schedules one frame; returns its canceller. */
  frame: (cb: () => void) => () => void;
}

/** Wheel events closer together than this are one movement. A swipe's inertia runs on for a
 *  second after the fingers left: ⌘ pressed during it (⌘Z, ⌘S) must not start zooming, and ⌘
 *  let go during a ⌘-scroll's inertia must not start scrolling. */
export const WHEEL_STREAM_MS = 150;
/** A wheel zoom keeps its anchor across pauses shorter than this, while the pointer rests. */
const WHEEL_SESSION_MS = 250;
/** A stray plain wheel event within this of a pinch step belongs to the pinch. */
const GESTURE_WHEEL_MS = 100;
/** A pinch that has said nothing for this long when a wheel event comes is over, whether or
 *  not its gestureend arrived. (If it was only resting, its next change starts afresh.) */
export const GESTURE_STALE_MS = 400;

/** Listen for the zoom gestures on `targets` (the ruler row and the lanes). Returns the
 *  detacher. While a pointer button is down there (a clip, trim or playhead drag) the zoom
 *  stands still: those drags measure from where they were pressed, at the zoom of the press. */
export function attachTimelineZoom(targets: readonly HTMLElement[], io: ZoomIO): () => void {
  const now = io.now ?? (() => performance.now());
  const active = { passive: false } as const;
  let session: ZoomSession | null = null;
  let cancelFrame: (() => void) | null = null;
  let held = false;
  // Wheel: the running movement's kind, and the resting pointer its session was anchored at.
  let stream: "scroll" | "ctrl" | "meta" | null = null;
  let wheelAt = -Infinity;
  let wheelX = 0;
  // Gesture: the last cumulative scale, null between pinches.
  let scale: number | null = null;
  let gestureAt = -Infinity;
  // WebKit sends a whole pinch to the node it started on, also after that node has left the
  // page (a bar number the zoom thinned out, a redrawn clip), from where nothing bubbles to
  // `targets` any more. So for the length of a pinch that node is listened to itself.
  let origin: EventTarget | null = null;
  let handled: Event | null = null;

  const begin = (clientX: number) => beginZoom({ clientX, pxPerSec: io.pxPerSec(), ...io.view() });
  const step = (clientX: number, factor: number) => {
    // Something else zoomed (⌘+, a button) since the last frame: take the view as it is now.
    if (!session || (!cancelFrame && io.pxPerSec() !== session.px)) session = begin(clientX);
    session = zoomBy(session, factor);
    if (cancelFrame || session.px === io.pxPerSec()) return;
    cancelFrame = io.frame(() => {
      cancelFrame = null;
      if (held) { session = null; return; }
      if (session && session.px !== io.pxPerSec()) io.apply(session);
    });
  };

  const onWheel = (e: WheelEvent) => {
    const t = now();
    if (scale !== null && t - gestureAt > GESTURE_STALE_MS) {
      scale = null;
      if (!cancelFrame) session = null;
    }
    const sinceWheel = t - wheelAt;
    wheelAt = t;
    const asked = e.ctrlKey ? "ctrl" : e.metaKey ? "meta" : "scroll";
    // ctrl marks a pinch, which has no inertia: it always means what it says.
    const kind = asked !== "ctrl" && sinceWheel < WHEEL_STREAM_MS && stream !== null && stream !== "ctrl" ? stream : asked;
    stream = kind;
    if (kind === "scroll") {
      if (scale !== null && t - gestureAt < GESTURE_WHEEL_MS) { e.preventDefault(); return; }
      if (scale === null && !cancelFrame) session = null;
      return;                                     // the browser scrolls, exactly as before
    }
    e.preventDefault();
    if (asked === "scroll" || held) return;       // a ⌘-scroll's inertia after ⌘ was let go
    if (scale === null && !cancelFrame && (sinceWheel > WHEEL_SESSION_MS || Math.abs(e.clientX - wheelX) > 2)) session = null;
    if (!session) wheelX = e.clientX;
    step(e.clientX, wheelZoomFactor(e, io.sensitivity?.() ?? 1));
  };
  const follow = (node: EventTarget | null) => {
    origin?.removeEventListener("gesturechange", onGestureChange);
    origin?.removeEventListener("gestureend", onGestureEnd);
    origin = node;
    node?.addEventListener("gesturechange", onGestureChange, active);
    node?.addEventListener("gestureend", onGestureEnd, active);
  };
  const release = () => { scale = null; follow(null); };
  const onGestureStart = (ev: Event) => {
    const e = ev as GestureLike;
    e.preventDefault();
    gestureAt = now();
    scale = e.scale > 0 ? e.scale : 1;
    session = held ? null : begin(e.clientX);
    follow(targets.includes(e.target as HTMLElement) ? null : e.target);
  };
  const onGestureChange = (ev: Event) => {
    if (ev === handled) return;                   // the node heard it first, now it bubbled here
    handled = ev;
    const e = ev as GestureLike;
    e.preventDefault();
    gestureAt = now();
    if (!(e.scale > 0)) return;
    const last = scale ?? e.scale;                // given up as over while it only rested
    scale = e.scale;
    if (!held) step(e.clientX, e.scale / last);
  };
  const onGestureEnd = (ev: Event) => {
    if (ev === handled) return;
    onGestureChange(ev);
    release();             // the session stays for the frame still to come; the next pinch starts its own
    wheelAt = -Infinity;
  };
  const onDown = (e: Event) => { if ((e as PointerEvent).button === 0) held = true; };
  const onRelease = (e: Event) => { if (e.type !== "blur" || e.target === window) held = false; };
  // A scrollbar press need not send its pointerup: the next move without a button settles it.
  const onMove = (e: Event) => { if (held && (e as PointerEvent).buttons === 0) held = false; };

  for (const el of targets) {
    el.addEventListener("wheel", onWheel, active);
    el.addEventListener("gesturestart", onGestureStart, active);
    el.addEventListener("gesturechange", onGestureChange, active);
    el.addEventListener("gestureend", onGestureEnd, active);
    el.addEventListener("pointerdown", onDown, true);
  }
  for (const type of ["pointerup", "pointercancel", "blur"]) window.addEventListener(type, onRelease, true);
  window.addEventListener("pointermove", onMove, true);
  return () => {
    cancelFrame?.();
    cancelFrame = null;
    release();
    for (const el of targets) {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", onGestureStart);
      el.removeEventListener("gesturechange", onGestureChange);
      el.removeEventListener("gestureend", onGestureEnd);
      el.removeEventListener("pointerdown", onDown, true);
    }
    for (const type of ["pointerup", "pointercancel", "blur"]) window.removeEventListener(type, onRelease, true);
    window.removeEventListener("pointermove", onMove, true);
  };
}
