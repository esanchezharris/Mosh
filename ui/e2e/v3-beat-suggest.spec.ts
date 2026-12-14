import { test, expect, type Page } from "@playwright/test";
import { bootV3Start } from "./helpers";

// The first-beat pop-up (ui/src/v3/BeatSuggestModal.tsx + beatSuggestStore.ts): the first
// beat that comes into a song is listened to, and a dialog proposes its tempo and key.
// Against the in-memory mock on a fresh-install session (?mockSeed=fresh: the recording
// template Beat / Lead vocal / Lead vocal · Takes / Ad-libs, no audio yet), with the
// first-run checklist CLOSED unless a test says otherwise: while its Beat step is open the
// checklist takes the drop for itself and shows the same form inline.
//
// The mock has no audio to listen to: detect_clip_analysis answers the tempo written in a
// dropped file's name ("88bpm"), else 120, and F minor unless the name carries a key. What
// a real beat sounds like to the estimator is an owner row (VERIFICATION START-key).

type Snap = {
  session: { tempo: number; key: { tonic: string; mode: string; explicit?: boolean } };
  tracks: { id: string; name: string; frozen?: boolean;
    clips: { id: string; name: string; type: string; start: number }[];
    plugins?: { index: number; type: string; params: { index: number; value: number }[] }[] }[];
  transport: { loopStart: number; loopEnd: number; looping: boolean };
};
type Store = { getState: () => {
  snapshot: Snap; snapTime: (t: number) => number;
  exec: (c: string, a?: Record<string, unknown>) => Promise<{ ok: boolean }>; refresh: () => Promise<void>;
} };
const snap = (page: Page): Promise<Snap> =>
  page.evaluate(() => (window as unknown as { __moshStore: Store }).__moshStore.getState().snapshot);
const run = (page: Page, command: string, args: Record<string, unknown> = {}) => page.evaluate(async ({ command, args }) => {
  const store = (window as unknown as { __moshStore: Store }).__moshStore.getState();
  const r = await store.exec(command, args);
  await store.refresh();
  return r.ok;
}, { command, args });
const undo = (page: Page) => run(page, "undo");
const named = (s: Snap, name: string) => s.tracks.find((t) => t.name === name)!;
const clipCounts = (s: Snap) => Object.fromEntries(s.tracks.map((t) => [t.name, t.clips.length]));
/** The AutoTune's Key and Scale on a track, as menu positions (Key 0..11; Scale 0 Chromatic, 1 Major, 2 Minor). */
const tunerKey = (t: Snap["tracks"][number]) => {
  const tuner = (t.plugins ?? []).find((p) => p.type === "moshAutoTune");
  const at = (index: number, count: number) => Math.round((tuner?.params.find((p) => p.index === index)?.value ?? -1) * (count - 1));
  return tuner ? { key: at(0, 12), scale: at(1, 3) } : null;
};
const F = 5, G = 7, MINOR = 2, MAJOR = 1;

const modal = (page: Page) => page.getByTestId("v3-beat-suggest");
const line = (page: Page) => page.getByTestId("v3-beat-suggest-line");
const accept = (page: Page) => page.getByTestId("v3-beat-suggest-accept");
const keep = (page: Page) => page.getByTestId("v3-beat-suggest-keep");
const errbar = (page: Page) => page.locator(".v2-errbar");
/** A row by its exact track name ("Lead vocal" is also the start of "Lead vocal · Takes"). */
async function row(page: Page, name: string) {
  return page.locator(`[data-testid="v3-track"][data-track-id="${named(await snap(page), name).id}"]`);
}

/** A fresh song with the checklist put away: the plain workspace. */
async function bootClosed(page: Page, opts: { fault?: string } = {}): Promise<Snap> {
  await bootV3Start(page, { seed: "fresh", ...opts });
  await page.getByTestId("v3-check-dismiss").click();
  await expect(page.getByTestId("v3-checklist")).toHaveCount(0);
  const s = await snap(page);
  expect(s.tracks.map((t) => t.name)).toEqual(["Beat", "Lead vocal", "Lead vocal · Takes", "Ad-libs"]);
  expect(s.tracks.every((t) => t.clips.length === 0)).toBe(true);
  return s;
}

/** Drop files at a viewport point, on the element under it (as a real drag does). */
async function dropAt(page: Page, x: number, y: number, files: string[]): Promise<void> {
  await page.evaluate(({ x, y, files }) => {
    const dt = new DataTransfer();
    for (const name of files) dt.items.add(new File([new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0])], name, { type: "audio/wav" }));
    const el = document.elementFromPoint(x, y) ?? document.body;
    for (const type of ["dragenter", "dragover", "drop"]) {
      el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true, clientX: x, clientY: y }));
    }
  }, { x, y, files });
}
/** A point on a row's lane, and proof that it really is on that row. */
async function lanePoint(page: Page, name: string, px = 300): Promise<{ x: number; y: number }> {
  const r = await row(page, name);
  const lane = (await r.locator(".lane").boundingBox())!;
  const x = lane.x + px, y = lane.y + lane.height / 2;
  const onRow = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("[data-track-id]")?.getAttribute("data-track-id") ?? null, { x, y });
  expect(onRow, `x=${x} is on the ${name} row`).toBe(await r.getAttribute("data-track-id"));
  return { x, y };
}
/** Drop files on a track's lane and wait until the first one is on that track. */
async function dropOnLane(page: Page, track: string, files: string[]): Promise<void> {
  const before = named(await snap(page), track).clips.length;
  const at = await lanePoint(page, track);
  await dropAt(page, at.x, at.y, files);
  await expect.poll(async () => named(await snap(page), track).clips.length).toBe(before + 1);
}

test("the first beat dropped on the Beat lane asks once: Suggested 88 BPM, F minor; listening changes nothing; a second beat is silent", async ({ page }) => {
  const before = await bootClosed(page);
  await dropOnLane(page, "Beat", ["night 88bpm.wav"]);

  await expect(modal(page)).toHaveCount(1);
  await expect(page.getByRole("dialog", { name: "Your beat's tempo and key" })).toBeVisible();
  await expect(line(page)).toHaveText("Suggested: 88 BPM, F minor.");
  await expect(page.getByTestId("v3-beat-suggest-file")).toHaveText("night 88bpm.wav");
  await expect(page.getByTestId("v3-beat-suggest-bpm")).toHaveValue("88");
  await expect(page.getByTestId("v3-beat-suggest-key")).toHaveValue("F");
  await expect(page.getByTestId("v3-beat-suggest-scale")).toHaveValue("Minor");
  await expect(accept(page)).toHaveText("Use 88 BPM, F minor");
  await expect(keep(page)).toHaveText("Keep current");
  await expect(keep(page)).toBeFocused();                 // the choice that changes nothing
  // The lanes whose tuning will follow are named; the beat is on Beat, which is not tuned.
  await expect(page.getByTestId("v3-beat-suggest-tuner")).toHaveText("The tuning on Lead vocal and Lead vocal · Takes follows this key.");
  await expect(page.getByTestId("v3-beat-suggest-tuned")).toHaveCount(0);

  // It landed on Beat, where it was dropped, and listening changed nothing else.
  let s = await snap(page);
  expect(clipCounts(s)).toEqual({ Beat: 1, "Lead vocal": 0, "Lead vocal · Takes": 0, "Ad-libs": 0 });
  expect(s.session).toMatchObject({ tempo: before.session.tempo, key: { explicit: false } });
  expect(tunerKey(named(s, "Lead vocal"))).toEqual(tunerKey(named(before, "Lead vocal")));

  await keep(page).click();
  await expect(modal(page)).toHaveCount(0);

  // A second beat on the same track: no pop-up. (Waited for by the clip landing.)
  await dropOnLane(page, "Beat", ["other 140bpm.wav"]);
  s = await snap(page);
  expect(named(s, "Beat").clips).toHaveLength(2);
  await expect(modal(page)).toHaveCount(0);
  expect(s.session.tempo).toBe(before.session.tempo);
  await expect(errbar(page)).toHaveCount(0);
});

test("Accept sets the tempo, the song's key and the tuner on Lead and Takes; one undo takes tempo and tuner back, the key stays; a second removes the beat", async ({ page }) => {
  const before = await bootClosed(page);
  const tunerBefore = tunerKey(named(before, "Lead vocal"));
  expect(tunerBefore).not.toEqual({ key: F, scale: MINOR });
  await dropOnLane(page, "Beat", ["night 88bpm.wav"]);
  await expect(accept(page)).toHaveText("Use 88 BPM, F minor");
  await accept(page).click();
  await expect(modal(page)).toHaveCount(0);

  let s = await snap(page);
  expect(s.session.tempo).toBe(88);
  expect(s.session.key).toEqual({ tonic: "F", mode: "minor", explicit: true });
  expect(tunerKey(named(s, "Lead vocal"))).toEqual({ key: F, scale: MINOR });
  expect(tunerKey(named(s, "Lead vocal · Takes"))).toEqual({ key: F, scale: MINOR });
  // No loop change from the pop-up.
  expect(s.transport).toMatchObject({ looping: before.transport.looping, loopStart: before.transport.loopStart, loopEnd: before.transport.loopEnd });
  await expect(errbar(page)).toHaveCount(0);

  // The beat is on the Beat track and confirmed: the checklist's Beat step is done.
  await page.getByTestId("v3-start-trigger").click();
  await expect(page.getByTestId("v3-check-item-beat")).toHaveAttribute("data-state", "done");
  await expect(page.getByTestId("v3-checklist")).toHaveAttribute("data-current", "voice");

  expect(await undo(page)).toBe(true);
  s = await snap(page);
  expect(s.session.tempo).toBe(before.session.tempo);
  expect(tunerKey(named(s, "Lead vocal"))).toEqual(tunerBefore);
  expect(tunerKey(named(s, "Lead vocal · Takes"))).toEqual(tunerBefore);
  expect(s.session.key).toEqual({ tonic: "F", mode: "minor", explicit: true });   // a preference: it stays
  expect(named(s, "Beat").clips).toHaveLength(1);
  await expect(page.getByTestId("v3-check-item-beat")).toHaveAttribute("data-state", "todo");

  expect(await undo(page)).toBe(true);
  expect(named(await snap(page), "Beat").clips).toHaveLength(0);
});

for (const [how, close] of [
  ["Keep current", (page: Page) => keep(page).click()],
  ["Esc", (page: Page) => page.keyboard.press("Escape")],
  ["the scrim", (page: Page) => page.getByTestId("v3-beat-suggest-scrim").click({ position: { x: 8, y: 8 } })],
] as const) {
  test(`${how} changes nothing and leaves no undo step; the checklist's Beat step then shows the same suggestion`, async ({ page }) => {
    await bootClosed(page);
    await dropOnLane(page, "Beat", ["night 88bpm.wav"]);
    await expect(line(page)).toHaveText("Suggested: 88 BPM, F minor.");
    const shown = await snap(page);
    await close(page);
    await expect(modal(page)).toHaveCount(0);
    expect(await snap(page)).toEqual(shown);

    // Handed over, not confirmed: the Beat step is still to do and offers the same Use.
    await page.getByTestId("v3-start-trigger").click();
    await expect(page.getByTestId("v3-checklist")).toHaveAttribute("data-current", "beat");
    await expect(page.getByTestId("v3-check-item-beat")).toHaveAttribute("data-state", "todo");
    await expect(page.getByTestId("v3-check-tempo-line")).toHaveText("Suggested: 88 BPM, F minor.");
    await expect(page.getByTestId("v3-check-bpm-confirm")).toHaveText("Use 88 BPM, F minor");
    expect(await snap(page)).toEqual(shown);

    // The import is still the newest undo step: one undo removes the beat, nothing else.
    expect(await undo(page)).toBe(true);
    const s = await snap(page);
    expect(named(s, "Beat").clips).toHaveLength(0);
    expect(s.session).toEqual(shown.session);
  });
}

test("÷2 and an edited key are what Accept applies", async ({ page }) => {
  await bootClosed(page);
  await dropOnLane(page, "Beat", ["night 88bpm.wav"]);
  await page.getByTestId("v3-beat-suggest-half").click();
  await expect(page.getByTestId("v3-beat-suggest-bpm")).toHaveValue("44");
  await expect(accept(page)).toHaveText("Use 44 BPM, F minor");
  await page.getByTestId("v3-beat-suggest-key").selectOption("G");
  await page.getByTestId("v3-beat-suggest-scale").selectOption("Major");
  await expect(accept(page)).toHaveText("Use 44 BPM, G major");
  expect((await snap(page)).session.tempo).toBe(120);     // editing the form runs nothing
  await accept(page).click();
  await expect(modal(page)).toHaveCount(0);
  const s = await snap(page);
  expect(s.session.tempo).toBe(44);
  expect(s.session.key).toEqual({ tonic: "G", mode: "major", explicit: true });
  expect(tunerKey(named(s, "Lead vocal"))).toEqual({ key: G, scale: MAJOR });
  expect(tunerKey(named(s, "Lead vocal · Takes"))).toEqual({ key: G, scale: MAJOR });
});

test("a key heard by a hair (?mockFault=key-unsure): the line asks, the menus still fill, and Accept writes that key everywhere; both menus stay editable", async ({ page }) => {
  await bootClosed(page, { fault: "key-unsure" });
  await dropOnLane(page, "Beat", ["night 88bpm.wav"]);
  await expect(line(page)).toHaveText("Suggested: 88 BPM. Not sure about the key. Sounds like F minor?");
  await expect(page.getByTestId("v3-beat-suggest-key")).toHaveValue("F");
  await expect(page.getByTestId("v3-beat-suggest-scale")).toHaveValue("Minor");
  await expect(accept(page)).toHaveText("Use 88 BPM, F minor");
  await accept(page).click();
  await expect(modal(page)).toHaveCount(0);
  const s = await snap(page);
  expect(s.session.key).toEqual({ tonic: "F", mode: "minor", explicit: true });
  expect(tunerKey(named(s, "Lead vocal"))).toEqual({ key: F, scale: MINOR });
  expect(tunerKey(named(s, "Lead vocal · Takes"))).toEqual({ key: F, scale: MINOR });
  // The checklist's Beat step now reads the accepted key, and both menus are live.
  await page.getByTestId("v3-file-trigger").click();
  await page.getByTestId("v3-open-checklist").click();
  await page.getByTestId("v3-check-item-beat").click();
  await expect(page.getByTestId("v3-check-beat-key")).toHaveValue("F");
  await expect(page.getByTestId("v3-check-beat-scale")).toHaveValue("Minor");
  await expect(page.getByTestId("v3-check-beat-key")).toBeEnabled();
  await expect(page.getByTestId("v3-check-beat-scale")).toBeEnabled();
});

test("Hear the scale: off on No key; plays the beat and the scale over it; Keep current stops both; the undo history is unchanged", async ({ page }) => {
  await bootClosed(page);
  await dropOnLane(page, "Beat", ["night 88bpm.wav"]);
  const hear = page.getByTestId("v3-beat-suggest-hear");
  await expect(hear).toHaveText("▶ Hear the scale");
  await page.getByTestId("v3-beat-suggest-scale").selectOption("none");
  await expect(hear).toBeDisabled();
  await page.getByTestId("v3-beat-suggest-scale").selectOption("Minor");
  const undoPoint = () => page.evaluate(async () => {
    const store = (window as unknown as { __moshStore: { getState: () => { exec: (c: string, a: object) => Promise<{ data?: { currentTxn?: string } }> } } }).__moshStore.getState();
    return (await store.exec("get_command_log", { limit: 500 })).data?.currentTxn ?? null;
  });
  const before = await undoPoint();
  const playing = () => page.evaluate(() => !!(window as unknown as { __moshStore: { getState: () => { snapshot: { transport: { playing?: boolean } } } } }).__moshStore.getState().snapshot.transport.playing);
  // "preview_scale" is read-only, so not in the command trace: the mock keeps the last start
  // the UI sent, and its stop clears it (bridge.mock.ts).
  const asked = () => page.evaluate(() =>
    (window as unknown as { __moshScalePreview?: Record<string, unknown> | null }).__moshScalePreview ?? null);
  await hear.click();
  await expect(hear).toHaveText("■ Stop");
  await expect.poll(playing).toBe(true);
  const clipId = named(await snap(page), "Beat").clips[0].id;
  await expect.poll(asked).toMatchObject({ tonic: "F", mode: "minor", bpm: 88, clipId });
  await page.getByTestId("v3-beat-suggest-scale").selectOption("Major");
  await expect.poll(asked).toMatchObject({ tonic: "F", mode: "major" });
  await keep(page).click();
  await expect(modal(page)).toHaveCount(0);
  await expect.poll(playing).toBe(false);
  await expect.poll(asked).toBeNull();
  expect(await undoPoint()).toBe(before);
  expect((await snap(page)).session.tempo).toBe(120);      // nothing was accepted
});

test("a file name with no tempo in it: what was heard drives the suggestion, not the name and not the session", async ({ page }) => {
  await bootClosed(page);
  expect(await run(page, "set_tempo", { bpm: 100 })).toBe(true);
  await dropOnLane(page, "Beat", ["my beat.wav"]);
  // The mock's listener hears 120 in a file that names no tempo; the session is at 100.
  await expect(line(page)).toHaveText("Suggested: 120 BPM, F minor.");
  await expect(accept(page)).toHaveText("Use 120 BPM, F minor");
  expect((await snap(page)).session.tempo).toBe(100);
  await accept(page).click();
  await expect(modal(page)).toHaveCount(0);
  expect((await snap(page)).session).toMatchObject({ tempo: 120, key: { tonic: "F", mode: "minor", explicit: true } });
});

test("no key heard (?mockFault=key-fail): tempo only, and the tuner and the song's key are left alone", async ({ page }) => {
  const before = await bootClosed(page, { fault: "key-fail" });
  await dropOnLane(page, "Beat", ["night 88bpm.wav"]);
  await expect(line(page)).toHaveText("Suggested: 88 BPM. Couldn't hear a key.");
  await expect(page.getByTestId("v3-beat-suggest-scale")).toHaveValue("none");
  await expect(page.getByTestId("v3-beat-suggest-key")).toBeEnabled();   // the key is never locked by the scale
  await expect(accept(page)).toHaveText("Use 88 BPM");
  await expect(page.getByTestId("v3-beat-suggest-tuner")).toHaveCount(0);
  await accept(page).click();
  await expect(modal(page)).toHaveCount(0);
  const s = await snap(page);
  expect(s.session.tempo).toBe(88);
  expect(s.session.key).toEqual(before.session.key);
  expect(tunerKey(named(s, "Lead vocal"))).toEqual(tunerKey(named(before, "Lead vocal")));
});

test("a slow listen (?mockFault=analysis-slow): the pop-up says it is listening and nothing can be accepted, then it proposes", async ({ page }) => {
  await bootClosed(page, { fault: "analysis-slow" });
  await dropOnLane(page, "Beat", ["night 88bpm.wav"]);
  await expect(modal(page)).toHaveAttribute("data-phase", "listening");
  await expect(line(page)).toHaveText("Listening to your beat…");
  await expect(accept(page)).toBeDisabled();
  await expect(page.getByTestId("v3-beat-suggest-bpm")).toBeDisabled();
  await expect(keep(page)).toBeEnabled();
  // The answer arrives by itself (no fixed wait: the assertion polls for it).
  await expect(modal(page)).toHaveAttribute("data-phase", "ready");
  await expect(line(page)).toHaveText("Suggested: 88 BPM, F minor.");
  await expect(accept(page)).toBeEnabled();
});

test("Keep current during a slow listen closes it for good: the late answer goes to the checklist's Beat step, not back on screen", async ({ page }) => {
  await bootClosed(page, { fault: "analysis-slow" });
  await dropOnLane(page, "Beat", ["night 88bpm.wav"]);
  await expect(modal(page)).toHaveAttribute("data-phase", "listening");
  await keep(page).click();
  await expect(modal(page)).toHaveCount(0);
  // The workspace is usable while the beat is still being listened to.
  await page.getByTestId("v3-start-trigger").click();
  await expect(page.getByTestId("v3-checklist")).toHaveAttribute("data-current", "beat");
  // The late answer lands in the Beat step (this is what waits for it)…
  await expect(page.getByTestId("v3-check-tempo-line")).toHaveText("Suggested: 88 BPM, F minor.");
  // …and did not bring the pop-up back.
  await expect(modal(page)).toHaveCount(0);
  expect((await snap(page)).session).toMatchObject({ tempo: 120, key: { explicit: false } });
});

test("later audio is silent: a vocal on another track after the beat was kept as it is", async ({ page }) => {
  await bootClosed(page);
  await dropOnLane(page, "Beat", ["night 88bpm.wav"]);
  await keep(page).click();
  await expect(modal(page)).toHaveCount(0);
  await dropOnLane(page, "Ad-libs", ["adlib 95bpm Gmin.wav"]);
  await expect(modal(page)).toHaveCount(0);
  expect((await snap(page)).session).toMatchObject({ tempo: 120, key: { explicit: false } });
});

test("several files at once: only the first is asked about", async ({ page }) => {
  await bootClosed(page);
  await dropOnLane(page, "Beat", ["first 88bpm.wav", "second 140bpm Gmin.wav"]);
  await expect.poll(async () => (await snap(page)).tracks.length).toBe(5);   // the second file got its own track
  await expect(modal(page)).toHaveCount(1);
  await expect(page.getByTestId("v3-beat-suggest-file")).toHaveText("first 88bpm.wav");
  await expect(line(page)).toHaveText("Suggested: 88 BPM, F minor.");
  await keep(page).click();
  await expect(modal(page)).toHaveCount(0);                // and the second never asks
  // Both imports were one undo step.
  expect(await undo(page)).toBe(true);
  const s = await snap(page);
  expect(s.tracks).toHaveLength(4);
  expect(named(s, "Beat").clips).toHaveLength(0);
});

test("a first beat dropped on the tuned Lead vocal lane lands there and the pop-up says to move it", async ({ page }) => {
  await bootClosed(page);
  await dropOnLane(page, "Lead vocal", ["night 88bpm.wav"]);
  await expect(line(page)).toHaveText("Suggested: 88 BPM, F minor.");
  await expect(page.getByTestId("v3-beat-suggest-tuned")).toHaveText("The beat is on Lead vocal, which is tuned — drag it to its own track.");
  // Not the Beat track: Accept sets the song, and the checklist's Beat step stays to do.
  await accept(page).click();
  await expect(modal(page)).toHaveCount(0);
  expect((await snap(page)).session.tempo).toBe(88);
  await page.getByTestId("v3-start-trigger").click();
  await expect(page.getByTestId("v3-check-item-beat")).toHaveAttribute("data-state", "todo");
});

test("a first beat dropped on the empty space under the tracks gets its own track and still asks", async ({ page }) => {
  await bootClosed(page);
  const at = await lanePoint(page, "Beat");
  const area = (await page.locator(".tracks").boundingBox())!;
  const last = (await page.getByTestId("v3-track").last().boundingBox())!;
  const y = last.y + last.height + 30;
  expect(y).toBeLessThan(area.y + area.height);
  await dropAt(page, at.x, y, ["night 88bpm.wav"]);
  await expect(page.getByTestId("v3-track")).toHaveCount(5);
  await expect(line(page)).toHaveText("Suggested: 88 BPM, F minor.");
  expect(named(await snap(page), "Beat").clips).toHaveLength(0);
  await expect(page.getByTestId("v3-beat-suggest-tuned")).toHaveCount(0);
});

test("the import undone while the pop-up is open: it closes by itself", async ({ page }) => {
  await bootClosed(page);
  await dropOnLane(page, "Beat", ["night 88bpm.wav"]);
  await expect(modal(page)).toHaveCount(1);
  expect(await undo(page)).toBe(true);
  expect(named(await snap(page), "Beat").clips).toHaveLength(0);
  await expect(modal(page)).toHaveCount(0);
});

test("the sample browser's Import button: a first beat brought in that way asks too, and the next import is silent", async ({ page }) => {
  const before = await bootClosed(page);
  await (await row(page, "Beat")).getByRole("button", { name: "Select track Beat", exact: true }).click();
  await page.getByTestId("v3-import-audio").click();
  const browser = page.getByTestId("v3-browser");
  const sample = (file: string) => browser.getByTestId("sample-row").filter({ hasText: file });
  await sample("kick.wav").getByRole("button", { name: "Import" }).click();

  await expect(modal(page)).toHaveCount(1);
  await expect(page.getByTestId("v3-beat-suggest-file")).toHaveText("kick.wav");
  // No tempo in the name: the mock's listener hears 120, which is also the session's tempo.
  await expect(line(page)).toHaveText("Suggested: 120 BPM, F minor.");
  let s = await snap(page);
  expect(named(s, "Beat").clips.map((c) => c.name)).toEqual(["kick"]);   // the selected track, which takes audio
  await accept(page).click();
  await expect(modal(page)).toHaveCount(0);
  s = await snap(page);
  expect(s.session).toMatchObject({ tempo: before.session.tempo, key: { tonic: "F", mode: "minor", explicit: true } });
  expect(tunerKey(named(s, "Lead vocal"))).toEqual({ key: F, scale: MINOR });
  // One undo takes the tuner back (the tempo did not change); the import is the step before.
  expect(await undo(page)).toBe(true);
  s = await snap(page);
  expect(tunerKey(named(s, "Lead vocal"))).toEqual(tunerKey(named(before, "Lead vocal")));
  expect(named(s, "Beat").clips).toHaveLength(1);

  await sample("snare.wav").getByRole("button", { name: "Import" }).click();
  await expect.poll(async () => named(await snap(page), "Beat").clips.length).toBe(2);
  await expect(modal(page)).toHaveCount(0);
});

test("a row dragged out of the sample browser onto the Beat lane asks as a dropped file does", async ({ page }) => {
  await bootClosed(page);
  await page.getByTestId("v3-import-audio").click();
  const browser = page.getByTestId("v3-browser");
  const sampleRow = browser.getByTestId("sample-row").filter({ hasText: "kick.wav" });
  await expect(sampleRow).toBeVisible();
  const at = await lanePoint(page, "Beat", 120);          // the open browser narrows the lanes
  const fire = (events: string[]) => page.evaluate(({ x, y, events }) => {
    const el = document.elementFromPoint(x, y) ?? document.body;
    for (const type of events) el.dispatchEvent(new DragEvent(type, { dataTransfer: new DataTransfer(), bubbles: true, cancelable: true, clientX: x, clientY: y }));
  }, { ...at, events });
  await sampleRow.dispatchEvent("dragstart", { dataTransfer: await page.evaluateHandle(() => new DataTransfer()) });
  await fire(["dragover", "drop"]);
  await sampleRow.dispatchEvent("dragend");
  await expect.poll(async () => named(await snap(page), "Beat").clips.length).toBe(1);
  await expect(modal(page)).toHaveCount(1);
  await expect(page.getByTestId("v3-beat-suggest-file")).toHaveText("kick.wav");
  await expect(line(page)).toHaveText("Suggested: 120 BPM, F minor.");
});

test("with the checklist's Beat step open a drop on a lane lands where it is dropped; on the Beat lane the step reads it inline, never a pop-up", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await expect(page.getByTestId("v3-checklist")).toHaveAttribute("data-current", "beat");
  // On Ad-libs: the workspace's drop, on that lane. Not the beat, and no pop-up either (the
  // open step owns the first beat).
  await dropOnLane(page, "Ad-libs", ["chop.wav"]);
  await expect(page.getByTestId("v3-check-tempo")).toHaveCount(0);
  await expect(modal(page)).toHaveCount(0);
  // On the Beat lane: where it was dropped, and the step listens to it as the beat.
  await dropOnLane(page, "Beat", ["night 88bpm.wav"]);
  await expect(page.getByTestId("v3-check-tempo-line")).toHaveText("Suggested: 88 BPM, F minor.");
  await expect(page.getByTestId("v3-check-bpm-confirm")).toHaveText("Use 88 BPM, F minor");
  await expect(modal(page)).toHaveCount(0);
  await expect(page.locator(".scrim")).toHaveCount(0);
  expect(clipCounts(await snap(page))).toEqual({ Beat: 1, "Lead vocal": 0, "Lead vocal · Takes": 0, "Ad-libs": 1 });
});

test("with the Beat step open the sample browser's Import is the checklist's beat too: on the Beat track, its inline card, no pop-up", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await expect(page.getByTestId("v3-checklist")).toHaveAttribute("data-current", "beat");
  // Another track is selected: an ordinary Import would land there.
  await (await row(page, "Ad-libs")).getByRole("button", { name: "Select track Ad-libs", exact: true }).click();
  await page.getByTestId("v3-import-audio").click();
  const browser = page.getByTestId("v3-browser");
  await browser.getByTestId("sample-row").filter({ hasText: "kick.wav" }).getByRole("button", { name: "Import" }).click();
  await expect(page.getByTestId("v3-check-tempo-line")).toHaveText("Suggested: 120 BPM, F minor.");
  await expect(modal(page)).toHaveCount(0);
  expect(clipCounts(await snap(page))).toEqual({ Beat: 1, "Lead vocal": 0, "Lead vocal · Takes": 0, "Ad-libs": 0 });
  // The step's own Use settles it: the checklist does not keep asking for a beat.
  await page.getByTestId("v3-check-bpm-confirm").click();
  await expect(page.getByTestId("v3-check-item-beat")).toHaveAttribute("data-state", "done");
  await expect(modal(page)).toHaveCount(0);
  const s = await snap(page);
  expect(s.session.key).toMatchObject({ tonic: "F", mode: "minor", explicit: true });
  expect(tunerKey(named(s, "Lead vocal"))).toEqual({ key: F, scale: MINOR });
});

test("with the Beat step open a row dragged out of the sample browser is the checklist's beat, wherever it is let go", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await expect(page.getByTestId("v3-checklist")).toHaveAttribute("data-current", "beat");
  await page.getByTestId("v3-import-audio").click();
  const sampleRow = page.getByTestId("v3-browser").getByTestId("sample-row").filter({ hasText: "kick.wav" });
  await expect(sampleRow).toBeVisible();
  const at = await lanePoint(page, "Ad-libs", 120);
  await sampleRow.dispatchEvent("dragstart", { dataTransfer: await page.evaluateHandle(() => new DataTransfer()) });
  await page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y) ?? document.body;
    for (const type of ["dragover", "drop"]) el.dispatchEvent(new DragEvent(type, { dataTransfer: new DataTransfer(), bubbles: true, cancelable: true, clientX: x, clientY: y }));
  }, at);
  await sampleRow.dispatchEvent("dragend");
  await expect(page.getByTestId("v3-check-tempo-line")).toHaveText("Suggested: 120 BPM, F minor.");
  await expect(modal(page)).toHaveCount(0);
  expect(clipCounts(await snap(page))).toEqual({ Beat: 1, "Lead vocal": 0, "Lead vocal · Takes": 0, "Ad-libs": 0 });
});

test("a first beat dropped on a track header asks too", async ({ page }) => {
  await bootClosed(page);
  const header = (await (await row(page, "Beat")).locator(".hd").boundingBox())!;
  await dropAt(page, header.x + 12, header.y + header.height / 2, ["night 88bpm.wav"]);
  await expect.poll(async () => named(await snap(page), "Beat").clips.length).toBe(1);
  await expect(modal(page)).toHaveCount(1);
  await expect(line(page)).toHaveText("Suggested: 88 BPM, F minor.");
});

test("a song is asked once: after the first beat (on a track of its own), a loop on the still-empty Beat lane is silent", async ({ page }) => {
  await bootClosed(page);
  const at = await lanePoint(page, "Beat");
  const last = (await page.getByTestId("v3-track").last().boundingBox())!;
  await dropAt(page, at.x, last.y + last.height + 30, ["night 88bpm.wav"]);
  await expect(line(page)).toHaveText("Suggested: 88 BPM, F minor.");
  await accept(page).click();
  await expect(modal(page)).toHaveCount(0);
  expect(named(await snap(page), "Beat").clips).toHaveLength(0);
  await dropOnLane(page, "Beat", ["loop 140bpm Gmin.wav"]);
  await expect.poll(async () => named(await snap(page), "Beat").clips.length).toBe(1);
  await expect(modal(page)).toHaveCount(0);
  const s = await snap(page);
  expect(s.session).toMatchObject({ tempo: 88, key: { tonic: "F", mode: "minor", explicit: true } });   // what was accepted stands
});

test("a take already on the Takes lane does not silence the first beat dropped on a track of its own", async ({ page }) => {
  const before = await bootClosed(page);
  // A scratch take, as recording leaves it: a wave clip on the Takes lane.
  expect(await run(page, "import_clip", { file: "/Users/you/take 1.wav", trackId: named(before, "Lead vocal · Takes").id, startSeconds: 0 })).toBe(true);
  expect(named(await snap(page), "Lead vocal · Takes").clips).toHaveLength(1);
  const at = await lanePoint(page, "Beat");
  const last = (await page.getByTestId("v3-track").last().boundingBox())!;
  await dropAt(page, at.x, last.y + last.height + 30, ["night 88bpm.wav"]);
  await expect(page.getByTestId("v3-track")).toHaveCount(5);
  await expect(line(page)).toHaveText("Suggested: 88 BPM, F minor.");
});

test("a beat dropped together with a file that is skipped: the note about the skipped file is still there once the beat has been heard", async ({ page }) => {
  await bootClosed(page);
  const at = await lanePoint(page, "Beat");
  await page.evaluate(({ x, y }) => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0])], "night 88bpm.wav", { type: "audio/wav" }));
    dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], "cover.png", { type: "image/png" }));
    const el = document.elementFromPoint(x, y) ?? document.body;
    for (const type of ["dragenter", "dragover", "drop"]) {
      el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true, clientX: x, clientY: y }));
    }
  }, at);
  await expect(line(page)).toHaveText("Suggested: 88 BPM, F minor.");     // the listening has answered
  await expect(errbar(page)).toContainText("cover.png");
  await keep(page).click();
  await expect(errbar(page)).toContainText("cover.png");
});
