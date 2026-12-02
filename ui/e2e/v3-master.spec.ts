import { test, expect, type Page } from "@playwright/test";
import { bootV3, commandTrace, expectDispatched } from "./helpers";

// The master bus by mouse: the Master row under the tracks is the one way in. Selecting it
// turns the inspector and the plugin browser to the master; every change is the master's
// own MoshOps command and one undo step (a parameter drag included). This is the mouse
// path for the five commands the retired shells' master rack used to reach.

const masterRow = (page: Page) => page.getByTestId("v3-master-row");
const inspector = (page: Page) => page.getByTestId("v3-inspector");

async function selectMaster(page: Page) {
  await masterRow(page).click();
  await expect(inspector(page)).toHaveAttribute("data-target", "master");
}

async function addFromBrowser(page: Page, name: string) {
  const dock = page.getByTestId("v2-plugin-dock");
  await dock.getByTestId("v2-pb-search").fill(name);
  await dock.getByTestId("v2-pb-row").first().click();
}

test("with the Master row selected, no Mixer strip shows as selected either", async ({ page }) => {
  await bootV3(page);
  const firstTrack = page.getByTestId("v3-track").first();
  await firstTrack.getByRole("button", { name: /^Select track/ }).click();
  const id = (await firstTrack.getAttribute("data-track-id"))!;
  await page.getByTestId("v3-rail-mixer").click();
  const strip = page.locator(`[data-testid="channel-strip"][data-track-id="${id}"]`);
  await expect(strip).toHaveClass(/\bsel\b/);                             // anti-vacuity: the strip does mark a selected track
  await page.getByRole("button", { name: "Back to arrangement" }).click();

  await selectMaster(page);
  await page.getByTestId("v3-rail-mixer").click();
  await expect(page.getByTestId("v3-mixer")).toBeVisible();
  await expect(inspector(page)).toHaveAttribute("data-target", "master");  // the master is still what is selected
  await expect(page.locator('[data-testid="channel-strip"].sel')).toHaveCount(0);
  await expect(strip).toHaveAttribute("data-selected", "false");
  // Touching a strip selects that track again, as anywhere else.
  await strip.locator(".strip-db").click();
  await expect(strip).toHaveClass(/\bsel\b/);
});

test("the Master row selects the master: the inspector shows only the master, and a track takes it back", async ({ page }) => {
  await bootV3(page);
  const firstTrack = page.getByTestId("v3-track").first();
  await firstTrack.getByRole("button", { name: /^Select track/ }).click();
  await expect(firstTrack).toHaveClass(/\bsel\b/);                        // anti-vacuity baseline
  await expect(inspector(page)).toHaveAttribute("data-track-id", (await firstTrack.getAttribute("data-track-id"))!);
  await expect(inspector(page).getByTestId("v3-sends")).toBeVisible();

  await selectMaster(page);
  await expect(masterRow(page)).toHaveClass(/\bsel\b/);
  await expect(page.locator(".trk.sel")).toHaveCount(0);                  // no track shows selected
  await expect(inspector(page)).not.toHaveAttribute("data-track-id", /.+/);
  await expect(inspector(page).getByTestId("v3-sends")).toHaveCount(0);
  await expect(inspector(page).getByLabel("Output")).toHaveCount(0);
  await expect(inspector(page).getByTestId("v3-track-preset")).toHaveCount(0);
  await expect(inspector(page).getByTestId("v3-plugin")).toHaveCount(0);  // an empty master chain

  // The master's own level: set_master_volume, undone by one undo.
  const vol = inspector(page).getByLabel("Vol");
  await vol.fill("-6");
  await vol.blur();
  await expectDispatched(page, "set_master_volume", { db: -6 });
  await expect(inspector(page).getByTestId("v3-fader-vol")).toHaveText("-6.0 dB");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(inspector(page).getByTestId("v3-fader-vol")).toHaveText("0.0 dB");
  expect((await commandTrace(page)).some((c) => c.command === "set_track_volume")).toBe(false);

  // The SAME track's header takes the selection back.
  await firstTrack.getByTestId("v3-track-header").click({ position: { x: 4, y: 4 } });
  await expect(masterRow(page)).not.toHaveClass(/\bsel\b/);
  await expect(firstTrack).toHaveClass(/\bsel\b/);
  await expect(inspector(page)).toHaveAttribute("data-track-id", (await firstTrack.getAttribute("data-track-id"))!);
});

test("master chain by mouse: add, bypass, reorder, drag a parameter, remove; each is one undo step", async ({ page }) => {
  await bootV3(page);
  await selectMaster(page);
  const rows = inspector(page).getByTestId("v3-plugin");
  await expect(rows).toHaveCount(0);

  // ── add: the browser loads onto the master, and offers no instruments ──
  await inspector(page).getByTestId("v3-add-plugin").click();
  const dock = page.getByTestId("v2-plugin-dock");
  await expect(dock.getByTestId("v3-plugin-target")).toHaveAttribute("data-target", "master");
  await expect(dock).toContainText("Load onto the master.");
  await dock.getByTestId("v2-pb-search").fill("4OSC");
  await expect(dock.getByTestId("v2-pb-row")).toHaveCount(0);             // an instrument has no place on the master
  await addFromBrowser(page, "Compressor");
  await expect(rows).toHaveCount(1);
  await addFromBrowser(page, "Reverb");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAttribute("data-plugin-type", "compressor");
  await expect(rows.nth(1)).toHaveAttribute("data-plugin-type", "reverb");
  await expectDispatched(page, "load_master_builtin", { type: "compressor" });
  await expectDispatched(page, "load_master_builtin", { type: "reverb" });
  expect((await commandTrace(page)).some((c) => c.command === "load_builtin")).toBe(false);   // nothing went to a track
  await expect(page.getByTestId("v3-track").locator('[data-testid="v3-plugin"]')).toHaveCount(0);

  // The compressor's panel needs a track's meter, so the master shows its plain controls;
  // the reverb's does not, so it is drawn.
  await expect(rows.nth(0)).toHaveAttribute("data-plain", "");
  await expect(rows.nth(0).getByTestId("v3-plugin-hint")).toContainText("plain controls");
  await expect(rows.nth(1)).not.toHaveAttribute("data-plain", "");

  // ── bypass ──
  const power = rows.nth(0).getByRole("button", { name: "Bypass" });
  await power.click();
  await expectDispatched(page, "bypass_master_plugin", { index: 0, bypassed: true });
  await expect(rows.nth(0).getByRole("button", { name: "Enable" })).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(rows.nth(0).getByRole("button", { name: "Bypass" })).toHaveAttribute("aria-pressed", "true");

  // ── reorder: the row menu, then a drag back ──
  const menu = page.getByTestId("v3-context");
  await rows.nth(0).getByTestId("v3-plugin-handle").click({ button: "right", position: { x: 60, y: 8 } });
  await expect(menu).toHaveAttribute("data-kind", "plugin");
  await expect(page.getByTestId("v3-context-plugin-up")).toBeDisabled();
  await page.getByTestId("v3-context-plugin-down").click();
  await expectDispatched(page, "reorder_master_plugin", { index: 0, toIndex: 1 });
  await expect(rows.nth(0)).toHaveAttribute("data-plugin-type", "reverb");
  await expect(rows.nth(1)).toHaveAttribute("data-plugin-type", "compressor");
  await rows.nth(1).getByTestId("v3-plugin-handle").dragTo(rows.nth(0), { targetPosition: { x: 24, y: 4 } });
  await expect(rows.nth(0)).toHaveAttribute("data-plugin-type", "compressor");
  await page.keyboard.press("ControlOrMeta+z");                           // the drag
  await expect(rows.nth(0)).toHaveAttribute("data-plugin-type", "reverb");
  await page.keyboard.press("ControlOrMeta+z");                           // the menu move
  await expect(rows.nth(0)).toHaveAttribute("data-plugin-type", "compressor");
  await expect(rows.nth(1)).toHaveAttribute("data-plugin-type", "reverb");

  // ── a parameter drag is ONE undo step ──
  const param = rows.nth(0).getByTestId("v3-plugin-param").first();
  const slider = param.locator('input[type="range"]');
  const readout = param.locator(".v");
  const before = (await readout.textContent())!;
  const box = (await slider.boundingBox())!;
  const y = box.y + box.height / 2;
  const sent = async () => (await commandTrace(page)).filter((c) => c.command === "set_master_plugin_param").length;
  const sentBefore = await sent();
  await page.mouse.move(box.x + box.width * 0.2, y);
  await page.mouse.down();
  let seen = sentBefore;
  for (const f of [0.35, 0.5, 0.65, 0.8]) {
    await page.mouse.move(box.x + box.width * f, y, { steps: 3 });
    // Sends are frame-throttled: wait for THIS segment's send rather than for a time.
    await expect.poll(sent, { message: `the drag to ${f} sent a value` }).toBeGreaterThan(seen);
    seen = await sent();
  }
  await page.mouse.up();
  await expect(readout).not.toHaveText(before);
  const dragged = (await commandTrace(page)).filter((c) => c.command === "set_master_plugin_param").slice(sentBefore);
  expect(dragged.length).toBeGreaterThanOrEqual(3);                       // really a drag, not one call
  expect(dragged.every((c) => c.ok && c.args.index === 0)).toBe(true);
  const gestures = new Set(dragged.map((c) => c.args.gesture));
  expect(gestures.size).toBe(1);                                          // one id for the whole drag
  expect(typeof [...gestures][0]).toBe("string");
  expect((await commandTrace(page)).some((c) => c.command === "set_plugin_param")).toBe(false);
  // The readout is the snapshot's display string: wait until it shows what the store holds
  // for the value the drag ended on (the last send has landed and been read back).
  const paramIndex = Number(await param.getAttribute("data-param-index"));
  const stored = () => page.evaluate((index) => {
    type Store = { getState: () => { snapshot?: { master?: { plugins?: { params?: { index: number; value: number; display?: string }[] }[] } } } };
    const p = (window as unknown as { __moshStore: Store }).__moshStore.getState().snapshot?.master?.plugins?.[0]?.params?.find((x) => x.index === index);
    return p ? { value: p.value, text: p.display ?? p.value.toFixed(2) } : null;
  }, paramIndex);
  await expect.poll(async () => {
    const last = (await commandTrace(page)).filter((c) => c.command === "set_master_plugin_param").at(-1)!.args.value as number;
    const held = await stored();
    return held !== null && Math.abs(held.value - last) < 1e-3;
  }, { message: "the store holds the value the drag ended on" }).toBe(true);
  const after = (await stored())!.text;
  await expect(readout).toHaveText(after);
  expect(after).not.toBe(before);
  await slider.blur();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(readout).toHaveText(before);                               // the whole drag, in one undo
  await expect(rows).toHaveCount(2);                                      // and nothing else went with it
  await expect(rows.nth(0)).toHaveAttribute("data-plugin-type", "compressor");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(readout).toHaveText(after);                                // one redo puts it back
  await page.keyboard.press("ControlOrMeta+z");
  await expect(readout).toHaveText(before);

  // ── remove ──
  await rows.nth(1).getByTestId("v3-plugin-handle").click({ button: "right", position: { x: 60, y: 8 } });
  await page.getByTestId("v3-context-plugin-remove").click();
  await expectDispatched(page, "remove_master_plugin", { index: 1 });
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toHaveAttribute("data-plugin-type", "compressor");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toHaveAttribute("data-plugin-type", "reverb");

  // Everything above is undone or was undone; what is left is exactly the two loads.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(rows).toHaveCount(1);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(rows).toHaveCount(0);
});

test("a fifth master plugin is refused in words, and the chain is unchanged", async ({ page }) => {
  await bootV3(page);
  await selectMaster(page);
  const rows = inspector(page).getByTestId("v3-plugin");
  await inspector(page).getByTestId("v3-add-plugin").click();
  for (const [i, name] of ["Compressor", "Reverb", "Delay", "4-Band EQ"].entries()) {
    await addFromBrowser(page, name);
    await expect(rows).toHaveCount(i + 1);
  }
  await addFromBrowser(page, "Chorus");
  await expect.poll(async () => (await commandTrace(page)).filter((c) => c.command === "load_master_builtin" && !c.ok).length).toBe(1);
  await expect(rows).toHaveCount(4);
  await expect(page.getByTestId("v3-shell")).toContainText("master bus is full");
});
