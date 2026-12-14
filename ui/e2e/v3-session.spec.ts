import { test, expect, type Page } from "@playwright/test";
import { bootV3, expectDispatched, commandTrace, nativeMenu } from "./helpers";

// Ported from session-lifecycle.spec.ts and export-dialog.spec.ts (v2 shell, retired).
//
// Session lifecycle: V3 reaches it from the native menu bar's File menu (New Song / Open… /
// Save / Save As…; src/app/MenuModel.h, driven here through the mock's __moshMockMenuForTests
// because the browser has no native menu) and the first-run Start flow (covered by
// v3-checklist / v3-start specs). The browser mock's file pickers answer deterministically
// (bridge.mock + bridge.pickers.test.ts), so the menu items dispatch real commands here. The
// song's name at the left of the top bar renames it (rename_project), by mouse and keyboard.
//
// Export: V3's only export surface is File ▸ Export Audio… (a save-file pick, then
// export_audio at the file's format / 24-bit). The v2 dialog's range / tail / loop / stems /
// bit-depth controls (ui/src/ui/ExportControls.tsx) are not mounted anywhere in V3, so those
// behaviours are kept by driving the same commands through the store (the path the UI uses),
// marked NO-V3-UI in the tests below.
//
// Not ported: the v2 launch picker (Continue / Start empty / Recent rows, ?picker=1). V3 has
// no such screen; launch is the Start flow (v3-checklist.spec.ts, bootV3Start).

type Snap = { tracks: unknown[]; session: { editFile: string; recentProjects?: { path: string; name: string }[] } };
type Res = { ok: boolean; error?: string; data?: Record<string, unknown> };
type MoshWindow = Window & { __moshStore: { getState: () => { snapshot: Snap; exec: (c: string, a?: object) => Promise<Res> } } };

const snap = (page: Page) => page.evaluate(() => (window as unknown as MoshWindow).__moshStore.getState().snapshot);
const exec = (page: Page, command: string, args: object = {}) =>
  page.evaluate(([c, a]) => (window as unknown as MoshWindow).__moshStore.getState().exec(c as string, a as object), [command, args] as const);

test("the song title renames the song: click, type, Enter; the file on disk follows and Recent names only the new one", async ({ page }) => {
  await bootV3(page);
  await expect(page.getByTestId("v3-file-trigger")).toHaveCount(0);          // the old dropdown is gone
  const before = (await snap(page)).session.editFile;
  const title = page.getByTestId("v3-song-title");
  await expect(title).toHaveText(before.split("/").pop()!.replace(/\.[^.]+$/, ""));   // anti-vacuity
  await title.click();
  const input = page.getByTestId("v3-song-title-input");
  await expect(input).toBeFocused();
  await input.fill("Night drive");
  await input.press("Enter");
  await expectDispatched(page, "rename_project", { name: "Night drive" });
  const dir = before.slice(0, before.lastIndexOf("/"));
  const ext = before.slice(before.lastIndexOf("."));
  await expect.poll(async () => (await snap(page)).session.editFile).toBe(`${dir}/Night drive${ext}`);
  await expect(title).toHaveText("Night drive");
  const recents = ((await snap(page)).session.recentProjects ?? []).map((p) => p.path);
  expect(recents).toContain(`${dir}/Night drive${ext}`);
  expect(recents).not.toContain(before);
});

test("rename_project: Escape cancels, and a name another song has is refused with the reason shown", async ({ page }) => {
  await bootV3(page);
  const title = page.getByTestId("v3-song-title");
  const name = (await title.textContent())!;
  await title.click();
  await page.getByTestId("v3-song-title-input").fill("Never mind");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("v3-song-title-input")).toHaveCount(0);
  await expect(title).toHaveText(name);
  expect((await commandTrace(page)).some((c) => c.command === "rename_project")).toBe(false);

  // Another song "Taken" next to this one (Save As, then back).
  const here = (await snap(page)).session.editFile;
  const taken = here.slice(0, here.lastIndexOf("/") + 1) + "Taken" + here.slice(here.lastIndexOf("."));
  expect((await exec(page, "save_as", { file: taken })).ok).toBe(true);
  expect((await exec(page, "open_project", { file: here })).ok).toBe(true);
  await expect(title).toHaveText(name);
  await title.click();
  await page.getByTestId("v3-song-title-input").fill("Taken");
  await page.getByTestId("v3-song-title-input").press("Enter");
  await expect(page.getByText('a song called "Taken" is already there')).toBeVisible();
  expect((await snap(page)).session.editFile).toBe(here);
  await expect(title).toHaveText(name);
});

test("new_project: File › New Song gives a genuinely empty arrangement, and the session you left stays in Recent", async ({ page }) => {
  await bootV3(page);
  await expect(page.getByTestId("v3-track")).toHaveCount(3);               // anti-vacuity: the seed has tracks
  const left = (await snap(page)).session.editFile;
  await nativeMenu(page, "new_project");
  await expectDispatched(page, "new_project");
  await expect(page.getByTestId("v3-track")).toHaveCount(0);
  expect((await snap(page)).tracks).toHaveLength(0);
  // Mirrors native rememberProject(editPath): New must not be a one-way door.
  const recents = (await snap(page)).session.recentProjects ?? [];
  expect(recents.map((p) => p.path), "the session we left is gone from Recent").toContain(left);
});

test("open_recent reopens the session you left, with its tracks", async ({ page }) => {
  await bootV3(page);
  const left = (await snap(page)).session.editFile;
  await nativeMenu(page, "new_project");
  await expect(page.getByTestId("v3-track")).toHaveCount(0);
  const idx = ((await snap(page)).session.recentProjects ?? []).findIndex((p) => p.path === left);
  expect(idx).toBeGreaterThanOrEqual(0);
  // NO-V3-UI: V3 has no Recent list; open_recent is driven through the store.
  expect((await exec(page, "open_recent", { index: idx })).ok).toBe(true);
  await expect(page.getByTestId("v3-track")).toHaveCount(3);
  expect((await snap(page)).session.editFile).toBe(left);
  // An index past the end is an error result, not a silent no-op.
  const bad = await exec(page, "open_recent", { index: 99 });
  expect(bad.ok).toBe(false);
});

test("open_project: Open… opens the picked project", async ({ page }) => {
  await bootV3(page);
  await nativeMenu(page, "open_project");
  await expectDispatched(page, "open_project", { file: "/mock/sessions/protools-tonight.mosh" });
  await expect.poll(async () => (await snap(page)).session.editFile).toBe("/mock/sessions/protools-tonight.mosh");
});

test("save and save_as: the menu dispatches both, and Save As renames the open project", async ({ page }) => {
  await bootV3(page);
  await nativeMenu(page, "save");
  await expectDispatched(page, "save");
  await nativeMenu(page, "save_as");
  await expectDispatched(page, "save_as", { file: "/mock/sessions/protools-tonight.mosh" });
  await expect.poll(async () => (await snap(page)).session.editFile).toBe("/mock/sessions/protools-tonight.mosh");
  await expect(page.getByTestId("v3-song-title")).toHaveText("protools-tonight");
});

test("export_audio: File ▸ Export Audio… renders the mix at the picked file's format", async ({ page }) => {
  await bootV3(page);
  await nativeMenu(page, "export_audio");
  await expectDispatched(page, "export_audio", { file: "/mock/exports/mix.wav", format: "wav", bitDepth: 24 });
});

// NO-V3-UI — v3 has no export dialog; these keep the range / tail / depth / stems commands
// covered through the same store path the v2 ExportControls used.
test("export_audio range, tail and bit depth through the store (NO-V3-UI)", async ({ page }) => {
  await bootV3(page);
  const full = await exec(page, "export_audio", { format: "wav", bitDepth: 24 });
  expect(full.ok).toBe(true);

  const custom = await exec(page, "export_audio", { format: "wav", bitDepth: 24, range: "custom", start: 0.5, end: 2, tail: "include", tailSeconds: 2 });
  expect(custom.ok).toBe(true);
  expect(custom.data).toMatchObject({ range: "custom", rangeStart: 0.5, rangeEnd: 2, seconds: 1.5, tail: "include", endAllowance: 2 });
  expect(String(custom.data?.file)).toContain(".wav");

  const loop = await exec(page, "export_audio", { format: "wav", bitDepth: 24, range: "loop" });
  expect(loop.data).toMatchObject({ range: "loop" });

  const sixteen = await exec(page, "export_audio", { format: "wav", bitDepth: 16 });
  expect(sixteen.ok).toBe(true);
  expect(sixteen.data).toMatchObject({ bitDepth: 16 });
});

test("export_stems writes one file per non-empty track (NO-V3-UI)", async ({ page }) => {
  await bootV3(page);
  const r = await exec(page, "export_stems", { format: "wav", bitDepth: 24 });
  expect(r.ok).toBe(true);
  const d = r.data as { dir?: string; count?: number; stems?: { file: string }[] };
  expect(d.dir).toBeTruthy();
  expect(d.count).toBe(d.stems?.length);
  expect(d.count).toBeGreaterThan(0);
  // The commands really went through the same trace the UI's clicks do.
  const names = (await commandTrace(page)).map((c) => c.command);
  expect(names).toContain("export_stems");
});
