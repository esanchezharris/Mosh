import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import { useV3 } from "./shellState";
import { useStartMemory } from "./startMemory";
import { createRecordingSong } from "./startSong";
import { runAction } from "../menuActions";
import { SHELL_MENU_ACTIONS, runShellMenuAction } from "./nativeMenu";

vi.mock("./startSong", () => ({ createRecordingSong: vi.fn(async () => true) }));
vi.mock("../menuActions", async (orig) => ({ ...(await orig<typeof import("../menuActions")>()), runAction: vi.fn(async () => {}) }));

// The shell half of the native menu bar (src/app/MenuModel.h): the intents the V3 shell
// handles itself. The other half (runAction ids) is useKeyboardShortcuts' mosh_menu handler.
describe("native menu: shell intents", () => {
  beforeEach(() => {
    vi.mocked(createRecordingSong).mockClear();
    vi.mocked(runAction).mockClear();
    useStore.setState({ view: "mixer" });
    useV3.setState({ posture: "studio", settingsOpen: false });
  });
  afterEach(() => useV3.setState({ settingsOpen: false }));

  it("names exactly the four shell intents the native model forwards", () => {
    expect([...SHELL_MENU_ACTIONS].sort()).toEqual(["new_vocal_song", "open_checklist", "open_settings", "template_studio"]);
  });

  it("New Vocal Song makes the recording song (which asks for the mic first)", () => {
    expect(runShellMenuAction("new_vocal_song")).toBe(true);
    expect(vi.mocked(createRecordingSong)).toHaveBeenCalledTimes(1);
  });

  it("Templates › Full Studio shows the arrangement in the studio posture", () => {
    useV3.setState({ posture: "booth" as never });
    runShellMenuAction("template_studio");
    expect(useV3.getState().posture).toBe("studio");
    expect(useStore.getState().view).toBe("arrange");
  });

  it("Help › Getting Started Checklist reopens the checklist over the arrangement, even after a dismiss", () => {
    useStartMemory.getState().dismiss();
    runShellMenuAction("open_checklist");
    expect(useStartMemory.getState().open).toBe(true);
    expect(useStartMemory.getState().progress.dismissed).toBe(false);
    expect(useStore.getState().view).toBe("arrange");
    expect(useV3.getState().posture).toBe("studio");
  });

  it("Settings… opens Settings and a repeat leaves it open", () => {
    runShellMenuAction("open_settings");
    runShellMenuAction("open_settings");
    expect(useV3.getState().settingsOpen).toBe(true);
  });

  it("anything else is not a shell intent", () => {
    expect(runShellMenuAction("save")).toBe(false);
    expect(runShellMenuAction("new_project")).toBe(false);
    expect(vi.mocked(createRecordingSong)).not.toHaveBeenCalled();
  });
});
