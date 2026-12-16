// The geometry of the drag-to-select box (SelectionBox.tsx). Pure, in the px of the rows
// stack, so a box keeps its place over the clips while the timeline scrolls under it.

export interface Pt { x: number; y: number }
export interface Box { left: number; top: number; right: number; bottom: number }

/** The box between where the press was and where the pointer is, kept inside `bounds`. */
export function boxBetween(a: Pt, b: Pt, bounds: Box): Box {
  const x = (v: number) => Math.max(bounds.left, Math.min(bounds.right, v));
  const y = (v: number) => Math.max(bounds.top, Math.min(bounds.bottom, v));
  return {
    left: Math.min(x(a.x), x(b.x)), right: Math.max(x(a.x), x(b.x)),
    top: Math.min(y(a.y), y(b.y)), bottom: Math.max(y(a.y), y(b.y)),
  };
}

/** Touching is enough: a clip need not be inside the box, and a box dragged dead level (no
 *  height) still picks what it crosses. */
export const touches = (a: Box, b: Box): boolean =>
  a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;

/** How far to scroll this frame with the pointer at `at` on a view from `from` to `to`:
 *  nothing inside it, faster the further past an edge, never more than 24 px. */
export function edgeScroll(at: number, from: number, to: number): number {
  const past = at < from ? at - from : at > to ? at - to : 0;
  return Math.max(-24, Math.min(24, past / 4));
}

export const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...a].every((id) => b.has(id));
