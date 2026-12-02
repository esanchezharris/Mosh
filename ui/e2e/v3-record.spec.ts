import { test, expect } from "@playwright/test";
import { bootV3, useHeadphones, enterBooth, expectDispatched, commandTrace } from "./helpers";

// V3 parity brief row 4, rewritten for the Moshi recording loop (the Booth is now the
// desktop twin of the phone pad): pick a Lead, Put Me In, and every pass is PRESERVED —
// Keep promotes one to the Lead track and rolls straight into the next, Again marks one
// as a redo without deleting it, and one undo reverses that. Audibility, latency and a
// real input device stay owner rows in docs/VERIFICATION.md.

type MoshWindow = Window & { __moshStore?: { getState: () => { snapshot?: { session: { countInBars?: number } } } } };

test("count-in writes the engine setting and reads back through the snapshot", async ({ page }) => {
  await bootV3(page);
  const select = page.getByLabel("Count-in");
  await expect(select).toHaveValue("0");
  await select.selectOption("2");
  await expect(select).toHaveValue("2");
  expect(await page.evaluate(() => (window as unknown as MoshWindow).__moshStore?.getState().snapshot?.session.countInBars)).toBe(2);
  await select.selectOption("0");
  await expect(select).toHaveValue("0");
});

test("set up a Lead, keep one pass and redo another — every pass is preserved, and undo reverses the redo", async ({ page }) => {
  await bootV3(page);
  await page.getByLabel("Count-in").selectOption("0");

  // arm the audio track from its header (the mock simulates a connected input)
  const keys = page.locator('[data-testid="v3-track"]').filter({ hasText: "Keys" });
  const arm = keys.getByRole("button", { name: "Arm" });
  await expect(arm).not.toHaveClass(/arm/);
  await arm.click();
  await expect(arm).toHaveClass(/arm/);
  // the Booth follows the SELECTED track; arming alone does not select
  await keys.getByRole("button", { name: /^Select track/ }).click();
  await expect(page.getByTestId("v3-inspector")).toHaveAttribute("data-track-id", (await keys.getAttribute("data-track-id"))!);
  await expect(page.locator('[data-testid="v3-track"]')).toHaveCount(3);   // anti-vacuity baseline

  await enterBooth(page);
  const parts = page.getByTestId("v3-loop-part");
  await expect(parts).toHaveCount(0);
  await expect(page.getByTestId("v3-loop-record")).toHaveCount(0);         // nothing to press before a Lead

  await page.getByTestId("v3-booth-setup").click();
  await expect(page.getByTestId("v3-loop-record")).toBeEnabled();

  // the takes lane really exists in the arrangement, named after the Lead
  await page.getByTestId("v3-booth-studio").click();
  await expect(page.locator('[data-testid="v3-track"]')).toHaveCount(4);
  await expect(page.locator('[data-testid="v3-track"]').filter({ hasText: "Keys · Takes" })).toHaveCount(1);
  await enterBooth(page);

  const record = page.getByTestId("v3-loop-record");
  const stop = page.getByTestId("v3-loop-stop");
  const transportRec = page.getByTestId("v3-record");

  await record.click();
  await expect(transportRec).toHaveClass(/on/);                            // transport shows recording
  await stop.click();
  await expect(transportRec).not.toHaveClass(/on/);
  await expect(parts).toHaveCount(1);                                      // the pass was preserved
  await expect(parts.first()).not.toHaveClass(/kept/);
  await expect(parts.first()).toContainText("Part 1 · preserved");

  await record.click();
  await page.getByTestId("v3-loop-keep").click();
  await expect(parts).toHaveCount(2);
  await expect(parts.nth(1)).toHaveClass(/kept/);
  await expect(parts.nth(1)).toContainText("Part 2 · kept");
  await expect(transportRec).toHaveClass(/on/);                            // Keep rolls straight into the next pass
  await stop.click();
  await expect(transportRec).not.toHaveClass(/on/);

  await parts.first().click();                                             // select Part 1
  await expect(page.getByTestId("v3-booth")).toContainText("Target · Part 1 · preserved");
  await page.getByTestId("v3-loop-again").click();
  await expect(parts.first()).toHaveClass(/rejected/);
  await expect(parts.first()).toContainText("Part 1 · preserved redo");
  await expect(transportRec).toHaveClass(/on/);                            // Again rolls back and rolls again
  await stop.click();
  await expect(transportRec).not.toHaveClass(/on/);

  // ONE undo reverses the Again and nothing else: Part 1 stops being a redo, Part 2 stays
  // kept, and the three passes captured before it are all still there.
  //
  // WHAT THIS PINS IS THE MOCK. The dev/e2e backend's undo is a whole-snapshot stack
  // (pushUndo() in ui/src/bridge.mock.ts), and its `loop_stop` does not push a step — so
  // in the mock the Stop above genuinely did not consume this ⌘Z. Natively it is TWO
  // steps, by design: `loop_stop` → loopFinalizeCapture() opens its own
  // beginTxn ("loop_capture") before stopping (MoshOps.Loop.cpp), because Tracktion lands
  // the recorded clip through the Edit's own UndoManager and would otherwise fold the
  // landing into whatever transaction the previous command left at the head of the stack.
  // So after a Stop that landed a real take, the first native ⌘Z removes that pass and the
  // second reverses the Again. That native ordering is covered by `--selftest-undo` and
  // written down in docs/PHONE_PAD.md; it is not knowable from this spec, which never
  // reaches the engine. Do not "fix" the count below to match the engine — it is right
  // about the backend it actually drives.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(parts).toHaveCount(3);
  await expect(parts.first()).not.toHaveClass(/rejected/);
  await expect(parts.first()).toContainText("Part 1 · preserved");
  await expect(parts.nth(1)).toHaveClass(/kept/);

  await page.getByTestId("v3-booth-studio").click();
  await expect(page.getByTestId("v3-arrangement")).toBeVisible();
});

// The demo's vocal moment from an EMPTY session with only a drum beat on it: the Booth must
// not offer the drum track as the Lead (a kept vocal would land behind its sampler), so it
// offers "Add a Vocal track" instead — create_track then loop_setup. Once engaged, "Hear
// myself" reads the Takes track's monitor mode back from the SNAPSHOT and writes it through
// set_input_monitor, and the engineering readouts sit behind a collapsed Details.
type BoothWindow = Window & { __moshStore?: { getState: () => {
  snapshot?: { tracks: { id: string; name: string; type?: string; monitor?: string; plugins?: { preset?: { id: string } }[] }[]; loop?: { takesTrackId?: string } };
  exec: (command: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; data?: unknown }>;
  refresh: () => Promise<void>;
  setSelectedTrack: (id: string | null) => void;
} } };

test("from a drum-only session the Booth adds a Vocal track as Lead, and Hear myself round-trips the monitor mode", async ({ page }) => {
  await bootV3(page);
  await page.evaluate(async () => {
    const store = (window as unknown as BoothWindow).__moshStore!;
    await store.getState().exec("new_project", {});
    const drums = await store.getState().exec("create_track", { name: "Drums", type: "drum" });
    await store.getState().refresh();
    store.getState().setSelectedTrack((drums.data as { trackId: string }).trackId);   // what + Drum beat leaves selected
  });
  const tracks = page.locator('[data-testid="v3-track"]');
  await expect(tracks).toHaveCount(1);                                                // anti-vacuity baseline
  await useHeadphones(page);   // on speakers the guard keeps Hear myself off (v3-start-failures covers that)

  await enterBooth(page);
  const setup = page.getByTestId("v3-booth-setup");
  await expect(setup).toHaveText("Add a Vocal track");
  await expect(page.getByTestId("v3-booth-phone")).toHaveCount(0);                   // no phone paired
  await setup.click();
  await expect(page.getByTestId("v3-loop-record")).toBeEnabled();

  const monitorOf = () => page.evaluate(() => {
    const state = (window as unknown as BoothWindow).__moshStore!.getState();
    const takesId = state.snapshot?.loop?.takesTrackId;
    return state.snapshot?.tracks.find((t) => t.id === takesId)?.monitor ?? null;
  });
  const hear = page.getByTestId("v3-booth-monitor");
  await expect(hear).toHaveText("Hear myself: On");
  await expect(hear).toHaveAttribute("aria-pressed", "true");
  await expect(hear).toHaveAttribute("title", "Monitoring applies to the whole input device");
  await hear.click();
  await expect(hear).toHaveText("Hear myself: Off");
  await expect(hear).toHaveAttribute("aria-pressed", "false");
  expect(await monitorOf()).toBe("off");
  await hear.click();
  await expect(hear).toHaveText("Hear myself: On");
  expect(await monitorOf()).toBe("automatic");

  // the readouts are one click away, not on the shared screen
  const details = page.getByTestId("v3-booth-details");
  await expect(details).not.toHaveAttribute("open", "");
  await expect(page.getByTestId("v3-loop-bar")).toBeHidden();
  await details.locator("summary").click();
  await expect(page.getByTestId("v3-loop-bar")).toBeVisible();

  await page.getByTestId("v3-booth-studio").click();
  await expect(tracks).toHaveCount(3);
  expect(await page.evaluate(() => (window as unknown as BoothWindow).__moshStore!.getState().snapshot?.tracks.map((t) => t.name)))
    .toEqual(["Drums", "Vocal", "Vocal · Takes"]);
  // First-run default: the singer hears and keeps through the same vocal chain.
  expect(await page.evaluate(() => (window as unknown as BoothWindow).__moshStore!.getState().snapshot?.tracks
    .filter((t) => (t.plugins ?? []).some((p) => p.preset?.id === "mosh.clean-lead")).map((t) => t.name)))
    .toEqual(["Vocal", "Vocal · Takes"]);
});

// PR2 decision 5. Record with nothing armed used to arm the SELECTED track -- with the
// recording template that is the Lead, and arming the Lead takes the only microphone off
// its Takes lane, which is how the owner's "hitting keep just stops the recording" began.
// A paired Lead now records to its Takes lane.
test("Record with a paired Lead selected and nothing armed arms the Takes lane, and the take lands there", async ({ page }) => {
  type RecWindow = Window & { __moshStore: { getState: () => {
    exec: (c: string, a?: Record<string, unknown>) => Promise<{ data?: { takesTrackId?: string } }>;
    refresh: () => Promise<void>;
    snapshot?: { tracks: { id: string; armed?: boolean; clips: unknown[] }[] };
  } } };
  await bootV3(page);
  await page.getByLabel("Count-in").selectOption("0");
  const keys = page.locator('[data-testid="v3-track"]').filter({ hasText: "Keys" }).first();
  await keys.getByRole("button", { name: /^Select track/ }).click();
  const leadId = (await keys.getAttribute("data-track-id"))!;
  await expect(page.getByTestId("v3-inspector")).toHaveAttribute("data-track-id", leadId);

  // Setup: Keys becomes a Lead with its Takes lane, then every arm comes off (a reopened
  // project, or the owner after disarming by hand).
  const takesId = await page.evaluate(async (id) => {
    const store = (window as unknown as RecWindow).__moshStore.getState();
    const setup = await store.exec("loop_setup", { trackId: id });
    await store.refresh();
    for (const track of (window as unknown as RecWindow).__moshStore.getState().snapshot?.tracks ?? [])
      if (track.armed) await store.exec("arm_track", { trackId: track.id, armed: false });
    await store.refresh();
    return setup.data?.takesTrackId ?? "";
  }, leadId);
  expect(takesId).not.toBe("");
  const state = () => page.evaluate(([lead, takes]) => {
    const tracks = (window as unknown as RecWindow).__moshStore.getState().snapshot?.tracks ?? [];
    return {
      armed: tracks.filter((t) => t.armed).map((t) => t.id),
      leadClips: tracks.find((t) => t.id === lead)?.clips.length ?? -1,
      takesClips: tracks.find((t) => t.id === takes)?.clips.length ?? -1,
    };
  }, [leadId, takesId]);
  const before = await state();
  expect(before.armed).toEqual([]);                                         // nothing armed
  // The selection is still the Lead (the setup selected nothing else).
  await expect(page.getByTestId("v3-inspector")).toHaveAttribute("data-track-id", leadId);
  const armsBefore = (await commandTrace(page)).filter((c) => c.command === "arm_track" && c.args.armed === true).length;

  const record = page.getByTestId("v3-record");
  await record.click();
  await expect(record).toHaveClass(/on/);
  await expectDispatched(page, "arm_track", { trackId: takesId, armed: true });
  const arms = (await commandTrace(page)).filter((c) => c.command === "arm_track" && c.args.armed === true).slice(armsBefore);
  expect(arms.map((c) => c.args.trackId)).toEqual([takesId]);               // Takes, and never the Lead
  await expect.poll(async () => (await state()).armed).toEqual([takesId]);
  const takesRow = page.locator(`[data-testid="v3-track"][data-track-id="${takesId}"]`);
  await expect(takesRow.getByRole("button", { name: "Arm" })).toHaveClass(/arm/);
  await expect(keys.getByRole("button", { name: "Arm" })).not.toHaveClass(/arm/);

  await record.click();                                                     // stop: the take lands
  await expect(record).not.toHaveClass(/on/);
  await expect.poll(state).toEqual({ armed: [takesId], leadClips: before.leadClips, takesClips: before.takesClips + 1 });
});

