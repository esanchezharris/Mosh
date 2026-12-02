# Mosh — Hardware Verification Runbook

*Closing the gap between "passes `--selftest` plumbing" and "**actually** produces correct audio /
responds to a mic / syncs between two peers."*

Most of Mosh is proven by the deterministic command-surface harness (`Mosh --selftest` —
**~1200+ checks as of 2026-07, gate-dependent**; it was ~784 when this runbook was written) plus
the UI suites (vitest + Playwright). Those prove the *plumbing*. This runbook proves
the parts that only real hardware (or real audio rendering) can confirm.

**Primary proof vehicle = offline render-to-WAV.** Rather than live-listening or BlackHole
loopback, we bounce the real signal chain to a file (`export_audio` / `bounce_layer_to_clip`, plus the
render-layer job artifacts) and assert on the WAV's contents programmatically
(non-silent? expected level? did the Tier-B transform / SA3 actually change the audio vs its input?).
This is deterministic, headless, and needs no one present — you can audition the saved WAVs later.
Only a few checks are inherently live (audio-input recording and two-window multiplayer sync).

## Prerequisites

| Need | For | Present on this machine |
| --- | --- | --- |
| Release `/Applications/Mosh.app` built from current `main` | everything | rebuild via `./run-mosh.sh deploy` |
| `service/.sa3.env` wired (`service/setup-sa3.sh`) | SA3 transform check | model present at `~/AI/stable-audio-3/optimized/mlx`; run setup to wire |
| `numpy` | WAV analysis | numpy 2.4.4 ✓ |
| Microphone + Privacy→Microphone grant | audio recording | owner-provided, live after explicit input selection/arm |
| `ui/.env.local` brain key | typed agent requests | optional |

## The harness

`scripts/verify-hardware/` (a driver that runs `Mosh --run-script` headlessly to render
evidence WAVs into `verify-artifacts/`, plus a numpy/`wave` analyzer that asserts each WAV and
prints a pass/fail report — see [`scripts/verify-hardware/README.md`](../scripts/verify-hardware/README.md)):

```bash
python3 scripts/verify-hardware/verify.py          # offline checks (1,2,3,5) — self-driven, deterministic
python3 scripts/verify-hardware/verify.py --sa3     # also the real SA3 transform (needs service/setup-sa3.sh)
python3 scripts/verify-hardware/verify.py --rave    # also the real RAVE transform path (needs service/transform/setup-transform.sh)
python3 scripts/verify-hardware/verify.py --rave-insert --bin build-anira/Mosh_artefacts/Release/Mosh.app/Contents/MacOS/Mosh
                                                    # the real-time RAVE insert offline render (anira build + transform venv); asserts gap-free
python3 scripts/verify-hardware/verify.py --gate    # also enforce the golden-audio checksum baselines (the pre-merge gate runs this)
python3 scripts/verify-hardware/verify.py --update-golden  # regenerate baselines after an INTENTIONAL DSP/adapter change
# live checks (6,7,8 — owner-driven) are listed per-row below.
```

**Golden-audio gate (`--gate`).** Beyond the RMS/peak BOUNDS each check already asserts, the
deterministic renders (`makes_sound`, `drums`, `transform_fake`, `full_loop`) are pinned to a
committed PCM-checksum baseline ([`golden/manifest.json`](../scripts/verify-hardware/golden/README.md)) —
so a code change that silently alters the SAMPLES reds the gate (with a feature-diff naming
which of `peak`/`rms`/`centroid_hz` moved), not just "still within bounds". `scripts/auto-loop/gate.sh`
runs `--gate`; an intentional DSP/adapter change regenerates the baseline with `--update-golden`.

## Checks

Results below record the **2026-06-20 baseline pass** (plus the dated fixes noted per-row);
offline checks are deterministic — WAV checksums stable across runs — and are re-enforced on
every merge via `verify.py --gate` in `scripts/auto-loop/gate.sh`, so the offline rows stay
continuously proven even though this table's snapshot is from 2026-06-20.

| # | Check | Kind | Asserts | Status |
| --- | --- | --- | --- | --- |
| 1 | Makes sound | offline | non-silent, right duration/level | ✅ 2.0s stereo, peak 0.18, RMS 0.12 |
| 2 | Drums audible | offline | non-silent (silent-drums regression guard) | ✅ 4.0s, peak 0.91, RMS 0.088 |
| 3 | Transform render (fake) | offline | Tier-B `transform` (fake adapter) renders non-silent, differs from input | ✅ `adapter/mode: transform`, **diff-from-input RMS 0.270**, RMS 0.45 |
| 4 | SA3 transform | offline (`--sa3`) | real model renders, quality readout present, differs from input | ✅ `adapter: stable_audio3`, **`pq 6.933`**, non-silent |
| 4b | RAVE transform (real path) | offline (`--rave`) | real `torch.jit` RAVE encode→decode renders non-silent, differs from input | ✅ `backend: rave`, out-RMS 0.71, **diff-from-input 0.37** (synthetic scripted model; user drops real `.ts`) |
| 4c | RAVE insert, real-time (Route C.2) | anira build (`-DMOSH_ENABLE_ANIRA=ON`), offline (`--rave-insert`) | a RAVE insert in the render graph transforms audio AND the offline export is **gap-free** (the C.2 follow-up: anira switches to non-real-time/blocking mode when `PluginRenderContext::isRendering`, so a faster-than-real-time render never drops blocks) | ✅ anira 2.1.0 + LibTorch 2.4.1; `add_rave_insert modelLoaded:true`; wet ≠ dry (**diff-from-dry RMS 0.396**), non-silent, **max exact-zero run = 1 sample** (threshold 256 → no missing-sample gaps); synthetic scripted model, user drops a real `.ts` |
| 5 | Full producer loop | offline | multi-track + mix exports non-silent | ✅ 2.0s, peak 0.34, RMS 0.18 |
| 5b | Relative-ref export (MP-hang guard) | offline | a wave clip with a RELATIVE source ref (multiplayer `mp_commit_track` / `relink_clip` on an unsaved edit) exports WITHOUT hanging (timeout-protected) + non-silent | ✅ fixed 2026-06-22 (resolver `../` asymmetry); was an infinite `ArrangerLauncherSwitchingNode` render-graph recursion |
| 5c | Bypass layer re-route (A/B) | offline | `bypass_layer{true}` RE-ROUTES real audio — it mutes the landed neural clip so the export collapses BACK to the original (pre-render) source, not just flips a status flag | ✅ AL-008: accepted render moves the mix clear of the original (**rendered-vs-orig RMS ≫ 0**) and bypass snaps it back (**bypass-vs-orig RMS ≈ 0 ≪ rendered-vs-orig**) |
| 5d | Freeze stops the reactive re-render | offline | `freeze_layer` actually STOPS the auto-re-render loop (not just a status label), and `unfreeze_layer` restores it — counted in rendered files, with a live service | ✅ the inverse of the reactive check: initial render + a frozen edit + a thawed edit ⇒ exactly **2** layer files (3 = the freeze never held, 1 = the thaw never re-armed). RED-proven: with the `ids::reactive` write removed the frozen edit renders and it reads **3**. `--selftest` cannot see this — `reactiveTouch` returns on `!hasAudio()` before it reads the flag |
| 5e | Spectral helpers self-test (CAP-EXP-001) | offline, no binary | the SHAPE instrument itself: `welch_psd_db` / `harmonic_excess_db` / `noise_floor_db` must put a truncated −87 dBFS tone and a TPDF-dithered one on OPPOSITE sides of the discriminator, on inputs synthesised in numpy where the answer is known | ✅ truncated excess **24.8 dB**, dithered **0.7 dB**, floor rise **+49.9 dB**. RED-proven 3 ways (stop truncating → witness false; blind the discriminator → false; use plain ROUNDING instead of TPDF → excess 28.9 dB, still fails). Every other offline check can only see LEVEL, so none of them could have caught this class |
| 5f | 16-bit export dithers (CAP-EXP-001) | offline | a −87 dBFS tone (≈1.4× the 16-bit LSB) rendered 3 ways from one session: the energy at 2f/3f/4f/5f DROPPED **and** the broadband floor ROSE. The undithered baseline is computed in numpy FROM the 24-bit render (ground truth), not from Mosh's own output; the 32-bit float render proves the untouched path stayed untouched | ✅ RED-proven against a binary built from pristine `origin/main`: its 16-bit render carried **24.79 dB** of harmonic excess over its own floor and reproduced the numpy truncation model **exactly** (identical floor and 2f..5f levels), i.e. the old path floors rather than rounds. GREEN: **0.62 dB** — within that run, **−22.01 dB** of harmonics and **+22.79 dB** of floor against its own ground-truth baseline (**+45.11 dB** against the 24-bit reference). The 32-bit render is untouched |
| 6 | Realtime output path | live | device opens; audio frames flow | ✅ `--live-audio-smoke` **14/14** (MacBook Pro Speakers, CoreAudio 48k) — by-ear out-loud confirm still owner-side |
| 6b | Live MIDI capture (REC-001/002) | live | playing the computer keyboard reaches the RECORDER, not just the monitor: an armed track takes the engine's input path, the notes land in a take, Capture MIDI recovers notes played while NOT recording, and overdub merges into the existing clip | ✅ `--midi-record-smoke` **34/34**, deterministic over 3 consecutive runs, 0 JUCE assertions. RED-proven twice: removing the input route fails **7** checks (the take lands nothing, Capture recovers nothing, overdub lands nothing); forcing `mergeRecordings=false` fails the merge check with clips 3 → 4. `--selftest` structurally cannot see any of it — with no audio device `getAllInputDevices()` is empty, so the routing fork is never taken and the retrospective buffer never fills |
| 6c | Measured latency calibration (LAT-001) | live | `calibrate_latency start` plays a two-second sweep through the output, captures the input in the same device-callback clock, and stores frames + confidence; the RESIDUAL over the driver's own `roundTripLatencyMs` is pushed into Tracktion's record adjustment and a recorded click lands within 1 ms of where it was played | automated: `tests/latency-calibration-smoke.sh <Mosh>` runs `--latency-calibration-smoke` with BlackHole 2ch as output AND input: the take track is armed first (launch is output-only; arming is what opens the input side, and `calibrate_latency start` refuses without an active input), the sweep loops back digitally, a measurement must land (`applied:true`, never a silent number), then a 1 kHz click played at 1.0 s is recorded through the same loopback and must land within **1 ms** of 1.0 s. Two more takes arm and record with no message-loop turn in between, with the message thread held busy for the take's first 150 ms: a re-arm followed by Record, and `loop_record` on a project that was never set up. Both must land within the same **1 ms** (an arm still pending inside Tracktion when Record starts used to stop the fresh take: it either ended about 0.13 s in or was punched in again a block or two early). Owner-side only: speakers + mic in a real room (a measurement or an honest "ambiguous" / "nothing captured" refusal). Headless surface pinned in `--selftest` LAT-001; detector/residual/lifecycle maths in `MoshTests "[latency]"` |
| 6d | Crash residue + silent-take flag (CAP-001) | live | a take Tracktion streamed to disk when the app died mid-recording is offered on relaunch (adopt at its BWAV position on the named track, or set aside by rename — never deleted), and a landed take that captured nothing carries an amber "silent" badge | automated: `tests/crash-residue-smoke.sh <Mosh>` — run 1 (`--record-hold-smoke`) records from BlackHole 2ch and is `kill -9`ed mid-take; run 2 relaunches headless on the same session and must see `recoveryAvailable` + the take in `recordingResidue` (readable, decision adopt); run 3 adopts it and must find a `recovered` clip of real length on Vox, measured. Owner-side only: the silent badge with a real interface muted. Headless policy in `--selftest` CAP-001; pure decisions in `MoshTests "[residue]"` |
| 6e | Microphone and headphones as one device (monitoring delay) | live | on macOS an input and an output on DIFFERENT devices open as one private CoreAudio aggregate instead of through JUCE's two-device FIFO, which adds both devices' reported latencies as real delay (modelled at about 77 ms for a MacBook Pro microphone + headphones at a 128 buffer; not measured acoustically). `snapshot.audio.combining` says which path is open and `monitorLatencyMs` is the estimate Settings shows (from device-reported latencies, which measured 1.9 ms short on this hardware); a failed aggregate falls back to the FIFO and says so (`MOSH_AUDIO_NO_AGGREGATE=1` forces the fallback) | automated: `MoshTests "[audio-combine]"` (channel mapping, proxy contract, estimate). Hardware, on request only: `MOSH_TEST_AUDIO_OUT=… MOSH_TEST_AUDIO_IN=… MoshTests "[.audio-combine-live]"` opens the real pair repeatedly the way Mosh does (output first, then the pair) and plays silence. **Measured acoustically 2026-10-05** (headphones laid on the built-in microphone, chirps through the headphones, the gap to each chirp's return timed in the microphone recording; bench tool out of repo, `~/Library/Mosh/work/latency-bench/echoprobe.cpp`): Mosh monitoring at a 64 buffer **39.60 ms**, identical to the bare aggregate with no application in the path (39.60 ms at 64, 42.27 ms at 128), so Mosh adds nothing to it; that is 36.9 ms of hardware (1773 samples; the devices report 1683) plus two buffers. REAPER 7.73 on the same two devices at 128: **51.04 ms**. Not measured: Mosh at 128 and 32 directly, the old FIFO path, and the path with AutoTune pitching a held note. ⏳ owner: judge by ear while singing, and unplug the headphones mid-session |
| 7 | Audio-input consent boundary | live | launch stays output-only; explicit audio input/arm requests mic and records | ⏳ owner: verify first explicit audio-recording action prompts once and records |
| 8 | Multiplayer (2-process) | live | protocol green; track-lock + clip-move sync | ✅ `relay/run-mp-selftest.sh` **911/911** — two-window *visual* sync still owner-side |
| 9 | Sketch (beatbox→drums) | gated | recognizable kick/snare/hat land in a real editable clip; tempo set; byte-identical across runs | ✅ `MOSH_SELFTEST_SKETCH=1` **16/16** on the committed fixtures (boom-bap 90 + trap 140), determinism asserted; CLI stdout byte-identical across runs |

**Measured latency calibration** (needs a real audio device with an input; a loopback cable
makes the expected number exact): open the v2 record panel (the **Rec** chip), press
**Calibrate**, stay quiet for two seconds. The row reads "N ms measured · ±R ms on top of the
driver's D ms". Switching sample rate or device marks the record stale and Mosh reverts to
the driver's figure until you calibrate again — a wrong calibration is worse than none.

**Live MIDI capture** (needs a real audio device; nothing else — no MIDI controller):

```bash
build-macos-arm64/Mosh_artefacts/Debug/Mosh.app/Contents/MacOS/Mosh --midi-record-smoke
```

What makes this automatable rather than owner-driven, unlike its neighbours in this table:
the virtual **"Mosh Keyboard"** MIDI input Mosh publishes. A physical controller cannot be
synthesised, but a virtual device's `handleIncomingMidiMessage` is the exact entry point a
physical one uses — so driving it through `audition_note` *is* a producer playing the
computer keyboard. It is NOT in CI because a GitHub runner has no audio device.

It deliberately asserts nothing about **audibility** — that is check 6's job. Conflating the
two is how a harness ends up proving sound it never measured.

**Sketch gated selftest** (needs `service/sketch/setup-sketch.sh` first):

```bash
MOSH_SELFTEST_SKETCH=1 MOSH_SKETCH_FIXTURE_DIR="$PWD/service/sketch/fixtures" \
  build-macos-arm64/Mosh_artefacts/Debug/Mosh.app/Contents/MacOS/Mosh --selftest   # run from the repo root
```

The default `Mosh --selftest` (no env) passes identically whether or not the librosa venv is
present (graceful degradation) — it was 893/893 at this table's 2026-06-20 pass; the harness has
since grown to ~1200+ gate-dependent checks. Remaining hands-on for Sketch: the by-ear "does it groove" confirm and a
real beatbox-from-your-mouth take (the fixtures are synthesised, not recorded) — owner-side.

Evidence WAVs + the analyzer `report.json` land in `verify-artifacts/` (git-ignored). The
`--run-script` runner and the harness live in PR #80; this runbook in #78.

## Re-running

The offline checks (1–5) are deterministic — re-run `python3 scripts/verify-hardware/verify.py`
(add `--sa3`) any time a change could affect the signal chain, as a render-level regression guard
on top of `--selftest`.

## Parity hands-on checklist (owner, ≤30 min)

*The L4 lane of the DAW-parity program: the short list of things silicon can't hear. Run a
pass at milestones (or when a row's trigger paths change — the native gate prints an
advisory naming affected rows). Record each pass inline: `last-passed: YYYY-MM-DD @ <short-hash>`.
Everything else about parity is automated — if a row here feels worth automating, it
probably belongs in `verify.py`, not this list.*

**Triggers:** recording/input paths → REC rows · fades/crossfades → EAR-fades ·
warp/stretch → EAR-warp · stems/export → EAR-stems · MIDI input → MIDI-in ·
relay/multiplayer → MP-two-mac · phone pad → PHONE rows.

| id | Steps | Expect | ~min | last-passed |
| --- | --- | --- | --- | --- |
| REC-mic | Arm the vocal track with `arm_track` (until the arm button ships), `set_count_in` 1 bar, record 4 bars against the click, stop. | Take lands where it was played; the count-in bar is audible but excluded from the clip. | 5 | — |
| REC-latency | Record the metronome via a loopback (BlackHole/cable); zoom to a click transient in the recorded take. | Recorded transient within ~5 ms of the grid line (input-latency compensation applied). | 5 | — |
| REC-monitor | Toggle `set_input_monitor` on the armed track while singing. | Live input audibly gates on/off with the toggle. | 1 | — |
| EAR-fades | 1 s fade-in + fade-out on a clip; split a sustained clip and crossfade the splice. | No clicks/pops at any boundary; crossfade is smooth. | 3 | — |
| EAR-warp | Warp a 2-bar 170 BPM loop to a 120 BPM project (`set_clip_warp detect` or Fit-bars). | Downbeats land on the grid; artifacts acceptable at this ratio. | 3 | — |
| EAR-stems | `export_stems` + `export_audio` the same song; import the stems to fresh tracks and A/B against the mixdown. | Indistinguishable by ear (the sample-level `sum≈mix` null lives in `verify.py`, automated). | 4 | — |
| MIDI-in | Connect a MIDI keyboard (picker from G11); play live, then record 2 bars. | Live notes sound with low latency; recorded notes land where played. If a MIDI *take* can't be recorded, that's a capability-matrix MISSING row — file it, don't shrug. | 4 | — |
| MP-two-mac | Two Macs, one session: claim a track from Mac B, move a clip on Mac A. | Lock icon + live clip motion on both within ~1 s. | 5 | — |
| PHONE-pair | V3 → Phone (or the Getting started checklist's Phone item); scan the QR with the iPhone Camera app on the same Wi-Fi. | Safari opens `/pad#token=…`; the banner reads IDLE (or SETUP NEEDED if no Lead/Takes pair exists yet) rather than PAIR PHONE, and the URL host is the Mac's LAN IP (never `.local`, never `pairingUrl`). | 2 | — |
| PHONE-loop | From the phone: Put Me In / Keep / Again / Review Selected Take / Play All / Stop. | The Booth mirrors every action live; Lead and Takes clips land where expected and are audible. | 5 | — |
| PHONE-recover | Background/foreground the phone page; drop Wi-Fi and reconnect; from the Booth's Phone modal, press Stop. | Background/foreground survives without a new scan; Wi-Fi drop/reconnect resumes polling; Stop in the modal ends the pairing and the pad falls back to a PAIR PHONE state — reloading the page then requires a fresh scan. | 3 | — |

### First launch: recording template and checklist (owner; [docs/LAUNCH-PAGE-BRIEF-2026-10-30.md](LAUNCH-PAGE-BRIEF-2026-10-30.md))

*The packaged app on a Mac, with headphones and a real mic. Since 2026-11-16 Mosh opens into the workspace with the recording template and a first-run checklist; nothing routes into the Booth. `ui/e2e/v3-checklist*.spec.ts`, `ui/e2e/v3-beat-suggest.spec.ts` and the TPL-001 / START-FLOW / START-RELAUNCH / START-PHONE / BEAT-KEY selftest sections are software evidence only; none of these rows can be closed by them. For the beat's key in particular: `MoshTests "[key]"` and BEAT-KEY listen to synthesised chords, and the e2e runs on a mock that reads the key off the file name, so **how often the key is right on a real beat has never been measured** (START-key).*

| id | Steps | Expect | ~min | last-passed |
| --- | --- | --- | --- | --- |
| START-fresh | A new macOS user account, the packaged app: open it. | Gatekeeper opens it; the mic prompt appears before the song is created, not during it; the workspace shows Beat, Lead vocal, Lead vocal · Takes and Ad-libs with the Getting started checklist over it; the Booth never appears. | 10 | — |
| START-first-take | From launch: drop a beat, confirm the tempo, Voice › Sounds right, press Record in the workspace, rap, stop. Time it. | First take in under 90 s (it lands on Lead vocal · Takes, the armed lane under Lead vocal); you hear yourself tuned while recording; Ad-libs records nothing. | 5 | open: (on the earlier Start page flow, where the beat track was named Backing) 2026-11-15 agent ran the flow with the drum beat and no voice. First Keep at 63 s, the arrangement never showed first, the splat laughed. Still needs a sung take and an imported beat. `~/Library/Mosh/task-evidence/2026-11-15-owner-checks/` |
| START-beat | Three of your real beats (an MP3, a WAV, one with a long intro), dropped anywhere on the window with the Beat item open. Amended 2026-12-02: the Beat item now proposes the key as well. | Each lands on Beat at bar 1 and the card reads "Suggested: 88 BPM, F minor." (no pop-up: the open Beat item takes the drop). The tempo is right or fixed with one ÷2/×2 tap; the click lines up in the preview. The key is the one you would play the beat in, or its relative (A♭ major for F minor: the same notes); a drums-only beat reads "Couldn't hear a key" and starts on No key. The button names what it writes ("Use 88 BPM, F minor"; "Use 88 BPM" with No key), and after it the transport shows that tempo and the Voice item's Tuned Lead starts on that key. If the "Suggested / Not sure" wording is wrong for your beats, note it: `BPM_SURE` predates the PR #816 detector, and `KEY_SURE` (0.6, margin 0.05) is a guess nobody has checked against a real beat. | 10 | open: (on the earlier Start page flow, where the beat track was named Backing) 2026-11-15 agent, 10 real beats: all land on Backing at bar 1. The old detector was off by a non-octave ratio on 6/10. After the band-wise fix, 7/10 agree with an independent estimate, slayr is within its resolution (139.5 vs 136), and line1/line2 agree with each other (92). Frank Ocean "if i" is disputed (103.5 vs ~150): needs your ear, and so does the click. `~/Library/Mosh/task-evidence/2026-11-15-owner-checks/` |
| START-key | Put ten or more of your real beats whose keys you know in one folder (some trap or drill with an 808, one sample-based, one drums-only), with a `keys.csv` beside them: `file name, key` per line (`night drive.mp3, F minor`; `none` for drums-only). Run `python3 scripts/verify-hardware/key_bakeoff.py <folder>`; it copies each beat into a throwaway session, reads it with `detect_clip_analysis` and deletes the session. Then drop three of them into the app and compare. | The script prints correct / relative / wrong / none per beat and a total; write the total here, and which beats were wrong. There is no pass bar yet, because this has never been run on real music: the estimator (`src/audio/KeyEstimate.h`) is tested on synthesised progressions only. "Relative" is usable (the tuner corrects to the same notes). Expected misses, by design: a modal beat lands one note off; an 808 alone reports its own note; a sample pitched about a quarter-tone off reads as either neighbour; only the first 45 s is heard. The app proposes the same key the script printed for the same file. If most beats are wrong or none, the pop-up should stop proposing a key until the estimator is fixed: say so. | 20 | — |
| START-beat-drop | The packaged app, the checklist closed with ×, a new recording song (nothing on it), Tuned Lead on Lead vocal. **(a)** Drop a beat from Finder on the Beat lane; press the "Use …" button; ⌘Z, then ⌘Z again. **(b)** New song; drop the beat on the empty space under the tracks; leave with Keep current (again with Esc, with × and with a click outside). **(c)** New song; bring the beat in with the Browser's Import button; again by dragging a row out of the Browser. **(d)** New song; drop it on Lead vocal's lane. **(e)** After any of these, drop a second beat and a vocal file. **(f)** Open the checklist's Beat item and drop a beat. **(g)** Drop a four-minute MP3 and, while it says "Listening to your beat…", move the playhead and press Space. **(h)** Start a take, then drop a beat. **(i)** Freeze Lead vocal, new beat on an empty Beat track, press "Use …". **(j)** In the Beat item press "Hear it with the click", then "Use …", then ⌘Z twice. | (a) A window titled "Your beat" comes up once, over the workspace, with the file's name; it reads "Listening to your beat…" and then "Suggested: 140 BPM, F minor." (or each unsure half in its own words). Nothing in the song has changed yet: the transport tempo is the old one. The primary button says exactly what it will write. After it: the transport shows the new tempo, the beat is not stretched or moved, the AutoTune Key and Scale on Lead vocal and Lead vocal · Takes are that key, and the checklist's Beat item is ticked. One ⌘Z puts the tempo and both tuners back together; the song's key (what Tuned Lead starts on) stays, since it is a preference and not an edit. The second ⌘Z removes the beat. (b) The beat is on a new track named after the file and the window still comes up. Keep current, Esc, × and the click outside all close it with nothing changed and nothing added to Edit › Undo. (c) Both ways ask, like a drop. (d) The beat lands on Lead vocal and the window adds "The beat is on Lead vocal, which is tuned — drag it to its own track". (e) No window: only the song's first beat asks. (f) No window: the Beat item shows the same form inline. (g) The app does not hitch while it listens (native reads the file on a worker; about 0.2 s was measured for four minutes, so the listening line may only flash) and Space still plays. (h) No window while a take rolls. (i) The window says Lead vocal is frozen and its tuning keeps its key; the tempo and the Takes lane still change. (j) Here the tempo was already set by the preview as its own step, so the first ⌘Z takes back only the tuner's key and the second the tempo. All of this is exercised on the mock in Chromium (`ui/e2e/v3-beat-suggest.spec.ts`) and against the engine with no window (BEAT-KEY); a real Finder drag into WKWebView, and whether the suggested tempo and key are right by ear, are this row and START-key. | 12 | — |
| START-speakers | Wired headphones in, a recording song open, Hear myself on (pick the headphones once in Settings › Audio so Mosh knows they are your output). **(a)** Close the checklist and pull the plug. **(b)** Plug back in. **(c)** Turn `HEAR` off by hand on headphones, unplug, plug back in. **(d)** On speakers turn `HEAR` on by hand, then plug in and unplug again. **(e)** Turn monitoring on for Ad-libs as well and repeat (a). **(f)** Unplug in the middle of a take. **(g)** Quit on speakers with the headphones unplugged, plug in, relaunch. Re-specified 2026-12-02 (was: Hear starts off on speakers and unplugging turns it off). | (a) Within about a second Hear is off on every track the mic was heard through, the sound is on the speakers, and one line says why ("Hear myself is off: sound is playing through …") with the checklist closed; no howl. (b) Mosh goes back to the headphones by itself and Hear comes back on ("Headphones are back — Hear myself is on"). (c) Hear stays off: only what the guard turned off is put back. (d) Your hand-made On over speakers is left alone until the output changes; the next unplug turns it off again. (e) Both tracks go quiet and both come back. (a, again) Reopen the song on speakers with nothing armed and press Record on the Quick record strip or the phone: Hear is already off on the Takes lane before the take starts (the guard mutes the loop's Takes lane even while it is not armed, and a mode asked for while the lane has no input is applied by the engine before the lane is armed). If the engine ever refuses the mute the line reads "Hear myself could not be turned off, and sound is playing through …". (f) The mute is deferred to the end of the take (today's rule; "…turns off when this take ends"), so on a Mac whose jack is one "Built-in Output" it can feed back until you stop. On an Apple Silicon Mac the headphone device itself disappears, and reading the JUCE source says the take ends at the unplug: write down which happened and whether the take was kept. (g) Mosh opens on the headphones. None of this has been run with a real plug: the classifier, the restore plan and the guard are tested on fixtures and the mock (`MoshTests "[output-route]"`, AUD-ROUTE, `ui/e2e/v3-checklist-failures.spec.ts`). | 10 | — |
| START-phone | Physical iPhone on your Wi-Fi: Phone › Show the code → scan. Then Record, Keep, Again and Hear from the phone. Then the 2026-11 failure: press `R` on **Lead vocal** by hand (and change its In), and from the phone Record, sing, Keep, sing, Again, sing, Stop. Tap Keep once during a count-in. Re-specified 2026-12-02. | Safari opens the pad in IDLE (never SETUP NEEDED); the Mac stays in the workspace; no new track appears (the song already has "Lead vocal · Takes" under Lead vocal); each pass lands there and Keep moves it up to Lead vocal; you still hear yourself tuned while recording. After hand-arming the Lead: Record moves the arm to the Takes lane (the Lead's `R` goes out), Keep moves the pass up to Lead vocal **and keeps recording**, Again mutes it on Takes, rewinds **and keeps recording**; nothing lands on the Lead directly and nothing reads "Nothing was captured". Keep during the count-in is greyed on the phone and the take keeps counting in. Closes PHONE-pair and PHONE-loop. | 12 | — |
| START-phone-next-song | With the phone still paired: File › New Recording Song, then Record from the phone. | The remote is on the new song's Lead vocal without touching the Mac, and the song still has exactly one Takes lane; the live voice is still tuned. | 5 | — |
| START-mic-denied | At the macOS prompt choose Don't Allow. | The Voice item says what to do; after turning Mosh on in System Settings, Retry passes. | 5 | — |
| START-listen | Tuned Lead (with your key) and Clean Lead on your own voice, live in headphones and played back. | Fit to be every friend's default; updates `validation.listening` in both preset files. | 15 | — |
| START-latency | Built-in mic, wired headphones laid on the mic, a recording song open with Hear myself on: `~/Library/Mosh/work/latency-bench/echoprobe --out "External Headphones" --in "MacBook Pro Microphone" --tag tuned-lead` at buffer 64 and 128; again with the Lead's AutoTune bypassed. | Mic-to-ear delay with Tuned Lead is the bare path (39.6 ms at 64, 42.3 ms at 128, measured 2026-10-05) plus about 1.8 ms; the bypassed run matches the bare path. The chain's own 1.81 ms at look-ahead 0 is selftest-checked (TPL-001); this row is the acoustic total. | 15 | — |
| START-checklist | Finish or skip all three items; relaunch. Then File › Getting started. | The checklist stays away after it is finished or closed with ×, and comes back from the File menu and the Start button with what was done. | 5 | — |

### Workspace under the mouse (owner; friends feedback 2026-12-01)

*The packaged app on a Mac (the WKWebView build, not the dev server), a recording song open. `ui/e2e/v3-context.spec.ts`, `v3-keys-dock.spec.ts`, `v3-timeline.spec.ts`, `v3-drop.spec.ts`, `v3-master.spec.ts` and the DROP-TARGET / CLIP-XTRACK / PLG-REORDER-GUARD / MASTER-GESTURE selftest sections are software evidence only: they run in Chromium on the mock, or against the engine with no window. What WKWebView does with a real Finder drag, a focused control or a right-click, and what the master chain sounds like, are these rows.*

| id | Steps | Expect | ~min | last-passed |
| --- | --- | --- | --- | --- |
| WS-drop | Drag audio files from Finder: one onto Lead vocal's lane mid-song with Beat selected; one onto Ad-libs' header; one onto a MIDI or drum row; one onto the empty space under the tracks; one onto the inspector; three at once onto a lane; one while Settings is open. ⌘Z after each. | The row under the pointer lights up and the veil names it ("Add to Lead vocal" / "New audio track") before you let go. Lane: that track, where you dropped it. Header: that track, at the playhead. MIDI/drum row or empty space: a new audio track named after the file. Inspector: a new audio track at bar 1. Three files: the first on the lane, the other two on their own new tracks at the same start, and one ⌘Z removes all three. Over Settings: nothing lands and a plain line says to close the window first. Never the selected track. | 8 | — |
| WS-clip-track | Drag a vocal clip straight down onto another audio track; drag one diagonally; drag an audio clip onto a MIDI row; drag a MIDI clip onto an audio track. ⌘Z after each. | A ghost shows on the row it will land on and the clip's own copy dims. Straight down keeps its time exactly; diagonal moves track and time; one ⌘Z undoes either whole. The wrong kind of row shows no ghost, and letting go there moves nothing and says why. | 4 | — |
| WS-space | Click each of: "+ Audio track", a Mute button, the Grid menu, an AutoTune Key menu (pick a key first), a checkbox in the plugin browser, the Master row. Press Space after each, then Shift+Space. Then type a track name and a Moshi message with spaces in them. | Space starts and stops playback every time. No extra track appears, no menu opens, no checkbox flips, Mute does not toggle. Shift+Space plays on from where it stopped. Spaces type normally in the name and the message. A menu that is already open keeps Space until it closes. | 4 | — |
| WS-context | Right-click a clip, a track header, the empty arrangement, a plugin row's title bar, a plugin row's body, the mixer, the dock, the transport. Then right-click inside a text field. | "Reload" and "Inspect Element" appear nowhere outside a text field. Clip: the clip menu. Header or empty arrangement: Add audio track / Add MIDI track. Plugin title bar: Move up / Move down / Remove, greyed at the ends. Everywhere else: nothing. A text field keeps the system menu (cut, copy, paste). Each menu closes on Escape, on a click outside and after a pick, and stays inside the window at the right and bottom edges. | 4 | — |
| WS-master | With a beat playing, click the Master row under the tracks. "+ Add plugin" a compressor and an EQ; drag a dial; bypass; drag one above the other; right-click its title bar → Remove. ⌘Z after each. Then click a track. | No track row stays highlighted while Master is; the inspector shows Master levels and Master plugins and no Out, In, Sends, Re-Imagine or Preset. You hear each plugin on the whole mix as it loads; a dial drag is audible while you drag and is one ⌘Z; bypass and reorder change the sound; the fifth plugin is refused in plain words. Clicking a track brings the track inspector back. | 6 | — |

### Optional AI tools (owner; [docs/AI-TOOLS-OPTIONAL-BRIEF-2026-11-02.md](AI-TOOLS-OPTIONAL-BRIEF-2026-11-02.md))

*The packaged app, built with `scripts/fetch-uv.sh` so `Contents/Helpers/uv` is present. `ui/e2e/v3-ai-tools.spec.ts`, `tests/test_ai_tools_installer.cpp` (fake uv) and the native refusal selftest are software evidence only; none of these rows can be closed by them.*

| id | Steps | Expect | ~min | last-passed |
| --- | --- | --- | --- | --- |
| AITOOLS-fresh | A new macOS user account without the Command Line Tools: launch, record a take, open the Studio, click around (Files, the inspector, the dock). | No "install developer tools" dialog; no `python` process (`pgrep -fl python`); no "unavailable" error; no Re-Imagine, LoRA or Beatbox → beat buttons. | 10 | — |
| AITOOLS-install | Same user: Start page → Ready → **Add AI tools** → Install, then go record while it runs. | The steps tick through Python → Beatbox → beat → Transcription; disk use stays within the stated ~0.8 GB; Beatbox → beat appears in Files and turns a real beatbox take into a beat. Cut the Wi-Fi on a second try: the card says to check the internet and offers Try again. | 15 | — |
| AITOOLS-remove | Settings → AI tools → **Remove AI tools**. | The status reads Not installed; `~/Library/Mosh/python` and the `sketch` and `transcribe` venvs it made under `~/Library/Mosh/venvs` are gone (the disk space comes back); Beatbox → beat hides again. | 3 | — |
| AITOOLS-owner | Your own Mac after updating the installed app. | Settings reads "On (set up outside Mosh)" with no Install or Remove; Re-Imagine, LoRA Lab and Beatbox → beat all still show and work. | 5 | 2026-11-15 agent on the installed app: Settings "On (set up outside Mosh)", no Install/Remove; Beatbox → beat made a clip; a real SA3 Re-Imagine render reached ready. Sound not judged. `~/Library/Mosh/task-evidence/2026-11-15-owner-checks/` |

### Recording you can see and reach (owner; friends feedback 2026-12-01)

*The packaged app, wired headphones, a real mic, a recording song open. Software evidence only, none of which closes a row: `MoshTests "[loop-claim]"`, `"[input-pair]"`, `"[rec-wave]"`, `"[output-route]"`; the `--selftest` sections REC-KEEP-OWNER, REC-IN-PAIR, REC-WAVE and AUD-ROUTE, which run headless, where no input device exists and no take can roll; `ui/e2e/v3-record.spec.ts`, `v3-quick-record.spec.ts`, `v3-mix.spec.ts` and `v3-checklist-failures.spec.ts` on the mock. The one automated run that records real samples through these paths is `Mosh --v3-booth-smoke` on the BlackHole loopback (the owner sequence with no message-loop turn between arming the Lead and `loop_record`, a start with nothing armed, the Keep and Again restarts, the count-in refusal, non-zero `rec_wave` bins, the In menu on a pair, the output route). **The gate does not run that smoke**: `scripts/auto-loop/gate.sh` never opens an audio device (Catch2, three headless `--selftest` rounds, the offline `verify.py` and conformance renders, vitest; no `--*-smoke`), so a green gate says nothing about a rolling take. Run it by hand before a merge that touches these paths, on a machine with BlackHole and with no other Mosh recording. The speaker guard's row is START-speakers and the phone's is START-phone, above.*

| id | Steps | Expect | ~min | last-passed |
| --- | --- | --- | --- | --- |
| REC-live-wave | Press Record in the workspace with a 1-bar count-in and sing for 20 s; stop. Record again and press Keep mid-phrase, then Again mid-phrase. Record a take with the mic muted at the interface. Turn on Reduce motion in System Settings and record once more. | During the count-in the TopBar pill reads `COUNT IN`; from the downbeat it reads `REC 0:07 · Lead vocal · Takes` and counts. The Takes lane's header has a red edge and a `REC` dot, and no other lane does. A clip grows on that lane from where you came in, and its waveform follows your voice within a fraction of a second: loud words are tall, breaths are flat, a muted mic draws a flat line. Clips already on the lane keep their own colour. At Stop, Keep and Again the landed clip is already drawn (on Lead vocal after Keep) and does not flash empty; the pill and the dot go. With Reduce motion the dot holds still. No stutter in what you hear while it draws. | 6 | — |
| REC-quick-strip | Click "Quick record" in the TopBar. Record, sing, Keep, sing, Again, sing, Stop, Review, Play all, Stop. Press Keep during a count-in. Close the strip mid-take and open it again. Then open a song with no Takes lane (File › New, add one audio track) and open the strip. | A row of six large buttons (Record, Keep, Again, Review, Play all, Stop) sits directly above the Moshi bar; the workspace behind it stays as it was and the Booth never opens. Each button does what the phone's does, and the line above them says what happened. Buttons that cannot act now are greyed, all but Stop during the count-in. Closing the strip does not stop the take. On the song without a Takes lane every button is greyed and one button reads "Set up takes on <track>" (or "Add a vocal track"); Record never makes a track by itself. Buttons are big enough to hit without looking. | 6 | — |
| REC-in-pair | With two inputs available (built-in mic and an interface, or BlackHole): select Lead vocal and pick the other input in the inspector's In menu; record a pass. Pick an input that is unplugged or switched off. Open Settings › Audio and look at the same track's input. Try to change In while a take rolls. Pick "No Input". | The In menu on Lead vocal and on Lead vocal · Takes always show the same choice, and a caption under it reads "Records to Lead vocal · Takes". The next pass is recorded from the input you picked (tap each mic to tell). An input that cannot be used right now shows "Saved, not active yet: <why>" in the inspector and in Settings; plug it in or switch it on and the next Record from the quick strip or the phone uses it (the hint going away without a new pick is not promised: write down what it did). Changing In mid-take is refused in plain words and the take carries on. No Input clears both lanes. Hear myself stays as it was across every change. | 6 | — |

### V3 default-shell acceptance (owner; the last row of the V3 parity gate)

*Row §5 of [docs/V3-PARITY-BRIEF-2026-09-17.md](V3-PARITY-BRIEF-2026-09-17.md). One real session on
the built Release with the V3 shell selected, on the owner's Mac. Feel, audibility and latency are
the owner's call; no gate above can close these. Record the pass inline and put the session's
evidence (screenshots, the exported mixdown, notes) in
`~/Library/Mosh/task-evidence/<YYYY-MM-DD>-v3-acceptance/`; the flip PR cites that directory.*

| id | Steps | Expect | ~min | last-passed |
| --- | --- | --- | --- | --- |
| V3-beat | `+ Drum beat`, then ask the dock for a lofi sketch. | Both land audible drum tracks; one ⌘Z each reverts them whole. | 3 | 2026-09-20 owner ear: kit audible (harness 7/7); open: one live-model dock ask |
| V3-vocal | Arm a track, count-in 1 bar, record two takes in the Booth, pick one, Keep. | Takes land where sung, the count-in is audible but excluded, Keep flattens, ⌘Z restores. | 5 | 2026-09-20 owner ear: takes audible, count-in excluded (smoke 59/59); open: real-mic monitoring feel/latency |
| V3-mix | Level/pan/mute/solo, insert 4OSC + a preset, + Bus and a send, zoom and drag a clip. | Every edit audible and one ⌘Z each; nothing feels laggy at 44.1 kHz / 512. | 5 | 2026-09-20 owner ear: edits audible (harness 23/23); open: feel at the desk |
| V3-file | Save, close, reopen, export a mixdown; import a `.mid` from the Browser. | Reopen is identical; the export plays; the MIDI lands as one clip. | 3 | 2026-09-20 owner ear: export plays (harness 9/9) |
| V3-mp | Two Macs: Invite from A, join from B, claim a track on B, edit on A. | Lock badge and edits appear on both within ~1 s; Leave clears. | 5 | — (harness 1/1 two processes, one Mac); open: second physical Mac |
| V3-feel | Ten minutes of ordinary use in each colorway. | Nothing you would not ship as the first thing a new user sees. | 10 | — (harness 2/2, 32 PNGs, 4 viewed); open: ten minutes per colorway |

**Automated half (2026-09-19).** `python3 scripts/v3-acceptance/run.py` runs, on this Mac
against the real engine, every part of the six rows a machine can honestly close, and writes
the evidence directory above (`REPORT.md`, `rows.json`, the renders, the takes, the
screenshots). It exits 0 only when every row it ran passed; every check is one that would
read differently if the feature were absent. What it proves, and what it leaves to the
owner, row by row:

| id | automated (the harness, real engine) | owner still owes (minutes with the artifacts) |
| --- | --- | --- |
| V3-beat | `add_drum_pattern` with no target lands a kit + one-bar pattern as one clip; the offline render has ≥ 6 drum onsets; one undo removes the track. The dock's lofi ask runs against the mock loop in `ui/e2e/v3-beat.spec.ts`. | Does the kit sound like a kit; one real ask to the dock with a live model. |
| V3-vocal | `Mosh --v3-vocal-smoke` on the BlackHole loopback: the 1-bar count-in rolls (phase `count_in`) and is EXCLUDED from the take (the take starts at the entry point and its first sound is the guide played after it); two passes land as non-silent WAVs (the Again pass within the calibrated 2 ms; the count-in pass up to one device block early — a measured Tracktion placement quirk, reported as `take1OffsetMs`); Again rejects/mutes and restarts capture; Keep moves the pass to LEAD audible; undo reverses the keep. Copies of both takes are in the evidence dir. Then `Mosh --v3-booth-smoke` walks the Booth's OWN button path (Add a Vocal track on a Lead with no input, Hear myself: Off, Put Me In from bar 1 with no navigate) and ends takes with the Stop pad, the TopBar stop, Shift+Space and Space; after each it reads `snapshot.loop` (what the Booth renders, never `loop_state`, which adopts unstamped clips) and asserts the take registered as a Part, idle, `lastId` on it, the older unkept pass muted, and that Keep acts on it. Then (2026-09-24) `export_audio`, `export_stems`, the bounce and (2026-09-26) `export_clip_consolidated` mid-take, a loop toggle mid-take (both a real range and the empty range that used to hang on Tracktion's modal "Recording" alert, time-boxed so a hang reads FAIL), and a Hear-myself toggle mid-take are each asserted: the first five now finalize the in-flight pass as a real Part before doing what they do (previously they bypassed the finalize and left the take unstamped); Hear-myself instead defers the mode change (`applied:false, deferred:true`) so the take survives, and applies it once the take ends. After the export case the smoke disarms Takes by hand and starts again: since 2026-12-02 that start does NOT fail (every loop start claims and arms the Takes lane), so the smoke asserts it rolls with a new pass in flight, and that the next TopBar Record/Stop take is not stamped as the old pass. The earlier guarantee from PR #730 round 3 (a `loop_keep` / `loop_again` whose restart cannot roll names no stale `currentId` when a pass existed earlier) is now carried for `loop_record` by the "locked claim" case right after it: a peer's lock on the Takes lane refuses the claim (the one live way to make a start fail with an input present), and the result names no pass while `lastId` still names the earlier one. That case was written on 2026-12-02 and has not been run on hardware yet; the `loop_keep` / `loop_again` half of the old guarantee is not exercised live any more (it would move a pass and disturb the rest of the run). The headless REC-KEEP-OWNER run covers a start that does not roll only with no earlier capture. Last, the Stop pad (`loop_stop`) ends a take the TopBar started: the transport stops, the take lands non-silent on Takes, and the receipt reads "Stopped". Added 2026-09-23 after the installed app's Booth listed no Parts under an audible take; extended 2026-09-24 for the remaining bypasses and the Hear-myself hazard, and 2026-09-26 for `export_clip_consolidated`. Extended 2026-12-02 (friends feedback): the owner's failing sequence (arm the Lead by hand, `set_track_input`, `loop_record` with no message-loop turn or snapshot read in between, then Keep and Again, each of which must leave the transport recording on the Takes lane with `data.recordTarget` naming it), a start with nothing armed, Keep and Again refused during the count-in with the transport untouched, `rec_wave` frames with non-zero bins for the rolling take and one `ended`, the In menu on a Lead/Takes pair on a live input, and the output route read for the open device. The gate does not run this smoke. | Sing into a real mic: audibility, monitoring feel, latency at the desk. |
| V3-chords | `Mosh --chords-stress` on the BlackHole loopback with every track metered, the 30 Hz telemetry live and the transport rolling: the exact `+ Chords` batch, `create_track`, a 4OSC insert, a `load_preset` and an `add_send` on a persistent bus, each followed by undo, looped (20 iterations by default). The regression smoke for the 2026-09-23 heap corruption (an undo removed a metered track or send; the next graph rebuild wrote into a freed meter client) and its master-bus and send-meter siblings. Detection power needs the `macos-arm64-asan` build passed as `--bin`: `run.py` now checks (`otool -L`) whether `--bin` actually links ASan and reports the row BLOCKED "smoke only" rather than PASS when it does not, since a Release run only shows it did not crash. The deterministic headless half is `--selftest`'s METER-UAF and METER-UAF-send checks. | Nothing: this row is a crash regression, not a musical one. |
| V3-mix | level, pan, mute, solo, a 4OSC preset, a send to a reverb bus and a clip move each change the rendered audio in the direction the edit implies, and one undo each returns the render to the baseline; `snapshot()` cost and an upper bound on per-command latency are measured. Zoom is `ui/e2e/v3-timeline.spec.ts`. | Whether it feels immediate at 44.1 kHz / 512. |
| V3-file | `save_as` → `new_project` → `open_project` reproduces the project projection (names, clips, plugins, mixer); the exported mixdown is non-silent and the project's length; a generated `.mid` imports as one clip with four notes; undo removes it. | Play the export somewhere else. |
| V3-mp | two real Mosh processes on this Mac over the local relay (`scripts/playtest/mp-two-window-dry-run.sh`): create/join, claim→commit, bus, group, late-join bootstrap, a multi-second take byte-identical on the peer; `--cloud` adds the cloud-relay smoke. The lock badge on V3 chrome is `ui/e2e/v3-multiplayer.spec.ts` against the mock peer. | A second physical Mac; whether ~1 s feels live. |
| V3-feel | the whole V3 Playwright suite plus `ui/e2e/v3-acceptance-screens.spec.ts`: eight surfaces × four colorways screenshotted, accents proven distinct by pixel readback. | Flip the 32 PNGs; ten minutes of ordinary use per colorway if one looks wrong. |

The harness closes the *engine* and *UI-on-mock* halves. The `last-passed` column stays the
owner's: it is dated when the owner has done the right-hand column with the harness's
artifacts, which is a listening session of minutes, not the original hour.

## Collaborator video — two machines (hardware-gated)

The WebRTC + signaling layer is built and unit-tested (`ui/src/webrtc/*.test.ts`,
`relay/run-mp-selftest.sh`); the macOS 12+ camera permission delegate
(`src/webview/WebViewCameraPermission.mm`) unblocks `getUserMedia` in the packaged app.
This is the operator procedure to prove peer video on real hardware.

1. **Build/deploy** Mosh on both Macs: `./run-mosh.sh deploy` (or copy `/Applications/Mosh.app`).
2. **Relay** — pick one:
   - *Cloud (default, zero-config):* nothing to do; the Supabase relay is baked in.
   - *Local:* on Mac A run `PORT=8771 python3 relay/server.py`; on **both** Macs
     `export MOSH_RELAY_URL=http://<MacA-LAN-IP>:8771` before launching.
3. **Session** — host creates a session (gets a room code); guest joins with that code.
   Confirm each Mac shows the other in the presence cluster.
4. **Camera** — on each Mac, accept the macOS camera prompt (first time), then click the
   camera toggle. Expect: each sees the other's live tile in the Session rail; toggling
   off removes the remote tile and the camera light goes out.
5. **Same-Mac smoke (optional)** — two Mosh instances on one Mac (sharing the one camera)
   partially checks signaling + tiles without a second machine.
6. **Troubleshooting** — no remote video:
   - System Settings → Privacy & Security → Camera → ensure Mosh is enabled.
   - Relay reachability: `curl <MOSH_RELAY_URL>` from both Macs.
   - The Console log line `[webview] camera permission delegate installed` confirms the
     delegate attached (absent → it didn't find the WKWebView; camera will fail).
   - Same-LAN works with STUN only; cross-NAT may need a TURN server (out of scope).
