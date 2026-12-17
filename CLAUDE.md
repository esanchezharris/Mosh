# Mosh pre-pivot run manifest

> **Friends build, 2026-11-16:** Mosh opens into the V3 workspace with a recording template (since 2026-12-14 in the order Recording, the armed takes lane heard through Tuned Lead, then Lead vocal, Ad-libs, Beat) and a first-run checklist over it (beat, voice, phone); nothing routes into the Booth, and the phone is a remote, not the mic. This supersedes the Start page's "→ the Booth" ending (note at the top of the [Start page brief](docs/LAUNCH-PAGE-BRIEF-2026-10-30.md)). Still owner steps: hearing it, a physical phone pairing, the acoustic monitoring-latency run (VERIFICATION.md START-*). Workspace rules since 2026-12-01: a dropped file lands where it is dropped (never on the selected track), Space is the transport's outside text fields, `trackId` is strict on `import_clip`, `import_clip_data` and `move_clip` (`no track: <id>`), and the master chain is the Master row; packaged-app checks are VERIFICATION.md WS-*. Since 2026-12-02 the song's first beat raises a pop-up that proposes its tempo and key (`detect_clip_analysis`, read-only; one undo step on Accept); the key estimate is tested on synthesised chords only, so its accuracy on real beats is unproven (VERIFICATION.md START-key, START-beat-drop). Since 2026-12-03 the inspector's "Preset" menu saves a track's chain of native effects under a name and can make it this Mac's default for Lead vocal or Ad-libs (`save_track_preset`, `delete_track_preset`, `set_default_track_preset`; files and `defaults.json` in `~/Library/Mosh/presets`, while harness runs use the session dir or `MOSH_PRESETS_USER_DIR` and never the owner's library); Mosh Gate is a new native zero-latency gate; and Mosh OTT is a behavioural clone of Xfer OTT measured with `tools/ott-measure` (fixtures in `tests/fixtures/ott`, no Xfer code or assets, output not clamped at 0 dBFS, new inserts at Depth 100 %). None of it has been listened to: VERIFICATION.md FX-ott, FX-gate, PRESET-save. Since 2026-12-14 (friends round 2) Again deletes the take from the song (its WAV stays in the Recordings folder; one undo step brings it back), a seek moves where loop Record starts, the ruler has a start marker and a draggable playhead, and the output lost at an unplug becomes the intended one without a hand pick (VERIFICATION.md REC-again-playhead, WS-start-marker, START-speakers). Also since 2026-12-14 the song title's dropdown is the native menu bar (File › New Song / New Vocal Song / Templates, Help › Getting Started Checklist, Mosh › Settings… ⌘,), clicking the title renames the song on disk (`rename_project`, not an undo step), a track's right-click menu has Delete track (refused while recording onto it), applying a preset keeps an AutoTune already on the track with its key, and Space after Cmd+Tab reaches the WebView again (VERIFICATION.md WS-menus, WS-rename, WS-delete-track, PRESET-key, WS-space-refocus). Since 2026-12-15 AutoTune has a Detune (−100 to +100 cents after the correction; a preset leaves it alone on a tuner already there, and saved chains are schema 3); the owner passed it by ear on 2026-12-16. Also since 2026-12-15 two fingers pinch-zoom the timeline around the pointer (⌘ + scroll too) and "Headphones are back" leaves on its own after 6 s (both passed by the owner on 2026-12-16). Since 2026-12-16 Detune is one setting for Recording and Lead vocal, dragging on empty timeline draws a box that selects every clip it touches (group drag, Delete and Duplicate are one undo step each), and sends and buses are out of the interface and out of Moshi's reach, while the engine keeps them for old songs (VERIFICATION.md FX-detune-link, WS-select-box).
>
> **Start page, 2026-10-30:** the [Start page brief](docs/LAUNCH-PAGE-BRIEF-2026-10-30.md) is the friends-first way into Mosh: a V3 posture that walks a novice singer through beat → voice → phone → the Booth. Shipping it to friends is still blocked on a notarized build, the owner's listening pass on the vocal presets, and a physical phone pairing (brief §8).
>
> **Re-Imagine, 2026-10-10:** the owner's [session-aware generation agent brief](docs/reimagine-plugin/SESSION-AGENT-BRIEF-2026-10-10.md) is the current direction; its §10 milestone ladder (M1 loop → M2 evaluator → M3 feedback search → M4 persistent experience) is the roadmap. M1, the [contextual generation loop](docs/reimagine-plugin/M1-CONTEXTUAL-LOOP.md) (context → generate → revise → keep/export in the VST3, local SA3 only, template prompt or opt-in Claude planner), is implemented and fixture-tested, with real-model renders on 2026-10-20; listening in Live 12 and the [comparison against Gary](docs/reimagine-plugin/M1-GARY-COMPARISON.md) remain owner steps. M2 has not started.
>
> **General V3 repair, 2026-09-17:** [bounded workspace scope](docs/V3-WORKSPACE-SCOPE-2026-09-17.md) is a separate ordinary-UI verification pass; no new model execution.
>
> **V3 is the only shell, 2026-11-23:** the [shell retirement plan](docs/SHELL-RETIREMENT-PLAN-2026-11-17.md) removed Classic, v2, Live and Pro Tools (PRs #818–#820); their code is preserved at the tag `archive/shells-2026-11-23`. The `uiShell` setting is gone, and an old stored shell choice opens V3 silently. V3 became the default on 2026-09-17, when the [V3 parity brief](docs/V3-PARITY-BRIEF-2026-09-17.md) gate closed.
>
> **Current direction, 2026-09-16:** [Direct SA3 Re-Imagine](docs/DIRECT-SA3-SCOPE-2026-09-16.md) supersedes the near-term agent and mixing-experiment priorities below. Those records are preserved and deferred, not prerequisites. Engineering safety and acceptance rules remain in force.

This is a truthful checkpoint, not an active roadmap. The selected product
baseline is origin/main through **7eb0d617** (PR #668). The annotated tag
**pre-pivot-baseline-2026-08-23** identifies the final docs-only baseline after
it lands on main and completes final verification. Do not infer a future product
direction from this snapshot.

**Post-pivot direction (owner-approved 2026-09-01):** see
[docs/POSTMORTEM-2026-09.md](docs/POSTMORTEM-2026-09.md) — the March–August
forensic postmortem, the binding **quality-loop contract** (weekly human
correction rounds with written lessons; no new label infra until the existing
holds ≥25 real labels; proxy metrics never gate musical decisions; no
re-platforming without postmortem + cooling period + owner sign-off; one genre
at a time), and the approved produce-lane direction. That contract governs all
future work in this repo.

**Pivot 2026-09-07 (owner-approved 2026-09-04; amendment signed 2026-09-05, effective
2026-09-07):** Moshi is Mosh's recording and mixing engineer first. Governing documents:
[docs/CONTRACT-AMENDMENT-2026-09-07.md](docs/CONTRACT-AMENDMENT-2026-09-07.md) (amendment and
supersession record), [docs/pivot-2026-09/CAPABILITY-AUDIT-2026-09-05.md](docs/pivot-2026-09/CAPABILITY-AUDIT-2026-09-05.md)
(current-commit audit and label census, pinned to `0da6c638`), and
[docs/pivot-2026-09/PLAN-90-DAY-2026-09-07.md](docs/pivot-2026-09/PLAN-90-DAY-2026-09-07.md).
The produce lane is parked at round 4; the weekly flywheel-lab obligation is superseded.

**Current state (2026-09-06).** Step 1 "useful edits exactly once" is delivered, audited twice,
accepted and **merged** (PR #698 → `914faf85`); its brief is a delivered record, not a live task.
The validation-first amendment
([docs/pivot-2026-09/HANDOFF-2026-09-06-VALIDATION-FIRST.md](docs/pivot-2026-09/HANDOFF-2026-09-06-VALIDATION-FIRST.md))
moves the next investment from building mix autonomy to **testing musical value on the owner's
own song**. Start at
[docs/pivot-2026-09/RECONCILIATION-2026-09-06.md](docs/pivot-2026-09/RECONCILIATION-2026-09-06.md):
it carries the current-state delta, the exact-interface feasibility matrix, the stamped census
(14 counted / 0 mixing, against a gate of 25), the recorded conflicts, and the single next task —
[docs/pivot-2026-09/BRIEF-REHEARSAL-SONGA-2026-09-06.md](docs/pivot-2026-09/BRIEF-REHEARSAL-SONGA-2026-09-06.md).
The frozen Song A experiment is [MIX-PACKAGE-V0.md](docs/pivot-2026-09/MIX-PACKAGE-V0.md) §7.

Read [ARCHITECTURE.md](ARCHITECTURE.md) for the code map,
[docs/CURRENT_STATUS.md](docs/CURRENT_STATUS.md) for the selected/archived
disposition, and [docs/FEATURE_AUDIT.md](docs/FEATURE_AUDIT.md) for the
generated conformance scoreboard.

## Engineering invariants

- **One mutation path:** user-visible changes are MoshOps commands: validate →
  one Tracktion undo transaction → mutate → JSONL log → events → structured
  result. UI and agent code never mutate Tracktion directly.
- **One undo system:** Tracktion's UndoManager is the implementation. View,
  machine, and monitoring preferences are not session edits and are honestly
  undoable:false.
- **Additive state:** preserve existing snapshot/event consumers. The UI couples
  to the backend through execute_command(...) plus snapshot and events.
- **Tier boundary:** generative rendering is an asynchronous local service job,
  never audio-thread work. The real-time RAVE/anira route is optional and off in
  the default build (MOSH_ENABLE_ANIRA).
- **Owner-machine safety:** do not kill or repurpose the owner router, active
  Codex/ChatGPT processes, an installed app, or a shared checkout to make a
  gate appear clean. Do not expose secrets from ~/.config/mosh/env.

## Selected source baseline

The serially merged pre-pivot product work is on main:

| PR | Selected result | What remains outside the merge claim |
|---|---|---|
| #663 | Owner-Mac recovery | Real device/recovery confirmation remains owner-gated. |
| #664 | Owner Music Night recovery | Physical audio remains manual. |
| #665 | Serum Live playback recovery | BlackHole/Serum-family playback confirmation remains manual. |
| #667 | Live 11 grid parity | Archived with the Live shell on 2026-11-23 (tag `archive/shells-2026-11-23`); no parity claim. |
| #666 | Re-Imagine VST3 | Audio-track Transfer, real SA3, Colours/LoRA by-ear, Set reopen, and model-release observation remain pending. |
| #668 | DAWN Bridge and Ableton Live 11 controller | Actual Live 11, iPhone reachability, recording, audible playback, routing preservation, and Live Undo remain pending. |

V3 is the only UI shell. Classic, v2, Live and Pro Tools were retired on 2026-11-23 and are
preserved at the tag `archive/shells-2026-11-23`; their parity records in
`docs/live-clone/` and `docs/protools-clone/` are archived, not current claims.

## Gate and evidence posture

Run the canonical local gate before a merge:

~~~sh
scripts/auto-loop/gate.sh native <candidate-worktree> origin/main
~~~

For final-baseline work, run the built application's --selftest three times and
--selftest-undo, plus the generated-scoreboard check and focused suites affected
by the change. A green gate, host discovery, screenshot, dashboard, or CI check
cannot prove audibility, physical recovery, installed-app behavior, Ableton
behavior, or iPhone behavior. Keep those owner acceptance boundaries explicit in
their subsystem evidence.

The memory preflight no longer counts agent child processes (removed
2026-09-01): that ceiling was a proxy for lingering Mosh instances that were not
being killed, and it blocked every native gate on a machine running ordinary
agent sessions. Stray Mosh processes are handled by the gate's port ownership
and kill_stray_services, not by a process-count heuristic.

## Paused and archived work

- **First-Stranger:** paused and archived. Its former
  [docs/first-stranger-program/README.md](docs/first-stranger-program/README.md)
  entrypoint is a tombstone; do not select a lane, invoke old lane tooling, or
  revive its launch/worktree instructions.
- **Finish My Song:** implementation remains present but development is paused;
  do not resume it without an explicit owner decision and fresh quality goal.
- **R8, legacy owner cockpit, and closed physical-repair work:** preserve as
  immutable archive tags/evidence rather than merging them into this baseline.
- **Session Foundry:** source and plan are archived only; Swift .build output is
  excluded and the work is not on main.
- **design-lab:** protected design playground branch; do not alter it.

## Repository safety

The canonical checkout is /Users/emiliosanchez-harris/Mosh; its shared Git
directory is /Users/emiliosanchez-harris/Library/Mosh/repo/ClaudeMosh.git and
must never be removed. Before deleting a linked worktree or a branch, verify a
pushed immutable archive/rescue tag and inspect git worktree list --porcelain.
Do not delete model, adapter, checkpoint, or evaluation evidence merely because
the associated experiment is paused.

## Current sources of truth

- [docs/CURRENT_STATUS.md](docs/CURRENT_STATUS.md): selected baseline,
  archives, and manual acceptance boundaries.
- [docs/FEATURE_AUDIT.md](docs/FEATURE_AUDIT.md): generated parity scoreboard;
  regenerate with scripts/daw-conformance/scoreboard.py rather than editing it.
- [docs/VERIFICATION.md](docs/VERIFICATION.md): hardware/physical verification
  policy.
- The Re-Imagine and DAWN subsystem evidence records retain their detailed
  automated evidence and owner acceptance limits; do not replace those limits
  with a broad status claim.
