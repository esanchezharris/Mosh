import { test, expect, type Page } from "@playwright/test";
import { bootV3Start, commandTrace } from "./helpers";

// The first-run checklist's failure paths (StartChecklist.tsx), against the in-memory
// mock's fault knobs (bridge.mock.ts: ?mockFault=<comma list>, plus the older
// ?mockNoInput=1). Each test asserts what the rapper SEES and, where the fault reaches the
// session, what the mock's snapshot holds. The happy path lives in v3-checklist.spec.ts.
//
// Multiplayer (the song setup refusing a shared session) is out of reach in the mock:
// nothing there turns mp.active on, so it is not covered here.

type Snap = {
  session: { tempo: number; key: { tonic: string; mode: string; explicit?: boolean } };
  tracks: { id: string; name: string; armed?: boolean; monitor?: string;
    plugins?: { index: number; type: string; preset?: { id: string }; params?: { index: number; value: number }[] }[] }[];
  loop?: { engaged: boolean; leadTrackId?: string; takesTrackId?: string; phoneConnected?: boolean };
};
const snap = (page: Page): Promise<Snap> =>
  page.evaluate(() => (window as unknown as { __moshStore: { getState: () => { snapshot: unknown } } }).__moshStore.getState().snapshot) as Promise<Snap>;
const leadOf = (s: Snap) => s.tracks.find((t) => t.name === "Lead vocal");
const openItem = async (page: Page, key: "voice" | "phone") => {
  await page.getByTestId(`v3-check-item-${key}`).click();
  await expect(page.getByTestId("v3-checklist")).toHaveAttribute("data-current", key);
};

// ── the microphone ──────────────────────────────────────────────────────────────────

test("mic-denied: Voice says Mosh isn't allowed, offers Retry, blocks Sounds right, and Skip still works", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh", fault: "mic-denied" });
  await openItem(page, "voice");

  const mic = page.getByTestId("v3-check-mic");
  await expect(mic).toContainText("isn't allowed to use the microphone");
  await expect(mic).toHaveClass(/warn/);
  await expect(page.getByTestId("v3-check-mic-retry")).toBeVisible();
  // A permission problem, not a device one: no Audio settings button.
  await expect(page.getByTestId("v3-check-audio-settings")).toHaveCount(0);

  const ok = page.getByTestId("v3-check-voice-ok");
  await expect(ok).toBeDisabled();
  await expect(ok).toHaveText("Fix the microphone first");
  // The engine refused the arm: nothing is armed in the session, the Takes lane included.
  expect((await snap(page)).tracks.filter((t) => t.armed).map((t) => t.name)).toEqual([]);

  // Retry re-reads the permission; still denied, so nothing changes.
  await page.getByTestId("v3-check-mic-retry").click();
  await expect(mic).toContainText("isn't allowed to use the microphone");
  await expect(ok).toBeDisabled();

  await page.getByTestId("v3-check-skip-voice").click();
  await expect(page.getByTestId("v3-check-item-voice")).toHaveAttribute("data-state", "skipped");
  await expect(page.getByTestId("v3-booth")).toHaveCount(0);
});

test("mic-restricted: this Mac doesn't allow the mic, and there is nothing to retry", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh", fault: "mic-restricted" });
  await openItem(page, "voice");
  await expect(page.getByTestId("v3-check-mic")).toContainText("This Mac doesn't allow microphone access");
  await expect(page.getByTestId("v3-check-mic-retry")).toHaveCount(0);
  await expect(page.getByTestId("v3-check-voice-ok")).toBeDisabled();
  await expect(page.getByTestId("v3-check-voice-ok")).toHaveText("Fix the microphone first");
});

test("mic-timeout: nobody answered macOS, Retry is offered", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh", fault: "mic-timeout" });
  await openItem(page, "voice");
  await expect(page.getByTestId("v3-check-mic")).toContainText("nobody answered");
  await expect(page.getByTestId("v3-check-mic-retry")).toBeVisible();
  await expect(page.getByTestId("v3-check-voice-ok")).toHaveText("Fix the microphone first");
});

test("?mockNoInput=1: no input device → no-mic copy with Audio settings, and Sounds right stays off", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh", query: { mockNoInput: "1" } });
  await openItem(page, "voice");
  await expect(page.getByTestId("v3-check-mic")).toContainText("No microphone found");
  await expect(page.getByTestId("v3-check-audio-settings")).toBeVisible();
  await expect(page.getByTestId("v3-check-mic-retry")).toBeVisible();
  const ok = page.getByTestId("v3-check-voice-ok");
  await expect(ok).toBeDisabled();
  await expect(ok).toHaveText(/Fix the microphone first|Recording is unavailable/);
  // arm_track answered applied:false, so no track ever armed (the Takes lane included).
  expect((await snap(page)).tracks.filter((t) => t.armed).map((t) => t.name)).toEqual([]);
});

// ── the room ────────────────────────────────────────────────────────────────────────

test("speakers: the song opens with Hear myself off, the Headphones row names the device, and it warns without blocking", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh", fault: "speakers" });
  // Turned off on the track itself the moment the song was made, not just in the UI.
  // (On the Takes lane under the Lead: that is the track holding the mic.)
  await expect.poll(async () => (await snap(page)).tracks.find((t) => t.name === "Recording")?.monitor).toBe("off");
  await openItem(page, "voice");
  const row = page.getByTestId("v3-check-headphones");
  await expect(row).toHaveClass(/warn/);
  await expect(row).toContainText("Sound is coming out of MacBook Pro Speakers");
  const monitor = page.getByTestId("v3-check-monitor");
  await expect(monitor).toHaveText("Hear myself: Off");
  await expect(monitor).toHaveAttribute("aria-pressed", "false");
  // Speakers warn; they do not block: the mic is fine, so the rapper can still go.
  await expect(page.getByTestId("v3-check-voice-ok")).toHaveText("Sounds right");
});

// ── the speaker guard: headphones pulled out and plugged back in (speakerGuard.ts) ──────
// The mock's hardware hook (bridge.mock.ts __moshMockOutputChangedForTests) does what
// native does when the plug moves: the open output changes and "audio_route" is emitted,
// with no snapshot_invalidated. Nothing here picks a device by hand.

const TAKES = "Recording";
const SPEAKERS = "MacBook Pro Speakers";
const PHONES = "External Headphones";
const plug = (page: Page, outputDevice: string) => page.evaluate((name) => {
  (window as unknown as { __moshMockOutputChangedForTests: (n: string) => void }).__moshMockOutputChangedForTests(name);
}, outputDevice);
const monitorOf = async (page: Page, name: string) => (await snap(page)).tracks.find((t) => t.name === name)?.monitor;
const monitorCommands = async (page: Page) =>
  (await commandTrace(page)).filter((c) => c.command === "set_input_monitor").map((c) => (c.args as { mode?: string }).mode);
/** Everything the guard would do about the current output has been done: the checklist
 *  shows the new output, and two full engine round trips have come back since. */
const settled = async (page: Page, onSpeakers: boolean) => {
  const row = page.getByTestId("v3-check-headphones");
  if (onSpeakers) await expect(row).toHaveClass(/warn/); else await expect(row).not.toHaveClass(/warn/);
  await page.evaluate(async () => {
    const store = (window as unknown as { __moshStore: { getState: () => { refresh: () => Promise<void> } } }).__moshStore;
    await store.getState().refresh();
    await store.getState().refresh();
  });
};

test("headphones pulled out turn Hear myself off, and plugging them back in turns it on again", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await openItem(page, "voice");
  await expect(page.getByTestId("v3-check-monitor")).toHaveText("Hear myself: On");
  expect(await monitorOf(page, TAKES)).toBe("automatic");
  const sentBefore = (await monitorCommands(page)).length;

  await plug(page, SPEAKERS);
  await expect.poll(() => monitorOf(page, TAKES)).toBe("off");
  await expect(page.getByTestId("v3-check-monitor")).toHaveText("Hear myself: Off");
  await expect(page.getByTestId("v3-check-note")).toContainText("Hear myself is off: sound is playing through MacBook Pro Speakers");
  await expect(page.getByTestId("v3-check-headphones")).toHaveClass(/warn/);

  await plug(page, PHONES);
  await expect.poll(() => monitorOf(page, TAKES)).toBe("automatic");
  await expect(page.getByTestId("v3-check-monitor")).toHaveText("Hear myself: On");
  await expect(page.getByTestId("v3-check-note")).toHaveText("Headphones are back — Hear myself is on");
  await settled(page, false);
  // One mute, one restore, and nothing else since the first unplug: a flap (off, automatic,
  // off, automatic) or a doubled mute would show up here.
  expect((await monitorCommands(page)).slice(sentBefore)).toEqual(["off", "automatic"]);
});

test("a song that opened on speakers gets Hear myself back when headphones go in", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh", fault: "speakers" });
  await expect.poll(() => monitorOf(page, TAKES)).toBe("off");
  await openItem(page, "voice");
  await plug(page, PHONES);
  await expect.poll(() => monitorOf(page, TAKES)).toBe("automatic");
  await expect(page.getByTestId("v3-check-note")).toHaveText("Headphones are back — Hear myself is on");
});

test("Hear myself turned off by hand stays off when the headphones come back", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await openItem(page, "voice");
  await plug(page, SPEAKERS);
  await expect.poll(() => monitorOf(page, TAKES)).toBe("off");
  // The rapper takes the switch over: on (their call, over speakers: two clicks), then off.
  const monitor = page.getByTestId("v3-check-monitor");
  await monitor.click();
  await expect(page.getByTestId("v3-check-note")).toContainText("click HEAR again to turn it on anyway");
  await expect(monitor).toHaveText("Hear myself: Off");
  await monitor.click();
  await expect(monitor).toHaveText("Hear myself: On");
  await monitor.click();
  await expect(monitor).toHaveText("Hear myself: Off");
  const before = await monitorCommands(page);

  await plug(page, PHONES);
  await settled(page, false);
  expect(await monitorCommands(page), "the guard sends nothing: this Off is the rapper's").toEqual(before);
  expect(await monitorOf(page, TAKES)).toBe("off");
  await expect(monitor).toHaveText("Hear myself: Off");
});

test("Hear myself turned on over speakers is left alone, and the guard is back on duty at the next unplug", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await openItem(page, "voice");
  await plug(page, SPEAKERS);
  await expect.poll(() => monitorOf(page, TAKES)).toBe("off");
  const monitor = page.getByTestId("v3-check-monitor");
  const sent = (await monitorCommands(page)).length;
  await monitor.click();                                   // over speakers the first click only warns
  await expect(page.getByTestId("v3-check-note")).toContainText("so Hear myself would feed back");
  expect((await monitorCommands(page)).slice(sent), "nothing reached the engine").toEqual([]);
  await monitor.click();                                   // the second is the rapper's call
  await expect(monitor).toHaveText("Hear myself: On");
  await settled(page, true);
  expect(await monitorOf(page, TAKES), "not turned back off: the rapper chose it").toBe("automatic");

  await plug(page, PHONES);
  await settled(page, false);
  expect(await monitorOf(page, TAKES)).toBe("automatic");
  // Pulled out again: the override was for the last time only.
  await plug(page, SPEAKERS);
  await expect.poll(() => monitorOf(page, TAKES)).toBe("off");
  await expect(monitor).toHaveText("Hear myself: Off");
});

test("the track header's HEAR switch used on headphones does not switch the guard off for good", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await page.getByTestId("v3-check-dismiss").click();
  await expect(page.getByTestId("v3-checklist")).toHaveCount(0);
  const hear = page.locator('[data-testid="v3-track"]', { hasText: TAKES }).getByTestId("v3-track-hear");
  await expect(hear).toHaveAttribute("aria-pressed", "true");
  await hear.click();
  await expect(hear).toHaveAttribute("aria-pressed", "false");
  await hear.click();
  await expect(hear).toHaveAttribute("aria-pressed", "true");

  await plug(page, SPEAKERS);
  await expect.poll(() => monitorOf(page, TAKES)).toBe("off");
  await expect(hear).toHaveAttribute("aria-pressed", "false");
});

// ── friends round 2: the owner's unplug / replug, and HEAR over speakers ───────────────────
const returned = (page: Page, outputDevice: string, restore = true) => page.evaluate(([name, r]) => {
  (window as unknown as { __moshMockOutputReturnedForTests: (n: string, o?: { restore?: boolean }) => void })
    .__moshMockOutputReturnedForTests(name as string, { restore: r as boolean });
}, [outputDevice, restore] as const);
const audioOf = async (page: Page) => page.evaluate(() =>
  (window as unknown as { __moshStore: { getState: () => { snapshot?: { audio?: { outputDevice: string; intendedOutputDevice?: string } } } } })
    .__moshStore.getState().snapshot?.audio);

test("headphones open at launch, never picked by hand: pulled out and plugged back in, they are re-opened and Hear comes back", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await openItem(page, "voice");
  expect((await audioOf(page))?.intendedOutputDevice).toBeUndefined();      // nobody picked anything
  await plug(page, SPEAKERS);                                               // pulled: JUCE falls back
  await expect.poll(() => monitorOf(page, TAKES)).toBe("off");
  await expect.poll(async () => (await audioOf(page))?.intendedOutputDevice).toBe(PHONES);   // the lost output is the intention
  await returned(page, PHONES);                                             // plugged back in
  await expect.poll(async () => (await audioOf(page))?.outputDevice).toBe(PHONES);
  await expect.poll(() => monitorOf(page, TAKES)).toBe("automatic");
  await expect(page.getByTestId("v3-check-note")).toHaveText("Headphones are back — Hear myself is on");
});

test("HEAR over speakers with the chosen headphones plugged back in switches back to them first, and only then turns Hear on", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh" });
  await page.getByTestId("v3-check-dismiss").click();
  await plug(page, SPEAKERS);
  await expect.poll(() => monitorOf(page, TAKES)).toBe("off");
  await returned(page, PHONES, false);                                      // listed again, but not re-opened
  await expect.poll(async () => (await audioOf(page))?.outputDevice).toBe(SPEAKERS);
  const hear = page.locator('[data-testid="v3-track"]', { hasText: TAKES }).getByTestId("v3-track-hear");
  const before = (await commandTrace(page)).length;
  await hear.click();
  await expect(hear).toHaveAttribute("aria-pressed", "true");
  const sent = (await commandTrace(page)).slice(before).map((c) => c.command).filter((c) => c !== "list_audio_devices");
  expect(sent.indexOf("set_audio_device")).toBeGreaterThanOrEqual(0);
  expect(sent.indexOf("set_audio_device")).toBeLessThan(sent.indexOf("set_input_monitor"));
  expect((await audioOf(page))?.outputDevice).toBe(PHONES);
});

test("HEAR over speakers with no headphones: the notice explains, fits a 900 px window, and a second click within the window turns it on", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await bootV3Start(page, { seed: "fresh", fault: "speakers" });
  await page.getByTestId("v3-check-dismiss").click();
  await expect.poll(() => monitorOf(page, TAKES)).toBe("off");
  const hear = page.locator('[data-testid="v3-track"]', { hasText: TAKES }).getByTestId("v3-track-hear");
  const sent = (await monitorCommands(page)).length;
  await hear.click();
  const notice = page.getByTestId("v3-notice");
  await expect(notice).toContainText("so Hear myself would feed back");
  await expect(notice).toHaveAttribute("role", "status");
  expect((await monitorCommands(page)).slice(sent)).toEqual([]);
  // Inside the window: inset from the edge, no horizontal overflow.
  const box = (await notice.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(8);
  expect(box.x + box.width).toBeLessThanOrEqual(900 - 8);
  expect(await notice.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  // The dismiss clears it (the pending second click is not forgotten).
  await page.getByTestId("v3-notice-dismiss").click();
  await expect(notice).toHaveCount(0);
  await hear.click();
  await expect(hear).toHaveAttribute("aria-pressed", "true");
  expect((await monitorCommands(page)).slice(sent)).toEqual(["automatic"]);
});

// ── the tempo and the key ───────────────────────────────────────────────────────────────────────

test("bpm-fail: Couldn't hear the tempo, the field still works, and 92 confirmed sets the session to 92", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh", fault: "bpm-fail" });
  await page.getByTestId("v3-check-choose").click();
  const line = page.getByTestId("v3-check-tempo-line");
  await expect(line).toContainText("Couldn't hear the tempo");
  // The engine's raw refusal is not left on screen for the rapper.
  await expect(page.getByTestId("v3-check-note")).toHaveCount(0);
  const bpm = page.getByTestId("v3-check-bpm");
  await expect(bpm).toBeEnabled();
  await bpm.fill("92");
  const confirm = page.getByTestId("v3-check-bpm-confirm");
  // No pulse is not no key: the key was still heard, and the button says it will be used.
  await expect(line).toContainText("The key sounds like F minor");
  await expect(line).not.toContainText("120");
  await expect(confirm).toHaveText("Use 92 BPM, F minor");
  await confirm.click();
  await expect(page.getByTestId("v3-check-item-beat")).toHaveAttribute("data-state", "done");
  const s = await snap(page);
  expect(s.session.tempo).toBe(92);
  expect(s.session.key).toEqual({ tonic: "F", mode: "minor", explicit: true });
});

test("bpm-half: a low-confidence half-tempo guess reads Not sure, and ×2 brings it to 88", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh", fault: "bpm-half" });
  await page.getByTestId("v3-check-choose").click();
  const line = page.getByTestId("v3-check-tempo-line");
  await expect(line).toContainText("Not sure");
  await expect(line).toContainText("44");
  const bpm = page.getByTestId("v3-check-bpm");
  await expect(bpm).toHaveValue("44");
  await page.getByTestId("v3-check-bpm-double").click();
  await expect(bpm).toHaveValue("88");
  await expect(page.getByTestId("v3-check-bpm-confirm")).toHaveText("Use 88 BPM, F minor");
  await page.getByTestId("v3-check-bpm-confirm").click();
  await expect(page.getByTestId("v3-check-item-beat")).toHaveAttribute("data-state", "done");
  expect((await snap(page)).session.tempo).toBe(88);
});

test("key-fail: no key heard (drums only) says so, offers the tempo alone, and Use leaves the key and the tuner as they were", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh", fault: "key-fail" });
  const tunerParams = (s: Snap) => (leadOf(s)?.plugins ?? []).find((p) => p.type === "moshAutoTune")?.params
    ?.filter((p) => p.index <= 1).map((p) => p.value);
  const before = await snap(page);
  expect(tunerParams(before)).toHaveLength(2);
  await page.getByTestId("v3-check-choose").click();
  await expect(page.getByTestId("v3-check-tempo-line")).toHaveText("Suggested: 88 BPM. Couldn't hear a key.");
  await expect(page.getByTestId("v3-check-beat-scale")).toHaveValue("none");
  const confirm = page.getByTestId("v3-check-bpm-confirm");
  await expect(confirm).toHaveText("Use 88 BPM");
  await confirm.click();
  await expect(page.getByTestId("v3-check-item-beat")).toHaveAttribute("data-state", "done");
  const s = await snap(page);
  expect(s.session.tempo).toBe(88);
  expect(s.session.key).toEqual(before.session.key);
  expect(s.session.key.explicit).toBe(false);
  expect(tunerParams(s)).toEqual(tunerParams(before));
});

// ── the phone ───────────────────────────────────────────────────────────────────────

test("pairing-fail: the failure names the port, and Skip leaves the workspace as it is", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh", fault: "pairing-fail" });
  await openItem(page, "phone");
  await page.getByTestId("v3-check-show-code").click();
  const failed = page.getByTestId("v3-check-pair-failed");
  await expect(failed).toContainText("Couldn't start the phone link");
  await expect(failed).toContainText("47873");
  await expect(page.getByTestId("v3-check-qr")).toHaveCount(0);
  await page.getByTestId("v3-check-skip-phone").click();
  await expect(page.getByTestId("v3-check-item-phone")).toHaveAttribute("data-state", "skipped");
  await expect(page.getByTestId("v3-arrangement")).toBeVisible();
  await expect(page.getByTestId("v3-booth")).toHaveCount(0);
});

test("pairing-short: the code expires on screen, and New code mints a fresh token", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh", fault: "pairing-short" });
  await openItem(page, "phone");
  await page.getByTestId("v3-check-show-code").click();
  const url = page.getByTestId("v3-check-pad-url");
  await expect(url).toContainText("/pad#token=");
  const first = (await url.textContent()) ?? "";
  // The mock's token lives 3 s; the checklist ticks once a second.
  await expect(page.getByTestId("v3-check-pair-expired")).toBeVisible({ timeout: 5_000 });
  await expect(page.getByTestId("v3-check-pair-ttl")).toHaveCount(0);
  await page.getByTestId("v3-check-new-code").click();
  await expect(url).toContainText("/pad#token=");
  await expect(url).not.toHaveText(first);
});

test("phone-connect: the phone arrives, the checklist says what it controls, and nothing leaves the workspace", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh", fault: "phone-connect" });
  await openItem(page, "phone");
  await page.getByTestId("v3-check-show-code").click();
  await expect(page.getByTestId("v3-check-qr")).toBeVisible();
  // The mock connects 2 s after the mint.
  await expect(page.getByTestId("v3-check-phone-connected")).toBeVisible({ timeout: 5_000 });
  await expect(page.getByTestId("v3-check-phone-target")).toContainText("Record, Keep, Again and Hear on your phone work on Lead vocal");
  await expect(page.getByTestId("v3-check-item-phone")).toHaveAttribute("data-state", "done");
  const s = await snap(page);
  expect(s.loop?.phoneConnected).toBe(true);
  expect(s.loop?.leadTrackId).toBe(leadOf(s)?.id);
  // The old flow handed off to the Booth 1.5 s after the connect. Wait past that.
  await page.waitForTimeout(2_500);
  await expect(page.getByTestId("v3-booth")).toHaveCount(0);
  await expect(page.getByTestId("v3-arrangement")).toBeVisible();
});

// ── the vocal chain ─────────────────────────────────────────────────────────────────

test("lost-autotune: a Tuned Lead without its tuner asks for a fix, blocks Sounds right, and Clean Lead repairs it", async ({ page }) => {
  await bootV3Start(page, { seed: "fresh", fault: "lost-autotune" });
  await openItem(page, "voice");
  await expect(page.getByTestId("v3-check-fix-chain")).toBeVisible();
  await expect(page.getByTestId("v3-check-voice-ok")).toHaveText("Finish your voice");
  // The tuned repair is refused (the tuner still does not load) and rolled back.
  await page.getByTestId("v3-check-fix-chain").getByRole("button").click();
  await expect(page.getByTestId("v3-check-note")).toHaveText("The tuner didn't load. Try again.");
  await page.getByTestId("v3-check-clean").click();
  await expect(page.getByTestId("v3-check-clean")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("v3-check-fix-chain")).toHaveCount(0);
  await expect(page.getByTestId("v3-check-voice-ok")).toHaveText("Sounds right");
  const ids = (leadOf(await snap(page))?.plugins ?? []).filter((p) => p.preset).map((p) => p.preset!.id);
  expect(new Set(ids)).toEqual(new Set(["mosh.clean-lead"]));
});
