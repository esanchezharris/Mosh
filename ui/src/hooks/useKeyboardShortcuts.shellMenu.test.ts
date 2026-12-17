import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

// The native menu bar's shell intents (v3/nativeMenu.ts) are handled by the V3 shell, never
// by runAction: the shared mosh_menu handler must skip them. runAction ignores an unknown id
// today, so only a spy on it can see the skip.
const h = vi.hoisted(() => ({ handlers: new Map<string, (raw: unknown) => void>() }));
vi.mock("../bridge", async () => ({
  ...(await vi.importActual<typeof import("../bridge")>("../bridge")),
  onEvent: vi.fn((type: string, cb: (raw: unknown) => void) => { h.handlers.set(type, cb); return () => h.handlers.delete(type); }),
  nativeMenuPresent: vi.fn(() => true),
}));
vi.mock("../menuActions", async () => ({
  ...(await vi.importActual<typeof import("../menuActions")>("../menuActions")),
  runAction: vi.fn(async () => {}),
}));

import { useKeyboardShortcuts } from "./useKeyboardShortcuts";
import { runAction } from "../menuActions";

function Harness() { useKeyboardShortcuts(); return null; }

describe("mosh_menu: shell intents skip runAction", () => {
  afterEach(() => vi.mocked(runAction).mockClear());

  it("hands file actions to runAction and keeps the four shell intents away from it", () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    const root = createRoot(host);
    act(() => root.render(React.createElement(Harness)));
    const menu = h.handlers.get("mosh_menu")!;
    for (const action of ["new_vocal_song", "template_studio", "open_checklist", "open_settings"]) menu({ action });
    expect(vi.mocked(runAction)).not.toHaveBeenCalled();
    menu({ action: "save" });
    expect(vi.mocked(runAction)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runAction).mock.calls[0]![0]).toBe("save");
    act(() => root.unmount());
  });
});
