import { test, expect, type Page } from "@playwright/test";
import { bootV3 } from "./helpers";

// Dropping audio onto the V3 workspace: where it is dropped decides where it lands, never the
// selected track (ui/src/v3/fileDrop.ts). Against the in-memory mock, whose default session
// is Drums (a drum track), Bass (an instrument track holding MIDI) and Keys (plain audio,
// one clip). The WKWebView's real drag from Finder is an owner row (VERIFICATION WS-drop):
// these tests dispatch the same DOM events at a point.

type Snap = {
  tracks: { id: string; name: string; type: string; clips: { id: string; name: string; type: string; start: number }[] }[];
};
type Store = { getState: () => {
  snapshot: Snap; snapTime: (t: number) => number; transport: { recording: boolean; position: number };
  exec: (c: string, a?: Record<string, unknown>) => Promise<{ ok: boolean }>; refresh: () => Promise<void>;
} };
const snap = (page: Page): Promise<Snap> =>
  page.evaluate(() => (window as unknown as { __moshStore: Store }).__moshStore.getState().snapshot);
const named = (s: Snap, name: string) => s.tracks.find((t) => t.name === name);
const row = (page: Page, name: string) => page.getByTestId("v3-track").filter({ hasText: name });
const veil = (page: Page) => page.getByTestId("v3-drop-veil");
const errbar = (page: Page) => page.getByTestId("v3-notice").locator(".v3-notice-text");

type Dropped = { name: string; type?: string };
/** Fire file-drag events at a viewport point, on the element under it (as a real drag does). */
async function drag(page: Page, x: number, y: number, files: Dropped[], events: string[]): Promise<void> {
  await page.evaluate(({ x, y, files, events }) => {
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(new File([new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0])], f.name, { type: f.type ?? "audio/wav" }));
    const el = document.elementFromPoint(x, y) ?? document.body;
    for (const type of events) el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true, clientX: x, clientY: y }));
  }, { x, y, files, events });
}
const hover = (page: Page, x: number, y: number, files: Dropped[]) => drag(page, x, y, files, ["dragenter", "dragover"]);
const drop = (page: Page, x: number, y: number, files: Dropped[]) => drag(page, x, y, files, ["dragenter", "dragover", "drop"]);

/** A point on a row's lane, `px` right of the lane's left edge, and the time the grid snaps it to. */
async function lanePoint(page: Page, name: string, px: number): Promise<{ x: number; y: number; time: number }> {
  const lane = (await row(page, name).locator(".lane").boundingBox())!;
  const pxPerSec = Number(await page.getByTestId("v3-arrangement").getAttribute("data-px-per-sec"));
  const time = await page.evaluate((t) => (window as unknown as { __moshStore: Store }).__moshStore.getState().snapTime(t), px / pxPerSec);
  const x = lane.x + px, y = lane.y + lane.height / 2;
  // The point must really be on this row (not under the inspector, right of the lanes).
  const onRow = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("[data-track-id]")?.getAttribute("data-track-id") ?? null, { x, y });
  expect(onRow, `x=${x} is on the ${name} row`).toBe(await row(page, name).getAttribute("data-track-id"));
  return { x, y, time };
}
const clipCounts = (s: Snap) => Object.fromEntries(s.tracks.map((t) => [t.name, t.clips.length]));

test("a file dropped on an audio track's lane lands on that track at the pointer, not on the selected track; one undo removes it", async ({ page }) => {
  await bootV3(page);
  await row(page, "Drums").getByRole("button", { name: /^Select track/ }).click();   // the selection must not matter
  const before = await snap(page);
  const at = await lanePoint(page, "Keys", 700);
  expect(at.time).toBeGreaterThan(1);

  // While the file hovers, the row is marked and the veil names it.
  await hover(page, at.x, at.y, [{ name: "take one.wav" }]);
  await expect(veil(page)).toHaveText("Add to Keys");
  await expect(row(page, "Keys")).toHaveAttribute("data-drop-target", "true");
  await expect(row(page, "Drums")).not.toHaveAttribute("data-drop-target", "true");

  await drop(page, at.x, at.y, [{ name: "take one.wav" }]);
  await expect.poll(async () => named(await snap(page), "Keys")!.clips.length).toBe(named(before, "Keys")!.clips.length + 1);
  await expect(veil(page)).toHaveCount(0);
  const after = await snap(page);
  const added = named(after, "Keys")!.clips.find((c) => c.name === "take one")!;
  expect(added.type).toBe("wave");
  expect(added.start).toBeCloseTo(at.time, 6);
  expect(named(after, "Drums")!.clips).toHaveLength(named(before, "Drums")!.clips.length);
  expect(after.tracks).toHaveLength(before.tracks.length);
  await expect(errbar(page)).toHaveCount(0);

  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => clipCounts(await snap(page))).toEqual(clipCounts(before));
});

test("a file dropped on an audio track's header lands on that track at the playhead", async ({ page }) => {
  await bootV3(page);
  await page.evaluate(async () => {
    const store = (window as unknown as { __moshStore: Store }).__moshStore.getState();
    await store.exec("set_transport", { position: 5 });
    await store.refresh();
  });
  const before = await snap(page);
  const header = (await row(page, "Keys").getByTestId("v3-track-header").boundingBox())!;
  const x = header.x + header.width - 6, y = header.y + 6;                       // the header's padding
  await hover(page, x, y, [{ name: "adlib.wav" }]);
  await expect(veil(page)).toHaveText("Add to Keys");
  await drop(page, x, y, [{ name: "adlib.wav" }]);
  await expect.poll(async () => named(await snap(page), "Keys")!.clips.length).toBe(named(before, "Keys")!.clips.length + 1);
  const playhead = await page.evaluate(() => {
    const s = (window as unknown as { __moshStore: Store }).__moshStore.getState();
    return s.snapTime(s.transport.position);
  });
  expect(playhead).toBeCloseTo(5, 6);
  expect(named(await snap(page), "Keys")!.clips.find((c) => c.name === "adlib")!.start).toBeCloseTo(playhead, 6);
});

test("a file dropped on the empty space under the tracks makes a new audio track at the pointer; one undo removes clip and track", async ({ page }) => {
  await bootV3(page);
  const before = await snap(page);
  const at = await lanePoint(page, "Keys", 500);
  const area = (await page.locator(".tracks").boundingBox())!;
  const last = (await page.getByTestId("v3-track").last().boundingBox())!;
  const y = last.y + last.height + 40;
  expect(y).toBeLessThan(area.y + area.height);

  await hover(page, at.x, y, [{ name: "my loop.wav" }]);
  await expect(veil(page)).toHaveText("New audio track");
  await expect(page.locator(".tracks")).toHaveAttribute("data-drop-target", "new");
  await drop(page, at.x, y, [{ name: "my loop.wav" }]);

  await expect(page.getByTestId("v3-track")).toHaveCount(before.tracks.length + 1);
  const after = await snap(page);
  const made = named(after, "my loop")!;
  expect(made.type).toBe("audio");
  expect(made.clips).toHaveLength(1);
  expect(made.clips[0].start).toBeCloseTo(at.time, 6);
  expect(clipCounts(after)).toMatchObject(clipCounts(before));                  // nothing landed on an existing track

  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.getByTestId("v3-track")).toHaveCount(before.tracks.length);
  expect(clipCounts(await snap(page))).toEqual(clipCounts(before));
});

test("a file dropped on a MIDI or instrument row never lands there: it gets a new audio track", async ({ page }) => {
  await bootV3(page);
  const before = await snap(page);
  for (const [i, name] of ["Drums", "Bass"].entries()) {
    const at = await lanePoint(page, name, 400);
    await hover(page, at.x, at.y, [{ name: `vox ${i}.wav` }]);
    await expect(veil(page)).toHaveText("New audio track");
    await expect(row(page, name)).not.toHaveAttribute("data-drop-target", "true");
    await drop(page, at.x, at.y, [{ name: `vox ${i}.wav` }]);
    await expect(page.getByTestId("v3-track")).toHaveCount(before.tracks.length + i + 1);
    const s = await snap(page);
    expect(named(s, name)!.clips).toHaveLength(named(before, name)!.clips.length);
    expect(named(s, name)!.clips.every((c) => c.type === "midi")).toBe(true);
    const made = named(s, `vox ${i}`)!;
    expect(made.clips).toHaveLength(1);
    expect(made.clips[0].start).toBeCloseTo(at.time, 6);
  }
});

test("several files at once: the first on the target, the others on their own new tracks at the same start, all one undo step", async ({ page }) => {
  await bootV3(page);
  const before = await snap(page);
  const at = await lanePoint(page, "Keys", 600);
  await drop(page, at.x, at.y, [{ name: "lead.wav" }, { name: "double.wav" }, { name: "notes.txt", type: "text/plain" }, { name: "harmony.wav" }]);

  await expect(page.getByTestId("v3-track")).toHaveCount(before.tracks.length + 2);
  const after = await snap(page);
  expect(named(after, "Keys")!.clips.find((c) => c.name === "lead")!.start).toBeCloseTo(at.time, 6);
  for (const name of ["double", "harmony"]) {
    expect(named(after, name)!.clips).toHaveLength(1);
    expect(named(after, name)!.clips[0].start).toBeCloseTo(at.time, 6);
  }
  expect(named(after, "Keys")!.clips).toHaveLength(named(before, "Keys")!.clips.length + 1);
  // The file that is not audio is skipped with a note; the rest landed.
  await expect(errbar(page)).toContainText("notes.txt isn't an audio file");

  await page.keyboard.press("ControlOrMeta+z");                                   // ONE undo
  await expect(page.getByTestId("v3-track")).toHaveCount(before.tracks.length);
  expect(clipCounts(await snap(page))).toEqual(clipCounts(before));
});

test("the selected track is never the target: a drop outside the arrangement makes a new audio track at bar 1", async ({ page }) => {
  await bootV3(page);
  await row(page, "Keys").getByRole("button", { name: /^Select track/ }).click();   // an audio track that WOULD accept it
  await expect(page.getByTestId("v3-inspector")).toHaveAttribute("data-track-id", (await row(page, "Keys").getAttribute("data-track-id"))!);
  await page.evaluate(async () => {
    const store = (window as unknown as { __moshStore: Store }).__moshStore.getState();
    await store.exec("set_transport", { position: 6 });                            // nor is the playhead
    await store.refresh();
  });
  const before = await snap(page);
  const inspector = (await page.getByTestId("v3-inspector").boundingBox())!;
  const x = inspector.x + inspector.width / 2, y = inspector.y + inspector.height - 20;
  await hover(page, x, y, [{ name: "elsewhere.wav" }]);
  await expect(veil(page)).toHaveText("New audio track");
  await drop(page, x, y, [{ name: "elsewhere.wav" }]);

  await expect(page.getByTestId("v3-track")).toHaveCount(before.tracks.length + 1);
  const after = await snap(page);
  expect(named(after, "Keys")!.clips).toHaveLength(named(before, "Keys")!.clips.length);
  expect(named(after, "elsewhere")!.clips.map((c) => c.start)).toEqual([0]);
});

test("while recording a drop is refused in plain words and nothing lands", async ({ page }) => {
  await bootV3(page);
  await row(page, "Keys").getByRole("button", { name: "Arm" }).click();
  await page.evaluate(async () => {
    const store = (window as unknown as { __moshStore: Store }).__moshStore.getState();
    await store.exec("set_transport", { action: "record" });
    await store.refresh();
  });
  await expect.poll(() => page.evaluate(() => (window as unknown as { __moshStore: Store }).__moshStore.getState().transport.recording)).toBe(true);
  const tracksBefore = (await snap(page)).tracks.length;
  const at = await lanePoint(page, "Drums", 600);

  await hover(page, at.x, at.y, [{ name: "late.wav" }]);
  await expect(veil(page)).toHaveText("Stop recording first, then drop the file.");
  await drop(page, at.x, at.y, [{ name: "late.wav" }]);
  await expect(errbar(page)).toHaveText("Stop recording first, then drop the file.");
  const s = await snap(page);
  expect(s.tracks).toHaveLength(tracksBefore);
  expect(s.tracks.some((t) => t.clips.some((c) => c.name === "late"))).toBe(false);
});

test("a drop on an open dialog is refused; a file that is not audio is named, and nothing lands", async ({ page }) => {
  await bootV3(page);
  const before = await snap(page);
  const at = await lanePoint(page, "Keys", 500);
  await drop(page, at.x, at.y, [{ name: "lyrics.txt", type: "text/plain" }]);
  await expect(errbar(page)).toContainText("lyrics.txt isn't an audio file");
  expect(clipCounts(await snap(page))).toEqual(clipCounts(before));

  await page.evaluate(() => (window as unknown as { __moshV3: { getState: () => { setSettingsOpen: (open: boolean) => void } } }).__moshV3.getState().setSettingsOpen(true));
  const dialog = (await page.getByRole("dialog", { name: "Settings" }).boundingBox())!;
  await drop(page, dialog.x + dialog.width / 2, dialog.y + 30, [{ name: "beat.wav" }]);
  await expect(errbar(page)).toHaveText("Close this window first, then drop the file on a track.");
  expect(clipCounts(await snap(page))).toEqual(clipCounts(before));
});

// The drag starts on a REAL sample-browser row, so the row's own dragstart announces it
// (ui/sampleBrowserUtil). The dragover and drop then carry an EMPTY DataTransfer, which is
// how WKWebView shows an in-flight drag (custom payload types are hidden until the drop):
// the hover and the landing must not depend on reading the sample type from the event.
test("a row dragged from Mosh's sample browser onto a lane follows the same rule, as an import by path", async ({ page }) => {
  await bootV3(page);
  await page.getByTestId("v3-import-audio").click();
  const browser = page.getByTestId("v3-browser");
  await expect(browser.getByTestId("sample-row").first()).toBeVisible();
  const before = await snap(page);
  const fire = (x: number, y: number, events: string[]) => page.evaluate(({ x, y, events }) => {
    const el = document.elementFromPoint(x, y) ?? document.body;
    return events.map((type) => el.dispatchEvent(new DragEvent(type, { dataTransfer: new DataTransfer(), bubbles: true, cancelable: true, clientX: x, clientY: y })));
  }, { x, y, events });
  const sampleRow = (file: string) => browser.getByTestId("sample-row").filter({ hasText: file });
  const dragSample = async (file: string, x: number, y: number) => {
    await sampleRow(file).dispatchEvent("dragstart", { dataTransfer: await page.evaluateHandle(() => new DataTransfer()) });
    await fire(x, y, ["dragover"]);
  };
  const dropSample = async (file: string, x: number, y: number) => {
    await fire(x, y, ["drop"]);
    await sampleRow(file).dispatchEvent("dragend");
  };

  // Before any row is dragged, the same empty drag is nobody's: no veil, nothing lands.
  const onKeys = await lanePoint(page, "Keys", 150)   // the open browser narrows the lanes;
  // (The veil belongs to OS file drags; an in-app drag marks the row, or the arrangement.)
  const marked = page.locator('[data-testid="v3-track"][data-drop-target], .tracks[data-drop-target]');
  await fire(onKeys.x, onKeys.y, ["dragover"]);
  await expect(marked).toHaveCount(0);
  await fire(onKeys.x, onKeys.y, ["drop"]);
  expect(clipCounts(await snap(page))).toEqual(clipCounts(before));

  await dragSample("kick.wav", onKeys.x, onKeys.y);
  await expect(row(page, "Keys")).toHaveAttribute("data-drop-target", "true");
  await dropSample("kick.wav", onKeys.x, onKeys.y);
  await expect.poll(async () => named(await snap(page), "Keys")!.clips.length).toBe(named(before, "Keys")!.clips.length + 1);
  expect(named(await snap(page), "Keys")!.clips.find((c) => c.name === "kick")!.start).toBeCloseTo(onKeys.time, 6);
  await expect(marked).toHaveCount(0);

  const onDrums = await lanePoint(page, "Drums", 100);
  await dragSample("snare.wav", onDrums.x, onDrums.y);
  await expect(page.locator(".tracks")).toHaveAttribute("data-drop-target", "new");
  await dropSample("snare.wav", onDrums.x, onDrums.y);
  await expect(page.getByTestId("v3-track")).toHaveCount(before.tracks.length + 1);
  const after = await snap(page);
  expect(named(after, "Drums")!.clips).toHaveLength(named(before, "Drums")!.clips.length);
  expect(named(after, "snare")!.clips).toHaveLength(1);

  // The drag is over: the next empty drag is nobody's again.
  await fire(onKeys.x, onKeys.y, ["dragover", "drop"]);
  expect(clipCounts(await snap(page))).toEqual(clipCounts(after));
});
