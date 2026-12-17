#pragma once

#include <tracktion_engine/tracktion_engine.h>
#include <array>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <vector>
#include "engine/MoshEngine.h"
#include "audio/LatencyCalibrationSession.h"
#include "audio/MacOutputRouteWatcher.h"
#include "moshops/AgentTxn.h"
#include "moshops/AgentRequest.h"
#include "moshops/RecWave.h"
#include "moshops/TransactionSafe.h"
#include "plugins/hosting/PluginHost.h"
#include "plugins/mixer/TrackMutePlugin.h"
#include "plugins/spectral/MasterSpectralTapPlugin.h"
#include "generative/GenerativeJobManager.h"
#include "training/TrainerRegistry.h"
#include "multiplayer/LockManager.h"
#include "multiplayer/MultiplayerSession.h"
#include "training/TrainingJobManager.h"

namespace mosh
{
/** MoshOps / DslExecutor — the single mutation surface (00 §6, reconstructs the
    missing spec 02). Every user-visible change is a typed command that:
      validate → begin a Tracktion undo transaction → mutate via engine APIs →
      emit typed events → append a JSONL line → return a structured result.

    The UI/tests/(future agent) all drive state ONLY through execute(). Pure view
    state (zoom/scroll/selection/drawers) is UI-local and never a command.

    Contract (see docs/02_MOSHOPS_CONTRACT.md):
      command  = { "command": string, "args"?: object }
      result   = { "ok": bool, "command": string, "data"?: any, "error"?: string }
      snapshot = { schemaVersion, session, tracks[], transport }
      event    = { "type": string, ... }   (pushed on the "mosh_event" channel) */
class MoshOps : private juce::Timer,
                private te::Edit::WastedMidiMessagesListener
{
public:
    explicit MoshOps (MoshEngine& engineToUse);
    ~MoshOps() override;

    /** A typed event sink (the app wires this to WebBridge::emitEvent). */
    using EventSink = std::function<void (const juce::var& event)>;
    void setEventSink (EventSink s) { eventSink = std::move (s); }
    using StableAudioUnloadSink = std::function<void (const juce::var& metrics)>;
    void setStableAudioUnloadSink (StableAudioUnloadSink s) { stableAudioUnloadSink_ = std::move (s); }

    /** MP-001 — the multiplayer lock guard's state (mirrors the relay lock table).
        The live poll path keeps this in sync; the guard in execute() reads it. */
    LockManager& lockManager() { return lockManager_; }

    /** CAP-AUT-006 — every track whose mute gate carries a curve, with that curve's
        value AT THE TRANSPORT'S CURRENT POSITION: `{tracks:[{id, muted}]}`. Feeds the
        30 Hz "mute_automation" rail so the mute button follows its automation instead
        of showing a stale routing-mute flag.

        Public on purpose: the rail itself is emitted from timerCallback, which needs a
        message loop a headless run never pumps, so this is the ONLY part of the
        follow-the-curve path `--selftest` can assert. Pure read — evaluates the curve on
        the message thread via te::getValueAt and needs no audio device, which is also
        why the button tracks the playhead while the transport is STOPPED. */
    juce::var muteAutomationAtPlayhead();

    /** What every Mosh AutoTune is hearing right now, for the live note display:
        `{tuners:[{trackId, index, inputHz, targetHz, confidence}]}`. Only tuners that are
        enabled, were run by the audio thread since the previous call, and are hearing a
        pitch appear; `index` is the plugin's position in the track's chain, as in the
        snapshot. Feeds the 30 Hz "tuner" rail, outside the snapshot like the meters.

        Public for the same reason as muteAutomationAtPlayhead: the rail is emitted from
        timerCallback, which a headless run never pumps. One caller at a time: each call
        consumes the readings (that is how a stale one is told from a current one). */
    juce::var tunerReadings();

    /** Live meters of the native plugins that publish them, for the 30 Hz
        "plugin_meters" rail: `{plugins:[{trackId, index, itemId, type, seq, ...fields}]}`.
        compressor/softclip: {grDb, inDb, outDb}; moshOTT: {bands:[{levelDb, gainDb}] x3,
        clipped}; moshGate: {levelDb, gainDb, open};
        moshXFeedback: {candidates:[{hz, score}], cuts:[{hz, score, depthDb}]};
        4osc: {outDb, held:[notes], struck:[notes]}, only while not rendering offline and
        not idle (docs/02_MOSHOPS_CONTRACT.md). `seq` counts each plugin's reported frames. Only track plugins that are enabled AND were run by
        the audio thread since the previous call appear; peaks and gain reduction are the
        largest since that call. `index` is the plugin's position in the track's chain, as
        in the snapshot. Mosh AutoTune is never here (its reading belongs to "tuner").

        Public for the same reason as tunerReadings: the rail is emitted from
        timerCallback, which a headless run never pumps. One caller at a time: each call
        consumes the readings, including those of plugins it does not report. */
    juce::var pluginMeters();

    /** The next frame of the "rec_wave" rail -- the waveform of each take being recorded
        right now, as 40 ms (min, max) bins sent once each -- or void when there is nothing
        to say. `{takes:[{trackId, key, file, startSec, punchInSec, secPerBin, from, bins}],
        ended?}`; see MoshOps.RecWave.cpp. While nothing records it returns void and touches
        nothing (it must not ask Tracktion for a recording thumbnail then: asking creates
        one); the one exception is the tick after the transport leaves record, which
        returns `{takes:[], ended:true}` once.

        Public for the same reason as tunerReadings: the rail is emitted from
        timerCallback, which a headless run never pumps. One caller at a time: each call
        advances the per-lane cursors. */
    juce::var recWaveFrame();

    /** Selftest probe: the CoreAudio output-route watcher exists. It must not headless
        (MoshOps.AudioRoute.cpp builds it only for a session that asked for audio). */
    bool outputRouteWatcherActiveForTest() const noexcept { return outputRouteWatcher_ != nullptr; }

    /** Selftest seam for the lost-output adoption: runs the same decision outputRouteChanged
        runs, on facts the caller supplies (no CoreAudio, no device change). Returns the
        adopted output name, or "". */
    juce::String adoptLostOutputForTest (const juce::String& previous, const juce::String& current,
                                         const juce::StringArray& listedOutputs)
    {
        return adoptLostOutputIfDue (previous, current, listedOutputs);
    }
    /** Selftest cleanup: forget the intended output (deletes audio-output-intent.json). */
    void forgetIntendedOutputForTest() { rememberIntendedOutput ({}, {}); }

    /** The render-layer cache's source signature for a non-wave clip, exactly as
        render_layer folds it into the fingerprint: the clip's notes plus its track's
        plugins (name, bypass, parameter values and curves, CachedValue-only settings,
        sampler sounds). "" for an unknown clip. Public for --selftest, which asserts what
        does and does not change it without paying for a render each time. */
    juce::String renderSourceSignatureForSelfTest (const juce::String& clipId);

    /** One track plugin's snapshot entry, exactly as snapshot() builds it (pluginToVar),
        or void for no such plugin. Public for --selftest, which times it for a 4OSC (68
        parameters) without paying for a whole snapshot. */
    juce::var pluginVarForSelfTest (const juce::String& trackId, int index);

    /** pluginToVar for any plugin object, one not on a track included (index 0, no owner).
        Public for --selftest, which proves the 16-parameter cap with a plugin that has more
        parameters than any built-in but the 4OSC. */
    juce::var pluginVarForSelfTest (te::Plugin& plugin);

    /** audition_note as a headless run cannot reach it: the clipless-track sampler road
        (no audio device skips it, and the inject road would take a track with clips), with
        the command's own voice bookkeeping, re-tap rule and reply. Not on the command
        surface. --selftest drives the sampler's hits and keys through it. */
    juce::var auditionNoteOnSamplerRoadForSelfTest (const juce::var& args) { return auditionNote (args, true); }

    /** How many times an edit asked for the reactive re-render of a track's applied layers
        (reactiveTouchTrack), and the track it named last. Public for --selftest: the
        re-render itself spawns the generative service and is off headless, so the test
        proves that each pad command asks for it. */
    int reactiveTrackTouchesForSelfTest() const noexcept { return reactiveTrackTouches_; }
    juce::String lastReactiveTouchTrackForSelfTest() const { return lastReactiveTouchTrack_; }

    /** The single command spine for native, remote, and internal callers. Thin wrapper
        around executeImpl that also feeds the A3 crash-recovery journal. */
    juce::var execute (const juce::var& command);

    /** WebView execute_command entry point. Project-replacement commands carry an
        internal flag only when the UI store advanced its epoch before dispatch. */
    juce::var executeFromUi (const juce::var& command);

    /** Browser-only read path. list_directory is pure filesystem I/O and may block on
        a large, cloud-backed, or disconnected directory, so WebBridge invokes this
        method on a worker instead of the audio/message thread. */
    static juce::var executeFileBrowserReadOnly (const juce::File& sessionDir,
                                                  const juce::var& command,
                                                  juce::Array<juce::File> sampleFolders = {});

    std::function<juce::var (const juce::var&)> generativeReadHandler();

    /** Full session snapshot — bound to the WebView's get_snapshot. */
    juce::var snapshot();
    /** The audio-stall notice's "Reveal report": shows the pending report in Finder. Not a
        command (it changes nothing); reached through a WebBridge native function. */
    juce::var revealAudioStallReport();

    /** True while any Direct Re-Imagine work could still land: MoshOps holds a request
        (generation or decision validation) or a worker is still running, including one whose
        request was already cancelled. Read-only; the headless `--run-script`
        `__wait_until direct_render_idle` condition polls it instead of sleeping a fixed time. */
    bool hasDirectRenderWork() const;

    void applyMultiplayerCommitForSelfTest (const juce::var& msg);

    /** apply_track_preset's two selftest inputs. `faultPoint` makes the next apply fail
        at that point (1 = stages created, nothing inserted yet; 2 = first stage
        inserted; 3 = kept AutoTune written) so the rollback can be proven — the preflight makes
        these unreachable in real use. 4 and 5 do not fail by themselves: just before the
        readback they move the kept AutoTune's Detune, 4 along its automation curve as a
        playing transport does, 5 outright. `pretendRecording` stands in for a rolling record, which a headless
        --selftest has no device to start; the guard that reads it is the real one.
        Neither is reachable from the command surface. */
    void setTrackPresetHooksForSelfTest (int faultPoint, bool pretendRecording)
    {
        trackPresetFaultPoint_ = faultPoint;
        trackPresetPretendRecording_ = pretendRecording;
    }

    /** remove_track's recording guard (cmdRemoveTrack): a headless --selftest has no device
        to record with, so this names the track "being recorded onto" instead. It replaces the
        whole isRecordingOnto predicate (transport and input-device scan are skipped), so a
        selftest using it proves the refusal wiring only; the real predicate is checked by
        VERIFICATION.md WS-delete-track. Empty = the real check. Not reachable from the
        command surface. */
    void setRemoveTrackRecordingForSelfTest (const juce::String& trackId) { removeTrackPretendRecordingOnto_ = trackId; }

    /** rename_project sends the old file to the Trash. A selftest must not fill the owner's
        real Trash (JUCE ignores $HOME), so it swaps in a mover that keeps the file inside the
        session dir. Empty = File::moveToTrash. Not reachable from the command surface. */
    void setRenameTrashForSelfTest (std::function<bool (const juce::File&)> mover) { renameTrash_ = std::move (mover); }

    /** Friends round 2: attach the master editor's parameter mirror to master plugin
        `index` without a window (PluginHost::attachParameterMirrorForTests), so a headless
        selftest can leave a gesture in flight and prove remove_master_plugin discards it.
        False when there is no such plugin. */
    bool attachMasterEditorMirrorForSelfTest (int index)
    {
        auto* plugin = findMasterPlugin (index);
        if (plugin == nullptr) return false;
        pluginHost.attachParameterMirrorForTests (*plugin, [this] (te::AutomatableParameter& p, float before, float after)
                                                  { return mirrorMasterEditorParameter (p, before, after); });
        return true;
    }
    /** The track-side twin: the mirror open_plugin_editor would attach to plugin `index` on
        `trackId` (remove_track and an Edit swap must close it). False when there is none. */
    bool attachTrackEditorMirrorForSelfTest (const juce::String& trackId, int index)
    {
        auto* plugin = findPlugin (trackId, index);
        if (plugin == nullptr) return false;
        pluginHost.attachParameterMirrorForTests (*plugin, [this, trackId] (te::AutomatableParameter& p, float before, float after)
                                                  { return mirrorTrackEditorParameter (trackId, p, before, after); });
        return true;
    }
    /** Callbacks the audio thread ran between the last plugin removal's graph rebuild and
        its editor closing (-1 headless or without a watchdog). */
    int lastRemovalCallbacksForSelfTest() const noexcept { return lastRemovalCallbacks_; }

    /** rename_project's recording guard: a headless --selftest has no device to record with,
        so this stands in for a rolling record (OR-ed with the transport's isRecording() in
        cmdRenameProject: the selftest proves the refusal and that nothing is written, not the
        transport read). Not reachable from the command surface. */
    void setRenamePretendRecordingForSelfTest (bool on) { renamePretendRecording_ = on; }

    /** The playback timer's spectrum step (timerCallback → emitSpectrum), which headless
        runs never reach because it is gated on a live playback context. Lets --selftest
        drive the production tap insertion without an audio device. */
    void emitSpectrumForSelfTest (bool playing) { emitSpectrum (playing); }

    /** Direct plugin-host access for the headless deep-scan CLI (--scan-plugins-deep),
        which runs a synchronous OOP + hang-watchdog rescan off the message thread.
        NOT used by the normal command surface (that goes through cmdRescanPlugins). */
    PluginHost& pluginHostForScan() { return pluginHost; }

    /** WP-11 best-of-n relays (NOT commands — brain traffic is UI-domain, no engine
        mutation, no undo, no JSONL command log; same layering as brain_chat). The
        WebBridge relay calls these on a background thread. */
    juce::var escalateCandidates (const juce::var& payload) { return jobManager.escalateCandidates (payload); }
    bool archiveDpoPair (const juce::var& row)              { return jobManager.archivePair (row); }

    /** The engine-free half of generate_beat_recipe: builds the request body and
        fetches the generated program from the local service (spawn + HTTP — the
        slow leg, up to ~30s on a cold spawn). Safe off the message thread; the
        WebBridge two-phase hop calls this on a worker so the fetch can't freeze
        the UI mid-turn, then re-enters the ordinary command seam with the result
        as args.__prefetchedProgram so undo/logging/telemetry behave exactly like
        the sync path. Serialized against itself (not against unrelated
        message-thread jobManager reads, whose posture is unchanged). */
    juce::var fetchBeatRecipeProgram (const juce::var& cmdArgs);

    /** The engine-free half of detect_clip_analysis: decodes `file` once and answers
        with the command's own result envelope ({clipId, bpm, bpmConfidence, key|null},
        or "cannot read the audio file"). Static and safe on any thread: it touches no
        Edit. The WebView bridge resolves the clip through the ordinary command seam
        (args.__resolveOnly) and then runs this on a worker, because it takes about
        0.2 s; every other caller gets it inline from cmdDetectClipAnalysis. */
    static juce::var clipAnalysisResult (const juce::String& clipId, const juce::File& file);

    /** The GUI auto-save timer's entry point (Main.cpp, every 30 s). Every save runs
        beforePersist → restoreDirectAuditions, so a plain saveIfDirty on the timer ends a
        Direct Re-Imagine Source/Result audition while the producer is listening. This
        returns false WITHOUT saving while a Direct audition is live or a Result audition's
        validation is pending (the save is postponed to a later tick, never dropped);
        otherwise it is exactly eng.saveIfDirty() and returns whether a save happened.
        Explicit Save, save-on-quit and project switches keep restoring committed material. */
    bool autosaveTick();

private:
    // ── command handlers ──
    void applyMultiplayerCommitMessage (const juce::var& msg);
    juce::var cmdCreateTrack    (const juce::var& args);
    juce::var cmdRenameTrack    (const juce::var& args);
    juce::var cmdSetTrackColor  (const juce::var& args);
    juce::var cmdSetTrackIcon   (const juce::var& args);
    juce::var cmdMoveTrack      (const juce::var& args);
    juce::var cmdRemoveTrack    (const juce::var& args);
    // SEC-001 — named song sections (MOSH_SECTIONS tree on the Edit; undoable).
    juce::var cmdCreateSection  (const juce::var& args);
    juce::var cmdRenameSection  (const juce::var& args);
    juce::var cmdMoveSection    (const juce::var& args);
    juce::var cmdRemoveSection  (const juce::var& args);
    // LYR-001 — Finish-My-Song lyric sheet (MOSH_LYRICSHEET on a track; undoable).
    juce::var cmdCreateLyricSheet  (const juce::var& args);
    juce::var cmdRemoveLyricSheet  (const juce::var& args);
    juce::var cmdSetLyricConstraint (const juce::var& args);
    juce::var cmdSetLyricLine       (const juce::var& args);
    juce::var cmdRemoveLyricLine    (const juce::var& args);
    juce::var cmdGetRhymes          (const juce::var& args);  // phonology read (service); not undoable
    // LYR-L2 — generation loop (propose→validate→retry→rank; service, not undoable),
    // proposals land on the line as a transient JSON blob → snapshot.
    juce::var cmdCompleteLyrics     (const juce::var& args);
    juce::var cmdFillLyricGap       (const juce::var& args);
    juce::var cmdSuggestNextLine    (const juce::var& args);
    juce::var cmdRegenerateLyric    (const juce::var& args);
    juce::var cmdCancelLyricJob     (const juce::var& args);
    juce::var cmdAcceptLyricProposal (const juce::var& args);  // undoable (commits chosen text) + taste label
    juce::var cmdAssertLyricLine     (const juce::var& args);
    juce::var cmdRejectLyricProposal (const juce::var& args);  // clears proposals + taste label
    // LYR-L1 — precise per-line phonology (service; not undoable), analysis lands on the
    // line as a transient JSON blob → snapshot → the flow visualizer.
    juce::var cmdAnalyzeLyrics       (const juce::var& args);
    // §7 — read-only corpus size for the "it's learning my voice" cue (non-undoable,
    // non-agent, NON-SPAWNING; counts only — the backend-only safety wall).
    juce::var cmdGetLyricCorpusStats (const juce::var& args);
    // LYR Phase 3 — audio "mumble take": right-click a vocal take → Basic Pitch (rhythm) +
    // Whisper (confidence-gated words) → a lyric sheet on the clip's track. Clip-scoped,
    // service-spawning, async on the snapshot rail (mirrors cmdTranscribeClip). UI-only.
    juce::var cmdBuildLyricsFromClip (const juce::var& args);
    // LYR Phase 2 — audio "mumble take" (gibberish): right-click a hummed take → Basic Pitch
    // (+ optional FCPE F0) → an editable WORDLESS skeleton (syllable grid + stress; lines land
    // `proposed`). Clip-scoped, service-spawning, async (mirrors cmdBuildLyricsFromClip). UI-only.
    juce::var cmdBuildSkeletonFromClip (const juce::var& args);
    // LYR Phase 2 — confirm the proposed flow grid → flips each line `proposed`→`seed` so it's
    // eligible for generation (the human-in-the-loop gate). Undoable; Track-scoped; agent-callable.
    juce::var cmdConfirmSkeleton     (const juce::var& args);
    // AGT-MEM (Phase-B memory lane, M1) — the native agent-memory store. Pure file I/O
    // (src/moshops/AgentMemoryStore.h) — no ValueTree/Edit mutation, no snapshot
    // change, no undo transaction. Writes are logged (JSONL); reads are NOT (mirrors
    // cmdGetLyricCorpusStats/cmdGetRhymes — read-only commands simply skip logLine).
    juce::var cmdAgentMemoryWrite (const juce::var& args);
    juce::var cmdAgentMemoryRead  (const juce::var& args);
    // AGT-MEM (M3) — the memory drawer's per-item delete + per-tier clear. Mutations
    // (logged, undoable:false — same posture as the write above).
    juce::var cmdAgentMemoryDelete (const juce::var& args);
    juce::var cmdAgentMemoryClear  (const juce::var& args);
    juce::var cmdReportIssue       (const juce::var& args);
    juce::var cmdListIssues        (const juce::var& args);
    juce::var cmdUpdateIssue       (const juce::var& args);
    juce::var cmdExportIssue       (const juce::var& args);
    juce::var cmdAttachIssueFile   (const juce::var& args);
    // ANN-001 — authored timeline annotations (MOSH_ANNOTATIONS tree; undoable +
    // multiplayer-broadcast). create self-broadcasts its resolved cross-peer id.
    juce::var cmdCreateAnnotation (const juce::var& args);
    juce::var cmdEditAnnotation   (const juce::var& args);
    juce::var cmdMoveAnnotation   (const juce::var& args);
    juce::var cmdRemoveAnnotation (const juce::var& args);
    // MP-001 — 2-player multiplayer commit/apply (backend-only; not in the agent
    // catalog). mp_serialize_track captures a track's portable blob; apply_remote_
    // track rebuilds a peer's committed track (nullptr UndoManager, no relay echo);
    // mp_sync_locks mirrors the relay lock table into the guard.
    juce::var cmdMpSerializeTrack (const juce::var& args);
    juce::var cmdApplyRemoteTrack (const juce::var& args);
    juce::var cmdMpSyncLocks      (const juce::var& args);
    // The live session control plane (drives MultiplayerSession + its poll loop).
    juce::var cmdMpCreateSession  (const juce::var& args);
    juce::var cmdMpJoinSession    (const juce::var& args);
    juce::var cmdMpLeaveSession   (const juce::var& args);
    juce::var cmdMpClaimTrack     (const juce::var& args);
    juce::var cmdMpCommitTrack    (const juce::var& args);
    juce::var cmdMpBroadcastSelection (const juce::var& args);
    juce::var cmdMpSendSignal   (const juce::var& args);   // WebRTC video signaling passthrough
    // P6 bootstrap — serialize the WHOLE project (all tracks) for a late-joiner,
    // and adopt a received bundle (clear local tracks, rebuild from the bundle).
    juce::var cmdMpSerializeProject (const juce::var& args);
    juce::var cmdMpApplyBootstrap   (const juce::var& args);
    juce::String validateBootstrapBundle (const juce::var& args) const;
    // PR-2 — shared content-addressing/serialize body (no upload) for the whole
    // project; cmdMpSerializeProject uploads synchronously right after (kept
    // behavior-compatible with direct-call tests), serializeProjectForBootstrapAnswer
    // does not (the live-session bootstrap-answer path's transfer worker uploads
    // instead — see MultiplayerSession::pollLoop's "bootstrap_request" handling).
    juce::var contentAddressWholeProjectNoUpload();
    juce::var serializeProjectForBootstrapAnswer();
    // Snapshot the directory stem transfers resolve `audio/by-hash/` under into
    // mpSession_ (PR-2) — call whenever eng.editFile() can change (construction,
    // new_project/open_project/save_as) or a session starts/joins.
    void refreshMpStemDir();
    // P4 self-heal (PR-1) — every uploadBlob/downloadBlob result above is ignored at
    // its call site, so a single transient HTTP failure otherwise strands a clip's
    // audio `sourceMissing` forever (the only prior recovery was the host re-committing
    // that track). This re-derives the missing hash/ext from a wave clip's own by-hash
    // source ref and retries the download for every clip currently missing its audio.
    // Backend-only (Unguarded), non-undoable (writes bytes to disk only, no ValueTree
    // mutation). `wait:true` runs synchronously (harness/agents/the bootstrap auto-
    // trigger's callers don't need this); otherwise async (mirrors cmdTranscribeClip).
    juce::var cmdMpFetchMissingStems (const juce::var& args);
    // Structural channel — scalar session-global ops (tempo/timesig/master/key),
    // buses (create/rename/remove) and track groups (create/configure/duplicate/
    // set members/set enabled/set suspended/rename/remove) broadcast to the peer;
    // mp_apply_structural re-executes a peer's op locally, guard-bypassed +
    // without re-broadcasting (echo-free).
    juce::var broadcastStructuralIfActive (const juce::String& name, const juce::var& args, juce::var result);
    juce::var cmdMpApplyStructural  (const juce::var& args);
    // Resolve every affected lock key (track logicalIds or the session key) for a
    // guarded command. Track scope includes trackId, trackIds,
    // and enabled Mix-linked peers; Clip scope includes singular clipId and every
    // valid clipIds entry. Unresolvable targets stay empty so handlers own shape errors.
    std::vector<juce::String> lockKeysFor (LockManager::Scope scope, const juce::String& command,
                                           const juce::var& args);
    juce::var cmdImportClip     (const juce::var& args);
    juce::var cmdImportClipData (const juce::var& args);
    juce::var cmdImportMidiFile (const juce::var& args);
    juce::var cmdAddTestTone    (const juce::var& args);
    juce::var cmdSetTransport   (const juce::var& args);
    juce::var cmdSetTempo       (const juce::var& args);
    juce::var cmdSetTimeSignature (const juce::var& args);
    juce::var cmdSetMetronome   (const juce::var& args);
    juce::var cmdUndo           (const juce::var& args);
    juce::var cmdRedo           (const juce::var& args);
    juce::var cmdBatchBegin     (const juce::var& args);   // group N agent edits into ONE undo step
    juce::var cmdBatchEnd       (const juce::var& args);
    // FS-B2a — the agent batch-TRANSACTION contract (docs/archive/first-stranger-program-2026-08-23/lanes/
    // fs-b2.md). batch_status is the authoritative read after any ambiguous outcome;
    // batch_rollback is the ONLY automatic skill rollback (never a generic undo).
    juce::var cmdBatchStatus    (const juce::var& args);
    juce::var cmdBatchRollback  (const juce::var& args);
    juce::var cmdSave           (const juce::var& args);
    juce::var cmdReload         (const juce::var& args);
    juce::var cmdAddRenderLayer (const juce::var& args);
    // Stage 2 — arrangement editing + mixer stub
    juce::var cmdMoveClip       (const juce::var& args);
    juce::var cmdTrimClip       (const juce::var& args);
    juce::var cmdSplitClip      (const juce::var& args);
    juce::var cmdConsolidateClips (const juce::var& args);
    juce::var cmdCropClip      (const juce::var& args);
    juce::var cmdRemoveClip     (const juce::var& args);
    juce::var cmdRenameClip     (const juce::var& args);
    juce::var cmdSetClipMute    (const juce::var& args);
    juce::var cmdSetClipGain    (const juce::var& args);
    juce::var cmdWriteClipGainCurve (const juce::var& args);
    // G4b — clip fades (fade-in/fade-out + curve type). Audio-clip-only, mirrors
    // cmdSetClipGain; fades render NATIVELY through AudioClipBase (no src/state change).
    juce::var cmdSetClipFade    (const juce::var& args);
    // clip-ops wave — reverse / auto-crossfade (audio-clip-only, mirror cmdSetClipGain's
    // shape) + a non-destructive gain-to-peak normalize (wave-only, reuses the
    // get_clip_peaks reader path).
    juce::var cmdSetClipReverse   (const juce::var& args);
    juce::var cmdSetClipCrossfade (const juce::var& args);
    juce::var cmdNormalizeClip    (const juce::var& args);
    // CLP-LOOP — clip loop region (reality-pack invariant 28). Audio-clip-only, mirrors
    // cmdSetClipGain's shape; drives te::AudioClipBase::setLoopRange (the same loop state
    // isLooping()/getLoopStart()/getLoopLength() — and clipAudibleSourceSpan — already read).
    juce::var cmdSetClipLoop      (const juce::var& args);
    juce::var cmdRelinkClip     (const juce::var& args);   // gap 3 — re-point a missing wave source
    // Audio warp — auto-tempo: the clip re-anchors in BEATS and time-stretches to
    // follow the tempo map (SoundTouch; warp MARKERS are a deferred subsystem).
    juce::var cmdSetClipWarp    (const juce::var& args);
    // Warp helpers that make auto-tempo feel like Ableton: stretch a wave clip to a
    // target warped length (or N bars) by deriving sourceBpm; and detect the source
    // loop BPM offline (read-only) so enabling warp can lock a loop to the grid.
    juce::var cmdStretchClip    (const juce::var& args);
    juce::var cmdDetectClipBpm  (const juce::var& args);
    // Read-only tempo AND key of a wave clip's file, for the first-beat dialog.
    juce::var cmdDetectClipAnalysis (const juce::var& args);
    juce::var cmdDuplicateClip  (const juce::var& args);
    juce::var cmdPasteClip      (const juce::var& args);
    // Wave C — ARR-010: time-range as a true delete target. One undoable
    // transaction: per targeted track, split overlapping clips at the range
    // bounds and remove the fully-inside segment(s).
    juce::var cmdDeleteTimeRange (const juce::var& args);
    // CAP-CLP-017 — insert_time: the inverse of a ripple delete. One undoable
    // transaction that opens `duration` seconds of empty timeline at `start` and
    // pushes EVERYTHING after it right — clips (split at the insertion point),
    // plugin-parameter automation on every targeted track AND the master bus,
    // tempo/time-signature/pitch changes, beat-anchored song sections and
    // annotations, and the transport loop region. See the body's "WHAT MOVES"
    // ledger in MoshOps.Clips.cpp for exactly what is and is not covered.
    juce::var cmdInsertTime      (const juce::var& args);
    juce::var cmdSetTrackVolume (const juce::var& args);
    juce::var cmdSetTrackPan    (const juce::var& args);
    juce::var cmdSetTrackMute   (const juce::var& args);
    juce::var cmdSetTrackSolo   (const juce::var& args);
    juce::var cmdSetTrackActive (const juce::var& args);
    // Wave: recording — arm tracks + input monitoring
    juce::var cmdArmTrack       (const juce::var& args);
    juce::var cmdSetInputMonitor (const juce::var& args);
    // CAP-001 — measure a just-landed take's source peak into ids::moshPeakLevel.
    void measureLandedClipPeak (te::Clip& c);
    // CAP-001 — recording residue: take WAVs Tracktion streamed to disk that no clip
    // references and that are NEWER than the last save (a crash mid-take leaves exactly
    // this; a removed clip's file predates the save that removed it). list is a read;
    // adopt lands one through the normal import path at its BWAV time reference on the
    // track its name carries; quarantine renames it in place (never deletes). Both are
    // human decisions from the recovery notice — non-undoable, not agent-callable.
    juce::var cmdListRecordingResidue (const juce::var& args);
    juce::var cmdAdoptRecordingResidue (const juce::var& args);
    juce::var cmdQuarantineRecordingResidue (const juce::var& args);
    juce::var recordingResidueToVar();
    // Wave B — record-to-take (TRA-002 / MID-001 / ARE-003): stop the transport
    // KEEPING takes, drain the async clip-add, return the landed clip ids. Every recording
    // stop a producer presses goes through here (set_transport stop/toggle/continue/record/
    // to_start, stop_recording), so a Booth pass in flight is finalized as a pass whichever
    // button ended it. Since 2026-09-24 a loop toggle mid-take and an offline-render detach
    // (export_audio/export_stems/export_clip_consolidated/the bounce) ALSO route here first via
    // finalizeInFlightRecordingOrFail -- see cmdSetTransport's loop handling and
    // MoshOps.ProjectIo.cpp / MoshOps.Generative.cpp's detach helper -- instead of letting
    // Tracktion's own raw transport.stop() land the take unstamped.
    juce::var cmdStopRecording  (const juce::var& args);
    // The stop + landing itself, with no knowledge of the Booth loop. Only
    // cmdStopRecording, loopFinalizeCapture and cmdLoopStop (for a take the loop did not
    // start: recording::loopStopRoute's landTake) call it. Also the ONE place a
    // set_input_monitor deferred mid-take (pendingMonitorModes_, 2026-09-24 finding c) is
    // applied -- every path above funnels through here, so every one of them picks it up.
    juce::var stopRecordingAndLand (const juce::var& args, bool discard);
    // Calls cmdStopRecording and interprets its result: true when the in-flight recording
    // was actually landed (or there was nothing in flight to land); false with outReason
    // filled otherwise. Shared by cmdSetTransport's action-based AND loop-toggle stops, and
    // by every offline-render detach (export_audio, export_stems, export_clip_consolidated,
    // the bounce/freeze) --
    // every place that must not let Tracktion's OWN transport.stop() (a loop toggle's
    // stopIfRecording, an offline render's device detach) land a take without our stamp.
    bool finalizeInFlightRecordingOrFail (juce::String& outReason);
    // Take lanes (audio): expose Tracktion's native take tree — list/select/keep.
    juce::var cmdListTakes      (const juce::var& args);
    juce::var cmdSetCurrentTake (const juce::var& args);
    // Pro Tools playlist comping: split at absolute timeline bounds and switch
    // only the middle segment to the requested take. One undo transaction.
    juce::var cmdPromoteTakeRegion (const juce::var& args);
    juce::var cmdKeepTake       (const juce::var& args);
    juce::var cmdMarkTake       (const juce::var& args);
    juce::var cmdSetMasterVolume (const juce::var& args);
    juce::var cmdSetMasterPan    (const juce::var& args);
    // Master-bus plugins — hosts plugins (limiter, bus EQ, …) on the master output via
    // getMasterPluginList(), mirroring the per-track plugin commands below one level up
    // (no trackId — the master bus is the session's one mix bus, same posture as
    // set_master_volume/set_master_pan above).
    juce::var cmdLoadMasterPlugin      (const juce::var& args);
    juce::var cmdLoadMasterBuiltin     (const juce::var& args);
    juce::var cmdRemoveMasterPlugin    (const juce::var& args);
    juce::var cmdReorderMasterPlugin   (const juce::var& args);
    juce::var cmdSetMasterPluginParam  (const juce::var& args);
    juce::var cmdBypassMasterPlugin    (const juce::var& args);
    juce::var cmdOpenMasterPluginEditor (const juce::var& args);
    // Wave 9 — channel metering
    juce::var cmdEnableTrackMeter  (const juce::var& args);
    juce::var cmdDisableTrackMeter (const juce::var& args);
    juce::var cmdEnableAllMeters   (const juce::var& args);
    // Wave 8 — sends / returns / aux buses
    juce::var cmdCreateBus      (const juce::var& args);
    juce::var cmdAddSend        (const juce::var& args);
    juce::var cmdSetSendLevel   (const juce::var& args);
    juce::var cmdSetSendMute    (const juce::var& args);
    juce::var cmdSetSendPan     (const juce::var& args);
    juce::var cmdSetSendPreFader (const juce::var& args);
    juce::var cmdRemoveSend     (const juce::var& args);
    juce::var cmdRemoveBus      (const juce::var& args);
    juce::var cmdRenameBus      (const juce::var& args);
    juce::var cmdGetClipPeaks   (const juce::var& args);
    juce::var cmdFilePeaks      (const juce::var& args);   // peaks for an un-imported file (read-only)
    // Stage 3 — VST3 hosting + MIDI
    juce::var cmdListPlugins    (const juce::var& args);
    juce::var cmdListBuiltins   (const juce::var& args);
    juce::var cmdLoadPlugin     (const juce::var& args);
    juce::var cmdLoadBuiltin    (const juce::var& args);
    // DRM-001 — drum instruments: a working sampler+kit, per-pad sample assignment,
    // and the track-type flag a drum track binds to (see Ids.h trackType).
    juce::var cmdSetTrackType   (const juce::var& args);
    juce::var cmdLoadDrumKit    (const juce::var& args);
    juce::var cmdListPresets    (const juce::var& args);   // read-only preset library scan
    juce::var cmdLoadPreset     (const juce::var& args);   // apply a preset to a track's instrument
    // A track-chain preset ("Mosh Clean Lead v0"): an ordered group of built-in effects
    // applied to ONE explicitly named audio track as ONE undo step. UI-only by design.
    juce::var cmdApplyTrackPreset (const juce::var& args);
    // The user's own track-chain presets: write the track's visible effect chain to the
    // user library, and remove a file from it. File I/O only: no Edit state, no
    // transaction, undoable:false. UI-only.
    juce::var cmdSaveTrackPreset   (const juce::var& args);
    juce::var cmdDeleteTrackPreset (const juce::var& args);
    // This Mac's default chain for a new recording song's Lead vocal or Ad-libs
    // (<presetsUserRoot>/defaults.json). A machine preference: no Edit state, no
    // transaction, undoable:false. UI-only.
    juce::var cmdSetDefaultTrackPreset (const juce::var& args);
    juce::var cmdAssignSample   (const juce::var& args);
    juce::var cmdSetDrumLane    (const juce::var& args);
    // Drum-rack pads: per-pad mixer/identity/choke, and the inverse of assign_sample.
    juce::var cmdSetDrumPad     (const juce::var& args);
    juce::var cmdClearDrumPad   (const juce::var& args);
    juce::var cmdApplyChoke     (const juce::var& args);
    juce::var cmdListDrumKits   (const juce::var& args);
    // W2.2 (produce lane) — read-only scan of the palette-v2 manifest (measured sample
    // library). {manifest?} defaults to MOSH_PALETTE_MANIFEST env or
    // ~/Library/Mosh/palette-v2/manifest.json; missing files drop from the result rather
    // than erroring. UI-only: the loop model never sees command result data, so this feeds
    // the produce-lane preflight/picker directly, never the agent.
    juce::var cmdListPalette    (const juce::var& args);
    juce::var cmdRemovePlugin   (const juce::var& args);
    juce::var cmdReorderPlugin  (const juce::var& args);
    juce::var cmdSetPluginParam (const juce::var& args);
    // A native plugin's CachedValue-only settings (delay length, chorus/phaser, the
    // low/high-pass mode): whitelisted per type, validated, clamped, undoable.
    juce::var cmdSetPluginState (const juce::var& args);
    juce::var cmdBypassPlugin   (const juce::var& args);
    // INS-005 — plugin scan / blocklist / management (NON-undoable: catalog ops,
    // not Edit mutations). rescan persists the catalog; the rest are read-only or
    // catalog-only, so none take a Tracktion transaction.
    juce::var cmdRescanPlugins      (const juce::var& args);   // async catalog re-enumeration (persists)
    juce::var cmdGetPluginBlocklist (const juce::var& args);   // read-only (no log/transaction)
    juce::var cmdUnblockPlugin      (const juce::var& args);   // retry one quarantine (undoable:false)
    juce::var cmdClearPluginBlocklist (const juce::var& args); // catalog-only (undoable:false)
    juce::var cmdBlockPlugin        (const juce::var& args);   // catalog-only (undoable:false)
    // Wave 7 — parameter automation
    juce::var cmdAddAutomationPoint    (const juce::var& args);
    juce::var cmdRemoveAutomationPoint (const juce::var& args);
    juce::var cmdSetAutomationPoint     (const juce::var& args);
    juce::var cmdClearAutomation        (const juce::var& args);
    // G10 — automation RECORDING (v0). set_track_automation_mode arms/disarms a track's
    // record mode (all 4 values stored; only "write" is behavioral, see the design doc);
    // write_automation_curve is a composite bulk-authoring command (DRM-002-style: validate
    // the WHOLE point array before mutating, one undoable transaction).
    juce::var cmdSetTrackAutomationMode (const juce::var& args);
    juce::var cmdWriteAutomationCurve   (const juce::var& args);
    juce::var cmdOpenPluginEditor (const juce::var& args);
    // Out-of-process hosting, S1 (docs/PLUGIN-SANDBOX-DESIGN-2026-12-13.md): undoable:false.
    juce::var cmdRestartPlugin       (const juce::var& args);
    juce::var cmdRestartMasterPlugin (const juce::var& args);
    juce::var cmdSetPluginHosting    (const juce::var& args);
    juce::var restartSandboxedPlugin (const juce::String& name, te::Plugin*, const juce::var& args);
    juce::var pluginHostingToVar();
    void onSandboxStateChanged (juce::AudioPluginInstance&);
    juce::var cmdAddMidiClip    (const juce::var& args);
    juce::var cmdAddDrumPattern (const juce::var& args);  // DRM-002: whole grid, one command
    juce::var cmdTranscribeClip (const juce::var& args);  // audio->MIDI (Basic Pitch)
    juce::var cmdSketchBeatbox  (const juce::var& args);  // Sketch P0: beatbox->drum MoshOps
    juce::var cmdGenerateBeatRecipe (const juce::var& args);
    juce::var cmdAddNote        (const juce::var& args);
    juce::var cmdRemoveNote     (const juce::var& args);
    juce::var cmdSetNote        (const juce::var& args);
    juce::var cmdResolveNoteOverlaps (const juce::var& args);
    juce::var cmdQuantizeNotes  (const juce::var& args);
    juce::var cmdTransformVelocities (const juce::var& args);
    juce::var cmdTransformNotes  (const juce::var& args);
    // Stage 5 — Tier-B generative layer (RenderLayer flow)
    juce::var cmdCreateRenderLayer (const juce::var& args);
    juce::var cmdSetRenderParam   (const juce::var& args);
    juce::var cmdRenderLayer      (const juce::var& args);
    juce::var cmdCompileRender     (const juce::var& args);  // loose instruction → validated render envelope (generative-only v1)
    // Render a single clip's instrument output (its track, over [startSec,endSec]) to a
    // WAV — the auto-bounce that lets generative render layers run on MIDI/drum clips
    // (the model is audio→audio). Offline, synchronous, mirrors cmdExportAudio's render.
    bool bounceClipToWav (te::Clip& clip, double startSec, double endSec, const juce::File& destWav);
    // Render a WHOLE track's output (all its clips through the track's instrument+FX
    // chain, no master bus) over [startSec,endSec] — the Live-12 Bounce primitive
    // (Bounce Track in Place / Bounce to New Track). Same offline path as the clip form.
    bool bounceTrackToWav (te::Track& track, double startSec, double endSec, const juce::File& destWav);
    juce::var cmdBounceTrack (const juce::var& args);
    juce::var cmdFreezeTrack (const juce::var& args);
    juce::var cmdUnfreezeTrack (const juce::var& args);
    // The shared offline-render body behind both bounce wrappers (nullptr = all clips).
    bool bounceRenderToWavImpl (te::Track& track, double startSec, double endSec, const juce::File& destWav,
                                const juce::Array<te::Clip*>* onlyTheseClips);
    // Before an offline render: waits (bounded, servicing the message loop) until every
    // background-generated file the render will read for these tracks' audio clips exists
    // (warp proxies, reversed sources, decoded copies), starting any that never started.
    // "" when ready, else a per-clip error. nullptr/empty onlyTheseClips = every clip.
    juce::String prepareRenderSources (const juce::Array<te::Track*>& tracks,
                                       const juce::Array<te::Clip*>* onlyTheseClips);
    // Why the last bounceRenderToWavImpl failed, for the bounce/freeze command's error.
    juce::String lastBounceError_;
    juce::var cmdCancelRender     (const juce::var& args);
    juce::var cmdAcceptRender     (const juce::var& args);
    juce::var cmdRejectRender     (const juce::var& args);
    juce::var cmdResetRenderLayer (const juce::var& args);   // wave clips: restore the pre-render source (undo the in-place apply)
    juce::var cmdBypassLayer      (const juce::var& args);
    juce::var cmdFreezeLayer      (const juce::var& args);
    juce::var cmdUnfreezeLayer    (const juce::var& args);
    juce::var cmdBounceLayerToClip(const juce::var& args);
    juce::var cmdRemoveRenderLayer(const juce::var& args);
    juce::var cmdListColors       (const juce::var& args);
    juce::var cmdListLoras        (const juce::var& args);
    juce::var cmdPromoteLoraCheckpoint (const juce::var& args);
    // LoRA Lab — render ONE audition take from an arbitrary adapter stack. Unlike
    // render_layer this is not clip-parented and creates no MOSH_RENDERLAYER: the
    // whole point is to hear a checkpoint that has not been kept (and may never
    // be) without attaching it to the arrangement. Async; emits `lab_take`.
    juce::var cmdRenderLoraTake   (const juce::var& args);
    juce::var cmdListTransformTargets (const juce::var& args);   // Route B discovery
    juce::var cmdListRaveModels   (const juce::var& args);       // Lane B — RAVE model browser (non-gated fs scan)
   #if MOSH_HAVE_ANIRA
    // Route C.2 — real-time RAVE insert (built only with anira+LibTorch).
    juce::var cmdAddRaveInsert    (const juce::var& args);
    juce::var cmdSetRaveParam     (const juce::var& args);
    juce::var cmdLoadRaveModel    (const juce::var& args);
    juce::var cmdResetRave        (const juce::var& args);
   #endif
    // Stage 6 — consolidation
    juce::var cmdExportAudio      (const juce::var& args);
    // G7 — per-track stem export, one file per visible/non-empty audio track, all
    // sharing the SAME {0, editLength} render window (the "common zero point": every
    // stem is the same length and re-imports aligned). Mirrors cmdExportAudio's
    // resolution/render machinery but loops tracks like bounceClipToWav. NON-undoable
    // read/render (no ValueTree mutation besides the harmless logicalid backfill
    // already used all over the snapshot path).
    juce::var cmdExportStems      (const juce::var& args);
    // IMP-001 — render ONE clip, from edit time zero to the clip's end, into a WAV:
    // the leading silence is embedded, so the file drops onto ANY DAW's timeline at
    // bar 1 and the clip lands where it sat in Mosh (Re-Imagine's Import Take, a plain
    // drag into Live). The clip's track chain applies; the master does not. Same
    // rate/bit-depth defaults as export_audio (project setting, else device rate).
    juce::var cmdExportClipConsolidated (const juce::var& args);
    // cmdExportStems helper: a genuinely clip-less track (includeEmpty:true) can't be
    // expressed via Renderer::Parameters::allowedClips (an EMPTY array means "no filter",
    // i.e. ALL clips — there is no way to ask the renderer for "zero clips"). So a stem for
    // such a track is written directly as digital silence at the common-zero-point length,
    // bypassing te::Renderer entirely. See the comment in cmdExportStems for the full story.
    bool writeSilentStemFile (const juce::File& dest, juce::AudioFormat* format, int bitDepth,
                              double sampleRate, double lengthSeconds);
    // Wave: settings — audio device picker + project lifecycle (both NON-undoable)
    juce::var cmdListAudioDevices (const juce::var& args);   // read-only (no log/transaction)
    juce::var cmdListMidiInputs   (const juce::var& args);   // read-only MIDI-input enumeration (CTL-001)
    juce::var cmdGetCommandLog    (const juce::var& args);   // read-only (reads mosh-log.jsonl; NOT logged)
    void invalidateCommandLogCache();
    void refreshCommandLogCacheIfNeeded (const juce::File& file);
    juce::var cmdSetAudioDevice   (const juce::var& args);   // machine preference (undoable:false)
    juce::var cmdRetryAudioDevice (const juce::var& args);   // AUD-017 recovery (undoable:false)
    juce::var cmdSetBufferSize    (const juce::var& args);   // thin wrapper over set_audio_device
    juce::var cmdSetAudioThreads  (const juce::var& args);   // PRF-001 multicore pref (undoable:false)
    juce::var cmdListDirectory    (const juce::var& args);   // BRW-001 read-only file browse (no log/transaction)
    juce::var cmdAuditionFile     (const juce::var& args);   // standalone file preview (transient, no undo/log)
    juce::var cmdStopAudition     (const juce::var& args);
    juce::var cmdNewProject       (const juce::var& args);   // replaces the Edit (undoable:false)
    juce::var cmdOpenProject      (const juce::var& args);   // replaces the Edit (undoable:false)
    juce::var cmdOpenRecent       (const juce::var& args);   // open by recent-list index (undoable:false)
    // Shared Edit-swap body for open_project / open_recent (one mutation path). Caller
    // pre-validates the file exists; commandName tags the log + result envelope.
    juce::var openProjectFile     (const juce::File& file, const juce::var& args, const char* commandName);
    juce::var cmdSaveAs           (const juce::var& args);   // persists + re-points (undoable:false)
    juce::var cmdRenameProject    (const juce::var& args);   // the song title: save under a new sibling name, old file to the Trash (undoable:false)
    // PRJ-008 — per-project format / time-base intent (undoable:false preference,
    // stored on a MOSH_PROJECT child of the Edit tree; saves/reloads with the edit).
    juce::var cmdSetProjectSettings (const juce::var& args);
    // KEY-001 — the project's musical key (tonic + mode), same MOSH_PROJECT node as
    // the format intent. NON-undoable preference (cmdSetProjectSettings template);
    // validated against the voice.js NOTE_PC/SCALES domains; feeds the snapshot
    // (session.project.key) + the RenderLayer fingerprint (a key change = cache MISS).
    juce::var cmdSetKey (const juce::var& args);
    // G2b — count-in / pre-roll bars before recording, same MOSH_PROJECT node +
    // NON-undoable-preference template as cmdSetKey. Domain {0,1,2} validated by
    // mosh::countin::isValidBars (state/CountIn.h); applyCountInToEdit() syncs the
    // live Edit's real tracktion_engine pre-roll (te::Edit::setCountInMode) so the
    // setting is ENGINE-WIRED, not just stored.
    juce::var cmdSetCountIn (const juce::var& args);
    // REC-001 — how a live MIDI take behaves (overdub/replace/record-quantise/punch) and
    // how far Capture can reach back. Same MOSH_PROJECT node + NON-undoable-preference
    // template as cmdSetCountIn, and for the same reason: three of the five live on
    // te::MidiInputDevice, which does not exist until an audio device is open.
    // applyRecordOptionsToDevices() is what makes them real. See MoshOps.Record.cpp.
    juce::var cmdSetRecordOptions (const juce::var& args);
    // REC-001 — Ableton's Capture MIDI: turn what you just played, while NOT recording,
    // into clips (te::EditPlaybackContext::applyRetrospectiveRecord). The one command in
    // this group that IS an Edit mutation, so unlike its neighbours it is undoable.
    juce::var cmdCaptureMidi (const juce::var& args);
    // ── MOSHI-LOOP — the phone-pad / Booth recording loop (MoshOps.Loop.cpp) ─────
    // The REAPER-parity "Put Me In / Keep / Again / Review / Play All / Stop" loop an
    // iPhone in the live room and the desktop Booth both drive. loop_state is the read the
    // pad polls; loop_setup is one undoable track insert; the four cursor commands are
    // NON-undoable project preferences (the cmdSetCountIn template); the six transport
    // verbs are recording LIFECYCLE, so — like stop_recording — they take no transaction of
    // their own and degrade gracefully (ok + applied:false + reason) with no audio device.
    // loop_keep and loop_again each open ONE undoable transaction for the clip they move.
    juce::var cmdLoopState    (const juce::var& args);   // read (never logged); adopts unstamped passes
    juce::var cmdLoopSetup    (const juce::var& args);   // one txn for the takes-track insert (undoable:false log)
    juce::var cmdLoopRecord   (const juce::var& args);   // lifecycle
    juce::var cmdLoopKeep     (const juce::var& args);   // lifecycle + one undoable txn
    juce::var cmdLoopAgain    (const juce::var& args);   // lifecycle + one undoable txn
    juce::var cmdLoopHear     (const juce::var& args);   // lifecycle
    juce::var cmdLoopPlayAll  (const juce::var& args);   // lifecycle
    juce::var cmdLoopStop     (const juce::var& args);   // lifecycle; never an error; ends ANY recording (recording::loopStopRoute)
    juce::var cmdLoopNavigate (const juce::var& args);   // non-undoable preference
    juce::var cmdLoopHome     (const juce::var& args);   // non-undoable preference
    juce::var cmdLoopLeadIn   (const juce::var& args);   // non-undoable preference
    // LAT-001 — measured round-trip latency calibration (ported from Moshpit M005/M006).
    // { action: start | status | apply | cancel | clear }. `start` detaches the Edit from
    // the device (the export render's exclusivity dance), plays a sweep through the
    // output while capturing the input inside ONE device-callback clock, and the timer
    // polls completion; the result persists as MACHINE state on MoshEngine and only its
    // RESIDUAL over the device-reported latency reaches Tracktion. Non-undoable, not
    // agent-callable (needs a human at the mic). See MoshOps.Record.cpp.
    juce::var cmdCalibrateLatency (const juce::var& args);
    // MIX-008 — group (submix) tracks: a te::FolderTrack created asSubmix=true sums
    // its children through a SummingNode + its own plugin chain (engine-proven).
    juce::var cmdCreateGroupTrack (const juce::var& args);   // undoable (one transaction)
    juce::var cmdUngroupTrack     (const juce::var& args);   // undoable (hoists children, deletes group)
    // RTG-001/002 — per-track input choice + output routing over the engine's own
    // machinery (WaveInputDevice-per-pair + te::TrackOutput).
    juce::var cmdListWaveInputs   (const juce::var& args);   // read-only (no log/transaction)
    juce::var cmdSetTrackInput    (const juce::var& args);   // monitoring preference (undoable:false)
    juce::var cmdListTrackOutputs (const juce::var& args);   // read-only (no log/transaction)
    juce::var cmdSetTrackOutput   (const juce::var& args);   // undoable (TrackOutput is Edit-UM-bound)
    // SES-001 — the tempo MAP: tempo / time-sig changes over time (step changes,
    // curve=1.0; the engine's TempoSequence does the math + playback natively).
    juce::var cmdInsertTempoChange   (const juce::var& args); // undoable (optional curve)
    juce::var cmdSetTempoCurve       (const juce::var& args); // undoable (ramp shape N -> N+1)
    juce::var cmdRemoveTempoChange   (const juce::var& args); // undoable (index>0)
    juce::var cmdInsertTimeSigChange (const juce::var& args); // undoable
    juce::var cmdRemoveTimeSigChange (const juce::var& args); // undoable (index>0)
    // Stage 7 — rights-cleared type-beat LoRA training + rights registry. Catalog/
    // job ops (NON-undoable: they touch the rights registry + the training service,
    // not the Edit), so none take a Tracktion transaction.
    juce::var cmdImportTrainingSource   (const juce::var& args);
    juce::var cmdListTrainingSources    (const juce::var& args);
    juce::var cmdApproveTrainingSource  (const juce::var& args);
    juce::var cmdBuildTrainingCorpus    (const juce::var& args);
    juce::var cmdSubmitTrainingJob      (const juce::var& args);
    juce::var cmdTrainingJobStatus      (const juce::var& args);
    juce::var cmdCancelTrainingJob      (const juce::var& args);
    juce::var cmdImportLoraAdapter      (const juce::var& args);

    // The MOSH_PROJECT child of eng.edit().state, created (empty) on first read so
    // callers always get a valid tree. Pure storage accessor — no logging/transaction.
    juce::ValueTree projectSettingsTree();
    // The resolved { sampleRate, bitDepth, timeBase, key } block: the stored project
    // INTENT where set, falling back to the live device readout when a field is
    // unset (timeBase falls back to "seconds"). Used by the snapshot + cmd result.
    juce::var projectSettingsToVar();
    // G2b — re-applies the stored countInBars preference to the LIVE Edit's real
    // tracktion_engine pre-roll (te::Edit::setCountInMode). Called from
    // cmdSetCountIn (immediate effect) and from cmdSetTransport's "record" branch
    // (so recording always honors the CURRENT project setting even across a
    // save/reload that swapped in a different Edit instance). Cheap + headless-safe
    // (writes engine property storage, no audio device required).
    void applyCountInToEdit();
    // CAP-TRN-005 — the resolved click block { enabled, level, levelMin, levelMax,
    // emphasizeBars, recordingOnly, outputDevice, outputDeviceResolved,
    // defaultOutputDevice, soundBig, soundSmall, midiNoteBig, midiNoteSmall }, read
    // straight off tracktion_engine's own click surface. Every field always present.
    // outputDevice is the RAW stored intent and outputDeviceResolved is what the engine
    // will really use — they differ whenever the stored device is not currently present.
    juce::var clickSettingsToVar();
    // REC-001 — the resolved { overdub, replaceExisting, quantize, quantizeLabel,
    // punchInOut, retrospectiveSeconds } block. Every field always present (a UI that
    // has to tell "false" from "missing" renders a toggle in a third, wrong state).
    juce::var recordOptionsToVar();
    // REC-001 — pushes the stored record-option intent into whatever MIDI input devices
    // exist RIGHT NOW, plus te::Edit::recordingPunchInOut. Called on set, on
    // record-start and on project load, so a controller plugged in AFTER the setting was
    // made still honours it. A complete no-op headless (no devices to write to).
    void applyRecordOptionsToDevices();

    // ── MOSHI-LOOP internals (MoshOps.Loop.cpp) ──────────────────────────────────
    /** The whole loop as the phone sees it: {projectId, host, engaged, leadTrackId,
        takesTrackId, transport, phase, listening, currentId, lastId, reviewId,
        auditionedId, contributions[], phoneConnected, phoneSeenMs, blockReason}. It
        reports phoneConnected rather than leaving the UI to compare phoneSeenMs (a
        boot-relative Time::getMillisecondCounterHiRes reading) against a clock of its
        own. Pure READ — it never
        adopts, stamps or emits, so snapshot() can embed it and every command can use it
        for the authority handshake without mutating the thing it is fingerprinting. */
    juce::var loopStateVar();
    /** Stamps identity (pass id / entry / order, null UndoManager) onto any wave clip on
        LEAD or TAKES that does not have it yet — the same backfill idiom as
        mosh::takeidentity::backfill. Called by loop_state, so a clip dragged in by hand
        becomes a contribution the phone can name. */
    void loopAdoptUnstampedClips();
    /** The clip carrying this pass id, anywhere in the edit, or nullptr. */
    te::Clip* loopFindContribution (const juce::String& passId);
    te::AudioTrack* loopLeadTrack();
    te::AudioTrack* loopTakesTrack();
    /** What a loop start did to the record targets: where the pass records (`trackId` is
        the Takes lane, `deviceID` its wave input) and which tracks lost their wave arm to
        make Takes the only one. `trackId` is empty when nothing was claimed. */
    struct LoopClaim { juce::String trackId, deviceID; juce::StringArray disarmed; };
    /** Makes the Takes lane the SOLE wave record target (recording::planLoopClaim): every
        other wave arm comes off, Takes is targeted and armed on the planned input, and the
        monitor mode follows a retarget. MIDI arms are left alone. A strict no-op -- no
        writes, no log lines -- when Takes already is the sole target, which is what every
        Keep / Again restart sees. Returns false with `reason` when Takes has no usable
        input; nothing is changed in that case. */
    bool loopClaimRecordTarget (LoopClaim& claim, juce::String& reason);
    /** Starts a capture at startQn. `bypassCountIn` is what makes Keep and Again feel
        continuous: the producer is already playing, so the pre-roll would be an
        interruption. Claims the Takes lane first (loopClaimRecordTarget), then VERIFIES the
        start: the transport is recording and the Takes input is recording. Returns false
        (with `reason` filled) when nothing could roll — no audio device, no usable input,
        a start that did not take — and mints NO pass in that case. */
    bool loopStartCapture (double startQn, bool bypassCountIn, juce::String& reason, LoopClaim& claim);
    /** Stamps a loop result with what the start did: data.recordTarget {trackId, deviceID}
        when it is rolling, data.disarmed [trackId...] when the claim disarmed anything. */
    void loopStampClaim (juce::DynamicObject& data, const LoopClaim& claim, bool rolling);
    /** Plays (never records) from startQn. Same graceful-false contract as above. */
    bool loopStartPlayback (double startQn, juce::String& reason);
    /** `strayTrackName`: a take landed, but on this track instead of Takes (landed stays
        false). Unreachable while the claim holds; Keep / Again name it instead of saying
        "Nothing was captured" (recording::loopLandingError). */
    struct LoopFinalized { bool landed = false; juce::String passId; juce::String clipId; juce::var stopResult;
                           juce::String strayTrackName; };
    /** Lands the current capture: a FRESH transaction, then the stop (stopRecordingAndLand
        with `stopArgs`, whose result is returned as stopResult), then identity on whatever
        landed and the "only the newest unkept take is audible" mute pass. */
    LoopFinalized loopFinalizeCapture (const juce::var& stopArgs = juce::var());
    /** A pass is in flight only while the transport is recording it. A stop that never
        reaches cmdStopRecording -- export/stems/bounce detaching the Edit, Tracktion's own
        stopIfRecording on a loop toggle, a device drop -- lands the take unstamped and leaves
        loopCurrent_ naming a capture that is gone; the next ordinary take would then be
        finalized AS that pass (its id, its entry bar). Forgets such a capture; returns true
        when it did. Called at the top of cmdSetTransport, cmdStopRecording and cmdLoopStop:
        the commands that can start an ordinary take or end one. The loop_* starts
        (loop_record, loop_keep, loop_again) do not need it -- loopStartCapture overwrites
        loopCurrent_ when it rolls -- and their results name the capture through
        loopCurrentIdVar(), which ignores a stale pass. loop_hear / loop_play_all only play. */
    bool loopForgetStaleCapture();
    /** The pass id of the capture in flight, or void: loopCurrent_ only while the transport
        is recording. The one gate behind snapshot.loop's / loop_state's currentId and the
        currentId of every loop_* result, so a start that did not roll never names a pass. */
    juce::var loopCurrentIdVar();
    /** Records that the pad polled (or that its last poll has aged out) and emits once on
        the transition — never per poll. Called from loop_state and from snapshot(). */
    void loopRefreshPhonePresence (bool polled);
    double loopQnToSeconds (double qn);
    double loopSecondsToQn (double seconds);
    int    loopQnToBar (double qn);          // 1-based, as displayed
    double loopBarToQn (int bar);            // 1-based bar → quarter notes
    /** "" when the request may proceed, else the one sentence the phone shows. Stop is
        deliberately looser than the rest (phoneloop::compatibleAuthority's stopOnly). */
    juce::String loopAuthorityRefusal (const juce::String& command, const juce::var& args);
    /** "" when the cursor commands may proceed; the stopped-only refusal while rolling. */
    juce::String loopMovingRefusal();
    /** The phone's own requestId when it sent one (so a retried POST and its receipt name
        the SAME action), else a fresh id for a desktop press. */
    juce::String loopActionId (const juce::var& args);
    /** "Part N" for a pass id, or "that take" — receipt copy, never an identifier. */
    juce::String loopLabelFor (const juce::String& passId);
    /** Stamps actionId + the human `detail` onto a loop result. Every loop command's
        result carries both: the endpoint keys its receipt ledger on one and shows the
        other verbatim. */
    juce::var loopOk (const juce::String& command, juce::DynamicObject* data,
                      const juce::String& actionId, const juce::String& detail);
    /** The ONE write path behind loop_navigate / loop_home / loop_lead_in: null-UM
        preference write, markDirty, undoable:false log, emit — the cmdSetCountIn template. */
    juce::var loopWriteCursor (const juce::String& command, const juce::var& args,
                               const juce::var& listeningQn, const juce::var& leadQn);
    /** Friends round 2: a Mac seek that moved the insert marker also moves the loop's
        listening start (and entry), so Record starts where the producer put the playhead.
        Null UndoManager, no transaction (a preference, the loopWriteCursor posture);
        markDirty + snapshot_invalidated + "loop" only when the value changed. A no-op
        while recording or with no loop pair (recording::loopCursorFollowsSeek). */
    void loopFollowSeek (double seconds);
    /** One recorded pass, in flight. Cleared by finalize and by a project replacement. */
    struct LoopCapture { juce::String passId; double entryQn = 0; bool active = false; };
    LoopCapture  loopCurrent_;
    /** 2026-09-24 finding c — a set_input_monitor received while the transport is recording
        is deferred here (te::InputDevice::getDeviceID() -> the requested MonitorMode, as
        int) rather than applied immediately: InputDevice::setMonitorMode's own
        restartAllTransports() would call stopIfRecording() and land the take out from under
        the producer. Applied inside stopRecordingAndLand, the one place that knows a
        recording just actually ended, so every path that ends one picks it up. A later
        request for that device that applies at once (its mode already matches) removes the
        entry, so the latest request always wins. Cleared (not applied) on a project
        replacement, same as loopCurrent_ above: it was tied to a recording in an Edit that
        is now gone. */
    juce::HashMap<juce::String, int> pendingMonitorModes_;
    /** A set_input_monitor for a track NO input feeds yet (a reopened project before the
        first arm; an output fallback that closed the input): track itemID -> the requested
        MonitorMode, as int. Monitor mode belongs to the input DEVICE, and there is none to
        write it on, so the request is kept and written the moment an input lands on the
        track (arm_track, set_track_input, the loop's claim -- before anything rolls). Until
        then the snapshot reports it as the track's monitor mode. Without this the speaker
        guard's "off" was dropped with "no input device", and the next arm or loop start
        opened a live microphone into the loudspeakers. Cleared on a project replacement. */
    juce::HashMap<juce::String, int> queuedMonitorModes_;
    /** The queued mode for `track` (or, on the vocal loop's pair, for its partner lane: one
        microphone), if any. */
    std::optional<int> queuedMonitorModeFor (te::AudioTrack& track);
    /** Writes the queued mode for `track` onto `instance`'s device and forgets it. Deferred
        like any other monitor change while a take rolls. A MIDI input has no monitoring. */
    void applyQueuedMonitorMode (te::AudioTrack& track, te::InputDeviceInstance& instance);
    /** Writes every queued mode whose track (or pair partner) has a wave input by now.
        The three commands that put an input on a track apply their own; this catches an
        input that arrived another way -- a playback context rebuilt from the Edit's saved,
        still-armed destinations (Play or Record on a reopened project). Called after every
        outermost command, before set_transport record rolls, and from the idle timer.
        True when anything was written or deferred. */
    bool flushQueuedMonitorModes();
    /** The other lane of the vocal loop's Lead / Takes pair, or nullptr. */
    te::AudioTrack* loopPairPartner (te::AudioTrack& track);
    /** The AutoTune on the pair's other lane that a Detune written on `plugin` is written to
        as well, or nullptr (MoshOps.Plugins.cpp). */
    te::Plugin* linkedDetuneTuner (te::AudioTrack& track, te::Plugin& plugin, const te::AutomatableParameter& param);
    /** The Detune (cents) a NEW AutoTune on `track` starts at: the one on the pair's other
        lane. Empty when that lane has no AutoTune or its Detune is automated. */
    std::optional<float> pairDetune (te::AudioTrack& track);
    /** "blocked: locked by ..." when a multiplayer peer holds `track`'s lock, else empty.
        For Unguarded commands that reach a track they were not named with. */
    juce::String peerLockRefusal (te::Track* track);
    juce::String loopAuditionedId_;                              // the pass Review is soloing, if any
    bool loopCountingInLastTick_ = false;                        // timerCallback: the count-in's falling edge
    /** Per-PROCESS identity: a reload or a relaunch means the phone's authority is stale
        even when the project id is unchanged. */
    juce::String loopHostEpoch_ { juce::Uuid().toString() };
    double loopPhoneSeenMs_ = 0.0;
    bool   loopPhoneConnected_ = false;
    // LAT-001 — the resolved snapshot block { state, frames, sampleRate, ms, confidence,
    // measuredAt, inputDevice, outputDevice, method, deviceReportedSamples, appliedMs,
    // applied, stale, error }. Every key always present (the UI renders it cold).
    juce::var latencyCalibrationToVar();
    // LAT-001 — timer hook: deregisters the finished sweep, measures off the audio
    // thread, persists, re-attaches the Edit, emits. A bool test when nothing runs.
    void pollLatencyCalibration();

    // SEC-001 — the MOSH_SECTIONS container as a snapshot array (read-only; never
    // creates the tree). Each entry: { id, name, startBeat, endBeat, color? }.
    juce::var sectionsToVar();
    juce::var annotationsToVar();

    // LYR-001 — a track's MOSH_LYRICSHEET as a snapshot object (read-only; never
    // creates the tree). { id, grid, language, topic, mood, explicit, rhymeStrictness,
    // specVersion, lines:[{ index, role, seedText, text, syllableTarget, syllableTol,
    // stress, rhymeGroup, rhymeStrictness, locked, sectionId, status }] }, or a null
    // var when the track has no sheet.
    juce::var lyricSheetToVar (te::AudioTrack& t);
    // LYR-L2 — the constraint spec (§5) the generation service consumes, built from a
    // track's sheet (sheet-level + per-line fields + a {index:regen} object).
    juce::var lyricSpecForTrack (te::AudioTrack& t);
    juce::var lyricRegenForTrack (te::AudioTrack& t);
    // Shared body for complete/fill/next/regenerate — builds the spec, runs the service
    // (inline for wait:true, else off-thread + callAsync), lands proposals as a JSON blob
    // on each line node, emits snapshot_invalidated. `epoch` guards a cancelled async land.
    juce::var runLyricGeneration (const juce::String& cmdName, const juce::String& mode,
                                  const juce::String& trackId, int lineIndex, int afterIndex,
                                  const juce::var& args);
    int lyricGenEpoch_ = 0;  // bumped by cancel_lyric_job; a stale async land is skipped
    int compileEpoch_  = 0;  // compile_render: a superseding compile skips an earlier stale async land

    // KEY-001 — the default musical key surfaced in the snapshot before any set_key
    // (A/minor — matches the voice's neutral A4 tonic + SCALES.minor in voice.js).
    static const char* const kDefaultKeyTonic;
    static const char* const kDefaultKeyMode;

    juce::ValueTree findRenderLayer (const juce::String& clipId);
    // upstreamOverride: when non-empty, use it as the upstream hash instead of MD5(inputWav).
    // Wave clips hash their staged audio; MIDI/drum clips pass a stable source signature
    // (notes + instrument/FX state) since their bounced audio isn't bit-deterministic.
    juce::String    computeFingerprint (const juce::ValueTree& node, const juce::File& inputWav,
                                        const juce::String& upstreamOverride = {},
                                        const juce::String& lorasKey = {});
    // LoRA rack → fingerprint key ("name=value@sha12:trigger;"), resolved at render
    // time via /loras for the sa3 adapter (name=value only otherwise). false + err on
    // an unknown LoRA name.
    bool            resolveLorasKey (const juce::ValueTree& node, juce::String& lorasKey,
                                     juce::String& err);
    void            finalizeRender (const juce::String& clipId, const juce::File& outputWav,
                                    const juce::File& manifestFile, const juce::String& cacheKey,
                                    const juce::String& serviceError = {}, int expectedEpoch = -1);
    // P5 — boundary-quantized swap: a render finishing while the playhead is INSIDE the
    // target clip defers its swap to the next musical boundary (loop wrap when looping,
    // else next bar) so the change lands "when the loop comes around", never mid-phrase.
    // Headless / stopped transport / sing land instantly (hermetic in selftest).
    struct PendingSwap
    {
        juce::File outputWav, manifestFile;
        juce::String cacheKey;
        int expectedEpoch = -1;
        double boundarySec = 0.0;   // land when the playhead reaches/wraps past this
        double armedPosSec = 0.0;   // last observed position (wrap detection)
    };
    struct SwapTimer : juce::Timer
    {
        explicit SwapTimer (MoshOps& o) : ops (o) {}
        void timerCallback() override { ops.pollPendingSwaps(); }
        MoshOps& ops;
    };
    std::map<juce::String, PendingSwap> pendingSwaps;   // clipId → latest finished render
    std::unique_ptr<SwapTimer> swapTimer;
    void            applyFinalizedRender (const juce::String& clipId, const juce::File& outputWav,
                                          const juce::File& manifestFile, const juce::String& cacheKey);
    bool            shouldDeferSwap (const juce::String& clipId, double& boundarySec, double& posSec);
    void            pollPendingSwaps();

    // Phase 3 — reactive auto-re-render. reactiveTouch(clipId) bumps the layer's reactiveEpoch and
    // (debounced) fires a background re-render when an applied render is live (wave in-place or MIDI
    // beneath) and reactive is enabled; reactiveTouchTrack re-touches every applied clip on a track
    // (an instrument/FX edit changes a MIDI bounce). Message-thread only.
    void            reactiveTouch (const juce::String& clipId);
    void            reactiveTouchTrack (const juce::String& trackId);
    int             reactiveTrackTouches_ = 0;          // --selftest's view of reactiveTouchTrack
    juce::String    lastReactiveTouchTrack_;
    void            reactiveFire (const juce::String& clipId);
    // Per-clip debounce timers (juce::Timer holds a LambdaTimer defined in the .cpp).
    std::map<juce::String, std::unique_ptr<juce::Timer>> reactiveTimers;
    // Auto-apply a completed render to a WAVE clip in place (the clip's own audio/waveform
    // becomes the render artifact — instant preview). Stores the original source once so
    // reset_render_layer can restore it. Returns false for non-wave clips / missing artifact
    // (caller falls back to the legacy lane-landing path). Message-thread only; undoable txn.
    bool            applyRenderInPlace (const juce::String& clipId, juce::ValueTree node,
                                        const juce::File& artifact, const juce::String& cacheKey);
    // Phase 2 — auto-apply a completed render BENEATH a MIDI/drum clip: land a hidden, full-span
    // looping audio clip on the SAME track and MUTE the source MIDI, so the producer hears the
    // re-imagined audio in place while the editable MIDI stays beneath. A re-render HOT-SWAPS the
    // hidden clip's source (no structural churn). Returns false for wave clips / sub-region renders
    // / missing artifact (caller falls back to applyRenderInPlace or the legacy lane). Message-thread
    // only; the first apply is one undoable txn (undo == reset_render_layer).
    bool            applyRenderBeneathMidi (const juce::String& clipId, juce::ValueTree node,
                                            const juce::File& artifact, const juce::String& cacheKey);

    // ── Lane A — render-ahead ("Live") ───────────────────────────────────────────
    // Transport-driven progressive re-imagine. While a Live-armed WAVE clip plays, render the clip
    // in windows FROM the playhead forward, incrementally stitch the completed windows (service
    // /stitch_windows, 1ms crossfade — owner-tuned), and repoint the clip's source to the growing
    // file: the re-imagined "train track" fills in ahead of the playhead. The stitched file's prefix
    // is byte-stable (appending a window never perturbs earlier seams), so the region the playhead is
    // reading never changes across a repoint — no glitch. A knob change bumps `epoch`, discarding
    // in-flight/stale windows and re-laying from the current playhead forward with the new params.
    // Message-thread only; each window render polls on a background thread and marshals completion
    // back via callAsync. Wave-clip only in v1 (MIDI/drum keep the existing whole-clip beneath path).
    struct RenderAhead
    {
        bool         active = false;         // a clip is armed + the scheduler is live
        juce::String clipId, layerId;
        int          epoch = 0;              // bumped on arm / param-change; a completed window with a stale epoch is dropped
        double       winLen = 8.0;           // per-window seconds (the SA3 single-render window)
        double       clipStart = 0.0, clipEnd = 0.0, srcOffset = 0.0;  // clip position on the timeline + source read offset
        double       lastPlayheadSec = 0.0;  // most recent tick position (drives the current-window + re-lay origin)
        juce::File   sourceFile;             // the PRISTINE original this clip re-imagines from
        juce::File   jobDir;                 // renders/<layerId>/live/
        juce::String adapter;                // "stable_audio3" | "fake" (frozen from the node at arm)
        juce::var    jobParams;              // the render params (prompt/seed/nl/colors/loras/...) rebuilt on each param-change
        int          numWindows = 0;
        int          nextWindow = 0;         // next window index to render
        int          growSeq = 0;            // render_ahead_<n>.wav sequence (a fresh name forces Tracktion to re-open the source)
        bool         rendering = false;      // a window render is in flight (MLX is serial — one at a time)
        bool         originalCaptured = false;
        int          lookahead = 2;          // render up to (current window + lookahead) — bounds wasted work before a likely knob change
        std::vector<juce::File> windows;     // completed window output files, indexed by window number (empty File = not done)
    } renderAhead_;

    juce::var       cmdRenderAheadArm  (const juce::var& args);   // arm/disarm the Live scheduler on a clip (UI "Live" toggle)
    juce::var       cmdRenderAheadTick (const juce::var& args);   // explicit clock tick (a run-script drives a simulated playhead, wait:true renders inline)
    void            renderAheadTick    (double playheadSec);      // advance the scheduler for a playhead position (GUI: async)
    void            renderAheadStartWindow (int k);               // async: submit window k + poll on a bg thread → callAsync placement
    bool            renderAheadSubmitWindow (int k, int epoch, juce::String& jobId, juce::File& outFile, juce::File& manifest);  // stage + submit (shared)
    bool            renderAheadWindowDone  (int k, int epoch, const juce::File& outFile);  // record + re-stitch + repoint (message thread; returns placed?)
    void            renderAheadParamChanged (const juce::String& clipId);  // knob change → re-lay from the current playhead forward
    void            renderAheadDisarm  ();                        // stop the scheduler (the consolidated file stays as the clip's source)
    juce::var       buildRenderAheadParams (const juce::ValueTree& node) const;  // node → single-window render params (fake/SA3)

    // ── helpers ──
    te::AudioTrack* createAudioTrack (const juce::String& name);
    // Phase 2 — the single shared, instrument-free, snapshot-excluded track that holds the drum/MIDI
    // beneath-render audio (a synth on the source track would silence an audio clip there). Created once.
    te::AudioTrack* findOrCreateHiddenRenderTrack();
    // Shared wave-file insertion path used by import_clip and import_clip_data.
    juce::var       importWaveFileToTrack (const juce::String& command,
                                           const juce::File& file,
                                           const juce::String& clipName,
                                           const juce::String& trackId,
                                           double startSeconds,
                                           const juce::var& logArgs,
                                           bool newTrack = false);
    // Strict target check for import_clip / import_clip_data, run before any file write and
    // before beginTxn: an unresolved trackId, or newTrack together with a trackId, is an
    // error. Returns the error text, or empty when the target is fine.
    juce::String    importTargetError (const juce::String& trackId, bool newTrack);
    te::VolumeAndPanPlugin* ensureVolumePlugin (te::AudioTrack&);
    te::AudioTrack* findTrack (const juce::String& id);
    // MP-003 — cross-peer lookup: scans for the track carrying this moshLogicalId
    // (the identity a peer's structural/commit messages address by), as opposed
    // to findTrack's raw per-engine EditItemID lookup.
    te::AudioTrack* findTrackByLogicalId (const juce::String& logicalId);
    te::FolderTrack* findGroupTrack (const juce::String& id);   // MIX-008 submix folder lookup
    te::Clip*       findClip  (const juce::String& id);
    // True when the track hosts an instrument plugin (external synth or a builtin
    // instrument) — the same test pluginToVar uses for the "isInstrument" flag.
    // arm_track routes live MIDI (not wave) to such tracks (CTL-001).
    bool            trackHasInstrument (te::AudioTrack&);
    // DRM-001 — drum-kit helpers.
    // drumKitDir(): the bundled default kit dir (env MOSH_DRUMKIT_DIR overrides;
    // else Mosh.app/Contents/Resources/drumkits/mosh-kit; else next to the exe).
    juce::File           drumKitDir() const;
    // The library root (one folder per kit) and a named kit inside it.
    juce::File           drumKitsRoot() const;
    // The user's OWN kit library (~/Library/Mosh/kits, one folder per kit, same
    // 8-pad layout) — curated palettes land here (e.g. palette-v2 kits). A named
    // kit in the user library shadows a same-id bundled kit. MOSH_KITS_USER_DIR
    // overrides for tests: JUCE ignores $HOME, so without it a harness run would
    // see — and depend on — the real user library.
    juce::File           drumKitsUserRoot() const;
    juce::File           drumKitDir (const juce::String& kitId) const;
    // Preset library roots (P1 preset seam). Bundled mirrors drumKitsRoot's resolution
    // (env MOSH_PRESETS_DIR → app bundle Resources/presets → exe-sibling presets);
    // user is <user root>/<pluginKey>/ and wins on name collisions (list_presets drops
    // the bundled entry of the same plugin and file stem). The user root resolves:
    // env MOSH_PRESETS_USER_DIR (absolute) → <session dir>/presets-user for every engine
    // that is not the owner's GUI session → ~/Library/Mosh/presets. An override naming
    // the owner's library (or a folder inside it) is ignored outside the owner's session
    // (trackpreset::resolveUserPresetRoot). JUCE ignores $HOME,
    // so without the middle rule a selftest or script would read (and, once presets can
    // be saved, write) the owner's real library.
    juce::File           presetsBundledRoot() const;
    juce::File           presetsUserRoot() const;
    // What defaults.json names for `role` ("lead" | "adlibs"). `stem` is empty when no
    // default is set; `file` is empty when the stem names nothing in the user or bundled
    // track-chain folder (user first); `valid` says the file parses as a track preset.
    struct DefaultTrackChain
    {
        juce::String stem, title, source;   // source: "user" | "bundled"
        juce::File file;
        bool valid = false;
    };
    DefaultTrackChain    defaultTrackChain (const juce::String& role) const;
    int                  trackPresetFaultPoint_ = 0;          // selftest only; see setTrackPresetHooksForSelfTest
    bool                 trackPresetPretendRecording_ = false;
    juce::String         removeTrackPretendRecordingOnto_;     // selftest only; see setRemoveTrackRecordingForSelfTest
    std::function<bool (const juce::File&)> renameTrash_;      // selftest only; see setRenameTrashForSelfTest
    bool                 renamePretendRecording_ = false;      // selftest only; see setRenamePretendRecordingForSelfTest
    /** True while the transport records onto `track` (an input device has it as a target and
        is recording or record-active for it). remove_track refuses then. */
    bool                 isRecordingOnto (te::AudioTrack& track);
    // True when at least one bundled pad is resolvable — guard mutations that load
    // the kit so a missing/broken kit is a clean no-op, not a partial insert/wipe.
    bool                 drumKitAvailable (const juce::String& kitId = {}) const;
    // ensureSampler(): the track's existing te::SamplerPlugin, or a fresh one
    // inserted at the front of the chain (instrument-first).
    te::SamplerPlugin*   ensureSampler (te::AudioTrack&);
    // findSampler(): the track's te::SamplerPlugin if present (never creates one).
    te::SamplerPlugin*   findSampler (te::AudioTrack&) const;
    // samplerToVar(): a sampler plugin entry's `sampler` object {primary, kit?, sounds,
    // limits} (docs/02_MOSHOPS_CONTRACT.md), read from the SOUND children of its persisted
    // state on the message thread; never from the asynchronously loaded sound list, which
    // the audio thread's lock guards. `owner` is the track the plugin is on (nullptr on the
    // master bus); `primary` is whether it is the sampler the pad commands address.
    juce::var            samplerToVar (te::SamplerPlugin&, te::AudioTrack* owner);
    // applyDrumLaneGains(): silence the sampler pads whose GM pitch is muted (or, when
    // any lane is soloed, every pad EXCEPT the soloed ones), and restore a formerly-muted
    // pad to the gain it had before. Only touches pads crossing the mute threshold, so a
    // non-muted pad's custom gain is left alone. Reads the drumMute/drumSolo props.
    // A muted pad's own gain is parked on its SOUND tree (ids::moshPadGainDb) and that
    // property's PRESENCE is the mute flag — mute is never inferred from the gain value,
    // because the engine clamps gains to [-48,+48] and would swallow any sentinel.
    void                 applyDrumLaneGains (te::AudioTrack&);
    // loadDrumKitInto(): clear + load the 8 bundled pads onto a sampler, each
    // mapped to its GM pitch (keyNote==minNote==maxNote) and open-ended. Pumps the
    // sampler's async file load headless. Returns the number of pads loaded.
    int                  loadDrumKitInto (te::SamplerPlugin&, const juce::String& kitId = {});
    // settleSamplers(): bring every sampler's LOADED sound list up to its state now. A
    // te::SamplerPlugin plays from that list, which Tracktion rebuilds only on an
    // AsyncUpdate after any sound edit (load, replace, pad gain/pan/key, reload/open), and
    // an offline render runs on the message thread without dispatching one. Every render
    // entry calls this first; otherwise it plays what the list held before the edit.
    void                 settleSamplers();
    // ensureDefaultInstrument(): if the track has no instrument, auto-load the sane
    // default — drum track → sampler+kit; melodic → 4OSC — so MIDI notes are
    // audible immediately. No-op when an instrument is already present.
    void                 ensureDefaultInstrument (te::AudioTrack&, bool drum);
    void                 synchronisePlaybackGraph();
    te::Plugin*     findPlugin (const juce::String& trackId, int index);
    // G10 — takes the 3 keys explicitly (not the whole `args` var) so every caller reads
    // them inline via args.getProperty(...), matching findPlugin's calling convention —
    // commands.contract.test.ts's handler-body scan only sees getProperty calls literally
    // inside each cmdXxx handler's own source span, not inside a shared helper it calls.
    te::AutomatableParameter* findParam (const juce::String& trackId, int pluginIndex, int paramIndex);
    bool mirrorTrackEditorParameter (const juce::String& trackId,
                                     te::AutomatableParameter&, float before, float after);
    te::AuxReturnPlugin* firstAuxReturnOn (te::AudioTrack&);
    te::AudioTrack*      findReturnTrackForBus (int bus);
    // MP-003 — cross-peer lookup by the bus's stable mpBusId (LogicalId.h), used
    // to make a replayed create_bus idempotent (a bus's routing NUMBER is a
    // per-engine local-scan counter, not portable identity — see cmdCreateBus).
    te::AudioTrack*      findBusByLogicalId (const juce::String& mpBusId);
    int                  allocateBusNumber();

    // ── metering (Wave 9): a level-meter tap + registered measurer client / track ──
    // A LevelMeasurer keeps a RAW Client* for every client added to it, and the measurer
    // outlives the track it meters: the PluginCache holds a removed plugin for up to a
    // second, and the live playback graph holds it until the NEXT rebuild, whose teardown
    // runs LevelMeterPlugin::deinitialise -> LevelMeasurer::clear() -> Client::reset() on
    // every registered client (the audio thread also writes them until the graph swaps).
    // Freeing a Client that is still registered is a heap-use-after-free WRITE — the
    // 2026-09-23 '+ Chords' crashes (an undo removed a metered track; the next edit's
    // rebuild wrote into the freed tap). So the tap owns its registration: `measurer` is a
    // WEAK reference to the measurer `client` is registered with (null once that measurer
    // is destroyed, which happens on the message thread), and the destructor removes the
    // client from it when it still exists. removeClient takes the measurer's clientsMutex,
    // the same lock processBuffer holds while it walks the clients, so once it returns no
    // thread can touch `client` again. Erasing a tap from a map is therefore always safe.
    struct MeterTap
    {
        MeterTap() = default;
        ~MeterTap() { detach(); }
        bool isAttachedTo (const te::LevelMeasurer& m) const noexcept { return measurer.get() == &m; }
        void attach (te::LevelMeasurer& m)
        {
            if (isAttachedTo (m)) return;
            detach();
            m.addClient (client);
            measurer = &m;
        }
        void detach()
        {
            if (auto* live = measurer.get())
                live->removeClient (client);
            measurer = nullptr;
        }
        juce::WeakReference<te::LevelMeasurer> measurer;
        te::LevelMeasurer::Client client;
        JUCE_DECLARE_NON_COPYABLE (MeterTap)
    };
    struct SendMeterKey
    {
        juce::String trackId;
        int bus = -1;

        bool operator< (const SendMeterKey& other) const
        {
            const int trackOrder = trackId.compare (other.trackId);
            return trackOrder < 0 || (trackOrder == 0 && bus < other.bus);
        }
    };
    using SendMeterTap = MeterTap;   // an AuxSendPlugin's measurer: the same lifetime rule
    te::LevelMeterPlugin* ensureTrackMeter (te::AudioTrack&);
    te::LevelMeterPlugin* findTrackMeter (te::AudioTrack&);
    // ── CAP-AUT-006: the per-track mute gate ── a hidden mixer element carrying the one
    // automatable "mute" parameter (a curve needs something to point at; the engine has
    // no automatable mute — see TrackMutePlugin.h). Materialised alongside the metering
    // tap and kept immediately UPSTREAM of it, so a curve-muted track reads silent on its
    // own meter. NOT the routing mute: set_track_mute is untouched by it.
    TrackMutePlugin* ensureTrackMuteGate (te::AudioTrack&);
    TrackMutePlugin* findTrackMuteGate (te::AudioTrack&);

    void reconcileMeterClients();           // sync client map to live taps (undo/redo-safe)
    void unregisterAllMeterClients();       // detach track/send/master clients while measurers live
    std::map<juce::String, std::unique_ptr<MeterTap>> meterClients;
    std::map<SendMeterKey, std::unique_ptr<SendMeterTap>> sendMeterClients;
    // The master bus has no plugin of its own to hang a tap off; it taps the playback
    // context's LevelMeasurer directly. Same MeterTap, same weak-reference lifetime rule
    // as the track/send taps above -- no raw EditPlaybackContext* to dangle when Tracktion
    // frees a context internally (TransportControl::restartAllTransports/
    // freePlaybackContextIfNotRecording), and no address-reuse ABA to guard against by hand.
    MeterTap masterTap;

    // ── master spectral feed (Moshi reactivity) ── drain a pure-measure tap on the
    // master plugin list at 30 Hz, window + Goertzel into 12 log-spaced bands, and
    // emit the `spectrum` event (mirrors `levels`). All on the message thread.
    MasterSpectralTapPlugin* ensureMasterSpectralTap();   // find on the master list or append
    MasterSpectralTapPlugin* findMasterSpectralTap();

    // ── master-bus plugin hosting ── user-facing master-plugin indices address only the
    // VISIBLE prefix of getMasterPluginList(); internal utility plugins (the spectral tap
    // above) are invisible and — since ensureMasterSpectralTap() only ever appends once, at
    // whatever the list's end was when first created — always sit AFTER every visible
    // plugin. masterVisibleBoundary() is that boundary: the physical index of the first
    // internal plugin, or the list's true size if none is present yet. findMasterPlugin()
    // resolves a user-facing index; load/reorder commands clamp inserts inside
    // [0, masterVisibleBoundary()] so a tap created later still taps the FULLY-PROCESSED
    // master signal.
    int              masterVisibleBoundary();
    te::Plugin*      findMasterPlugin (int index);
    bool             masterBusFull();   // no room for another VISIBLE master plugin
    bool             mirrorMasterEditorParameter (te::AutomatableParameter&, float before, float after);
    // Friends round 2 — a plugin leaves the Edit and the playback graph before its editor
    // closes (pending gestures discarded); see MoshOps.Plugins.cpp.
    void             removeThenCloseEditor (te::Plugin&);
    int              waitForAudioCallbacks (int count, double timeoutMs);
    void             closeEditorsWhosePluginLeft();
    // A command that deleted a track (remove_track, remove_bus, ungroup_track) took that
    // track's plugins out with it: rebuild the graph without them, then close their
    // editors exactly as an undo does (closeEditorsWhosePluginLeft). An editor holds its
    // plugin (PluginHost::EditorWindow), so without this it would outlive its place.
    void             closeEditorsAfterTrackRemoval() { synchronisePlaybackGraph(); closeEditorsWhosePluginLeft(); }
    // Before the Edit is REPLACED (new_project, open_project/open_recent, reload,
    // open_without_plugins): close every editor, pending gestures discarded, while the old
    // Edit still exists. An editor holds its plugin, and a plugin released after its Edit
    // is gone unregisters itself from that freed Edit in its destructor.
    void             closeEditorsForEditSwap() { pluginHost.closeAllEditors(); }
    int              lastRemovalCallbacks_ = -1;
    void  emitSpectrum (bool playing);                    // drain tap → Goertzel bands → emit
    std::array<float, 1024> spectralRing {};              // rolling mono history
    int   spectralRingPos = 0;
    std::array<float, 12> spectralPrevBands {};           // for spectral flux
    bool  spectrumActive = false;                         // emit one zero on the play→stop edge

    juce::var       pluginToVar (te::Plugin&, int index, te::AudioTrack* owner = nullptr);
    juce::var       trackToVar (te::AudioTrack&, int index);
    juce::var       clipToVar  (te::Clip&);
    juce::var       transportToVar();
    juce::var       controllerToVar();

    void  timerCallback() override;          // decimated playhead/meters (02 §4.2)

    void  emit (const juce::String& type, juce::var payload = {});
    void  emitSnapshotInvalidated();
    void  emitProjectReplaced (const juce::String& reason);
    // Scoped invalidation: a provably track-local mutation (mixer volume/pan/mute, plugin
    // param) emits snapshot_invalidated carrying JUST that track's var, so the UI patches one
    // track instead of re-pulling the whole snapshot (measured 330 ms / 3.7 MiB at 100 tracks).
    void  emitTrackPatch (te::AudioTrack& track);
    void  logLine (const juce::String& command, const juce::var& args,
                   bool ok, const juce::String& error, bool undoable);
    // TASTE-002 — the in-place workflow's soft POSITIVE: at save/export time, every
    // still-applied (appliedInPlace, not bypassed, not explicitly rejected) render layer
    // logs ONE render_kept JSONL taste label, deduped on layerId for the life of this process.
    void  logKeptRenderLabels();
    juce::StringArray renderKeptLogged_;

    static juce::var okResult  (const juce::String& command, juce::var data = {});
    static juce::var errResult (const juce::String& command, const juce::String& message);

    juce::UndoManager& undoManager() { return eng.edit().getUndoManager(); }

    // Agent "Monster changes": inside a batch (batch_begin..batch_end) every command
    // coalesces into the ONE transaction batch_begin opened, so the whole batch undoes
    // as a single step. Outside a batch this is identical to the old per-command call.
    //
    // FS-B2a: this is also the single chokepoint every mutating command already passes
    // through, so it is where editRevision_ is bumped. A monotonic per-process mutation
    // counter is what lets batch_status report revisionAtBegin/revision and lets commit
    // refuse a transaction whose edit moved in a way the ledger cannot account for.
    void beginTxn (const juce::String& name)
    {
        eng.markDirty();
        ++editRevision_;
        if (! inBatch) beginUndoTransaction (name);
    }

    /** The ONE place a Tracktion undo transaction is opened. Everything beginTxn does not
        cover (the batch/agent-transaction boundaries, the two composite ownBatch paths)
        goes through here too, so CAP-PRJ-005's mirror sees every transaction opening —
        see txnOpenedSinceSync_ for why that matters at saturation. */
    void beginUndoTransaction (const juce::String& name)
    {
        endGestureWindow();   // a new step: whatever gesture owned the old one is over
        undoManager().beginNewTransaction (name);
        txnOpenedSinceSync_ = true;
        ++undoTxnSerial_;
    }

    // ── Gesture coalescing (set_plugin_param / set_plugin_state / set_master_plugin_param) ──
    // A drag sends many commands carrying one `gesture` id. The first opens a normal
    // transaction; each later call with the SAME id joins it instead of opening a new
    // one, as long as that transaction is still the current one and nothing else has
    // touched the undo stack since: no other beginUndoTransaction (any other command),
    // no undo/redo/jump (editRevision_ and the stack depth), no foreign transaction.
    // So a whole drag undoes as ONE step. Without a gesture, and inside an agent batch
    // (which already coalesces), this is exactly beginTxn.
    //
    // While the window is open MoshOps holds a te::Edit::UndoTransactionInhibitor:
    // Tracktion's Edit::UndoTransactionTimer otherwise calls beginNewTransaction() 350 ms
    // after any change unless a JUCE mouse button is down, and the panels' dials live in
    // the WebView, whose pointer never reaches JUCE, so a drag held still to listen
    // would split into several steps. The window (and the inhibitor) ends at any
    // beginUndoTransaction, undo/redo/jump_to_history, a call without or with another
    // gesture, an agent batch, before the Edit is replaced, after kGestureIdleMs without
    // a call of the gesture (checked from timerCallback), and before ANY other command
    // that is not a read (execute()): a command that opens no transaction (stop_recording,
    // whose take Tracktion lands through the Edit's UndoManager) must not let Tracktion's
    // writes join a drag's step.
    /** Empty when `gesture` is absent or valid; otherwise the error message. A valid
        gesture is 1..64 characters from [A-Za-z0-9_.:-]. */
    static juce::String gestureArgError (const juce::var& args);
    /** True when this call joined the open gesture transaction (it did the bookkeeping
        beginTxn does, minus opening a transaction). False: the caller calls beginTxn. */
    bool joinGestureTxn (const juce::String& gesture);
    /** After performing: remember the transaction this gesture now owns. */
    void noteGestureTxn (const juce::String& gesture);
    /** Close the gesture window: forget the gesture and release the inhibitor. With
        `closeStep`, also close the gesture's undo step (what Tracktion's own timer would
        have done had the inhibitor not held it), so a later write that opens no
        transaction of its own (a take landing at stop, a by-hash repoint) cannot join the
        drag's step. */
    void endGestureWindow (bool closeStep = false);
    /** timerCallback: end a window that went idle or that something else invalidated. */
    void expireGestureWindow();
    static constexpr juce::uint32 kGestureIdleMs = 3000;
    juce::uint64 undoTxnSerial_ = 0;          // bumped by every beginUndoTransaction
    juce::String gestureId_;                  // the gesture that owns the current transaction
    juce::uint64 gestureTxnSerial_ = 0;       // undoTxnSerial_ when it was noted
    juce::int64  gestureRevision_ = -1;       // editRevision_ when it was noted
    int          gestureUndoDepth_ = -1;      // undo depth when it was noted
    juce::String gestureTxnName_;             // the transaction's name when it was noted
    juce::uint32 gestureLastCallMs_ = 0;      // Time::getMillisecondCounter() at the last call
    std::unique_ptr<te::Edit::UndoTransactionInhibitor> gestureInhibitor_;
    const te::Edit* gestureInhibitedEdit_ = nullptr;   // the Edit the inhibitor holds
public:
    /** Selftest probe: a gesture window is open and holds Tracktion's transaction timer. */
    bool gestureWindowOpenForTest() const noexcept { return gestureInhibitor_ != nullptr; }
    static constexpr juce::uint32 kGestureIdleMsForTest = kGestureIdleMs;
private:

    /** The JUCE device manager under Tracktion's wrapper that the device picker drives. */
    juce::AudioDeviceManager& adm() { return eng.engine().getDeviceManager().deviceManager; }
    juce::var currentAudioSelection (const juce::String& requestedOutput = {});
    // Applies a device-setup patch; returns the error string (empty == success). No
    // logging — callers log once under their own command name (one JSONL line / action).
    juce::String applyAudioDeviceSetup (const juce::var& args);

    // ── Output route + the intended output (MoshOps.AudioRoute.cpp) ──────────────────
    // Speakers or headphones, as "audio_route" {outputRoute, outputDevice} and
    // snapshot.audio.outputRoute; and the output the user last chose by hand, put back at
    // launch and when it reappears. Nothing here exists headless.
    // The JUCE device manager broadcasts after it has rescanned and, if the open device
    // went away, after it has fallen back -- which is when the setup's output name changed.
    struct AudioDeviceChangeRelay final : private juce::ChangeListener
    {
        AudioDeviceChangeRelay (MoshOps& o, juce::AudioDeviceManager& m) : owner (o), manager (m) { manager.addChangeListener (this); }
        ~AudioDeviceChangeRelay() override { manager.removeChangeListener (this); }
        void changeListenerCallback (juce::ChangeBroadcaster*) override { owner.outputRouteChanged(); }
        MoshOps& owner;
        juce::AudioDeviceManager& manager;
    };
    struct IntendedOutput { juce::String type, output; };
    /** Builds the watcher once this session has asked for audio. Idempotent. */
    void ensureOutputRouteWatcher();
    /** Before the engine's device manager goes: called from the destructor. */
    void destroyOutputRouteWatcher();
    /** The hardware or the open device changed (message thread): publish, then restore. */
    void outputRouteChanged();
    /** Re-reads the route; emits "audio_route" and returns true when it or the name moved. */
    bool publishOutputRoute();
    /** Re-opens the intended output when audio/OutputRoute.h planOutputRestore says so. */
    void restoreIntendedOutputIfDue();
    /** What planOutputRestore decides from, read now (OutputRoute.h). */
    audio::OutputRestoreFacts outputRestoreFacts();
    /** set_audio_device {restoreIntended:true} (a HEAR click over the speakers): why the
        intended output may not be re-opened now, or empty. The automatic restore's rules
        (never mid-take, never a stalled or failed device) plus its bounded probe. */
    juce::String restoreOnRequestRefusal();
    IntendedOutput intendedOutput();
    /** An explicit set_audio_device {outputDevice}: the new intention ("" forgets it). */
    void rememberIntendedOutput (const juce::String& type, const juce::String& output);
    /** Friends round 2: when the open output was LOST (JUCE fell back) and no intention is on
        file, the lost output becomes the intention (audio/OutputRoute.h lostOutputToAdopt),
        so a replug puts it back. Returns the adopted name, or "". No CoreAudio here: the
        caller passes the facts, so --selftest drives it through adoptLostOutputForTest. */
    juce::String adoptLostOutputIfDue (const juce::String& previous, const juce::String& current,
                                       const juce::StringArray& listedOutputs);

    std::unique_ptr<audio::OutputRouteWatcher> outputRouteWatcher_;
    std::unique_ptr<AudioDeviceChangeRelay>    audioDeviceChangeRelay_;
    juce::String   outputRoute_ { "unknown" };   // what the last audio_route said
    juce::String   outputRouteDevice_;
    IntendedOutput intendedOutput_;
    bool intendedOutputLoaded_ = false;
    bool outputPinnedByEnvironment_ = false;
    bool outputRestorePending_ = false;      // due, but a take or a command was in the way
    bool outputRestoreFailed_ = false;       // tried since it appeared; not again until it reappears
    bool restoringIntendedOutput_ = false;

    // ── Standalone audition (file preview): plays an arbitrary audio file through the
    //    device, independent of the Edit (no undo, no log). Wired to the device manager
    //    lazily on first audition; torn down in stopAudition()/the destructor. ──
    juce::AudioFormatManager   previewFormats;
    juce::TimeSliceThread      previewThread { "mosh-audition" };
    juce::AudioTransportSource previewTransport;
    juce::AudioSourcePlayer    previewPlayer;
    std::unique_ptr<juce::AudioFormatReaderSource> previewReader;
    bool previewWired = false;
    void stopAudition();

    // ── "Hear the scale" (preview_scale, MoshOps.ScalePreview.cpp): the chosen key's scale,
    //    one note a beat, played over the beat in time through its own device callback
    //    beside the Edit's. Transient like the audition above: no undo, no log line, no
    //    snapshot event. The 30 Hz timer stops it when the transport stops or jumps. ──
    struct ScalePreviewPlayer;
    struct ScalePreviewPlayerDeleter { void operator() (ScalePreviewPlayer*) const; };
    std::unique_ptr<ScalePreviewPlayer, ScalePreviewPlayerDeleter> scalePreview_;
    bool   scalePreviewWired_ = false;
    bool   scalePreviewActive_ = false;
    bool   scalePreviewArmed_ = false;  // false: waiting for a posted play/seek to land
    double scalePreviewOffset_ = 0.0;   // edit time (unlooped) minus Tracktion's stream time
    double scalePreviewEndUnlooped_ = 0.0;
    juce::var cmdPreviewScale (const juce::var& args);
    void stopScalePreview();
    void armScalePreview();              // latch the offset and hand the waiting notes to the device
    void tickScalePreview();             // timer: arm once a posted play/seek lands; stop on stop / jump / end
    void unwireScalePreview();           // destructor: off the device before anything goes

    // ── Live note audition (MoshOps.Live.cpp): play a pitch through a track's REAL
    //    instrument on demand — the piano roll's "hear it as you drag", the drum pad
    //    preview, and the computer-keyboard MIDI controller all ride this.
    //
    //    Transient, exactly like the file audition above: no undo transaction, no JSONL
    //    line, no snapshot_invalidated. That is load-bearing rather than tidy — a held
    //    key repeats at ~30 Hz, and logging or invalidating per event would push 30 empty
    //    undo steps, 30 log lines and 30 full snapshot re-pulls PER SECOND.
    struct HeldVoice
    {
        te::EditItemID track;
        int    pitch = -1;
        int    channel = 1;
        double startedMs = 0.0;
        // Each voice carries its OWN lifetime, which is what lets a fire-and-forget
        // "blip" (drag a note to a new pitch, tap a drum pad) be nothing more than a
        // held voice with a short TTL. The 30 Hz sweep then becomes the single release
        // path for both kinds, instead of a per-note timer whose destruction mid-flight
        // would be one more way to leak a stuck note.
        double ttlMs = 0.0;
        // A blip (fire-and-forget), not a held "on". On the clipless sampler road a note-on
        // for a pitch whose voice is a blip, or a blip for a held pitch, re-presses the key
        // (a re-tap must sound); an "on" repeating an "on" stays one press.
        bool   blip = false;
    };
    std::vector<HeldVoice> heldVoices_;          // message thread only
    // Every injected message is stamped notMPE ({} == 0), which is what the engine's own
    // guide-note path passes. A unique id per source only matters for MPE voice tracking.
    static constexpr te::MPESourceID kLiveSourceID = {};

    // Detects the case where an injected message reaches NOTHING. The engine only wraps a
    // track in a LiveMidiInjectingNode when that track produced a clips node, so a track
    // that has an instrument but NO CLIPS silently swallows every injected note. The
    // engine fires this callback synchronously from inside injectLiveMidiMessage, so
    // clearing the flag immediately before the call and reading it immediately after turns
    // "did that actually reach an instrument?" into an exact answer instead of a guess.
    void warnOfWastedMidiMessages (te::InputDevice*, te::Track*) override { wastedMidiFired_ = true; }
    bool wastedMidiFired_ = false;

    // REC-002 — the computer keyboard as a REAL MIDI input.
    //
    // injectLiveMidiMessage is monitor-only: it reaches a LiveMidiInjectingNode and
    // nothing else, so nothing played on the QWERTY keyboard could be recorded or reach
    // the retrospective buffer that Capture reads. A note played through a
    // te::MidiInputDevice gets all of that for free — timing, record latency, overdub
    // merge, record-quantise and the Capture buffer are the engine's, not ours.
    //
    // So Mosh publishes a virtual MIDI input named below. It shows up in the track input
    // picker like any other controller, because that is what it is.
    static constexpr const char* kKeyboardDeviceName = "Mosh Keyboard";
    /** Creates the virtual input once audio is up; returns it, or nullptr headless.
        Idempotent and cheap after the first success (the flag short-circuits it). */
    te::MidiInputDevice* ensureKeyboardInputDevice();
    bool keyboardDeviceEnsured_ = false;
    /** The MIDI input device this track is ARMED to, or nullptr. Non-null is what makes
        an auditioned note recordable — and is the whole fork in cmdAuditionNote. */
    te::MidiInputDevice* armedMidiInputFor (te::AudioTrack&);
    /** One held voice's note-off, down whichever road its note-on took. Shared by the
        explicit release and the TTL sweep so the two cannot diverge. */
    void releaseOneVoice (te::AudioTrack&, int channel, int pitch);

    juce::var cmdAuditionNote (const juce::var& args);
    // cmdAuditionNote's body. `samplerRoadOnly` (--selftest only, through
    // auditionNoteOnSamplerRoadForSelfTest) skips the no-audio bail and the armed-input and
    // inject roads and goes straight to the clipless sampler road, so a headless run drives
    // that road through the command's own bookkeeping, retrigger rule and reply.
    juce::var auditionNote (const juce::var& args, bool samplerRoadOnly);
    juce::var cmdAllNotesOff  (const juce::var& args);
    // Releases every held voice on every track (explicit note-offs, then an all-notes-off
    // per channel, then any sampler's allNotesOff — the only thing that stops an
    // open-ended one-shot). Called by the command, by the TTL sweep, on UI reload, and
    // on project swap/teardown.
    int  releaseAllVoices (te::AudioTrack* onlyThisTrack = nullptr);
    // Force-releases voices held longer than MOSH_AUDITION_MAX_HOLD_MS. Runs on the
    // existing 30 Hz timer, so it survives anything the WebView does (crash, freeze,
    // a dropped note-off) without a watchdog thread of its own.
    void sweepStuckVoices();

    MoshEngine& eng;
    // LAT-001 — registrar first, session second: the session holds a reference to the
    // registrar and its destructor deregisters through it, so reverse-order member
    // destruction must free the session BEFORE the registrar.
    std::unique_ptr<latency::DeviceManagerRegistrar> calibrationRegistrar_;
    std::unique_ptr<latency::CalibrationSession>     calibrationSession_;
    juce::String calibrationError_;            // last failed measurement's reason
    double       calibrationRate_ = 0.0;       // rate the in-flight sweep runs at
    bool         calibrationDetachedContext_ = false;   // we freed the playback context
    PluginHost  pluginHost;
    std::shared_ptr<GenerativeJobManager> jobManagerOwner_ = std::make_shared<GenerativeJobManager>();
    GenerativeJobManager& jobManager = *jobManagerOwner_;
    struct DirectRenderRequest;
    struct DirectAudition;
    std::map<juce::String, std::shared_ptr<DirectRenderRequest>> directRenders_;
    std::map<juce::String, std::shared_ptr<DirectAudition>> directAuditions_;
    juce::var createDirectRenderLayer (const juce::var&);
    juce::var submitDirectRender (const juce::var&);
    juce::var decideDirectRender (const juce::String&, const juce::var&);
    void pollDirectRenders();
    void cancelDirectRenders (const juce::String& reason);
    // Undo/redo/history-jump and project-replacing commands must never race a Keep
    // (accept_render) decision that is still validating: cancelling it (as every other
    // in-flight direct-render job is) could silently drop the user's Keep. Decision
    // validation is bounded and fully local (a clonefile snapshot + two SHA256 reads,
    // no network, no model) -- measured ~2.7s for a 200s clip -- so it is safe to block
    // the message thread on briefly here instead. Only "accept" decisions are waited
    // for; "result" (audition) validations and generation jobs still cancel as before.
    // See FINDINGS.md #7 (2026-09-23 demo walkthrough).
    void completePendingAcceptDecisions();
    void restoreDirectAuditions();
    void prepareDirectCommand (const juce::var&);
    void appendDirectRenderSnapshot (juce::DynamicObject&, te::Clip&, const juce::ValueTree&);

    TrainerRegistry      trainerRegistry;
    TrainingJobManager   trainingJobManager;
    EventSink   eventSink;
    StableAudioUnloadSink stableAudioUnloadSink_;
    LockManager lockManager_;          // MP-001 — multiplayer lock guard state
    std::unique_ptr<MultiplayerSession> mpSession_;   // MP-001 — live session + poll loop
    bool applyingRemote_ = false;      // MP-001 — true while applying a peer's structural op
    // P4 self-heal (adversarial-review finding #3) in-flight-hash registry: moved to
    // mpSession_->claimStem()/releaseStem() (SHOULD-FIX, PR-2 review) — a MoshOps-
    // local, message-thread-only std::set couldn't see the transfer worker's OWN
    // concurrent prefetch (MultiplayerSession::prefetchAudioRefs, a different OS
    // thread), so the registry now lives on MultiplayerSession itself (thread-safe,
    // mutex-guarded) where both callers can share it. See MultiplayerSession.h.
    juce::int64 seq = 0;
    juce::File  logFile;

    // Live 12's Space vs ⇧Space (Continue Playback) — cmdSetTransport's insert
    // marker (the position a normal stop returns to) and whether the current play
    // was started via continue (its stop leaves the playhead where it halted).
    // Playback machine state: NOT undoable. Shown (friends round 2) as the derived
    // transport.startMarker: this value while playing/recording, the playhead when stopped
    // (play starts at the playhead). set_transport {marker} moves it alone, {position,
    // keepMarker} seeks without it. Reset when the Edit is replaced.
    double insertMarkerSec = 0.0;
    bool   playStartedViaContinue = false;

    // ── CAP-PRJ-005 — the undo-transaction MIRROR ────────────────────────────────
    // mosh-log.jsonl and the UndoManager are two different lists and they do not line
    // up: the log records EVERY command (set_metronome, set_project_settings, transport
    // moves), the UndoManager holds only the transactions that actually materialised.
    // "Jump to log entry N" can therefore never be "undo N times" — the counts diverge
    // the moment a preference command lands, and they diverge SILENTLY.
    //
    // The fix is identity, not arithmetic. Every log line is stamped with the IDENTITY
    // of the undo transaction that was the head when it ran, and a jump resolves that
    // identity back to a stack position at click time. An *index* would not do: JUCE
    // reuses indices when a new edit discards the redo tail, and shifts them all down
    // when dropOldTransactionsIfTooLarge() drops the oldest transaction off the bottom.
    // Both would restore the producer to a different point than the one they clicked —
    // which is exactly the bug this design exists to make impossible.
    //
    // txnIds_ mirrors juce::UndoManager's own representation 1:1: ONE timeline oldest →
    // newest, plus a cursor (== JUCE's nextIndex == getUndoDescriptions().size()).
    // Everything at [0, txnCursor_) is undoable; everything at [txnCursor_, size) is
    // redoable. syncUndoMirror() reconciles it against the UndoManager after every
    // command, so it cannot silently drift: JUCE is always the authority on the SHAPE,
    // the mirror only adds identity. Ids are minted per process and never reused, and
    // the stamp carries a per-process token so a log line from an earlier session can
    // never be mistaken for a reachable point in this one.
    juce::String            historyToken_;              // per-process; scopes every stamp
    juce::int64             nextTxnId_ = 1;
    std::vector<juce::int64> txnIds_;                   // the whole timeline, oldest → newest
    int                     txnCursor_ = 0;             // == getUndoDescriptions().size()
    // Set whenever a transaction is OPENED (beginUndoTransaction), cleared once one is
    // seen to have materialised. It exists for one case the depths alone cannot resolve:
    // at saturation (`Edit` keeps 30 undo levels) JUCE adds a transaction at the tip and
    // evicts the oldest in the same perform(), so the depth is UNCHANGED and "a new
    // transaction landed" is invisible to counting. `getNumActionsInCurrentTransaction()`
    // returns 0 while a transaction is merely open and non-zero once an action lands, so
    // the pair (this flag, that count) resolves it exactly.
    bool                    txnOpenedSinceSync_ = false;

    /** Reconcile the mirror with the UndoManager. Idempotent; call it after anything
        that may have moved the undo stack. cmdUndo/cmdRedo move txnCursor_ THEMSELVES
        before logging, so by the time this runs for them the cursor already agrees with
        JUCE and no id is minted — which is what stops a redo from being mistaken for a
        brand-new transaction. */
    void syncUndoMirror();
    /** The identity of the current head — the point a log line written now describes.
        "<token>:0" is the legitimate "before any transaction in this session" point. */
    juce::String currentHistoryTxn() const;
    /** Every point a jump could currently reach (undoable + redoable + the base), as
        stamp strings. Bounded by the Edit's undo depth. */
    juce::var    restorableHistoryTxns() const;
    juce::var    cmdJumpToHistory (const juce::var& args);

    juce::CriticalSection commandLogCacheLock_;
    juce::Array<juce::var> commandLogRecentEntries_;
    juce::int64            commandLogTotal_ = 0;
    juce::int64            commandLogBytes_ = -1;
    juce::String           commandLogPath_;
    bool                   commandLogCachePrimed_ = false;
    // A3 — crash-recovery journal. A dedicated append-only file holding only the REPLAYABLE
    // arrangement commands since the last save (truncated by MoshEngine::save). On an unclean
    // startup MoshOps reads it into pendingRecovery_ (so save-truncation can't race recovery);
    // recover_session replays those with id-rebinding. replayingRecovery_ guards re-journaling.
    juce::File        recoveryJournalFile;
    juce::StringArray pendingRecovery_;
    bool              replayingRecovery_ = false;
    juce::var executeImpl (const juce::var& command);   // the dispatch; execute() wraps + journals
    void  initRecoveryJournal();
    bool  isReplayableCommand (const juce::String& name) const;
    void  appendRecoveryJournal (const juce::String& name, const juce::var& args, const juce::var& result);
    juce::var  substituteRecoveryIds (const juce::var& args, const juce::HashMap<juce::String, juce::String>& idMap);
    juce::var  cmdRecoverSession (const juce::var& args);
    juce::var  cmdDiscardRecovery (const juce::var& args);
    // Friends round 2 — the audio-stall watchdog's notice (MoshOps.AudioStall.cpp).
    juce::var  cmdDismissAudioStall (const juce::var& args);
    void       wireAudioStallWatchdog();
    void       unwireAudioStallWatchdog();
    juce::var  pendingAudioStall();   // snapshot.session.lastAudioStall (cached per file stat)
    juce::File stallJsonlFile_;
    juce::int64 stallJsonlSize_ = -2;
    juce::int64 stallJsonlModified_ = 0;
    juce::var  stallPending_;
    juce::var  cmdOpenWithoutPlugins (const juce::var& args);   // FS-T2 — plugin-crash safe mode
    bool        wasPlaying = false;
    // CAP-AUT-006 — did last tick's "mute_automation" rail carry anything? Drives the
    // one falling-edge emit that clears the UI when the last mute curve is deleted.
    bool        hadMuteAutomation = false;
    // Did last tick's "tuner" rail carry a reading? Same falling-edge rule: one empty
    // payload when the singing stops, so the display clears instead of freezing.
    bool        hadTunerReadings = false;
    // Did last tick's "plugin_meters" rail carry a reading? Same falling-edge rule.
    bool        hadPluginMeters = false;
    // The "rec_wave" rail (MoshOps.RecWave.cpp): one cursor per recording lane, the key
    // counter new takes draw from, and whether the last tick saw the transport recording
    // (drives the single `ended` frame).
    std::map<juce::String, recording::RecWaveCursor> recWaveCursors_;
    int         recWaveNextKey_ = 0;
    bool        recWaveRolling_ = false;
    // EditItemIDs (raw) of the metered plugins pluginMeters() saw on its previous call. A
    // plugin not in it (new, or back from an undone removal) has its reading consumed
    // and not reported, so data from before it left the chain can never surface.
    std::set<juce::uint64> pluginMetersSeen_;
    // Each metered plugin's rail frame counter (the entry's `seq`), by raw EditItemID.
    std::map<juce::uint64, juce::int64> pluginMeterSeq_;
    bool        inBatch    = false;   // true between batch_begin / batch_end (agent batch = one undo step)

    // FU1 (2026-09-24 investor-demo walkthrough, finding 4) — a real Tracktion Edit runs
    // te::Edit::UndoTransactionTimer (tracktion_Edit.cpp), which fires 350 ms after ANY
    // change and calls beginNewTransaction() unless edit.numUndoTransactionInhibitors > 0.
    // A multi-step Moshi agent task's LLM round-trip between steps routinely exceeds that
    // window, so an unguarded batch_begin..batch_end could still split into two or more
    // real undo transactions even though `inBatch` stayed true the whole time — the mock
    // e2e's "one task = one undo" is vacuous because the mock has no Tracktion timer.
    //
    // batchInhibitor_ holds the real te::Edit::UndoTransactionInhibitor (tracktion_Edit.h)
    // for exactly as long as `inBatch` is true. setInBatch() below is the ONLY place that
    // may change `inBatch`, so every existing writer (batch_begin/batch_end/batch_rollback
    // in both legacy and transactional mode, their error/needs-recovery branches, and the
    // two ownBatch composites cmdSketchBeatbox/cmdGenerateBeatRecipe) toggles the inhibitor
    // the same way and none of them can leak or double-release it.
    //
    // UndoTransactionInhibitor stores a SafeSelectable<Edit>, so its destructor is a no-op
    // once the Edit is gone — it can never dereference a dangling Edit even if held across
    // an Edit teardown. That is only a safety net, though: ~Edit asserts
    // numUndoTransactionInhibitors == 0 (tracktion_Edit.cpp), so an inhibitor must never
    // outlive the Edit it holds. Main.cpp destroys MoshOps (and so batchInhibitor_) BEFORE
    // the engine/Edit on ordinary shutdown, and EVERY command that replaces the Edit —
    // new_project, open_project/open_recent, reload and open_without_plugins — calls
    // closeBatchForEditSwap() before the swap, so a batch left open across it neither leaks
    // its inhibitor onto the dying Edit nor wedges `inBatch` true on the fresh one.
    std::optional<te::Edit::UndoTransactionInhibitor> batchInhibitor_;

    /** The only place `inBatch` is assigned. Toggling it also holds/releases the real
        undo-transaction inhibitor so a whole agent batch coalesces into ONE undo step. */
    void setInBatch (bool shouldBeInBatch)
    {
        if (shouldBeInBatch == inBatch) return;
        inBatch = shouldBeInBatch;
        if (shouldBeInBatch) batchInhibitor_.emplace (eng.edit());
        else                 batchInhibitor_.reset();
    }

    /** Force-close an open LEGACY batch because the Edit is about to be REPLACED
        (new_project, open_project/open_recent, reload, open_without_plugins). Call it
        BEFORE the engine swaps the Edit: the abandoned batch has nothing left to commit
        onto, its inhibitor must be released while its Edit still exists, and `inBatch`
        must not stay true on the fresh Edit (batch_begin would refuse forever and the
        rest of the batch would run with no inhibitor). batchTurnId_ goes with it, like
        every other batch-closing path, so the swap's own log line is not stamped with
        the abandoned batch's turn id. (In transactional mode txnPreDispatch already
        refuses a foreign project swap while txn_ is open, so this is the legacy path.) */
    void closeBatchForEditSwap()
    {
        if (! inBatch) return;
        setInBatch (false);
        batchTurnId_.clear();
    }

    // ── FS-B2a — the agent batch-transaction contract ────────────────────────────
    // `inBatch` above keeps its EXACT prior meaning (undo coalescing) and is still set
    // and cleared by the internal composites' ownBatch pattern (cmdSketchBeatbox,
    // cmdGenerateBeatRecipe). An open agent transaction implies inBatch; the converse is
    // false — which is precisely why those composites keep working untouched.
    //
    // txn_ holds the MOST RECENT transaction whatever its status (not only an open one),
    // so a lost batch_end/batch_rollback response and a post-commit command retry can
    // both be answered BY ID rather than inferred from a rejected promise.
    std::unique_ptr<agenttxn::Record> txn_;
    // Ids whose last ledger record was non-terminal when this process started: a crash
    // left them unresolved, so every further skill is blocked until T2's recovery proves
    // the pre- or post-transaction state (recover_session / discard_recovery).
    juce::StringArray unresolvedTxnIds_;
    juce::File        txnLedgerFile;
    juce::int64       editRevision_ = 0;   // bumped by beginTxn / cmdUndo / cmdRedo
    int               execDepth_    = 0;   // the guard governs the OUTERMOST execute only
    // True while prepareRenderSources services the message loop inside a render command;
    // execute() refuses any command that arrives then (a UI click, a queued async call).
    bool              preparingRenderSources_ = false;
    // Multiplayer applies (a peer commit, structural op or bootstrap adoption) arrive by
    // callAsync; one delivered while a render waits would be refused and lost, so it is
    // held here instead, in arrival order, and the next timer tick after the render runs it.
    std::vector<std::function<void()>> heldMpApplies_;
    bool mpAppliesHeld() const noexcept { return preparingRenderSources_ || ! heldMpApplies_.empty(); }
    void runOrHoldMpApply (std::function<void()> apply);
    void runHeldMpApplies();
    // Step-1 slice 6 — provenance stamped on every JSONL line (ADDITIVE fields; a reader
    // treats absence as unknown). currentOrigin_ is owned by the OUTERMOST execute(): the
    // envelope's non-empty "origin" sibling, else "ui" when the call came through
    // executeFromUi, else "native"; a re-entered execute inherits it, and a recovery
    // replay logs as "recovery" (replayingRecovery_). batchTurnId_ is batch_begin's
    // args.turn_id, stamped as a top-level sibling from the batch_begin line through the
    // batch_end / batch_rollback line inclusive, so a reader never opens args for it.
    juce::String      currentOrigin_;
    bool              dispatchFromUi_ = false;
    juce::String      batchTurnId_;
    bool              projectEpochManagedByUi_ = false;
    // Set by txnPreDispatch when it admits a manifested command, consumed by
    // txnPostDispatch to record that command's outcome against its manifest entry.
    int               pendingTxnIndex_ = -1;
    juce::String      pendingTxnEnvelopeDigest_;
    // Fingerprint memo, keyed on editRevision_ — snapshot() is ~330 ms at 100 tracks and a
    // skill run asks for the fingerprint 6–8 times. See txnFingerprint() for why this is
    // sound (and the one invariant it rests on).
    juce::String      txnFingerprintCache_;
    juce::int64       txnFingerprintRevision_ = -1;

    void         initTxnLedger();
    void         appendTxnLedger (const agenttxn::Record&);
    juce::String txnFingerprint();
    juce::var    txnStatusVar (const agenttxn::Record&);
    /** The transaction guard. Returns true when it produced `early` and dispatch must be
        skipped entirely (a refusal, or a replayed result) — no mutation, no journal. */
    bool         txnPreDispatch (const juce::var& command, juce::var& early);
    void         txnPostDispatch (const juce::var& result);
    /** Called by recover_session / discard_recovery: T2's human-gated resolution of a
        crash-interrupted transaction. `provedPostState` = the journal tail was replayed. */
    void         resolveUnresolvedTxns (bool provedPostState);

    std::map<juce::String, agentrequest::Record> agentRequests_;
    juce::String agentEpoch_ = juce::Uuid().toString();
    juce::String agentRestartCheck_;
    juce::String activeAgentJournalRequest_;
    juce::String agentProjectId() const;
    void initAgentRequests();
    bool persistAgentRequest (const agentrequest::Record& record);
    bool removeAgentRecoveryRows (const agentrequest::Record& record);
    juce::var agentRequestStatus (agentrequest::Record& record, bool replayed = false);
    juce::var cmdAgentRequest (const juce::String& command, const juce::var& args);
    juce::var cmdGetAgentContext (const juce::var& args);
    juce::var cmdBeginAgentRequest (const juce::var& args);
    juce::var cmdApplyAgentPatch (const juce::var& args);
    juce::var cmdGetAgentRequest (const juce::var& args);
    juce::var cmdCancelAgentRequest (const juce::var& args);
    juce::var cmdUndoAgentRequest (const juce::var& args);
    juce::var applyAgentPatch (agentrequest::Record& record, const juce::var& args);

    double      lastPresenceBroadcastMs = 0.0;

    // FIT-003 — live running-count progress for an in-flight async plugin rescan
    // (cmdRescanPlugins' AU/deep branch). Touched ONLY on the message thread (set
    // right before the detached scan thread is spawned / cleared in its callAsync
    // completion; sampled + emitted from timerCallback()), so no atomics needed —
    // the scan thread itself never reads or writes these. See ScanProgress.h.
    bool        scanSampling_    = false;
    juce::String scanFormat_;
    double      scanStartMs_    = 0.0;
    int         lastScanCount_  = -1;
    double      lastScanEmitMs_ = 0.0;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (MoshOps)
};

} // namespace mosh
