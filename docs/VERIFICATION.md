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
| PHONE-look | On the installed/packaged app, on a real phone (not a browser fixture): pair, look at the pad before and during a take, open the Recordings menu, tap the Go to bar and Lead-in fields, rotate once. Indoors and in daylight if you can, and once with the screen brightness turned down. | The pad is the dark V3 look edge to edge: no paper, no white bars, a dark status area; nothing sits under the notch or the home indicator; focusing a field does not zoom the page; every tile label is readable at arm's length; greyed tiles are still visible as tiles, at low brightness too; the Recordings menu, its arrow and picker, and the number fields are drawn dark with light text (`color-scheme: dark`), with no white native control; while recording the banner and the Put Me In tile are unmistakably red. Note whether the pad fits the screen or scrolls (Safari's toolbars decide which layout it gets). `ui/src/phonepad/tests/visual.spec.ts` is Chrome-at-375px software evidence only. | 3 | — |
| PHONE-recover | Background/foreground the phone page; drop Wi-Fi and reconnect; from the Booth's Phone modal, press Stop. | Background/foreground survives without a new scan; Wi-Fi drop/reconnect resumes polling; Stop in the modal ends the pairing and the pad falls back to a PAIR PHONE state — reloading the page then requires a fresh scan. | 3 | — |

### First launch: recording template and checklist (owner; [docs/LAUNCH-PAGE-BRIEF-2026-10-30.md](LAUNCH-PAGE-BRIEF-2026-10-30.md))

*The packaged app on a Mac, with headphones and a real mic. Since 2026-11-16 Mosh opens into the workspace with the recording template and a first-run checklist; nothing routes into the Booth. `ui/e2e/v3-checklist*.spec.ts`, `ui/e2e/v3-beat-suggest.spec.ts` and the TPL-001 / START-FLOW / START-RELAUNCH / START-PHONE / BEAT-KEY selftest sections are software evidence only; none of these rows can be closed by them. For the beat's key in particular: `MoshTests "[key]"` and BEAT-KEY listen to synthesised chords, and the e2e runs on a mock that reads the key off the file name, so **how often the key is right on a real beat has never been measured** (START-key).*

| id | Steps | Expect | ~min | last-passed |
| --- | --- | --- | --- | --- |
| START-fresh | A new macOS user account, the packaged app: open it. | Gatekeeper opens it; the mic prompt appears before the song is created, not during it; the workspace shows Beat, Lead vocal, Lead vocal · Takes and Ad-libs with the Getting started checklist over it; the Booth never appears. | 10 | — |
| START-first-take | From launch: drop a beat, confirm the tempo, Voice › Sounds right, press Record in the workspace, rap, stop. Time it. | First take in under 90 s (it lands on Lead vocal · Takes, the armed lane under Lead vocal); you hear yourself tuned while recording; Ad-libs records nothing. | 5 | open: (on the earlier Start page flow, where the beat track was named Backing) 2026-11-15 agent ran the flow with the drum beat and no voice. First Keep at 63 s, the arrangement never showed first, the splat laughed. Still needs a sung take and an imported beat. `~/Library/Mosh/task-evidence/2026-11-15-owner-checks/` |
| START-beat | Three of your real beats (an MP3, a WAV, one with a long intro), dropped on the checklist panel with the Beat item open. Amended 2026-12-02: the Beat item now proposes the key as well. Amended 2026-12-14: only a drop on the checklist panel is the Beat item's (a drop elsewhere lands where it is dropped), the tempo and key are read across the whole track rather than its opening, and a tempo within a hair of a whole number is shown as that whole number. | Each lands on Beat at bar 1 and the card reads "Suggested: 88 BPM, F minor." (no pop-up: the open Beat item takes the drop; no window-wide veil while dragging, only the card lights). The tempo is right or fixed with one ÷2/×2 tap; the click lines up in the preview. The key is the one you would play the beat in, or its relative (A♭ major for F minor: the same notes); a drums-only beat reads "Couldn't hear a key" and starts on No key. The button names what it writes ("Use 88 BPM, F minor"; "Use 88 BPM" with No key), and after it the transport shows that tempo, the Beat item's menus show that key, and the Voice item reads "Tuned to F minor, from your beat." (it has no key picker of its own). If the "Suggested / Not sure" wording is wrong for your beats, note it: `BPM_SURE` predates the PR #816 detector, and `KEY_SURE` (0.6, margin 0.05) is a guess nobody has checked against a real beat. | 10 | open: (on the earlier Start page flow, where the beat track was named Backing) 2026-11-15 agent, 10 real beats: all land on Backing at bar 1. The old detector was off by a non-octave ratio on 6/10. After the band-wise fix, 7/10 agree with an independent estimate, slayr is within its resolution (139.5 vs 136), and line1/line2 agree with each other (92). Frank Ocean "if i" is disputed (103.5 vs ~150): needs your ear, and so does the click. `~/Library/Mosh/task-evidence/2026-11-15-owner-checks/` |
| START-key | Put ten or more of your real beats whose keys you know in one folder (some trap or drill with an 808, one sample-based, one drums-only), with a `keys.csv` beside them: `file name, key` per line (`night drive.mp3, F minor`; `none` for drums-only). Run `python3 scripts/verify-hardware/key_bakeoff.py <folder>`; it copies each beat into a throwaway session, reads it with `detect_clip_analysis` and deletes the session. Then drop three of them into the app and compare. | The script prints correct / relative / wrong / none per beat and a total; write the total here, and which beats were wrong. There is no pass bar yet, because this has never been run on real music: the estimator (`src/audio/KeyEstimate.h`) is tested on synthesised progressions only. "Relative" is usable (the tuner corrects to the same notes). Expected misses, by design: a modal beat lands one note off; an 808 alone reports its own note; one bare sine (a tom, a clean sub with nothing over it) gives no key; a loud kick that rings at one pitch can tip major against minor; a sample pitched about a quarter-tone off reads as either neighbour. Since 2026-12-14 the whole track is heard in windows (the first 45 s only before), and on the 300-file reference corpus the exact-key rate did not change (109 → 107 of 300; `~/Library/Mosh/task-evidence/2026-12-14-round2/key-bpm/`): that is a public dataset, not your beats. The app proposes the same key the script printed for the same file. If most beats are wrong or none, the pop-up should stop proposing a key until the estimator is fixed: say so. | 20 | — |
| START-beat-drop | The packaged app, the checklist closed with ×, a new recording song (nothing on it), Tuned Lead on Lead vocal. **(a)** Drop a beat from Finder on the Beat lane; press the "Use …" button; ⌘Z, then ⌘Z again. **(b)** New song; drop the beat on the empty space under the tracks; leave with Keep current (again with Esc, with × and with a click outside). **(c)** New song; bring the beat in with the Browser's Import button; again by dragging a row out of the Browser. **(d)** New song; drop it on Lead vocal's lane. **(e)** After any of these, drop a second beat and a vocal file, one of them on the Beat lane if it is still empty. **(f)** Open the checklist's Beat item and drop a beat on the checklist panel; again with the Browser's Import, and by dragging a Browser row to any lane; then, still on the Beat item, drop a beat from Finder on the Beat lane at bar 3, and a vocal on the Ad-libs lane. **(k)** New song; record a short take first, then drop the beat on the empty space. **(l)** New song; drag in a kick or snare one-shot first, then the beat. **(m)** Drop a beat and a picture (or any non-audio file) together. **(g)** Drop a four-minute MP3 and, while it says "Listening to your beat…", move the playhead and press Space. **(h)** Start a take, then drop a beat. **(i)** Freeze Lead vocal, new beat on an empty Beat track, press "Use …". **(j)** In the Beat item press "Hear it with the click", then "Use …", then ⌘Z twice. | (a) A window titled "Your beat" comes up once, over the workspace, with the file's name; it reads "Listening to your beat…" and then "Suggested: 140 BPM, F minor." (or each unsure half in its own words). Nothing in the song has changed yet: the transport tempo is the old one. The primary button says exactly what it will write. After it: the transport shows the new tempo, the beat is not stretched or moved, the AutoTune Key and Scale on Lead vocal and Lead vocal · Takes are that key, and the checklist's Beat item is ticked. One ⌘Z puts the tempo and both tuners back together; the song's key (what Tuned Lead starts on) stays, since it is a preference and not an edit. The second ⌘Z removes the beat. (b) The beat is on a new track named after the file and the window still comes up. Keep current, Esc, × and the click outside all close it with nothing changed and nothing added to Edit › Undo. (c) Both ways ask, like a drop. (d) The beat lands on Lead vocal and the window adds "The beat is on Lead vocal, which is tuned — drag it to its own track". (e) No window: only the song's first beat asks, and a song is asked once (also on the empty Beat lane). (f) No window, any way: a drop on the panel, the Import button and a dragged Browser row land on the Beat track at bar 1 and the Beat item shows the same form inline, with no window-wide veil while dragging over the panel. The Finder drop on the Beat lane stays at bar 3, where it was let go, and the Beat item reads it inline as the beat; the vocal on Ad-libs lands there and is not taken as the beat. (k) The window comes up for the beat: a take is not a beat. (l) Nothing for the one-shot (under 2 s); the window comes up for the beat. (m) The window comes up for the beat, and the red bar still names the skipped file after "Suggested: …" has appeared. (g) The app does not hitch while it listens (native reads the file on a worker; about 0.2 s was measured for four minutes, so the listening line may only flash) and Space still plays. (h) No window while a take rolls. (i) The window says Lead vocal is frozen and its tuning keeps its key; the tempo and the Takes lane still change. (j) Here the tempo was already set by the preview as its own step, so the first ⌘Z takes back only the tuner's key and the second the tempo. All of this is exercised on the mock in Chromium (`ui/e2e/v3-beat-suggest.spec.ts`) and against the engine with no window (BEAT-KEY); a real Finder drag into WKWebView, and whether the suggested tempo and key are right by ear, are this row and START-key. | 12 | — |
| START-hear-scale | Headphones on. The packaged app, a new recording song, a real beat whose key you know dropped on the Beat lane (the pop-up comes up). **(a)** With the transport stopped press "▶ Hear the scale"; listen to the end. **(b)** Press it again and, while it plays, change Key to the wrong key, then back. **(c)** Press it, then Keep current. **(d)** Open the checklist's Beat item, press "Hear it with the click", then "▶ Hear the scale". **(e)** Edit › Undo afterwards. | (a) The beat starts from its start and, from the next bar, eight notes of the chosen scale play, one per beat, from the tonic up to the octave, in time with the beat and in tune with it when the key is right; the beat stops when the scale ends and the button reads "▶ Hear the scale" again. (b) The wrong key sounds wrong against the beat and the right one fits: the scale restarts on each change. (c) The scale and the beat stop at once. (d) The scale plays over the looping beat and click; the loop keeps playing after the scale. (e) Nothing to undo from any of this. Software evidence only: `MoshTests "[scalepreview]"` (note timing to ±1 frame across block sizes, latency offset), the selftest's "Hear the scale" section (headless: schedule, no undo point, no log line), `ui/src/v3/scalePreview.test.ts` and the two e2e specs on the mock, which has no audio. Whether it sounds in time, in tune and at a sensible level is this row. | 5 | — |
