import { test, expect, type Page } from "@playwright/test";
import { bootV3 } from "./helpers";

// Right-click in the V3 workspace. The webview's own menu ("Reload", "Inspect Element") must
// never come up outside a text field: a Reload there throws the page state away mid-session.
// The arrangement has its own menu (add a track) everywhere a clip's menu is not.

const tracks = (page: Page) => page.getByTestId("v3-track");
const menu = (page: Page) => page.getByTestId("v3-context");

/** Right-click at a point and report whether the browser's default (the native menu) was
 *  prevented by the time the event finished bubbling. The probe is added to window after the
 *  app's own listeners, so it runs last. */
async function rightClickAt(page: Page, x: number, y: number): Promise<boolean> {
  await page.evaluate(() => {
    const w = window as unknown as { __ctxProbe?: boolean | null };
    w.__ctxProbe = null;
    window.addEventListener("contextmenu", (e) => { w.__ctxProbe = e.defaultPrevented; }, { once: true });
  });
  await page.mouse.click(x, y, { button: "right" });
  const seen = await page.evaluate(() => (window as unknown as { __ctxProbe?: boolean | null }).__ctxProbe);
  expect(seen, "a contextmenu event reached window").not.toBeNull();
  return seen === true;
}
const centre = async (page: Page, selector: string) => {
  const b = (await page.locator(selector).first().boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};

test("the empty space under the tracks opens the arrange menu; Add audio track adds one, one undo removes it", async ({ page }) => {
  await bootV3(page);
  const before = await tracks(page).count();
  expect(before).toBeGreaterThan(0);
  const area = (await page.locator(".tracks").boundingBox())!;
  const last = (await tracks(page).last().boundingBox())!;
  const y = last.y + last.height + 40;
  expect(y).toBeLessThan(area.y + area.height);                              // really under the rows, still inside the arrangement
  expect(await rightClickAt(page, area.x + area.width / 2, y)).toBe(true);
  await expect(menu(page)).toHaveAttribute("data-kind", "arrange");
  await expect(menu(page).getByRole("menuitem")).toHaveText(["Add audio track", "Add MIDI track"]);
  await menu(page).getByTestId("v3-context-add-audio").click();
  await expect(menu(page)).toHaveCount(0);
  await expect(tracks(page)).toHaveCount(before + 1);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(tracks(page)).toHaveCount(before);
});

test("a track header and a lane outside its clips open the same menu; Add MIDI track adds a MIDI track", async ({ page }) => {
  await bootV3(page);
  const before = await tracks(page).count();
  const header = (await tracks(page).first().getByTestId("v3-track-header").boundingBox())!;
  expect(await rightClickAt(page, header.x + header.width - 4, header.y + 4)).toBe(true);   // the header's padding
  await expect(menu(page)).toHaveAttribute("data-kind", "arrange");
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);

  // A lane, right of every clip on it.
  const row = tracks(page).first();
  const lane = (await row.locator(".lane").boundingBox())!;
  const clipEnds = await row.getByTestId("v3-clip").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().right));
  const x = Math.max(lane.x, ...clipEnds) + 30;
  expect(x).toBeLessThan((await page.locator(".tracks").boundingBox())!.x + (await page.locator(".tracks").boundingBox())!.width);
  expect(await rightClickAt(page, x, lane.y + lane.height / 2)).toBe(true);
  await expect(menu(page)).toHaveAttribute("data-kind", "arrange");
  await menu(page).getByTestId("v3-context-add-midi").click();
  await expect(tracks(page)).toHaveCount(before + 1);
  await expect(tracks(page).last().locator(".midi-tag")).toBeVisible();
});

test("a clip keeps its own menu, and the arrange menu does not open over it", async ({ page }) => {
  await bootV3(page);
  const clip = tracks(page).filter({ hasText: "Keys" }).getByTestId("v3-clip").first();
  const b = (await clip.boundingBox())!;
  expect(await rightClickAt(page, b.x + b.width / 2, b.y + b.height / 2)).toBe(true);
  await expect(menu(page)).toHaveCount(1);
  await expect(menu(page)).toHaveAttribute("data-kind", "clip");
  await expect(menu(page).getByTestId("v3-context-delete")).toBeVisible();
  await expect(menu(page).getByTestId("v3-context-add-audio")).toHaveCount(0);
});

test("Escape and a press anywhere outside close the menu, and neither does anything else", async ({ page }) => {
  await bootV3(page);
  const before = await tracks(page).count();
  const area = (await page.locator(".tracks").boundingBox())!;
  const last = (await tracks(page).last().boundingBox())!;
  const open = async () => {
    await page.mouse.click(area.x + area.width / 2, last.y + last.height + 40, { button: "right" });
    await expect(menu(page)).toBeVisible();
  };
  await open();
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);

  await open();
  const top = await centre(page, ".top");
  await page.mouse.move(top.x, 4);
  await page.mouse.down(); await page.mouse.up();                            // on the top bar's edge, outside the menu
  await expect(menu(page)).toHaveCount(0);
  await expect(tracks(page)).toHaveCount(before);
});

test("the menu is drawn inside the window when it is asked for in the bottom-right corner", async ({ page }) => {
  await bootV3(page);
  const view = page.viewportSize()!;
  await page.evaluate(({ x, y }) => {
    (window as unknown as { __moshV3: { getState: () => { setContext: (c: unknown) => void } } })
      .__moshV3.getState().setContext({ kind: "arrange", x, y });
  }, { x: view.width - 2, y: view.height - 2 });
  await expect(menu(page)).toBeVisible();
  const b = (await menu(page).boundingBox())!;
  expect(b.width).toBeGreaterThan(80);                                       // not squeezed against the edge
  expect(b.x + b.width).toBeLessThanOrEqual(view.width);
  expect(b.y + b.height).toBeLessThanOrEqual(view.height);
  await expect(menu(page).getByTestId("v3-context-add-audio")).toHaveText("Add audio track");
});

test("the webview's own menu is suppressed everywhere except a field you type into", async ({ page }) => {
  await bootV3(page);
  for (const selector of [".top", '[data-testid="v3-inspector"]', '[data-testid="v3-rail-mixer"]', '[data-testid="v3-inspector"] input[type="range"]']) {
    const p = await centre(page, selector);
    expect(await rightClickAt(page, p.x, p.y), selector).toBe(true);
  }
  await expect(menu(page)).toHaveCount(0);                                   // none of those is the arrangement
  const field = await centre(page, '[data-testid="v3-moshi-field"]');
  expect(await rightClickAt(page, field.x, field.y)).toBe(false);            // cut / copy / paste stays the system's
});
