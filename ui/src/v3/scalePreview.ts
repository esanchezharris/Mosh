import { create } from "zustand";
import { useStore } from "../store";
import type { Transport } from "../types";
import type { Exec } from "./beatImport";
import type { BeatKey } from "./beatSuggest";

// "Hear the scale", React-free: the Beat form's button (first-beat pop-up and the checklist's
// Beat step) plays the chosen key's scale once over the beat, so a singer can check the key by
// ear (owner, 2026-12-14). The sound is the engine's preview_scale (MoshOps.ScalePreview.cpp):
// transient, no undo step, no log line. It only sounds while the transport plays, so a stopped
// transport is started at the beat's start first (set_transport, machine state, not an edit)
// and stopped again afterwards ONLY if this started it. The engine stops the scale itself when
// the transport stops or jumps; the button flips back when the scale has played (endsAt).

/** Who is hearing: the pop-up and the checklist each own their button. */
export type ScaleOwner = "popup" | "checklist";

export interface ScaleRequest {
  key: BeatKey;
  /** The beat: its grid is the clip's own when it is not warped (the engine decides). */
  clipId?: string;
  /** Where the transport starts when it is stopped (the beat's start). */
  clipStart: number;
  /** The tempo the form shows. */
  bpm: number;
}

export interface ScaleIO {
  run: Exec;
  /** The transport as the store knows it now. */
  transport: () => Transport | undefined;
}

/** The app's own: the store's exec (a set_transport is followed by a refresh, so the next
 *  read of the transport is fresh) and its live transport. */
export const storeScaleIO: ScaleIO = {
  run: async (command, args) => {
    try {
      const r = await useStore.getState().exec(command, args ?? {});
      if (r.ok && command === "set_transport") await useStore.getState().refresh();
      return r;
    } catch {
      return null;
    }
  },
  // The live transport only (the "transport" events and telemetry; refresh() seeds it too).
  // The snapshot's transport changes only on a refresh, so a stop from the TopBar or Space
  // leaves it saying "playing": OR-ing it in skipped the play and the scale stayed silent.
  transport: () => useStore.getState().transport,
};

interface Hearing {
  owner: ScaleOwner;
  /** What is playing, so a key change can tell whether to start again. */
  key: BeatKey;
}

export const useScalePreview = create<{ hearing: Hearing | null }>(() => ({ hearing: null }));

let endTimer: ReturnType<typeof setTimeout> | null = null;
let generation = 0;
/** Who started the transport for a scale, so only that stop stops it. Kept apart from
 *  `hearing`: a stop that lands while the start is still waiting on set_transport must stop
 *  the beat it started too. */
let transportOwner: ScaleOwner | null = null;
/** A start still waiting on the engine, so a stop that lands meanwhile cancels it. */
let pendingOwner: ScaleOwner | null = null;
/** The generation the last stop left behind: a start overtaken by a stop (and by no newer
 *  start) cleans up the beat it started itself. */
let lastStopGeneration = -1;
const clearTimer = () => { if (endTimer !== null) { clearTimeout(endTimer); endTimer = null; } };

export const sameScaleKey = (a: BeatKey | null | undefined, b: BeatKey | null | undefined) =>
  !!a && !!b && a.tonic === b.tonic && a.mode === b.mode;

/** Start the scale for `owner` (replacing whatever was playing). Answers the engine's words
 *  when it could not sound (no device), else null. */
export async function hearScale(io: ScaleIO, owner: ScaleOwner, req: ScaleRequest): Promise<string | null> {
  const mine = ++generation;
  clearTimer();
  pendingOwner = owner;
  const done = () => { if (mine === generation) pendingOwner = null; };
  let startedAt: number | null = null;
  if (!io.transport()?.playing) {
    const played = await io.run("set_transport", { action: "play", position: req.clipStart });
    if (!played?.ok) { done(); return played?.error ?? "The beat couldn't be played."; }
    transportOwner = owner;
    startedAt = req.clipStart;
  }
  // A stop (or a newer start) came while the beat was starting: the scale is not wanted. A
  // stop that left no newer start behind could not see this beat yet, so stop it here.
  if (mine !== generation) {
    if (transportOwner === owner && generation === lastStopGeneration && !useScalePreview.getState().hearing) {
      transportOwner = null;
      await io.run("set_transport", { action: "stop" });
    }
    return null;
  }
  const args: Record<string, unknown> = { action: "start", tonic: req.key.tonic, mode: req.key.mode, bpm: req.bpm };
  if (req.clipId) args.clipId = req.clipId;
  const r = await io.run("preview_scale", args);
  if (mine !== generation) return null;   // a newer start or a stop overtook this one (the stop came after the start)
  done();
  if (!r?.ok) {
    if (transportOwner === owner) {
      transportOwner = null;
      await io.run("set_transport", { action: "stop" });
    }
    useScalePreview.setState({ hearing: null });
    return r?.error ?? "The scale couldn't be played.";
  }
  const data = (r.data ?? {}) as { audible?: unknown; reason?: unknown; endsAt?: unknown };
  useScalePreview.setState({ hearing: { owner, key: req.key } });
  // Flip the button back once the last note has rung out (endsAt is Edit time; the
  // transport is moving at one second per second from where it is now).
  const endsAt = typeof data.endsAt === "number" ? data.endsAt : 0;
  // From where this started the beat if it did (the live position may not have caught up
  // with that seek yet), else where the transport is.
  const position = startedAt ?? io.transport()?.position ?? req.clipStart;
  const waitMs = Math.max(250, Math.min(60_000, (endsAt - position) * 1000 + 200));
  endTimer = setTimeout(() => { endTimer = null; if (mine === generation) void stopScale(io, owner); }, waitMs);
  return data.audible === false && typeof data.reason === "string" ? data.reason : null;
}

/** Stop the scale `owner` started (any owner when omitted): preview_scale stop, then the
 *  transport only if a scale started it. Nothing when that owner is neither hearing nor
 *  holding the transport. */
export async function stopScale(io: ScaleIO, owner?: ScaleOwner): Promise<void> {
  const hearing = useScalePreview.getState().hearing;
  const mineHearing = !!hearing && (!owner || hearing.owner === owner);
  const mineTransport = transportOwner !== null && (!owner || transportOwner === owner);
  const minePending = pendingOwner !== null && (!owner || pendingOwner === owner);
  if (!mineHearing && !mineTransport && !minePending) return;
  generation += 1;
  lastStopGeneration = generation;
  if (minePending) pendingOwner = null;
  clearTimer();
  if (mineHearing) useScalePreview.setState({ hearing: null });
  if (mineTransport) transportOwner = null;
  await io.run("preview_scale", { action: "stop" });
  if (mineTransport) await io.run("set_transport", { action: "stop" });
}

/** The transport stopped by some other hand: the engine already ended the scale, so only the
 *  button goes back. */
export function scaleTransportStopped(): void {
  transportOwner = null;
  pendingOwner = null;
  if (!useScalePreview.getState().hearing) return;
  generation += 1;
  clearTimer();
  useScalePreview.setState({ hearing: null });
}

/** Test hook. */
export function __resetScalePreviewForTests(): void {
  generation += 1;
  transportOwner = null;
  pendingOwner = null;
  clearTimer();
  useScalePreview.setState({ hearing: null });
}
