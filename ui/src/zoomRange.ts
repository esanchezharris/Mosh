// The arrangement's horizontal zoom range, in px per second (store.pxPerSec). One place, read
// by the store's setter and by the two-finger zoom (v3/timelineZoom.ts).

/** Far enough out that a four-minute song (720 px) fits beside the track headers and the
 *  inspector. It was 20, where a 1100 px lane showed 55 seconds. */
export const MIN_PX_PER_SEC = 3;
export const MAX_PX_PER_SEC = 400;

export function clampPxPerSec(v: number): number {
  return Math.max(MIN_PX_PER_SEC, Math.min(MAX_PX_PER_SEC, v));
}
