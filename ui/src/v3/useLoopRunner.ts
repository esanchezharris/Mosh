import { useCallback, useEffect, useRef, useState } from "react";
import { useStore } from "../store";
import type { CommandResult } from "../types";

// One loop command, run and reported. Shared by the Booth view and the quick record strip.
//
// Every loop command answers with a human `detail` — including the ones that committed
// the edit but could not roll again ("Kept Part 2; recording did not restart: …"). Show
// it: a half-applied result that reads as plain success is the one thing this line is for.
//
// `exec` can also THROW rather than answer {ok:false} — a dead WebView channel, a native
// call that failed before it could build an envelope. Without the catch that rejection
// escapes as an unhandled promise rejection: the button un-dims and nothing is said,
// which from the live room is indistinguishable from a pad that does nothing at all.

export interface LoopRunStatus {
  text: string;
  /** This answer describes a capture that is now in flight ("Recording from bar 1",
   *  "Kept Part 1; recording from bar 3"): dropped when recording ends. */
  rolling: boolean;
}

export interface LoopRunReport {
  /** The line to show, or null when the command had nothing to say. */
  text: string | null;
  rolling: boolean;
  /** The command did not do what was asked: refused (ok:false), answered applied:false
   *  (a start that did not roll, a take that captured nothing), or kept / redid the take
   *  but could not start the next one (restarted:false). A change that is only waiting for
   *  the take to end (deferred:true), or for an input to land on the track (queued:true), is
 *  not a failure. */
  failed: boolean;
}

/** What a command's result says, as the status line and the error banner need it. Pure. */
export function describeLoopResult(command: string, result: CommandResult): LoopRunReport {
  if (!result.ok) return { text: result.error ?? `${command} failed`, rolling: false, failed: true };
  const data = result.data as {
    detail?: unknown; currentId?: unknown; applied?: unknown; deferred?: unknown; queued?: unknown; restarted?: unknown; reason?: unknown;
  } | undefined;
  const detail = typeof data?.detail === "string" && data.detail ? data.detail : null;
  const failed = (data?.applied === false && data?.deferred !== true && data?.queued !== true) || data?.restarted === false;
  const reason = typeof data?.reason === "string" && data.reason ? data.reason : null;
  const text = detail ?? (failed ? (reason ?? `${command} did not apply`) : null);
  const rolling = typeof data?.currentId === "string" && data.currentId !== "";
  return { text, rolling, failed };
}

export interface LoopRunner {
  pending: boolean;
  note: string | null;
  setNote: (text: string | null) => void;
  /** Takes the note away if it is still `text`. */
  clearNote: (text: string) => void;
  /** Runs one command, shows its answer, refreshes on success. Null when the bridge threw. */
  run: (command: string, args?: Record<string, unknown>) => Promise<CommandResult | null>;
}

/** `recording`: the loop's transport is recording (loopRecording). `onFailure` hears every
 *  failed command's line (see LoopRunReport.failed), after the status is set. */
export function useLoopRunner(recording: boolean, onFailure?: (text: string) => void): LoopRunner {
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<LoopRunStatus | null>(null);
  const setNote = useCallback(
    (text: string | null) => setStatus(text === null ? null : { text, rolling: false }), []);
  const clearNote = useCallback((text: string) => setStatus((s) => (s?.text === text ? null : s)), []);
  const failureRef = useRef(onFailure);
  failureRef.current = onFailure;

  // The note is the last PAD's answer. A take can also end from somewhere else (the TopBar
  // stop, Space, the Transport menu, the phone), and then "Recording from bar 1" would sit
  // under a stopped transport (2026-09-23 walkthrough). So when recording ENDS, an answer
  // that described the capture in flight is dropped. Anything else stays -- the Stop pad's
  // own "Stopped" above all -- whatever order the result and the snapshot land in.
  const wasRecording = useRef(recording);
  useEffect(() => {
    if (wasRecording.current && !recording) setStatus((s) => (s?.rolling ? null : s));
    wasRecording.current = recording;
  }, [recording]);

  const run = useCallback(async (command: string, args: Record<string, unknown> = {}): Promise<CommandResult | null> => {
    setPending(true);
    try {
      const state = useStore.getState();
      const result = await state.exec(command, args);
      const report = describeLoopResult(command, result);
      setStatus(report.text === null ? null : { text: report.text, rolling: report.rolling });
      if (result.ok) await useStore.getState().refresh();
      if (report.failed) failureRef.current?.(report.text ?? `${command} failed`);
      return result;
    } catch (error) {
      const text = `${command} failed: ${error instanceof Error ? error.message : String(error)}`;
      setNote(text);
      failureRef.current?.(text);
      return null;
    } finally {
      setPending(false);
    }
  }, [setNote]);

  return { pending, note: status?.text ?? null, setNote, clearNote, run };
}
