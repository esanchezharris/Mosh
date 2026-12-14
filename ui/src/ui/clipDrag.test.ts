import { describe, it, expect, vi } from "vitest";
import { commitClipDrag, rowAt } from "./clipDrag";

const flush = async () => { await Promise.resolve(); await Promise.resolve(); };

describe("commitClipDrag — optimistic preview rollback", () => {
  const origStart = 1.0;
  const moved = { start: 2.0, length: 1, offset: 0 };

  it("reverts the preview when move_clip is rejected", async () => {
    const exec = vi.fn().mockResolvedValue({ ok: false });
    const setPreview = vi.fn();
    commitClipDrag("move", moved, origStart, "c1", exec, setPreview);
    expect(exec).toHaveBeenCalledWith("move_clip", { clipId: "c1", start: 2.0 });
    await flush();
    expect(setPreview).toHaveBeenCalledWith(null); // snaps back on failure
  });

  it("keeps the preview when move_clip succeeds (snapshot refresh clears it)", async () => {
    const exec = vi.fn().mockResolvedValue({ ok: true });
    const setPreview = vi.fn();
    commitClipDrag("move", moved, origStart, "c1", exec, setPreview);
    await flush();
    expect(setPreview).not.toHaveBeenCalled();
  });

  it("reverts the preview when trim_clip is rejected", async () => {
    const exec = vi.fn().mockResolvedValue({ ok: false });
    const setPreview = vi.fn();
    const trimmed = { start: 1.0, length: 0.5, offset: 0.2 };
    commitClipDrag("trim-r", trimmed, origStart, "c1", exec, setPreview);
    expect(exec).toHaveBeenCalledWith("trim_clip", { clipId: "c1", start: 1.0, length: 0.5, offset: 0.2 });
    await flush();
    expect(setPreview).toHaveBeenCalledWith(null);
  });

  it("keeps the preview when trim_clip succeeds", async () => {
    const exec = vi.fn().mockResolvedValue({ ok: true });
    const setPreview = vi.fn();
    commitClipDrag("trim-l", { start: 1.2, length: 0.8, offset: 0.2 }, origStart, "c1", exec, setPreview);
    await flush();
    expect(setPreview).not.toHaveBeenCalled();
  });

  it("commits a stretch via stretch_clip (length only)", async () => {
    const exec = vi.fn().mockResolvedValue({ ok: true });
    const setPreview = vi.fn();
    commitClipDrag("stretch", { start: 1.0, length: 3.0, offset: 0 }, origStart, "c1", exec, setPreview);
    expect(exec).toHaveBeenCalledWith("stretch_clip", { clipId: "c1", length: 3.0 });
    await flush();
    expect(setPreview).not.toHaveBeenCalled();
  });

  it("reverts the preview when stretch_clip is rejected", async () => {
    const exec = vi.fn().mockResolvedValue({ ok: false });
    const setPreview = vi.fn();
    commitClipDrag("stretch", { start: 1.0, length: 3.0, offset: 0 }, origStart, "c1", exec, setPreview);
    await flush();
    expect(setPreview).toHaveBeenCalledWith(null);
  });

  it("clears the preview with no command on a negligible move", () => {
    const exec = vi.fn();
    const setPreview = vi.fn();
    commitClipDrag("move", { start: 1.0, length: 1, offset: 0 }, origStart, "c1", exec, setPreview);
    expect(exec).not.toHaveBeenCalled();
    expect(setPreview).toHaveBeenCalledWith(null);
  });
});

// CAP-CLP-017 — the ripple flag rides the command a gesture already issues. The two
// properties worth pinning: it is OMITTED entirely when the mode is off (so a
// ripple-off drag sends byte-identical args to the ones this shipped with), and it
// reaches BOTH the move and the trim commit.
describe("commitClipDrag — ripple mode", () => {
  const origStart = 1.0;

  it("sends no ripple key at all when the mode is off (the default)", () => {
    const exec = vi.fn().mockResolvedValue({ ok: true });
    commitClipDrag("move", { start: 2.0, length: 1, offset: 0 }, origStart, "c1", exec, vi.fn());
    expect(exec).toHaveBeenCalledWith("move_clip", { clipId: "c1", start: 2.0 });
    expect(exec.mock.calls[0][1]).not.toHaveProperty("ripple");
  });

  it("adds ripple:true to move_clip when the mode is on", () => {
    const exec = vi.fn().mockResolvedValue({ ok: true });
    commitClipDrag("move", { start: 2.0, length: 1, offset: 0 }, origStart, "c1", exec, vi.fn(), true);
    expect(exec).toHaveBeenCalledWith("move_clip", { clipId: "c1", start: 2.0, ripple: true });
  });

  it("adds ripple:true to trim_clip too — trimming an edge opens or closes the same gap", () => {
    const exec = vi.fn().mockResolvedValue({ ok: true });
    commitClipDrag("trim-r", { start: 1.0, length: 0.5, offset: 0.2 }, origStart, "c1", exec, vi.fn(), true);
    expect(exec).toHaveBeenCalledWith("trim_clip", { clipId: "c1", start: 1.0, length: 0.5, offset: 0.2, ripple: true });
  });

  it("leaves stretch_clip alone — a warp changes length without displacing neighbours", () => {
    const exec = vi.fn().mockResolvedValue({ ok: true });
    commitClipDrag("stretch", { start: 1.0, length: 3.0, offset: 0 }, origStart, "c1", exec, vi.fn(), true);
    expect(exec).toHaveBeenCalledWith("stretch_clip", { clipId: "c1", length: 3.0 });
  });
});

describe("commitClipDrag — a move to another track", () => {
  const moved = { start: 2.0, length: 1, offset: 0 };

  it("sends the track and the time in ONE move_clip", () => {
    const exec = vi.fn().mockResolvedValue({ ok: true });
    commitClipDrag("move", moved, 1.0, "c1", exec, vi.fn(), false, "t2");
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith("move_clip", { clipId: "c1", start: 2.0, trackId: "t2" });
  });

  it("a straight up or down drag has no preview and sends the clip's own start", () => {
    const exec = vi.fn().mockResolvedValue({ ok: true });
    commitClipDrag("move", null, 1.0, "c1", exec, vi.fn(), false, "t2");
    expect(exec).toHaveBeenCalledWith("move_clip", { clipId: "c1", start: 1.0, trackId: "t2" });
  });

  it("a preview that did not change the start still moves the clip to the other track", () => {
    const exec = vi.fn().mockResolvedValue({ ok: true });
    commitClipDrag("move", { start: 1.0, length: 1, offset: 0 }, 1.0, "c1", exec, vi.fn(), false, "t2");
    expect(exec).toHaveBeenCalledWith("move_clip", { clipId: "c1", start: 1.0, trackId: "t2" });
  });

  it("never sends ripple with a track change, even when ripple is on", () => {
    const exec = vi.fn().mockResolvedValue({ ok: true });
    commitClipDrag("move", moved, 1.0, "c1", exec, vi.fn(), true, "t2");
    expect(exec.mock.calls[0][1]).not.toHaveProperty("ripple");
  });

  it("clears the preview when the engine refuses the move", async () => {
    const exec = vi.fn().mockResolvedValue({ ok: false, error: "no track: t2" });
    const setPreview = vi.fn();
    commitClipDrag("move", null, 1.0, "c1", exec, setPreview, false, "t2");
    await flush();
    expect(setPreview).toHaveBeenCalledWith(null);
  });

  it("leaves the preview alone when the move lands", async () => {
    const exec = vi.fn().mockResolvedValue({ ok: true });
    const setPreview = vi.fn();
    commitClipDrag("move", moved, 1.0, "c1", exec, setPreview, false, "t2");
    await flush();
    expect(setPreview).not.toHaveBeenCalled();
  });

  it("without a track, a same-track move is unchanged (no trackId key)", () => {
    const exec = vi.fn().mockResolvedValue({ ok: true });
    commitClipDrag("move", moved, 1.0, "c1", exec, vi.fn(), true);
    expect(exec).toHaveBeenCalledWith("move_clip", { clipId: "c1", start: 2.0, ripple: true });
  });

  it("a trim ignores the track", () => {
    const exec = vi.fn().mockResolvedValue({ ok: true });
    commitClipDrag("trim-r", { start: 1.0, length: 0.5, offset: 0 }, 1.0, "c1", exec, vi.fn(), false, "t2");
    expect(exec).toHaveBeenCalledWith("trim_clip", { clipId: "c1", start: 1.0, length: 0.5, offset: 0 });
  });
});

describe("rowAt — the track row under the pointer", () => {
  const rows = [
    { id: "a", top: 100, bottom: 160 },
    { id: "b", top: 164, bottom: 224 },   // a 4 px gap above
    { id: "c", top: 224, bottom: 284 },   // touches b
  ];

  it("finds the row the pointer is inside", () => {
    expect(rowAt(130, rows)).toBe("a");
    expect(rowAt(200, rows)).toBe("b");
    expect(rowAt(283.9, rows)).toBe("c");
  });

  it("is null above the first row, below the last and in the gap between two", () => {
    expect(rowAt(99.9, rows)).toBeNull();
    expect(rowAt(284, rows)).toBeNull();
    expect(rowAt(162, rows)).toBeNull();
  });

  it("gives a shared edge to the lower row only (top inclusive, bottom exclusive)", () => {
    expect(rowAt(100, rows)).toBe("a");
    expect(rowAt(160, rows)).toBeNull();
    expect(rowAt(224, rows)).toBe("c");
  });

  it("is null for no rows, rows with no height (jsdom) and a pointer that is not a number", () => {
    expect(rowAt(10, [])).toBeNull();
    expect(rowAt(0, [{ id: "z", top: 0, bottom: 0 }])).toBeNull();
    expect(rowAt(Number.NaN, rows)).toBeNull();
  });
});
