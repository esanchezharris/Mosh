import { test, expect } from "@playwright/test";
import { bootV3, useHeadphones, enterBooth, expectDispatched, commandTrace } from "./helpers";

// V3 parity brief row 4, rewritten for the Moshi recording loop (the Booth is now the
// desktop twin of the phone pad): pick a Lead, Put Me In — Keep promotes a pass to the
// Lead track and rolls straight into the next, Again DELETES the pass (friends round 2;
// its file stays on disk) and records it again, and one undo brings the pass back. Audibility, latency and a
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

test("set up a Lead, keep one pass and delete-and-redo another; one undo (on the mock) brings the deleted pass back", async ({ page }) => {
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
  await expect(parts).toHaveCount(2);                                      // Again deleted Part 1 (of three)
  await expect(parts.first()).toHaveClass(/kept/);                         // the list renumbers: the kept one leads
  await expect(transportRec).toHaveClass(/on/);                            // and rolls back and rolls again
  await stop.click();
  await expect(transportRec).not.toHaveClass(/on/);
  await expect(parts).toHaveCount(3);                                      // plus the pass Again recorded

  // ONE undo reverses the Again and nothing else: Part 1 is back, Part 2 stays kept, and
  // the passes captured before it are all still there.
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


// PR2 decision 7. The owner: "we should be able to see/preview the waveform of our audio as
// we're recording, right now I see nothing at all to let me know I'm recording." The take
// is drawn while it grows (the "rec_wave" event), the lane's header and a TopBar pill say
// REC, and when the take lands its picture is handed to the clip. WHAT THIS PINS IS THE UI
// against the mock's rail; real bins from a real input are `Mosh --v3-booth-smoke`.
type LiveWindow = Window & { __moshStore: { getState: () => {
  exec: (c: string, a?: Record<string, unknown>) => Promise<{ ok: boolean; data?: Record<string, unknown> }>;
  refresh: () => Promise<void>;
  snapshot?: { tracks: { id: string; armed?: boolean; clips: { id: string; sourceFile?: string }[] }[] };
  recWave: Record<string, { key: string; file: string; bins: unknown[] }>;
  recWaveDone: { file: string }[];
  peaks: Record<string, unknown[]>;
} } };

/** Keys becomes a Lead with its Takes lane; returns both ids. */
async function pairKeys(page: import("@playwright/test").Page): Promise<{ leadId: string; takesId: string }> {
  await page.getByLabel("Count-in").selectOption("0");
  const keys = page.locator('[data-testid="v3-track"]').filter({ hasText: "Keys" }).first();
  await keys.getByRole("button", { name: /^Select track/ }).click();
  const leadId = (await keys.getAttribute("data-track-id"))!;
  const takesId = await page.evaluate(async (id) => {
    const store = (window as unknown as LiveWindow).__moshStore.getState();
    const setup = await store.exec("loop_setup", { trackId: id });
    await store.refresh();
    return String(setup.data?.takesTrackId ?? "");
  }, leadId);
  expect(takesId).not.toBe("");
  return { leadId, takesId };
}

test("recording shows the take growing on its lane, a REC pill and a REC header, and the landed clip takes over", async ({ page }) => {
  await bootV3(page);
  const { leadId, takesId } = await pairKeys(page);
  const row = (id: string) => page.locator(`[data-testid="v3-track"][data-track-id="${id}"]`);
  const liveTake = page.getByTestId("v3-live-take");
  const pill = page.getByTestId("v3-rec-pill");

  // Nothing says "recording" before Record.
  await expect(liveTake).toHaveCount(0);
  await expect(pill).toHaveCount(0);
  await expect(page.getByTestId("v3-track-rec")).toHaveCount(0);
  const clipsBefore = await row(takesId).getByTestId("v3-clip").count();

  const record = page.getByTestId("v3-record");
  await record.click();
  await expect(record).toHaveClass(/on/);

  // The take: on the Takes lane only, drawn live, with real bins, and growing.
  await expect(liveTake).toHaveCount(1);
  const take = row(takesId).getByTestId("v3-live-take");
  await expect(take).toHaveAttribute("data-live", "true");
  await expect.poll(async () => Number(await take.getAttribute("data-bins"))).toBeGreaterThan(5);
  await expect(take.getByTestId("v3-silhouette")).toHaveAttribute("data-live", "true");
  const binsThen = Number(await take.getAttribute("data-bins"));
  const widthThen = (await take.boundingBox())!.width;
  await expect.poll(async () => Number(await take.getAttribute("data-bins"))).toBeGreaterThan(binsThen + 10);
  await expect.poll(async () => (await take.boundingBox())!.width).toBeGreaterThan(widthThen + 10);

  // The indicator: the pill names the lane, the lane's header carries REC, the Lead's does not.
  await expect(pill).toHaveText(/^REC \d:\d\d · Keys · Takes$/);
  await expect(row(takesId)).toHaveClass(/\brecording\b/);
  await expect(row(takesId).getByTestId("v3-track-rec")).toHaveText("REC");
  await expect(row(leadId)).not.toHaveClass(/\brecording\b/);
  await expect(row(leadId).getByTestId("v3-track-rec")).toHaveCount(0);
  const liveFile = await page.evaluate((id) => (window as unknown as LiveWindow).__moshStore.getState().recWave[id]?.file ?? "", takesId);
  expect(liveFile).not.toBe("");

  await record.click();                                                     // stop: the take lands
  await expect(record).not.toHaveClass(/on/);
  // Hand-off: the live take is gone and exactly one clip took its place, playing its file.
  await expect(liveTake).toHaveCount(0);
  await expect(pill).toHaveCount(0);
  await expect(page.getByTestId("v3-track-rec")).toHaveCount(0);
  await expect(row(takesId).getByTestId("v3-clip")).toHaveCount(clipsBefore + 1);
  await expect.poll(() => page.evaluate(([id, file]) => {
    const s = (window as unknown as LiveWindow).__moshStore.getState();
    const landed = (s.snapshot?.tracks.find((t) => t.id === id)?.clips ?? []).filter((c) => c.sourceFile === file);
    return { landed: landed.length, drawn: landed.every((c) => (s.peaks[c.id]?.length ?? 0) > 0),
      stillLive: Object.keys(s.recWave).length, waiting: s.recWaveDone.length };
  }, [takesId, liveFile])).toEqual({ landed: 1, drawn: true, stillLive: 0, waiting: 0 });
});

test("Keep and Again each land the take and keep showing a live one", async ({ page }) => {
  await bootV3(page);
  const { leadId, takesId } = await pairKeys(page);
  const row = (id: string) => page.locator(`[data-testid="v3-track"][data-track-id="${id}"]`);
  const take = row(takesId).getByTestId("v3-live-take");
  const pill = page.getByTestId("v3-rec-pill");
  const loop = (command: string, args: Record<string, unknown> = {}) => page.evaluate(async ([c, a]) => {
    const store = (window as unknown as LiveWindow).__moshStore.getState();
    const r = await store.exec(c as string, a as Record<string, unknown>);
    return { ok: r.ok, currentId: String(r.data?.currentId ?? ""), restarted: r.data?.restarted === true, file: String(r.data?.file ?? "") };
  }, [command, args] as const);
  const leadClips = await row(leadId).getByTestId("v3-clip").count();
  const takesClips = await row(takesId).getByTestId("v3-clip").count();

  const first = await loop("loop_record");
  expect(first.currentId).not.toBe("");
  await expect(take).toHaveCount(1);
  await expect.poll(async () => Number(await take.getAttribute("data-bins"))).toBeGreaterThan(5);
  const keyA = await take.getAttribute("data-key");
  expect(keyA).toBeTruthy();
  await expect(pill).toHaveText(/^REC \d:\d\d · Keys · Takes$/);

  // Keep: the take lands on the Lead, and a NEW take is already growing on Takes.
  const kept = await loop("loop_keep", { targetId: first.currentId });
  expect(kept).toMatchObject({ ok: true, restarted: true });
  await expect(row(leadId).getByTestId("v3-clip")).toHaveCount(leadClips + 1);
  await expect(row(takesId).getByTestId("v3-clip")).toHaveCount(takesClips);
  await expect(take).toHaveCount(1);
  await expect(take).not.toHaveAttribute("data-key", keyA!);
  await expect.poll(async () => Number(await take.getAttribute("data-bins"))).toBeGreaterThan(5);
  const keyB = await take.getAttribute("data-key");
  await expect(pill).toBeVisible();
  await expect(page.getByTestId("v3-live-take")).toHaveCount(1);            // one live take, not two

  // Again: that take is DELETED from the song (friends round 2), and a third one is growing.
  const again = await loop("loop_again", { targetId: kept.currentId });
  expect(again).toMatchObject({ ok: true, restarted: true });
  await expect(row(takesId).getByTestId("v3-clip")).toHaveCount(takesClips);
  await expect(row(leadId).getByTestId("v3-clip")).toHaveCount(leadClips + 1);
  await expect(take).toHaveCount(1);
  await expect(take).not.toHaveAttribute("data-key", keyB!);
  await expect(take).not.toHaveAttribute("data-key", keyA!);
  await expect.poll(async () => Number(await take.getAttribute("data-bins"))).toBeGreaterThan(5);
  await expect(page.getByTestId("v3-record")).toHaveClass(/on/);
  // The old bug coloured every wave clip on the armed lane as live: only the growing take
  // is, and any landed clip keeps its own colour.
  await expect(row(takesId).locator('[data-testid="v3-clip"] [data-live]')).toHaveCount(0);
  await expect(take.getByTestId("v3-silhouette")).toHaveAttribute("data-live", "true");

  // Each finished take was handed to its clip. The one Again deleted has no clip to go to:
  // its picture waits (bounded) for the clip an Undo would bring back, and nothing else does.
  expect(again.file).not.toBe("");
  await expect.poll(() => page.evaluate(() => (window as unknown as LiveWindow).__moshStore.getState().recWaveDone.map((t) => t.file)))
    .toEqual([again.file]);

  await loop("loop_stop");
  await expect(take).toHaveCount(0);
  await expect(pill).toHaveCount(0);
  await expect(row(takesId).getByTestId("v3-clip")).toHaveCount(takesClips + 1);   // the third pass; the redo was deleted
  await expect.poll(() => page.evaluate(() => {
    const s = (window as unknown as LiveWindow).__moshStore.getState();
    return { live: Object.keys(s.recWave).length, waiting: s.recWaveDone.map((t) => t.file) };
  })).toEqual({ live: 0, waiting: [again.file] });
});

test("the REC dot holds still under reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await bootV3(page);
  await pairKeys(page);
  await page.getByTestId("v3-record").click();
  const dot = page.getByTestId("v3-rec-pill").locator(".rec-dot");
  await expect(dot).toBeVisible();
  expect(await dot.evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  expect(await dot.evaluate((el) => getComputedStyle(el).animationName)).toBe("v3-rec-pulse");
  await page.getByTestId("v3-record").click();
});
