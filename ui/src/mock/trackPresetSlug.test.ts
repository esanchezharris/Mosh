import { describe, expect, it } from "vitest";
import { trackPresetSlug } from "./trackPresetSlug";

// The same cases tests/test_track_preset.cpp pins for the engine's slugForName, so the
// mock and the engine name a saved preset's file identically.
describe("trackPresetSlug mirrors the engine's slugForName", () => {
  it("lowercases a-z 0-9 and turns every other run into one dash", () => {
    expect(trackPresetSlug("My Vox")).toBe("my-vox");
    expect(trackPresetSlug("  My   Vox!  ")).toBe("my-vox");
    expect(trackPresetSlug("My Vox!")).toBe(trackPresetSlug("my vox"));
    expect(trackPresetSlug("Lead #2 (bright)")).toBe("lead-2-bright");
    expect(trackPresetSlug("--a--b--")).toBe("a-b");
    expect(trackPresetSlug("ABC123")).toBe("abc123");
    expect(trackPresetSlug("../../etc/passwd")).toBe("etc-passwd");
    expect(trackPresetSlug("Señorita")).toBe("se-orita");
    expect(trackPresetSlug("")).toBe("");
    expect(trackPresetSlug("   ")).toBe("");
  });

  it("stops at 59 characters and never ends on a dash", () => {
    const long = trackPresetSlug("abcdefghi ".repeat(10));
    expect(long).toHaveLength(59);
    expect(long.endsWith("-")).toBe(false);
    expect(trackPresetSlug("a".repeat(58) + " bcd")).toBe("a".repeat(58));
    expect(trackPresetSlug("x".repeat(64))).toHaveLength(59);
  });

  it("gives a name with nothing to keep the engine's hash slug", () => {
    expect(trackPresetSlug("!!!")).toBe("preset-2d53a722");   // pinned in the Catch2 suite too
    expect(trackPresetSlug("  !!!  ")).toBe("preset-2d53a722");
    expect(trackPresetSlug("???")).not.toBe("preset-2d53a722");
    expect(trackPresetSlug("a")).toBe("a");
    const kana = trackPresetSlug("ボーカル");
    expect(kana).toMatch(/^preset-[0-9a-f]{8}$/);
  });
});
