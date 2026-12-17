import { test, expect } from "@playwright/test";
import { applyTrackPreset, bootV3 } from "./helpers";

// V3 parity brief row 7: insert a native instrument from the Plugins pane, see its parameters
// in the inspector, apply a preset from the inspector row, and undo both — plumbing only.
// Whether each builtin does what its name says is engine work (see the brief) and not a claim here.

test("insert 4OSC from Plugins, apply a preset in the inspector, undo the preset and the insert", async ({ page }) => {
  await bootV3(page);
  // a fresh audio track has no instrument: no preset picker anywhere (anti-vacuity baseline)
  await page.getByTestId("v3-add-audio").click();
  const newTrack = page.getByTestId("v3-track").last();
  await newTrack.getByRole("button", { name: /^Select track/ }).click();
  const inspector = page.getByTestId("v3-inspector");
  await expect(inspector).toHaveAttribute("data-track-id", (await newTrack.getAttribute("data-track-id"))!);
  const rows = inspector.getByTestId("v3-plugin");
  const rowsBefore = await rows.count();
  await expect(page.getByTestId("preset-pick")).toHaveCount(0);

  await page.getByTestId("v3-add-plugin").click();
  const dock = page.getByTestId("v2-plugin-dock");
  await expect(dock).toBeVisible();
  await dock.getByTestId("v2-pb-search").fill("4OSC");
  await dock.getByTestId("v2-pb-row").first().click();
  await expect(rows).toHaveCount(rowsBefore + 1);
  const synth = rows.last();
  await expect(synth).toContainText("4OSC");
  // Oscillator 1's level: a control the bundled mosh-bass preset really moves (0 dB → about
  // -4 dB; the presets never set Tune 1, the first parameter). Read through its accessible
  // name and value, so it holds for a range input and for a panel's role="slider" dial.
  const level = synth.getByRole("slider", { name: "Level 1", exact: true }).first();
  await expect(level).toBeVisible();                        // the native patch surface is inline
  const reading = () => level.evaluate((el) =>
    el.getAttribute("aria-valuetext") ?? el.getAttribute("aria-valuenow") ?? (el as HTMLInputElement).value);
  const before = await reading();

  const picker = synth.getByTestId("preset-pick");
  await expect(picker).toBeVisible();
  expect(await picker.locator("option").count()).toBeGreaterThan(1);
  await picker.selectOption({ label: "mosh-bass" });
  await expect.poll(reading).not.toBe(before);              // readback: the preset moved the patch

  // the Browser's Presets tab offers the same picker for the selected track, and names the sound
  // that is on (the picker itself snaps back to "Presets…" after every pick)
  await page.getByTestId("v3-import-audio").click();
  await page.getByTestId("v3-browser-presets").click();
  await expect(page.getByTestId("v3-preset-row")).toHaveCount(1);
  const panePicker = page.getByTestId("v3-presets").getByTestId("preset-pick");
  await expect(panePicker).toBeVisible();
  await expect(panePicker).toHaveValue("");
  await expect(page.getByTestId("v3-preset-current")).toHaveText("mosh-bass");
  await panePicker.selectOption({ label: "mosh-pad" });
  await expect(page.getByTestId("v3-preset-current")).toHaveText("mosh-pad");
  await panePicker.blur();                                  // ⌘Z is ignored while a form control has focus
  await page.keyboard.press("ControlOrMeta+z");            // the pane pick is its own undo step
  // the label names what is ON the instrument: once ⌘Z reverted the load it cannot vouch for it
  await expect(page.getByTestId("v3-preset-current")).toHaveCount(0);

  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(reading).toBe(before);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(rows).toHaveCount(rowsBefore);
});

// Track-chain presets: one pick in the inspector's Plugins group applies the whole vocal chain to
// the selected audio track, a second pick does not stack another, and one undo removes it. Plumbing
// only — that the chain is the DSP it claims to be is the native selftest's job, and how it sounds
// is nobody's claim yet.
test("apply the Mosh Clean Lead preset to an audio track, re-apply without duplicating, undo in one step", async ({ page }) => {
  await bootV3(page);
  await page.getByTestId("v3-add-audio").click();
  const newTrack = page.getByTestId("v3-track").last();
  await newTrack.getByRole("button", { name: /^Select track/ }).click();
  const inspector = page.getByTestId("v3-inspector");
  await expect(inspector).toHaveAttribute("data-track-id", (await newTrack.getAttribute("data-track-id"))!);
  const rows = inspector.getByTestId("v3-plugin");
  const rowsBefore = await rows.count();
  await expect(inspector.getByTestId("v3-plugin-preset")).toHaveCount(0);     // anti-vacuity baseline

  const picker = inspector.getByTestId("v3-track-preset");
  await expect(picker).toHaveText("Preset");
  await applyTrackPreset(inspector, "Mosh Clean Lead v0");
  await expect(rows).toHaveCount(rowsBefore + 2);
  await expect(inspector.getByTestId("v3-plugin-preset")).toHaveCount(2);
  await expect(inspector.getByTestId("v3-plugin-preset").first()).toHaveText("Preset: Mosh Clean Lead v0");
  const highPass = rows.nth(rowsBefore);
  const compressor = rows.nth(rowsBefore + 1);
  await expect(highPass).toHaveAttribute("data-plugin-type", "highpass");
  await expect(highPass).toContainText("Filter");                             // the filter panel's title
  await expect(highPass.getByRole("button", { name: "HP (High-pass)", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(highPass).toContainText("80 Hz");                             // readback in real units
  await expect(compressor).toContainText("Compressor");
  await expect(compressor).toContainText("2.5:1");                           // the compressor panel's ratio read-out
  await expect(compressor).toContainText("-24.0 dB");                        // and its threshold
  // every parameter is reachable: the threshold handle on the curve and four dials (the
  // inert sidechain gain behind "more")
  for (const name of ["Threshold", "Ratio", "Attack", "Release", "Makeup"])
    await expect(compressor.getByRole("slider", { name, exact: true })).toHaveCount(1);
  await expect(compressor.getByRole("button", { name: "Bypass" })).toBeVisible();

  await applyTrackPreset(inspector, "Mosh Clean Lead v0");                   // the menu closed, so it can be picked again
  await expect(rows).toHaveCount(rowsBefore + 2);                            // still one chain, not two

  await page.keyboard.press("ControlOrMeta+z");
  await expect(rows).toHaveCount(rowsBefore);                                // ONE undo removed both stages
  await expect(inspector.getByTestId("v3-plugin-preset")).toHaveCount(0);
});

// Chain order is audible, so the inspector lets you drag a plugin above or below another.
// A real pointer drag in the browser: the header is the handle, the half of the row under
// the pointer decides above/below, and it is one undoable reorder_plugin.
test("drag a plugin's header above or below another row to reorder the chain; undo puts it back", async ({ page }) => {
  await bootV3(page);
  await page.getByTestId("v3-add-audio").click();
  const newTrack = page.getByTestId("v3-track").last();
  await newTrack.getByRole("button", { name: /^Select track/ }).click();
  const inspector = page.getByTestId("v3-inspector");
  await expect(inspector).toHaveAttribute("data-track-id", (await newTrack.getAttribute("data-track-id"))!);
  const rows = inspector.getByTestId("v3-plugin");
  const first = await rows.count();

  await applyTrackPreset(inspector, "Mosh Clean Lead v0");
  await expect(rows).toHaveCount(first + 2);
  await expect(rows.nth(first)).toHaveAttribute("data-plugin-type", "highpass");   // anti-vacuity baseline: the starting order
  await expect(rows.nth(first + 1)).toContainText("Compressor");

  // A card settles in once, when it first appears, and never again. A reorder moves a card's
  // DOM node, and a moved node restarts its CSS animation: the card blinks, and a drag onto
  // it while it is still moving is unreliable here (Playwright retries a drop on a moving
  // target with a forced scroll between mouse-down and the first move, and the browser then
  // never starts the drag: this spec failed about one run in three that way). So: wait for
  // the entry animations, then count every card animation that starts from here on.
  const cardsAtRest = () => rows.evaluateAll((cards) =>
    Promise.all(cards.flatMap((card) => card.getAnimations().map((a) => a.finished))).then(() => undefined));
  await cardsAtRest();
  await inspector.evaluate((root) => {
    const w = window as unknown as { __cardAnimationStarts: number };
    w.__cardAnimationStarts = 0;
    root.addEventListener("animationstart", (e) => {
      if ((e.target as HTMLElement).dataset.testid === "v3-plugin") w.__cardAnimationStarts += 1;
    });
  });
  const cardAnimationStarts = () => page.evaluate(() => (window as unknown as { __cardAnimationStarts: number }).__cardAnimationStarts);

  // Compressor up: drop on the UPPER half of the High-Pass row.
  await rows.nth(first + 1).getByTestId("v3-plugin-handle").dragTo(rows.nth(first), { targetPosition: { x: 24, y: 4 } });
  await expect(rows.nth(first)).toContainText("Compressor");
  await expect(rows.nth(first + 1)).toHaveAttribute("data-plugin-type", "highpass");
  await cardsAtRest();
  expect(await cardAnimationStarts(), "the reorder replays no card's entry animation").toBe(0);

  // And back down: drop on the LOWER half of the row now beneath it.
  const lower = (await rows.nth(first + 1).boundingBox())!;
  await rows.nth(first).getByTestId("v3-plugin-handle").dragTo(rows.nth(first + 1), { targetPosition: { x: 24, y: lower.height - 4 } });
  await expect(rows.nth(first)).toHaveAttribute("data-plugin-type", "highpass");
  await expect(rows.nth(first + 1)).toContainText("Compressor");
  await cardsAtRest();
  expect(await cardAnimationStarts(), "nor does the move back").toBe(0);

  // Each move is its own undo step.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(rows.nth(first)).toContainText("Compressor");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(rows.nth(first)).toHaveAttribute("data-plugin-type", "highpass");
  await expect(rows).toHaveCount(first + 2);
});

// Mosh Gate: a native noise gate with five controls. Plumbing only: that it gates is the
// engine's selftest (MOSH-GATE RENDER), and how it sounds on a voice is the owner's ear.
test("inserts Mosh Gate and shows its panel", async ({ page }) => {
  await bootV3(page);
  await page.getByTestId("v3-add-audio").click();
  const newTrack = page.getByTestId("v3-track").last();
  await newTrack.getByRole("button", { name: /^Select track/ }).click();
  const inspector = page.getByTestId("v3-inspector");
  await expect(inspector).toHaveAttribute("data-track-id", (await newTrack.getAttribute("data-track-id"))!);
  const rows = inspector.getByTestId("v3-plugin");
  const rowsBefore = await rows.count();
  await expect(inspector.getByTestId("v3-gate")).toHaveCount(0);            // anti-vacuity baseline

  await page.getByTestId("v3-add-plugin").click();
  const dock = page.getByTestId("v2-plugin-dock");
  await expect(dock).toBeVisible();
  await dock.getByTestId("v2-pb-search").fill("Mosh Gate");
  await expect(dock.getByTestId("v2-pb-row")).toHaveCount(1);
  await dock.getByTestId("v2-pb-row").first().click();
  await expect(rows).toHaveCount(rowsBefore + 1);
  const gate = rows.last();
  await expect(gate).toHaveAttribute("data-plugin-type", "moshGate");
  await expect(gate).toContainText("Gate");
  await expect(gate).not.toHaveAttribute("data-plain", "");                 // its own panel, not the plain list
  const panel = gate.getByTestId("v3-gate");
  await expect(panel).toBeVisible();

  // Five controls, each one a slider with its value in real units; no sixth.
  const names = ["Threshold", "Attack", "Hold", "Release", "Range"];
  for (const name of names)
    await expect(panel.getByRole("slider", { name, exact: true })).toHaveCount(1);
  await expect(panel.getByRole("slider")).toHaveCount(names.length);
  const value = (testId: string) => panel.getByTestId(testId).locator(".v");
  await expect(value("v3-gate-threshold")).toHaveText("-45.0 dB");
  await expect(value("v3-gate-attack")).toHaveText("1.0 ms");
  await expect(value("v3-gate-hold")).toHaveText("80 ms");
  await expect(value("v3-gate-release")).toHaveText("150 ms");
  await expect(value("v3-gate-range")).toHaveText("-80.0 dB");
  // Stopped, nothing is metered: the strip says so rather than showing a stale light.
  await expect(panel.getByTestId("v3-gate-status")).toContainText("no signal");
  await expect(panel.getByTestId("v3-gate-open")).toHaveCount(0);

  // A control reaches the engine and reads back: Range to its top (0 dB, the gate changes
  // nothing), which the panel says in words.
  const range = panel.getByRole("slider", { name: "Range", exact: true });
  await range.focus();
  await page.keyboard.press("End");
  await expect(value("v3-gate-range")).toHaveText("0.0 dB");
  await expect(panel.getByTestId("v3-gate-note")).toHaveText("Range 0 dB: the gate changes nothing.");
  const snapRange = () => page.evaluate(() => {
    type Snap = { tracks: { plugins?: { type: string; params: { index: number; value: number }[] }[] }[] };
    const st = (window as unknown as { __moshStore: { getState: () => { snapshot: Snap } } }).__moshStore.getState();
    const t = st.snapshot.tracks[st.snapshot.tracks.length - 1]!;
    return t.plugins!.find((p) => p.type === "moshGate")!.params.find((q) => q.index === 4)!.value;
  });
  await expect.poll(snapRange).toBe(1);

  // Minimized, the row says what the gate is set to.
  await gate.getByTestId("v3-plugin-minimize").click();
  await expect(gate.getByTestId("v3-plugin-summary")).toHaveText("range 0: no cut");
  await expect(gate.getByTestId("v3-gate-mini")).toBeVisible();
  await gate.getByTestId("v3-plugin-minimize").click();
  await expect(panel).toBeVisible();

  // One undo for the Range move, one for the insert.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(value("v3-gate-range")).toHaveText("-80.0 dB");
  await expect(panel.getByTestId("v3-gate-note")).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(rows).toHaveCount(rowsBefore);
});

// Mosh OTT: thirteen controls in the panel. Plumbing only: that the DSP is the measured
// model is Catch2's and the engine selftest's (MOSH-OTT RENDER), and how close it sounds to
// the plugin it clones is the owner's ear.
test("OTT shows Depth, Time, Up, Down, In and band thresholds", async ({ page }) => {
  await bootV3(page);
  await page.getByTestId("v3-add-audio").click();
  const newTrack = page.getByTestId("v3-track").last();
  await newTrack.getByRole("button", { name: /^Select track/ }).click();
  const inspector = page.getByTestId("v3-inspector");
  await expect(inspector).toHaveAttribute("data-track-id", (await newTrack.getAttribute("data-track-id"))!);
  const rows = inspector.getByTestId("v3-plugin");
  const rowsBefore = await rows.count();
  await expect(inspector.getByTestId("v3-ott")).toHaveCount(0);             // anti-vacuity baseline

  await page.getByTestId("v3-add-plugin").click();
  const dock = page.getByTestId("v2-plugin-dock");
  await expect(dock).toBeVisible();
  await dock.getByTestId("v2-pb-search").fill("Mosh OTT");
  await expect(dock.getByTestId("v2-pb-row")).toHaveCount(1);
  await dock.getByTestId("v2-pb-row").first().click();
  await expect(rows).toHaveCount(rowsBefore + 1);
  const ott = rows.last();
  await expect(ott).toHaveAttribute("data-plugin-type", "moshOTT");
  await expect(ott).not.toHaveAttribute("data-plain", "");                  // its own panel, not the plain list
  const panel = ott.getByTestId("v3-ott");
  await expect(panel).toBeVisible();

  // Two rows of dials: Depth, Time, Up, Down over In, Mix, Output and the Clip light.
  const dialRows = panel.locator(".pp-ott-dials");
  await expect(dialRows).toHaveCount(2);
  await expect(dialRows.nth(0).locator(".nm")).toHaveText(["Depth", "Time", "Up", "Down"]);
  await expect(dialRows.nth(1).locator(".nm")).toHaveText(["In", "Mix", "Output", "Clip"]);
  const value = (testId: string) => panel.getByTestId(testId).locator(".v");
  // A NEW insert starts at Depth 100 %; Time reads as a percentage.
  await expect(value("v3-ott-amount")).toHaveText("100%");
  await expect(value("v3-ott-time")).toHaveText("100%");
  await expect(value("v3-ott-up")).toHaveText("100%");
  await expect(value("v3-ott-down")).toHaveText("100%");
  await expect(value("v3-ott-in")).toHaveText("0.0 dB");
  await expect(value("v3-ott-mix")).toHaveText("100%");
  await expect(value("v3-ott-output")).toHaveText("-1.0 dB");
  // Seven dials, and per band a gain and a threshold slider: thirteen controls, one per parameter.
  for (const name of ["Depth", "Time", "Up", "Down", "In", "Mix", "Output",
    "Low Gain", "Mid Gain", "High Gain", "Low Threshold", "Mid Threshold", "High Threshold"])
    await expect(panel.getByRole("slider", { name, exact: true })).toHaveCount(1);
  await expect(panel.getByRole("slider")).toHaveCount(13);
  await expect(panel.locator(".pp-ott-bh")).toHaveText(["< 88 Hz", "88 Hz–2.50 kHz", "> 2.50 kHz"]);
  // Stopped, nothing is metered: one "no signal", no clip light.
  await expect(panel.getByTestId("v3-ott-status")).toContainText("no signal");
  await expect(panel.getByTestId("v3-ott-clip")).toHaveCount(0);

  // The panel fits the inspector: no control is pushed out sideways, and both dial rows
  // share their columns.
  const box = async (l: ReturnType<typeof panel.locator>) => (await l.boundingBox())!;
  const panelBox = await box(panel);
  for (const id of ["v3-ott-amount", "v3-ott-down", "v3-ott-in", "v3-ott-status"]) {
    const b = await box(panel.getByTestId(id));
    expect(b.x, id).toBeGreaterThanOrEqual(panelBox.x - 0.5);
    expect(b.x + b.width, id).toBeLessThanOrEqual(panelBox.x + panelBox.width + 0.5);
  }
  for (const thr of await panel.getByTestId("v3-ott-thr").all()) {
    const b = await box(thr);
    expect(b.x + b.width).toBeLessThanOrEqual(panelBox.x + panelBox.width + 0.5);
    expect(b.width).toBeGreaterThan(40);
  }
  const centre = async (id: string) => { const b = await box(panel.getByTestId(id)); return b.x + b.width / 2; };
  for (const [top, bottom] of [["v3-ott-amount", "v3-ott-in"], ["v3-ott-time", "v3-ott-mix"],
    ["v3-ott-up", "v3-ott-output"], ["v3-ott-down", "v3-ott-status"]] as const)
    expect(Math.abs((await centre(top)) - (await centre(bottom))), `${top} over ${bottom}`).toBeLessThan(1);

  const snapParam = (index: number) => page.evaluate((i) => {
    type Snap = { tracks: { plugins?: { type: string; params: { index: number; value: number }[] }[] }[] };
    const st = (window as unknown as { __moshStore: { getState: () => { snapshot: Snap } } }).__moshStore.getState();
    const t = st.snapshot.tracks[st.snapshot.tracks.length - 1]!;
    return t.plugins!.find((p) => p.type === "moshOTT")!.params.find((q) => q.index === i)!.value;
  }, index);
  await expect.poll(() => snapParam(0)).toBe(1);

  // Up runs to 200 %, and reaches the engine.
  await panel.getByRole("slider", { name: "Up", exact: true }).focus();
  await page.keyboard.press("End");
  await expect(value("v3-ott-up")).toHaveText("200%");
  await expect.poll(() => snapParam(8)).toBe(1);

  // Each band's level bar carries its two thresholds; the mid band's Threshold slider moves
  // both of the mid band's ticks and no other band's.
  const ups = panel.getByTestId("v3-ott-thr-up"), downs = panel.getByTestId("v3-ott-thr-down");
  await expect(ups).toHaveCount(3);
  await expect(downs).toHaveCount(3);
  const db = (l: ReturnType<typeof panel.locator>) => l.evaluateAll((els) => els.map((e) => e.getAttribute("data-db")));
  expect(await db(ups)).toEqual(["-40.8", "-41.8", "-40.8"]);
  expect(await db(downs)).toEqual(["-33.8", "-30.2", "-35.5"]);
  const midUpY = () => ups.nth(1).evaluate((e) => Number(e.getAttribute("y1")));
  const yBefore = await midUpY();
  const midThr = panel.getByRole("slider", { name: "Mid Threshold", exact: true });
  await midThr.focus();
  await page.keyboard.press("PageUp");                                     // +3 dB
  await page.keyboard.press("PageUp");                                     // +6 dB
  await expect(midThr).toHaveAttribute("aria-valuetext", "+6.0 dB");
  await expect.poll(() => db(ups)).toEqual(["-40.8", "-35.8", "-40.8"]);
  expect(await db(downs)).toEqual(["-33.8", "-24.2", "-35.5"]);
  expect(await midUpY()).toBeLessThan(yBefore);                             // a higher threshold draws higher
  await expect.poll(() => snapParam(11)).toBeCloseTo(30 / 48, 6);

  // Depth 0 is said in words; the other controls stay live.
  await panel.getByRole("slider", { name: "Depth", exact: true }).focus();
  await page.keyboard.press("Home");
  await expect(panel.getByTestId("v3-ott-note")).toHaveText("Depth 0: no compression.");
  await expect(panel.locator(".inert")).toHaveCount(0);

  // Minimized, the row says what the OTT is set to.
  await page.keyboard.press("End");
  await expect(panel.getByTestId("v3-ott-note")).toHaveCount(0);
  await ott.getByTestId("v3-plugin-minimize").click();
  await expect(ott.getByTestId("v3-plugin-summary")).toHaveText("100% · up 200%");
  await expect(ott.getByTestId("v3-ott-mini")).toBeVisible();
  await ott.getByTestId("v3-plugin-minimize").click();
  await expect(panel).toBeVisible();
});

// The same moves without a drag, plus Remove: right-click a plugin's HEADER for its menu.
// Move up / Move down are disabled where there is nowhere to go; each item is one undo step.
test("right-click a plugin's header: Move up, Move down and Remove, each undone by one undo", async ({ page }) => {
  await bootV3(page);
  await page.getByTestId("v3-add-audio").click();
  const newTrack = page.getByTestId("v3-track").last();
  await newTrack.getByRole("button", { name: /^Select track/ }).click();
  const inspector = page.getByTestId("v3-inspector");
  await expect(inspector).toHaveAttribute("data-track-id", (await newTrack.getAttribute("data-track-id"))!);
  const rows = inspector.getByTestId("v3-plugin");
  const first = await rows.count();
  expect(first).toBe(0);                                                            // the menu's ends are this chain's ends

  await applyTrackPreset(inspector, "Mosh Clean Lead v0");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAttribute("data-plugin-type", "highpass");        // anti-vacuity baseline: the starting order
  await expect(rows.nth(1)).toContainText("Compressor");

  const menu = page.getByTestId("v3-context");
  const up = page.getByTestId("v3-context-plugin-up");
  const down = page.getByTestId("v3-context-plugin-down");
  const openMenu = async (row: number) => {
    await rows.nth(row).getByTestId("v3-plugin-handle").click({ button: "right", position: { x: 60, y: 8 } });
    await expect(menu).toHaveAttribute("data-kind", "plugin");
  };

  // A right-click on the row's controls is not the handle: no plugin menu.
  await rows.nth(1).click({ button: "right", position: { x: 60, y: 70 } });
  await expect(menu).toHaveCount(0);

  // First row: nowhere to go up. Escape closes it and nothing moved.
  await openMenu(0);
  await expect(up).toBeDisabled();
  await expect(down).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(rows.nth(0)).toHaveAttribute("data-plugin-type", "highpass");

  // Last row: nowhere to go down; Move up swaps the two.
  await openMenu(1);
  await expect(down).toBeDisabled();
  await up.click();
  await expect(menu).toHaveCount(0);
  await expect(rows.nth(0)).toContainText("Compressor");
  await expect(rows.nth(1)).toHaveAttribute("data-plugin-type", "highpass");

  // Move down puts it back.
  await openMenu(0);
  await down.click();
  await expect(rows.nth(0)).toHaveAttribute("data-plugin-type", "highpass");
  await expect(rows.nth(1)).toContainText("Compressor");

  // Remove takes that row only.
  await openMenu(0);
  await page.getByTestId("v3-context-plugin-remove").click();
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("Compressor");

  // Three steps, undone one at a time: the remove, the move down, the move up.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAttribute("data-plugin-type", "highpass");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(rows.nth(0)).toContainText("Compressor");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(rows.nth(0)).toHaveAttribute("data-plugin-type", "highpass");
  await expect(rows).toHaveCount(2);
});

// Mosh AutoTune reads like a tuner: the key and the scale are menus of named choices, every
// control is on screen, and each slider reads back in its own units. The row shows what the
// engine describes (choices + display); this drives it against the mock's copy of that.
test("AutoTune: Key and Scale are menus, all ten controls show with units, and a picked key sticks", async ({ page }) => {
  await bootV3(page);
  await page.getByTestId("v3-add-audio").click();
  const newTrack = page.getByTestId("v3-track").last();
  await newTrack.getByRole("button", { name: /^Select track/ }).click();
  const inspector = page.getByTestId("v3-inspector");
  await expect(inspector).toHaveAttribute("data-track-id", (await newTrack.getAttribute("data-track-id"))!);
  const rows = inspector.getByTestId("v3-plugin");
  const before = await rows.count();

  await page.getByTestId("v3-add-plugin").click();
  const dock = page.getByTestId("v2-plugin-dock");
  await dock.getByTestId("v2-pb-search").fill("AutoTune");
  await dock.getByTestId("v2-pb-row").first().click();
  await expect(rows).toHaveCount(before + 1);
  const tuner = rows.last();
  await expect(tuner).toHaveAttribute("data-plugin-type", "moshAutoTune");

  // every control, in the order a tuner is read
  const params = tuner.getByTestId("v3-plugin-param");
  await expect(params).toHaveCount(10);
  await expect(params.locator(".nm")).toHaveText(
    ["Key", "Scale", "Detune", "Retune speed", "Glide", "Amount", "Range", "Mix", "Output", "Look-ahead"]);

  // Key and Scale are menus, not sliders
  const key = tuner.getByLabel("Key", { exact: true });
  const scale = tuner.getByLabel("Scale", { exact: true });
  await expect(key).toHaveJSProperty("tagName", "SELECT");
  await expect(scale).toHaveJSProperty("tagName", "SELECT");
  await expect(key.locator("option")).toHaveText(["C", "C#/Db", "D", "D#/Eb", "E", "F", "F#/Gb", "G", "G#/Ab", "A", "A#/Bb", "B"]);
  await expect(scale.locator("option")).toHaveText(["Chromatic", "Major", "Minor"]);
  await expect(tuner.locator('input[type="range"]')).toHaveCount(8);
  await expect(key.locator("option:checked")).toHaveText("C");

  // the sliders read back in units, not as a bare 0-1 number
  await expect(params.nth(2).locator(".v")).toHaveText("0 cents");
  await expect(params.nth(3).locator(".v")).toHaveText("80 ms");
  await expect(params.nth(6).locator(".v")).toHaveText("100 cents");
  await expect(params.nth(8).locator(".v")).toHaveText("0.0 dB");

  // Detune: an arrow key is one cent, a drag near the middle lands on exactly 0, and a
  // double click goes back to 0 from anywhere. The widest read-out fits its column.
  const detune = tuner.getByLabel("Detune", { exact: true });
  const cents = params.nth(2).locator(".v");
  await detune.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(cents).toHaveText("-1 cents");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(cents).toHaveText("+1 cents");
  await page.keyboard.press("Home");
  await expect(cents).toHaveText("-100 cents");
  expect(await cents.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "-100 cents fits").toBe(true);
  const box = (await detune.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 0.6, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(cents).toHaveText("0 cents");
  await page.mouse.click(box.x + box.width * 0.75, box.y + box.height / 2);
  await expect(cents).toHaveText(/^\+[45]\d cents$/);
  await detune.dblclick({ position: { x: box.width * 0.75, y: box.height / 2 } });
  await expect(cents).toHaveText("0 cents");
  await expect(detune).toHaveValue("0");
  // Both presses and the reset are one undo step: it goes back to the value before them, not
  // to the place that was clicked on the way.
  await page.mouse.click(box.x + box.width * 0.25, box.y + box.height / 2);
  await expect(cents).toHaveText(/^-[45]\d cents$/);
  const chosen = (await cents.textContent())!;
  await detune.dblclick({ position: { x: box.width * 0.75, y: box.height / 2 } });
  await expect(cents).toHaveText("0 cents");
  await page.waitForTimeout(700);
  await expect(cents).toHaveText("0 cents");
  // (The store's undo: in a browser the page leaves ⌘Z alone while an input has focus.)
  await page.evaluate(() => (window as unknown as { __moshStore: { getState: () => { exec: (c: string) => Promise<unknown> } } }).__moshStore.getState().exec("undo"));
  await expect(cents).toHaveText(chosen);

  // on the chromatic scale Key changes nothing, and the row says so until a scale is chosen
  const hint = tuner.getByTestId("v3-plugin-hint");
  await expect(hint).toContainText("Key has no effect");
  await scale.selectOption({ label: "Minor" });
  await expect(scale.locator("option:checked")).toHaveText("Minor");
  await expect(hint).toHaveCount(0);

  // A picked key sticks and leaves the scale alone. (That each pick is its own undo step
  // is the engine's doing, checked in --selftest; the mock keeps the same rule, pinned in
  // bridge.mock.gestureUndo.test.ts.)
  await key.selectOption({ label: "A#/Bb" });
  await expect(key.locator("option:checked")).toHaveText("A#/Bb");
  await expect(scale.locator("option:checked")).toHaveText("Minor");
  await key.selectOption({ label: "G" });
  await expect(key.locator("option:checked")).toHaveText("G");
});

// The tuner's live display is a one-octave keyboard: the chosen key and scale lit, the
// rest greyed out, and the note being sung lit up. The readings ride their own 30 Hz rail,
// outside the snapshot; the mock stands in for a voice (a slow wobble around A3 while
// "playing"). What this proves is the path from the rail and the Key/Scale menus to the
// keyboard, not pitch detection, which is the engine's and is covered there.
test("AutoTune: the keyboard shows the scale, lights the sung note from the tuner rail, and clears after", async ({ page }) => {
  await bootV3(page);
  await page.getByTestId("v3-add-audio").click();
  const newTrack = page.getByTestId("v3-track").last();
  await newTrack.getByRole("button", { name: /^Select track/ }).click();
  const inspector = page.getByTestId("v3-inspector");
  await expect(inspector).toHaveAttribute("data-track-id", (await newTrack.getAttribute("data-track-id"))!);
  await expect(inspector.getByTestId("v3-tuner")).toHaveCount(0);            // no tuner, no keyboard

  await page.getByTestId("v3-add-plugin").click();
  const dock = page.getByTestId("v2-plugin-dock");
  await dock.getByTestId("v2-pb-search").fill("AutoTune");
  await dock.getByTestId("v2-pb-row").first().click();
  const tuner = inspector.getByTestId("v3-plugin").last();
  await expect(tuner).toHaveAttribute("data-plugin-type", "moshAutoTune");

  const strip = tuner.getByTestId("v3-tuner");
  const keys = strip.getByTestId("v3-tuner-key");
  const inScale = async () => (await keys.evaluateAll((els) =>
    els.filter((e) => e.hasAttribute("data-in-scale")).map((e) => e.getAttribute("data-note")))).sort();
  await expect(keys).toHaveCount(12);

  // a new AutoTune is chromatic: every key is available
  await expect(strip).toHaveAttribute("data-scale", "Chromatic");
  expect(await inScale()).toHaveLength(12);

  // choosing a key and scale greys out the notes outside it
  await tuner.getByLabel("Scale", { exact: true }).selectOption({ label: "Major" });
  await expect(strip).toHaveAttribute("data-scale", "C Major");
  await expect.poll(inScale).toEqual(["A", "B", "C", "D", "E", "F", "G"]);
  await tuner.getByLabel("Key", { exact: true }).selectOption({ label: "G" });
  await expect(strip).toHaveAttribute("data-scale", "G Major");
  await expect.poll(inScale).toEqual(["A", "B", "C", "D", "E", "F#", "G"]);
  await expect(strip).toHaveAttribute("aria-label", "Live pitch: no note. Scale: G Major");
  await expect(strip.locator("[data-sung]")).toHaveCount(0);                 // nothing sung yet

  // a pitch arrives: the A key lights, and the read-out names it
  await page.getByTestId("v3-play").click();
  await expect(strip).toHaveAttribute("data-live", "");
  await expect(strip.locator("[data-sung]")).toHaveCount(1);
  await expect(strip.locator("[data-sung]")).toHaveAttribute("data-note", "A");
  await expect(strip.getByTestId("v3-tuner-heard")).toHaveText("A3");
  await expect(strip.getByTestId("v3-tuner-cents")).toHaveText(/^[+-]?\d+ c$/);
  // it MOVES: the reading is live, not a number captured once
  const seen = new Set<string>();
  await expect.poll(async () => {
    seen.add((await strip.getByTestId("v3-tuner-cents").textContent()) ?? "");
    return seen.size;
  }, { timeout: 4000 }).toBeGreaterThan(2);

  // bypassed, a tuner hears nothing: the keyboard goes away rather than sit there looking attentive
  await tuner.getByRole("button", { name: "Bypass" }).click();
  await expect(tuner.getByTestId("v3-tuner")).toHaveCount(0);
  await tuner.getByRole("button", { name: "Enable" }).click();
  await expect(strip).toHaveAttribute("data-live", "");

  // the pitch stops: the lit key goes out (after holding for a moment)
  await page.getByTestId("v3-play").click();
  await expect(strip).not.toHaveAttribute("data-live", "", { timeout: 3000 });
  await expect(strip.locator("[data-sung]")).toHaveCount(0);
});

// Every plugin row can be minimized to one line that still says what the plugin is doing.
// Minimized is this viewer's view preference: it sends no command and is not an undo step.
test("a plugin row minimizes to a one-line summary and expands again; minimizing is not an edit", async ({ page }) => {
  await bootV3(page);
  await page.getByTestId("v3-add-audio").click();
  const newTrack = page.getByTestId("v3-track").last();
  await newTrack.getByRole("button", { name: /^Select track/ }).click();
  const inspector = page.getByTestId("v3-inspector");
  await expect(inspector).toHaveAttribute("data-track-id", (await newTrack.getAttribute("data-track-id"))!);
  await page.getByTestId("v3-add-plugin").click();
  const dock = page.getByTestId("v2-plugin-dock");
  await dock.getByTestId("v2-pb-search").fill("AutoTune");
  await dock.getByTestId("v2-pb-row").first().click();
  const row = inspector.getByTestId("v3-plugin").last();
  await row.getByLabel("Scale", { exact: true }).selectOption({ label: "Minor" });
  await row.getByLabel("Key", { exact: true }).selectOption({ label: "A" });

  const chevron = row.getByTestId("v3-plugin-minimize");
  await expect(chevron).toHaveAttribute("aria-expanded", "true");
  await expect(row.getByTestId("v3-plugin-summary")).toHaveCount(0);
  // Record every command the UI sends from here on (through the dev-only store handle).
  await page.evaluate(() => {
    type Exec = (c: string, ...rest: unknown[]) => unknown;
    const store = (window as unknown as { __moshStore: { getState(): { exec: Exec }; setState(p: { exec: Exec }): void } }).__moshStore;
    const original = store.getState().exec;
    const sent: string[] = [];
    (window as unknown as { __sent: string[] }).__sent = sent;
    store.setState({ exec: (c, ...rest) => { sent.push(c); return original(c, ...rest); } });
  });
  // Reads (list_*/get_*) are not edits; swapping exec re-runs effects that fetch with it.
  const sent = async () => (await page.evaluate(() => (window as unknown as { __sent: string[] }).__sent))
    .filter((c) => !/^(list_|get_)/.test(c));

  await chevron.click();
  await expect(chevron).toHaveAttribute("aria-expanded", "false");
  await expect(row).toHaveAttribute("data-collapsed", "");
  await expect(row.getByTestId("v3-plugin-summary")).toHaveText(/^a minor 80 ms$/);
  await expect(row.getByTestId("v3-plugin-param")).toHaveCount(0);        // the controls are folded away
  await expect(row.getByTestId("v3-tuner")).toHaveCount(0);
  expect(await sent()).toEqual([]);                                        // not a command, so not an edit

  await chevron.click();
  await expect(chevron).toHaveAttribute("aria-expanded", "true");
  await expect(row.getByTestId("v3-plugin-param")).toHaveCount(10);
  await expect(row.getByTestId("v3-plugin-summary")).toHaveCount(0);
  expect(await sent()).toEqual([]);
});

// Owner report 2026-10-14: a track ended up with two C1 gates and six Mosh AutoTunes. The
// whole Plugins row is the Load button, and a double-click on a list row is a natural
// gesture, so it inserted two plugins (two load_plugin calls 50 ms apart in the log).
test("double-clicking a plugin row adds it once; a deliberate second click still adds another", async ({ page }) => {
  await bootV3(page);
  await page.getByTestId("v3-add-audio").click();
  const newTrack = page.getByTestId("v3-track").last();
  await newTrack.getByRole("button", { name: /^Select track/ }).click();
  const rows = page.getByTestId("v3-inspector").getByTestId("v3-plugin");
  const rowsBefore = await rows.count();

  await page.getByTestId("v3-add-plugin").click();
  const dock = page.getByTestId("v2-plugin-dock");
  await dock.getByTestId("v2-pb-search").fill("Compressor");
  const row = dock.getByTestId("v2-pb-row").first();
  await row.dblclick();
  await expect(rows).toHaveCount(rowsBefore + 1);
  await page.waitForTimeout(400);                           // let a second insert land, if one is coming
  await expect(rows).toHaveCount(rowsBefore + 1);

  await row.click();                                        // a separate click is a real second load
  await expect(rows).toHaveCount(rowsBefore + 2);
});
