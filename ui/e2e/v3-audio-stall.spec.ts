import { test, expect, type Page } from "@playwright/test";
import { bootV3, expectDispatched } from "./helpers";

// Friends round 2 (2026-12-14) — the audio-stall watchdog's notice (AudioStallNotice.tsx).
// The native watchdog (src/audio/AudioStallWatchdog.h) sends "audio_stall" once per episode
// and publishes the newest unacknowledged stall as snapshot.session.lastAudioStall; here the
// mock seeds a stall left by an earlier launch (?mockAudioStall=1) or emits the live event.
// Dismiss is dismiss_audio_stall; "Reveal report" is a native function with no browser
// Finder, so the browser shows its refusal.

type MoshWindow = Window & {
  __moshStore: { getState: () => { snapshot: { session: { lastAudioStall?: { id: string } } } } };
  __moshMockEmitForTests: (type: string, payload?: unknown) => void;
};

const pendingId = (page: Page) =>
  page.evaluate(() => (window as unknown as MoshWindow).__moshStore.getState().snapshot.session.lastAudioStall?.id ?? null);

test("a stall from the last launch shows once, names its plug-ins, and Dismiss sends dismiss_audio_stall", async ({ page }) => {
  await bootV3(page, "mockAudioStall=1");
  const notice = page.getByTestId("audio-stall-notice");
  await expect(notice).toBeVisible();
  await expect(notice).toHaveAttribute("data-kind", "callback_stuck");
  await expect(notice).toContainText("Last time, audio stopped responding");
  await expect(page.getByTestId("audio-stall-suspects")).toContainText("The God Particle");
  expect(await pendingId(page)).not.toBeNull();                       // anti-vacuity

  await page.getByTestId("audio-stall-reveal").click();
  await expect(page.getByTestId("audio-stall-reveal-error")).toContainText("Reveal works in the Mosh app");

  await page.getByTestId("audio-stall-dismiss").click();
  await expectDispatched(page, "dismiss_audio_stall");
  await expect(notice).toHaveCount(0);
  await expect.poll(() => pendingId(page)).toBeNull();
});

test("no stall, no notice; a live audio_stall event shows the restart line", async ({ page }) => {
  await bootV3(page);
  await expect(page.getByTestId("v3-arrangement")).toBeVisible();
  await expect(page.getByTestId("audio-stall-notice")).toHaveCount(0);

  await page.evaluate(() => (window as unknown as MoshWindow).__moshMockEmitForTests("audio_stall", {
    id: "20261214-120500000Z-callback_stuck", kind: "callback_stuck",
    reportPath: "/mock/logs/audio-stall-20261214-120500000Z-callback_stuck.txt", sinceMs: 900,
  }));
  const notice = page.getByTestId("audio-stall-notice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("Audio stopped responding. Your work is autosaved; restart Mosh.");

  // A malformed payload is ignored rather than shown.
  await page.getByTestId("audio-stall-dismiss").click();
  await expect(notice).toHaveCount(0);
  await page.evaluate(() => (window as unknown as MoshWindow).__moshMockEmitForTests("audio_stall", { kind: "nope" }));
  await expect(notice).toHaveCount(0);
});

test("a stall that comes back by itself stops asking for a restart", async ({ page }) => {
  await bootV3(page);
  await expect(page.getByTestId("v3-arrangement")).toBeVisible();
  const emit = (type: string, payload: unknown) =>
    page.evaluate(([t, p]) => (window as unknown as MoshWindow).__moshMockEmitForTests(t as string, p), [type, payload] as const);
  await emit("audio_stall", {
    id: "20261214-121000000Z-callback_stuck", kind: "callback_stuck",
    reportPath: "/mock/logs/audio-stall-20261214-121000000Z-callback_stuck.txt", sinceMs: 600,
  });
  const notice = page.getByTestId("audio-stall-notice");
  await expect(notice).toContainText("restart Mosh");
  await expect(notice).toHaveAttribute("data-recovered", "false");

  // Another episode's recovery changes nothing here.
  await emit("audio_stall_recovered", { id: "some-other-stall" });
  await expect(notice).toContainText("restart Mosh");

  await emit("audio_stall_recovered", { id: "20261214-121000000Z-callback_stuck" });
  await expect(notice).toHaveAttribute("data-recovered", "true");
  await expect(notice).toContainText("Audio stopped for a moment and came back. A report was saved.");
  await expect(notice).not.toContainText("restart");
});

test("a Reveal error stays with its stall: the next stall opens without it", async ({ page }) => {
  await bootV3(page, "mockAudioStall=1");
  const notice = page.getByTestId("audio-stall-notice");
  await expect(notice).toBeVisible();
  await page.getByTestId("audio-stall-reveal").click();
  await expect(page.getByTestId("audio-stall-reveal-error")).toBeVisible();   // anti-vacuity
  await page.getByTestId("audio-stall-dismiss").click();
  await expect(notice).toHaveCount(0);

  await page.evaluate(() => (window as unknown as MoshWindow).__moshMockEmitForTests("audio_stall", {
    id: "20261214-122000000Z-playhead_stuck", kind: "playhead_stuck",
    reportPath: "/mock/logs/audio-stall-20261214-122000000Z-playhead_stuck.txt", sinceMs: 1500,
  }));
  await expect(notice).toBeVisible();
  await expect(notice).toHaveAttribute("data-kind", "playhead_stuck");
  await expect(page.getByTestId("audio-stall-reveal-error")).toHaveCount(0);
});
