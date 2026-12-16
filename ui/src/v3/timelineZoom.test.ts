import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_PX_PER_SEC, MIN_PX_PER_SEC } from "../zoomRange";
import { GESTURE_STALE_MS, attachTimelineZoom, beginZoom, wheelZoomFactor, zoomBy, zoomScrollLeft, type ZoomSession } from "./timelineZoom";

// Friends round 3: two fingers zoom the timeline, and the time under the pointer stays there.

/** The second drawn at a client x for a zoom and a scroll. */
const secAt = (clientX: number, laneLeft: number, scrollLeft: number, px: number) => (scrollLeft + clientX - laneLeft) / px;
const WIDE = 1e9;

describe("the zoom maths", () => {
  it("keeps the second under the pointer, in and out", () => {
    const start = beginZoom({ clientX: 700, laneLeft: 200, scrollLeft: 1500, pxPerSec: 80 });
    expect(start.anchorSec).toBe(25);
    for (const factor of [1.3, 0.6]) {
      const s = zoomBy(start, factor);
      expect(s.px).toBeCloseTo(80 * factor, 9);
      expect(secAt(700, 200, zoomScrollLeft(s, WIDE, 1000), s.px)).toBeCloseTo(25, 9);
    }
  });

  it("does not drift over a long pinch, even in a browser that rounds scrollLeft to whole pixels", () => {
    let s = beginZoom({ clientX: 731, laneLeft: 163, scrollLeft: 4321, pxPerSec: 80 });
    const sec = s.anchorSec;
    let scroll = 0;
    for (let i = 0; i < 600; i++) {
      s = zoomBy(s, i % 100 < 50 ? 1.013 : 1 / 1.013);
      scroll = Math.round(zoomScrollLeft(s, WIDE, 1000));
    }
    expect(Math.abs(secAt(731, 163, scroll, s.px) - sec) * s.px).toBeLessThanOrEqual(0.51);   // px
  });

  it("anchors at the lane's left edge when the pointer is over the track headers", () => {
    const s = zoomBy(beginZoom({ clientX: 40, laneLeft: 200, scrollLeft: 800, pxPerSec: 80 }), 2);
    expect(s.anchorX).toBe(0);
    expect(zoomScrollLeft(s, WIDE, 1000)).toBe(1600);   // second 10 is still the first one shown
  });

  it("stops at the ends of the range without moving the view, and turns round at once", () => {
    const at = (pxPerSec: number) => beginZoom({ clientX: 500, laneLeft: 200, scrollLeft: 900, pxPerSec });
    const top = zoomBy(at(MAX_PX_PER_SEC), 1.5);
    expect(top.px).toBe(MAX_PX_PER_SEC);
    expect(zoomScrollLeft(top, WIDE, 1000)).toBe(900);
    const bottom = zoomBy(at(MIN_PX_PER_SEC), 0.5);
    expect(bottom.px).toBe(MIN_PX_PER_SEC);
    expect(zoomScrollLeft(bottom, WIDE, 1000)).toBeCloseTo(900, 9);
    expect(zoomBy(zoomBy(at(300), 5), 0.5).px).toBe(MAX_PX_PER_SEC / 2);   // no overshoot to unwind
  });

  it("never asks for a scroll outside the content", () => {
    const s = zoomBy(beginZoom({ clientX: 900, laneLeft: 200, scrollLeft: 0, pxPerSec: 80 }), 0.5);
    expect(zoomScrollLeft(s, WIDE, 1000)).toBe(0);                     // would be -350
    const end = beginZoom({ clientX: 200, laneLeft: 200, scrollLeft: 3000, pxPerSec: 80 });
    expect(zoomScrollLeft(end, 2500, 1000)).toBe(1500);
    expect(zoomScrollLeft(end, 1000, 1000)).toBe(0);                   // content no wider than the view
  });

  it("counts the pointer in the page's own px when the UI is scaled", () => {
    // UI scale 1.25: the pointer is 1000 window px right of the lane, which is 800 CSS px.
    const s = beginZoom({ clientX: 1250, laneLeft: 250, scrollLeft: 1600, pxPerSec: 80, scale: 1.25 });
    expect(s.anchorX).toBe(800);
    expect(s.anchorSec).toBe(30);
    const z = zoomBy(s, 3);
    expect(zoomScrollLeft(z, WIDE, 1000)).toBe(30 * 240 - 800);
  });

  it("ignores a factor that is not one", () => {
    const s = beginZoom({ clientX: 1, laneLeft: 0, scrollLeft: 0, pxPerSec: 80 });
    for (const bad of [0, -1, NaN, Infinity]) expect(zoomBy(s, bad)).toBe(s);
  });

  it("reads a wheel: up is in, ctrl undoes Chromium's pinch encoding, lines and pages count, one event is bounded", () => {
    const f = (deltaY: number, ctrlKey = true, deltaMode = 0, sens = 1) => wheelZoomFactor({ deltaY, ctrlKey, deltaMode }, sens);
    expect(f(-100 * Math.log(1.1))).toBeCloseTo(1.1, 9);
    expect(f(10)).toBeCloseTo(1 / f(-10), 12);
    expect(f(-1, true, 1)).toBeCloseTo(f(-16), 12);
    expect(f(-40, false)).toBeCloseTo(Math.exp(0.1), 12);
    expect(f(-40, false, 0, 2)).toBeCloseTo(Math.exp(0.2), 12);
    expect(f(-1, false, 2)).toBeGreaterThan(f(-1, false, 1));
    expect(f(-5000)).toBeCloseTo(Math.exp(0.35), 12);
    expect(f(5000)).toBeCloseTo(Math.exp(-0.35), 12);
    expect(f(NaN)).toBe(1);
  });
});

describe("the gestures", () => {
  let el: HTMLDivElement;
  let px: number, scrollLeft: number, clock: number;
  let frames: (() => void)[];
  let applied: ZoomSession[];
  let detach: () => void;
  const LANE = 200;

  beforeEach(() => {
    el = document.createElement("div"); document.body.appendChild(el);
    px = 80; scrollLeft = 1000; clock = 10_000; frames = []; applied = [];
    detach = attachTimelineZoom([el], {
      pxPerSec: () => px,
      view: () => ({ laneLeft: LANE, scrollLeft }),
      apply: (s) => { applied.push(s); px = s.px; scrollLeft = zoomScrollLeft(s, WIDE, 1000); },
      now: () => clock,
      frame: (cb) => { frames.push(cb); return () => { frames = frames.filter((f) => f !== cb); }; },
    });
  });
  afterEach(() => { detach(); el.remove(); });

  const flush = () => { const run = frames; frames = []; run.forEach((f) => f()); };
  const later = (ms: number) => { clock += ms; };
  const wheel = (init: WheelEventInit) => {
    // jsdom's WheelEvent takes the whole init, modifiers included.
    const e = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init });
    el.dispatchEvent(e);
    return e;
  };
  const gesture = (type: string, scale: number, clientX = 700) => {
    const e = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { scale, clientX });
    el.dispatchEvent(e);
    return e;
  };
  const press = (button = 0) => el.dispatchEvent(Object.assign(new Event("pointerdown", { bubbles: true }), { button }));

  it("a WebKit pinch follows its cumulative scale from where it began, one zoom per frame", () => {
    const sec = secAt(700, LANE, scrollLeft, px);
    expect(gesture("gesturestart", 1).defaultPrevented).toBe(true);
    gesture("gesturechange", 1.1);
    gesture("gesturechange", 1.25);
    expect(gesture("gesturechange", 1.5).defaultPrevented).toBe(true);
    expect(applied).toHaveLength(0);
    expect(frames).toHaveLength(1);
    flush();
    expect(applied).toHaveLength(1);
    expect(px).toBeCloseTo(120, 9);
    expect(secAt(700, LANE, scrollLeft, px)).toBeCloseTo(sec, 9);
    gesture("gesturechange", 0.75);
    expect(gesture("gestureend", 0.75).defaultPrevented).toBe(true);
    flush();
    expect(px).toBeCloseTo(60, 9);
    expect(secAt(700, LANE, scrollLeft, px)).toBeCloseTo(sec, 9);
    // The next pinch is its own: its scale starts at 1 again, at its own pointer.
    const next = secAt(300, LANE, scrollLeft, px);
    gesture("gesturestart", 1, 300); gesture("gesturechange", 2, 300); flush();
    expect(px).toBeCloseTo(120, 9);
    expect(secAt(300, LANE, scrollLeft, px)).toBeCloseTo(next, 9);
  });

  it("goes on when the thing the pinch started on leaves the page, and ends when it ends", () => {
    const mark = document.createElement("span");
    el.appendChild(mark);
    const fire = (type: string, scale: number) => {
      const e = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { scale, clientX: 700 });
      mark.dispatchEvent(e);                             // WebKit keeps sending to the first node
      return e.defaultPrevented;
    };
    const sec = secAt(700, LANE, scrollLeft, px);
    fire("gesturestart", 1);
    fire("gesturechange", 1.5); flush();
    expect(px).toBeCloseTo(120, 9);                      // once, though two listeners heard it
    mark.remove();
    expect(fire("gesturechange", 2)).toBe(true); flush();
    expect(px).toBeCloseTo(160, 9);
    expect(secAt(700, LANE, scrollLeft, px)).toBeCloseTo(sec, 9);
    expect(fire("gestureend", 2)).toBe(true); flush();
    // Over: the node is let go of, and ⌘ + scroll somewhere else zooms there.
    expect(fire("gesturechange", 4)).toBe(false); flush();
    expect(px).toBeCloseTo(160, 9);
    later(50); scrollLeft = 9000;
    const there = secAt(700, LANE, scrollLeft, px);
    wheel({ deltaY: -20, metaKey: true, clientX: 700 }); flush();
    expect(px).toBeGreaterThan(165);
    expect(secAt(700, LANE, scrollLeft, px)).toBeCloseTo(there, 9);
  });

  it("a pinch whose end never arrived is over by the next ⌘ + scroll; one that only rested does not jump", () => {
    gesture("gesturestart", 1); gesture("gesturechange", 1.5); flush();
    later(GESTURE_STALE_MS + 1);
    scrollLeft = 9000;                                   // scrolled elsewhere since
    const there = secAt(700, LANE, scrollLeft, px);
    wheel({ deltaY: -20, metaKey: true, clientX: 700 }); flush();
    expect(px).toBeGreaterThan(120);
    expect(secAt(700, LANE, scrollLeft, px)).toBeCloseTo(there, 9);
    // It was resting after all: its next change counts from where it rested.
    const from = px;
    later(500);
    gesture("gesturechange", 1.5); flush();
    expect(px).toBeCloseTo(from, 9);
    gesture("gesturechange", 1.65); flush();
    expect(px).toBeCloseTo(from * 1.1, 9);
    expect(secAt(700, LANE, scrollLeft, px)).toBeCloseTo(there, 9);
  });

  it("a pinch against the end of the range draws nothing", () => {
    px = MAX_PX_PER_SEC;
    gesture("gesturestart", 1); gesture("gesturechange", 1.4); gesture("gesturechange", 2);
    flush();
    expect(applied).toHaveLength(0);
    expect(scrollLeft).toBe(1000);
    gesture("gesturechange", 1); flush();                // back to half of the overshoot: zooms out at once
    expect(px).toBeCloseTo(MAX_PX_PER_SEC / 2, 9);
  });

  it("ctrl + wheel (Chromium's pinch) and ⌘ + scroll zoom at the pointer and are ours alone", () => {
    for (const mod of [{ ctrlKey: true }, { metaKey: true }]) {
      later(1000);
      const sec = secAt(900, LANE, scrollLeft, px), from = px;
      for (let i = 0; i < 8; i++) { later(16); expect(wheel({ ...mod, deltaY: -8, clientX: 900 }).defaultPrevented).toBe(true); flush(); }
      expect(px).toBeGreaterThan(from);
      expect(secAt(900, LANE, scrollLeft, px)).toBeCloseTo(sec, 9);
    }
  });

  it("a plain swipe is the browser's: not prevented, no zoom", () => {
    expect(wheel({ deltaY: 30, deltaX: 12, clientX: 700 }).defaultPrevented).toBe(false);
    later(16);
    expect(wheel({ deltaY: 30, clientX: 700 }).defaultPrevented).toBe(false);
    expect(frames).toHaveLength(0);
  });

  it("⌘ pressed during a swipe's inertia keeps scrolling; let go during a ⌘-scroll's, nothing scrolls", () => {
    wheel({ deltaY: 30, clientX: 700 });
    later(16);
    expect(wheel({ deltaY: 25, metaKey: true, clientX: 700 }).defaultPrevented).toBe(false);
    expect(frames).toHaveLength(0);
    later(400);
    expect(wheel({ deltaY: -25, metaKey: true, clientX: 700 }).defaultPrevented).toBe(true);
    flush();
    const at = px;
    later(16);
    expect(wheel({ deltaY: -20, clientX: 700 }).defaultPrevented).toBe(true);
    flush();
    expect(px).toBe(at);
    later(400);
    expect(wheel({ deltaY: -20, clientX: 700 }).defaultPrevented).toBe(false);
    // A pinch has no inertia: a swipe right after it scrolls.
    later(400);
    wheel({ deltaY: -5, ctrlKey: true, clientX: 700 }); flush(); later(16);
    expect(wheel({ deltaY: 20, clientX: 700 }).defaultPrevented).toBe(false);
  });

  it("stands still while a drag is in progress, and works again after it", () => {
    press();
    gesture("gesturestart", 1); gesture("gesturechange", 1.5);
    expect(wheel({ deltaY: -20, ctrlKey: true, clientX: 700 }).defaultPrevented).toBe(true);
    flush();
    expect(applied).toHaveLength(0);
    window.dispatchEvent(new Event("pointerup"));
    gesture("gesturechange", 3); flush();                // only what came after the drag counts
    expect(px).toBeCloseTo(160, 9);
    gesture("gestureend", 3);
    press(2);                                            // a right press is no drag
    gesture("gesturestart", 1); gesture("gesturechange", 0.5); flush();
    expect(px).toBeCloseTo(80, 9);
  });

  it("takes the view as it is when something else zoomed in between", () => {
    gesture("gesturestart", 1); gesture("gesturechange", 1.5); flush();
    px = 100; scrollLeft = 0;                            // ⌘−, say
    gesture("gesturechange", 3); flush();
    expect(px).toBeCloseTo(200, 9);
  });

  it("is gone after detaching, a pending frame with it", () => {
    gesture("gesturestart", 1); gesture("gesturechange", 1.5);
    detach();
    flush();
    expect(applied).toHaveLength(0);
    expect(gesture("gesturechange", 2).defaultPrevented).toBe(false);
    expect(wheel({ deltaY: -20, ctrlKey: true }).defaultPrevented).toBe(false);
    expect(frames).toHaveLength(0);
  });
});
