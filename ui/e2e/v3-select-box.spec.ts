import { test, expect, type Locator, type Page } from "@playwright/test";
import { bootV3, clipNum } from "./helpers";

// Owner, 2026-12-16: "when you click and drag on empty space you can create a selection box
// that selects all elements it touches". Seed, at 80 px/s: one clip each on
// Drums (0-8 s), Bass below it and Keys (2-8 s) below that.

type St = { selection: Set<string>; selectedTrackId: string | null; transport: { position: number };
  snapshot: { tracks: { id: string; name: string; clips: { id: string; start: number; length: number }[] }[] };
  exec: (c: string, a: Record<string, unknown>) => Promise<{ ok: boolean }> };
const read = <T>(page: Page, pick: (s: St) => T) => page.evaluate(
  (src) => (0, eval)(`(${src})`)((window as unknown as { __moshStore: { getState: () => St } }).__moshStore.getState()), pick.toString()) as Promise<T>;
const selected = (page: Page) => read(page, (s) => [...s.selection].sort());
const starts = (page: Page) => read(page, (s) => Object.fromEntries(s.snapshot.tracks.flatMap((t) => t.clips.map((c) => [c.id, c.start]))));
const run = (page: Page, command: string, args: Record<string, unknown>) => page.evaluate(([c, a]) =>
  (window as unknown as { __moshStore: { getState: () => St } }).__moshStore.getState().exec(c as string, a as Record<string, unknown>), [command, args] as const);

const row = (page: Page, name: string) => page.getByTestId("v3-track").filter({ hasText: name });
const clipOn = (page: Page, name: string) => row(page, name).getByTestId("v3-clip").first();
const box = (page: Page) => page.getByTestId("v3-select-box");
const mid = async (l: Locator) => { const b = (await l.boundingBox())!; return { x: b.x + b.width / 2, y: b.y + b.height / 2, b }; };

/** Press on empty Drums lane right of its clip, then go to the Keys clip's last bit: a box
 *  that touches the Drums, Bass and Keys clips and contains none of them. */
async function dragOverThree(page: Page, release = true) {
  const drums = await mid(clipOn(page, "Drums")), keys = await mid(clipOn(page, "Keys"));
  await page.mouse.move(drums.b.x + drums.b.width + 60, drums.y);
  await page.mouse.down();
  await page.mouse.move(keys.b.x + keys.b.width - 12, keys.y, { steps: 10 });
  if (release) await page.mouse.up();
}

test("dragging on empty space draws a box that selects every clip it touches, and nothing else moves", async ({ page }) => {
  await bootV3(page);
  await run(page, "set_transport", { position: 1 });
  const before = await starts(page);
  const track = await read(page, (s) => s.selectedTrackId);
  expect(await selected(page)).toEqual([]);

  await dragOverThree(page, false);
  await expect(box(page)).toBeVisible();
  await expect(clipOn(page, "Drums")).toHaveClass(/\bhl\b/);          // lit while still dragging
  await expect(clipOn(page, "Keys")).toHaveClass(/\bhl\b/);
  await page.mouse.up();
  await expect(box(page)).toHaveCount(0);

  const want = (await Promise.all(["Drums", "Bass", "Keys"].map((n) => clipOn(page, n).getAttribute("data-clip-id")))).sort();
  expect(await selected(page)).toEqual(want);
  // The click that ends a drag must not do what a click there does: seek, and clear.
  await page.waitForTimeout(100);
  expect(await selected(page)).toEqual(want);
  expect(await read(page, (s) => s.transport.position)).toBe(1);
  expect(await read(page, (s) => s.selectedTrackId)).toBe(track);
  expect(await starts(page)).toEqual(before);
});

test("a drag inside one row selects that row's clip only and does not seek; a plain click still seeks and clears", async ({ page }) => {
  await bootV3(page);
  const drums = await mid(clipOn(page, "Drums"));
  const right = drums.b.x + drums.b.width;
  await page.mouse.move(right + 80, drums.y);
  await page.mouse.down();
  await page.mouse.move(right + 20, drums.y, { steps: 4 });
  expect(await selected(page)).toEqual([]);                            // not there yet
  await page.mouse.move(right - 4, drums.y, { steps: 4 });
  await page.mouse.move(right + 40, drums.y, { steps: 4 });
  expect(await selected(page)).toEqual([]);                            // pulled back off it
  await page.mouse.move(right - 4, drums.y, { steps: 4 });
  await page.mouse.up();
  expect(await selected(page)).toEqual([await clipOn(page, "Drums").getAttribute("data-clip-id")]);
  expect(await read(page, (s) => s.transport.position)).toBe(0);

  await page.mouse.click(right + 80, drums.y);
  expect(await selected(page)).toEqual([]);
  expect(await read(page, (s) => s.transport.position)).toBeGreaterThan(8);
});

test("Escape puts the old selection back; Shift adds to it", async ({ page }) => {
  await bootV3(page);
  const drumsId = (await clipOn(page, "Drums").getAttribute("data-clip-id"))!;
  const keysId = (await clipOn(page, "Keys").getAttribute("data-clip-id"))!;
  await clipOn(page, "Drums").click();
  expect(await selected(page)).toEqual([drumsId]);

  const keys = await mid(clipOn(page, "Keys"));
  const overKeys = async () => {
    await page.mouse.move(keys.b.x + keys.b.width + 60, keys.y);
    await page.mouse.down();
    await page.mouse.move(keys.b.x + keys.b.width - 10, keys.y, { steps: 6 });
  };
  await overKeys();
  expect(await selected(page)).toEqual([keysId]);
  await page.keyboard.press("Escape");
  await expect(box(page)).toHaveCount(0);
  await page.mouse.up();
  expect(await selected(page)).toEqual([drumsId]);                     // and the release did not clear it

  await page.keyboard.down("Shift");
  await overKeys();
  await page.mouse.up();
  await page.keyboard.up("Shift");
  expect(await selected(page)).toEqual([drumsId, keysId].sort());
});

test("a box from the empty space under the rows works too", async ({ page }) => {
  await bootV3(page);
  const keys = await mid(clipOn(page, "Keys"));
  const master = (await page.getByTestId("v3-master-row").boundingBox())!;
  await page.mouse.move(keys.x, master.y + master.height + 20);
  await page.mouse.down();
  await page.mouse.move(keys.x + 40, keys.y, { steps: 12 });
  await expect(box(page)).toBeVisible();
  await page.mouse.up();
  expect(await selected(page)).toContain(await clipOn(page, "Keys").getAttribute("data-clip-id"));
  expect(await selected(page)).not.toContain(await clipOn(page, "Drums").getAttribute("data-clip-id"));
});

test("the selected clips drag together by the same distance, stop at the start, and undo in one step", async ({ page }) => {
  await bootV3(page);
  await dragOverThree(page);
  const before = await starts(page);
  const ids = await selected(page);
  expect(ids).toHaveLength(3);

  const drag = async (dx: number) => {
    const keys = await mid(clipOn(page, "Keys"));
    await page.mouse.move(keys.x, keys.y);
    await page.mouse.down();
    await page.mouse.move(keys.x + dx, keys.y, { steps: 10 });
    await page.mouse.up();
  };
  await drag(160);                                                     // +2 s
  await expect.poll(() => clipNum(clipOn(page, "Keys"), "data-clip-start")).toBe(4);
  await expect.poll(async () => { const now = await starts(page); return ids.map((id) => now[id]! - before[id]!); }).toEqual([2, 2, 2]);
  expect(await selected(page)).toEqual(ids);                           // still a group
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => starts(page)).toEqual(before);

  await drag(-400);                                                    // Drums is at 0 already: nothing can go earlier
  await page.waitForTimeout(150);
  expect(await starts(page)).toEqual(before);

  // A click, no drag, on one of them picks just that one.
  await clipOn(page, "Keys").click();
  expect(await selected(page)).toEqual([await clipOn(page, "Keys").getAttribute("data-clip-id")]);
});

test("Delete, and the right-click menu's Duplicate and Delete, act on the whole selection in one undo step", async ({ page }) => {
  await bootV3(page);
  const before = await starts(page);
  await dragOverThree(page);
  const ids = await selected(page);
  await page.keyboard.press("Delete");
  await expect.poll(async () => { const now = await starts(page); return ids.some((id) => id in now); }).toBe(false);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => starts(page)).toEqual(before);

  await dragOverThree(page);
  await clipOn(page, "Keys").click({ button: "right" });
  expect(await selected(page)).toEqual(ids);                           // a right-click keeps the group
  await expect(page.getByTestId("v3-context-delete")).toContainText("Delete 3 clips");
  await page.getByTestId("v3-context-duplicate").click();
  // The group spans 0-8 s, so every copy starts 8 s after its original.
  await expect.poll(async () => {
    const now = await starts(page);
    return Object.keys(now).filter((id) => !(id in before)).map((id) => now[id]).sort((a, b) => a! - b!);
  }).toEqual(ids.map((id) => before[id]! + 8).sort((a, b) => a - b));
  await expect.poll(async () => (await selected(page)).some((id) => ids.includes(id))).toBe(false);   // the copies are selected
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => starts(page)).toEqual(before);
});

for (const uiScale of [0.8, 1.4]) test(`at UI scale ${uiScale} the box's corner is still under the pointer`, async ({ page }) => {
  await bootV3(page);
  await page.evaluate((s) => { (document.documentElement.style as CSSStyleDeclaration & { zoom: string }).zoom = String(s); }, uiScale);
  const keys = await mid(clipOn(page, "Keys"));
  const from = { x: keys.b.x - 30, y: keys.y - 10 }, to = { x: keys.b.x + 90, y: keys.y + 12 };   // 2 s of empty lane before it
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 6 });
  const b = (await box(page).boundingBox())!;
  for (const [got, want] of [[b.x, from.x], [b.y, from.y], [b.x + b.width, to.x], [b.y + b.height, to.y]] as const)
    expect(Math.abs(got - want)).toBeLessThan(2);
  await page.mouse.up();
  expect(await selected(page)).toEqual([await clipOn(page, "Keys").getAttribute("data-clip-id")]);
});

test("held past the right edge the timeline scrolls, the box keeps its start and reaches a clip that was out of view", async ({ page }) => {
  await bootV3(page);
  const keysId = (await clipOn(page, "Keys").getAttribute("data-clip-id"))!;
  await run(page, "move_clip", { clipId: keysId, start: 10 });                         // 800 px along: past the right edge
  await expect.poll(() => clipNum(clipOn(page, "Keys"), "data-clip-start")).toBe(10);
  const scroller = page.locator(".tracks");
  const view = (await scroller.boundingBox())!;
  const lane = (await row(page, "Keys").boundingBox())!;
  const y = lane.y + lane.height / 2;
  expect((await clipOn(page, "Keys").boundingBox())!.x).toBeGreaterThan(view.x + view.width);   // anti-vacuity

  await page.mouse.move(view.x + 300, y);
  await page.mouse.down();
  await page.mouse.move(view.x + view.width + 60, y, { steps: 8 });                    // over the inspector, and held there
  await expect.poll(() => selected(page), { timeout: 15_000 }).toEqual([keysId]);
  const scrolled = await scroller.evaluate((el) => el.scrollLeft);
  expect(scrolled).toBeGreaterThan(0);
  const b = (await box(page).boundingBox())!;
  expect(b.x).toBeLessThan(view.x + 300);                                              // its start went left with the lanes
  await page.mouse.up();
  const after = await scroller.evaluate((el) => el.scrollLeft);
  await page.waitForTimeout(150);
  expect(await scroller.evaluate((el) => el.scrollLeft)).toBe(after);                  // and it stops on release
  expect(await selected(page)).toEqual([keysId]);
});

// WebKit reports the mouse button as it is when a move is HANDLED, not when it happened, so a
// quick drag that waited behind a busy app arrives as moves with no button, then the pointer-up.
const late = (page: Page, from: { x: number; y: number }, to: { x: number; y: number }, up: boolean) =>
  page.evaluate(([a, b, withUp]) => {
    const at = (type: string, p: { x: number; y: number }, buttons: number) =>
      document.elementFromPoint(p.x, p.y)!.dispatchEvent(new PointerEvent(type,
        { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: type === "pointermove" ? -1 : 0, buttons, clientX: p.x, clientY: p.y }));
    at("pointerdown", a, 1);
    at("pointermove", { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, 0);
    if (withUp) {
      at("pointerup", b, 0);
      document.elementFromPoint(a.x, a.y)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX: a.x, clientY: a.y }));
    }
  }, [from, to, up] as const);

test("a quick drag the app only got to after the button was let go still selects, and does not seek", async ({ page }) => {
  await bootV3(page);
  const keys = await mid(clipOn(page, "Keys"));
  const keysId = await clipOn(page, "Keys").getAttribute("data-clip-id");
  const from = { x: keys.b.x - 30, y: keys.y };
  const position = () => page.evaluate(() => (window as unknown as { __moshStore: { getState: () => { transport: { position: number } } } }).__moshStore.getState().transport.position);
  const before = await position();
  await late(page, from, { x: keys.b.x + 60, y: keys.y }, true);
  expect(await selected(page)).toEqual([keysId]);
  expect(await position()).toBe(before);
  await expect(box(page)).toHaveCount(0);

  // With no pointer-up at all (a scrollbar press), nothing is drawn or changed.
  await late(page, from, { x: keys.b.x + 200, y: keys.y }, false);
  await page.waitForTimeout(250);
  await expect(box(page)).toHaveCount(0);
  expect(await selected(page)).toEqual([keysId]);
  await page.mouse.move(keys.b.x + 90, keys.y + 5);
  await expect(box(page)).toHaveCount(0);
});

test("a Mac ctrl-click on a clip outside the selection opens the menu for that clip alone", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "platform", { get: () => "MacIntel" }));
  await bootV3(page);
  await dragOverThree(page);
  const drums = clipOn(page, "Drums");
  await drums.click({ position: { x: 40, y: 20 } });                                   // one clip selected
  const keys = clipOn(page, "Keys");
  const keysId = await keys.getAttribute("data-clip-id");
  await keys.dispatchEvent("pointerdown", { button: 0, buttons: 1, ctrlKey: true, pointerId: 1, pointerType: "mouse", bubbles: true });
  await keys.dispatchEvent("contextmenu", { button: 0, ctrlKey: true, bubbles: true, cancelable: true });
  expect(await selected(page)).toEqual([keysId]);
  await expect(page.getByTestId("v3-context-delete")).not.toContainText("clips");
});

test("a drag begun with Shift still held moves the whole group", async ({ page }) => {
  await bootV3(page);
  await dragOverThree(page);
  const ids = await selected(page);
  expect(ids).toHaveLength(3);
  const before = await starts(page);
  const keys = await mid(clipOn(page, "Keys"));
  await page.keyboard.down("Shift");
  await page.mouse.move(keys.x, keys.y);
  await page.mouse.down();
  await page.mouse.move(keys.x + 160, keys.y, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await expect.poll(async () => { const now = await starts(page); return ids.map((id) => now[id]! - before[id]!); }).toEqual([2, 2, 2]);
  expect(await selected(page)).toEqual(ids);
});

test("Delete in the middle of a group drag leaves nothing drawn out of place once it is undone", async ({ page }) => {
  await bootV3(page);
  await dragOverThree(page);
  const ids = await selected(page);
  const before = await starts(page);
  const keys = await mid(clipOn(page, "Keys"));
  await page.mouse.move(keys.x, keys.y);
  await page.mouse.down();
  await page.mouse.move(keys.x + 160, keys.y, { steps: 6 });
  await expect.poll(async () => clipNum(clipOn(page, "Keys"), "data-clip-start")).toBe(4);
  await page.keyboard.press("Delete");
  await expect(clipOn(page, "Keys")).toHaveCount(0);
  await page.mouse.up();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(clipOn(page, "Keys")).toHaveCount(1);
  expect(await clipNum(clipOn(page, "Keys"), "data-clip-start")).toBe(2);
  const now = await starts(page);
  for (const id of ids) expect(now[id]).toBe(before[id]);
});
