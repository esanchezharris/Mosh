import type { Snapshot } from "../types";

// Sends and buses are out of the interface (owner, 2026-12-16: a new bus is empty and V3 has
// nowhere to put an effect on it, so a send only made the track louder). The engine keeps the
// commands, because songs that already have buses must open and play as they did. Moshi must
// not make routing nobody can see: it can never create a bus or a send, and it can still turn
// down or remove the ones a song already has. Read through ../aiTools.ts, the one list of what
// the brain cannot use.
const PARKED = ["create_bus", "add_send"] as const;
const NEEDS_A_BUS = [
  "set_send_level", "set_send_mute", "set_send_pan", "set_send_pre_fader", "remove_send",
  "remove_bus", "rename_bus",
] as const;

/** What Moshi says when a request needs a send. */
export const SENDS_PARKED = "Mosh doesn't have sends right now. Put the reverb or delay on the track itself and set its Mix.";

export const isSendCommand = (command: string): boolean =>
  (PARKED as readonly string[]).includes(command) || (NEEDS_A_BUS as readonly string[]).includes(command);

/** The send commands Moshi may not use in this song. None for a snapshot without `aiTools`
 *  (no song, a dataset, a bench), the rule aiTools.ts has for everything else it leaves out. */
export function parkedSendCommands(snapshot: Snapshot | null | undefined): readonly string[] {
  if (!snapshot?.aiTools) return [];
  return [...PARKED, ...(snapshot.buses?.length ? [] : NEEDS_A_BUS)];
}
