import { useRef } from "react";
import { useStore } from "../store";
import { binsFromPunchIn, poolBins } from "../store/events";
import type { LiveTakeWave, Snapshot, Transport } from "../types";
import { SilhouetteWave } from "./waves/SilhouetteWave";

// The take being recorded, drawn while it grows, and the two places that say "recording":
// the lane's header and the TopBar pill.
//
// The owner, 2026-11: "we should be able to see/preview the waveform of our audio as we're
// recording, right now I see nothing at all to let me know I'm recording."
//
// The picture is the engine's own recording thumbnail, sent as it is made on the "rec_wave"
// event (store/events.ts onRecWave). Nothing here is the snapshot: a take in flight is not a
// clip yet. When it lands, adoptLiveTakes hands these same bins to the clip by source file,
// so the clip appears already drawn.

/** The most columns the growing take is drawn with. */
export const LIVE_COLUMNS = 640;
/** A take that has not reached its punch-in yet still marks where it will start. */
const MIN_WIDTH_PX = 2;

export interface LiveTakeBox {
  left: number;
  width: number;
  /** Width of the part that has a waveform (the bins received so far). */
  wavePx: number;
  /** The bins to draw: from the punch-in on, pooled to at most LIVE_COLUMNS. */
  columns: [number, number][];
}

/** Where the growing take sits in its lane. It starts at the punch-in (bins before it, if a
 *  backend sends any, are not part of the take) and its right edge follows the playhead; the
 *  waveform covers exactly the audio received, which trails the playhead by a tick or two. */
export function liveTakeBox(take: LiveTakeWave | undefined, fallbackStartSec: number, position: number, pxPerSec: number): LiveTakeBox {
  const start = take ? Math.max(take.startSec, take.punchInSec) : fallbackStartSec;
  const bins = take ? binsFromPunchIn(take) : [];
  const waveSec = take ? bins.length * take.secPerBin : 0;
  const wavePx = waveSec * pxPerSec;
  const width = Math.max(MIN_WIDTH_PX, Math.max(position - start, waveSec) * pxPerSec);
  return { left: Math.max(0, start) * pxPerSec, width, wavePx, columns: poolBins(bins, LIVE_COLUMNS) };
}

/** `m:ss`, never negative. */
export function recClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export interface RecStatus {
  countIn: boolean;
  /** Seconds since the punch-in (0 during the count-in). */
  elapsedSec: number;
  /** The lanes being recorded onto, in track order. */
  trackNames: string[];
}

/** What is being recorded right now, or null. The lanes are the ones with a take on the
 *  rail; before the first frame (and for a MIDI take, which has no waveform) they are the
 *  armed tracks. Counting in means the playhead has not reached the punch-in yet. */
export function recStatus(
  transport: Pick<Transport, "recording" | "position">,
  tracks: Pick<Snapshot["tracks"][number], "id" | "name" | "armed">[],
  recWave: Record<string, LiveTakeWave>,
): RecStatus | null {
  if (!transport.recording) return null;
  const live = tracks.filter((t) => recWave[t.id]);
  const lanes = live.length > 0 ? live : tracks.filter((t) => t.armed);
  const punchIns = live.map((t) => recWave[t.id].punchInSec);
  const punchIn = punchIns.length > 0 ? Math.min(...punchIns) : null;
  const countIn = punchIn !== null && transport.position < punchIn - 1e-6;
  return {
    countIn,
    elapsedSec: punchIn === null ? 0 : Math.max(0, transport.position - punchIn),
    trackNames: lanes.map((t) => t.name),
  };
}

/** The TopBar pill's words: `COUNT IN`, or `REC 0:07 · <track>` (`+N` for more lanes). */
export function recPillText(status: RecStatus): string {
  if (status.countIn) return "COUNT IN";
  const [first, ...rest] = status.trackNames;
  const where = first ? ` · ${first}${rest.length > 0 ? ` +${rest.length}` : ""}` : "";
  return `REC ${recClock(status.elapsedSec)}${where}`;
}

/** The growing take in one lane. It subscribes to the playhead and to its own lane's bins
 *  itself, and only while recording, so the track row and the arrangement around it do not
 *  re-render as the take grows. Renders nothing unless this lane is being recorded onto. */
export function LiveTake({ trackId, armed, pxPerSec }: { trackId: string; armed: boolean; pxPerSec: number }) {
  const recording = useStore((s) => s.transport.recording);
  const take = useStore((s) => s.recWave[trackId]);
  // 0 while stopped: an ordinary playback tick must not re-render every lane.
  const position = useStore((s) => (s.transport.recording ? s.transport.position : 0));
  // A lane with no waveform (a MIDI take, or the tick before the first frame) grows a plain
  // block from where the playhead was when this lane was first seen recording.
  const sawRecordingAt = useRef<number | null>(null);
  if (!recording) sawRecordingAt.current = null;
  else if (sawRecordingAt.current === null) sawRecordingAt.current = position;
  if (!recording || (!take && !armed)) return null;

  const box = liveTakeBox(take, sawRecordingAt.current ?? position, position, pxPerSec);
  return (
    <div className="clip rec" data-testid="v3-live-take" data-live="true" aria-hidden="true"
      data-key={take?.key} data-bins={take ? take.bins.length : 0}
      style={{ left: box.left, width: box.width }}>
      <span className="clip-name">Recording</span>
      {box.columns.length > 1 ? (
        <div className="rec-wave" style={{ width: box.wavePx }}>
          <SilhouetteWave peaks={box.columns} live />
        </div>
      ) : null}
    </div>
  );
}

/** The TopBar's recording pill. Nothing while not recording. */
export function RecPill({ snapshot }: { snapshot: Snapshot }) {
  const transport = useStore((s) => s.transport);
  const recWave = useStore((s) => s.recWave);
  const status = recStatus(transport, snapshot.tracks, recWave);
  if (!status) return null;
  const text = recPillText(status);
  return (
    <span className={`rec-pill${status.countIn ? " count-in" : ""}`} data-testid="v3-rec-pill"
      data-state={status.countIn ? "count-in" : "recording"}
      title={status.countIn ? "Counting in" : `Recording${status.trackNames.length > 0 ? ` on ${status.trackNames.join(", ")}` : ""}`}>
      <i className="rec-dot" aria-hidden="true" />
      {text}
    </span>
  );
}
