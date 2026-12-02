import { test, expect } from "@playwright/test";
import { bootV3 } from "./helpers";

// V3 parity brief rows 5–6: level / pan / mute / solo with readback and one undo; a bus and a
// send from the inspector with readback and one undo per step (send-level undo was repaired on
// main in 875a27c9, so one ⌘Z is the contract here).

type MoshWindow = Window & { __moshStore?: { getState: () => { snapshot?: { tracks: { id: string; volumeDb?: number; pan?: number; sends?: { bus: number; db: number }[] }[] } } } };
const trackState = (page: Parameters<typeof bootV3>[0], id: string) =>
  page.evaluate((tid) => (window as unknown as MoshWindow).__moshStore?.getState().snapshot?.tracks.find((t) => t.id === tid) ?? null, id);

async function selectBass(page: Parameters<typeof bootV3>[0]) {
  const bass = page.locator('[data-testid="v3-track"]').filter({ hasText: "Bass" });
  await bass.getByRole("button", { name: /^Select track/ }).click();
  const id = (await bass.getAttribute("data-track-id"))!;
  await expect(page.getByTestId("v3-inspector")).toHaveAttribute("data-track-id", id);
  return { bass, id };
}

test("level, pan, mute and solo read back from the snapshot and each undo in one step", async ({ page }) => {
  await bootV3(page);
  const { bass, id } = await selectBass(page);
  const inspector = page.getByTestId("v3-inspector");

  const vol = inspector.getByLabel("Vol");
  await vol.fill("-12");
  await vol.blur();                                                        // ⌘Z is ignored while an input has focus
  await expect(inspector.getByTestId("v3-fader-vol")).toHaveText("-12.0 dB");
  expect((await trackState(page, id))?.volumeDb).toBe(-12);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(inspector.getByTestId("v3-fader-vol")).toHaveText("-3.0 dB");          // the seeded value

  const pan = inspector.getByLabel("Pan");
  await pan.fill("0.5");
  await pan.blur();
  await expect(inspector.getByTestId("v3-fader-pan")).toHaveText("R 50");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(inspector.getByTestId("v3-fader-pan")).toHaveText("C");

  const mute = bass.getByRole("button", { name: "Mute" });
  await mute.click();
  await expect(mute).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(mute).toHaveAttribute("aria-pressed", "false");

  const solo = bass.getByRole("button", { name: "Solo" });
  await solo.click();
  await expect(solo).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(solo).toHaveAttribute("aria-pressed", "false");
});

// "-10.0 dB" is one character longer than "-9.5 dB": the readout used to wrap or push the
// slider beside it. The box and the slider must not move with the value.
test("the level readout box and its slider keep their width at -9.5, -10.0, -60.0 and +6.0", async ({ page }) => {
  await bootV3(page);
  await selectBass(page);
  const inspector = page.getByTestId("v3-inspector");
  const vol = inspector.getByLabel("Vol");
  const readout = inspector.getByTestId("v3-fader-vol");
  const sizes: Record<string, { readoutW: number; readoutH: number; sliderW: number; sliderX: number }> = {};
  for (const [value, text] of [["-9.5", "-9.5 dB"], ["-10", "-10.0 dB"], ["-60", "-60.0 dB"], ["6", "6.0 dB"]] as const) {
    await vol.fill(value);
    await expect(readout).toHaveText(text);
    const r = (await readout.boundingBox())!, s = (await vol.boundingBox())!;
    sizes[text] = { readoutW: r.width, readoutH: r.height, sliderW: s.width, sliderX: s.x };
    // The text fits its box: nothing clipped, nothing wrapped to a second line.
    expect(await readout.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${text} fits`).toBe(true);
  }
  const first = sizes["-9.5 dB"]!;
  expect(first.readoutW).toBeGreaterThan(30);
  for (const [text, size] of Object.entries(sizes)) expect(size, text).toEqual(first);
  await expect(readout).toHaveCSS("white-space", "nowrap");
  await expect(readout).toHaveCSS("font-variant-numeric", "tabular-nums");
});

test("+ Bus creates a return, Add routes a send, the level reads back, and each step undoes", async ({ page }) => {
  await bootV3(page);
  const { id } = await selectBass(page);
  const inspector = page.getByTestId("v3-inspector");
  const sends = inspector.getByTestId("v3-send");
  await expect(sends).toHaveCount(0);                                     // anti-vacuity baseline
  await expect(inspector.getByTestId("v3-sends")).toContainText("No buses yet");

  await inspector.getByTestId("v3-add-bus").click();
  await expect(sends).toHaveCount(1);                                      // the return is a bus row here (return tracks stay out of the arrangement)
  await expect(sends.first()).not.toHaveAttribute("data-send-db");
  await sends.first().getByTestId("v3-send-add").click();
  await expect(sends.first()).toHaveAttribute("data-send-db", "0");

  const level = sends.first().getByRole("slider");
  await level.fill("-6");
  await level.blur();
  await expect(sends.first()).toHaveAttribute("data-send-db", "-6");
  expect((await trackState(page, id))?.sends?.[0]?.db).toBe(-6);
  // The send's readout neither wraps nor jitters as its digits change (the fader rule's second half).
  const sendReadout = sends.first().locator(".v");
  await expect(sendReadout).toHaveText("-6");
  await expect(sendReadout).toHaveCSS("white-space", "nowrap");
  await expect(sendReadout).toHaveCSS("font-variant-numeric", "tabular-nums");

  await page.keyboard.press("ControlOrMeta+z");                            // one undo: level back to 0
  await expect(sends.first()).toHaveAttribute("data-send-db", "0");
  await page.keyboard.press("ControlOrMeta+z");                            // send removed
  await expect(sends.first()).not.toHaveAttribute("data-send-db");
  await page.keyboard.press("ControlOrMeta+z");                            // bus removed
  await expect(sends).toHaveCount(0);
});
