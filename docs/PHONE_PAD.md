# Moshi phone pad

A no-install Safari controller for the Booth's recording loop. It is a **controller
only** — audio never leaves the Mac. The phone drives `loop_*` MoshOps commands over
the phone's own HTTP API; Tracktion records, plays, and stores everything locally,
exactly as if the producer had pressed the Booth's own buttons.

Scan the pairing QR (V3 → Phone) with the iPhone Camera app on the same Wi-Fi as the
Mac. It opens `/pad#token=<hex>` in Safari — the token rides in the URL **fragment**,
so it never reaches an access log, and the page keeps it only in memory (no
localStorage, cookies, or telemetry). Reloading the page requires scanning a fresh QR.

Since 2026-12-03 the pad wears the V3 look: the desktop shell's dark surfaces, lime
primary and record red, with thumb-sized targets (`ui/src/phonepad/DESIGN.md`). The
colours are copies of `ui/src/v3/tokens.css`, pinned by
`ui/src/phonepad/tests/v3Parity.test.ts`; the pad is dark only and lime only, whatever
colorway the desktop uses. It is a distinct bundle from the `/web` DAWN Bridge / legacy
Mosh-mode companion, which keeps its own paper look — see
[IPHONE_COMPANION.md](IPHONE_COMPANION.md).

| Banner | The tiles |
|---|---|
| PAIR PHONE, SETUP NEEDED, DISCONNECTED, PAUSED | All five disabled: unfilled, muted labels, still visible as tiles |
| READY, REVIEWING and other stopped states | Keep lime and Again amber outline when they have a recording to act on (otherwise disabled, as above); Play All and Stop neutral; Put Me In dark red |
| RECORDING | Banner and state in record red; Put Me In is disabled and filled record red as a status light; Stop stays live, and so do Keep and Again when they have a recording to act on |
| Playing | Banner border and state in lime |

What is live in each state is the policy's (`ui/src/phonepad/src/policy.ts`), not the
stylesheet's: any tile the policy disables takes the disabled look, whatever the banner
says. While a command is in flight or the host is busy, every tile but Stop is disabled.

## Where the pieces live

| Piece | Path |
|---|---|
| Pad UI (TypeScript, single-file Vite bundle) | `ui/src/phonepad/` |
| Wire contract (zod schemas, `/api/state` + `/api/action` shapes, token regex) | `ui/src/phonepad/src/contract.ts` |
| Native HTTP endpoint (engine-free; talks to MoshOps through an injected executor) | `src/remote/PhoneLoopEndpoint.cpp` |
| Native request/authority/receipt protocol | `src/remote/PhoneLoopProtocol.cpp` |
| Native recording-loop commands | `src/moshops/MoshOps.Loop.cpp` |
| Pairing token + `padUrl` construction | `src/remote/RemoteCompanionProtocol.cpp` |
| Server routing (`GET /pad`, `GET /api/state`, `POST /api/action`) | `src/remote/RemoteCompanionServer.cpp` |
| Desktop QR/pairing modal | `ui/src/v3/PhoneLauncher.tsx` |
| Booth (rewritten on the loop) | `ui/src/v3/BoothView.tsx` |
| Getting started checklist, Phone item (sets the remote up on the Lead vocal, inline QR, countdown, New code) | `ui/src/v3/StartChecklist.tsx`, `ui/src/v3/phonePairing.ts`, `ui/src/v3/vocalSetup.ts` |
| Remote set up by itself when a paired phone meets a new song | `ui/src/v3/RecordingSetup.tsx` |

## The loop model

Recording lands on a **LEAD** track. Every pass ("contribution") the phone or the
Booth records goes to a paired **"`<Lead>` · Takes"** track (`loop_setup` creates and
arms it; the Booth never creates a track on its own — it prompts "Use \<track\> as
Lead" first). The Booth's setup then applies first-run defaults
(`ui/src/v3/vocalSetup.ts`): a Lead with no effects gets **Mosh Clean Lead v0** on Lead
and Takes (one `apply_track_preset` undo step each), and when the output looks like
speakers it turns Hear myself off and says to plug in headphones. The V3 Start page runs the
same recipe (`setupVocalLoop`) before its optional Phone step, so a pad reached from the Start
page never shows SETUP NEEDED. Its QR shows a countdown from `pairing.expiresAtMs` (5 minutes
unscanned), offers **New code** only until a phone connects (a re-mint would cut it off), and
after 60 s without a phone explains same Wi-Fi, VPNs and the local-network prompt. At any moment:

- **LEAD** holds whole, playable contributions: the current keeper plus older ones
  still marked as kept and audible.
- **Takes** holds the collapsed history — older unkept passes, muted so they never sound
  in a normal playback. Since 2026-12-14 Again deletes the pass it redoes (below), so a
  rejected pass is found only in songs recorded before then.
- The **listening start** (`listening.qn` / `listening.bar`) is where the next
  `Play All` or count-in begins; **entry** (`listening.entryQn`) is where the most
  recent pass's own recording began; **lead-in** (`listening.leadQn`) is how many
  quarter notes of run-up the *next* pass gets before its own entry point — setting
  it is a preference, not a move, and it does not touch the listening start or jog
  the playhead.

Keeping a pass moves it to LEAD, advances the listening start to
`max(previous listening start, that pass's end − lead-in)`, and restarts capture with
no count-in. "Again" DELETES the pass from the song (friends round 2, 2026-12-14; a kept
pass too: the owner's rule is "the take just recorded"), rewinds to that pass's own entry
point and restarts. Its recording file stays in `<song> Recordings/` (Undo needs it), and
the result names it (`deletedId`, `clipId`, `file`; `rejectedId` kept for older clients).
The phone has no Undo: on the Mac the delete is one undo step that brings the same clip
back (Keep is one too). Again pressed while recording first lands the pass, as its own
step BELOW the delete, so a ⌘Z right after Again still brings the clip back at once. But
Again restarts capture, and the Stop that ends the restarted pass lands it as a step on
top: after that Stop the first ⌘Z removes the restarted pass and the second brings the
deleted clip back (same pass id, same clip id). Pressing Again mid-take adds no extra ⌘Z
before the clip returns. A Mac seek (ruler or lane click) also moves the listening start, so the
next Record starts at the playhead. Navigation and lead-in are non-undoable preferences (Tracktion's
`UndoManager` never sees them, matching the `set_count_in` posture elsewhere in
MoshOps).

**Undo after a landed pass is two steps, natively.** Tracktion inserts a recorded clip
through the Edit's own `UndoManager`, so `loopFinalizeCapture()` opens its own
`beginTxn ("loop_capture")` before stopping — otherwise the landing would join whatever
transaction the previous command left at the head of the stack and one ⌘Z would take
both. The consequence is deliberate: after a Stop or a Keep that landed a real take, the
first ⌘Z removes that pass and the second reverses the edit before it. When nothing
lands (a Stop during the count-in) the transaction is empty, and JUCE never pushes an
empty transaction, so the history is exactly as it was — this is the G14 empty-transaction
class, avoided deliberately. `--selftest-undo` covers the ordering. Note that
`ui/e2e/v3-record.spec.ts` asserts a ONE-step undo: that spec drives the dev mock, whose
undo is a whole-snapshot stack and whose `loop_stop` pushes no step. It is right about
the backend it runs against and is not a claim about the engine.

### The eleven `loop_*` commands and their undo posture

| Command | Posture | What it does |
|---|---|---|
| `loop_state` | read-only, never logged | Returns the full loop state (see `loopStateVar()` in `MoshOps.Loop.cpp`); also embedded as `snapshot().loop`. |
| `loop_setup {trackId?}` | one undoable txn for the track insert; the arm/disarm calls each log their own non-undoable line | Resolves or creates the LEAD/Takes pair, arms Takes, disarms LEAD, and — since the review-round fix — disarms a previously-paired Takes track it is re-pointing away from, so two lanes never capture the same input twice. |
| `loop_record` | lifecycle, no txn | Auto-runs `loop_setup` if needed, then starts capture from the listening start. |
| `loop_keep {targetId}` | one undoable txn (skipped on RESUME) | Promotes a pass to LEAD, marks it keeper, advances the listening start, restarts capture with no count-in. |
| `loop_again {targetId}` | one undoable txn (the removal); while recording the landing is its own step first | Deletes the pass's clip from the song (its WAV stays on disk), rewinds to its entry point, leaves `lastId` / `reviewId` naming the deleted pass (loop_state reports them as null while it is gone, and an Undo that brings it back makes it the target again), restarts capture with no count-in. Result: `deletedId`, `rejectedId` (same id, for older clients), `clipId`, `file`. A part still marked `rejected` comes from a song recorded before 2026-12-14 and shows as "preserved redo". |
| `loop_hear {targetId}` | lifecycle, no txn | Finalizes an in-flight capture if needed, then plays from the target pass's entry point ("Review"). |
| `loop_play_all` | lifecycle, no txn | Finalizes if needed, then plays from the listening start — backing, keepers, and the latest stopped unkept pass. |
| `loop_stop` | lifecycle, stop-subset authority, never errors | Ends whatever is recording, preserving it: a pass the loop started is finalized as a pass; any other take (TopBar Record) lands the way a TopBar stop lands it, unstamped. Otherwise stops playback in place. `data.landed` says whether a take came out of it. |
| `loop_navigate {bar}` | non-undoable preference | Moves the listening start to a bar (1..1,000,000); stopped-only. |
| `loop_home` | non-undoable preference | Moves the listening start to the project beginning; stopped-only. |
| `loop_lead_in {leadQn}` | non-undoable preference | Sets the run-up (0..256 quarter notes) for the *next* pass; leaves the listening start untouched. |

**A pass is finalized however a producer ends it** (2026-09-23). The TopBar stop, Space,
Shift+Space, Transport › Play/Pause and an agent's `set_transport` with action `stop`,
`toggle`, `continue`, `record` or `to_start` all end a capture through `stop_recording`
(`cmdStopRecording`), and while a pass is in flight that now runs the same finalize
`loop_stop` does: its own `loop_capture` transaction, the pass id stamped on the landed
clip, `lastId`/`reviewId` moved to it, and the older unkept pass muted. Before that, only
`loop_stop` did, so a take ended from the TopBar landed audibly on Takes but never became
a Part in the Booth (which renders `snapshot().loop`, a pure read that never adopts).
Shift+Space (`continue`) was missed by the first fix and added the same day.

**No stop bypasses it any more (2026-09-24).** Three MORE stops used to bypass the
finalize the same way the paragraph above fixed for the TopBar/Space/Shift+Space: they all
now route through `cmdStopRecording` (via the shared `finalizeInFlightRecordingOrFail`)
BEFORE doing what they do, so an in-flight pass lands as a real, stamped Part first.
- `export_audio`, `export_stems` and `export_clip_consolidated` (Export Clip from Bar 1…)
  detach the Edit from the device before their render; they used to call Tracktion's raw
  `transport.stop()` to do it. If the finalize itself cannot land anything, the command is
  refused with the finalize's own reason rather than silently landing the take unstamped.
  (`export_clip_consolidated` was missed by the 2026-09-24 pass and fixed 2026-09-26; it
  detaches the WHOLE Edit, so a take on any track was exposed, not just the clip's own.)
- The bounce (`bounce_track`, `freeze_track`, and the generative auto-bounce — they share
  one offline-render helper) detaches the WHOLE Edit from the device even when bouncing a
  DIFFERENT track than the one recording, so it hit the identical hazard for whatever else
  was in flight. Same fix, same refusal on failure (as the helper's normal "offline render
  failed" error, since it has no command of its own to log against).
- A loop toggle mid-take (`set_transport {loop}` while recording) is a stop too: Tracktion's
  own `valueTreePropertyChanged` listener calls `stopIfRecording()` the instant `.looping`
  actually changes, and — confirmed live, unfixed — landing an in-flight take through that
  raw path corrupted the audio graph badly enough to spam JUCE assertions and crash the
  process, not just leave the take unstamped. `cmdSetTransport` now finalizes FIRST
  (`recording::shouldFinalizeBeforeLoopToggle`), so `.looping` only ever changes once
  nothing is recording. This also makes the modal "Recording" alert
  (`UIBehaviour::showWarningAlert`, from `WaveInputDevice`'s `isLooping`-driven `endPos`
  clamp with an empty loop range) unreachable from here, whatever range the caller supplies:
  the PR #730 review had tried gating that trigger and dropped it because it hung the smoke.

**"Hear myself" mid-take is DEFERRED, not finalized (2026-09-24).** Changing a track's
input monitoring also reaches `InputDevice::setMonitorMode`, which ALSO calls Tracktion's
`restartAllTransports()` → `stopIfRecording()` the instant the mode actually changes — so
BoothView's "Hear myself" toggle could cut a pass short the same way. But monitoring is not
itself an action meant to end the take, so `set_input_monitor` instead remembers the
requested mode (`pendingMonitorModes_`, keyed by the shared input device) and applies it
inside `stopRecordingAndLand` the moment a recording actually ends — every path above
funnels through there, so every one of them picks up a pending change. While deferred the
result reads `applied:false, deferred:true` with a `reason`, never a silent no-op that
looks like success, and the snapshot's `track.monitor` honestly keeps reporting the OLD
mode until it lands; BoothView shows "Hear myself: Off (pending On)" for exactly that
window. A pending change is dropped, not carried over, on a project replacement
(`new_project`/`open_project`/`open_recent`) — it was tied to a recording in an Edit that
is now gone.

**The Stop pad ends any recording** (2026-09-23). The Booth shows phase `recording`, and
so its Stop pad, for a take the TopBar started, and the phone's Stop is live whenever the
loop is engaged. `loop_stop` used to send every recording to the pass finalize, which
returns at once when no pass is in flight, so the transport kept recording under a
"Stopped before recording began" receipt. It now lands such a take the way the TopBar stop
does (`recording::loopStopRoute`), and its receipt never says "Stopped" while the transport
still records. `Mosh --v3-booth-smoke` pins the four producer stops, export_audio,
export_stems, the bounce, export_clip_consolidated, a real-range loop toggle, an
empty-range loop toggle (time-boxed — a real hang there needs an external timeout around
the whole invocation, since a modal AlertWindow would own the message thread), a
Hear-myself toggle mid-take (deferred, not finalized, and applied once the take ends), a
Booth start that cannot roll after the export, and the Stop pad on a TopBar take, all on a
loopback.

**Every start claims the Takes lane, and the start is checked (2026-12-02).** The owner,
on the phone, 2026-11: "hitting keep just stops the recording, it doesn't move the vocal and
keep recording, same with again". The Lead had been armed by hand; Tracktion's
`setTarget (…, move = true)` gives an input to ONE track and takes it from the others, so
the Takes lane was left with no input, the pass rolled onto the Lead, and Keep and Again
found nothing on Takes. Now `loop_record` and the restarts inside `loop_keep` / `loop_again`
all go through one claim (`loopClaimRecordTarget`, planned by the pure `planLoopClaim` in
`src/moshops/LoopRecordTarget.h`):

- The Takes lane becomes the only WAVE record target: every other armed audio track is
  disarmed, and Takes is targeted and armed on the planned device directly. Device
  precedence: the Takes lane's stored input, the Lead's, the device live on Takes, the device
  live on the Lead, the first wave input. A stored input whose device is absent counts as
  none. The monitor mode ("Hear myself") is carried across a retarget. MIDI and instrument
  arms are left alone.
- The result carries `data.recordTarget {trackId, deviceID}` and, when the claim disarmed
  anything, `data.disarmed [trackId…]`. When Takes is already the sole wave target on the
  right device the claim does nothing and logs nothing.
- After `startRecord()` the start is verified: the transport records and the Takes
  instance records. If not, the transport is stopped, the count-in is put back, **no
  current pass is minted**, and the answer is `ok:true, applied:false` with a `reason`
  (`Recording did not start on "<lane>"`, or `"<lane>" has no usable input — pick one in
  the track's In menu`, where `<lane>` is the recording lane's own track name: "Recording"
  in a friends-build song since 2026-12-14, "<Lead> · Takes" in an older one). `set_transport` record keeps its `data.recording`
  field and is not turned into an error.
- **Keep and Again during the count-in are refused** with the transport untouched:
  `Still counting in — wait for the downbeat`. Before, the engine stopped the transport and
  answered "Nothing was captured". The phone already greyed them (`busy` in
  `ui/src/phonepad/src/policy.ts`); the desktop policy (`ui/src/v3/loopPolicy.ts`,
  `phase === "count_in"`) now has the same gate, and the parity test covers it. Stop stays
  live.
- If a take ever lands anywhere but Takes, the error says where:
  `The take landed on "<track>", not "<lane>"`. Nothing is adopted from the Lead.
- An external stop (the transport left record with no command executing) drops the stale
  capture on the next timer tick and emits `loop`, so the pad does not sit in `recording`.

The pad itself needed no change: it sends the same six actions and shows the receipt's
`detail`. The desktop's quick record strip (`ui/src/v3/QuickRecord.tsx`) drives the same
commands through the same policy without opening the Booth. Proven live only by
`Mosh --v3-booth-smoke` on a loopback, which the gate does not run; the phone in a hand is
`VERIFICATION.md` START-phone.

`loop_keep` / `loop_again` report `applied:true` once the clip edit itself has
committed, with a separate `data.restarted` bool and a `detail` that says plainly
when the clip landed but the transport could not roll into the next take (headless,
or no audio device) — a committed keep is never reported as rejected.

Every one of these eleven commands is registered UI-only (a performance gesture, not
an agent move), unguarded in the multiplayer lock manager, and classified in
`TransactionSafe.h` per the table above.

**A command needs eight registrations, not one.** The count has crept up as the surface
grew — three in `docs/rfc/003-lock-scope-golden-ledger.md`, five in the
first-stranger-era notes, seven in `ui/src/agent/txnSafeRegistry.test.ts` — which is
exactly why a number is the wrong shape for this rule. Here is the list itself, and it
is what a future session should check against:

| # | Where | What a miss looks like |
|---|---|---|
| 1 | dispatch in `src/moshops/MoshOps*.cpp` | the command does not exist |
| 2 | `UI_ONLY_COMMANDS` in `ui/src/agent/commandClassification.ts` | unclassified |
| 3 | absent from `AGENT_COMMAND_MAP` (`ui/src/agent/commands.ts`) | a model can fire a performance gesture |
| 4 | a `TransactionSafe.h` classification | fails closed inside an agent transaction |
| 5 | `LockManager.cpp`'s `unguarded` set | inherits `SessionGlobal` by omission and contends in multiplayer |
| 6 | the lock-scope golden ledger, `tests/test_multiplayer_lock_manager.cpp` | the scope decision is unpinned |
| 7 | a case in `ui/src/bridge.mock.ts` | dev and e2e drive nothing |
| 8 | `readsDuringTxn` + `MOCK_TXN_READS`, for a read that must survive an open transaction | the pad freezes on stale state for the length of a skill run |

Only `loop_state` needs #8; the other ten stop at #7. All eight are pinned together by
`ui/src/agent/txnSafeRegistry.test.ts` ("Moshi loop commands are registered everywhere"),
except #6, which is asserted natively in its own Catch2 file.

## Build

```sh
cd ui
npm run build:phonepad
```

This runs `tsc -p src/phonepad/tsconfig.json` then a Vite single-file build
(`vite.phonepad.config.ts`) into `ui/phonepad-dist/index.html` — one self-contained
HTML file, no external script/link tags, no CDN or package fetches at runtime.
`cmake/BuildCompanion.cmake` stages that file into the app bundle as
`Contents/Resources/companion/pad.html` (after the existing `/web` companion
staging, so the `rm -rf` there cannot delete it), and `RemoteCompanionServer` serves
it as `text/html` at the public `GET /pad`. An unstaged build serves a deliberately
inert fallback page — no script, no token.

**Freshness check.** Because the pad is a separate bundle from both the main UI and
the `/web` companion, a stale `pad.html` staged into a build is a silent trap (the
same class of bug as `cmake --build` exiting 0 while Vite failed — see the
`cmake-build-returns-zero-when-vite-fails` project note). Before trusting a build,
confirm the staged file is newer than its source and actually contains the pad:

```sh
find Contents/Resources/companion/pad.html -newer ui/src/phonepad/src/view.ts
grep -c 'MOSHI · LOCAL' Contents/Resources/companion/pad.html   # expect 1
grep -ci '#161a1a' Contents/Resources/companion/pad.html        # expect 1: the V3 look is in
```

The last line looks for a colour that exists only in the stylesheet (`--surface`), and
ignores case because the minifier may rewrite hex. `#0B0C0C` would prove nothing: it is
also the `theme-color` in the HTML head.

## Tests and their boundaries

- **`npm test`** (`vitest run`, from `ui/`) — the pad's pure logic lives in
  `ui/src/phonepad/tests/policy.test.ts` and is picked up automatically by the root
  `vitest.config.ts`'s `include: ["src/**/*.test.ts"]`; no separate invocation is
  needed to include it in a normal `npm test` run. `v3Parity.test.ts` beside it compares
  the V3 colours copied into the pad's stylesheet with `ui/src/v3/tokens.css`.
- **`npm run test:e2e`** (`playwright test`, from `ui/`) runs every configured
  project, including two the pad owns specifically: `chromium` (the React WebView
  app, unaffected by this work) and `phonepad` — a `375×812` viewport project that
  depends on a `phonepad-build` setup project (`build.setup.ts` runs
  `npm run build:phonepad` once), then serves the built bundle from its own
  ephemeral loopback server and stubs `/api/*` with `page.route`; it never touches
  the React app's dev server. Run just the pad's specs with
  `npm run test:phonepad` (`playwright test --project phonepad`).
- **MoshTests `[remote]` `[phoneloop]`** (Catch2 tags; note the OR-vs-AND trap —
  `"[remote],[phoneloop]"` is the OR form Catch2 wants, two separate tag arguments
  is an AND that matches nothing):
  ```sh
  ./build/tests/MoshTests_artefacts/Debug/MoshTests "[remote],[phoneloop]"
  ```
  Covers the pairing token and `padUrl` shape, server routing/auth for `/pad` and
  `/api/*`, the request/authority/receipt protocol, and the endpoint's translation
  of MoshOps results into phone-facing JSON — all against a fake executor, headless.
- **`--selftest=all`**, section `"MOSHI-LOOP: phone loop model (headless)"` — the
  loop commands exercised end to end against a real (headless) Tracktion edit: setup
  idempotency, navigation, refusals with zero mutation, adoption of hand-placed
  clips, keep/again state transitions and JSONL undo posture, stale-authority
  refusal, and save/reload round-tripping the pairing and every contribution byte
  for byte.
- **`--selftest-undo`** — the loop's one genuinely undoable path end to end: setup →
  a pass on Takes → `loop_keep` moves it to LEAD → one undo puts it back → redo
  returns it.
- **Manual fixture**: `npm run phonepad:fixture` (from `ui/`) starts an isolated
  loopback server that acknowledges actions and echoes the selected target without
  touching Mosh, an audio device, or any paid endpoint — useful for eyeballing the
  pad's UI without a running Mac session. Open its reported `/pad` URL with
  `#token=` plus 64 lowercase `a` characters (a synthetic test token).

## Owner acceptance boundary

Everything above is automated and headless. It proves the pairing UI, the URL
shape, the wire protocol, the headless loop model (state transitions, undo, save/
reload), and recovery paths in isolation. It proves none of the following, which
remain owner acceptance:

- **Nothing has been proven with real audio yet.** Every transport path in the
  native tests is exercised with `applied:false` headless (no audio device); count-in
  bypass, take landing, the "only the newest unkept pass is audible" mute pass, and
  audible playback all need an owner run with a real microphone and interface before
  anyone can claim the loop works end to end.
- **Physical iPhone scan, same-Wi-Fi reachability, audibility of Play All / Review,
  and take placement by ear are owner acceptance.** No gate, screenshot, or headless
  test can close these — see `docs/VERIFICATION.md` rows `PHONE-pair`, `PHONE-loop`,
  and `PHONE-recover`.
- **How the pad looks on a phone is owner acceptance** (`PHONE-look`). The look is
  asserted as computed styles in desktop Chrome at 375×812 and 375×635; safe areas, the
  status-bar colour, focus zoom, which of the two layouts Safari picks, and legibility
  in a hand are not something a browser fixture can show. The installed app serves the
  pad it was built with, so the new look appears only after a rebuild and reinstall.
- **Phone presence is now the engine's verdict** (fix wave, landed). `loopStateVar()`
  emits `phoneConnected`, and `ui/src/v3/phoneStatus.ts` reads it rather than comparing
  `phoneSeenMs` to `Date.now()` — a comparison that could never be true, because
  `phoneSeenMs` is `Time::getMillisecondCounterHiRes()` (ms since the Mac booted) and not
  wall-clock epoch ms. The stamp remains in the payload as a diagnostic only; nothing may
  decide on it. `--selftest` asserts the field is false cold, true after a
  `loop_state {phonePoll:true}`, and true through `snapshot().loop` inside the same
  3-second window. **Still owner-gated:** that a real iPhone's polling lights the line in
  the packaged app remains a physical check — no headless test reaches a phone.
