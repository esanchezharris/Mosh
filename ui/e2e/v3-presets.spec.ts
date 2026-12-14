import { test, expect, type Locator, type Page } from "@playwright/test";
import { applyTrackPreset, bootV3, expectDispatched, openPresetMenu, presetRow } from "./helpers";

// The inspector's Preset menu (TrackPresetMenu.tsx): save the selected track's effects as
// your own preset under a name typed in the menu, apply it elsewhere, make it this Mac's
// default for a new song's Lead vocal, and delete it. Against the in-memory mock
// (bridge.mock.ts), which mirrors save_track_preset / delete_track_preset /
// set_default_track_preset. Plumbing only: that a saved chain is the same DSP is the native
// selftest's job (PRESET-SAVE), and how it sounds is the owner's.

type Snap = {
  tracks: { id: string; name: string; plugins?: { type: string; preset?: { id: string; name: string } }[] }[];
};
const snap = (page: Page): Promise<Snap> =>
  page.evaluate(() => (window as unknown as { __moshStore: { getState: () => { snapshot: unknown } } }).__moshStore.getState().snapshot) as Promise<Snap>;
const presetIds = (s: Snap, name: string) => (s.tracks.find((t) => t.name === name)?.plugins ?? []).map((p) => p.preset?.id);
const inspectorOf = (page: Page) => page.getByTestId("v3-inspector");

/** A new audio track, selected, with the inspector on it. */
async function newSelectedTrack(page: Page): Promise<Locator> {
  await page.getByTestId("v3-add-audio").click();
  const track = page.getByTestId("v3-track").last();
  await track.getByRole("button", { name: /^Select track/ }).click();
  await expect(inspectorOf(page)).toHaveAttribute("data-track-id", (await track.getAttribute("data-track-id"))!);
  return track;
}

/** Open the menu, type `name` in its own field and press Enter. */
async function saveChainAs(page: Page, name: string): Promise<Locator> {
  const menu = await openPresetMenu(inspectorOf(page));
  await menu.getByTestId("v3-track-preset-save").click();
  const field = menu.getByTestId("v3-track-preset-name");
  await expect(field).toBeFocused();
  await field.fill(name);
  await field.press("Enter");
  return menu;
}

const newRecordingSong = async (page: Page) => {
  await page.getByTestId("v3-file-trigger").click();
  await page.getByTestId("v3-new-vocal").click();
};

test("the name field needs no dialog: save the track's chain, then apply it on another track as one undo step", async ({ page }) => {
  const dialogs: string[] = [];
  page.on("dialog", (d) => { dialogs.push(d.type()); void d.dismiss(); });
  await bootV3(page);
  await newSelectedTrack(page);
  const inspector = inspectorOf(page);
  const rows = inspector.getByTestId("v3-plugin");
  await expect(inspector.getByTestId("v3-track-preset")).toHaveText("Preset");

  // Nothing on the track: Save is there, held back with the reason.
  let menu = await openPresetMenu(inspector);
  await expect(menu.getByTestId("v3-track-preset-save")).toBeDisabled();
  await expect(menu.getByTestId("v3-track-preset-save-why")).toContainText("nothing to save");
  await expect(menu.getByTestId("v3-track-preset-group")).toHaveCount(1);          // baseline: only Mosh's presets
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await applyTrackPreset(inspector, "Mosh Clean Lead v0");
  await expect(rows).toHaveCount(2);

  menu = await saveChainAs(page, "My Vox");
  await expect(inspector.getByTestId("v3-track-preset-note")).toHaveText("Saved “My Vox”.");
  await expectDispatched(page, "save_track_preset", { name: "My Vox" });
  await expect(menu.locator('[data-group="Yours"]').getByTestId("v3-track-preset-row")).toHaveCount(1);
  await expect(presetRow(menu, "My Vox")).toHaveAttribute("data-source", "user");
  await expect(rows).toHaveCount(2);                                               // saving changed nothing in the song
  await expect(inspector.getByTestId("v3-plugin-preset").first()).toHaveText("Preset: Mosh Clean Lead v0");

  // On its own track the saved preset takes the chain over; it does not double it.
  await applyTrackPreset(inspector, "My Vox");
  await expect(rows).toHaveCount(2);
  await expect(inspector.getByTestId("v3-plugin-preset").first()).toHaveText("Preset: My Vox");

  // On another track it is the same chain, and one undo takes all of it back.
  await newSelectedTrack(page);
  await expect(rows).toHaveCount(0);
  await applyTrackPreset(inspector, "My Vox");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAttribute("data-plugin-type", "highpass");
  await expect(rows.nth(1)).toContainText("Compressor");
  await expect(inspector.getByTestId("v3-plugin-preset")).toHaveCount(2);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(rows).toHaveCount(0);

  expect(dialogs).toEqual([]);
});

test("a taken name asks to Replace and keeps one preset; Escape leaves the name field first, then the menu", async ({ page }) => {
  await bootV3(page);
  await newSelectedTrack(page);
  const inspector = inspectorOf(page);
  await applyTrackPreset(inspector, "Mosh Clean Lead v0");
  let menu = await saveChainAs(page, "My Vox");
  await expect(presetRow(menu, "My Vox")).toHaveCount(1);

  // Typed differently, filed under the same name: the engine says it exists.
  await saveChainAs(page, "my vox!");
  await expect(menu.getByTestId("v3-track-preset-replace-ask")).toHaveText("Replace “My Vox”?");
  await expect(inspector.getByTestId("v3-track-preset-error")).toHaveCount(0);
  await menu.getByTestId("v3-track-preset-replace").click();
  await expect(inspector.getByTestId("v3-track-preset-note")).toHaveText("Replaced “my vox!”.");
  await expectDispatched(page, "save_track_preset", { name: "my vox!", overwrite: true });
  await expect(menu.locator('[data-group="Yours"]').getByTestId("v3-track-preset-row")).toHaveCount(1);
  await expect(presetRow(menu, "my vox!")).toHaveCount(1);

  await menu.getByTestId("v3-track-preset-save").click();
  await menu.getByTestId("v3-track-preset-name").fill("Half typed");
  await page.keyboard.press("Escape");
  await expect(menu.getByTestId("v3-track-preset-name")).toHaveCount(0);
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  menu = await openPresetMenu(inspector);
  await expect(menu.locator('[data-group="Yours"]').getByTestId("v3-track-preset-row")).toHaveCount(1);   // nothing was saved
});

test("a preset set as the Lead vocal default is what New Recording Song puts on Lead and Takes; deleting it falls back to the Mosh chain", async ({ page }) => {
  await bootV3(page);
  await newSelectedTrack(page);
  const inspector = inspectorOf(page);
  await applyTrackPreset(inspector, "Mosh Tuned Lead v0");
  let menu = await saveChainAs(page, "My Vox");
  await expect(presetRow(menu, "My Vox")).toHaveCount(1);

  await presetRow(menu, "My Vox").getByTestId("v3-track-preset-more").click();
  const leadDefault = presetRow(menu, "My Vox").getByTestId("v3-track-preset-default-lead");
  await expect(leadDefault).toHaveText("Use as default for Lead vocal");
  await expect(presetRow(menu, "My Vox").getByTestId("v3-track-preset-chip")).toHaveCount(0);   // baseline
  await leadDefault.click();
  await expectDispatched(page, "set_default_track_preset", { role: "lead" });
  await expect(presetRow(menu, "My Vox").getByTestId("v3-track-preset-chip")).toHaveText("Lead default");
  await expect(leadDefault).toHaveText("Stop using as default for Lead vocal");
  await page.keyboard.press("Escape");

  await newRecordingSong(page);
  await expect.poll(async () => (await snap(page)).tracks.map((t) => t.name)).toEqual(["Beat", "Lead vocal", "Lead vocal · Takes", "Ad-libs"]);
  let s = await snap(page);
  expect(presetIds(s, "Lead vocal")).toEqual(["user.my-vox", "user.my-vox", "user.my-vox"]);
  expect(presetIds(s, "Lead vocal · Takes")).toEqual(["user.my-vox", "user.my-vox", "user.my-vox"]);
  expect(presetIds(s, "Ad-libs")).toEqual(["mosh.clean-lead", "mosh.clean-lead"]);          // its own role, untouched

  // The first-run checklist reads it as the voice's sound, with the tuner's key controls.
  await page.getByTestId("v3-file-trigger").click();
  await page.getByTestId("v3-open-checklist").click();
  await page.getByTestId("v3-check-item-voice").click();
  await expect(page.getByTestId("v3-check-custom")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("v3-check-custom")).toContainText("Your default: My Vox");
  await expect(page.getByTestId("v3-check-tuned")).toHaveAttribute("aria-checked", "false");
  // Its own AutoTune, read-only (saved at C Chromatic: loose until the Beat step sets a key).
  await expect(page.getByTestId("v3-check-voice-key")).toContainText("the tuning stays loose");
  await expect(page.getByTestId("v3-check-fix-chain")).toHaveCount(0);
  await page.getByTestId("v3-check-dismiss").click();

  // Delete it (inline confirm, no dialog) from the Ad-libs track's menu: the default goes with it.
  await page.getByTestId("v3-track").filter({ hasText: "Ad-libs" }).getByRole("button", { name: /^Select track/ }).click();
  menu = await openPresetMenu(inspector);
  await presetRow(menu, "My Vox").getByTestId("v3-track-preset-more").click();
  await presetRow(menu, "My Vox").getByTestId("v3-track-preset-delete").click();
  await expect(menu.getByTestId("v3-track-preset-delete-ask")).toContainText("This can't be undone");
  await menu.getByTestId("v3-track-preset-delete-confirm").click();
  await expectDispatched(page, "delete_track_preset", {});
  await expect(menu.locator('[data-group="Yours"]')).toHaveCount(0);
  await expect(inspector.getByTestId("v3-track-preset-note")).toContainText("New songs go back to the Mosh default on Lead vocal");
  await page.keyboard.press("Escape");

  await newRecordingSong(page);
  await expect.poll(async () => presetIds(await snap(page), "Lead vocal")).toEqual(["mosh.tuned-lead", "mosh.tuned-lead", "mosh.tuned-lead"]);
  s = await snap(page);
  expect(presetIds(s, "Lead vocal · Takes")).toEqual(["mosh.tuned-lead", "mosh.tuned-lead", "mosh.tuned-lead"]);
});

test("a chain holding a third-party plugin is not saved: the menu says why, and the engine refuses it too", async ({ page }) => {
  await bootV3(page);
  const track = await newSelectedTrack(page);
  const trackId = (await track.getAttribute("data-track-id"))!;
  const inspector = inspectorOf(page);
  await applyTrackPreset(inspector, "Mosh Clean Lead v0");
  let menu = await openPresetMenu(inspector);
  await expect(menu.getByTestId("v3-track-preset-save")).toBeEnabled();              // baseline: this chain can be saved
  await page.keyboard.press("Escape");

  const exec = (command: string, args: Record<string, unknown>) => page.evaluate(async ([c, a]) => {
    const store = (window as unknown as { __moshStore: { getState: () => { exec: (c: string, a: object) => Promise<{ ok: boolean; error?: string }>; refresh: () => Promise<void> } } }).__moshStore.getState();
    const r = await store.exec(c as string, a as object);
    await store.refresh();
    return r;
  }, [command, args] as const);
  expect((await exec("load_plugin", { trackId, pluginId: "CLA-2A Stereo" })).ok).toBe(true);
  await expect(inspector.getByTestId("v3-plugin")).toHaveCount(3);

  menu = await openPresetMenu(inspector);
  await expect(menu.getByTestId("v3-track-preset-save")).toBeDisabled();
  await expect(menu.getByTestId("v3-track-preset-save-why")).toHaveText("CLA-2A Stereo is a third-party plugin. Presets hold Mosh's built-in effects only.");
  // The engine is the authority: asked directly, it refuses in the same words and saves nothing.
  const refused = await exec("save_track_preset", { trackId, name: "With a VST" });
  expect(refused.ok).toBe(false);
  expect(refused.error).toBe("Can't save: CLA-2A Stereo is a third-party plugin. Presets hold Mosh's built-in effects only.");
  await page.keyboard.press("Escape");
  menu = await openPresetMenu(inspector);
  await expect(menu.locator('[data-group="Yours"]')).toHaveCount(0);
});
