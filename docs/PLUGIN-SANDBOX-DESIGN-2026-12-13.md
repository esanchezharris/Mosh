# Out-of-process plug-in hosting: design and first slice (2026-12-13)

> Status, 2026-12-14: **S1 implemented** on this branch (VST3 effects in a helper process,
> behind the `pluginHosting` setting, default `inProcess`); the S1 row of §11 lists what it
> covers and what stays the owner's (SANDBOX-1, SANDBOX-2). S1 deviations from this text:
> the selftest fixture is an in-binary `SandboxFixtureInstance` served by the helper (the
> `MoshTestTonePlugin` bundle has no parameters and is not built by the gate);
> `set_plugin_hosting {mode}` is the machine-wide setting (S2's per-plug-in override can
> extend it with `trackId`/`index`); the root snapshot also carries `pluginHosting`.
>
> Original status: **design + measured prototype, nothing in Mosh changed.** Written after the
> 2026-12-13 God Particle stall. It supersedes the IPC sketch in the two FIT-008 specs
> (`docs/superpowers/specs/2026-07-10-fit-008-…` and `2026-07-17-fit-008-…`) and keeps
> their findings about the teardown crash class and the reload path. No merge without the
> owner's word; the subsystem is `src/plugins/hosting/**`, which is human-reviewed.

## TL;DR

- **Where it plugs in:** Tracktion already has a replaceable factory,
  `te::PluginManager::createPluginInstance` (`tracktion_PluginManager.h:107`), which every
  synchronous `ExternalPlugin` instance creation goes through
  (`tracktion_ExternalPlugin.cpp:1824`). Mosh sets it to return a
  **`SandboxedPluginInstance`**: a `juce::AudioPluginInstance` whose `processBlock`,
  parameters, state and editor are forwarded to a helper process. `te::ExternalPlugin` stays
  `ExternalPlugin` (still `type="vst"` in the saved Edit). So MoshOps commands, the snapshot,
  undo, SafeMode, track presets and the 18 `ExternalPlugin` casts in `src/` keep working
  unchanged. This replaces FIT-008's "new `te::Plugin` type" idea, which would have changed
  the project format and every one of those call sites.
- **Audio path:** each block is copied into shared memory. The helper is woken with
  `os_sync_wait_on_address` (the macOS futex: 14.4 and later, shared between processes) and
  the host waits for the result, but never past a deadline. **No latency is added.** A late,
  crashed or hung helper costs that block: it is passed through dry, and the audio thread
  keeps running.
- **Measured on the plug-in from the incident** (Cradle *The God Particle* VST3, 48 kHz,
  M1 Max, under the machine's normal load from other sessions): handing a block to the
  helper and getting it back costs **12–21 µs per block at the median (p50), 66–85 µs at
  p99, and at most 165 µs**. At 256 samples the median is **about 0.3 % of the 5.3 ms block
  period**. Over ~20,600 blocks in five runs, no block missed its deadline. Total CPU across both
  processes stayed within about 2 percentage points of one core of in-process hosting. The
  helper's output is **bit-identical** to in-process hosting (null test: difference 0). The
  bench's helper process (a small console tool, not the Mosh binary) adds **~2 MB** of
  memory over the plug-in itself and takes **170–215 ms** to start with the plug-in loaded,
  on a warm file cache. Full tables are in §8.
- **Measured recovery:** after an injected crash (SIGSEGV in `processBlock`), the first
  block passed dry came within one period, the helper was reaped within 4 ms, and **audio
  came back through a new helper with the plug-in state restored in 178–213 ms**. After an
  injected hang (a deadlock in `processBlock`): first dry block within one period, SIGKILL
  at the 300 ms stall limit, and **audio back in ~510 ms**. Once state was restored the right
  way (§5), the restored helper's output was **bit-identical** to an uninterrupted
  in-process instance. The driver thread, standing in for Mosh's audio callback, never
  missed a period.
- **Recommended first slice (S1):** sandbox **VST3 effects** only, behind a setting that is
  off by default. Effects only: no instruments or MIDI, and no editor yet; the generic editor
  stays. Supervise the helper, show a visible "plug-in stopped" state, and restart it
  automatically. §11 gives the slices; S1 is about one PR of new code plus a small
  `MoshEngine` hook.

## 0. Why

On 2026-12-13 the owner loaded *The God Particle* on the master chain, changed EQ Bypass,
Character and Limiter Input Gain, and removed it. After that the audio engine stalled:
it buzzed, the playhead stuck, `play`/`stop` still logged `ok` in `mosh-log.jsonl`
(seq 986–1024), and he had to quit. No crash report was written. The main session is fixing
that stall and adding an audio-stall watchdog report. This document is the structural
protection the owner agreed to: a third-party plug-in that hangs, crashes, or corrupts memory
on load, while processing, or on teardown can take down only its own helper process.

The crash classes it has to contain are already written down:

- **teardown races**: a plug-in's own thread or timer outlives the instance (SIR
  *StandardCLIP*'s `QueueControlThread`, AUSampler's `CAEventReceiver`; FIT-008 2026-07-17
  §2). No `try`/`catch` can stop a SIGSEGV from a dangling pointer.
- **hangs**: a deadlock or a licence/network wait inside `processBlock`, the editor or
  `setStateInformation`. Today the audio thread or message thread just waits.
- **reload-from-saved-state**: an Edit with a hostile plug-in already on a track recreates it
  through `PluginManager::createExistingPlugin` and never consults the blocklist (FIT-008
  2026-07-17 §3). The factory hook covers this path too, because it is the same
  `startPluginInstanceCreation` → `createPluginInstance` call.

## 1. What exists today (code anchors, checked against `caf3a916`)

| Concern | Today | Anchor |
|---|---|---|
| Load | `load_plugin` / `load_master_plugin`: `eng.saveIfDirty()` (A2), then `getPluginCache().createNewPlugin (ExternalPlugin::xmlTypeName, desc)` creates the instance **in-process on the message thread** | `MoshOps.Plugins.cpp:825`, `:1287` |
| Process | `ExternalPlugin::applyToBuffer` → `pi->processBlock` on a Tracktion graph thread (CoreAudio thread or pool worker; pool size = `getNumberOfCPUsToUseForAudio()`) | `tracktion_ExternalPlugin.cpp:1328`, `MoshEngine.cpp:139` |
| Params | `set_plugin_param` → `SetPluginParamValueAction` → `AutomatableParameter` → `juce::AudioProcessorParameter::setValue` | `MoshOps.Plugins.cpp:1136` |
| State | `flushPluginStateToValueTree` → `pi->getStateInformation` (base64 in the Edit; Mosh's patch 0006 keeps it out of undo); restore → `setStateInformation` | `tracktion_ExternalPlugin.cpp:1000`, `:1061` |
| Editor | `PluginHost::openEditor` puts `createEditorIfNeeded()` (or `GenericAudioProcessorEditor`) in a native `DocumentWindow`; `EditorParameterMirror` turns editor changes into MoshOps calls | `PluginHost.cpp:740`, `:107` |
| Remove | `remove_plugin` → `closeEditor`, `deleteFromParent`, `AsyncPluginDeleter` frees the instance **in-process** | `MoshOps.Plugins.cpp:920`, `tracktion_ExternalPlugin.cpp:1865` |
| Crash on open | SafeMode scrubs every `type="vst"` node before load | `src/state/SafeMode.h` |
| Scan | VST3 out of process (Tracktion scan child, bounded VST3 worker). AU cataloguing runs in-process on a background thread with a dead-man's pedal, so an AU hang still needs a forced restart | `PluginHost.cpp:426`, `MoshOps.Plugins.cpp:1547`, `Vst3ScanWorker.cpp` |

Other users of the `juce::AudioPluginInstance` API that the proxy must serve:
`sidechain::disableUnroutedInputs` (bus layouts, `SidechainBuses.h:38`), `load_preset` and
`LoadPresetStateAction` (state get/set, `MoshOps.Plugins.cpp:2175`, `:2373`),
`addExternalPluginMetadata` (`isNonRealtime`, `MoshOpsInternal.h:402`), and
`LiveInstrumentSmoke.cpp:266`.

## 2. The seam: a proxy instance under `ExternalPlugin`

```
Mosh process                                             helper process (one per instance in S1)
──────────────────────────────────────────────           ─────────────────────────────────────────
te::ExternalPlugin  (unchanged; type="vst")               Mosh --mosh-plugin-host <shm> (S1)
  └─ LoadedInstance                                         ├─ real juce::AudioPluginInstance
       └─ SandboxedPluginInstance : AudioPluginInstance     ├─ audio thread (RT): wait → processBlock → signal
            processBlock ──► shm block + os_sync wake ──►   ├─ control thread: state, params, layout, quit
            params/state/layout ──► control channel ──►     ├─ message thread: plug-in timers, native editor window
            ◄── param gestures / "changed" / latency ◄──    └─ watches the host pid; exits when it is gone
SandboxSupervisor (non-RT): spawn, watch, kill, restart, restore
```

`MoshEngine` sets `engine.getPluginManager().createPluginInstance` once, at engine
construction, before the persisted Edit loads (the same place `registerMoshPluginTypes`
runs, `MoshPluginTypes.h`). The new function:

1. decides by policy (§8.3) whether this `PluginDescription` is sandboxed; if not, it calls
   the stock `pluginFormatManager.createPluginInstance`, so behaviour is exactly as today;
2. otherwise spawns a helper, waits (bounded, 20 s) for it to load the plug-in and publish
   its parameter list, bus layout, latency and name, and returns the proxy;
3. the proxy returns the plug-in's **real `PluginDescription`** from
   `getPluginDescription` / `fillInPluginDescription`, captured in the helper. This matters
   because `ExternalPlugin::initialise` overwrites its `desc` with it
   (`tracktion_ExternalPlugin.cpp:1168`). From `desc` come `isSynth()`, `isVST3()`/`isAU()`,
   `takesAudioInput`, the saved `filename`/`uid` (`:1009`), and Mosh's `catalogId`
   (`MoshOpsInternal.h:416`). A proxy that altered any field would change behaviour and the
   saved project;
4. on a load failure or timeout it returns `nullptr` with `loadError` set. `ExternalPlugin`
   then stays loaded without an instance, which is the "plug-in failed to load" state
   Tracktion already has and Mosh already reports (`pluginInstanceLoaded:false`). A plug-in
   that crashes or hangs **while loading** now costs a 20 s wait and an error, not Mosh.

**Why not a new `te::Plugin` type** (FIT-008 2026-07-10 §3 proposed `moshSandboxHost`):
it would write a different `type` into saved Edits. Then SafeMode, track presets, the reload
path, and the 23 code sites in 8 files that use `dynamic_cast<te::ExternalPlugin*>` (18) or
`ExternalPlugin::xmlTypeName` (5) would all need a second branch. A project saved with it would also be unreadable by a build without
it. The proxy keeps the file format identical, and it makes the choice **per instance and
reversible**: the same `<PLUGIN type="vst">` node opens sandboxed or in-process depending
only on policy.

**One gap in the hook:** descriptions for which
`format->requiresUnblockedMessageThreadDuringCreation()` is true (some AUv3) take
`pluginFormatManager.createPluginInstanceAsync` directly
(`tracktion_ExternalPlugin.cpp:1795`) and bypass `createPluginInstance`. VST3 never takes
that branch. Covering it needs a ~10-line Tracktion patch (`patches/0010-…`) that routes the
async branch through a hook too. That belongs to the AU slice (S4), not S1.

## 3. Process model

- **The helper binary.** S1 relaunches the Mosh executable with `--mosh-plugin-host <shm>`
  and dispatches on it in `MoshApplication::initialise`, the way `--mosh-vst3-scan-worker`
  does (`Main.cpp:110`), but **before** `telemetry::installCrashHandler()` (`Main.cpp:91`).
  That handler installs SIGSEGV/SIGABRT handlers that are not signal-safe
  (`backtrace_symbols`, file writes; `CrashHandler.cpp:154`) and counts an app launch with a
  heartbeat thread (`:187`). In a helper, a plug-in crash inside that handler could look like
  a hang, and every spawn would count as a launch for opted-in users. The helper keeps the
  default crash behaviour, so macOS writes the report, and it sends no telemetry. Then there is no new nested Mach-O to sign:
  the helper inherits the release entitlements, including the one a plug-in host needs,
  `com.apple.security.cs.disable-library-validation` (`scripts/release/entitlements.plist`).
  The cost is that the full Mosh binary (35 MB, links WebKit) has to start: about 100 ms
  before its first message loop, measured ad hoc (§8.1), not by the bench. A small dedicated `Contents/Helpers/MoshPluginHost`
  is the fallback if S1 finds the Mosh binary's baseline footprint in the helper is large.
  It would need nested-code signing (SIGNING_RUNBOOK says the bundle has none today).
- **One helper per plug-in instance** in S1. Its crash scope is exactly one device, and the
  measured cost is small: the helper's footprint is ~2 MB above the plug-in's own (§8.1),
  because system frameworks are shared pages. Grouping (one helper per vendor, or all
  sandboxed plug-ins in one, as Bitwig and Reaper offer) saves spawn time and a context
  switch per hop, but widens the blast radius. It is S5 and needs measuring first.
- **The helper's app type.** It must call `Process::setDockIconVisible (false)` (accessory
  activation policy), so it never shows a second Mosh icon, but can still own key windows
  for the editor.
- **No orphans.** The helper watches its parent with `kqueue` `EVFILT_PROC`/`NOTE_EXIT` and
  `_exit`s when the parent goes away, so a Mosh crash never leaves helpers holding plug-ins
  and CPU. The supervisor also SIGKILLs all of its helpers on quit, which fits the
  owner-machine rule that stray Mosh processes are not left behind.
- **TCC:** the helper's responsible process is Mosh, so a plug-in that asks for the
  microphone is attributed to Mosh's existing grant. Re-signing is not involved, because it
  is the same signed binary (see memory note: ad-hoc re-sign kills mic TCC).
- **macOS floor:** `os_sync_wait_on_address(…, SHARED)` needs macOS 14.4. Mosh's deployment
  target is 11.0. Below 14.4 the policy forces in-process hosting. There is no public
  cross-process timed wait on older systems: no `sem_timedwait` on macOS, and Mach
  semaphores need a port handed over. The owner and his friends are on 26.x.

## 4. Data plane (the audio thread)

Per block, on whichever Tracktion thread runs the plug-in:

1. copy the input channels (and MIDI, from S2) into the helper's shared segment;
2. `hostSeq++`, `os_sync_wake_by_address_any(hostSeq)`;
3. wait for `helperSeq == hostSeq`, first spinning for up to *spin* µs and then with
   `os_sync_wait_on_address_with_deadline`;
4. on success copy the output back. On a miss, leave the dry input in the buffer (effects)
   or silence (instruments), set `late`, and remember the outstanding sequence. Later blocks
   only check whether the helper has caught up before they send again, so a late helper
   is never sent two blocks at once.

No allocation, no lock of its own, no message-thread call. Two syscalls (the wake, and the wait if the
result is not already there) plus two `memcpy`s of `channels × blockSize` floats. This is
the prototype's `processRemote` (`tools/plugin-sandbox-bench/main.cpp`).

- **Deadline.** The host never waits past a fixed fraction of the block period (proposed:
  50 %, a setting). The bench waited up to a full period and never needed it (§8.1). A miss
  costs one dry block, never an xrun of the whole graph. That is the property the
  2026-12-13 stall lacked.
- **Synchronous, not pipelined.** A one-block pipeline (send N, collect N−1) would give the
  helper a whole period and remove the wait, but it adds a block of latency to every
  sandboxed plug-in and makes a recording vocalist hear more delay. The measured hand-off
  overhead (median ~12–16 µs) does not justify that. A pipelined mode can be a per-plug-in
  option later, for heavy plug-ins on playback-only tracks (reported through
  `getLatencySamples`, so PDC absorbs it).
- **Renders** (export, bounce, freeze, the reactive re-bounce): for a faster-than-real-time
  render, `te::Renderer` calls `setNonRealtime (true)` on each **enabled** `ExternalPlugin`
  (`tracktion_Renderer.cpp:345-352`, from the render thread). The proxy forwards that, and
  switches to **waiting without the 50 % deadline** (still bounded by the hang limit; a
  plug-in that is still getting ready gets the 5 s a state load gets, since 2026-12-16), so
  its setter must be thread-safe. That signal is not enough, though. Mosh also renders in
  real time (`realTimeRender` for Serum sessions and `renderMode == "realtime"`,
  `MoshOps.ProjectIo.cpp:749`, `:1031`; `MoshOps.Generative.cpp:615`), and then no
  plug-in is told. So the rule that protects exports is a **counter check**: every render
  path reads the supervisor's total dry-block count before and after. If it grew, the
  render fails with "plug-in <name> stopped during render" instead of finishing with a
  silent gap.
- **Threads.** The waiting thread is a Tracktion worker. Other workers keep processing
  parallel branches, so sandboxed plug-ins on different tracks run in parallel in their own
  helpers. Plug-ins in series on one track each add their own hand-off, so a chain of four
  costs four. Grouping consecutive same-helper plug-ins into one hop is an S5 optimisation.
- **Real-time scheduling.** The helper's audio thread uses
  `THREAD_TIME_CONSTRAINT_POLICY` with the block period (as in the bench). S3 should also
  join it to the device's audio workgroup: `os_workgroup_copy_port` in Mosh,
  `os_workgroup_create_with_port` in the helper, with the port passed at spawn. That puts
  the helper on performance cores together with the device thread, which matters on Apple
  silicon. The bench did not do this, so its numbers are the case without workgroups.
- **Buses and sidechain.** The proxy reports the plug-in's real bus layout. `setBusesLayout`
  is a control call (the helper re-prepares), so `disableUnroutedInputs` and Tracktion's
  sidechain routing work. The shared block holds every enabled input and output channel
  (the bench caps at 8; S1 can size the segment per plug-in).
- **Latency.** The helper reports `getLatencySamples()` at load and whenever the plug-in
  changes it. The proxy updates its own value and calls `updateHostDisplay`, and Tracktion's
  `ProcessorChangedManager` then rebuilds PDC (`tracktion_ExternalPlugin.cpp:81`). The
  God Particle reports 189 samples, and that reaches Mosh unchanged.

## 5. Control plane (message thread and helper control thread)

- **Parameter list**, published once at load: name, label, default, `numSteps`,
  `isDiscrete`, `isBoolean`, value strings for discrete states, and the current value and
  its text. The proxy builds `juce::AudioProcessorParameter` subclasses from it, so
  `ExternalPlugin::buildParameterList` makes the usual `AutomatableParameter`s.
- **Host → helper values** (`set_plugin_param`, automation, undo/redo): `setValue` writes
  the value into the proxy's cache and pushes `{index, value}` into a lock-free SPSC ring in
  the shared segment. The helper applies the ring at the top of each block, which is block
  accurate (JUCE's VST3 wrapper is not sample accurate either). Writing to the ring is
  real-time safe, so Tracktion automation can call it from the audio thread.
- **Helper → host** (the plug-in's own editor or its preset browser): the helper listens to
  every parameter (value and gesture begin/end) and to `audioProcessorChanged`, and pushes
  those into a second ring. The host drains it on the message thread (a ~60 Hz timer). It
  updates the proxy's cache **without echoing the value back**, and then calls
  `sendValueChangedMessageToListeners` / `begin/endChangeGesture` / `updateHostDisplay`.
  From there it is the path that exists today: `AutomatableParameter` →
  `EditorParameterWatcher` → the MoshOps callback → `set_plugin_param` with a gesture → one
  undo step per drag.
- **Display text**: the helper pushes the current value's text with each change, so
  snapshots (16 parameters per plug-in, `MoshOps.cpp:3449`) never make an IPC call.
  `getText (arbitrary value)` is a control call with a 50 ms timeout and a per-value cache.
- **State**: `getStateInformation` is a control call (5 s timeout). After every successful
  call the proxy keeps a copy of the blob. If the helper is gone or late, it returns that
  copy, so **save never blocks on a dead plug-in and never loses the last good state**.
  `setStateInformation` is a control call and also replaces the cached copy.
- **Restore = chunk, then cached parameter values.** In the bench, *The God Particle*'s
  chunk only reflected parameter values the host had set **after the plug-in had processed
  them**: JUCE's VST3 host queues `setValue` until the next `processBlock`. A chunk taken
  right after setting the knobs, then restored after a crash, left the output −17 dBFS away
  from the reference. Two fixes each made it bit-identical (§8.2): taking the chunk from the
  running plug-in a second later, which is what Tracktion's save-time flush does, or
  restoring the early chunk and then re-applying the proxy's cached parameter values. A
  restart does both: **chunk first, then every cached parameter value**. Values changed
  since the last flush are then never lost. It is also the order Tracktion uses on load
  (`:1094`, then `restoreChangedParametersFromState`, `:795`). The replay goes from the
  proxy's cache **into the helper only**. It must not notify the proxy's parameter
  listeners: Tracktion's `valueChangedByPlugin` path can move a one-point automation curve
  through the Edit's UndoManager (`tracktion_AutomatableParameter.cpp:1440`), and that would
  put an undo step on a restart.
- **Never block inside Tracktion's `processMutex`.** `ExternalPlugin` calls
  `prepareToPlay` (from `initialise`, `tracktion_ExternalPlugin.cpp:1136-1157`) and
  `reset` (`:1204`, which `setEnabled` calls, so `bypass_plugin` reaches it,
  `MoshOps.Plugins.cpp:1262`) while holding the same `processMutex` that `applyToBuffer`
  takes for every block (`:1349`). If the proxy waited on a hung helper there, the message
  thread would hold the lock and the audio thread would block on it, which is the stall
  this design exists to prevent. So `prepareToPlay`, `reset`, `releaseResources`,
  `setNonRealtime` and `suspendProcessing` are **posted, not called**. They go into the
  control ring, return at once, and the helper applies them before its next block. The
  shared segment is sized for the largest block Mosh allows at load, so `prepareToPlay` never
  has to remap. A bypass toggle on a hung helper is an S1 selftest case.
- **Message-thread getters answer from a cache** filled at load and refreshed on
  `audioProcessorChanged`: programs (`getNumPrograms`, `getProgramName`, `:1574-1593`),
  `getTailLengthSeconds` (`:1545`), `getNameForMidiNoteNumber` (`:1603`),
  `isBusesLayoutSupported` (the helper publishes the layouts it accepts; Tracktion calls
  `enableAllBuses` and `setBusesLayout` right after creation, `:1841`, `:1862`), and the
  parameter texts. Only `setCurrentProgram`, `setBusesLayout` and state get/set are real
  control calls, and none of those run under `processMutex`.
- **`processBlockBypassed`** (`:1423`, `:1461`, `:1479`) goes through the same hand-off,
  with a bypass flag in the block header, so plug-ins with their own bypass behaviour (and
  latency) keep it.
- **Editor (S3).** The helper creates the plug-in's native editor in **its own top-level
  window**: an `NSPanel` at floating level, titled "Plug-in — Track". Mosh's rule is that
  plug-in editors pop out natively (CLAUDE.md), and they are already separate
  `DocumentWindow`s (`PluginHost.cpp:754`), so a window owned by another process looks the
  same to the user. **Cross-process view embedding is not needed.** `open_plugin_editor` /
  `open_master_plugin_editor` send `editorOpen`, and closing either side sends
  `editorClosed`. Until S3, sandboxed plug-ins get the `GenericAudioProcessorEditor` that
  `openEditor` already falls back to, built on the proxy's parameters. Known cost of a
  separate-process window: keys pressed while it has focus (Space for the transport) go to
  the helper. S3 forwards the transport keys over the control channel.

## 6. Failure: detection, what the user sees, restart, state

**Detection** (all off the audio thread, except the deadline itself):

| Signal | Means | Measured |
|---|---|---|
| block deadline missed | late, hung or dead; that block passes dry | first dry block within 1 period of the fault |
| `waitpid` reaps the helper | crashed (the supervisor polls every few ms; `kqueue NOTE_EXIT` in S1) | reaped 3.9 ms after a SIGSEGV |
| late for longer than the *stall limit* (proposed 1 s; bench 300 ms) | hung | SIGKILL at limit + 7 ms |
| control call times out | hung outside the audio thread (editor, state) | — |

The bench measured no delay from macOS crash reporting before the helper was reaped. Even so,
the supervisor never waits on a dying helper: it SIGKILLs and replaces it.

**States** (per instance, in the snapshot): `running` → `late` (blocks passing dry, under the
stall limit) → `restarting` → `running`, or → `stopped` when the restart budget is spent
(proposed: three restarts in 60 s), or `failed` (could not load).

**What the user sees:** the device keeps its slot in the chain and its settings. A
"plug-in stopped" badge with the plug-in's name and a **Restart** button replaces its
controls in the drawer. While stopped, an effect passes the dry signal, with the plug-in's
reported latency kept as a delay so the chain stays time-aligned, and a 5 ms fade at both
edges; an instrument is silent. A one-line notice in the issue inbox says which plug-in
stopped and that Mosh kept running.

- *Master-chain caution:* when a limiter on the master stops, passing dry can make the mix
  jump in level. S1 keeps "dry", because silence on the master is worse when you are
  recording. A per-slot "silence when stopped" choice is S2. This is the God Particle's own
  case, so the owner should decide (open question 1).

**Restart:** spawn a new helper (measured 170–215 ms to plug-in ready), `setStateInformation`
with the cached blob, re-apply cached parameter values and the bus layout, then publish the
new helper to the audio thread. Publishing is an atomic pointer swap. The old segment is
unmapped only after the audio thread has acknowledged the swap (an epoch counter), which the
bench avoids by keeping old segments mapped until exit. Measured end to end: audio back
**178–213 ms after a crash** and **~510 ms after a hang** with a 300 ms stall limit (§8.2).
In Mosh the stall limit is proposed at 1 s, so a hang costs about 1.2 s of dry signal.

**State preservation:** the authoritative copy stays where it is today, in the Edit's
`ValueTree` (`IDs::state` + parameter values), written by `flushPluginStateToValueTree`.
The proxy's cached blob covers the time between flushes. A helper that dies before its first
successful `getStateInformation` restarts from the `ValueTree` copy that loaded it. That copy
is never empty for a reopened project, and it is the plug-in's defaults for a fresh load.

**Crash loops and SafeMode:** a helper crash no longer crashes Mosh, so SafeMode's
"Mosh died while opening this project" trigger no longer fires for sandboxed plug-ins. That
is the point. SafeMode stays for in-process plug-ins. A plug-in that ends `stopped` on three
opens in a row can offer "block this plug-in". It does not block it automatically: a runtime
crash can depend on the session, which is FIT-008's rule.

## 7. MoshOps, snapshot, undo

- **Commands are unchanged.** `load_plugin`, `load_master_plugin`, `set_plugin_param`,
  `set_master_plugin_param`, `bypass_plugin`, `reorder_plugin`, `remove_plugin`,
  `remove_master_plugin`, `load_preset`, `save_track_preset` and `apply_track_preset` all act
  on the `ExternalPlugin`. Whether its instance is local or a proxy is invisible to them.
  `load_plugin`'s A2 `saveIfDirty()` stays; it is still the recovery point for in-process
  plug-ins.
- **`remove_plugin`** destroys the proxy through Tracktion's `AsyncPluginDeleter` as today.
  The proxy's destructor sends `quit` and hands the helper to the supervisor, which SIGKILLs
  it if it is not gone in 1 s. **No plug-in destructor ever runs in Mosh.** This is the
  2026-12-13 sequence (tweak, then remove, then stall); with the sandbox, whatever the
  God Particle does on teardown happens in a process Mosh is not waiting on.
- **Undo stays Tracktion's.** Undo/redo of `remove_plugin` recreates the `ExternalPlugin`
  from its `ValueTree`, which goes through the factory hook, which spawns a helper and
  restores state. That is the same as reopening a project. Parameter undo
  (`SetPluginParamValueAction`) calls `setValue` on the proxy. `LoadPresetStateAction`
  calls `setStateInformation` on the proxy. No new `UndoableAction`s.
- **Not edits:** a helper restart, a state change caused by a restart, and the policy
  setting are not session edits. A restart sends no parameter notifications to Tracktion
  (§5), because those can reach the UndoManager. They open no transaction (G14) and are logged
  `undoable:false`. A restart's state restore writes nothing to the `ValueTree`, because it
  only replays what is already there.
- **Snapshot (additive):** each external plug-in gains
  `sandbox: { mode: "inProcess"|"helper", state: "running"|"late"|"restarting"|"stopped"|"failed", restarts, dryBlocks, pid? }`.
  Fields are only added; `pluginInstanceLoaded` keeps its meaning. A state change emits a
  `plugin_sandbox_state` typed event and a track patch (`emitTrackPatch`).
- **New commands (S1):** `restart_plugin {trackId, index}` /
  `restart_master_plugin {index}` restart a `stopped` plug-in (undoable:false). S2 adds
  `set_plugin_hosting {pluginId, mode}`, a per-plug-in policy override stored in the catalog
  state directory (machine preference, undoable:false). Per memory note "a new command needs
  five registrations", each one is registered in all five places.
- **Telemetry:** `dryBlocks` and the last hand-off p99 go in the volatile telemetry frame,
  not the snapshot.

## 8. Cost, measured

### 8.1 Hand-off overhead and CPU

Tool: `tools/plugin-sandbox-bench` (built off by default; see its CMakeLists). The plug-in is
*Cradle The God Particle* VST3 with the owner's knobs from the incident (EQ Bypass on,
Character 0.7, Limiter Input Gain 0.7). 48 kHz, 20 s per phase, on an M1 Max that was also
running other sessions' builds (load average 8–12 on 10 cores), so these are realistic, not
best-case. "Hand-off overhead" is the host's round trip minus the helper's own
`processBlock` time.

Per-block times in µs (p50 / p99 / p99.9 / max):

| Block (period) | In-process `processBlock` | Helper round trip (host view) | **Hand-off overhead** | Missed deadlines |
|---|---|---|---|---|
| 128 (2.67 ms) | 111 / 590 / 680 / 708 | 116 / 615 / 724 / 797 | **12 / 66 / 83 / 105** (mean 16) | 0 of 7,500 |
| 256 (5.33 ms) | 225 / 1214 / 1258 / 1266 | 235 / 1244 / 1307 / 1325 | **18 / 79 / 100 / 106** (mean 27) | 0 of 3,750 |
| 256, second run | 223 / 1167 / 1224 / 1230 | 235 / 1196 / 1273 / 1288 | **18 / 72 / 94 / 165** (mean 24) | 0 of 3,750 |
| 256, host spins 30 µs first | 213 / 1146 / 1226 / 1329 | 241 / 1219 / 1293 / 1312 | **21 / 77 / 92 / 94** (mean 29) | 0 of 3,750 |
| 512 (10.67 ms) | 392 / 2101 / 2476 / 2477 | 422 / 2194 / 2485 / 2485 | **19 / 85 / 124 / 147** (mean 26) | 0 of 1,875 |

CPU over the phase, in % of one core (block 256, first run): in-process 8.7 % on the audio
thread and **12.3 %** for the whole process. With the helper: 0.6 % on the host's audio
thread and 2.3 % for the host process, plus 7.4 % on the helper's audio thread and 10.2 % for
the helper process, **12.5 % together**. At 128 the totals were 9.2 % in-process and 9.9 %
with the helper; at 512, 7.5 % and 9.8 %. The difference is the second process's idle
message loop and the wake-ups, at most ~2.3 points of one core.

Memory (`phys_footprint`): the plug-in adds 26–27 MB to the process that hosts it in-process.
The bench's helper process with the plug-in loaded is 28.6–28.8 MB, so **a minimal helper
costs ~2 MB**. The Mosh binary as helper will cost more, because it links WebKit and more.
S1 measures it.

Start-up: spawn to plug-in ready was 170–215 ms for the bench's console helper, with the
plug-in bundle in the file cache, since every phase reloads it. A cold first load will be
slower. Separately, outside the bench, `/usr/bin/time -p Mosh --mosh-vst3-scan-worker`
(the early-return path, i.e. the Mosh binary starting and quitting without a plug-in)
reads 0.10 s real, against 0.00 s for the console tool. So Mosh-as-helper should be ready
in roughly **270–320 ms** with this plug-in. That is an estimate, and S1 measures it.

Readings: the median overhead is a fixed ~12–20 µs whatever the block size; it is the two
wake-ups. The tail (p99 66–85 µs, max 165 µs) is scheduler latency under load. The spin run
does **not** settle spinning: a 30 µs spin is shorter than the plug-in's own processing
(p50 110–390 µs), so it could not catch the result. S1 starts without a spin. A fair test
would spin for about the expected processing time, and it costs that much CPU on the
waiting thread. The helper's `processBlock` ran at the same speed as in-process (p50 within
a few µs).

What the bench does not do the way Tracktion does: it does not call `enableAllBuses`, sets
no `AudioPlayHead`, sends no MIDI, and compares channels 0–1 only. "Missed deadline" in the
table means missing the full period, not S1's proposed 50 %; every maximum above is under
50 % anyway.

### 8.2 Transparency and recovery

Null test (5 s, a fresh in-process instance and a fresh helper on identical input, each
block size): **largest sample difference 0** in every run. The plug-in was not idle: it
changed samples by up to 1.09 (input peak 0.26, output peak 0.90).

Faults are injected 2.0 s into an 8 s run, with a 300 ms stall limit. Times are measured
from the fault:

| Run | First dry block | Old helper gone | New helper ready | Audio back, state restored | Dry signal |
|---|---|---|---|---|---|
| crash, block 128 | +2.6 ms | reaped +3.9 ms | 170 ms after spawn | **+178 ms** | 179 ms |
| crash, block 256 | +5.7 ms | reaped +2.0 ms | 204 ms | **+213 ms** | 213 ms |
| crash, block 512 | +11.3 ms | reaped +0.5 ms | 191 ms | **+199 ms** | 203 ms |
| hang, block 256 | +5.8 ms | SIGKILL +307 ms | 193 ms | **+508 ms** | 512 ms |

The restored helper against the uninterrupted in-process instance, over the last second
(block 256, crash):

| Restore method | Largest difference |
|---|---|
| chunk taken right after the knobs were set, nothing else | 0.143 (−16.9 dBFS) |
| chunk taken from the running plug-in 1 s in | **0** |
| early chunk, then the cached parameter values re-applied | **0** |

The first line is the trap §5 describes. The design uses the last line, plus the running
chunk whenever there is one. A rerun after the review, with a NaN-aware comparison, found
no non-finite samples in the null test or after restore (`nan-check.txt`).

Notes on these timings. "Audio back" is stamped when the new helper is published, so it
can be up to one period early. The bench reaps a crashed helper without a crash handler in
it (§3 keeps Mosh's handler out of the helper for that reason). The hang is injected just
before `processBlock`, which looks the same from the host. "Bit-identical after restore" is
over the last second of an 8 s run, after the restored instance has settled.

### 8.3 What stays in-process

- **Always in-process, by construction:** every plug-in that is not a `te::ExternalPlugin`.
  That covers Mosh's native processors (Mosh AutoTune, OTT, Gate, Soft Clip, X-Feedback),
  the mute gate, the master spectral tap, the RAVE insert, and Tracktion's built-ins (volume
  and pan, meters, sampler, 4OSC, the Mosh-shadowed compressor, delay, chorus and filters).
  They are created by `createBuiltInType` and never pass through `createPluginInstance`.
  This is what the brief requires, and it needs no allowlist that could drift.
- **Third-party policy (S1):** setting `pluginHosting = "inProcess" | "sandboxEffects"`,
  default `inProcess` until S1 has been used. S2 adds `"sandboxAll"` and the per-plug-in
  override. Long-term default proposal: sandbox all third-party VST3/AU. A plug-in with a
  known reason to stay local (for example, one whose editor misbehaves in another process)
  can be pinned in-process.
- **Cost model for the owner's sessions:** a typical vocal chain of 3–4 sandboxed effects
  at 256 samples adds 4 × ~18 µs ≈ 70 µs per block at the median, about 1.3 % of the 5.3 ms
  period, plus one helper process per plug-in (its memory is measured in S1). The
  live-monitor latency is unchanged.

## 9. Prior art

- **Bitwig Studio** offers per-project plug-in hosting modes: inside the engine, all
  plug-ins together in one process, grouped by manufacturer, by plug-in, or each instance
  individually. A crashed plug-in shows a crash notice on its device with a reload button,
  and the engine keeps playing; the plug-in windows belong to the host process. Mosh's S1
  is Bitwig's "individually". Grouping is S5.
- **REAPER** can run any plug-in natively, in a shared separate process, or in a dedicated
  process ("bridging/firewalling"), chosen per plug-in. The bridged plug-in's UI can be
  embedded or left in its own window. This is a per-plug-in override, like S2's
  `set_plugin_hosting`.
- **Carla** (falkTX) runs "bridges" as separate processes with shared-memory audio and RT
  semaphores, which is the same shape as this design. Carla is GPL-2.0+ and Mosh is
  AGPL-3.0. Mosh could use its code, but this design takes only the architecture: the
  prototype is written from scratch and is about 600 lines.
- **Apple AUv3** is out-of-process by design: the extension process gets audio over shared
  memory. `os_workgroup_copy_port` / `os_workgroup_create_with_port` exist so that such a
  process's real-time threads can join the host's audio workgroup (S3 uses the same API).
- **yabridge** (Linux, Windows plug-ins under Wine) is a further reference for an
  instance-per-process bridge with a shared-memory audio buffer and a socket control channel.

Where these products differ from this design is mostly policy: grouping, defaults, and how
loudly a crash is shown. The mechanism (synchronous shared-memory hand-off and a helper per
group) is the common one.

## 10. Risks and open questions

1. **Master-chain stop behaviour** (owner): dry or silence when a master-chain plug-in stops?
   S1 proposes dry with a fade.
2. **Spawn cost of the Mosh binary as helper**: the bench helper is a small console app
   (170–215 ms including the God Particle load). The Mosh binary adds ~100 ms of its own
   start-up (§8.1), so about 270–320 ms. For a restart after a crash that is fine. For
   opening a project with many plug-ins it is the S5 problem (item 3). A dedicated helper
   executable only pays off together with S5's warm pool.
3. **Project open time**: each sandboxed plug-in in a reopened project costs one spawn. They
   are serial in S1, because Tracktion creates plug-ins one by one on the message thread.
   For 10 plug-ins that is ~2 s. S5: pre-spawn helpers by scanning the Edit for `type="vst"`
   nodes before `loadEditFromFile`, or keep a warm pool.
4. **Editors with special needs** (OpenGL, iLok dialogs, drag and drop into the DAW): they
   work in their own process, but drag from the plug-in into Mosh's arrangement does not.
   That is acceptable; note it in the tester notes.
5. **Plug-ins that query the host** (`PlayHead` position, tempo, transport): the proxy
   copies `AudioPlayHead::PositionInfo` into the shared block every block, and the helper's
   instance reads it through a local `AudioPlayHead`. This is part of S1, because many
   effects (delays synced to tempo, God Particle's meters) use it.
6. **Wake latency under load** is the one tail risk: the p99.9 and maximum of the hand-off
   overhead come from the scheduler, not from the copies. Audio workgroups (S3) are the fix
   to measure. The deadline makes the worst case one dry block, not a stall.
7. **The bench does not prove audibility, installed-app behaviour, or the owner's actual
   stall.** Those remain owner steps (VERIFICATION.md rows proposed in §11).

8. **Review findings now built into the design** (code review of this doc, 2026-12-13): no
   blocking calls under `processMutex` (§5); the real `PluginDescription` (§2); the helper
   dispatches before the crash handler and telemetry (§3); real-time renders need the
   dry-block counter check (§4); restart replays don't notify listeners (§5, §7).

## 11. Slice plan

| Slice | Contents | Done when |
|---|---|---|
| **S0** (this PR) | this document; `tools/plugin-sandbox-bench` (off by default, never in the gate) | the doc is reviewed against the code and has measured overhead on one real plug-in. Done. |
| **S1** | `SandboxedPluginInstance` + `SandboxSupervisor` + `--mosh-plugin-host` helper mode; factory hook in `MoshEngine`; **VST3 effects only** (no MIDI, no instruments); generic editor; `PlayHead` forwarding; state cache + param replay on restart (no listener notifications); non-blocking `prepareToPlay`/`reset`/`setNonRealtime`; real `PluginDescription`; helper dispatch before the crash handler; render dry-block counter check; `sandbox` snapshot field + `plugin_sandbox_state` event; `restart_plugin`/`restart_master_plugin`; setting `pluginHosting`, default `inProcess`; selftest with the in-repo `MoshTestTonePlugin` fixture (load → null vs in-process → crash → restart → state restored → remove; Edit reopen; `bypass_plugin` on a hung helper returns without stalling audio; an export across a helper crash fails instead of leaving a gap), no third-party plug-in in the gate | gate green; selftest proves the null, the restart and the reopen; owner: the God Particle on the master, tweak, remove, no stall (VERIFICATION.md SANDBOX-1), and kill -9 on a helper while playing (SANDBOX-2) |
| S2 | MIDI in/out and instruments (silence when stopped); `sandboxAll`; per-plug-in override `set_plugin_hosting`; master-slot "silence when stopped" | Serum/Vital play from a sandbox with the null test on a rendered MIDI clip |
| S3 | native editor in the helper's window; editor gestures → undo; transport key forwarding; audio-workgroup join | owner edits the God Particle in its own UI, undo works; p99.9 re-measured with workgroups |
| S4 | AudioUnits (Tracktion patch for the async creation branch) | an AU effect passes S1's checks |
| S5 | grouping (per vendor / shared helper), warm pool, pre-spawn on project open, adjacent-plug-in hop merge | project open with 10 sandboxed plug-ins within 1 s of in-process |

S1's PR touches `src/plugins/hosting/` (new files), `src/engine/MoshEngine.cpp` (the hook),
`src/Main.cpp` (the helper flag), `src/moshops/MoshOps.Plugins.cpp` (two commands),
the snapshot writer, `docs/02_MOSHOPS_CONTRACT.md`, and `docs/VERIFICATION.md`. It does not
change the project format, any existing command, or undo.

## Appendix: reproducing the numbers

```sh
cmake -S . -B build-sandbox-bench -G Ninja -DCMAKE_BUILD_TYPE=Release \
    -DMOSH_BUILD_APP=OFF -DMOSH_BUILD_UI=OFF -DMOSH_BUILD_TESTS=OFF \
    -DMOSH_BUILD_PLUGIN_FIXTURES=OFF -DMOSH_BUILD_REIMAGINE_PLUGIN=OFF \
    -DMOSH_BUILD_PLUGIN_SANDBOX_BENCH=ON \
    -DFETCHCONTENT_BASE_DIR=$HOME/Library/Mosh/work/fc/<checkout>-sandbox-bench
cmake --build build-sandbox-bench --target MoshPluginSandboxBench
B=build-sandbox-bench/tools/plugin-sandbox-bench/MoshPluginSandboxBench_artefacts/Release/MoshPluginSandboxBench
"$B" dump  --plugin "/Library/Audio/Plug-Ins/VST3/Cradle The God Particle.vst3"
"$B" bench --plugin "/Library/Audio/Plug-Ins/VST3/Cradle The God Particle.vst3" --block 256 \
    --seconds 20 --set "EQ Bypass=1" --set "Character=0.7" --set "Limiter Input Gain=0.7" --fault crash
# the restore variants of §8.2 (add one of these to the line above):
#   --late-state      take the chunk from the running plug-in 1 s in
#   --replay-params   re-apply the --set values after restoring the early chunk
```

Raw outputs of the runs in §8 are in `docs/bench/plugin-sandbox-2026-12-13/`. The five
`gp-*` runs were made before the `--late-state` / `--replay-params` flags existed, so their
fault phase is the "chunk taken right after setup" variant. `restore-variants.txt` compares
the three restore methods.

The `--fault crash` run writes one macOS crash report for `MoshPluginSandboxBench` (the
injected SIGSEGV). It is expected and harmless.
