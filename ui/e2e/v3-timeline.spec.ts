import { test, expect, type Page } from "@playwright/test";
import { bootV3, clipNum, commandTrace, dragClipBy, trimClipRightBy } from "./helpers";

// V3 parity brief row 11 — zoom on the shared pxPerSec, and pointer move / trim / split through
// the same gesture table, drag commit and command seam v2 uses. At 120 BPM the default snap
// grid is a beat = 0.5 s, and 80 px = 1 s at the default zoom.

type MoshWindow = Window & { __moshStore?: { getState: () => { pxPerSec: number; snapshot?: { session: { length?: number } } } } };
const pxPerSec = (page: Parameters<typeof bootV3>[0]) =>
  page.evaluate(() => (window as unknown as MoshWindow).__moshStore!.getState().pxPerSec);

const chords = (page: Parameters<typeof bootV3>[0]) =>
  page.locator('[data-testid="v3-track"]').filter({ hasText: "Keys" }).getByTestId("v3-clip").first();

test("zoom in / out scales the lanes on the shared pxPerSec and the ruler follows", async ({ page }) => {
  await bootV3(page);
  expect(await pxPerSec(page)).toBe(80);
  const clip = chords(page);
  const before = (await clip.boundingBox())!;
  expect(Math.round(before.width)).toBe(480);                              // 6 s × 80 px (anti-vacuity)

  await page.getByTestId("v3-zoom-in").click();
  await expect.poll(() => pxPerSec(page)).toBe(100);
  await expect(page.getByTestId("v3-arrangement")).toHaveAttribute("data-px-per-sec", "100");
  await expect.poll(async () => Math.round((await clip.boundingBox())!.width)).toBe(600);
  expect(Math.round((await clip.boundingBox())!.x - before.x)).toBe(40);   // start 2 s: 160 → 200 px
  const sessionSec = await page.evaluate(() => (window as unknown as MoshWindow).__moshStore!.getState().snapshot!.session.length ?? 32);
  await expect(page.getByTestId("v3-ruler")).toHaveCSS("width", `${Math.ceil(sessionSec * 100)}px`);   // the whole session at this zoom

  await page.getByTestId("v3-zoom-out").click();
  await expect.poll(() => pxPerSec(page)).toBe(80);
  await expect.poll(async () => Math.round((await clip.boundingBox())!.width)).toBe(480);
});

test("pointer move and trim commit through move_clip / trim_clip and undo one step each", async ({ page }) => {
  await bootV3(page);
  const clip = chords(page);
  expect(await clipNum(clip, "data-clip-start")).toBe(2);
  expect(await clipNum(clip, "data-clip-length")).toBe(6);

  await dragClipBy(page, clip, 80);                                          // +1 s, on the beat grid
  await expect.poll(() => clipNum(clip, "data-clip-start")).toBe(3);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => clipNum(clip, "data-clip-start")).toBe(2);

  await trimClipRightBy(page, clip, -80);                                    // −1 s from the right edge
  await expect.poll(() => clipNum(clip, "data-clip-length")).toBe(5);
  expect(await clipNum(clip, "data-clip-start")).toBe(2);                    // a right trim keeps the start
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => clipNum(clip, "data-clip-length")).toBe(6);
});

test("Split here in the context menu splits at the pointer's snapped time and one undo rejoins", async ({ page }) => {
  await bootV3(page);
  const keys = page.locator('[data-testid="v3-track"]').filter({ hasText: "Keys" });
  const clips = keys.getByTestId("v3-clip");
  await expect(clips).toHaveCount(1);
  const b = (await clips.first().boundingBox())!;
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2, { button: "right" });
  await page.getByTestId("v3-context-split").click();
  await expect(clips).toHaveCount(2);
  expect(await clipNum(clips.nth(0), "data-clip-length")).toBe(3);          // 2 → 5 s
  expect(await clipNum(clips.nth(1), "data-clip-start")).toBe(5);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(clips).toHaveCount(1);
});

// ── the clip context menu (demo readiness, 2026-09-23) ─────────────────────────────────
// WKWebView implements neither window.confirm nor window.prompt (confirm → false, prompt → null),
// so every menu item must act without a JS dialog. Playwright auto-DISMISSES dialogs, which is
// the same answer the packaged app gets — a dialog here reads as "the item did nothing".
type FrozenWindow = Window & { __moshStore?: { getState: () => { snapshot?: { tracks: { name: string; frozen?: boolean }[] } } } };
const frozenOf = (page: Parameters<typeof bootV3>[0], name: string) =>
  page.evaluate((n) => (window as unknown as FrozenWindow).__moshStore!.getState().snapshot!.tracks.find((t) => t.name === n)?.frozen === true, name);
const openClipMenu = async (page: Parameters<typeof bootV3>[0], clip: ReturnType<Parameters<typeof bootV3>[0]["locator"]>) => {
  const b = (await clip.boundingBox())!;
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2, { button: "right" });
  const menu = page.getByTestId("v3-context");
  await expect(menu).toBeVisible();
  return menu;
};

test("context menu Delete removes the clip with no dialog, and one undo restores it", async ({ page }) => {
  const dialogs: string[] = [];
  page.on("dialog", (d) => { dialogs.push(d.type()); void d.dismiss(); });
  await bootV3(page);
  const clips = page.locator('[data-testid="v3-track"]').filter({ hasText: "Keys" }).getByTestId("v3-clip");
  await expect(clips).toHaveCount(1);
  const menu = await openClipMenu(page, clips.first());
  await menu.getByTestId("v3-context-delete").click();
  await expect(clips).toHaveCount(0);
  await expect(menu).toHaveCount(0);
  expect(dialogs).toEqual([]);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(clips).toHaveCount(1);
});

test("context menu Bounce lands a new track (mode newTrack), one undo removes it; there is no Rename", async ({ page }) => {
  await bootV3(page);
  const tracks = page.getByTestId("v3-track");
  const keys = tracks.filter({ hasText: "Keys" });
  const before = await tracks.count();
  let menu = await openClipMenu(page, keys.getByTestId("v3-clip").first());
  await menu.getByRole("button", { name: /Bounce/ }).click();
  await expect(tracks).toHaveCount(before + 1);       // the mock refuses a bounce without a mode, like the engine
  await expect(tracks.filter({ hasText: "Keys (bounce)" })).toHaveCount(1);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(tracks).toHaveCount(before);
  menu = await openClipMenu(page, keys.getByTestId("v3-clip").first());
  await expect(menu.getByTestId("v3-context-bounce")).toHaveText(/Bounce to new track/);
  await expect(menu.getByRole("button", { name: /Duplicate/ })).toBeVisible();   // the menu is populated (anti-vacuity)
  await expect(menu.getByRole("button", { name: /Rename/ })).toHaveCount(0);   // window.prompt is dead in WKWebView
});

test("context menu Freeze freezes the track, then the same row reads Unfreeze and thaws it", async ({ page }) => {
  await bootV3(page);
  const keys = page.locator('[data-testid="v3-track"]').filter({ hasText: "Keys" });
  expect(await frozenOf(page, "Keys")).toBe(false);
  let menu = await openClipMenu(page, keys.getByTestId("v3-clip").first());
  await menu.getByTestId("v3-context-freeze").click();
  await expect.poll(() => frozenOf(page, "Keys")).toBe(true);
  menu = await openClipMenu(page, keys.getByTestId("v3-clip").first());
  await expect(menu.getByTestId("v3-context-freeze")).toHaveText("Unfreeze");
  await menu.getByTestId("v3-context-freeze").click();
  await expect.poll(() => frozenOf(page, "Keys")).toBe(false);
});

// ── playhead, ruler seek, sections (2026-09-21) ─────────────────────────────────────────
type TransportWindow = Window & { __moshStore?: { getState: () => {
  pxPerSec: number; setPxPerSec: (v: number) => void; transport: { position: number };
  exec: (c: string, a?: Record<string, unknown>) => Promise<unknown>;
} } };
const position = (page: Parameters<typeof bootV3>[0]) =>
  page.evaluate(() => (window as unknown as TransportWindow).__moshStore!.getState().transport.position);
const seek = (page: Parameters<typeof bootV3>[0], sec: number) =>
  page.evaluate((s) => (window as unknown as TransportWindow).__moshStore!.getState().exec("set_transport", { position: s }), sec);

test("the playhead line follows the transport on the shared zoom, and the ruler seeks on click", async ({ page }) => {
  await bootV3(page);
  const playhead = page.getByTestId("v3-playhead");
  const marker = page.getByTestId("v3-ruler-marker");
  const lane = page.locator('[data-testid="v3-track"]').first().locator(".lane");
  const laneX = (await lane.boundingBox())!.x + 1;                       // lane CONTENT starts inside its 1 px border (where clips and grid marks are)
  // The line is 2 px wide, centred on the position (margin-left −1): x + 1 is the position.
  const headPx = async () => Math.round((await playhead.boundingBox())!.x + 1 - laneX);
  expect(await headPx()).toBe(0);                                             // parked at 0
  await seek(page, 2);
  await expect.poll(headPx).toBe(160);                                        // 2 s × 80 px
  await expect.poll(async () => Math.round((await marker.boundingBox())!.x + 5 - laneX)).toBe(160);   // the ruler marker agrees
  await page.getByTestId("v3-zoom-in").click();
  await expect.poll(headPx).toBe(200);                                        // 2 s × 100 px — zoom moves it
  await page.getByTestId("v3-zoom-out").click();
  await expect.poll(headPx).toBe(160);

  // Ruler click → seek on the beat grid (0.5 s at 120 BPM): bar 3 starts at 4 s = 320 px.
  const ruler = page.getByTestId("v3-ruler");
  await ruler.click({ position: { x: 320 + 3, y: 10 } });
  await expect.poll(() => position(page)).toBe(4);
  await expect.poll(headPx).toBe(320);

  // Under 14 px per beat cell the ruler drops its ".2 .3 .4" labels (bars stay). The lane never
  // narrows below the viewport, so the 16 s seed needs more beats to get there: 400 BPM makes
  // 107 cells, and at 20 px/s they are ~10 px each.
  await expect(ruler).toHaveAttribute("data-beat-labels", "1");
  await page.evaluate(async () => {
    const st = (window as unknown as TransportWindow).__moshStore!.getState();
    await st.exec("set_tempo", { bpm: 400 }); st.setPxPerSec(20);
  });
  await expect(ruler).toHaveAttribute("data-beat-labels", "0");
  await expect(ruler.locator(".rn.bar").first()).toHaveText("1");
  await expect(ruler.locator(".rn.beat")).toHaveCount(0);
});

test("sections render over the ruler from the snapshot and a click jumps the transport there", async ({ page }) => {
  await bootV3(page);
  const secs = page.getByTestId("v3-section");
  await expect(secs).toHaveCount(3);                                          // the seed's Intro / Verse / Hook
  await expect(secs.nth(0)).toHaveText("Intro");
  await expect(secs.nth(1)).toHaveText("Verse");
  const intro = (await secs.nth(0).boundingBox())!;
  const verse = (await secs.nth(1).boundingBox())!;
  expect(Math.round(intro.width)).toBe(320);                                  // 8 beats × 0.5 s × 80 px
  expect(Math.round(verse.width)).toBe(640);                                  // 16 beats
  expect(Math.round(verse.x - intro.x)).toBe(320);                            // Verse starts where Intro ends
  const lane = page.locator('[data-testid="v3-track"]').first().locator(".lane");
  expect(Math.round(intro.x - ((await lane.boundingBox())!.x + 1))).toBe(0);  // the strip sits on the lane scale (content origin, inside the border)
  await secs.nth(1).click();
  await expect.poll(() => position(page)).toBe(4);                            // beat 8 at 120 BPM
  await expect.poll(async () => Math.round((await page.getByTestId("v3-playhead").boundingBox())!.x + 1 - ((await lane.boundingBox())!.x + 1))).toBe(320);
});

test("mute and solo state are visible on the track header, and a muted lane sits back", async ({ page }) => {
  await bootV3(page);
  const keys = page.locator('[data-testid="v3-track"]').filter({ hasText: "Keys" });
  const mute = keys.getByRole("button", { name: "Mute" });
  await expect(mute).toHaveAttribute("aria-pressed", "false");
  const before = await mute.evaluate((el) => getComputedStyle(el).backgroundColor);
  await mute.click();
  await expect(mute).toHaveAttribute("aria-pressed", "true");
  await expect(keys).toHaveAttribute("data-mute", "true");
  await expect.poll(() => mute.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(before);   // the lit state is painted
  await expect(keys.locator(".lane")).toHaveCSS("opacity", "0.55");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(mute).toHaveAttribute("aria-pressed", "false");
  await expect(keys).not.toHaveAttribute("data-mute", "true");
});

test("one grid: lane marks, ruler ticks and the playhead share pixel columns; it shows through clips", async ({ page }) => {
  await bootV3(page);
  const lane = page.locator('[data-testid="v3-track"]').filter({ hasText: "Keys" }).locator(".lane");
  const mark = (beat: number) => lane.locator(`[data-testid="v3-lane-grid"] i[data-beat="${beat}"]`);
  const tick = (beat: number) => page.locator(`[data-testid="v3-ruler"] .tick[data-beat="${beat}"]`);
  const x = async (l: ReturnType<typeof mark>) => (await l.boundingBox())!.x;
  const clip = chords(page);
  // 120 BPM at 80 px/s: a beat is 40 px. The 2 s clip starts exactly on beat 4's mark.
  expect(await x(mark(4)) - await x(mark(0))).toBeCloseTo(160, 1);
  expect(await x(clip)).toBeCloseTo(await x(mark(4)), 1);
  expect(await x(tick(4))).toBeCloseTo(await x(mark(4)), 1);               // the ruler lines up with the lanes
  expect(await x(tick(0))).toBeCloseTo(await x(mark(0)), 1);
  await seek(page, 2);                                                      // the playhead sits on beat 4 too
  await expect.poll(async () => { const b = (await page.getByTestId("v3-playhead").boundingBox())!; return Math.abs(b.x + b.width / 2 - (await x(mark(4)) + 0.5)); }).toBeLessThan(0.6);
  // Clips draw no grid of their own; their body is translucent so the lane's marks show through
  // (Ableton-style) — the same marks, so they cannot drift.
  await expect(page.locator('[data-testid="v3-clip"] line')).toHaveCount(0);
  const clipAlpha = await clip.evaluate((el) => {
    const c = document.createElement("canvas"); c.width = c.height = 1; const g = c.getContext("2d")!;
    g.fillStyle = getComputedStyle(el).backgroundColor; g.fillRect(0, 0, 1, 1); return g.getImageData(0, 0, 1, 1).data[3];
  });
  expect(clipAlpha).toBeLessThan(64);
  // No visible lane edge (it read as a double line next to the clip border, lime when selected).
  await page.getByRole("button", { name: "Select track Keys" }).click();
  await expect(lane).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
  await expect(lane).toHaveCSS("border-bottom-color", "rgba(0, 0, 0, 0)");
  // Beat marks at 40 px, bar marks every bar; marks are 1 px and on device pixels.
  await expect(lane.locator('[data-testid="v3-lane-grid"] i.beat').first()).toBeAttached();
  expect((await mark(4).boundingBox())!.width).toBe(1);
  // Zoomed out to 20 px/s a beat is 10 px: beat marks and beat labels go, bars thin to every 2nd (40 px bars).
  await page.evaluate(() => (window as unknown as TransportWindow).__moshStore!.getState().setPxPerSec(20));
  await expect(lane.locator('[data-testid="v3-lane-grid"] i.beat')).toHaveCount(0);
  await expect(page.getByTestId("v3-ruler")).toHaveAttribute("data-beat-labels", "0");
  await expect(mark(4)).toHaveCount(0);                                     // bar 2 is skipped…
  await expect(mark(8)).toHaveCount(1);                                     // …bar 3 is kept
  await expect(page.locator('[data-testid="v3-ruler"] .rn.bar').nth(1)).toHaveText("3");
  expect(await x(tick(8))).toBeCloseTo(await x(mark(8)), 1);
});

test("one hairline separates adjacent tracks, centred in the gap between rows", async ({ page }) => {
  await bootV3(page);
  const rows = page.locator('[data-testid="v3-track"]');
  const sep = (i: number) => rows.nth(i).evaluate((el) => {
    const cs = getComputedStyle(el, "::before");
    return { content: cs.content, height: cs.height, top: cs.top };
  });
  expect((await sep(0)).content).toBe("none");                   // nothing above the first track
  const s1 = await sep(1);
  expect(s1.content).not.toBe("none");
  expect(s1.height).toBe("1px");
  // Centred in the 5 px gap: the line sits between the previous row's bottom and this row's top.
  const [a, b] = [(await rows.nth(0).boundingBox())!, (await rows.nth(1).boundingBox())!];
  const lineY = b.y + parseFloat(s1.top);
  expect(lineY).toBeGreaterThan(a.y + a.height);
  expect(lineY + 1).toBeLessThanOrEqual(b.y);
  // Nothing else in the gap: every lane is exactly its row's height (a global `.lane` height rule
  // once made lanes 4 px taller, so their grid marks poked out under the sticky headers).
  for (let i = 0; i < 3; i++) {
    const [row, lane] = [(await rows.nth(i).boundingBox())!, (await rows.nth(i).locator(".lane").boundingBox())!];
    expect(lane.height).toBe(row.height);
  }
});

test("the corner left of the ruler holds the timeline's grid, snap and zoom controls", async ({ page }) => {
  await bootV3(page);
  const corner = page.getByTestId("v3-timeline-corner");
  await expect(corner).toBeVisible();
  // The controls live here now, not in the top bar.
  await expect(corner.getByTestId("v3-zoom-in")).toBeVisible();
  await expect(corner.getByTestId("v3-zoom-out")).toBeVisible();
  await expect(page.getByTestId("v3-topbar").getByRole("button", { name: "Snap" })).toHaveCount(0);
  // It sits exactly over the track headers, so the ruler still starts where lane content does.
  const [c, hd] = [(await corner.boundingBox())!, (await page.locator('[data-testid="v3-track"] .hd').first().boundingBox())!];
  expect(Math.round(c.x)).toBe(Math.round(hd.x));
  expect(Math.round(c.width)).toBe(Math.round(hd.width));
  // Grid division: a real control over the store's snapDivision (1/4 by default).
  type W = Window & { __moshStore?: { getState: () => { snap: boolean; snapDivision: string } } };
  const st = () => page.evaluate(() => { const s = (window as unknown as W).__moshStore!.getState(); return { snap: s.snap, div: s.snapDivision }; });
  const grid = corner.getByRole("combobox", { name: "Grid" });
  await expect(grid).toHaveValue("1/4");
  await grid.selectOption("1/8");
  await expect.poll(async () => (await st()).div).toBe("1/8");
  const snap = corner.getByRole("button", { name: "Snap" });
  await expect(snap).toHaveAttribute("aria-pressed", "true");
  await snap.click();
  await expect.poll(async () => (await st()).snap).toBe(false);
  await expect(snap).toHaveAttribute("aria-pressed", "false");
  // Zoom from the corner moves the shared zoom.
  await corner.getByTestId("v3-zoom-in").click();
  await expect(page.getByTestId("v3-arrangement")).toHaveAttribute("data-px-per-sec", "100");
});

test("the header column meets the lanes and the ruler: no dead strip between them", async ({ page }) => {
  await bootV3(page);
  const row = page.locator('[data-testid="v3-track"]').first();
  const [hd, lane] = [(await row.locator(".hd").boundingBox())!, (await row.locator(".lane").boundingBox())!];
  const corner = (await page.getByTestId("v3-timeline-corner").boundingBox())!;
  const ruler = (await page.getByTestId("v3-ruler").boundingBox())!;
  const right = (b: { x: number; width: number }) => b.x + b.width;
  expect(right(hd)).toBeCloseTo(lane.x, 1);                 // header box touches its lane (was a 6 px gap)
  expect(right(corner)).toBeCloseTo(right(hd), 1);          // the corner box ends where the headers end
  expect(ruler.x).toBeCloseTo(lane.x + 1, 1);               // the ruler starts where lane content does
  expect(ruler.x - right(corner)).toBeLessThanOrEqual(1.01); // …with at most the lane's 1 px edge between
});

// ── dragging a clip to another track (friends feedback, 2026-12-01) ────────────────────
// Up and down is the track, sideways is time; one move_clip carries both, so it is one undo.
type TrackWindow = Window & { __moshStore?: { getState: () => {
  lastError: string | null; selectedTrackId: string | null;
  snapshot?: { tracks: { id: string; name: string; type: string; clips: { id: string; type: string; start: number }[] }[] };
} } };
const sessionTracks = (page: Parameters<typeof bootV3>[0]) =>
  page.evaluate(() => (window as unknown as TrackWindow).__moshStore!.getState().snapshot!.tracks
    .map((t) => ({ id: t.id, name: t.name, type: t.type, clips: t.clips.map((c) => ({ id: c.id, type: c.type, start: c.start })) })));
const trackOfClip = async (page: Parameters<typeof bootV3>[0], clipId: string) =>
  (await sessionTracks(page)).find((t) => t.clips.some((c) => c.id === clipId))?.name ?? null;
/** Press a clip, drag it to the vertical middle of `row` (and dxPx sideways), stop there. */
async function dragClipOverRow(page: Parameters<typeof bootV3>[0], clip: ReturnType<typeof chords>, row: ReturnType<typeof chords>, dxPx = 0) {
  const b = (await clip.boundingBox())!;
  const r = (await row.boundingBox())!;
  const x = b.x + b.width / 2, y = b.y + b.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dxPx, r.y + r.height / 2, { steps: 12 });
}

test("a clip dragged straight down lands on the other audio track at the same time; one undo puts it back", async ({ page }) => {
  await bootV3(page);
  // A second audio track to drag onto, made the way a user makes one.
  await page.getByTestId("v3-add-audio").click();
  const before = await sessionTracks(page);
  const from = before.find((t) => t.clips.some((c) => c.type === "wave"))!;
  const wave = from.clips.find((c) => c.type === "wave")!;
  const dest = before[before.length - 1];
  expect(dest.type).toBe("audio");
  expect(dest.clips).toHaveLength(0);                                       // anti-vacuity: it starts empty
  expect(dest.id).not.toBe(from.id);

  const clip = page.locator(`[data-testid="v3-clip"][data-clip-id="${wave.id}"]`);
  const destRow = page.locator(`[data-testid="v3-track"][data-track-id="${dest.id}"]`);
  await dragClipOverRow(page, clip, destRow);
  // Mid-drag: the ghost is in the destination row at the clip's own start, the clip dims in place.
  const ghost = destRow.getByTestId("v3-clip-ghost");
  await expect(ghost).toBeVisible();
  expect(Number(await ghost.getAttribute("data-clip-start"))).toBe(wave.start);
  await expect(destRow).toHaveAttribute("data-clip-drop", "ok");
  await expect(clip).toHaveClass(/lifted/);
  await page.mouse.up();

  await expect.poll(() => trackOfClip(page, wave.id)).toBe(dest.name);
  await expect(destRow.locator(`[data-testid="v3-clip"][data-clip-id="${wave.id}"]`)).toBeVisible();
  expect(await clipNum(destRow.locator(`[data-clip-id="${wave.id}"]`).first(), "data-clip-start")).toBe(wave.start);
  await expect(page.getByTestId("v3-clip-ghost")).toHaveCount(0);
  await expect(destRow).toHaveClass(/sel/);                                 // the selection follows the clip

  await page.keyboard.press("ControlOrMeta+z");                             // ONE undo: track and time together
  await expect.poll(() => trackOfClip(page, wave.id)).toBe(from.name);
  expect((await sessionTracks(page)).find((t) => t.id === from.id)!.clips.find((c) => c.id === wave.id)!.start).toBe(wave.start);
  expect(await sessionTracks(page)).toHaveLength(before.length);            // …and it did not also undo the new track
});

test("a diagonal drag moves the clip to the other track AND in time, as one undo step", async ({ page }) => {
  await bootV3(page);
  await page.getByTestId("v3-add-audio").click();
  const before = await sessionTracks(page);
  const from = before.find((t) => t.clips.some((c) => c.type === "wave"))!;
  const wave = from.clips.find((c) => c.type === "wave")!;
  const dest = before[before.length - 1];
  const clip = page.locator(`[data-testid="v3-clip"][data-clip-id="${wave.id}"]`);
  const destRow = page.locator(`[data-testid="v3-track"][data-track-id="${dest.id}"]`);
  await dragClipOverRow(page, clip, destRow, 80);                           // +1 s at the default zoom
  await page.mouse.up();
  await expect.poll(() => trackOfClip(page, wave.id)).toBe(dest.name);
  expect((await sessionTracks(page)).find((t) => t.id === dest.id)!.clips[0].start).toBe(wave.start + 1);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => trackOfClip(page, wave.id)).toBe(from.name);
  expect((await sessionTracks(page)).find((t) => t.id === from.id)!.clips.find((c) => c.id === wave.id)!.start).toBe(wave.start);
});

test("an audio clip dropped on a MIDI row is refused: nothing moves, no undo step, and it says why", async ({ page }) => {
  await bootV3(page);
  const before = await sessionTracks(page);
  const from = before.find((t) => t.clips.some((c) => c.type === "wave"))!;
  const wave = from.clips.find((c) => c.type === "wave")!;
  const drums = before.find((t) => t.name === "Drums")!;
  expect(drums.type).toBe("drum");                                           // anti-vacuity: Drums is a MIDI row…
  expect(drums.clips.length > 0 && drums.clips.every((c) => c.type === "midi")).toBe(true);
  expect(drums.id).not.toBe(from.id);                                        // …and not the clip's own
  const clip = page.locator(`[data-testid="v3-clip"][data-clip-id="${wave.id}"]`);
  const drumsRow = page.locator(`[data-testid="v3-track"][data-track-id="${drums.id}"]`);

  await dragClipOverRow(page, clip, drumsRow, 80);                           // sideways too: the time must not move either
  await expect(drumsRow).toHaveAttribute("data-clip-drop", "refused");
  await expect(page.getByTestId("v3-clip-ghost")).toHaveCount(0);           // no ghost in a row that will not take it
  await page.mouse.up();

  await expect(drumsRow).not.toHaveAttribute("data-clip-drop", /.+/);
  await expect.poll(() => page.evaluate(() => (window as unknown as TrackWindow).__moshStore!.getState().lastError))
    .toBe("Audio clips go on audio tracks.");
  expect(await sessionTracks(page)).toEqual(before);                        // same track, same start, everything
  expect(await clipNum(clip, "data-clip-start")).toBe(wave.start);         // the preview snapped back

  // No undo step was made: the next undo is not a move of this clip. Move it for real, then
  // one undo must return it to exactly where it began (a phantom step would need two).
  await dragClipBy(page, clip, 80);
  await expect.poll(() => clipNum(clip, "data-clip-start")).toBe(wave.start + 1);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => clipNum(clip, "data-clip-start")).toBe(wave.start);
  expect(await sessionTracks(page)).toEqual(before);
});

test("with ripple on, a vertical drag keeps the clip on its own track", async ({ page }) => {
  await bootV3(page);
  await page.getByTestId("v3-add-audio").click();
  await page.evaluate(() => (window as unknown as { __moshStore: { setState: (s: object) => void } }).__moshStore.setState({ ripple: true }));
  const before = await sessionTracks(page);
  const from = before.find((t) => t.clips.some((c) => c.type === "wave"))!;
  const wave = from.clips.find((c) => c.type === "wave")!;
  const dest = before[before.length - 1];
  const clip = page.locator(`[data-testid="v3-clip"][data-clip-id="${wave.id}"]`);
  const destRow = page.locator(`[data-testid="v3-track"][data-track-id="${dest.id}"]`);
  await dragClipOverRow(page, clip, destRow);
  await expect(page.getByTestId("v3-clip-ghost")).toHaveCount(0);
  await expect(destRow).not.toHaveAttribute("data-clip-drop", /.+/);
  await page.mouse.up();
  expect(await trackOfClip(page, wave.id)).toBe(from.name);
  expect(await sessionTracks(page)).toEqual(before);
});

// ── Friends round 2: a lane click seeks; the start marker; dragging it and the playhead ──
type StartWindow = Window & { __moshStore: { getState: () => {
  transport: { position: number; playing: boolean; recording: boolean; startMarker?: number };
  exec: (c: string, a?: Record<string, unknown>) => Promise<unknown>;
} } };
type Pg = Parameters<typeof bootV3>[0];
const tp = (page: Pg) => page.evaluate(() => (window as unknown as StartWindow).__moshStore.getState().transport);
const run = (page: Pg, command: string, args: Record<string, unknown> = {}) =>
  page.evaluate(([c, a]) => (window as unknown as StartWindow).__moshStore.getState().exec(c as string, a as Record<string, unknown>), [command, args] as const);
const transportCalls = async (page: Pg) => (await commandTrace(page)).filter((c) => c.command === "set_transport");
/** The client x of lane second `sec` at `px` per second (lane content starts inside its 1 px border). */
async function laneX(page: Pg, sec: number, px = 80): Promise<number> {
  const lane = page.locator('[data-testid="v3-track"]').first().locator(".lane");
  return (await lane.boundingBox())!.x + 1 + sec * px;
}
/** Drag `handle` to client x `toX`, grabbing it `atY` px below its top (default: its middle). */
async function drag(page: Pg, handle: ReturnType<Pg["getByTestId"]>, toX: number, steps = 12, atY?: number): Promise<void> {
  const box = (await handle.boundingBox())!;
  const y = box.y + (atY ?? box.height / 2);
  await page.mouse.move(box.x + box.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(toX, y, { steps });
  await page.mouse.up();
}

test("a plain click on an empty lane moves the playhead there, snapped like the ruler", async ({ page }) => {
  await bootV3(page);
  const keys = page.locator('[data-testid="v3-track"]').filter({ hasText: "Keys" }).locator(".lane");
  const box = (await keys.boundingBox())!;
  await page.mouse.click(await laneX(page, 1) + 7, box.y + box.height / 2);   // 1.09 s snaps to the 1 s beat
  await expect.poll(async () => (await tp(page)).position).toBe(1);
  // A click on a clip selects it and does not seek.
  const before = (await transportCalls(page)).length;
  await chords(page).click({ position: { x: 60, y: 10 } });
  expect((await transportCalls(page)).length).toBe(before);
});

// The lane click's guards: people click an empty lane to SELECT a track, mid-take too, and a
// modified click is a selection gesture. Neither may jump the playhead.
test("an empty-lane click mid-take, or with Shift / Cmd / Ctrl / Alt held, sends no set_transport", async ({ page }) => {
  await bootV3(page);
  const keys = page.locator('[data-testid="v3-track"]').filter({ hasText: "Keys" }).locator(".lane");
  const box = (await keys.boundingBox())!;
  const y = box.y + box.height / 2;
  let before = (await transportCalls(page)).length;
  for (const modifier of ["Shift", "Meta", "Control", "Alt"] as const) {
    await page.keyboard.down(modifier);
    await page.mouse.click(await laneX(page, 1) + 7, y);
    await page.keyboard.up(modifier);
  }
  expect((await transportCalls(page)).slice(before)).toEqual([]);
  expect((await tp(page)).position).toBe(0);
  // Anti-vacuity: the same spot, clicked plainly, does seek (it is empty lane, not a clip).
  await page.mouse.click(await laneX(page, 1) + 7, y);
  await expect.poll(async () => (await tp(page)).position).toBe(1);
  await run(page, "set_transport", { position: 0 });

  await run(page, "set_transport", { action: "record" });
  await expect.poll(async () => (await tp(page)).recording).toBe(true);
  before = (await transportCalls(page)).length;
  await page.mouse.click(await laneX(page, 1) + 7, y);
  // The click still selects the track; it just does not seek.
  await expect(page.getByTestId("v3-inspector")).toHaveAttribute("data-track-id",
    (await page.locator('[data-testid="v3-track"]').filter({ hasText: "Keys" }).getAttribute("data-track-id"))!);
  expect((await transportCalls(page)).slice(before)).toEqual([]);
  expect((await tp(page)).recording).toBe(true);
  await run(page, "set_transport", { action: "stop" });
});

test("the start marker sits on the ruler, distinct from the green playhead; dragging it stopped moves both in one command", async ({ page }) => {
  await bootV3(page);
  const marker = page.getByTestId("v3-start-marker");
  await expect(marker).toBeVisible();
  // Not the accent green: the marker's flag is the text colour.
  const flag = await marker.evaluate((el) => getComputedStyle(el, "::after").backgroundColor);
  const accent = await page.getByTestId("v3-playhead").evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(flag).not.toBe(accent);
  // Stopped, the two handles overlap and the playhead's (z 7, 12 px) covers the lower part
  // of the 20 px start marker: the marker is grabbed by its top, which only it occupies.
  let before = (await transportCalls(page)).length;
  await drag(page, marker, await laneX(page, 3), 12, 3);
  let calls = (await transportCalls(page)).slice(before);
  expect(calls.map((c) => c.args)).toEqual([{ position: 3 }]);              // one, on release
  await expect.poll(async () => (await tp(page)).position).toBe(3);
  expect((await tp(page)).startMarker).toBe(3);
  await expect.poll(async () => Number(await marker.getAttribute("data-sec"))).toBe(3);
  // The playhead's own handle, stopped: the same single {position}.
  before = (await transportCalls(page)).length;
  await drag(page, page.getByTestId("v3-ruler-marker"), await laneX(page, 4));
  calls = (await transportCalls(page)).slice(before);
  expect(calls.map((c) => c.args)).toEqual([{ position: 4 }]);
  await expect.poll(async () => Number(await marker.getAttribute("data-sec"))).toBe(4);
});

test("the start marker is a keyboard slider: arrows move it one grid step, Home to the start", async ({ page }) => {
  await bootV3(page);
  const marker = page.getByRole("slider", { name: "Start marker" });
  await expect(marker).toHaveAttribute("tabindex", "0");
  await run(page, "set_transport", { position: 2 });
  await expect.poll(async () => Number(await marker.getAttribute("aria-valuenow"))).toBe(2);
  await marker.focus();
  const before = (await transportCalls(page)).length;
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await tp(page)).startMarker).toBeGreaterThan(2);
  await page.keyboard.press("Home");
  await expect.poll(async () => (await tp(page)).startMarker).toBe(0);
  const calls = (await transportCalls(page)).slice(before);
  expect(calls).toHaveLength(2);
  expect(calls[1].args).toEqual({ position: 0 });
});

test("while playing, a click on the start marker without dragging seeks there, like the ruler", async ({ page }) => {
  await bootV3(page);
  await run(page, "set_transport", { position: 2 });
  await run(page, "set_transport", { action: "play" });
  await expect.poll(async () => (await tp(page)).position).toBeGreaterThan(2.3);   // the playhead's handle has moved off it
  const marker = page.getByTestId("v3-start-marker");
  const box = (await marker.boundingBox())!;
  const before = (await transportCalls(page)).length;
  await page.mouse.click(box.x + box.width / 2, box.y + 3);
  const calls = (await transportCalls(page)).slice(before);
  expect(calls).toHaveLength(1);
  expect(calls[0].args).toEqual({ position: 2 });                            // snapped: "back at the start"
  await run(page, "set_transport", { action: "stop" });
});

test("while playing: dragging the marker moves only the return point; dragging the playhead jumps playback, throttled, and keeps the marker", async ({ page }) => {
  await bootV3(page);
  await run(page, "set_transport", { position: 1 });
  await run(page, "set_transport", { action: "play" });
  await expect.poll(async () => (await tp(page)).playing).toBe(true);
  // Where the two handles overlap the playhead's is on top; wait for playback to move it.
  await expect.poll(async () => (await tp(page)).position).toBeGreaterThan(1.3);
  // The marker: one {marker} on release, playback carries on.
  let before = (await transportCalls(page)).length;
  await drag(page, page.getByTestId("v3-start-marker"), await laneX(page, 5));
  let calls = (await transportCalls(page)).slice(before);
  expect(calls.map((c) => c.args)).toEqual([{ marker: 5 }]);
  expect((await tp(page)).playing).toBe(true);
  await expect.poll(async () => (await tp(page)).startMarker).toBe(5);
  // The playhead: seeks keep the marker; a 40-step drag sends a handful, never one per move.
  // The handle is 12 px wide and moving: at 80 px/s it has left the pointer 75 ms after it was
  // measured, and a slow CI runner then pressed the bare ruler. Zoomed out it stays put for 0.6 s.
  await page.evaluate(() => (window as unknown as { __moshStore: { getState: () => { setPxPerSec: (v: number) => void } } }).__moshStore.getState().setPxPerSec(10));
  await expect(page.getByTestId("v3-arrangement")).toHaveAttribute("data-px-per-sec", "10");
  before = (await transportCalls(page)).length;
  await drag(page, page.getByTestId("v3-ruler-marker"), await laneX(page, 10, 10), 40);
  calls = (await transportCalls(page)).slice(before);
  expect(calls.length).toBeGreaterThanOrEqual(1);
  expect(calls.length).toBeLessThan(20);
  for (const c of calls) expect(c.args).toMatchObject({ keepMarker: true });
  expect(calls.at(-1)!.args).toEqual({ position: 10, keepMarker: true });
  expect((await tp(page)).startMarker).toBe(5);
  await run(page, "set_transport", { action: "stop" });
  await expect.poll(async () => (await tp(page)).position).toBe(5);         // Stop returns to the marker
});

test("while recording nothing on the ruler drags", async ({ page }) => {
  await bootV3(page);
  await run(page, "set_transport", { action: "record" });
  await expect.poll(async () => (await tp(page)).recording).toBe(true);
  await expect(page.getByTestId("v3-start-marker")).toHaveAttribute("data-disabled", "1");
  await expect(page.getByTestId("v3-ruler-marker")).toHaveAttribute("data-disabled", "1");
  await expect.poll(async () => (await tp(page)).position).toBeGreaterThan(0.5);   // the playhead's handle has left the marker
  const before = (await transportCalls(page)).length;
  await drag(page, page.getByTestId("v3-start-marker"), await laneX(page, 6));
  expect((await transportCalls(page)).slice(before)).toEqual([]);
  expect((await tp(page)).startMarker).toBe(0);
  await run(page, "set_transport", { action: "stop" });
});

// ── two fingers zoom the timeline (friends round 3, v3/timelineZoom.ts) ────────────────────
// Chromium sends a trackpad pinch as ctrl + wheel (real input events here); the packaged app's
// WKWebView sends GestureEvents, which Chromium does not have, so those are dispatched.

/** Where things are drawn at a client x: the second under it on the ruler and on a lane, and
 *  the second the first clip's left edge claims to be at (its own label says where it is). */
const under = (page: Page, clientX: number) => page.evaluate((x) => {
  const px = Number(document.querySelector('[data-testid="v3-arrangement"]')!.getAttribute("data-px-per-sec"));
  const ruler = document.querySelector('[data-testid="v3-ruler"]')!.getBoundingClientRect();
  const lane = document.querySelector('[data-testid="v3-track"] .lane')!.getBoundingClientRect();
  const clip = document.querySelector('[data-testid="v3-clip"]')!;
  const tracks = document.querySelector(".v3-shell .tracks")!;
  return {
    px, ruler: (x - ruler.left) / px, lane: (x - lane.left - 1) / px,
    clipError: clip.getBoundingClientRect().left - (lane.left + 1 + Number(clip.getAttribute("data-clip-start")) * px),
    scrollLeft: tracks.scrollLeft, scrollTop: tracks.scrollTop, maxScroll: tracks.scrollWidth - tracks.clientWidth,
    pageScale: window.visualViewport!.scale, dpr: window.devicePixelRatio,
  };
}, clientX);
const frames = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
const scrollTo = async (page: Page, left: number) => {
  await page.evaluate((x) => { document.querySelector(".v3-shell .tracks")!.scrollLeft = x; }, left);
  await frames(page);
};
const pinch = async (page: Page, deltaY: number, times: number) => {
  await page.keyboard.down("Control");
  for (let i = 0; i < times; i++) await page.mouse.wheel(0, deltaY);
  await page.keyboard.up("Control");
  await frames(page);
};
/** Off by less than a pixel and a half at this zoom (scrollLeft may be rounded). */
const samePlace = (a: { ruler: number; lane: number; px: number }, sec: number) => {
  expect(Math.abs(a.ruler - sec) * a.px).toBeLessThan(1.5);
  expect(Math.abs(a.lane - sec) * a.px).toBeLessThan(1.5);
};

test("a pinch over the lanes zooms around the pointer, and the page itself never zooms", async ({ page }) => {
  await bootV3(page);
  await scrollTo(page, 300);
  const lane = (await page.locator('[data-testid="v3-track"] .lane').nth(1).boundingBox())!;
  const x = 800, y = lane.y + 30;
  await page.mouse.move(x, y);
  const before = await under(page, x);
  expect(before.scrollLeft).toBe(300);
  await pinch(page, -6, 12);                                    // out with the fingers: in
  const zoomed = await under(page, x);
  expect(zoomed.px).toBeGreaterThan(before.px * 1.8);
  samePlace(zoomed, before.ruler);
  expect(Math.abs(zoomed.clipError)).toBeLessThan(1);
  await pinch(page, 6, 6);
  const back = await under(page, x);
  expect(back.px).toBeLessThan(zoomed.px);
  samePlace(back, before.ruler);
  expect([back.pageScale, back.dpr]).toEqual([before.pageScale, before.dpr]);
  // The same over the ruler.
  const ruler = (await page.getByTestId("v3-ruler").boundingBox())!;
  await page.mouse.move(x, ruler.y + 10);
  await pinch(page, -6, 5);
  const onRuler = await under(page, x);
  expect(onRuler.px).toBeGreaterThan(back.px);
  samePlace(onRuler, before.ruler);
});

test("⌘ + scroll zooms at the pointer; a plain two-finger swipe still scrolls both ways", async ({ page }) => {
  await bootV3(page);
  const lane = (await page.locator('[data-testid="v3-track"] .lane').nth(1).boundingBox())!;
  await page.mouse.move(700, lane.y + 30);
  await page.mouse.wheel(240, 0);
  await expect.poll(async () => (await under(page, 700)).scrollLeft).toBe(240);
  expect((await under(page, 700)).px).toBe(80);
  await page.waitForTimeout(300);                               // a new movement, not the swipe's inertia
  const before = await under(page, 700);
  await page.keyboard.down("Meta");
  for (let i = 0; i < 5; i++) await page.mouse.wheel(0, -40);
  await page.keyboard.up("Meta");
  await frames(page);
  const zoomed = await under(page, 700);
  expect(zoomed.px).toBeGreaterThan(120);
  samePlace(zoomed, before.ruler);
  await page.waitForTimeout(300);
  await page.mouse.wheel(-100, 0);
  await expect.poll(async () => Math.round((await under(page, 700)).scrollLeft)).toBe(Math.round(zoomed.scrollLeft - 100));
  expect((await under(page, 700)).px).toBe(zoomed.px);
});

test("WebKit's pinch (gesture events) does the same, never jumps on the way, and stops cleanly at both ends", async ({ page }) => {
  await bootV3(page);
  await scrollTo(page, 500);
  const at = await under(page, 760);
  // One change per frame, and the picture read back after each commit: the second under the
  // pointer never moves by more than the rounding of scrollLeft, on the ruler or the lanes.
  const worst = await page.evaluate(async ({ x, sec }) => {
    const target = document.querySelector('[data-testid="v3-track"] .lane')!;
    const fire = (type: string, scale: number) => {
      const e = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { scale, clientX: x, clientY: 0 });
      target.dispatchEvent(e);
      return e.defaultPrevented;
    };
    let off = 0, prevented = fire("gesturestart", 1);
    const read = () => {
      const px = Number(document.querySelector('[data-testid="v3-arrangement"]')!.getAttribute("data-px-per-sec"));
      for (const el of [document.querySelector('[data-testid="v3-ruler"]')!, document.querySelector('[data-testid="v3-track"] .lane')!]) {
        off = Math.max(off, Math.abs((x - el.getBoundingClientRect().left) - sec * px));
      }
    };
    for (let i = 1; i <= 90; i++) {
      prevented = fire("gesturechange", 1 + 1.6 * Math.sin((i / 90) * Math.PI)) && prevented;
      // Registered after the zoom's own frame callback, so it reads the frame being painted.
      await new Promise<void>((done) => requestAnimationFrame(() => { read(); done(); }));
    }
    prevented = fire("gestureend", 1) && prevented;
    return { off, prevented };
  }, { x: 760, sec: at.ruler });
  expect(worst.prevented).toBe(true);
  expect(worst.off).toBeLessThan(2.1);                          // the lane's 1 px edge + rounding
  expect((await under(page, 760)).px).toBeCloseTo(80, 6);

  const pinchTo = (scale: number) => page.evaluate(async (s) => {
    const target = document.querySelector('[data-testid="v3-track"] .lane')!;
    for (const [type, v] of [["gesturestart", 1], ["gesturechange", s], ["gestureend", s]] as const) {
      target.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { scale: v, clientX: 760, clientY: 0 }));
    }
    await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  }, scale);
  await pinchTo(50);
  const top = await under(page, 760);
  expect(top.px).toBe(400);
  await pinchTo(3);                                             // against the end: nothing moves
  expect(await under(page, 760)).toEqual(top);
  await pinchTo(0.0001);
  const out = await under(page, 760);
  expect(out.px).toBe(3);                                       // a four-minute song in 720 px
  expect(out.maxScroll).toBe(0);                                // lanes no wider than the view: nothing to scroll
  expect(out.scrollLeft).toBe(0);
  await expect(page.getByTestId("v3-ruler")).toHaveAttribute("data-beat-labels", "0");
  const labels = await page.locator('[data-testid="v3-ruler"] .rn.bar').evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => [r.left, r.right]));
  for (let i = 1; i < labels.length; i++) expect(labels[i]![0]).toBeGreaterThan(labels[i - 1]![1]);
  await pinchTo(0.5);
  expect(await under(page, 760)).toEqual(out);
});

test("a pinch that starts on a bar number carries on when the zoom takes that number away, and ends", async ({ page }) => {
  await bootV3(page);
  // A press there is the ruler's, not the mark's, so no mark is ever a gesture's first node.
  const hit = await page.locator('[data-testid="v3-ruler"] .rn.beat').nth(3).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return (document.elementFromPoint(r.left + 1, r.top + 4) as HTMLElement).dataset.testid;
  });
  expect(hit).toBe("v3-ruler");
  // And if the first node does go away, the pinch is still heard (WebKit keeps sending to it).
  const mid = await page.evaluate(async () => {
    const two = () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    const mark = [...document.querySelectorAll('[data-testid="v3-ruler"] .rn.beat')].find((e) => e.getBoundingClientRect().left > 600)!;
    const x = mark.getBoundingClientRect().left + 1;
    const fire = (type: string, scale: number) => mark.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { scale, clientX: x, clientY: 0 }));
    fire("gesturestart", 1);
    for (const s of [0.8, 0.6, 0.4, 0.3]) { fire("gesturechange", s); await two(); }
    const gone = !mark.isConnected;
    fire("gesturechange", 0.25); await two();
    fire("gestureend", 0.25); await two();
    return { x, gone };
  });
  expect(mid.gone).toBe(true);                                  // anti-vacuity: the beat labels did go
  expect(await pxPerSec(page)).toBeCloseTo(20, 6);
  // The pinch is over: ⌘ + scroll at another place zooms there.
  await page.evaluate(() => (window as unknown as { __moshStore: { getState: () => { setPxPerSec: (v: number) => void } } }).__moshStore.getState().setPxPerSec(200));
  await scrollTo(page, 2000);
  const lane = (await page.locator('[data-testid="v3-track"] .lane').nth(1).boundingBox())!;
  await page.mouse.move(900, lane.y + 30);
  const before = await under(page, 900);
  await page.keyboard.down("Meta");
  for (let i = 0; i < 4; i++) await page.mouse.wheel(0, -40);
  await page.keyboard.up("Meta");
  await frames(page);
  const zoomed = await under(page, 900);
  expect(zoomed.px).toBeGreaterThan(250);
  samePlace(zoomed, before.ruler);
});

for (const uiScale of [0.8, 1.2, 1.4]) test(`at UI scale ${uiScale} the second under the pointer still stays there`, async ({ page }) => {
  await bootV3(page);
  await page.evaluate((s) => { (document.documentElement.style as CSSStyleDeclaration & { zoom: string }).zoom = String(s); }, uiScale);
  await page.evaluate(() => (window as unknown as { __moshStore: { getState: () => { setPxPerSec: (v: number) => void } } }).__moshStore.getState().setPxPerSec(100));
  await scrollTo(page, 700);
  // Read from the drawn ticks, which is what the singer sees: where they are says which second.
  const tickSec = (x: number) => page.evaluate((at) => {
    const t = [...document.querySelectorAll('[data-testid="v3-ruler"] .tick')]
      .map((e) => ({ beat: Number((e as HTMLElement).dataset.beat), x: e.getBoundingClientRect().left })).sort((a, b) => a.beat - b.beat);
    const a = t[0]!, b = t.at(-1)!;
    return { sec: (a.beat + ((at - a.x) / (b.x - a.x)) * (b.beat - a.beat)) / 2, pxPerSec: (2 * (b.x - a.x)) / (b.beat - a.beat) };   // 120 BPM
  }, x);
  const lane = (await page.locator('[data-testid="v3-track"] .lane').nth(1).boundingBox())!;
  const x = 700;
  await page.mouse.move(x, lane.y + 20);
  const before = await tickSec(x);
  expect(before.pxPerSec).toBeCloseTo(100 * uiScale, 0);        // anti-vacuity: drawn at the UI scale
  await pinch(page, -6, 14);
  const zoomed = await tickSec(x);
  expect(zoomed.pxPerSec).toBeGreaterThan(before.pxPerSec * 2);
  expect(Math.abs(zoomed.sec - before.sec) * zoomed.pxPerSec).toBeLessThan(3);   // window px
});

test("over the track headers the lanes' left edge stays put; a clip drag in progress is not zoomed under", async ({ page }) => {
  await bootV3(page);
  await scrollTo(page, 400);
  const lane = (await page.locator('[data-testid="v3-track"] .lane').nth(1).boundingBox())!;
  const left = (await page.locator(".v3-shell .ruler-clip").boundingBox())!.x;
  const first = (await under(page, left)).ruler;
  await page.mouse.move(left - 60, lane.y + 30);
  await pinch(page, -6, 8);
  const zoomed = await under(page, left);
  expect(zoomed.px).toBeGreaterThan(110);
  samePlace(zoomed, first);

  await page.evaluate(() => (window as unknown as { __moshStore: { getState: () => { setPxPerSec: (v: number) => void } } }).__moshStore.getState().setPxPerSec(80));
  await scrollTo(page, 0);
  const box = (await chords(page).boundingBox())!;
  await page.mouse.move(box.x + 100, box.y + 30);
  await page.mouse.down();
  await page.mouse.move(box.x + 180, box.y + 30, { steps: 4 });
  await pinch(page, -6, 8);
  expect(await pxPerSec(page)).toBe(80);
  await page.mouse.up();
  await expect.poll(() => clipNum(chords(page), "data-clip-start")).toBe(3);   // the drag's own +1 s
  await page.mouse.move(box.x + 180, box.y + 31);
  await pinch(page, -6, 8);
  expect(await pxPerSec(page)).toBeGreaterThan(110);
});

for (const action of ["play", "record"]) test(`the timeline can be pinched during ${action}, and the playhead stays on its second`, async ({ page }) => {
  await bootV3(page);
  await page.evaluate((a) => (window as unknown as { __moshStore: { getState: () => { exec: (c: string, a: object) => Promise<unknown> } } }).__moshStore.getState().exec("set_transport", { action: a }), action);
  const lane = (await page.locator('[data-testid="v3-track"] .lane').nth(1).boundingBox())!;
  await page.mouse.move(700, lane.y + 30);
  const before = await under(page, 700);
  await pinch(page, -6, 10);
  const zoomed = await under(page, 700);
  expect(zoomed.px).toBeGreaterThan(130);
  samePlace(zoomed, before.ruler);
  const gap = await page.evaluate(() => {
    const line = document.querySelector('[data-testid="v3-playhead"]')!.getBoundingClientRect();
    const handle = document.querySelector('[data-testid="v3-ruler-marker"]')!.getBoundingClientRect();
    return Math.abs(line.left + line.width / 2 - (handle.left + handle.width / 2));
  });
  expect(gap).toBeLessThan(1.5);
  expect((await page.evaluate(() => (window as unknown as { __moshStore: { getState: () => { transport: { playing: boolean; recording: boolean } } } }).__moshStore.getState().transport))[action === "record" ? "recording" : "playing"]).toBe(true);
});

test("zoomed far out, a narrow clip still has a middle to move it by", async ({ page }) => {
  await bootV3(page);
  await page.evaluate(() => (window as unknown as { __moshStore: { getState: () => { setPxPerSec: (v: number) => void } } }).__moshStore.getState().setPxPerSec(3));
  const clip = chords(page);
  const box = (await clip.boundingBox())!;
  expect(Math.round(box.width)).toBe(18);                                   // 6 s × 3 px
  await page.mouse.move(box.x + 6, box.y + 40);                             // inside the old 7 px trim zone
  await page.mouse.down();
  await page.mouse.move(box.x + 21, box.y + 40, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => clipNum(clip, "data-clip-start")).toBe(7);        // 2 s + 15 px
  expect(await clipNum(clip, "data-clip-length")).toBe(6);                  // moved, not trimmed
});
