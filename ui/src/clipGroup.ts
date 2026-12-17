import type { Snapshot } from "./types";

// Edits on several clips at once, as ONE undo step (store.runAtomic). The keyboard and the
// Edit menu (menuActions.ts), the clip's right-click menu and a dragged group all come here.

type Exec = (command: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; data?: unknown }>;

export interface ClipGroupStore {
  exec: Exec;
  /** Absent in a test fake: the commands then run one by one. */
  runAtomic?: (label: string, body: (exec: Exec) => Promise<void>) => Promise<void>;
  snapshot?: Snapshot | null;
  select?: (ids: string[]) => void;
}

/** Runs `body` as one undo step when it edits more than one clip. A single clip's command is
 *  its own step already and goes out bare. */
export async function asOneEdit(store: ClipGroupStore, count: number, label: string, body: (exec: Exec) => Promise<void>): Promise<void> {
  if (count > 1 && store.runAtomic) await store.runAtomic(label, body);
  else await body(store.exec);
}

export async function removeClips(store: ClipGroupStore, ids: readonly string[]): Promise<void> {
  await asOneEdit(store, ids.length, "delete clips", async (exec) => {
    for (const clipId of ids) await exec("remove_clip", { clipId });
  });
}

/** One clip's copy goes right after it (duplicate_clip). Several are copied as a block: every
 *  copy moves by the length of the whole group, so the copies keep their spacing and land
 *  after the group, not on top of its later clips. The copies are then the selection, so
 *  duplicating again carries on from them. */
export async function duplicateClips(store: ClipGroupStore, ids: readonly string[]): Promise<void> {
  const picked = new Set(ids);
  const clips = (store.snapshot?.tracks ?? []).flatMap((t) => t.clips).filter((c) => picked.has(c.id));
  const startOf = new Map(clips.map((c) => [c.id, c.start]));
  const span = clips.length > 1
    ? Math.max(...clips.map((c) => c.start + c.length)) - Math.min(...clips.map((c) => c.start)) : null;
  const copies: string[] = [];
  await asOneEdit(store, ids.length, "duplicate clips", async (exec) => {
    for (const clipId of ids) {
      const made = await exec("duplicate_clip", { clipId });
      const copy = (made?.data as { newClipId?: string } | undefined)?.newClipId;
      const start = startOf.get(clipId);
      if (!copy || span === null || start === undefined) continue;
      copies.push(copy);
      await exec("move_clip", { clipId: copy, start: start + span });
    }
  });
  if (copies.length > 1) store.select?.(copies);
}

/** Moves every clip in `starts` (clip id → new start, seconds) on its own track. */
export async function moveClips(store: ClipGroupStore, starts: ReadonlyMap<string, number>): Promise<void> {
  await asOneEdit(store, starts.size, "move clips", async (exec) => {
    for (const [clipId, start] of starts) await exec("move_clip", { clipId, start });
  });
}
