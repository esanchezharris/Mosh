import { test, expect, type Page } from "@playwright/test";
import { bootV3, bootV3Start } from "./helpers";

// The friends-first first launch (StartChecklist.tsx + RecordingSetup.tsx): Mosh opens into
// the regular workspace with the recording template already made (Beat, Lead vocal,
// Ad-libs) and a small checklist over it: beat, voice, phone. Against the in-memory mock
// (bridge.mock.ts) on a fresh-install session (?mockSeed=fresh: no tracks, headphones).
// The Booth is never shown. Failure paths live in v3-checklist-failures.spec.

type Snap = {
  session: { tempo: number; key: { tonic: string; mode: string; explicit?: boolean } };
  tracks: { id: string; name: string; armed?: boolean; monitor?: string;
    clips: { id: string; type: string; start: number; length: number; name?: string }[];
    plugins?: { index: number; type: string; preset?: { id: string }; params: { index: number; value: number }[] }[] }[];
  transport: { loopStart: number; loopEnd: number; looping: boolean; playing?: boolean };
  loop?: { engaged: boolean; leadTrackId?: string; takesTrackId?: string; phoneConnected?: boolean };
};
const snap = (page: Page): Promise<Snap> =>
  page.evaluate(() => (window as unknown as { __moshStore: { getState: () => { snapshot: unknown } } }).__moshStore.getState().snapshot) as Promise<Snap>;
const list = (page: Page) => page.getByTestId("v3-checklist");
const item = (page: Page, key: "beat" | "voice" | "phone") => page.getByTestId(`v3-check-item-${key}`);
const presetIds = (t: Snap["tracks"][number] | undefined) => (t?.plugins ?? []).filter((p) => p.preset).map((p) => p.preset!.id);
const named = (s: Snap, name: string) => s.tracks.find((t) => t.name === name);
const noBooth = (page: Page) => expect(page.getByTestId("v3-booth")).toHaveCount(0);
const undo = (page: Page) => page.evaluate(async () => {
  const store = (window as unknown as { __moshStore: { getState: () => { exec: (c: string, a: object) => Promise<{ ok: boolean }>; refresh: () => Promise<void> } } }).__moshStore.getState();
  const r = await store.exec("undo", {});
  await store.refresh();
  return r.ok;
});
/** Where the undo timeline is (get_command_log's currentTxn): a transient command leaves it. */
const undoPoint = (page: Page) => page.evaluate(async () => {
  const store = (window as unknown as { __moshStore: { getState: () => { exec: (c: string, a: object) => Promise<{ data?: { currentTxn?: string; total?: number } }> } } }).__moshStore.getState();
  const r = await store.exec("get_command_log", { limit: 500 });
  return { txn: r.data?.currentTxn ?? null, total: r.data?.total ?? 0 };
});
/** The AutoTune's Key and Scale on a track, as menu positions (Key 0..11, Scale 0 Chromatic, 1 Major, 2 Minor). */
/** The last preview_scale start the UI sent the mock, null after its stop (bridge.mock.ts). */
const scaleAsked = (page: Page) => page.evaluate(() =>
  (window as unknown as { __moshScalePreview?: Record<string, unknown> | null }).__moshScalePreview ?? null);
const tunerKey = (t: Snap["tracks"][number] | undefined) => {
  const tuner = (t?.plugins ?? []).find((p) => p.type === "moshAutoTune");
  const at = (index: number, count: number) => Math.round((tuner?.params.find((p) => p.index === index)?.value ?? -1) * (count - 1));
  return tuner ? { key: at(0, 12), scale: at(1, 3) } : null;
};
const F = 5, G_SHARP = 8, MINOR = 2, MAJOR = 1;

test("a fresh install opens into the workspace with the recording song and the checklist, never the Booth", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await expect(page.getByTestId("v3-shell")).toHaveAttribute("data-posture", "studio");
  await expect(page.getByTestId("v3-arrangement")).toBeVisible();
  await expect(list(page)).toHaveAttribute("data-current", "beat");
  await noBooth(page);

  const s = await snap(page);
  expect(s.tracks.map((t) => t.name)).toEqual(["Beat", "Lead vocal", "Lead vocal · Takes", "Ad-libs"]);
  const lead = named(s, "Lead vocal")!;
  // The Takes lane under the Lead is part of the song from the start: it holds the arm and
  // the mic, and carries the Lead's chain so the live voice is tuned.
  const takes = named(s, "Lead vocal · Takes")!;
  expect(takes.armed).toBe(true);
  expect(takes.monitor).toBe("automatic");
  expect(presetIds(takes)).toEqual(["mosh.tuned-lead", "mosh.tuned-lead", "mosh.tuned-lead"]);
  expect(lead.armed).toBeFalsy();
  expect(presetIds(lead)).toEqual(["mosh.tuned-lead", "mosh.tuned-lead", "mosh.tuned-lead"]);
  expect(lead.plugins?.[0]?.type).toBe("moshAutoTune");
  const adlib = named(s, "Ad-libs")!;
  expect(adlib.armed).toBeFalsy();
  expect(presetIds(adlib)).toEqual(["mosh.clean-lead", "mosh.clean-lead"]);
  expect(named(s, "Beat")!.clips).toHaveLength(0);
  // The phone remote's pair is already in place, so a phone that pairs later adds nothing.
  expect(s.loop).toMatchObject({ engaged: true, leadTrackId: lead.id, takesTrackId: takes.id });

  // It is a panel, not a modal: the workspace behind it still takes clicks.
  await expect(page.locator(".scrim")).toHaveCount(0);
  await page.getByTestId("v3-file-trigger").click();
  await expect(page.getByTestId("v3-file-menu")).toBeVisible();
  await expect(page.getByTestId("v3-file-menu")).not.toContainText("Booth");
  await page.keyboard.press("Escape");
  for (const key of ["beat", "voice", "phone"] as const) await expect(item(page, key)).toHaveAttribute("data-state", "todo");
});

test("beat: chosen, tempo and key detected and confirmed, on the Beat track at bar 1; then the voice opens", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  const before = await snap(page);
  const tunerBefore = tunerKey(named(before, "Lead vocal"));
  expect(tunerBefore).not.toEqual({ key: F, scale: MINOR });
  expect(before.session.key.explicit).toBe(false);

  await page.getByTestId("v3-check-choose").click();
  // Detected, not read off the name: the fixture beat's file name carries no tempo and no key.
  await expect(page.getByTestId("v3-check-tempo-line")).toHaveText("Suggested: 88 BPM, F minor.");
  await expect(page.getByTestId("v3-check-beat-key")).toHaveValue("F");
  await expect(page.getByTestId("v3-check-beat-scale")).toHaveValue("Minor");
  // Listening changed nothing.
  expect((await snap(page)).session).toMatchObject({ tempo: before.session.tempo, key: { explicit: false } });
  // The button names everything it writes.
  await expect(page.getByTestId("v3-check-bpm-confirm")).toHaveText("Use 88 BPM, F minor");
  await page.getByTestId("v3-check-bpm-confirm").click();
  await expect(item(page, "beat")).toHaveAttribute("data-state", "done");
  await expect(list(page)).toHaveAttribute("data-current", "voice");

  let s = await snap(page);
  const beat = named(s, "Beat")!;
  expect(beat.clips).toHaveLength(1);
  expect(beat.clips[0].start).toBe(0);
  expect(s.session.tempo).toBe(88);
  expect(s.session.key).toEqual({ tonic: "F", mode: "minor", explicit: true });
  // The tuner on the Lead and on its Takes lane (what the mic is heard through) took the key.
  expect(tunerKey(named(s, "Lead vocal"))).toEqual({ key: F, scale: MINOR });
  expect(tunerKey(named(s, "Lead vocal · Takes"))).toEqual({ key: F, scale: MINOR });
  expect(s.transport.loopStart).toBeCloseTo(0, 3);
  expect(s.transport.loopEnd).toBeCloseTo(beat.clips[0].start + beat.clips[0].length, 3);
  // Never on the vocal tracks.
  expect(named(s, "Lead vocal")!.clips).toHaveLength(0);
  expect(named(s, "Ad-libs")!.clips).toHaveLength(0);
  await noBooth(page);

  // One ⌘Z takes the tempo and the tuner's key back together; the song's key (a preference)
  // stays, the beat stays, and the Beat step is To do again.
  expect(await undo(page)).toBe(true);
  s = await snap(page);
  expect(s.session.tempo).toBe(before.session.tempo);
  expect(tunerKey(named(s, "Lead vocal"))).toEqual(tunerBefore);
  expect(tunerKey(named(s, "Lead vocal · Takes"))).toEqual(tunerBefore);
  expect(s.session.key).toEqual({ tonic: "F", mode: "minor", explicit: true });
  expect(named(s, "Beat")!.clips).toHaveLength(1);
  await expect(item(page, "beat")).toHaveAttribute("data-state", "todo");
  // A second ⌘Z removes the beat.
  expect(await undo(page)).toBe(true);
  expect(named(await snap(page), "Beat")!.clips).toHaveLength(0);
});

test("beat: an edited key is what Use writes to the song and to the tuner on Lead and Takes", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await page.getByTestId("v3-check-choose").click();
  await expect(page.getByTestId("v3-check-beat-key")).toHaveValue("F");       // heard: F minor
  await page.getByTestId("v3-check-beat-scale").selectOption("Major");
  await page.getByTestId("v3-check-beat-key").selectOption("G#/Ab");
  await expect(page.getByTestId("v3-check-bpm-confirm")).toHaveText("Use 88 BPM, G#/Ab major");
  await page.getByTestId("v3-check-bpm-confirm").click();
  await expect(item(page, "beat")).toHaveAttribute("data-state", "done");
  const s = await snap(page);
  expect(s.session.tempo).toBe(88);
  // The key in the menus, not the one that was heard.
  expect(s.session.key).toMatchObject({ tonic: "G#", mode: "major", explicit: true });
  expect(tunerKey(named(s, "Lead vocal"))).toEqual({ key: G_SHARP, scale: MAJOR });
  expect(tunerKey(named(s, "Lead vocal · Takes"))).toEqual({ key: G_SHARP, scale: MAJOR });
});

test("beat: No key writes the tempo alone and leaves the song's key and the tuner as they were", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  const before = await snap(page);
  await page.getByTestId("v3-check-choose").click();
  await expect(page.getByTestId("v3-check-beat-key")).toHaveValue("F");
  await page.getByTestId("v3-check-beat-scale").selectOption("none");
  await expect(page.getByTestId("v3-check-beat-key")).toBeEnabled();   // the key is never locked by the scale
  await expect(page.getByTestId("v3-check-bpm-confirm")).toHaveText("Use 88 BPM");
  await page.getByTestId("v3-check-bpm-confirm").click();
  await expect(item(page, "beat")).toHaveAttribute("data-state", "done");
  const s = await snap(page);
  expect(s.session.tempo).toBe(88);
  expect(s.session.key.explicit).toBe(false);
  expect(tunerKey(named(s, "Lead vocal"))).toEqual(tunerKey(named(before, "Lead vocal")));
  expect(tunerKey(named(s, "Lead vocal · Takes"))).toEqual(tunerKey(named(before, "Lead vocal · Takes")));
});

test("beat: a second beat replaces the first, and ÷2 and ×2 nudge the proposed tempo", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await page.getByTestId("v3-check-choose").click();
  const bpm = page.getByTestId("v3-check-bpm");
  await expect(bpm).toHaveValue("88");
  await page.getByTestId("v3-check-bpm-half").click();
  await expect(bpm).toHaveValue("44");
  await page.getByTestId("v3-check-bpm-double").click();
  await expect(bpm).toHaveValue("88");
  await page.getByTestId("v3-check-choose").click();
  await expect(page.getByTestId("v3-check-tempo-line")).toContainText("88 BPM, F minor");
  expect(named(await snap(page), "Beat")!.clips).toHaveLength(1);
});

/** A desktop file drag dispatched at a point, as WKWebView delivers it: dragenter, dragover
 *  and drop on whatever element is under (x, y). `phase` stops after the hover for checks. */
async function dragFileAt(page: Page, point: { x: number; y: number }, file: { name: string; type: string; bytes: number[] }, phase: "hover" | "drop" = "drop") {
  await page.evaluate(({ point, file, phase }) => {
    const target = document.elementFromPoint(point.x, point.y) ?? document.body;
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(file.bytes)], file.name, { type: file.type }));
    const init = { dataTransfer: dt, bubbles: true, cancelable: true, clientX: point.x, clientY: point.y };
    target.dispatchEvent(new DragEvent("dragenter", init));
    target.dispatchEvent(new DragEvent("dragover", init));
    if (phase === "drop") target.dispatchEvent(new DragEvent("drop", init));
  }, { point, file, phase });
}
const WAV = { name: "my beat.wav", type: "audio/wav", bytes: [82, 73, 70, 70, 0, 0, 0, 0] };

test("beat: a file dropped on the checklist lands on the Beat track at bar 1, with the card lit and no window veil; a non-audio file is refused in plain words", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await expect(page.getByTestId("v3-check-drop")).toContainText("Drop your beat here");
  const box = (await list(page).boundingBox())!;
  const onCard = { x: box.x + box.width / 2, y: box.y + Math.min(box.height / 2, 120) };

  await dragFileAt(page, onCard, { name: "lyrics.txt", type: "text/plain", bytes: [104, 105] });
  await expect(page.getByTestId("v3-check-note")).toContainText("isn't an audio file");
  expect(named(await snap(page), "Beat")!.clips).toHaveLength(0);

  await dragFileAt(page, onCard, WAV, "hover");
  await expect(page.getByTestId("v3-check-drop")).toHaveAttribute("data-armed", "true");
  await expect(page.getByTestId("v3-drop-veil")).toHaveCount(0);
  await dragFileAt(page, onCard, WAV);
  // The suggestion is the Beat step's own card. With the step open the checklist owns the
  // drop, so the workspace's first-beat pop-up never opens over it.
  await expect(page.getByTestId("v3-check-tempo")).toBeVisible();
  await expect(page.getByTestId("v3-check-tempo-line")).toContainText("F minor");
  await expect(page.getByTestId("v3-check-bpm-confirm")).toBeVisible();
  await expect(page.getByTestId("v3-beat-suggest")).toHaveCount(0);
  await expect(page.locator(".scrim")).toHaveCount(0);
  const s = await snap(page);
  expect(named(s, "Beat")!.clips).toHaveLength(1);
  expect(named(s, "Beat")!.clips[0].start).toBe(0);
  expect(named(s, "Lead vocal")!.clips).toHaveLength(0);
});

test("beat: with the step open, a file dropped on a lane outside the checklist lands on that lane, with the window veil over the arrangement", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  // A point on Ad-libs' lane, proven to be on that row (not under the checklist panel).
  const adlibs = named(await snap(page), "Ad-libs")!;
  const lane = (await page.locator(`[data-testid="v3-track"][data-track-id="${adlibs.id}"] .lane`).boundingBox())!;
  const onLane = { x: lane.x + 120, y: lane.y + lane.height / 2 };
  const onRow = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("[data-track-id]")?.getAttribute("data-track-id") ?? null, onLane);
  expect(onRow).toBe(adlibs.id);
  // Over the arrangement the router places the file, so its veil shows and names where; the
  // checklist's card does not light (the veil hides only over the checklist panel).
  await dragFileAt(page, onLane, WAV, "hover");
  await expect(page.getByTestId("v3-drop-veil")).toHaveCount(1);
  await expect(page.getByTestId("v3-check-drop")).not.toHaveAttribute("data-armed", "true");
  await dragFileAt(page, onLane, WAV);
  await expect.poll(async () => named(await snap(page), "Ad-libs")!.clips.length).toBe(adlibs.clips.length + 1);
  const s = await snap(page);
  expect(named(s, "Ad-libs")!.clips.at(-1)!.name).toBe("my beat");               // clips are named without the extension
  expect(named(s, "Beat")!.clips).toHaveLength(0);                     // not the step's bar-1 beat
  await expect(page.getByTestId("v3-check-tempo")).toHaveCount(0);
});

test("beat: the drum-beat fallback needs no file", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await page.getByTestId("v3-check-drum-beat").click();
  await expect(item(page, "beat")).toHaveAttribute("data-state", "done");
  await expect(list(page)).toHaveAttribute("data-current", "voice");
});

test("voice: tuned by default on headphones, Sounds right marks it done; Clean and a keyed Tuned switch the Lead's chain", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await item(page, "voice").click();
  await expect(page.getByTestId("v3-check-tuned")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("v3-check-voice-say")).toContainText("tuned");
  await expect(page.getByTestId("v3-check-monitor")).toHaveText("Hear myself: On");

  await page.getByTestId("v3-check-clean").click();
  await expect(page.getByTestId("v3-check-clean")).toHaveAttribute("aria-checked", "true");
  let lead = named(await snap(page), "Lead vocal");
  expect(presetIds(lead)).toEqual(["mosh.clean-lead", "mosh.clean-lead"]);

  await page.getByTestId("v3-check-tuned").click();
  await expect(page.getByTestId("v3-check-tuned")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("v3-check-key-root")).toHaveCount(0);   // no key picker here: the key is the Beat step's
  await expect(page.getByTestId("v3-check-voice-key")).toContainText("No key yet, so the tuning stays loose. Add a beat to set it.");
  lead = named(await snap(page), "Lead vocal");
  expect(presetIds(lead)).toEqual(["mosh.tuned-lead", "mosh.tuned-lead", "mosh.tuned-lead"]);
  expect((lead?.plugins ?? []).filter((p) => p.type === "moshAutoTune")).toHaveLength(1);

  await page.getByTestId("v3-check-voice-ok").click();
  await expect(item(page, "voice")).toHaveAttribute("data-state", "done");
  await noBooth(page);
});

test("voice: Tuned Lead takes the key the beat gave the song, read-only, and the button goes back to Beat", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await item(page, "voice").click();
  await page.getByTestId("v3-check-voice-key-beat").click();
  await expect(list(page)).toHaveAttribute("data-current", "beat");
  await page.getByTestId("v3-check-choose").click();
  await expect(page.getByTestId("v3-check-bpm-confirm")).toHaveText("Use 88 BPM, F minor");
  await page.getByTestId("v3-check-bpm-confirm").click();
  await expect(list(page)).toHaveAttribute("data-current", "voice");
  expect((await snap(page)).session.key).toEqual({ tonic: "F", mode: "minor", explicit: true });
  await expect(page.getByTestId("v3-check-voice-key")).toHaveText("Tuned to F minor, from your beat.");

  // Clean, then Tuned again: the song's key comes back onto both tuners, with no picker.
  await page.getByTestId("v3-check-clean").click();
  await expect(page.getByTestId("v3-check-clean")).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("v3-check-tuned").click();
  await expect(page.getByTestId("v3-check-tuned")).toHaveAttribute("aria-checked", "true");
  const s = await snap(page);
  expect(tunerKey(named(s, "Lead vocal"))).toEqual({ key: F, scale: MINOR });
  expect(tunerKey(named(s, "Lead vocal · Takes"))).toEqual({ key: F, scale: MINOR });
  await expect(page.getByTestId("v3-check-voice-key")).toHaveText("Tuned to F minor, from your beat.");
});

test("beat: Hear the scale is off on No key; it plays the beat and the scale, leaving Beat stops both, and the undo history is unchanged", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await page.getByTestId("v3-check-choose").click();
  const hear = page.getByTestId("v3-check-beat-hear");
  await expect(hear).toHaveText("▶ Hear the scale");
  await page.getByTestId("v3-check-beat-scale").selectOption("none");
  await expect(hear).toBeDisabled();
  await page.getByTestId("v3-check-beat-scale").selectOption("Minor");
  const before = await undoPoint(page);
  await hear.click();
  await expect(hear).toHaveText("■ Stop");
  await expect.poll(async () => (await snap(page)).transport.playing).toBe(true);
  // What the button asked the engine for ("preview_scale" is read-only, so it is not in the
  // command trace: the mock keeps the last start, cleared by a stop).
  const beatClipId = named(await snap(page), "Beat")!.clips[0]!.id;
  await expect.poll(() => scaleAsked(page)).toMatchObject({ tonic: "F", mode: "minor", bpm: 88, clipId: beatClipId });
  await page.getByTestId("v3-check-beat-key").selectOption("G");
  await expect.poll(() => scaleAsked(page)).toMatchObject({ tonic: "G", mode: "minor" });
  await item(page, "voice").click();
  await expect.poll(async () => (await snap(page)).transport.playing).toBe(false);
  await expect.poll(() => scaleAsked(page)).toBeNull();
  // set_transport writes log lines (machine state); the undo point stays where it was.
  expect((await undoPoint(page)).txn).toBe(before.txn);
});

test("phone: the code sets the remote up on the Lead vocal with its tuned chain on the Takes track, and stays in the workspace", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  const tracksBefore = (await snap(page)).tracks.map((t) => t.id);
  await item(page, "phone").click();
  await page.getByTestId("v3-check-show-code").click();
  await expect(page.getByTestId("v3-check-qr")).toBeVisible();
  await expect(page.getByTestId("v3-check-pad-url")).toContainText("/pad#token=");
  await expect(page.getByTestId("v3-check-pair-ttl")).toContainText("Code valid for");

  const s = await snap(page);
  const lead = named(s, "Lead vocal")!;
  expect(s.loop?.engaged).toBe(true);
  expect(s.loop?.leadTrackId).toBe(lead.id);
  const takes = s.tracks.find((t) => t.id === s.loop?.takesTrackId)!;
  expect(takes.name).toBe("Lead vocal · Takes");
  expect(presetIds(takes)).toEqual(["mosh.tuned-lead", "mosh.tuned-lead", "mosh.tuned-lead"]);
  expect(takes.armed).toBe(true);
  // Pairing reuses the Takes lane the song started with: no second one.
  expect(s.tracks.map((t) => t.id)).toEqual(tracksBefore);
  expect(s.tracks.filter((t) => t.name.endsWith("· Takes"))).toHaveLength(1);
  await noBooth(page);
  await expect(page.getByTestId("v3-arrangement")).toBeVisible();
});

test("the checklist can be dismissed and reopened from the File menu and the Start button; dismissed survives a reload", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await page.getByTestId("v3-check-skip-beat").click();
  await page.getByTestId("v3-check-dismiss").click();
  await expect(list(page)).toHaveCount(0);
  await expect(page.getByTestId("v3-arrangement")).toBeVisible();
  await expect(page.getByTestId("v3-start-trigger")).toHaveAttribute("aria-pressed", "false");

  await page.getByTestId("v3-file-trigger").click();
  await page.getByTestId("v3-open-checklist").click();
  await expect(list(page)).toBeVisible();
  await expect(item(page, "beat")).toHaveAttribute("data-state", "skipped");

  await page.getByTestId("v3-check-dismiss").click();
  await page.reload();
  await expect(page.getByTestId("v3-arrangement")).toBeVisible();
  // The song is still made at launch; the checklist stays away.
  await expect.poll(async () => (await snap(page))?.tracks.map((t) => t.name)).toEqual(["Beat", "Lead vocal", "Lead vocal · Takes", "Ad-libs"]);
  await expect(list(page)).toHaveCount(0);
  await noBooth(page);
  await page.getByTestId("v3-start-trigger").click();
  await expect(list(page)).toBeVisible();
  await expect(page.getByTestId("v3-start-trigger")).toHaveAttribute("aria-pressed", "true");
});

test("skipping all three shows You're set, Close puts it away, and it stays away on the next launch", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await page.getByTestId("v3-check-skip-beat").click();
  await page.getByTestId("v3-check-skip-voice").click();
  await page.getByTestId("v3-check-skip-phone").click();
  await expect(page.getByTestId("v3-check-set")).toBeVisible();
  await page.getByTestId("v3-check-close").click();
  await expect(list(page)).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("v3-arrangement")).toBeVisible();
  await expect(list(page)).toHaveCount(0);
});

test("unticking 'Set up a song when Mosh opens' survives a reload: a plain empty workspace, and the Start button still offers the song", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await page.getByTestId("v3-check-on-launch").uncheck();
  await page.reload();
  await expect(page.getByTestId("v3-arrangement")).toBeVisible();
  await expect(list(page)).toHaveCount(0);
  expect((await snap(page)).tracks).toHaveLength(0);
  await page.getByTestId("v3-start-trigger").click();
  await expect(list(page)).toBeVisible();
  await page.getByTestId("v3-check-new-song").first().click();
  await expect.poll(async () => (await snap(page)).tracks.map((t) => t.name)).toEqual(["Beat", "Lead vocal", "Lead vocal · Takes", "Ad-libs"]);
  await noBooth(page);
});

test("a session that already has tracks is left alone, and File › New Recording Song makes the song on request", async ({ page }) => {
  await bootV3(page);
  const before = (await snap(page)).tracks.map((t) => t.name);
  expect(before).not.toContain("Lead vocal");
  await expect(list(page)).toHaveCount(0);   // "set up a song when Mosh opens" is off in workspace specs
  await page.getByTestId("v3-file-trigger").click();
  await page.getByTestId("v3-new-vocal").click();
  await expect.poll(async () => (await snap(page)).tracks.map((t) => t.name)).toEqual(["Beat", "Lead vocal", "Lead vocal · Takes", "Ad-libs"]);
});

test("Hear myself is one click on the armed track, with the checklist closed, and stays in step with the checklist's switch", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  const row = (name: string) => page.getByTestId("v3-track").filter({ has: page.getByRole("button", { name: `Select track ${name}`, exact: true }) });
  const mic = "Lead vocal · Takes";   // the lane that holds the arm and the mic
  const hear = row(mic).getByTestId("v3-track-hear");
  await expect(hear).toHaveAttribute("aria-pressed", "true");
  // Only a track that is taking the mic has the switch.
  await expect(row("Beat").getByTestId("v3-track-hear")).toHaveCount(0);
  await expect(row("Lead vocal").getByTestId("v3-track-hear")).toHaveCount(0);
  await expect(row("Ad-libs").getByTestId("v3-track-hear")).toHaveCount(0);

  await page.getByTestId("v3-check-dismiss").click();
  await expect(list(page)).toHaveCount(0);
  await hear.click();
  await expect(hear).toHaveAttribute("aria-pressed", "false");
  expect(named(await snap(page), mic)!.monitor).toBe("off");
  expect(named(await snap(page), mic)!.armed).toBe(true);   // still records, just silently

  await hear.click();
  await expect(hear).toHaveAttribute("aria-pressed", "true");
  expect(named(await snap(page), mic)!.monitor).toBe("automatic");

  // The checklist's own switch reads the same state.
  await hear.click();
  await page.getByTestId("v3-start-trigger").click();
  if ((await item(page, "voice").getAttribute("aria-expanded")) !== "true") await item(page, "voice").click();
  await expect(page.getByTestId("v3-check-monitor")).toHaveText("Hear myself: Off");
});
