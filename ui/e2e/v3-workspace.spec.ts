import { expect, test } from "@playwright/test";
import { bootV3, nativeMenu } from "./helpers";

for (const width of [900, 1440]) {
  test(`V3 Settings stays readable with the light theme at ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => {
      window.localStorage.setItem("mosh.settings", JSON.stringify({
        version: 2, template: null, values: { theme: "light", colorway: "lime", startOnLaunch: false }, keyOverrides: {},
      }));
    });
    await page.goto("/");
    await expect(page.getByTestId("v3-arrangement")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.keyboard.press("Meta+Comma");
    const settings = page.getByRole("dialog", { name: "Settings", exact: true });
    await expect(settings).toBeVisible();
    await expect(settings).toHaveCSS("opacity", "1");
    const device = settings.getByRole("combobox", { name: "Engine device", exact: true });
    await expect(device).toBeVisible();
    await page.screenshot({ path: info.outputPath(`settings-${width}.png`), animations: "disabled" });
    for (const selector of [".modal-hd b", ".set-row > span", ".pop-row > span", ".pop-row select"]) {
      const elements = settings.locator(selector);
      expect(await elements.count(), selector).toBeGreaterThan(0);
      const colors = await elements.evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).color));
      expect.soft(colors, selector).toEqual(colors.map(() => "rgb(242, 238, 230)"));
    }
    const secondaryColors = await settings.locator(".pop-label, .pop-note, .set-num-val")
      .evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).color));
    expect.soft(secondaryColors).toEqual(secondaryColors.map(() => "rgb(142, 146, 142)"));
    expect.soft(await device.evaluate((node) => getComputedStyle(node).backgroundColor)).toBe("rgb(30, 36, 36)");
    await settings.getByRole("button", { name: "Close", exact: true }).click();
    await expect(settings).toHaveCount(0);
  });

  test(`ordinary V3 workspace is reachable at ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await bootV3(page);
    const tools = page.locator(".top .tools");
    expect(await tools.evaluate((node) => {
      const centers = Array.from(node.children).map((child) => { const r = child.getBoundingClientRect(); return r.y + r.height / 2; });
      return Math.max(...centers) - Math.min(...centers);
    })).toBeLessThan(2);
    await page.getByTestId("v3-add-midi").click();
    const track = page.getByTestId("v3-track").last();
    await track.getByRole("button", { name: /^Select track/ }).click();
    await expect(page.getByTestId("v3-add-midi-clip")).toBeEnabled();
    await track.getByTestId("v3-clip").dblclick();
    const roll = page.getByTestId("piano-roll");
    await expect(roll).toBeVisible();
    await expect(roll).toHaveCSS("background-color", "rgb(22, 26, 26)");
    await expect(roll).toHaveCSS("opacity", "1");
    await expect(page.locator(".modal-backdrop")).toHaveCSS("opacity", "1");
    expect(await roll.locator(".pr-head").evaluate((node) => Array.from(node.querySelectorAll("button"))
      .every((button) => button.clientWidth >= 20 && button.scrollWidth <= button.clientWidth + 1))).toBe(true);
    await page.screenshot({ path: info.outputPath(`midi-${width}.png`), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(roll).toHaveCount(0);
    const trackCount = await page.getByTestId("v3-track").count();
    await page.getByTestId("v3-rail-mixer").click();
    await expect(page.getByTestId("v3-mixer")).toBeVisible();
    await expect(page.getByTestId("channel-strip")).toHaveCount(trackCount);
    const strip = page.getByTestId("channel-strip").last();
    await expect(strip.locator(".strip-db")).toHaveCSS("white-space", "nowrap");
    await expect(strip.locator(".strip-db")).toHaveCSS("font-variant-numeric", "tabular-nums");
    const volume = strip.getByRole("slider", { name: /volume$/ });
    await volume.focus();
    await page.keyboard.press("ArrowDown");
    await expect(volume).toHaveValue("-0.5");
    await strip.getByRole("button", { name: /^Mute / }).click();
    await expect(strip.getByRole("button", { name: /^Mute / })).toHaveAttribute("aria-pressed", "true");
    await page.screenshot({ path: info.outputPath(`mixer-${width}.png`) });
    await page.getByRole("button", { name: "Back to arrangement" }).click();
    await expect(page.getByTestId("v3-arrangement")).toBeVisible();
    expect(await page.getByTestId("v3-shell").evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.keyboard.press("Meta+Comma");
    await expect(page.getByTestId("v3-settings")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("v3-settings")).toHaveCount(0);
    await page.getByTestId("v3-history").click();
    await expect(page.getByTestId("v3-history-flyout")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("v3-history-flyout")).toHaveCount(0);
  });
}

test("a click on a track header's padding selects the track; its buttons do not", async ({ page }) => {
  await bootV3(page);
  const rows = page.getByTestId("v3-track");
  const first = rows.nth(0), second = rows.nth(1);
  await first.getByRole("button", { name: /^Select track/ }).click();
  await expect(first).toHaveClass(/\bsel\b/);
  const id = (await second.getAttribute("data-track-id"))!;
  const box = (await second.getByTestId("v3-track-header").boundingBox())!;
  await page.mouse.click(box.x + box.width - 3, box.y + 3);                  // top-right corner: padding, no control there
  await expect(second).toHaveClass(/\bsel\b/);
  await expect(first).not.toHaveClass(/\bsel\b/);
  await expect(page.getByTestId("v3-inspector")).toHaveAttribute("data-track-id", id);
  // Mute on the OTHER header mutes it and leaves the selection where it is.
  const mute = first.getByRole("button", { name: "Mute" });
  await mute.click();
  await expect(mute).toHaveAttribute("aria-pressed", "true");
  await expect(second).toHaveClass(/\bsel\b/);
  await expect(first).not.toHaveClass(/\bsel\b/);
});

test("empty V3 session offers existing track and import actions", async ({ page }, info) => {
  await bootV3(page);
  await nativeMenu(page, "new_project");   // File › New Song ⌘N (the native menu bar)
  await expect(page.getByTestId("v3-track")).toHaveCount(0);
  await expect(page.getByText("Start your session")).toBeVisible();
  await page.screenshot({ path: info.outputPath("empty.png") });
  await page.getByTestId("v3-add-audio").click();
  await expect(page.getByTestId("v3-track")).toHaveCount(1);
  await page.getByTestId("v3-import-audio").click();
  await expect(page.getByTestId("v3-browser")).toBeVisible();
  await page.getByTestId("v3-rail-plugins").click();
  await expect(page.getByTestId("v3-plugins")).toBeVisible();
});


test("a note added in the shared PianoRoll lands on the clip and one undo removes it", async ({ page }) => {
  await bootV3(page);
  const bass = page.locator('[data-testid="v3-track"]').filter({ hasText: "Bass" });
  await bass.getByTestId("v3-clip").first().dblclick();
  const notes = page.getByTestId("pr-note");
  await expect(notes.first()).toBeVisible();
  const before = await notes.count();
  expect(before).toBeGreaterThan(0);                                       // anti-vacuity: a real clip
  // the grid is taller than its scroller, so pick an EMPTY point inside the visible part of it
  const spot = await page.evaluate(() => {
    const grid = document.querySelector(".pr-grid") as HTMLElement;
    const r = grid.getBoundingClientRect();
    const x = r.left + Math.min(96, r.width / 3);
    for (let y = Math.max(r.top, 0) + 8; y < Math.min(r.bottom, window.innerHeight) - 8; y += 6) {
      const el = document.elementFromPoint(x, y);
      if (el && grid.contains(el) && !el.closest(".pr-note")) return { x, y };
    }
    return null;
  });
  expect(spot).not.toBeNull();
  await page.mouse.dblclick(spot!.x, spot!.y);
  await expect(notes).toHaveCount(before + 1);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(notes).toHaveCount(before);
});

test("a .mid in the Browser's MIDI tab lands as one clip on a new MIDI track, and one undo removes it", async ({ page }) => {
  await bootV3(page);
  const tracks = page.getByTestId("v3-track");
  const clips = page.getByTestId("v3-clip");
  await expect(tracks.first()).toBeVisible();
  const tracksBefore = await tracks.count();
  const clipsBefore = await clips.count();
  // with a WAVE track selected the engine creates a MIDI track; a MIDI-capable selection would take the clip itself
  await page.locator('[data-testid="v3-track"]').filter({ hasText: "Keys" }).getByRole("button", { name: /^Select track/ }).click();
  await page.getByTestId("v3-import-audio").click();
  await page.getByTestId("v3-browser-midi").click();
  const file = page.getByTestId("v3-midi-file").first();
  await expect(file).toHaveText("riff.mid");                              // anti-vacuity: the listing is real
  await file.click();
  await expect(tracks).toHaveCount(tracksBefore + 1);
  await expect(clips).toHaveCount(clipsBefore + 1);
  await expect(tracks.last()).toContainText("riff");
  await expect(tracks.last().locator(".midi-tag")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(tracks).toHaveCount(tracksBefore);
  await expect(clips).toHaveCount(clipsBefore);
});

test("'Headphones are back' leaves the notice line by itself; its ring drains, and the pointer holds both", async ({ page }) => {
  test.setTimeout(60_000);                                      // real seconds: held past six, then two leavings
  await bootV3(page);
  const say = (text: string) => page.evaluate((t) => {
    (window as unknown as { __moshStore: { setState: (s: object) => void } }).__moshStore.setState({ lastError: t });
  }, text);
  const notice = page.getByTestId("v3-notice");
  const ring = page.getByTestId("v3-notice-ring");
  const gone = () => ring.locator("circle").evaluate((el) => parseFloat(getComputedStyle(el).strokeDashoffset));
  await say("Headphones are back — Hear myself is on");
  await expect(notice).toHaveAttribute("data-kind", "info");
  await expect(ring).toBeVisible();
  const x = page.getByTestId("v3-notice-dismiss");
  const box = (await x.boundingBox())!;
  expect([box.width, box.height]).toEqual([20, 20]);
  expect(await ring.boundingBox()).toEqual(box);
  await expect.poll(gone).toBeGreaterThan(0.2);                 // it drains…
  await notice.hover({ position: { x: 20, y: 10 } });
  await expect(ring).toHaveAttribute("data-paused", "1");
  const held = await gone();
  await page.waitForTimeout(6500);                              // …longer than its whole time, held
  expect(await gone()).toBeCloseTo(held, 2);
  await expect(notice).toBeVisible();
  await page.mouse.move(700, 500);
  await expect.poll(gone, { intervals: [100] }).toBeGreaterThan(held + 0.1);
  await expect(notice).toHaveCount(0);

  // Reduced motion: no ring, the same leaving.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await say("Headphones are back — Hear myself is on");
  await expect(notice).toBeVisible();
  await expect(ring).toBeHidden();
  await expect(notice).toHaveCount(0);

  // An error has no ring (that it stays is WorkspaceNotice.test.ts's).
  await say("Export failed");
  await expect(notice).toContainText("Export failed");
  await expect(ring).toHaveCount(0);
});

test("the leaving notice waits for a clip drag: the rows do not move under it and the clip stays on its track", async ({ page }) => {
  test.setTimeout(60_000);                                      // real seconds: the drag outlasts the note's six
  await bootV3(page);
  await page.evaluate(() => (window as unknown as { __moshStore: { setState: (s: object) => void } }).__moshStore
    .setState({ lastError: "Headphones are back — Hear myself is on" }));
  const notice = page.getByTestId("v3-notice");
  await expect(notice).toBeVisible();
  // Held near the row's lower edge, where the next row would slide up under the pointer.
  const row = page.getByTestId("v3-track").filter({ has: page.getByTestId("v3-clip") }).first();
  const id = (await row.getAttribute("data-track-id"))!;
  const clip = row.getByTestId("v3-clip").first();
  const clipId = (await clip.getAttribute("data-clip-id"))!;
  const start = Number(await clip.getAttribute("data-clip-start"));
  const box = (await clip.boundingBox())!;
  const x = box.x + Math.min(60, box.width / 2), y = box.y + box.height - 6;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 78, y, { steps: 4 });
  const top = (await row.boundingBox())!.y;
  await page.waitForTimeout(6800);
  await expect(notice).toBeVisible();
  expect((await row.boundingBox())!.y).toBe(top);
  await page.mouse.move(x + 80, y);
  await page.mouse.up();
  const moved = page.locator(`[data-testid="v3-track"][data-track-id="${id}"] [data-clip-id="${clipId}"]`);
  await expect.poll(async () => Number(await moved.getAttribute("data-clip-start"))).toBe(start + 1);   // 80 px
  await expect(notice).toHaveCount(0);                          // let go: the rest of its time, then it goes
});
