import { describe, it, expect } from "vitest";
import { __resetMockForTests, mockExecute, mockSnapshot } from "./bridge.mock";
import type { CommandResult, Snapshot } from "./types";

// UI-REACH — mock-drift guard for set_input_monitor. A mock that is merely "plausible"
// makes every test written against it vacuous (this repo's own recurring failure mode —
// see CLAUDE.md's stem-export note): before this fix, the mock returned {monitor} where
// native returns {trackId, mode, applied, reason?} — a shape drift a UI reading
// `.data.applied` would never have caught in dev/e2e, only in a real build.

const snap = () => mockSnapshot<Snapshot>();

describe("bridge.mock set_input_monitor — result shape matches native (MoshOps.cpp cmdSetInputMonitor)", () => {
  it("returns {trackId, mode, applied: true}, not the old {monitor}", async () => {
    __resetMockForTests();
    const s = await snap();
    const track = s.tracks[0];

    const res = await mockExecute<CommandResult<{ trackId: string; mode: string; applied: boolean; monitor?: unknown }>>({
      command: "set_input_monitor",
      args: { trackId: track.id, mode: "on" },
    });

    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({ trackId: track.id, mode: "on", applied: true });
    expect(res.data?.monitor, "the old shape's field must be gone, not just accompanied").toBeUndefined();
  });

  it("is non-undoable — it does not push an undo step", async () => {
    __resetMockForTests();
    const s0 = await snap();
    const track = s0.tracks[0];
    await mockExecute({ command: "set_input_monitor", args: { trackId: track.id, mode: "on" } });

    // A fresh session (post-reset) has an empty undo history; if set_input_monitor had
    // pushed one, this would report undone:true. It must report false — matching the
    // native contract that this is a device/engine preference, not an Edit-tree write.
    const undo = await mockExecute<CommandResult<{ undone: boolean }>>({ command: "undo", args: {} });
    expect(undo.data?.undone).toBe(false);
    const s1 = await snap();
    expect(s1.tracks.find((t) => t.id === track.id)?.monitor).toBe("on");
  });

  it("falls back to automatic for an unrecognized mode, same as the native validator's shape", async () => {
    __resetMockForTests();
    const s = await snap();
    const track = s.tracks[0];
    const res = await mockExecute<CommandResult<{ mode: string }>>({
      command: "set_input_monitor",
      args: { trackId: track.id, mode: "bogus" },
    });
    expect(res.data?.mode).toBe("automatic");
  });

  // 2026-09-24 finding c — InputDevice::setMonitorMode calls Tracktion's
  // restartAllTransports() -> stopIfRecording() the instant the mode actually changes, so
  // applying a Hear-myself toggle immediately mid-take would cut the take short. The mock
  // must mirror the DEFER, not just the native result shape.
  it("defers a real mode change while recording, and applies it once the take ends", async () => {
    __resetMockForTests();
    const s = await snap();
    const track = s.tracks[0];

    await mockExecute({ command: "arm_track", args: { trackId: track.id, armed: true } });
    await mockExecute({ command: "set_transport", args: { action: "record" } });
    expect((await snap()).transport.recording).toBe(true);

    const deferred = await mockExecute<CommandResult<{ applied: boolean; deferred?: boolean; reason?: string }>>({
      command: "set_input_monitor",
      args: { trackId: track.id, mode: "on" },
    });
    expect(deferred.ok).toBe(true);
    expect(deferred.data?.applied).toBe(false);
    expect(deferred.data?.deferred).toBe(true);
    expect(deferred.data?.reason).toMatch(/recording/);
    // Honest, not just deferred in the result: the snapshot must not look applied either.
    expect((await snap()).tracks.find((t) => t.id === track.id)?.monitor).not.toBe("on");
    expect((await snap()).transport.recording, "the take must survive the toggle").toBe(true);

    await mockExecute({ command: "set_transport", args: { action: "stop" } });
    expect((await snap()).tracks.find((t) => t.id === track.id)?.monitor).toBe("on");
  });

  // Review of PR #739: a later request that applies at once (it asks for the mode the
  // track already has) must cancel an earlier deferred one. Before the fix the stale
  // deferred mode still applied when the take ended, overriding the newer, applied request
  // (Booth click defers On; the Inspector or an agent then sets Off, applied:true; the take
  // ends and monitoring turned On anyway). Mirrors native's pendingMonitorModes_.remove.
  it("a later immediate request cancels an earlier deferred one (the latest request wins)", async () => {
    __resetMockForTests();
    const s = await snap();
    const track = s.tracks[0];
    await mockExecute({ command: "set_input_monitor", args: { trackId: track.id, mode: "off" } });

    await mockExecute({ command: "arm_track", args: { trackId: track.id, armed: true } });
    await mockExecute({ command: "set_transport", args: { action: "record" } });
    expect((await snap()).transport.recording).toBe(true);

    const deferred = await mockExecute<CommandResult<{ applied: boolean; deferred?: boolean }>>({
      command: "set_input_monitor",
      args: { trackId: track.id, mode: "on" },
    });
    expect(deferred.data?.deferred).toBe(true);

    const immediate = await mockExecute<CommandResult<{ applied: boolean; deferred?: boolean }>>({
      command: "set_input_monitor",
      args: { trackId: track.id, mode: "off" },
    });
    expect(immediate.data?.applied, "Off is the current mode, so it applies at once").toBe(true);
    expect(immediate.data?.deferred).toBeUndefined();
    expect((await snap()).transport.recording, "the take must survive both requests").toBe(true);

    await mockExecute({ command: "set_transport", args: { action: "stop" } });
    expect(
      (await snap()).tracks.find((t) => t.id === track.id)?.monitor,
      "the stale deferred On must not override the later, applied Off",
    ).toBe("off");
  });

  it("applies immediately when NOT recording, same as before", async () => {
    __resetMockForTests();
    const s = await snap();
    const track = s.tracks[0];
    const res = await mockExecute<CommandResult<{ applied: boolean; deferred?: boolean }>>({
      command: "set_input_monitor",
      args: { trackId: track.id, mode: "on" },
    });
    expect(res.data?.applied).toBe(true);
    expect(res.data?.deferred).toBeUndefined();
    expect((await snap()).tracks.find((t) => t.id === track.id)?.monitor).toBe("on");
  });

  it("monitoring belongs to the input device: tracks on the same chosen input move together, others do not", async () => {
    __resetMockForTests();
    const made: string[] = [];
    for (const name of ["A", "B", "C"]) {
      const r = await mockExecute<CommandResult<{ trackId: string }>>({ command: "create_track", args: { name, type: "audio" } });
      made.push(r.data!.trackId);
    }
    const [a, b, c] = made.map((id) => ({ id }));
    for (const [t, deviceID] of [[a, "in-1-2"], [b, "in-1-2"], [c, "in-3-4"]] as const) {
      const set = await mockExecute<CommandResult>({ command: "set_track_input", args: { trackId: t.id, deviceID } });
      expect(set.ok).toBe(true);
    }
    await mockExecute<CommandResult>({ command: "set_input_monitor", args: { trackId: a.id, mode: "off" } });
    const after = await snap();
    const monitorOf = (id: string) => after.tracks.find((t) => t.id === id)?.monitor;
    expect(monitorOf(a.id)).toBe("off");
    expect(monitorOf(b.id)).toBe("off");
    expect(monitorOf(c.id)).not.toBe("off");
  });
});
