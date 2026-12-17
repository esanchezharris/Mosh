import { test, expect, type Page } from "@playwright/test";
import { bootV3, commandTrace, expectDispatched } from "./helpers";

// Quick record (QuickRecord.tsx): the TopBar's "Quick record" button opens one row of six
// big buttons directly above the Moshi dock. They are the recording loop's own commands
// (loop_record / keep / again / hear / play_all / stop), run without leaving the
// workspace: the Booth view never appears. A song with no Takes lane gets one explicit
// setup button, and Record creates nothing until it is pressed.
//
// What this pins is the UI against the dev mock. That a take is audible, lands in time and
// comes from a real input stays an owner row in docs/VERIFICATION.md.

const PADS = ["record", "keep", "again", "hear", "play-all", "stop"] as const;
const pad = (page: Page, action: (typeof PADS)[number]) => page.getByTestId(`v3-quick-pad-${action}`);
const loopCommands = async (page: Page) =>
  (await commandTrace(page)).map((c) => c.command).filter((c) => c.startsWith("loop_") || c === "create_track");
const count = async (page: Page, command: string) =>
  (await commandTrace(page)).filter((c) => c.command === command).length;

async function selectKeys(page: Page): Promise<void> {
  const keys = page.locator('[data-testid="v3-track"]').filter({ hasText: "Keys" });
  await keys.getByRole("button", { name: /^Select track/ }).click();
  await expect(page.getByTestId("v3-inspector")).toHaveAttribute("data-track-id", (await keys.getAttribute("data-track-id"))!);
}

test("the strip opens above the Moshi dock: one row of six equal big buttons, and closes again", async ({ page }) => {
  await bootV3(page);
  const trigger = page.getByTestId("v3-quick-record-trigger");
  const strip = page.getByTestId("v3-quick-record");
  await expect(trigger).toHaveText("Quick record");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(strip).toHaveCount(0);

  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(strip).toBeVisible();
  await expect(page.getByTestId("v3-quick-status")).toHaveAttribute("aria-live", "polite");
  await expect(page.getByTestId("v3-quick-pads").getByRole("button")).toHaveText(
    ["Record", "Keep", "Again", "Review", "Play all", "Stop"]);

  // directly above the dock: same column, the strip's bottom edge is the dock's top edge
  const stripBox = (await strip.boundingBox())!;
  const dockBox = (await page.getByTestId("v3-moshi-dock").boundingBox())!;
  expect(stripBox.y + stripBox.height).toBeLessThanOrEqual(dockBox.y + 1);
  expect(Math.abs(stripBox.y + stripBox.height - dockBox.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(stripBox.x - dockBox.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(stripBox.width - dockBox.width)).toBeLessThanOrEqual(1);
  // ...and it is not inside the dock, which goes inert while recording
  await expect(page.getByTestId("v3-moshi-dock").getByTestId("v3-quick-record")).toHaveCount(0);

  // one row, six equal buttons, each at least 56px tall
  const boxes = [];
  for (const action of PADS) boxes.push((await pad(page, action).boundingBox())!);
  for (const box of boxes) {
    expect(box.height).toBeGreaterThanOrEqual(56);
    expect(Math.abs(box.y - boxes[0].y)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.width - boxes[0].width)).toBeLessThanOrEqual(1);
  }
  for (let i = 1; i < boxes.length; i += 1) expect(boxes[i].x).toBeGreaterThan(boxes[i - 1].x + boxes[i - 1].width - 1);
  expect(boxes[0].width).toBeGreaterThan(120);

  // the record button is the record colour (the transport's own)
  const recordColour = await pad(page, "record").evaluate((el) => getComputedStyle(el).backgroundColor);
  const token = await page.getByTestId("v3-shell").evaluate((el) => {
    const probe = document.createElement("span");
    probe.style.backgroundColor = "var(--record)";
    el.appendChild(probe);
    const colour = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return colour;
  });
  expect(recordColour).toBe(token);

  await expect(page.getByTestId("v3-booth")).toHaveCount(0);
  await expect(page.getByTestId("v3-arrangement")).toBeVisible();
  expect(await loopCommands(page), "opening the strip sends nothing").toEqual([]);

  await trigger.click();
  await expect(strip).toHaveCount(0);
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
});

test("a song with no Takes lane: Record is dark, the setup button adds the lane, then the six pads run the loop", async ({ page }) => {
  await bootV3(page);
  await page.getByLabel("Count-in").selectOption("0");
  await selectKeys(page);
  const tracks = page.locator('[data-testid="v3-track"]');
  await expect(tracks).toHaveCount(3);

  await page.getByTestId("v3-quick-record-trigger").click();
  const status = page.getByTestId("v3-quick-status");
  const setup = page.getByTestId("v3-quick-setup");
  const transportRec = page.getByTestId("v3-record");

  // ── not set up: nothing to press but the explicit setup ──────────────────────────
  for (const action of PADS) await expect(pad(page, action)).toBeDisabled();
  await expect(setup).toHaveText("Set up takes on Keys");
  await expect(status).toContainText("no recording lane");
  await pad(page, "record").click({ force: true });           // a dark Record does nothing
  await expect(tracks).toHaveCount(3);
  expect(await loopCommands(page)).toEqual([]);

  await setup.click();
  await expectDispatched(page, "loop_setup");
  await expect(tracks).toHaveCount(4);
  await expect(tracks.filter({ hasText: "Keys · Takes" })).toHaveCount(1);
  await expect(setup).toHaveCount(0);
  await expect(pad(page, "record")).toBeEnabled();
  await expect(pad(page, "keep")).toBeDisabled();             // no take yet
  await expect(pad(page, "hear")).toBeDisabled();
  expect(await count(page, "loop_record"), "setting up does not start a take").toBe(0);

  // ── Record ───────────────────────────────────────────────────────────────────────
  await pad(page, "record").click();
  await expectDispatched(page, "loop_record");
  await expect(transportRec).toHaveClass(/on/);
  await expect(pad(page, "record")).toBeDisabled();
  await expect(pad(page, "record")).toHaveAttribute("aria-pressed", "true");
  await expect(status).toContainText("Rolling from bar");

  // ── Keep: keeps this take and rolls straight into the next ───────────────────────
  await pad(page, "keep").click();
  await expectDispatched(page, "loop_keep");
  await expect(status).toContainText("Kept Part 1");
  await expect(transportRec).toHaveClass(/on/);

  // ── Again: deletes the take being sung (friends round 2) and rolls again ─────────
  await pad(page, "again").click();
  await expectDispatched(page, "loop_again");
  await expect(status).toContainText("Deleted Part 2");
  await expect(transportRec).toHaveClass(/on/);

  // ── Stop ─────────────────────────────────────────────────────────────────────────
  await pad(page, "stop").click();
  await expectDispatched(page, "loop_stop");
  await expect(transportRec).not.toHaveClass(/on/);
  await expect(status).toHaveText("Stopped");

  // Space still belongs to the transport with a pad focused: it plays, and it does not
  // press Stop a second time.
  const play = page.getByTestId("v3-play");
  await expect(play).toHaveAttribute("aria-label", "Play");
  const stopsBefore = await count(page, "loop_stop");
  await pad(page, "stop").focus();
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-label", "Pause");
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-label", "Play");
  expect(await count(page, "loop_stop")).toBe(stopsBefore);

  // ── Review: plays the last take, named by id ─────────────────────────────────────
  await expect(pad(page, "hear")).toBeEnabled();
  await pad(page, "hear").click();
  await expect.poll(async () => (await commandTrace(page)).find((c) => c.command === "loop_hear")?.args.targetId)
    .toMatch(/^mock-pass-\d+$/);
  await expect(play).toHaveAttribute("aria-label", "Pause");
  await expect(transportRec).not.toHaveClass(/on/);
  await pad(page, "stop").click();
  await expect(play).toHaveAttribute("aria-label", "Play");

  // ── Play all ─────────────────────────────────────────────────────────────────────
  await pad(page, "play-all").click();
  await expectDispatched(page, "loop_play_all");
  await expect(play).toHaveAttribute("aria-label", "Pause");
  await pad(page, "stop").click();
  await expect(play).toHaveAttribute("aria-label", "Play");

  // the whole session happened in the workspace
  await expect(page.getByTestId("v3-booth")).toHaveCount(0);
  await expect(page.getByTestId("v3-arrangement")).toBeVisible();
  await expect(page.getByTestId("v3-quick-record")).toBeVisible();
  // every pad's command went out, and no track was created along the way
  expect(await loopCommands(page)).toEqual(expect.arrayContaining(
    ["loop_setup", "loop_record", "loop_keep", "loop_again", "loop_stop", "loop_hear", "loop_play_all"]));
  expect(await count(page, "create_track")).toBe(0);
});

test("a Record that does not roll says why in the strip and in the workspace's error bar", async ({ page }) => {
  await bootV3(page, "mockNoInput=1");
  await selectKeys(page);
  await page.getByTestId("v3-quick-record-trigger").click();
  await page.getByTestId("v3-quick-setup").click();
  await expect(pad(page, "record")).toBeEnabled();

  await pad(page, "record").click();
  // Named by the lane's own track name (in a template song that is "Recording"), never a
  // "Takes lane" the singer cannot find.
  await expect(page.getByTestId("v3-quick-status")).toContainText('Not recording: "Keys · Takes" has no usable input');
  await expect(page.getByRole("alert").filter({ hasText: '"Keys · Takes" has no usable input' })).toBeVisible();
  await expect(page.getByTestId("v3-record")).not.toHaveClass(/on/);
  await expect(pad(page, "record")).toBeEnabled();            // not stuck dark
  await expect(pad(page, "record")).toHaveAttribute("aria-pressed", "false");
});

// ── the count-in, seen by the assembled UI ───────────────────────────────────────────────
// The mock rolls a loop start from one bar before its entry when the count-in is on
// (bridge.mock.ts loopStartCapture), as the engine does: recording, but not the take yet.
test("a count-in start: the pill reads COUNT IN and only Stop is live, then the take begins", async ({ page }) => {
  await bootV3(page);
  await selectKeys(page);
  await page.getByTestId("v3-quick-record-trigger").click();
  await page.getByTestId("v3-quick-setup").click();
  await expect(pad(page, "record")).toBeEnabled();
  // Room for a pre-roll: the next pass enters at bar 3, with one bar counted in.
  await page.evaluate(async () => {
    const store = (window as unknown as { __moshStore: { getState: () => { exec: (c: string, a?: Record<string, unknown>) => Promise<unknown>; refresh: () => Promise<void> } } }).__moshStore.getState();
    await store.exec("loop_navigate", { bar: 3 });
    await store.refresh();
  });
  await page.getByLabel("Count-in").selectOption("1");

  await pad(page, "record").click();
  await expectDispatched(page, "loop_record");
  const pill = page.getByTestId("v3-rec-pill");
  await expect(pill).toHaveText("COUNT IN");
  await expect(pill).toHaveAttribute("data-state", "count-in");
  // Inside the count-in there is no take to keep or redo: every pad but Stop is dark.
  for (const action of PADS) {
    if (action === "stop") await expect(pad(page, action)).toBeEnabled();
    else await expect(pad(page, action)).toBeDisabled();
  }
  expect(await count(page, "loop_keep")).toBe(0);

  // The downbeat: the same pill counts the take, and Keep / Again come alive.
  await expect(pill).toHaveText(/^REC \d:\d\d · Keys · Takes$/);
  await expect(pill).toHaveAttribute("data-state", "recording");
  await expect(pad(page, "keep")).toBeEnabled();
  await expect(pad(page, "again")).toBeEnabled();
  await pad(page, "stop").click();
  await expect(pill).toHaveCount(0);
});

// ── the speaker guard and a loop start ───────────────────────────────────────────────────
// A reopened song over speakers: monitoring is on automatic and NOTHING is armed, so nothing
// is heard yet. Record arms the Takes lane and rolls in the same command; a guard that waits
// to see an armed lane mutes too late (the engine defers a monitor change to the end of the
// take), and the microphone feeds the speakers for the whole take.
test("over speakers the Takes lane is muted before Record can open the microphone", async ({ page }) => {
  await bootV3(page);
  const plug = (outputDevice: string) => page.evaluate((name) => {
    (window as unknown as { __moshMockOutputChangedForTests: (n: string) => void }).__moshMockOutputChangedForTests(name);
  }, outputDevice);
  const takes = async () => {
    const snap = await page.evaluate(() => (window as unknown as { __moshStore: { getState: () => { snapshot: { tracks: { name: string; id: string; armed?: boolean; monitor?: string }[]; transport: { recording: boolean } } } } }).__moshStore.getState().snapshot);
    const lane = snap.tracks.find((t) => t.name === "Keys · Takes");
    return { id: lane?.id ?? "", armed: lane?.armed === true, monitor: lane?.monitor ?? "automatic", recording: snap.transport.recording };
  };
  const exec = (command: string, args: Record<string, unknown>) => page.evaluate(async ([c, a]) => {
    const store = (window as unknown as { __moshStore: { getState: () => { exec: (c: string, a?: Record<string, unknown>) => Promise<unknown>; refresh: () => Promise<void> } } }).__moshStore.getState();
    await store.exec(c as string, a as Record<string, unknown>);
    await store.refresh();
  }, [command, args] as const);

  // Headphones in while the song is set up, so the lane is on automatic by the guard's own hand.
  await plug("External Headphones");
  await selectKeys(page);
  await page.getByTestId("v3-quick-record-trigger").click();
  await page.getByTestId("v3-quick-setup").click();
  await expect(pad(page, "record")).toBeEnabled();
  await expect.poll(async () => (await takes()).monitor).toBe("automatic");
  await exec("arm_track", { trackId: (await takes()).id, armed: false });
  expect(await takes()).toMatchObject({ armed: false, monitor: "automatic", recording: false });
  const monitorModes = async () => (await commandTrace(page)).filter((c) => c.command === "set_input_monitor").map((c) => (c.args as { mode?: string }).mode);
  const sentBefore = (await monitorModes()).length;

  // The headphones come out. Nothing is armed, and the lane is muted all the same.
  await plug("MacBook Pro Speakers");
  await expect.poll(async () => (await takes()).monitor).toBe("off");
  expect((await takes()).armed).toBe(false);

  await pad(page, "record").click();
  await expectDispatched(page, "loop_record");
  await expect(page.getByTestId("v3-record")).toHaveClass(/on/);
  // Rolling, armed, and silent: the mute was in place before the take, not queued behind it.
  expect(await takes()).toMatchObject({ armed: true, monitor: "off", recording: true });
  const trace = (await commandTrace(page)).map((c) => `${c.command}${c.command === "set_input_monitor" ? `:${(c.args as { mode?: string }).mode}` : ""}`);
  expect(trace.lastIndexOf("set_input_monitor:off")).toBeGreaterThan(-1);
  expect(trace.lastIndexOf("set_input_monitor:off")).toBeLessThan(trace.indexOf("loop_record"));
  expect((await monitorModes()).slice(sentBefore)).toEqual(["off"]);
  await pad(page, "stop").click();
});

// Friends round 2, the owner's report: takes recorded, then deleted, a click near bar 1,
// Record -- and the take started where the old ones had been, not at the click. Record now
// starts from the playhead: a seek (ruler or lane click) moves the loop's start.
type QrWindow = Window & { __moshStore: { getState: () => {
  exec: (c: string, a?: Record<string, unknown>) => Promise<{ ok: boolean; data?: Record<string, unknown> }>;
  snapshot: { tracks: { id: string; name: string; clips: { id: string; start: number; moshLoopPassId?: string }[] }[];
    loop?: { takesTrackId: string; listening: { entryQn: number } } };
} } };
const run = (page: Page, command: string, args: Record<string, unknown> = {}) => page.evaluate(async ([c, a]) =>
  (await (window as unknown as QrWindow).__moshStore.getState().exec(c as string, a as Record<string, unknown>)).data ?? {}, [command, args] as const);

test("Again leaves no clip and Undo brings the same clip back (the mock: one step); after deleting takes, a click at bar 1 then Record starts at bar 1", async ({ page }) => {
  await bootV3(page);
  await page.getByLabel("Count-in").selectOption("0");
  await selectKeys(page);
  await page.getByTestId("v3-quick-record-trigger").click();
  await page.getByTestId("v3-quick-setup").click();
  await expectDispatched(page, "loop_setup");
  const status = page.getByTestId("v3-quick-status");
  const takesRow = () => page.locator('[data-testid="v3-track"]').filter({ hasText: "Keys · Takes" });

  // Two takes, sung further into the song: the playhead was at bar 3 (4 s at 120 BPM).
  await page.getByTestId("v3-ruler").click({ position: { x: 320 + 3, y: 10 } });
  await pad(page, "record").click();
  await expect(status).toContainText("Rolling from bar 3");
  await pad(page, "stop").click();
  await expect(takesRow().getByTestId("v3-clip")).toHaveCount(1);
  const part1 = await takesRow().getByTestId("v3-clip").first().getAttribute("data-clip-id");
  // Again on that take: its clip leaves the song, and Undo (the Mac's) brings the same one back.
  await pad(page, "again").click();
  await expect(status).toContainText("Deleted Part 1");
  await expect(takesRow().locator(`[data-testid="v3-clip"][data-clip-id="${part1}"]`)).toHaveCount(0);
  await pad(page, "stop").click();
  await expect(takesRow().locator(`[data-testid="v3-clip"][data-clip-id="${part1}"]`)).toHaveCount(0);
  // WHAT THIS PINS IS THE MOCK (as v3-record.spec.ts explains): the mock's `loop_stop`
  // landing pushes no undo step, so this one ⌘Z reverses the Again. Natively the Stop above
  // landed the restarted pass as its own `loop_capture` step: the first ⌘Z removes that
  // pass and the SECOND brings Part 1 back (docs/PHONE_PAD.md, VERIFICATION REC-again-playhead).
  await page.keyboard.press("ControlOrMeta+z");
  await expect(takesRow().locator(`[data-testid="v3-clip"][data-clip-id="${part1}"]`)).toHaveCount(1);
  const passes = await page.evaluate(() => (window as unknown as QrWindow).__moshStore.getState().snapshot.tracks
    .flatMap((t) => t.clips).filter((c) => c.moshLoopPassId).map((c) => c.id));
  // Delete every take by hand, as the owner did.
  for (const clipId of passes) await run(page, "remove_clip", { clipId });
  await expect(takesRow().getByTestId("v3-clip")).toHaveCount(0);

  // A click on an EMPTY lane near bar 1 seeks there (snapped), then Record.
  const lane = takesRow().locator(".lane");
  const box = (await lane.boundingBox())!;
  await page.mouse.click(box.x + 1 + 6, box.y + box.height / 2);           // 6 px past bar 1 snaps to it
  await expect.poll(() => page.evaluate(() => (window as unknown as QrWindow).__moshStore.getState().snapshot.loop?.listening.entryQn)).toBe(0);
  await pad(page, "record").click();
  await expect(status).toContainText("Rolling from bar 1");
  await pad(page, "stop").click();
  const landed = await page.evaluate(() => (window as unknown as QrWindow).__moshStore.getState().snapshot.tracks
    .flatMap((t) => t.clips).filter((c) => c.moshLoopPassId).map((c) => c.start));
  expect(landed).toEqual([0]);
});
