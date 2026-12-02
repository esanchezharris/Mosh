import type { LoopContribution, LoopState } from "../types";

// MOSHI-LOOP availability, desktop side. A port of the phone pad's own policy
// (ui/src/phonepad/src/policy.ts) over the engine's LoopState, so a button is live on
// the Booth exactly when the same button is live on the phone. Pure: no store, no DOM.
//
// Four differences from the pad's version, all structural rather than editorial:
//   · the pad's server-side `busy` (a command executing, or the count-in) arrives here as
//     two things: `pending` for a command of ours in flight, and `phase === "count_in"`;
//   · there is no `connected` / `hostAlive` input — the Booth IS the host, so both are
//     trivially true here and the gate is simply the loop being engaged;
//   · `blockReason` has no pad counterpart at all: the pad renders it as text above its
//     buttons and never gates on it. It gates every action here EXCEPT stop, which
//     matches the pad, where stop is unconditional once connected and engaged;
//   · the engine nests recording/playing under `transport` (the phone endpoint flattens
//     them before they reach a pad), so the readers below do that one hop.
// loopPolicy.parity.test.ts runs one table of cases through both modules and asserts the
// verdicts agree, so a change to either that is not mirrored fails there rather than
// showing up as a button that is live on the phone and dark on the Mac.

export const LOOP_ACTIONS = [
  "record", "keep", "again", "hear", "play_all", "stop", "navigate", "home", "lead_in",
] as const;
export type LoopAction = (typeof LOOP_ACTIONS)[number];

export type LoopContext = {
  loop: LoopState | null | undefined;
  /** The contribution the producer picked in the Booth's list, if any. */
  selected: string | null;
  /** A command of ours is in flight. Everything but Stop waits for it. */
  pending: boolean;
};

export const loopRecording = (loop: LoopState | null | undefined): boolean =>
  loop?.transport?.recording === true;
export const loopPlaying = (loop: LoopState | null | undefined): boolean =>
  loop?.transport?.playing === true;

/** The count-in before a pass: recording has been asked for and the downbeat has not come. */
export const loopCountingIn = (loop: LoopState | null | undefined): boolean =>
  loop?.phase === "count_in";

/** What Keep / Again would act on: the pass being recorded, else the picked one, else the
 *  one last auditioned, else the last one captured. */
export function loopTarget(loop: LoopState | null | undefined, selected: string | null): string | null {
  if (!loop) return null;
  if (loopRecording(loop)) return loop.currentId;
  const selection = loop.contributions.find((part) => part.id === selected);
  return selection?.id ?? loop.auditionedId ?? loop.lastId ?? null;
}

export function contributionLabel(part: LoopContribution): string {
  return `${part.label} · ${part.rejected ? "preserved redo" : part.keeper ? "kept" : "preserved"}`;
}

export function loopTargetLabel(loop: LoopState | null | undefined, selected: string | null): string {
  if (loopRecording(loop)) return "current recording";
  const id = loopTarget(loop, selected);
  const part = loop?.contributions.find((candidate) => candidate.id === id);
  return part ? contributionLabel(part) : "no part selected";
}

export function loopAvailable(action: LoopAction, context: LoopContext): boolean {
  const loop = context.loop;
  // Nothing at all — including Stop — without a loop: there is no transport to act on.
  if (!loop || !loop.engaged) return false;
  // STOP COMES BEFORE EVERY OTHER GATE, exactly as the pad's policy.ts has it: once the
  // loop is engaged, stop is unconditionally available. It must survive a request in
  // flight (`pending`) AND a Mac that says it cannot record (`blockReason`) — the
  // interface can be unplugged mid-take, which is precisely when blockReason appears and
  // precisely when the producer needs to stop a transport that is still rolling. A Stop
  // greyed out by the very condition that made you want it is the worst button in a DAW.
  if (action === "stop") return true;
  if ((loop.blockReason ?? "") !== "") return false;
  if (context.pending) return false;
  // The count-in: the transport is rolling toward the downbeat and there is no take yet.
  // The engine refuses Keep and Again here ("Still counting in"), and the phone greys
  // every pad but Stop for the same moment (its `busy`), so the desktop does too.
  if (loopCountingIn(loop)) return false;
  switch (action) {
    case "record": return !loopRecording(loop);
    case "play_all": return true;
    case "navigate": case "home": case "lead_in": return !loopRecording(loop) && !loopPlaying(loop);
    // While rolling, Review means "the pass I am singing"; stopped, it needs a real pick —
    // the auditioned/last fallback would review something nobody asked for.
    case "hear": return loopRecording(loop) ? loop.currentId !== null : context.selected !== null;
    case "again": case "keep": return loopTarget(loop, context.selected) !== null;
  }
}

/** The `targetId` the command carries, or null when it takes none. */
export function loopActionTarget(action: LoopAction, context: LoopContext): string | null {
  if (action === "hear" && !loopRecording(context.loop)) return context.selected;
  if (action === "keep" || action === "again" || action === "hear")
    return loopTarget(context.loop, context.selected);
  return null;
}

/** The Booth's take counter: "No takes yet", "Take 1", "Take 3 · 1 kept". A pass in flight
 *  counts as the take it is: the engine only lists a pass among the contributions once it
 *  lands at stop, so while recording the take being sung is one past the list. */
export function takeCountLabel(loop: LoopState | null | undefined): string {
  const parts = loop?.contributions ?? [];
  const kept = parts.filter((p) => p.keeper).length;
  const take = parts.length + (loopRecording(loop) ? 1 : 0);
  if (take === 0) return "No takes yet";
  return kept > 0 ? `Take ${take} · ${kept} kept` : `Take ${take}`;
}
