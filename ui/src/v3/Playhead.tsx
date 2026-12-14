import { useRef } from "react";
import { create } from "zustand";
import { useStore } from "../store";
import { SCRUB_SEEK_MS, type ScrubKind, playheadLeftPx, scrubArgs, secondsAtLaneX, startMarkerSec } from "./timeline";

/** A drag in progress: which handle and where it is (snapped seconds). The 30 Hz transport
 *  telemetry keeps arriving during a drag; the handles draw THIS while it is set, so the two
 *  never fight. Cleared once the release's set_transport has answered. */
type Scrub = { kind: ScrubKind; sec: number } | null;
export const useScrub = create<{ scrub: Scrub }>(() => ({ scrub: null }));

/** Where a drag of `kind` draws `kind`'s handle: its own drag, or (stopped) either drag, since
 *  a stopped drag moves the playhead and the marker together (timeline.ts scrubArgs). */
function scrubbedSec(scrub: Scrub, kind: ScrubKind, playing: boolean): number | null {
  if (!scrub) return null;
  return scrub.kind === kind || !playing ? scrub.sec : null;
}

/** Pointer handlers that drag a handle along the lane scale. `originX` is the client x of
 *  lane second 0 for the handle's element. Nothing moves while recording. One set_transport
 *  on release; while PLAYING, a playhead drag also seeks at most every SCRUB_SEEK_MS so the
 *  audio follows the hand. A press without a move sends nothing. */
function useScrubDrag(kind: ScrubKind, originX: (el: HTMLElement) => number) {
  const drag = useRef<{ origin: number; startX: number; moved: boolean; lastSeek: number } | null>(null);
  const secAt = (clientX: number) => {
    const { snapTime, pxPerSec } = useStore.getState();
    return snapTime(secondsAtLaneX(clientX - (drag.current?.origin ?? 0), pxPerSec));
  };
  const finish = () => { drag.current = null; useScrub.setState({ scrub: null }); };
  return {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      const t = useStore.getState().transport;
      if (t.recording) return;
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      drag.current = { origin: originX(e.currentTarget), startX: e.clientX, moved: false, lastSeek: 0 };
      useScrub.setState({ scrub: { kind, sec: kind === "playhead" ? Math.max(0, t.position) : startMarkerSec(t) } });
    },
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
      const d = drag.current;
      if (!d) return;
      if (!d.moved && Math.abs(e.clientX - d.startX) < 2) return;
      d.moved = true;
      const sec = secAt(e.clientX);
      useScrub.setState({ scrub: { kind, sec } });
      const { transport, exec } = useStore.getState();
      if (kind !== "playhead" || !transport.playing) return;
      const now = performance.now();
      if (now - d.lastSeek < SCRUB_SEEK_MS) return;
      d.lastSeek = now;
      const args = scrubArgs(kind, transport, sec);
      if (args) void exec("set_transport", args);
    },
    onPointerUp: (e: React.PointerEvent<HTMLElement>) => {
      const d = drag.current;
      if (!d) return;
      e.currentTarget.releasePointerCapture?.(e.pointerId);
      const sec = useScrub.getState().scrub?.sec;
      const { transport, exec } = useStore.getState();
      const args = d.moved && sec !== undefined ? scrubArgs(kind, transport, sec) : null;
      drag.current = null;
      if (!args) { finish(); return; }
      void exec("set_transport", args).finally(() => { if (!drag.current) useScrub.setState({ scrub: null }); });
    },
    onPointerCancel: () => finish(),
    // A click on a handle is the end of a press, never a ruler seek.
    onClick: (e: React.MouseEvent) => e.stopPropagation(),
  };
}

/** The ruler handles live in `.ruler-scroll`, whose left edge is lane second 0. */
const rulerOrigin = (el: HTMLElement) => (el.parentElement ?? el).getBoundingClientRect().left;

/** The arrangement's playhead: one accent line down every row, driven by the 30 Hz transport
 *  position on the shared zoom. It lives inside the `.rows` stack so it scrolls with the lanes
 *  and spans them all; z-index sits under the sticky headers so it only paints over lane content.
 *  The line itself takes no pointer: it is dragged by its handle in the ruler (RulerMarker),
 *  so a clip edge that lies under it stays clickable. */
export function Playhead() {
  const position = useStore((s) => s.transport.position);
  const playing = useStore((s) => s.transport.playing);
  const pxPerSec = useStore((s) => s.pxPerSec);
  const scrubbed = scrubbedSec(useScrub((s) => s.scrub), "playhead", playing);
  return <div className="playhead" data-testid="v3-playhead" aria-hidden="true"
    data-scrubbing={scrubbed !== null ? "1" : undefined} style={{ left: playheadLeftPx(scrubbed ?? position, pxPerSec) }} />;
}

/** The playhead's handle in the ruler: same position, lane-relative (the ruler starts at the
 *  lane). Drag it to move the playhead; while playing, playback jumps with it. */
export function RulerMarker() {
  const position = useStore((s) => s.transport.position);
  const playing = useStore((s) => s.transport.playing);
  const recording = useStore((s) => s.transport.recording);
  const pxPerSec = useStore((s) => s.pxPerSec);
  const scrubbed = scrubbedSec(useScrub((s) => s.scrub), "playhead", playing);
  const handlers = useScrubDrag("playhead", rulerOrigin);
  return <div className="ph-marker" data-testid="v3-ruler-marker" aria-hidden="true"
    data-disabled={recording ? "1" : undefined}
    title={recording ? undefined : "Drag to move the playhead"}
    style={{ left: Math.max(0, scrubbed ?? position) * pxPerSec }} {...handlers} />;
}

/** The start marker: where play starts and where Stop returns (transport.startMarker). It is
 *  neutral, not the green of the playhead. Stopped, it sits with the playhead and a drag moves
 *  both; while playing it stays where play started and a drag moves only the return point. */
export function StartMarker() {
  const transport = useStore((s) => s.transport);
  const pxPerSec = useStore((s) => s.pxPerSec);
  const scrubbed = scrubbedSec(useScrub((s) => s.scrub), "marker", transport.playing);
  const handlers = useScrubDrag("marker", rulerOrigin);
  const sec = scrubbed ?? startMarkerSec(transport);
  return <div className="start-marker" data-testid="v3-start-marker" aria-hidden="true"
    data-sec={sec.toFixed(3)} data-disabled={transport.recording ? "1" : undefined}
    title={transport.recording ? undefined : "Start marker: play starts here and Stop returns here. Drag to move it."}
    style={{ left: sec * pxPerSec }} {...handlers} />;
}
