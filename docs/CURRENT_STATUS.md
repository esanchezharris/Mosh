# Mosh current direction

**2026-09-16:** Direct SA3 Re-Imagine is the active bounded implementation.
See [the dated scope decision](DIRECT-SA3-SCOPE-2026-09-16.md) for its exact
baseline, deferred work and acceptance boundary. The candidate implements the explicit-decision audio-clip loop. Exact candidate,
binary, verification results and remaining acceptance gaps are recorded under
`~/Library/Mosh/task-evidence/direct-sa3-reimagine-20260916/`. No installed-app
or owner listening pass is claimed.

The separately authorized reopen repair normalizes persisted seed/amount at the
native request boundary and kept state at the snapshot boundary. Its regression
reopens saved layers in fresh native processes and exercises the drawer's
unchanged-control submission contract. Exact-candidate Release UI, gate and review
evidence is recorded in that directory's `reopen-repair-20260916/` subdirectory.
The earlier real-model render is retained; this repair does not repeat inference.

**2026-09-17 V3 UI repair:** the existing inspector now opens the shared direct
Re-Imagine tool on one explicit audio clip, with a pinned target, visible source
names and controls fitted to the panel. V3 timeline selection uses the shared
keyboard-edit selection. File exposes browser import, Save As and Export.
Verification and screenshots live in the same evidence root under `v3-ui-20260917/`.
No additional real-model generation is part of this repair.

**2026-09-17 general V3 workspace repair:** the separate ordinary-UI pass repairs
Mixer navigation, MIDI editor reachability, track selection, empty-session actions,
count-in, keyboard overlays and Settings contrast under the shared light theme.
It reuses existing shared components and commands.
See [the bounded scope](V3-WORKSPACE-SCOPE-2026-09-17.md). Exact candidate, native
screenshots, gate/review and limitations are recorded at
`~/Library/Mosh/task-evidence/v3-general-ui-20260917/HANDOFF.md`.
This pass does not run SA3 or runtime agents, install, merge or deploy.

**2026-10-01 native vocal preset (first slice):** one original, manually applied
lead-vocal chain, "Mosh Clean Lead v0" — the built-in high-pass at 80 Hz into the built-in
compressor, dry, no makeup gain — applied from the V3 inspector's Plugins group to the
selected audio track as one undo step (`apply_track_preset`, UI-only; agentic mixing stays
postponed). The stages are tagged as the preset's own group, so re-applying never stacks a
second chain and never touches a user's plugin; applying while recording is refused.
See [the audit and plan](vocal-presets/AUDIT-2026-10-01.md) and
[the validation report](vocal-presets/VALIDATION-2026-10-01.md). Engineering checks pass
headless, including a measured filter response and compressor curve (which also settles the
2026-09-06 "the builtin compressor does not compress" finding: it does; that sweep's
normalized ratio was 1.3:1). **Listening approval, live-monitoring acceptance and
installed-app behaviour are NOT RUN**, so the preset is an internal candidate, not a release
claim. "Mosh Telephone" and "Mosh Slap" are planned only. No commercial preset was acquired,
inspected or ported; the creator inquiry is an unsent draft.

**2026-10-30 Start page:** the V3 shell gains a friends-first Start page: beat → voice →
optional phone → the Booth, for a novice rapper or singer. It sequences existing commands
(the vocal template, the Booth's own setup recipe, import, `detect_clip_bpm`, `set_tempo`, the
two bundled vocal presets, phone pairing) and adds no MoshOps command. See
[the brief](LAUNCH-PAGE-BRIEF-2026-10-30.md). Unit, mock e2e and native selftest evidence only:
**the listening pass on the presets, a physical phone pairing, time-to-first-take on a real Mac
and a notarized build are NOT RUN** (rows START-* in [VERIFICATION.md](VERIFICATION.md)).

**2026-11-23 One shell:** Classic, v2, Live and Pro Tools are retired; V3 is the only
interface ([plan](SHELL-RETIREMENT-PLAN-2026-11-17.md), PRs #818–#820). Their code, vitest
files and 76 e2e specs are deleted and preserved at the tag `archive/shells-2026-11-23`. The
`uiShell` setting and `preferredShell` are gone; an old stored shell choice opens V3 silently.
The 12 track and clip group commands and collaborator video were removed with them. The
`live-clone` and `protools-clone` parity records are archived. The 10 paused lyrics commands
have no UI and go with friends slice 2 (AI off).

The pre-pivot ownership snapshot below is preserved as historical evidence.
Older recording/mixing-agent and reconstruction priorities are deferred.

## Historical pre-pivot baseline

## Snapshot identity

This is a documentation-only ownership snapshot, not a new roadmap. The
selected product baseline is origin/main through **7eb0d617** (PR #668, DAWN
Bridge and Ableton Live 11 controller). The annotated tag
**pre-pivot-baseline-2026-08-23** identifies the resulting docs-only baseline
after it lands on main and passes final verification. It is not a release or
product-acceptance claim.

The upcoming product direction is deliberately undefined here.

> **2026-09-07:** the direction is now defined by the owner's recording + mixing pivot — see
> [CONTRACT-AMENDMENT-2026-09-07.md](CONTRACT-AMENDMENT-2026-09-07.md) and
> [pivot-2026-09/CAPABILITY-AUDIT-2026-09-05.md](pivot-2026-09/CAPABILITY-AUDIT-2026-09-05.md).
> This snapshot remains the pre-pivot baseline record and is not rewritten.

## What is on the selected baseline

The following product work was rebased, gated, and merged serially into main:

| PR | Selected work | Evidence posture |
|---|---|---|
| #663 | Owner-Mac recovery | Native/source validation is distinct from real physical recovery. |
| #664 | Owner Music Night recovery | Automated evidence does not prove physical audio. |
| #665 | Serum Live playback recovery | Real BlackHole/Serum-family playback remains manual. |
| #667 | Live 11 grid parity | Browser/native evidence does not establish hands-on Live parity. Archived with the Live shell on 2026-11-23. |
| #666 | Mosh Re-Imagine VST3 | Bundle/host evidence is retained; real audio-track and by-ear acceptance remain pending. |
| #668 | DAWN Bridge and Ableton Live 11 controller | Controller/bridge automation is retained; physical Live/iPhone/audio/Undo acceptance remains pending. |

V3 is the only UI shell (see the 2026-11-23 entry above). When this snapshot was taken, Pro
Tools was the default and Live, v2 and classic were selectable; none had completed physical
producer acceptance.

## Archive and pause posture

- **First-Stranger** is paused and archived. Its former
  [first-stranger-program/README.md](first-stranger-program/README.md)
  entrypoint is a tombstone; do not select old lanes, regenerate its board, or
  use its old lane/worktree helpers.
- **R8**, the legacy owner cockpit, and the closed physical-repair lineage are
  archive-only. Their source/evaluation/repair evidence must remain preserved;
  they are not forced into this baseline.
- **Session Foundry** is source-and-plan archive material only. Its Swift
  .build output is intentionally excluded and it is not merged into main.
- Pre-rebase candidates are retained as immutable
  archive/pre-pivot-2026-08-23/* tags. Keep the existing
  rescue/codex-voice-to-midi-salvage tag.
- design-lab is protected and outside this cleanup.

## Manual acceptance still pending

| Boundary | What has not been converted into a pass |
|---|---|
| Physical audio and recovery | Real device routing, playback, input monitoring, repair/rollback, and any release/install claim. |
| Serum | BlackHole/Serum-family audible playback on the owner machine. |
| Re-Imagine | Ableton audio-track Transfer, real SA3 rendering, Colours/LoRA by-ear comparison, physical A/B, Set reopen, shared-process observation, and model-release behavior. |
| DAWN | Real Ableton Live 11 + iPhone reachability, recording behavior, routing preservation, audible playback, and Live Undo. |
| Phone pad | Physical iPhone scan and same-Wi-Fi reachability for `/pad`, and audibility of Play All / Review and take placement by ear — see [`docs/PHONE_PAD.md`](PHONE_PAD.md). |
| UI/DAW parity | Manual producer workflows beyond screenshots, browser checks, or host smoke. |

Native gates, selftests, CTest, generated conformance reports, CI, dashboards,
and screenshots remain valuable evidence. None of them makes one of the manual
boundaries above pass by implication.

## Safe continuation

main remains the only development trunk. Preserve a pushed immutable archive or
rescue tag before deleting a divergent branch or linked worktree. Keep
/Users/emiliosanchez-harris/Mosh as the sole primary checkout and never remove
its shared Git directory at
/Users/emiliosanchez-harris/Library/Mosh/repo/ClaudeMosh.git. Do not terminate
the owner router or active Codex/ChatGPT processes as part of cleanup.

Before a merge, require a clean candidate, the correct base, a preserved archive
tip where applicable, and:

~~~sh
scripts/auto-loop/gate.sh native <candidate-worktree> origin/main
~~~

For final-baseline verification, also run the built app's --selftest three
times, --selftest-undo, the generated-scoreboard check, and documentation
link/reference checks. The preflight's agent child-process ceiling was removed on 2026-09-01; it was a proxy for lingering Mosh instances, not a memory limit.

## Living references

- [FEATURE_AUDIT.md](FEATURE_AUDIT.md) is generated by
  scripts/daw-conformance/scoreboard.py; regenerate it and use --check.
- [VERIFICATION.md](VERIFICATION.md) defines hardware/physical verification
  policy.
- Re-Imagine and DAWN subsystem evidence records state the detailed automated
  evidence and owner acceptance limits.
- [../ARCHITECTURE.md](../ARCHITECTURE.md) and [../CLAUDE.md](../CLAUDE.md)
  describe the current source map and engineering invariants.
