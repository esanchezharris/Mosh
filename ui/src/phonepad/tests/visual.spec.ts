import { expect, test } from "@playwright/test";
import { staticServer, testToken, WireFixture } from "./browser-harness";
import { ready } from "./fixture";

let server: Awaited<ReturnType<typeof staticServer>>;
test.beforeAll(async () => { server = await staticServer(); });
test.afterAll(async () => { await server.close(); });

test("captures explicit controller states at the reference phone size", async ({ page }) => {
  const fixture = new WireFixture(); await fixture.attach(page);
  await test.step("Given a phone with no pairing fragment", async () => {
    await page.goto(server.url);
    await expect(page.locator("#state")).toHaveText("PAIR PHONE");
    await page.screenshot({ path: "evidence/pairing-375x812.png", fullPage: true });
  });
  await test.step("When host states change", async () => {
    await page.goto(`${server.url}#token=${testToken}`);
    for (const state of [
      { ...ready, phase: "recording", recording: true, playing: true },
      { ...ready, phase: "reviewing", reviewId: ready.currentId, auditionedId: ready.currentId },
      { ...ready, phase: "setup", engaged: false },
    ]) {
      fixture.state = state;
      await expect(page.locator("#state")).toHaveText(state.engaged ? state.phase.toUpperCase() : "SETUP NEEDED");
      await expect(page.locator("#bar-readout")).toBeInViewport();
      await page.screenshot({ path: `evidence/${state.phase}-375x812.png`, fullPage: true, animations: "disabled" });
    }
    fixture.stateStatus = 503;
    await expect(page.locator("#state")).toHaveText("DISCONNECTED");
    await page.screenshot({ path: "evidence/disconnected-375x812.png", fullPage: true });
  });
  await test.step("Then focus and pressing retain their visible treatment", async () => {
    fixture.state = ready; fixture.stateStatus = 200;
    await expect(page.locator("#keep")).toBeEnabled();
    await page.locator("#keep").focus();
    await page.screenshot({ path: "evidence/focus-375x812.png", fullPage: true });
    await page.locator("#keep").hover();
    await page.mouse.down();
    await page.screenshot({ path: "evidence/pressed-375x812.png", fullPage: true });
    await page.mouse.up();
    await expect.poll(() => fixture.commands.length).toBe(1);
    await page.screenshot({ path: "evidence/settled-375x812.png", fullPage: true });
  });
});

test("revokes the pairing on unauthorized state responses", async ({ page }) => {
  const fixture = new WireFixture(); await fixture.attach(page);
  await test.step("Given a connected pad", async () => { await page.goto(`${server.url}#token=${testToken}`); await expect(page.locator("#record")).toBeEnabled(); });
  await test.step("When the helper revokes the pairing", async () => { fixture.stateStatus = 401; });
  await test.step("Then controls require a new pairing and polling stops", async () => {
    await expect(page.locator("#state")).toHaveText("PAIR PHONE");
    await expect(page.locator("#stop")).toBeDisabled();
    await page.clock.install();
    const before = fixture.polls;
    await page.clock.fastForward(2000);
    expect(fixture.polls).toBe(before);
  });
});

// The V3 look, asserted as computed styles (no committed pixel baselines). 375x635 is roughly
// what Safari leaves an 812pt phone with its toolbars showing: there the short-viewport media
// query applies, so both layouts are held to the same floors. Which one a real phone picks is
// an owner check (VERIFICATION.md PHONE-look).
const v3 = {
  bg: "rgb(11, 12, 12)", surface: "rgb(22, 26, 26)", sunken: "rgb(14, 16, 16)",
  text: "rgb(242, 238, 230)", muted: "rgb(142, 146, 142)", accent: "rgb(198, 245, 66)",
  record: "rgb(224, 52, 44)", recIdle: "rgb(58, 32, 32)", white: "rgb(255, 255, 255)",
} as const;
// WCAG contrast ratio of two computed `rgb(r, g, b)` colours.
const luminance = (rgb: string) => {
  const [r = 0, g = 0, b = 0] = (rgb.match(/[\d.]+/g) ?? []).map((part) => {
    const channel = Number(part) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [low = 0, high = 0] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
};
const tiles = ["#keep", "#again", "#play-all", "#record", "#stop"] as const;
const secondary = ["#hear", "#go", "#home", "#set-lead", "#takes", "#bar", "#lead"] as const;

for (const viewport of [{ width: 375, height: 812 }, { width: 375, height: 635 }]) {
  const size = `${viewport.width}x${viewport.height}`;
  test(`wears the V3 look at ${size}`, async ({ page }) => {
    const css = (selector: string, property: string) => page.locator(selector).evaluate((node, name) => getComputedStyle(node).getPropertyValue(name), property);
    const px = async (selector: string, property: string) => Number.parseFloat(await css(selector, property));
    const shot = (name: string) => page.screenshot({ path: `evidence/look-${name}-${size}.png`, fullPage: true, animations: "disabled" });
    const sizes = async () => {
      for (const tile of tiles) expect((await page.locator(tile).boundingBox())?.height ?? 0, `${tile} height`).toBeGreaterThanOrEqual(64);
      for (const control of secondary) expect((await page.locator(control).boundingBox())?.height ?? 0, `${control} height`).toBeGreaterThanOrEqual(48);
      for (const field of ["#takes", "#bar", "#lead"]) expect(await px(field, "font-size"), `${field} font size`).toBeGreaterThanOrEqual(16);
      for (const tile of tiles) expect(await px(`${tile} .lbl`, "font-size"), `${tile} label size`).toBeGreaterThanOrEqual(17);
      expect(await px("#record .lbl", "font-size"), "Record label is large text").toBeGreaterThanOrEqual(19);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no horizontal overflow").toBe(true);
    };
    const fixture = new WireFixture(); await fixture.attach(page);
    await page.setViewportSize(viewport);

    await test.step("Given an unpaired phone: dark ground, every tile disabled but visible", async () => {
      await page.goto(server.url);
      await expect(page.locator("#state")).toHaveText("PAIR PHONE");
      expect(await css("html", "background-color")).toBe(v3.bg);
      expect(await css("body", "background-color")).toBe(v3.bg);
      expect(await page.locator('meta[name="theme-color"]').getAttribute("content")).toBe("#0B0C0C");
      expect(await css("#pad", "background-color")).toBe(v3.sunken);
      for (const tile of tiles) {
        await expect(page.locator(tile)).toBeDisabled();
        expect(await css(tile, "background-color"), `${tile} disabled fill`).toBe(v3.surface);
        // The fill is only 1.09:1 against the well; the border is what draws a disabled tile.
        expect(await css(tile, "border-top-style"), `${tile} keeps its border`).toBe("solid");
        expect(await px(tile, "border-top-width"), `${tile} border width`).toBeGreaterThanOrEqual(1);
        expect(contrast(await css(tile, "border-top-color"), await css("#pad", "background-color")), `${tile} border stands off the pad well`).toBeGreaterThanOrEqual(1.3);
        expect(await css(tile, "background-image"), `${tile} is flat`).toBe("none");
        expect(await css(tile, "color"), `${tile} disabled ink`).toBe(v3.muted);
        expect(await css(tile, "opacity"), `${tile} is not faded`).toBe("1");
      }
      expect(await css("#status", "color"), "pairing instructions are full-strength ink").toBe(v3.text);
      for (const quiet of ["#entry", "#sub", "#connection"]) expect(await css(quiet, "color"), `${quiet} ink`).toBe(v3.muted);
      await sizes();
      await shot("pairing");
    });

    await test.step("When the pad is ready: Keep is the lime primary, Record waits in dark red", async () => {
      await page.goto(`${server.url}#token=${testToken}`);
      await expect(page.locator("#record")).toBeEnabled();
      await expect(page.locator("#state")).toHaveText("READY");
      expect(await css("#keep", "background-color")).toBe(v3.accent);
      expect(await css("#keep", "color")).toBe(v3.bg);
      expect(await css("#record", "background-color")).toBe(v3.recIdle);
      expect(await css("#state", "color")).toBe(v3.text);
      expect(await css("#status", "color")).toBe(v3.text);
      await page.keyboard.press("Tab");
      const focused = page.locator(":focus-visible");
      await expect(focused).toHaveCount(1);
      expect(await focused.evaluate((node) => { const style = getComputedStyle(node); return `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor} ${style.outlineOffset}`; })).toBe(`solid 2px ${v3.accent} 2px`);
      await focused.blur();
      await sizes();
      await shot("ready");
    });

    await test.step("While recording: the banner and the disabled Record tile are record-red", async () => {
      fixture.state = { ...ready, phase: "recording", recording: true, playing: true };
      await expect(page.locator("#state")).toHaveText("RECORDING");
      await expect(page.locator("#record")).toBeDisabled();
      expect(await css("#state", "color")).toBe(v3.record);
      expect(await css("#banner", "border-top-color")).toBe(v3.record);
      expect(await css("#record", "background-color")).toBe(v3.record);
      expect(await css("#record .lbl", "color")).toBe(v3.white);
      await expect(page.locator("#keep")).toBeEnabled();
      expect(await css("#keep", "background-color")).toBe(v3.accent);
      await sizes();
      await shot("recording");
    });

    await test.step("Setup needed and disconnected fall back to the disabled look", async () => {
      fixture.state = { ...ready, phase: "setup", engaged: false };
      await expect(page.locator("#state")).toHaveText("SETUP NEEDED");
      await expect(page.locator("#record")).toBeDisabled();
      expect(await css("#record", "background-color")).toBe(v3.surface);
      expect(await css("#keep", "background-color")).toBe(v3.surface);
      expect(await css("#status", "color")).toBe(v3.text);
      await shot("setup-needed");
      fixture.stateStatus = 503;
      await expect(page.locator("#state")).toHaveText("DISCONNECTED");
      expect(await css("#record", "background-color")).toBe(v3.surface);
      await shot("disconnected");
    });
  });
}
