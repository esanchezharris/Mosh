import { describe, expect, it } from "vitest";
import { boxBetween, edgeScroll, sameIds, touches } from "./boxGeometry";

const bounds = { left: 0, top: 0, right: 1000, bottom: 300 };
const clip = { left: 100, top: 10, right: 200, bottom: 60 };

describe("the drag-to-select box", () => {
  it("is the same box whichever corner the drag starts from", () => {
    const want = { left: 50, top: 20, right: 150, bottom: 40 };
    expect(boxBetween({ x: 50, y: 20 }, { x: 150, y: 40 }, bounds)).toEqual(want);
    expect(boxBetween({ x: 150, y: 40 }, { x: 50, y: 20 }, bounds)).toEqual(want);
    expect(boxBetween({ x: 150, y: 20 }, { x: 50, y: 40 }, bounds)).toEqual(want);
  });
  it("stays inside the timeline", () => {
    expect(boxBetween({ x: 900, y: 200 }, { x: 4000, y: -80 }, bounds)).toEqual({ left: 900, top: 0, right: 1000, bottom: 200 });
  });
  it("picks a clip it only touches, and one a level drag crosses", () => {
    expect(touches(boxBetween({ x: 20, y: 50 }, { x: 101, y: 90 }, bounds), clip)).toBe(true);
    expect(touches(boxBetween({ x: 20, y: 30 }, { x: 500, y: 30 }, bounds), clip)).toBe(true);
  });
  it("leaves a clip it does not reach, beside or below", () => {
    expect(touches(boxBetween({ x: 20, y: 20 }, { x: 99, y: 50 }, bounds), clip)).toBe(false);
    expect(touches(boxBetween({ x: 20, y: 61 }, { x: 500, y: 90 }, bounds), clip)).toBe(false);
  });
  it("scrolls only past an edge, faster further out, with a limit", () => {
    expect(edgeScroll(150, 100, 500)).toBe(0);
    expect(edgeScroll(92, 100, 500)).toBe(-2);
    expect(edgeScroll(540, 100, 500)).toBe(10);
    expect(edgeScroll(9000, 100, 500)).toBe(24);
  });
  it("compares selections by their ids", () => {
    expect(sameIds(new Set(["a", "b"]), new Set(["b", "a"]))).toBe(true);
    expect(sameIds(new Set(["a"]), new Set(["b"]))).toBe(false);
  });
});
