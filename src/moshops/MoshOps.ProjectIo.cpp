// RFC 001 (A-PR3) — MoshOps partial-class split: the project-I/O command
// bodies (save/reload/new/open/open-recent/save-as, Stage-6 export_audio +
// export_stems, audio-device + MIDI-input + buffer/thread configuration,
// the file-browser directory listing, the command-log inspector + its cache,
// and the Stage-7 training/LoRA-adapter commands), moved VERBATIM from
// MoshOps.cpp. Same class, same member functions — only the translation unit
// changed. The dispatch if-chain and all transaction/log/result/emit plumbing
// stay in MoshOps.cpp (one mutation path, by construction). Cross-TU helpers
// (kCommandLogInspectorMaxEntries, makeCommandLogInspectorEntry — also used
// by logLine, which stays behind) live in MoshOpsInternal.h;
// looksLikeCommandLogRecord (only consumer here) moved into this TU's
// anonymous namespace, verbatim.

#include "audio/AudioStallWatchdog.h"
#include "MoshOps.h"
#include "BoundedRender.h"
#include "files/DirectoryListing.h"
#include "MoshOpsInternal.h"
#include "AgentMemoryStore.h"
#include "audio/CombinedAudioDevice.h"
#include "audio/DitheringAudioFormat.h"
#include "ExportRange.h"
#include "RenderSourceWindow.h"
#include "StemExport.h"
#include "TrackPreset.h"
#include "state/Ids.h"
#include "state/ProjectName.h"
#include "engine/SourceRef.h"
#include "engine/RenderArtifacts.h"
#include "multiplayer/LogicalId.h"
#include <thread>

namespace mosh
{
using namespace juce;

namespace
{
    bool looksLikeCommandLogRecord (const juce::String& line)
    {
        const auto t = line.trim();
        return t.startsWithChar ('{')
               && t.endsWithChar ('}')
               && t.contains ("\"ts\"")
               && t.contains ("\"seq\"")
               && t.contains ("\"command\"")
               && t.contains ("\"ok\"")
               && t.contains ("\"undoable\"");
    }

    struct RenderSourceWindow
    {
        double sourceLength = 0.0;
        double sourceStart = 0.0;
        double playedSourceSpan = 0.0;
    };

    RenderSourceWindow renderSourceWindowFor (te::AudioClipBase& clip,
                                               double renderStartSeconds,
                                               double renderEndSeconds)
    {
        RenderSourceWindow result;
        result.sourceLength = clip.getSourceLength().inSeconds();

        const auto position = clip.getPosition();
        const double clipStartSeconds = position.getStart().inSeconds();
        const double windowStartSeconds = std::max (clipStartSeconds, renderStartSeconds);
        const double windowEndSeconds = std::min (position.getEnd().inSeconds(), renderEndSeconds);
        if (clip.getAutoTempo())
        {
            const auto info = clip.getWaveInfo();
            const double sourceBeatsPerSecond = clip.getLoopInfo().getBeatsPerSecond (info);
            if (sourceBeatsPerSecond > 0.0)
            {
                auto& tempoSequence = clip.edit.tempoSequence;
                const auto clipStartBeat = tempoSequence.toBeats (position.getStart());
                const auto windowStartBeat = tempoSequence.toBeats (
                    tracktion::TimePosition::fromSeconds (windowStartSeconds));
                const auto windowEndBeat = tempoSequence.toBeats (
                    tracktion::TimePosition::fromSeconds (windowEndSeconds));
                result.sourceStart = (clip.getOffsetInBeats().inBeats()
                                      + (windowStartBeat - clipStartBeat).inBeats())
                                   / sourceBeatsPerSecond;
                result.playedSourceSpan = (windowEndBeat - windowStartBeat).inBeats()
                                        / sourceBeatsPerSecond;

                // AudioSegmentList adds the LoopInfo in-marker when mapping an
                // auto-tempo offset to source samples. Mirror that boundary here.
                if (info.sampleRate > 0.0 && clip.getLoopInfo().getInMarker() > 0)
                    result.sourceStart += (double) clip.getLoopInfo().getInMarker() / info.sampleRate;
            }
            else
            {
                // Malformed/unknown tempo metadata is not this guard's concern;
                // use the linear fallback and let the renderer report media errors.
                const double speed = clip.getSpeedRatio();
                result.sourceStart = (position.getOffset().inSeconds()
                                      + windowStartSeconds - clipStartSeconds) * speed;
                result.playedSourceSpan = (windowEndSeconds - windowStartSeconds) * speed;
            }
        }
        else
        {
            const double speed = clip.getSpeedRatio();
            result.sourceStart = (position.getOffset().inSeconds()
                                  + windowStartSeconds - clipStartSeconds) * speed;
            result.playedSourceSpan = (windowEndSeconds - windowStartSeconds) * speed;
        }

        return result;
    }

    juce::String invalidRenderSourceWindow (te::AudioTrack& track,
                                             double renderStartSeconds,
                                             double renderEndSeconds)
    {
        for (auto* rawClip : track.getClips())
        {
            auto* clip = dynamic_cast<te::AudioClipBase*> (rawClip);
            if (clip == nullptr)
                continue;

            // Custom/loop exports render only this timeline window. An invalid
            // clip wholly outside it cannot enter the render graph and must not
            // prevent the user from exporting an unaffected section.
            const auto clipPosition = clip->getPosition();
            if (clipPosition.getEnd().inSeconds() <= renderStartSeconds
                || clipPosition.getStart().inSeconds() >= renderEndSeconds)
                continue;

            const auto window = renderSourceWindowFor (*clip, renderStartSeconds, renderEndSeconds);
            if (hasRenderableAudioSourceWindow (window.sourceLength,
                                                window.sourceStart,
                                                window.playedSourceSpan,
                                                clip->isLooping()))
                continue;

            return "clip \"" + clip->getName() + "\" (" + clip->itemID.toString()
                 + ") on track \"" + track.getName() + "\" (" + track.itemID.toString()
                 + ") has an empty audio source window: effective offset "
                 + juce::String (window.sourceStart, 6) + " s, source length "
                 + juce::String (window.sourceLength, 6)
                 + " s. Trim, relink, or repair the clip before export.";
        }

        return {};
    }

    juce::String invalidRenderSourceWindow (te::Edit& edit,
                                             double renderStartSeconds,
                                             double renderEndSeconds)
    {
        for (auto* track : te::getAudioTracks (edit))
            if (track != nullptr)
                if (auto error = invalidRenderSourceWindow (*track, renderStartSeconds, renderEndSeconds);
                    error.isNotEmpty())
                    return error;
        return {};
    }

    // Where one audio clip's render input stands (see MoshOps::prepareRenderSources).
    struct RenderSourceState
    {
        enum class Kind { ready, generating, idle, missing };
        Kind kind = Kind::ready;
        float progress = 0.0f;   // of the job generating it
        juce::File file;         // the generated file the render waits on
        juce::String what;       // what that file is, for errors
    };

    // True once `f` is on disk and the engine's cached info for it reads as audio. That
    // info is cached the first time anything asks, so a file asked about before its job
    // wrote it reads "invalid" until the job's completion callback re-reads it on the
    // message thread; re-read it here instead of depending on that callback.
    bool isReadableAudioFile (const te::AudioFile& f)
    {
        if (! f.getFile().existsAsFile())
            return false;

        if (! f.isValid())
            f.engine->getAudioFileManager().checkFileForChanges (f);

        return f.isValid();
    }

    RenderSourceState renderSourceState (te::AudioClipBase& clip)
    {
        using Kind = RenderSourceState::Kind;
        auto& engine = clip.edit.engine;
        const auto playFile = clip.getPlaybackFile();

        // Nothing to read, or an ARA clip (its plugin renders it): not generated here.
        if (playFile.isNull() || clip.isUsingARA())
            return {};

        const auto source = clip.getAudioFile();
        auto* wave = dynamic_cast<te::WaveAudioClip*> (&clip);

        // A generated SOURCE (a reversed copy, clip effects, warp-time markers) comes from a
        // RenderManager job, which clip edits start at once.
        if (clip.needsRender())
        {
            const juce::String what = wave != nullptr && wave->getIsReversed() ? "reversed audio"
                                                                               : "rendered source audio";
            auto& renders = engine.getRenderManager();

            if (renders.isProxyBeingGenerated (source))
                return { Kind::generating, renders.getProportionComplete (source, 0.0f), source.getFile(), what };

            if (! isReadableAudioFile (source))
                return { Kind::idle, 0.0f, source.getFile(), what };
        }

        if (playFile == source)
            return {};

        // A playback PROXY (the time-stretched render of a warped clip, or the decoded
        // copy of a compressed file) comes from the AudioProxyGenerator, which only the
        // clip's own timer starts.
        const juce::String what = clip.usesTimeStretchedProxy() ? "time-stretched (warped) audio"
                                                                : "decoded audio";

        if (! clip.needsRender() && ! source.getFile().existsAsFile())
            return { Kind::missing, 0.0f, playFile.getFile(),
                     what + ": its source file " + source.getFile().getFullPathName().quoted() + " is missing" };

        auto& proxies = engine.getAudioFileManager().proxyGenerator;

        if (proxies.isProxyBeingGenerated (playFile))
            return { Kind::generating, proxies.getProportionComplete (playFile), playFile.getFile(), what };

        if (! isReadableAudioFile (playFile))
            return { Kind::idle, 0.0f, playFile.getFile(), what };

        return {};
    }

    juce::String describeRenderClip (te::AudioClipBase& clip)
    {
        auto* track = clip.getTrack();
        return "clip \"" + clip.getName() + "\" (" + clip.itemID.toString() + ")"
             + (track != nullptr ? " on track \"" + track->getName() + "\"" : juce::String());
    }
}

// Offline renders (export_audio, export_stems, export_clip_consolidated, every bounce)
// run synchronously on the message thread. Warped, reversed and compressed-format audio
// clips render from files Tracktion generates in the background, and that generation
// needs the message thread twice: a clip's proxy is only STARTED by its own timer
// (AudioClipBase::timerCallback, 600 ms after the edit), and every generator job hands
// its completion (file validation, the reverse render's result) back through a blocking
// message-thread call. A render that blocks the message thread before then waits on a
// WaveNode that can never become ready until the 20 s render watchdog calls it a stall,
// which is what "warp this, then export" in one agent batch hit.
//
// So before the render is built, wait until every such file the render will read exists:
// start any missing one through the engine's own entry point
// (beginRenderingNewProxyIfNeeded, which fires the clip's pending timer at once) and
// service the message loop in short slices while the jobs run. The wait is bounded by
// progress, like the render watchdog: 20 s with no job advancing is a failure, reported
// per clip. Commands that arrive while it pumps are refused (see execute()) and
// multiplayer applies are held until after the render (heldMpApplies_); timers and other
// async callbacks run as they would between two commands.
juce::String MoshOps::prepareRenderSources (const juce::Array<te::Track*>& tracks,
                                            const juce::Array<te::Clip*>* onlyTheseClips)
{
    using Kind = RenderSourceState::Kind;

    // The render graph builds a node for every enabled clip (muted ones included) on the
    // rendered tracks that process, and on their sub-tracks (submix children render with
    // their folder), narrowed only by allowedClips; it waits for EVERY leaf node, whatever
    // its time, so the render's time range does not narrow this set. Container clips take
    // their own node path and are left to it.
    juce::ReferenceCountedArray<te::AudioClipBase> clips;
    auto addClipsOf = [&] (te::Track* track)
    {
        auto* clipTrack = dynamic_cast<te::ClipTrack*> (track);
        if (clipTrack == nullptr || ! clipTrack->isProcessing (true))
            return;

        for (auto* clip : clipTrack->getClips())
            if (auto* audio = dynamic_cast<te::AudioClipBase*> (clip))
                if (! audio->disabled && dynamic_cast<te::ContainerClip*> (clip) == nullptr
                    && (onlyTheseClips == nullptr || onlyTheseClips->isEmpty() || onlyTheseClips->contains (clip)))
                    clips.addIfNotAlreadyThere (audio);
    };

    for (auto* track : tracks)
    {
        if (track == nullptr)
            continue;

        addClipsOf (track);

        for (auto* sub : track->getAllSubTracks (true))
            addClipsOf (sub);
    }

    constexpr juce::uint32 stallMs = 20000;     // matches the render watchdog's stall window
    constexpr juce::uint32 deadlineMs = 600000;
    const auto startMs = juce::Time::getMillisecondCounter();
    auto lastAdvanceMs = startMs;
    double lastScore = -1.0;
    juce::Array<juce::File> waitedOn;

    const juce::ScopedValueSetter<bool> refuseNestedCommands (preparingRenderSources_, true);
    // Nor may the pump let Tracktion's undo-transaction timer (350 ms after an edit) open a
    // new undo transaction: inside an agent batch that would split the batch in two.
    const te::Edit::UndoTransactionInhibitor keepUndoTransaction (eng.edit());

    for (;;)
    {
        double score = 0.0;
        juce::StringArray pending;

        for (auto* clip : clips)
        {
            const auto state = renderSourceState (*clip);

            if (state.kind == Kind::ready)
            {
                score += 2.0;
                continue;
            }

            if (state.kind == Kind::missing)
                return describeRenderClip (*clip) + " cannot render its " + state.what
                       + ". Relink the clip, then render again.";

            if (state.kind == Kind::generating)
                score += 1.0 + juce::jlimit (0.0, 0.99, (double) state.progress);
            else
                clip->beginRenderingNewProxyIfNeeded();   // starts (or fires the clip's pending) generation

            waitedOn.addIfNotAlreadyThere (state.file);
            pending.add (describeRenderClip (*clip) + ": " + state.what);
        }

        if (pending.isEmpty())
            break;

        const auto nowMs = juce::Time::getMillisecondCounter();

        if (score > lastScore)
        {
            lastScore = score;
            lastAdvanceMs = nowMs;
        }

        if (nowMs - lastAdvanceMs > stallMs || nowMs - startMs > deadlineMs)
            return "clip audio the render needs did not finish generating ("
                   + juce::String ((nowMs - lastAdvanceMs) / 1000) + " s without progress): "
                   + pending.joinIntoString ("; ");

        auto* mm = juce::MessageManager::getInstanceWithoutCreating();

        if (mm != nullptr && mm->isThisTheMessageThread())
            mm->runDispatchLoopUntil (10);
        else
            juce::Thread::sleep (10);
    }

    // A reader that tried a proxy before it existed backs off for several seconds before
    // retrying; clearing that is the last thing the job's own completion callback does.
    auto& engine = eng.edit().engine;
    for (auto& file : waitedOn)
        engine.getAudioFileManager().validateFile (te::AudioFile (engine, file), false);

    return {};
}

void MoshOps::invalidateCommandLogCache()
{
    const juce::ScopedLock sl (commandLogCacheLock_);
    commandLogRecentEntries_.clearQuick();
    commandLogTotal_ = 0;
    commandLogBytes_ = -1;
    commandLogPath_.clear();
    commandLogCachePrimed_ = false;
}

void MoshOps::refreshCommandLogCacheIfNeeded (const juce::File& file)
{
    const auto filePath = file.getFullPathName();
    const auto fileBytes = file.existsAsFile() ? file.getSize() : 0;
    const juce::ScopedLock sl (commandLogCacheLock_);

    if (commandLogCachePrimed_ && commandLogPath_ == filePath && commandLogBytes_ == fileBytes)
        return;

    commandLogRecentEntries_.clearQuick();
    commandLogTotal_ = 0;
    commandLogBytes_ = fileBytes;
    commandLogPath_ = filePath;
    commandLogCachePrimed_ = true;

    if (! file.existsAsFile())
        return;

    if (auto stream = file.createInputStream())
    {
        while (! stream->isExhausted())
        {
            const auto line = stream->readNextLine().trim();
            if (! looksLikeCommandLogRecord (line))
                continue;

            ++commandLogTotal_;

            juce::var parsed;
            if (juce::JSON::parse (line, parsed).failed())
                continue;

            auto entry = makeCommandLogInspectorEntry (parsed);
            if (! entry.isObject())
                continue;

            commandLogRecentEntries_.add (entry);
            if (commandLogRecentEntries_.size() > kCommandLogInspectorMaxEntries)
                commandLogRecentEntries_.remove (0);
        }
    }
}

juce::var MoshOps::cmdSave (const juce::var& args)
{
    const bool ok = eng.save();
    logLine ("save", args, ok, ok ? String() : String ("save failed"), false);
    if (ok) logKeptRenderLabels();   // TASTE-002 — surviving applied renders = soft positives
    return ok ? okResult ("save") : errResult ("save", "save failed");
}

juce::var MoshOps::cmdReload (const juce::var& args)
{
    // FU1 — reload REPLACES the Edit (eng.reloadFromFile), exactly like new_project, so a
    // legacy batch left open across it is force-closed FIRST: its inhibitor is released
    // while its Edit still exists, and `inBatch` does not stay true on the fresh Edit.
    // (As in openProjectFile, a REFUSED reload keeps the current Edit but the batch stays
    // closed: the engine decides refusal inside the same call that would swap the Edit.)
    closeBatchForEditSwap();
    releaseAllVoices();                 // silence held notes while their Edit still exists
    unregisterAllMeterClients();        // old measurers are still valid here
    endGestureWindow();                 // the inhibitor must not outlive the Edit it holds
    closeEditorsForEditSwap();          // an editor holds its plugin; the plugin must not outlive its Edit
    // PRJ-FMT — a newer-format file on disk is refused; the current Edit is kept untouched.
    if (auto refusal = eng.reloadFromFile(); refusal.isNotEmpty())   // reconcileMeterClients() re-registers next frame
    {
        logLine ("reload", args, false, refusal, false);
        emitSnapshotInvalidated();
        return errResult ("reload", refusal);
    }
    logFile = eng.sessionDir().getChildFile ("mosh-log.jsonl");
    invalidateCommandLogCache();
    logLine ("reload", args, true, {}, false);
    emitProjectReplaced ("reload");
    return okResult ("reload");
}

// ─────────────────────────────────────────────────────────────────────────────
// Stage 7 — rights-cleared type-beat LoRA training
// ─────────────────────────────────────────────────────────────────────────────
juce::var MoshOps::cmdImportTrainingSource (const juce::var& args)
{
    String error;
    auto src = trainerRegistry.importSource (args, error);
    if (! error.isEmpty()) return errResult ("import_training_source", error);
    logLine ("import_training_source", args, true, {}, false);
    emitSnapshotInvalidated();
    return okResult ("import_training_source", src);
}

juce::var MoshOps::cmdListTrainingSources (const juce::var&)
{
    return okResult ("list_training_sources", trainerRegistry.listSources());
}

juce::var MoshOps::cmdApproveTrainingSource (const juce::var& args)
{
    String error;
    const auto sourceId = args.getProperty ("sourceId", var()).toString();
    if (sourceId.isEmpty()) return errResult ("approve_training_source", "missing sourceId");
    const bool approved = (bool) args.getProperty ("approved", true);
    auto src = trainerRegistry.approveSource (sourceId, approved, error);
    if (! error.isEmpty()) return errResult ("approve_training_source", error);
    logLine ("approve_training_source", args, true, {}, false);
    emitSnapshotInvalidated();
    return okResult ("approve_training_source", src);
}

juce::var MoshOps::cmdBuildTrainingCorpus (const juce::var& args)
{
    String error;
    auto bundle = trainerRegistry.buildCorpus (args, error);
    if (! error.isEmpty()) return errResult ("build_training_corpus", error);
    logLine ("build_training_corpus", args, true, {}, false);
    emitSnapshotInvalidated();
    return okResult ("build_training_corpus", bundle);
}

juce::var MoshOps::cmdSubmitTrainingJob (const juce::var& args)
{
    if (! trainingJobManager.ensureServiceRunning())
        return errResult ("submit_training_job", trainingJobManager.unavailableReason ("training service unavailable"));

    const auto bundlePath = args.getProperty ("corpusBundle", var()).toString();
    if (bundlePath.isEmpty())
        return errResult ("submit_training_job", "missing corpusBundle");
    const auto config = args.getProperty ("config", var());
    const auto outputDir = args.getProperty ("outputDir", var()).toString();
    const auto jobId = trainingJobManager.submitJob (bundlePath, config, outputDir);
    if (jobId.isEmpty()) return errResult ("submit_training_job", "job submit failed");

    auto* job = new DynamicObject();
    job->setProperty ("jobId", jobId);
    job->setProperty ("status", "queued");
    job->setProperty ("progress", 0.0);
    job->setProperty ("bundlePath", bundlePath);
    job->setProperty ("outputDir", outputDir.isNotEmpty()
                                    ? outputDir
                                    : File (bundlePath).getChildFile ("training-output").getChildFile (jobId).getFullPathName());
    job->setProperty ("config", config);
    trainerRegistry.updateJob (var (job));

    auto* data = new DynamicObject();
    data->setProperty ("jobId", jobId);
    data->setProperty ("bundlePath", bundlePath);
    data->setProperty ("outputDir", job->getProperty ("outputDir"));
    logLine ("submit_training_job", args, true, {}, false);
    emitSnapshotInvalidated();
    return okResult ("submit_training_job", var (data));
}

juce::var MoshOps::cmdTrainingJobStatus (const juce::var& args)
{
    const auto jobId = args.getProperty ("jobId", var()).toString();
    if (jobId.isEmpty()) return errResult ("training_job_status", "missing jobId");
    auto st = trainingJobManager.jobStatus (jobId);
    if (! (bool) st.getProperty ("ok", false))
        return errResult ("training_job_status", st.getProperty ("error", "job lookup failed").toString());

    auto* job = new DynamicObject();
    job->setProperty ("jobId", jobId);
    job->setProperty ("status", st.getProperty ("status", "queued"));
    job->setProperty ("progress", st.getProperty ("progress", 0.0));
    job->setProperty ("error", st.getProperty ("error", var()));
    job->setProperty ("result", st.getProperty ("result", var()));
    // Only the LoRA Lab polls this, but the training popover's job list reads the
    // snapshot: without a nudge when the recorded job changes, that list kept a
    // stopped run at "training 3%" until something else invalidated the snapshot.
    if (trainerRegistry.updateJob (var (job)))
        emitSnapshotInvalidated();
    return okResult ("training_job_status", st);
}

juce::var MoshOps::cmdCancelTrainingJob (const juce::var& args)
{
    const auto jobId = args.getProperty ("jobId", var()).toString();
    if (jobId.isEmpty()) return errResult ("cancel_training_job", "missing jobId");

    // Unlike submit, this never starts the service: jobs live in its memory, so
    // one that is not running has no job to stop, and spawning it would block
    // here only to hear "unknown jobId".
    const auto answer = trainingJobManager.cancelJob (jobId);
    if (! answer.isObject())
        return errResult ("cancel_training_job", "training service unavailable");
    if (! (bool) answer.getProperty ("ok", false))
        return errResult ("cancel_training_job", answer.getProperty ("error", "cancel failed").toString());

    // Record what the service confirmed — the state the job was in — and nothing
    // else. This used to write "cancelled" without reading the answer, which made
    // a recorded job out of a mistyped id and a cancelled run out of a finished one.
    // A stop still has to reach the trainer; training_job_status reports the
    // "cancelled" once it has.
    auto* job = new DynamicObject();
    auto* data = new DynamicObject();
    job->setProperty ("jobId", jobId);
    data->setProperty ("jobId", jobId);
    for (auto* field : { "status", "progress" })
    {
        if (! answer.hasProperty (field)) continue;
        job->setProperty (field, answer[field]);
        data->setProperty (field, answer[field]);
    }
    if (answer.hasProperty ("cancelRequested"))
        data->setProperty ("cancelRequested", answer["cancelRequested"]);
    trainerRegistry.updateJob (var (job));

    logLine ("cancel_training_job", args, true, {}, false);
    emitSnapshotInvalidated();
    return okResult ("cancel_training_job", var (data));
}

// Enroll a trained adapter into the producer's LoRA library, where the render
// path can actually reach it.
//
// This used to copy the artifact to `<session>/training/adapters/<id>/
// adapter.lora.json` — a directory nothing renders from, under a filename whose
// extension lied about an 86MB safetensors. That name is a fossil of the stub
// era, when `adapter.lora.json` WAS the only artifact any trainer produced. The
// render path reads `$MOSH_LORA_DIR/sa3/*.safetensors` (loras/registry.py), so
// importing appeared to work and changed nothing you could hear.
//
// It now routes through the same validate-stage-replace install that
// `promote_lora_checkpoint` uses. The case it uniquely serves is a REMOTE
// (rented-GPU) run: `_remote_train` does not publish takes into `sa3/lab/` the
// way a local run does, so its artifact has no other door into the rack.
juce::var MoshOps::cmdImportLoraAdapter (const juce::var& args)
{
    const auto jobId = args.getProperty ("jobId", var()).toString();
    auto artifactPath = args.getProperty ("artifactPath", var()).toString();
    auto name = args.getProperty ("name", var()).toString().trim();

    if (artifactPath.isEmpty() && jobId.isNotEmpty())
    {
        auto st = trainingJobManager.jobStatus (jobId);
        if ((bool) st.getProperty ("ok", false))
        {
            auto result = st.getProperty ("result", var());
            artifactPath = result.getProperty ("artifact_path", var()).toString();
            if (name.isEmpty())
                name = result.getProperty ("adapter_id", var()).toString();
        }
    }

    if (artifactPath.isEmpty())
        return errResult ("import_lora_adapter", "no artifact to import (pass artifactPath, or a jobId whose run has finished)");
    if (name.isEmpty())
        name = juce::File (artifactPath).getFileNameWithoutExtension();
    if (name.isEmpty())
        return errResult ("import_lora_adapter", "missing 'name' for the imported adapter");

    if (! jobManager.ensureServiceRunning())
        return errResult ("import_lora_adapter", jobManager.unavailableReason ("generative service unavailable"));

    auto* body = new DynamicObject();
    body->setProperty ("path", artifactPath);
    body->setProperty ("name", name);
    body->setProperty ("trigger", args.getProperty ("trigger", ""));
    body->setProperty ("hint", args.getProperty ("hint", ""));
    body->setProperty ("notes", args.getProperty ("notes", ""));

    auto r = jobManager.installLora (var (body));
    if (! (bool) r.getProperty ("ok", false))
    {
        // Pass the reason through: "unsupported source extension: adapter.lora.json"
        // is exactly what a producer importing a STUB run needs to read.
        const auto why = r.getProperty ("error", var()).toString();
        return errResult ("import_lora_adapter", why.isNotEmpty() ? why : juce::String ("import failed"));
    }

    auto* d = new DynamicObject();
    d->setProperty ("name", name);
    d->setProperty ("adapter", r.getProperty ("adapter", var()));
    logLine ("import_lora_adapter", args, true, {}, false);
    return okResult ("import_lora_adapter", var (d));
}

// ── export_clip_consolidated (IMP-001) ───────────────────────────────────────────────
//
// The Moshpit "consolidated export" idea without the Room Bundle: one clip, rendered
// from edit time ZERO to its end, so the leading silence IS the timeline position.
// Dropped onto any DAW at bar 1 (or fed to Re-Imagine's Import Take at bar 1), the
// audio lands exactly where the clip sat in Mosh — no offset arithmetic on either
// side, which is the whole point. Renders through the clip's track chain (the take's
// own sound) but not the master. Rate follows the project setting, else the device.
juce::var MoshOps::cmdExportClipConsolidated (const juce::var& args)
{
    AudioStallWatchdog::ScopedPause stallPause (eng.stallWatchdog());   // see cmdExportAudio
    auto& edit = eng.edit();
    const auto clipId = args.getProperty ("clipId", var()).toString();
    auto* clip = findClip (clipId);
    if (clip == nullptr)
        return errResult ("export_clip_consolidated", "no clip with id " + clipId);
    auto* track = clip->getTrack();
    if (track == nullptr)
        return errResult ("export_clip_consolidated", "clip is not on a track");

    const double clipEnd = clip->getPosition().getEnd().inSeconds();
    if (clipEnd <= 1.0e-4)
        return errResult ("export_clip_consolidated", "clip has no length");
    const double tailSeconds = juce::jlimit (0.0, 30.0, (double) args.getProperty ("tailSeconds", 0.0));
    const double endSec = clipEnd + tailSeconds;

    auto file = args.getProperty ("file", var()).toString().isNotEmpty()
                    ? juce::File (args.getProperty ("file", var()).toString()).withFileExtension (".wav")
                    : eng.sessionDir().getChildFile ("exports")
                          .getChildFile ("clip-" + clipId + "-" + String (Time::getCurrentTime().toMilliseconds()))
                          .withFileExtension (".wav");

    // PRJ-008 defaults, as export_audio: the stored per-project rate/depth, else device.
    auto projectSettings = edit.state.getChildWithName (ids::MOSH_PROJECT);
    double sampleRate = args.hasProperty ("sampleRate") ? (double) args.getProperty ("sampleRate", 0.0)
                      : projectSettings.hasProperty (ids::projectSampleRate) ? (double) projectSettings.getProperty (ids::projectSampleRate)
                      : edit.engine.getDeviceManager().getSampleRate();
    if (sampleRate < 7000.0) sampleRate = 44100.0;
    int bitDepth = args.hasProperty ("bitDepth") ? (int) args.getProperty ("bitDepth", 24)
                 : projectSettings.hasProperty (ids::projectBitDepth) ? (int) projectSettings.getProperty (ids::projectBitDepth)
                 : 24;
    if (bitDepth != 16 && bitDepth != 24 && bitDepth != 32)
        return errResult ("export_clip_consolidated", "bitDepth must be 16, 24, or 32");

    {
        const juce::Array<te::Clip*> onlyThisClip { clip };
        if (auto sourceError = prepareRenderSources ({ track }, &onlyThisClip); sourceError.isNotEmpty())
        {
            logLine ("export_clip_consolidated", args, false, sourceError, false);
            return errResult ("export_clip_consolidated", sourceError);
        }
    }

    // Render exclusivity, exactly as every other offline render here.
    unregisterAllMeterClients();
    {
        auto& transport = edit.getTransport();
        if (transport.isRecording())
        {
            // Same hazard as cmdExportAudio's detach (2026-09-24 finding b): a raw
            // transport.stop() here would land an in-flight recording (on ANY track -- this
            // detaches the whole Edit, not just the clip's) unstamped, never a Part.
            // Finalize it through cmdStopRecording first; refuse the export if that
            // finalize could not land anything.
            juce::String reason;
            if (! finalizeInFlightRecordingOrFail (reason))
                return errResult ("export_clip_consolidated", reason);
        }
        else
        {
            transport.stop (false, false);
        }
        transport.freePlaybackContext();
    }
    settleSamplers();                      // play what each sampler holds, not a stale loaded copy

    file.getParentDirectory().createDirectory();
    file.deleteFile();

    te::Renderer::Parameters params (edit);
    params.destFile = file;
    params.audioFormat = edit.engine.getAudioFileFormatManager().getWavFormat();
    params.bitDepth = bitDepth;
    params.sampleRateForAudio = sampleRate;
    params.blockSizeForAudio = edit.engine.getDeviceManager().getBlockSize();
    if (params.blockSizeForAudio <= 0) params.blockSizeForAudio = 512;
    params.time = { tracktion::TimePosition::fromSeconds (0.0), tracktion::TimePosition::fromSeconds (endSec) };
    juce::Array<te::Track*> just; just.add (track);
    params.tracksToDo = te::toBitSet (just);
    juce::Array<te::Clip*> only; only.add (clip);
    params.allowedClips = only;
    params.usePlugins = true;
    params.useMasterPlugins = false;
    params.createMidiFile = false;
    params.realTimeRender = findSerumRealtimeRenderReason (edit).isNotEmpty();

    juce::String renderError;
    {
        const te::Edit::ScopedRenderStatus srs (edit, true);
        te::TransportControl::stopAllTransports (edit.engine, false, true);
        te::Renderer::turnOffAllPlugins (edit);
        renderError = mosh::runBoundedRender (params, "Mosh consolidated clip export", endSec,
                                              "consolidated export stalled");
        te::Renderer::turnOffAllPlugins (edit);
    }
    if (renderError.isNotEmpty() || ! file.existsAsFile() || file.getSize() == 0)
    {
        file.deleteFile();
        const auto msg = renderError.isNotEmpty() ? renderError : String ("consolidated export produced no file");
        logLine ("export_clip_consolidated", args, false, msg, false);
        return errResult ("export_clip_consolidated", msg);
    }

    logLine ("export_clip_consolidated", args, true, {}, false);   // an export, never undoable
    auto* d = new DynamicObject();
    d->setProperty ("file", file.getFullPathName());
    d->setProperty ("clipId", clipId);
    d->setProperty ("startSeconds", 0.0);
    d->setProperty ("clipStartSeconds", clip->getPosition().getStart().inSeconds());
    d->setProperty ("endSeconds", endSec);
    d->setProperty ("sampleRate", sampleRate);
    d->setProperty ("bitDepth", bitDepth);
    d->setProperty ("frames", (juce::int64) std::llround (endSec * sampleRate));
    return okResult ("export_clip_consolidated", var (d));
}

juce::var MoshOps::cmdExportAudio (const juce::var& args)
{
    // The audio-stall watchdog holds off while this detaches or reopens the device.
    AudioStallWatchdog::ScopedPause stallPause (eng.stallWatchdog());
    auto& edit = eng.edit();

    // ── Format / extension resolution ────────────────────────────────────────
    // The UI speaks generic media-format names ("wav"/"aiff"/"flac"), never engine
    // type names. Resolve them through the Engine's AudioFileFormatManager (the
    // robust path: per-format getters + getFormatFromFileName), and FALL BACK to
    // the default WAV format on anything unknown. An explicitly-requested-but-
    // unsupported format is a hard error (caught before any render).
    auto& afm = edit.engine.getAudioFileFormatManager();

    const auto requestedFormat = args.getProperty ("format", var()).toString().trim().toLowerCase();

    // Map a format keyword -> (juce::AudioFormat*, canonical extension). Empty
    // keyword means "infer from the destination file extension" below.
    struct FormatChoice { juce::AudioFormat* format = nullptr; juce::String extension; };
    auto formatForKeyword = [&afm] (const juce::String& kw) -> FormatChoice
    {
        if (kw == "wav")  return { afm.getWavFormat(),  ".wav" };
        if (kw == "aiff" || kw == "aif") return { afm.getAiffFormat(), ".aiff" };
        if (kw == "flac") return { afm.getFlacFormat(), ".flac" };
        return {};
    };

    if (requestedFormat.isNotEmpty() && formatForKeyword (requestedFormat).format == nullptr)
        return errResult ("export_audio", "unsupported format: " + requestedFormat
                          + " (supported: wav, aiff, flac)");

    auto file = args.getProperty ("file", var()).toString().isNotEmpty()
                    ? juce::File (args.getProperty ("file", var()).toString())
                    : eng.sessionDir().getChildFile ("exports")
                          .getChildFile ("mix-" + String (Time::getCurrentTime().toMilliseconds()))
                          .withFileExtension ("wav");

    // Choose the format: explicit keyword wins; otherwise infer from the file
    // extension; otherwise the default WAV. Then force the destination extension
    // to match the chosen format so the bytes and the name agree.
    juce::AudioFormat* audioFormat = nullptr;
    juce::String formatName = "wav";
    if (requestedFormat.isNotEmpty())
    {
        auto choice = formatForKeyword (requestedFormat);
        audioFormat = choice.format;
        formatName = requestedFormat == "aif" ? "aiff" : requestedFormat;
        file = file.withFileExtension (choice.extension);
    }
    else
    {
        const auto ext = file.getFileExtension().toLowerCase();
        if (ext == ".wav")       { audioFormat = afm.getWavFormat();  formatName = "wav"; }
        else if (ext == ".aiff" || ext == ".aif") { audioFormat = afm.getAiffFormat(); formatName = "aiff"; file = file.withFileExtension (".aiff"); }
        else if (ext == ".flac") { audioFormat = afm.getFlacFormat(); formatName = "flac"; }
        else if (ext == ".mid")  { audioFormat = afm.getDefaultFormat(); formatName = "mid"; }
        else { audioFormat = afm.getDefaultFormat(); formatName = "wav"; file = file.withFileExtension (".wav"); }
    }
    if (audioFormat == nullptr)   // belt-and-braces: never render with a null format
        audioFormat = afm.getDefaultFormat();

    // ── Bit depth ────────────────────────────────────────────────────────────
    // Validate the requested depth against what this format can actually write
    // (getPossibleBitDepths). Reject an unsupported depth rather than silently
    // writing the wrong one. Absent -> 24 (or the format's nearest supported).
    // PRJ-008 — when the export omits bitDepth, default it from the stored per-project
    // setting (NON-mutating read; an invalid/absent tree's hasProperty() is false ->
    // the 24-bit / device-rate defaults below).
    auto projectSettings = eng.edit().state.getChildWithName (ids::MOSH_PROJECT);
    int bitDepth = projectSettings.hasProperty (ids::projectBitDepth)
                       ? (int) projectSettings.getProperty (ids::projectBitDepth)
                       : 24;
    {
        auto depths = audioFormat->getPossibleBitDepths();   // local copy of the Array<int>
        const bool depthRequested = args.hasProperty ("bitDepth");
        if (depthRequested)
        {
            bitDepth = (int) args.getProperty ("bitDepth", 24);
            if (! depths.contains (bitDepth))
            {
                juce::StringArray supported;
                for (auto d : depths) supported.add (String (d));
                return errResult ("export_audio", "format " + formatName + " does not support bit depth "
                                  + String (bitDepth) + " (supported: " + supported.joinIntoString (", ") + ")");
            }
        }
        else if (! depths.isEmpty() && ! depths.contains (bitDepth))
        {
            // Nearest supported to the 24-bit default.
            int best = depths[0];
            for (auto d : depths) if (std::abs (d - 24) < std::abs (best - 24)) best = d;
            bitDepth = best;
        }
    }

    const auto requestedMode = args.getProperty ("renderMode", "auto").toString().toLowerCase();
    if (requestedMode != "auto" && requestedMode != "fast" && requestedMode != "realtime")
        return errResult ("export_audio", "renderMode must be 'auto', 'fast', or 'realtime'");

    String renderMode = requestedMode;
    String renderModeReason;
    if (requestedMode == "auto")
    {
        renderModeReason = findSerumRealtimeRenderReason (edit);
        renderMode = renderModeReason.isNotEmpty() ? "realtime" : "fast";
        if (renderModeReason.isEmpty())
            renderModeReason = "no realtime-only hosted plugin detected";
    }
    else if (requestedMode == "realtime")
    {
        renderModeReason = "requested realtime render";
    }
    else
    {
        renderModeReason = "requested fast render";
    }

    // ── Export range (invariant 78) + delay-tail policy (invariant 81) ──────────
    // Resolved + validated BEFORE the device teardown below so a bad range/tail arg
    // returns an error without a needless freePlaybackContext(). getLoopRange() reads
    // transport CachedValue state and is context-independent either way. The actual
    // resolution/validation math is pure + engine-free (mosh::resolveExportRange,
    // src/moshops/ExportRange.h) so it's unit-testable without a live MoshEngine —
    // see tests/test_export_range.cpp.
    const auto loopRange = edit.getTransport().getLoopRange();
    const auto rangeRes = resolveExportRange (
        edit.getLength().inSeconds(),
        loopRange.getStart().inSeconds(), loopRange.getEnd().inSeconds(),
        args.hasProperty ("range"), args.getProperty ("range", var()).toString(),
        args.hasProperty ("start"), (double) args.getProperty ("start", 0.0),
        args.hasProperty ("end"),   (double) args.getProperty ("end", 0.0),
        args.hasProperty ("tail"),  args.getProperty ("tail", var()).toString(),
        args.hasProperty ("tailSeconds"), (double) args.getProperty ("tailSeconds", 2.0));
    if (! rangeRes.ok)
        return errResult ("export_audio", rangeRes.error);
    const double rStart = rangeRes.rangeStart, rEnd = rangeRes.rangeEnd;
    const juce::String rangeKind = rangeRes.rangeKind, tailKind = rangeRes.tailKind;
    const double tailSeconds = rangeRes.tailSeconds;

    // Reject known-empty source windows before playback-context teardown or
    // Renderer construction. A readable file with an unlooped offset at/past EOF
    // otherwise renders false-success silence, and its warped form can leave the
    // render graph waiting until the watchdog. Looping virtual phases are accepted
    // by hasRenderableAudioSourceWindow and continue to wrap normally.
    if (auto sourceError = invalidRenderSourceWindow (edit, rStart, rEnd); sourceError.isNotEmpty())
    {
        logLine ("export_audio", args, false, sourceError, false);
        return errResult ("export_audio", sourceError);
    }

    // Warped / reversed clips render from background-generated files; have them ready
    // before the render blocks the message thread their jobs need.
    if (auto sourceError = prepareRenderSources (te::getAllTracks (edit), nullptr); sourceError.isNotEmpty())
    {
        logLine ("export_audio", args, false, sourceError, false);
        return errResult ("export_audio", sourceError);
    }

    // Validation failures must not destroy a previous successful export at the
    // requested destination. Only prepare/replace the file once all fail-fast
    // checks above have accepted the render.
    file.getParentDirectory().createDirectory();
    file.deleteFile();

    // Render exclusivity (01 §5): detach the Edit from the device before an
    // offline/realtime export render (asserts otherwise). No-op when no device
    // is attached. Tear down our level-meter taps first — the master tap lives on
    // the playback context we are about to free, and unregisterAllMeterClients()
    // detaches it through its weak reference, so a freed/reused context can never be
    // mistaken for the live one on the next reconcile.
    unregisterAllMeterClients();           // master tap follows the context being freed
    {
        auto& transport = edit.getTransport();
        if (transport.isRecording())
        {
            // A recording still rolling here (a Booth pass or an ordinary take) is about to
            // be detached from the device by the render below. The old transport.stop() call
            // landed it through Tracktion's raw path, bypassing cmdStopRecording -- the take
            // sat on Takes unstamped, never a Part (2026-09-24 finding b). Finalize it
            // through the SAME choke point the Stop pad uses first, so it survives the
            // detach as a real Part; refuse the export rather than land it silently unstamped
            // if that finalize itself could not land anything.
            juce::String reason;
            if (! finalizeInFlightRecordingOrFail (reason))
                return errResult ("export_audio", reason);
        }
        else
        {
            transport.stop (false, false);
        }
        transport.freePlaybackContext();
    }
    // The render below runs on this thread without a message-loop pass, so a sampler edit
    // or reload/open just before this command would otherwise render from the sampler's
    // stale loaded copy: silent after a reload, a muted lane still at full gain.
    settleSamplers();

    const double len = juce::jmax (0.1, rEnd - rStart);

    // Sample rate: honor a valid explicit request (>= 7000), else the stored
    // per-project setting (PRJ-008), else the device rate with the 44100 fallback.
    double sampleRate = edit.engine.getDeviceManager().getSampleRate();
    if (sampleRate < 7000.0)
        sampleRate = 44100.0;
    if (! args.hasProperty ("sampleRate") && projectSettings.hasProperty (ids::projectSampleRate))
    {
        const double projSr = (double) projectSettings.getProperty (ids::projectSampleRate);
        if (projSr >= 7000.0)
            sampleRate = projSr;
    }
    if (args.hasProperty ("sampleRate"))
    {
        const double reqSr = (double) args.getProperty ("sampleRate", sampleRate);
        if (reqSr >= 7000.0)
            sampleRate = reqSr;
    }

    // ── CAP-EXP-001 — TPDF dither on the final requantisation ────────────────
    // The mix bus is 32-bit float; writing 8/16/24-bit throws word length away, and
    // undithered that loss is signal-CORRELATED — on a quiet tonal passage it lands as
    // harmonic distortion, not noise. (JUCE narrows via an arithmetic shift, so the
    // pre-dither path did not even round: AudioData::Int16::setAsInt32LE is `v >> 16`,
    // a floor, with the half-LSB DC offset that implies.) The decorator hands the
    // Renderer a writer that adds ±1 LSB triangular dither and snaps to the destination
    // lattice; see src/audio/TpdfDither.h for why triangular and why not noise-shaped.
    //
    // 32-bit is NOT a word-length reduction, so it never enters this branch and its
    // exports remain byte-identical. MIDI exports have no audio writer at all. Proven on
    // real renders — not on the flag reaching the function — by
    // check_export_dither in scripts/verify-hardware/verify.py.
    //
    // Declared at function scope: the Renderer holds this pointer until the RenderTask
    // below is destroyed.
    mosh::DitheringAudioFormat ditheringFormat (*audioFormat);
    const bool applyDither = ! file.hasFileExtension (".mid")
                             && mosh::DitheringAudioFormat::shouldDither (bitDepth);

    te::Renderer::Parameters params (edit);
    params.destFile = file;
    params.audioFormat = applyDither ? static_cast<juce::AudioFormat*> (&ditheringFormat) : audioFormat;
    params.bitDepth = bitDepth;
    params.sampleRateForAudio = sampleRate;
    params.blockSizeForAudio = edit.engine.getDeviceManager().getBlockSize();
    if (params.blockSizeForAudio <= 0)
        params.blockSizeForAudio = 512;
    params.time = { tracktion::TimePosition::fromSeconds (rStart),
                     tracktion::TimePosition::fromSeconds (rEnd) };
    params.endAllowance = tracktion::TimeDuration::fromSeconds (tailSeconds);
    params.tracksToDo = te::toBitSet (te::getAllTracks (edit));
    params.usePlugins = true;
    params.useMasterPlugins = true;
    params.createMidiFile = file.hasFileExtension (".mid");
    params.realTimeRender = renderMode == "realtime";

    String renderError;
    {
        const te::Edit::ScopedRenderStatus srs (edit, true);
        te::TransportControl::stopAllTransports (edit.engine, false, true);
        te::Renderer::turnOffAllPlugins (edit);

        if (params.tracksToDo.countNumberOfSetBits() > 0
            && params.destFile.hasWriteAccess()
            && ! params.destFile.isDirectory())
        {
            // Defense-in-depth: bound the render loop. If a leaf node can NEVER become ready
            // (e.g. a clip whose source file can't be opened) the loop would otherwise spin
            // forever; runBoundedRender turns that into a clean error instead of an app hang,
            // without mistaking a slow render on a loaded machine for a stuck one.
            const double renderSpan = (rEnd - rStart) + tailSeconds;   // actual rendered span, not the whole edit
            renderError = mosh::runBoundedRender (params, "Mosh export", renderSpan,
                                                  "export render stalled (a clip's audio source could not be read)");

            te::Renderer::turnOffAllPlugins (edit);

            if (renderError.isNotEmpty())
                file.deleteFile();
        }
        else
        {
            renderError = "render target is not writable or no tracks are renderable";
        }
    }

    const bool ok = renderError.isEmpty() && file.existsAsFile() && file.getSize() > 0;

    logLine ("export_audio", args, ok, ok ? String() : (renderError.isNotEmpty() ? renderError : String ("render produced no file")), false);
    if (ok) logKeptRenderLabels();   // TASTE-002 — surviving applied renders = soft positives
    if (! ok) return errResult ("export_audio", renderError.isNotEmpty() ? renderError : String ("export render failed"));

    auto* data = new DynamicObject();
    data->setProperty ("file", file.getFullPathName());
    data->setProperty ("format", formatName);
    if (formatName != "mid")   // bit depth / sample rate are meaningless for a MIDI export
    {
        data->setProperty ("bitDepth", bitDepth);
        data->setProperty ("sampleRate", sampleRate);
        // Report it rather than leaving the producer to infer it: "was this master
        // dithered?" is a question about the file that only the exporter can answer.
        data->setProperty ("dither", applyDither ? "tpdf" : "none");
    }
    data->setProperty ("bytes", (juce::int64) file.getSize());
    data->setProperty ("seconds", len);
    data->setProperty ("range", rangeKind);
    data->setProperty ("rangeStart", rStart);
    data->setProperty ("rangeEnd", rEnd);
    data->setProperty ("tail", tailKind);
    data->setProperty ("endAllowance", tailSeconds);
    data->setProperty ("renderModeRequested", requestedMode);
    data->setProperty ("renderMode", renderMode);
    data->setProperty ("renderModeReason", renderModeReason);
    data->setProperty ("realTimeRender", params.realTimeRender);
    return okResult ("export_audio", var (data));
}

bool MoshOps::writeSilentStemFile (const juce::File& dest, juce::AudioFormat* format, int bitDepth,
                                   double sampleRate, double lengthSeconds)
{
    if (format == nullptr) return false;
    dest.deleteFile();
    std::unique_ptr<juce::FileOutputStream> os (dest.createOutputStream());
    if (os == nullptr) return false;

    const int numChannels = 2;   // stereo, matching the rest of the stem set
    std::unique_ptr<juce::AudioFormatWriter> writer (
        format->createWriterFor (os.get(), sampleRate, (unsigned) numChannels, bitDepth, {}, 0));
    if (writer == nullptr) return false;
    os.release();   // the writer owns the stream now

    const int numSamples = juce::jmax (1, (int) std::ceil (lengthSeconds * sampleRate));
    juce::AudioBuffer<float> silence (numChannels, numSamples);
    silence.clear();
    const bool wrote = writer->writeFromAudioSampleBuffer (silence, 0, numSamples);
    writer.reset();   // flush + close before the caller reads the file back
    return wrote;
}

// ─────────────────────────────────────────────────────────────────────────────
// G7 — cmdExportStems: one WAV/AIFF/FLAC per visible, non-empty audio track, ALL
// sharing the same {0, editLength} render window (the "common zero point" — a
// track whose clips start at bar 8 yields a stem with 8 bars of leading silence,
// so every stem is the same length and re-imports aligned). Mirrors
// cmdExportAudio's format/bit-depth/sample-rate resolution (deliberately kept
// self-contained rather than sharing a helper — see the spec §2 "shared-helper
// refactor (recommended)" note; duplication is the smaller, lower-risk diff and
// the golden/verify gate catches any drift) and reuses bounceClipToWav's
// single-track render primitive in a loop instead of a single all-tracks render.
// NON-undoable (read/render, no ValueTree mutation the undo system needs to
// know about) — same posture as export_audio.
//
// ── UPDATE: the upstream toBitSet bug described below is ROOT-FIXED by Mosh
// dependency patch 0009 (patches/0009-tracktion-tobitset-respect-given-tracks.patch),
// which also fixes bounce_track/freeze_track isolation. The allowedClips
// workaround here is retained — and post-0009 it is the ONLY isolation this
// command wants: tracksToDo must stay the FULL graph (see the inline comment at
// the render params) so each stem keeps its send/return wet and the stems still
// null against the mix. The history stands:
//
// ── CORRECTNESS FIX (found by adversarial review, empirically reproduced): the
// original version of this command set ONLY `params.tracksToDo = te::toBitSet(one)`
// to try to isolate the single target track, per the spec's "NO allowedClips —
// we render the whole track" design. That design was built on a false premise:
// `te::toBitSet()` in the PINNED tracktion_engine clone (2877b621,
// modules/tracktion_engine/model/edit/tracktion_EditUtilities.cpp:179-193) does
// NOT restrict the bitset to the tracks passed in — it's an upstream bug. Its body
// loops `t` over `getAllTracks(edit)` and sets the bit whenever
// `allTracks.indexOf(t) >= 0`, which is trivially true for every t (t is drawn
// FROM allTracks), so it unconditionally sets every track's bit regardless of the
// `tracks` array argument. `params.tracksToDo` therefore evaluated to "every
// track in the edit" no matter which single track was passed in, and
// `cnp.allowedTracks` (tracktion_Renderer.cpp:38/140) ended up permitting ALL
// tracks — so every "stem" actually rendered the full mix. Verified by reading
// the upstream source (see the exact lines above); `bounceClipToWav` (:6867)
// never hit this because it ALSO sets `params.allowedClips` to the one clip it
// wants, and `allowedClips` is filtered independently, per-clip, in
// EditNodeBuilder.cpp regardless of tracksToDo/allowedTracks — so its bug was
// silently masked. The fix: populate `params.allowedClips` with every clip that
// belongs to the target track (not just one), which genuinely isolates it the
// same proven way bounceClipToWav does. `tracksToDo` is left set (harmless —
// it's not load-bearing for isolation) only because the render-gate check below
// reads `tracksToDo.countNumberOfSetBits() > 0`.
//
// One wrinkle: `allowedClips` can't express "zero clips" — an EMPTY array means
// "no filter" (ALL clips), not "no clips." So a genuinely clip-less track
// (`includeEmpty:true`) is written directly as silence via writeSilentStemFile,
// bypassing te::Renderer for that one stem.
// ─────────────────────────────────────────────────────────────────────────────
juce::var MoshOps::cmdExportStems (const juce::var& args)
{
    AudioStallWatchdog::ScopedPause stallPause (eng.stallWatchdog());   // see cmdExportAudio
    auto& edit = eng.edit();

    // ── Format / extension resolution (trimmed-down cmdExportAudio copy — stems
    // take a destination "dir", not a per-file "file", so there is no extension-
    // inference-from-filename branch to mirror). ───────────────────────────────
    auto& afm = edit.engine.getAudioFileFormatManager();
    const auto requestedFormat = args.getProperty ("format", var()).toString().trim().toLowerCase();

    struct FormatChoice { juce::AudioFormat* format = nullptr; juce::String extension; };
    auto formatForKeyword = [&afm] (const juce::String& kw) -> FormatChoice
    {
        if (kw == "wav")  return { afm.getWavFormat(),  ".wav" };
        if (kw == "aiff" || kw == "aif") return { afm.getAiffFormat(), ".aiff" };
        if (kw == "flac") return { afm.getFlacFormat(), ".flac" };
        return {};
    };

    juce::AudioFormat* audioFormat = afm.getWavFormat();
    juce::String formatName = "wav";
    juce::String extension = ".wav";
    if (requestedFormat.isNotEmpty())
    {
        auto choice = formatForKeyword (requestedFormat);
        if (choice.format == nullptr)
            return errResult ("export_stems", "unsupported format: " + requestedFormat
                              + " (supported: wav, aiff, flac)");
        audioFormat = choice.format;
        formatName  = requestedFormat == "aif" ? "aiff" : requestedFormat;
        extension   = choice.extension;
    }
    if (audioFormat == nullptr)   // belt-and-braces: never render with a null format
        audioFormat = afm.getDefaultFormat();

    // ── Bit depth — PRJ-008: default from the stored per-project setting, same
    // precedence as cmdExportAudio. ─────────────────────────────────────────────
    auto projectSettings = edit.state.getChildWithName (ids::MOSH_PROJECT);
    int bitDepth = projectSettings.hasProperty (ids::projectBitDepth)
                       ? (int) projectSettings.getProperty (ids::projectBitDepth)
                       : 24;
    {
        auto depths = audioFormat->getPossibleBitDepths();
        if (args.hasProperty ("bitDepth"))
        {
            bitDepth = (int) args.getProperty ("bitDepth", 24);
            if (! depths.contains (bitDepth))
            {
                juce::StringArray supported;
                for (auto d : depths) supported.add (String (d));
                return errResult ("export_stems", "format " + formatName + " does not support bit depth "
                                  + String (bitDepth) + " (supported: " + supported.joinIntoString (", ") + ")");
            }
        }
        else if (! depths.isEmpty() && ! depths.contains (bitDepth))
        {
            int best = depths[0];
            for (auto d : depths) if (std::abs (d - 24) < std::abs (best - 24)) best = d;
            bitDepth = best;
        }
    }

    // ── Sample rate — same PRJ-008 precedence as cmdExportAudio. ────────────────
    double sampleRate = edit.engine.getDeviceManager().getSampleRate();
    if (sampleRate < 7000.0)
        sampleRate = 44100.0;
    if (! args.hasProperty ("sampleRate") && projectSettings.hasProperty (ids::projectSampleRate))
    {
        const double projSr = (double) projectSettings.getProperty (ids::projectSampleRate);
        if (projSr >= 7000.0)
            sampleRate = projSr;
    }
    if (args.hasProperty ("sampleRate"))
    {
        const double reqSr = (double) args.getProperty ("sampleRate", sampleRate);
        if (reqSr >= 7000.0)
            sampleRate = reqSr;
    }

    const auto requestedMode = args.getProperty ("renderMode", "auto").toString().toLowerCase();
    if (requestedMode != "auto" && requestedMode != "fast" && requestedMode != "realtime")
        return errResult ("export_stems", "renderMode must be 'auto', 'fast', or 'realtime'");

    // Destination directory: explicit `dir` arg, else sessionDir/exports/stems-<ms>.
    juce::File dir = args.getProperty ("dir", var()).toString().isNotEmpty()
        ? juce::File (args.getProperty ("dir", var()).toString())
        : eng.sessionDir().getChildFile ("exports")
              .getChildFile ("stems-" + String (Time::getCurrentTime().toMilliseconds()));
    dir.createDirectory();

    const bool includeEmpty = (bool) args.getProperty ("includeEmpty", false);

    // Freeze the requested set and validate every non-empty track before touching
    // playback or writing any file. This makes a stem set atomic: an invalid
    // source window cannot be silently omitted while other tracks report success.
    struct PlannedStem
    {
        te::AudioTrack* track = nullptr;
        int index = -1;
        juce::Array<te::Clip*> clips;
        juce::File file;
    };
    std::vector<PlannedStem> plannedStems;
    int index = 0;   // matches snapshot()'s track index (moshHidden filtered)
    for (auto* track : te::getAudioTracks (edit))
    {
        if (track == nullptr) continue;
        if ((bool) track->state.getProperty (ids::moshHidden, false)) continue;
        const int trackIndex = index++;
        const auto clips = track->getClips();
        if (! includeEmpty && clips.isEmpty()) continue;

        if (auto sourceError = invalidRenderSourceWindow (*track, 0.0, edit.getLength().inSeconds());
            sourceError.isNotEmpty())
        {
            logLine ("export_stems", args, false, sourceError, false);
            return errResult ("export_stems", sourceError);
        }

        plannedStems.push_back ({ track, trackIndex, clips,
            dir.getChildFile (stemFileBaseName (trackIndex, track->getName())).withFileExtension (extension) });
    }

    if (plannedStems.empty())
        return errResult ("export_stems", "no renderable tracks (all empty or hidden)");

    {
        juce::Array<te::Track*> stemTracks;
        for (auto& plan : plannedStems)
            stemTracks.add (plan.track);

        if (auto sourceError = prepareRenderSources (stemTracks, nullptr); sourceError.isNotEmpty())
        {
            logLine ("export_stems", args, false, sourceError, false);
            return errResult ("export_stems", sourceError);
        }
    }

    // Clear every requested destination up front. If a later runtime render fails,
    // the cleanup below removes the entire planned set, including earlier successes.
    for (auto& plan : plannedStems)
        plan.file.deleteFile();

    // Render exclusivity (01 §5), done ONCE for the whole stem set — mirrors
    // cmdExportAudio's teardown; the master tap re-attaches to the NEXT context on its
    // own (weak-reference detach in unregisterAllMeterClients()).
    unregisterAllMeterClients();
    {
        auto& transport = edit.getTransport();
        if (transport.isRecording())
        {
            // Same hazard as cmdExportAudio's detach (2026-09-24 finding b): finalize an
            // in-flight recording through cmdStopRecording first, so it survives as a real
            // Part instead of landing unstamped when the render below detaches the Edit.
            juce::String reason;
            if (! finalizeInFlightRecordingOrFail (reason))
                return errResult ("export_stems", reason);
        }
        else
        {
            transport.stop (false, false);
        }
        transport.freePlaybackContext();
    }
    settleSamplers();                      // as cmdExportAudio: no stale sampler sound lists

    // Edit-wide render mode: one realtime-only hosted synth (e.g. Serum) anywhere in
    // the edit forces ALL stems to render realtime — a safe superset, computed once
    // rather than per-track (mirrors cmdExportAudio's "auto" resolution).
    const bool realtime = requestedMode == "realtime"
                          || (requestedMode == "auto" && findSerumRealtimeRenderReason (edit).isNotEmpty());

    const double len = juce::jmax (0.1, edit.getLength().inSeconds());
    int blockSize = edit.engine.getDeviceManager().getBlockSize();
    if (blockSize <= 0) blockSize = 512;

    juce::Array<var> stems;
    juce::String firstError;

    for (auto& plan : plannedStems)
    {
        auto* t = plan.track;
        const int myIndex = plan.index;
        const auto& trackClips = plan.clips;
        auto file = plan.file;

        juce::String renderError;

        if (trackClips.isEmpty())
        {
            // includeEmpty:true on a genuinely clip-less track — allowedClips can't express
            // "zero clips" (see the comment above this function), so write silence directly
            // at the common-zero-point length instead of going through te::Renderer.
            if (! writeSilentStemFile (file, audioFormat, bitDepth, sampleRate, len))
                renderError = "could not write a silent stem file";
        }
        else
        {
            te::Renderer::Parameters params (edit);
            params.destFile           = file;
            params.audioFormat        = audioFormat;
            params.bitDepth           = bitDepth;
            params.sampleRateForAudio = sampleRate;
            params.blockSizeForAudio  = blockSize;
            params.time               = { tracktion::TimePosition(), edit.getLength() };   // COMMON zero point — every stem shares this window
            // ALL tracks in the graph, ONE track's clips as the source. allowedClips is
            // the per-track isolation mechanism; the full-graph tracksToDo keeps aux
            // return/submix tracks alive so a stem carries its track's send (reverb/bus)
            // contribution — that's what makes the stems sum null against the mix.
            // (Pre-patch-0009 this line passed `one` and got the same full graph only
            // because the buggy toBitSet marked every track; with 0009 a single-track
            // bitset became genuinely restrictive and silently dropped every stem's
            // send/return wet — caught by the conformance "stems null against the mix"
            // verdict on PR #662.)
            params.tracksToDo         = te::toBitSet (te::getAllTracks (edit));
            params.allowedClips.addArray (trackClips);        // ← the ACTUAL per-track isolation mechanism
            params.usePlugins         = true;                 // instrument + insert FX = the track's own post-fader sound
            params.useMasterPlugins   = false;                // pre-master — sum of stems + master chain reproduces the mix
            params.createMidiFile     = false;
            params.realTimeRender     = realtime;

            const te::Edit::ScopedRenderStatus srs (edit, true);
            te::TransportControl::stopAllTransports (edit.engine, false, true);
            te::Renderer::turnOffAllPlugins (edit);

            if (params.tracksToDo.countNumberOfSetBits() > 0
                && params.destFile.hasWriteAccess()
                && ! params.destFile.isDirectory())
            {
                // Same bounded loop as cmdExportAudio / bounceTrackToWav, so ONE bad track's
                // stalled render (e.g. an unreadable source) errors cleanly instead of
                // hanging the whole stem set.
                renderError = mosh::runBoundedRender (params, "Mosh stem export", len,
                                                      "stem render stalled (a clip's audio source could not be read)");

                te::Renderer::turnOffAllPlugins (edit);

                if (renderError.isNotEmpty())
                    file.deleteFile();
            }
            else
            {
                renderError = "render target is not writable or no tracks are renderable";
            }
        }

        if (renderError.isNotEmpty())
        {
            firstError = t->getName() + ": " + renderError;
            break;
        }

        if (file.existsAsFile() && file.getSize() > 0)
        {
            auto* so = new DynamicObject();
            so->setProperty ("trackId",   t->itemID.toString());
            so->setProperty ("logicalId", logicalid::ensureTrack (t->state));
            so->setProperty ("name",      t->getName());
            so->setProperty ("index",     myIndex);
            so->setProperty ("file",      file.getFullPathName());
            so->setProperty ("bytes",     (juce::int64) file.getSize());
            stems.add (var (so));
        }
        else
        {
            firstError = t->getName() + ": render produced no stem file";
            break;
        }
    }

    if (firstError.isNotEmpty())
    {
        for (auto& plan : plannedStems)
            plan.file.deleteFile();
        logLine ("export_stems", args, false, firstError, false);
        return errResult ("export_stems", firstError);
    }

    const bool ok = stems.size() == (int) plannedStems.size();
    logLine ("export_stems", args, ok, ok ? String() : String ("incomplete stem set"), false);
    if (! ok)
    {
        for (auto& plan : plannedStems)
            plan.file.deleteFile();
        return errResult ("export_stems", "incomplete stem set");
    }

    auto* data = new DynamicObject();
    data->setProperty ("dir",        dir.getFullPathName());
    data->setProperty ("format",     formatName);
    data->setProperty ("bitDepth",   bitDepth);
    data->setProperty ("sampleRate", sampleRate);
    data->setProperty ("seconds",    len);
    data->setProperty ("count",      stems.size());
    data->setProperty ("stems",      var (stems));
    return okResult ("export_stems", var (data));
}

// ─────────────────────────────────────────────────────────────────────────────
// Wave: settings — audio device picker + project lifecycle
//
// Device + project commands are NON-undoable by design (no beginNewTransaction):
// a device change is a machine preference (like set_metronome) and new/open/save-as
// replace or persist the whole Edit — there is nothing to put on the Edit's own
// undo stack, and pushing an empty transaction would silently undo an unrelated
// prior edit. All log undoable:false. list_audio_devices is read-only (no log).
// ─────────────────────────────────────────────────────────────────────────────

juce::var MoshOps::currentAudioSelection (const juce::String& requestedOutput)
{
    // Lightweight current-selection summary for the snapshot's audio{} block + the
    // set_audio_device result. NO full device lists here (those stay behind the
    // on-demand list_audio_devices so the snapshot stays small).
    auto& dm = adm();
    auto setup = dm.getAudioDeviceSetup();
    auto* o = new DynamicObject();
    o->setProperty ("type", dm.getCurrentAudioDeviceType());
    o->setProperty ("outputDevice", setup.outputDeviceName);
    o->setProperty ("inputDevice", setup.inputDeviceName);
    o->setProperty ("sampleRate", setup.sampleRate);
    o->setProperty ("bufferSize", setup.bufferSize);
    o->setProperty ("requestedOutputDevice",
                    requestedOutput.isNotEmpty() ? requestedOutput : setup.outputDeviceName);
    o->setProperty ("activeOutputDevice",
                    dm.getCurrentAudioDevice() != nullptr
                        ? dm.getCurrentAudioDevice()->getName() : String());
    o->setProperty ("audioReady", eng.audioReady());
    // Additive. "speakers" | "headphones" | "unknown" for the open output, as the last
    // audio_route event said it (MoshOps.AudioRoute.cpp); always "unknown" headless and off
    // macOS. intendedOutputDevice is the output the user last picked by hand, when there
    // is one -- it differs from outputDevice while that device is unplugged.
    o->setProperty ("outputRoute", outputRoute_);
    if (const auto intended = intendedOutput(); intended.output.isNotEmpty())
        o->setProperty ("intendedOutputDevice", intended.output);

    // Monitoring delay, as the open device reports it (additive, read-only). `combining`
    // says how the input and output are joined: one device ("single"), two devices as one
    // private CoreAudio aggregate ("aggregate"), or two devices through JUCE's FIFO
    // ("fifo", the slow fallback) — see audio/CombinedAudioDevice.h. The estimate is the
    // device path only; plugin latency on the monitored track is extra.
    if (auto* device = dm.getCurrentAudioDevice())
    {
        const auto mode = audio::combineModeOf (device, setup.inputDeviceName, setup.outputDeviceName);
        const double rate = device->getCurrentSampleRate();
        o->setProperty ("combining", audio::combineModeName (mode));
        if (mode != audio::CombineMode::none && rate > 0.0)
        {
            const auto ms = [rate] (int samples) { return std::round (samples * 10000.0 / rate) / 10.0; };
            o->setProperty ("monitorLatencyMs",
                            ms (audio::estimatedRoundTripSamples (mode, device->getInputLatencyInSamples(),
                                                                  device->getOutputLatencyInSamples(),
                                                                  device->getCurrentBufferSizeSamples())));
        }
    }
    return var (o);
}

juce::var MoshOps::cmdListAudioDevices (const juce::var&)
{
    // Read-only enumeration — no transaction, no log line. The scan is gated on
    // REGISTERED DEVICE TYPES, not on an open device: CoreAudio enumeration does
    // not need one, and the DEGRADED state (audioRequested but the open failed —
    // the Settings panel is exactly where the user recovers from it) must still
    // see every device. Headless (no audio) the engine never adds system device
    // types (MoshEngine addSystemAudioIODeviceTypes returns false), so `types`
    // stays the well-formed empty array and audioEnabled:false, as before.
    auto& dm = adm();

    Array<var> types;
    if (! dm.getAvailableDeviceTypes().isEmpty())
        for (auto* type : dm.getAvailableDeviceTypes())
        {
            if (type == nullptr) continue;
            type->scanForDevices();                          // required before getDeviceNames

            Array<var> outputs, inputs;
            for (auto& n : type->getDeviceNames (false)) outputs.add (n);
            for (auto& n : type->getDeviceNames (true))  inputs.add (n);

            auto* to = new DynamicObject();
            to->setProperty ("name", type->getTypeName());
            to->setProperty ("outputs", outputs);
            to->setProperty ("inputs", inputs);
            types.add (var (to));
        }

    // Valid sample-rate / buffer-size lists are only meaningful when a device is
    // open (null headless → empty arrays).
    Array<var> sampleRates, bufferSizes;
    int defaultBufferSize = 0;
    if (auto* dev = dm.getCurrentAudioDevice())
    {
        for (auto sr : dev->getAvailableSampleRates()) sampleRates.add (sr);
        for (auto bs : dev->getAvailableBufferSizes()) bufferSizes.add (bs);
        defaultBufferSize = dev->getDefaultBufferSize();
    }

    // CAP-TRN-005 — the destinations the CLICK can be routed to. Deliberately a
    // different list from `types` above: tracktion routes the click by te::OutputDevice
    // NAME (Edit::setClickTrackOutput → findOutputDeviceWithName), not by the JUCE
    // device-type/deviceID vocabulary the rest of this result speaks, and the list spans
    // wave AND midi outs. The sentinels come first — findOutputDeviceWithName resolves
    // them to "whatever the default is right now", so a producer who later swaps
    // interfaces keeps a working route. Headless this is exactly the audio sentinel and
    // nothing else: no real device exists, and the MIDI sentinel is only offered when
    // there is at least one MIDI out for it to mean something.
    Array<var> clickOutputs;
    {
        auto addClickOutput = [&clickOutputs] (const juce::String& deviceName, bool isMidi)
        {
            auto* co = new DynamicObject();
            co->setProperty ("name", deviceName);
            co->setProperty ("isMidi", isMidi);
            clickOutputs.add (var (co));
        };
        addClickOutput (te::DeviceManager::getDefaultAudioOutDeviceName (false), false);
        auto& tdm = eng.engine().getDeviceManager();
        for (int i = 0; i < tdm.getNumWaveOutDevices(); ++i)
            if (auto* wo = tdm.getWaveOutDevice (i))
                addClickOutput (wo->getName(), false);
        if (tdm.getNumMidiOutDevices() > 0)
            addClickOutput (te::DeviceManager::getDefaultMidiOutDeviceName (false), true);
        for (int i = 0; i < tdm.getNumMidiOutDevices(); ++i)
            if (auto* mo = tdm.getMidiOutDevice (i))
                addClickOutput (mo->getName(), true);
    }

    auto* data = new DynamicObject();
    data->setProperty ("types", types);
    data->setProperty ("current", currentAudioSelection());
    data->setProperty ("sampleRates", sampleRates);
    data->setProperty ("bufferSizes", bufferSizes);
    data->setProperty ("defaultBufferSize", defaultBufferSize);
    data->setProperty ("audioEnabled", eng.hasAudio());
    data->setProperty ("audioReady", eng.audioReady());
    data->setProperty ("clickOutputs", clickOutputs);
    return okResult ("list_audio_devices", var (data));
}

juce::var MoshOps::cmdListMidiInputs (const juce::var&)
{
    // Read-only MIDI-input enumeration (CTL-001) — modelled on cmdListAudioDevices:
    // no transaction, no log line, no event. Headless (no audio device) the engine's
    // MIDI device list is empty (devices are only enumerated once CoreAudio/MIDI is
    // up), so `inputs` is a well-formed empty array. The live note flow (controller ->
    // armed instrument track -> audible synth) is hardware-gated and verified live.
    auto& dm = eng.engine().getDeviceManager();

    Array<var> inputs;
    for (auto& mi : dm.getMidiInDevices())
    {
        if (mi == nullptr) continue;

        auto* o = new DynamicObject();
        o->setProperty ("name", mi->getName());
        o->setProperty ("alias", mi->getAlias());
        o->setProperty ("deviceID", mi->getDeviceID());
        o->setProperty ("enabled", mi->isEnabled());
        switch (mi->getMonitorMode())
        {
            case te::InputDevice::MonitorMode::off:       o->setProperty ("monitor", "off"); break;
            case te::InputDevice::MonitorMode::on:        o->setProperty ("monitor", "on"); break;
            case te::InputDevice::MonitorMode::automatic: o->setProperty ("monitor", "automatic"); break;
            default:                                      o->setProperty ("monitor", "automatic"); break;
        }
        inputs.add (var (o));
    }

    auto* data = new DynamicObject();
    data->setProperty ("inputs", inputs);
    data->setProperty ("audioEnabled", eng.hasAudio());
    return okResult ("list_midi_inputs", var (data));
}

juce::var MoshOps::cmdListDirectory (const juce::var& args)
{
    // BRW-001 — content/file browser enumerator. STRICTLY READ-ONLY: no transaction,
    // no log line, no event. Like cmdListAudioDevices / cmdGetCommandLog it returns
    // okResult(...) directly — listing the filesystem must never pollute the undo
    // stack or mosh-log.jsonl. There is no new mutation path: the UI imports a chosen
    // file via the existing import_clip command (which re-validates at import time).
    //
    // Never recurses (one level per call). Never writes / deletes / mkdir. Graceful on
    // a missing / not-a-directory / permission-denied path: returns ok:true with
    // exists:false + an error string + the well-known roots so the UI can recover.
    // errResult is reserved for a genuinely malformed request.
    return okResult ("list_directory", directory_listing::buildData (eng.sessionDir(), args));
}

juce::var MoshOps::cmdGetCommandLog (const juce::var& args)
{
    // READ-ONLY inspector over the canonical command log (mosh-log.jsonl). This is
    // the one command that must NOT log/transact/emit — doing so would pollute the
    // very file it returns (and make get_command_log appear in its own results).
    // Modelled on cmdListAudioDevices / cmdListPlugins: returns okResult directly.
    int limit = (int) args.getProperty ("limit", 50);
    if (limit <= 0) limit = 50;
    if (limit > kCommandLogInspectorMaxEntries) limit = kCommandLogInspectorMaxEntries;

    const auto file = eng.sessionDir().getChildFile ("mosh-log.jsonl");
    refreshCommandLogCacheIfNeeded (file);

    Array<var> recent;
    int total = 0;
    double logBytes = 0.0;
    {
        const juce::ScopedLock sl (commandLogCacheLock_);
        total = (int) commandLogTotal_;
        logBytes = (double) juce::jmax (commandLogBytes_, (juce::int64) 0);

        for (int i = commandLogRecentEntries_.size() - 1; i >= 0 && recent.size() < limit; --i)
            recent.add (commandLogRecentEntries_.getReference (i));
    }

    // CAP-PRJ-005 — the viewer becomes clickable, so it needs to know two more things:
    // where the session is NOW, and which of the stamps it is showing can still be
    // reached. Both come from the live undo timeline, not from the file — a stamp in the
    // file is a historical fact, reachability is a property of the present. Syncing here
    // keeps the answer honest even when the last thing to move the stack was not a
    // command (Tracktion's own idle transaction close, an eviction).
    syncUndoMirror();

    auto* data = new DynamicObject();
    data->setProperty ("entries", recent);
    data->setProperty ("total", total);
    data->setProperty ("limit", limit);
    data->setProperty ("logBytes", logBytes);
    data->setProperty ("currentTxn", currentHistoryTxn());
    data->setProperty ("restorableTxns", restorableHistoryTxns());
    return okResult ("get_command_log", var (data));
}

// Applies a device-setup patch (type/output/input/sampleRate/bufferSize) to the
// AudioDeviceManager. Returns the error string (empty == success). NO logging / no
// snapshot emit — the callers (set_audio_device / set_buffer_size) log exactly once
// under their own command name so the JSONL has one line per user action.
juce::String MoshOps::applyAudioDeviceSetup (const juce::var& args)
{
    auto& dm = adm();

    // Device type switch (optional).
    const auto type = args.getProperty ("type", var()).toString();
    if (type.isNotEmpty() && type != dm.getCurrentAudioDeviceType())
        dm.setCurrentAudioDeviceType (type, true);

    auto setup = dm.getAudioDeviceSetup();
    const bool hasInputPatch = args.hasProperty ("inputDevice");
    const auto requestedInput = hasInputPatch
        ? args.getProperty ("inputDevice", var()).toString()
        : juce::String();
    if (args.hasProperty ("outputDevice"))
        setup.outputDeviceName = args.getProperty ("outputDevice", var()).toString();
    if (hasInputPatch && requestedInput.isEmpty())
    {
        setup.inputDeviceName.clear();
        setup.inputChannels.clear();
        setup.useDefaultInputChannels = false;
    }
    if (args.hasProperty ("sampleRate"))
        setup.sampleRate = (double) args.getProperty ("sampleRate", 0.0);
    if (args.hasProperty ("bufferSize"))
        setup.bufferSize = (int) args.getProperty ("bufferSize", 0);
    setup.useDefaultOutputChannels = true;

    // setAudioDeviceSetup returns an ERROR STRING (empty == success) — do not invert.
    const auto err = dm.setAudioDeviceSetup (setup, true);
    if (err.isNotEmpty())
        return err;

    if (hasInputPatch && requestedInput.isNotEmpty())
        if (const auto inputError = eng.activateAudioInput (requestedInput);
            inputError.isNotEmpty())
            return inputError;

    // Rebuild Tracktion's wave-device wrappers + flush the async device update
    // before the next snapshot.
    eng.engine().getDeviceManager().rescanWaveDeviceList();
    if (auto* mm = juce::MessageManager::getInstanceWithoutCreating())
        mm->runDispatchLoopUntil (50);

    if (! eng.audioReady())
        return eng.audioReadinessError();

    // PRE-001 — persist the chosen device setup to the session dir so it is restored
    // on the next launch (MoshEngine reads it before the MOSH_AUDIO_OUTPUT_DEVICE env
    // fallback). A machine/whole-app preference, written without the undo manager.
    if (auto stateXml = std::unique_ptr<juce::XmlElement> (adm().createStateXml()))
        stateXml->writeTo (eng.sessionDir().getChildFile ("audio-device.xml"));

    return {};
}

juce::var MoshOps::cmdSetAudioDevice (const juce::var& args)
{
    AudioStallWatchdog::ScopedPause stallPause (eng.stallWatchdog());   // see cmdExportAudio
    // Graceful degradation: a HEADLESS / no-audio session has no device to drive.
    // Log the failed attempt (undoable:false) so the JSONL trail records it, then
    // return a real, honest error (NOT a crash). The DEGRADED state (audio was
    // requested but the open failed) is NOT refused: picking a working device from
    // the Settings panel is exactly how the user recovers, and JUCE's
    // AudioDeviceManager can open it without the engine's own flag.
    if (! eng.hasAudio() && ! eng.audioRequested())
    {
        logLine ("set_audio_device", args, false, "no audio device in this session", false);
        return errResult ("set_audio_device", "no audio device in this session");
    }

    // A HEAR click over the speakers asks for the output the singer chose to come back
    // (ui/src/v3/speakerGuard.ts requestHearOn). The click is not a choice of device, so
    // native decides by the automatic restore's rules: never during a take (re-opening the
    // device would end it), never a device whose bounded open stalled or failed, and a
    // probe before the open (friends round 2 review, 2026-12-14).
    if ((bool) args.getProperty ("restoreIntended", false))
    {
        const auto intended = intendedOutput().output;
        const auto asked = args.getProperty ("outputDevice", var()).toString();
        juce::String refusal = asked.isNotEmpty() && asked != intended
                                 ? "restoreIntended names " + asked + ", but the chosen output is "
                                       + (intended.isNotEmpty() ? intended : juce::String ("none"))
                                 : restoreOnRequestRefusal();
        if (refusal.isNotEmpty())
        {
            logLine ("set_audio_device", args, false, refusal, false);
            return errResult ("set_audio_device", refusal);
        }
        if (intended == adm().getAudioDeviceSetup().outputDeviceName)
        {
            // Already open: no re-open (never touch a device that is playing for nothing).
            logLine ("set_audio_device", args, true, {}, false);
            return okResult ("set_audio_device", currentAudioSelection (intended));
        }
    }

    const auto err = applyAudioDeviceSetup (args);
    if (err.isNotEmpty())
    {
        // The failure rides the command result (the Settings row surfaces it);
        // the session's audioDeviceError is untouched, so the banner stays honest
        // about the CURRENT state (still no working device).
        logLine ("set_audio_device", args, false, err, false);
        return errResult ("set_audio_device", err);
    }

    eng.adoptOpenedAudioDevice();   // also clears a stale error after a healthy device switch
    // It opened because the user asked: an earlier timeout on this output (at launch, or in
    // the restore's probe) no longer bars putting it back when it is unplugged and returns.
    eng.outputOpenedByHand (adm().getAudioDeviceSetup().outputDeviceName);

    // A device picked by hand is the new intended output: it replaces whatever was being
    // waited for, so the restore in MoshOps.AudioRoute.cpp can never undo this choice.
    // (The watcher first: building it reads the environment's pin, which this pick lifts.)
    ensureOutputRouteWatcher();
    if (args.hasProperty ("outputDevice"))
        rememberIntendedOutput (adm().getCurrentAudioDeviceType(),
                                args.getProperty ("outputDevice", var()).toString());
    publishOutputRoute();           // so the result and the next snapshot carry the new route

    logLine ("set_audio_device", args, true, {}, false);   // machine preference — not undoable
    emitSnapshotInvalidated();
    return okResult ("set_audio_device",
                     currentAudioSelection (args.getProperty ("outputDevice", var()).toString()));
}

juce::var MoshOps::cmdRetryAudioDevice (const juce::var& args)
{
    AudioStallWatchdog::ScopedPause stallPause (eng.stallWatchdog());   // see cmdExportAudio
    // AUD-017 — the recovery half of the bounded device open. When startup could not
    // open the device inside its timeout the app runs WITHOUT audio and says so
    // (snapshot.session.audioDeviceError); this lets the user fix the hardware and get
    // audio back without relaunching. NOT undoable (a machine/device action, like
    // set_audio_device) and NOT agent-callable — it is a response to an error banner.
    //
    // Hermetic by construction: audioRequested() is false in every headless run, so
    // this returns an error WITHOUT touching the HAL. The one hardware-touching branch
    // is unreachable from --selftest.
    if (! eng.audioRequested())
    {
        logLine ("retry_audio_device", args, false, "no audio device in this session", false);
        return errResult ("retry_audio_device", "no audio device in this session");
    }

    if (auto err = eng.retryAudioDevice(); err.isNotEmpty())
    {
        logLine ("retry_audio_device", args, false, err, false);
        emitSnapshotInvalidated();   // the error text itself changed — let the UI re-read
        return errResult ("retry_audio_device", err);
    }

    logLine ("retry_audio_device", args, true, {}, false);
    emitSnapshotInvalidated();
    return okResult ("retry_audio_device", currentAudioSelection());
}

juce::var MoshOps::cmdSetBufferSize (const juce::var& args)
{
    AudioStallWatchdog::ScopedPause stallPause (eng.stallWatchdog());   // see cmdExportAudio
    // Thin convenience wrapper = a bufferSize-only device-setup. Maps 1:1 to a UI
    // control; shares the no-device guard + non-undoable logging. Logs exactly ONE
    // JSONL line under set_buffer_size (it applies the setup directly, not via
    // cmdSetAudioDevice, so there is no phantom set_audio_device line).
    if (! args.hasProperty ("bufferSize"))
        return errResult ("set_buffer_size", "missing 'bufferSize'");
    if (! eng.hasAudio())
    {
        logLine ("set_buffer_size", args, false, "no audio device in this session", false);
        return errResult ("set_buffer_size", "no audio device in this session");
    }

    auto* patch = new DynamicObject();
    patch->setProperty ("bufferSize", args.getProperty ("bufferSize", var()));
    const auto err = applyAudioDeviceSetup (var (patch));
    if (err.isNotEmpty())
    {
        logLine ("set_buffer_size", args, false, err, false);
        return errResult ("set_buffer_size", err);
    }

    eng.applyLatencyCalibrationToDevices();   // LAT-001 — the device restarted; re-decide the residual
    logLine ("set_buffer_size", args, true, {}, false);   // machine preference — not undoable
    emitSnapshotInvalidated();
    return okResult ("set_buffer_size", currentAudioSelection());
}

juce::var MoshOps::cmdSetAudioThreads (const juce::var& args)
{
    // PRF-001 — multicore audio processing preference. This is a GENUINE knob, not a
    // dead toggle: it drives MoshEngineBehaviour::getNumberOfCPUsToUseForAudio(), which
    // Tracktion applies as setNumThreads(N-1) on the parallel playback/render graph.
    // UI value 1 => 0 worker threads => single-threaded; higher => more parallelism.
    //
    // Unlike set_buffer_size / set_audio_device this is NOT gated on an open audio
    // device: the preference + readout are valid headless (only the live re-apply,
    // handled inside setAudioThreadPref, is conditional on a running context). That
    // keeps it testable in --selftest (which runs MOSH_NO_AUDIO).
    if (! args.hasProperty ("threads"))
        return errResult ("set_audio_threads", "missing 'threads'");

    const int cores = eng.availableCores();
    const int requested = (int) args.getProperty ("threads", var());

    // Reject clearly-invalid input (<=0 or absurdly large) rather than silently
    // coercing it into the valid range — keeps the readout honest and the UI safe.
    if (requested < 1 || requested > 4096)
        return errResult ("set_audio_threads",
                          "threads out of range (expected 1.." + String (cores) + ")");

    const int clamped = juce::jlimit (1, cores, requested);   // clamp to the real core count
    eng.setAudioThreadPref (clamped);                         // store + LIVE re-apply (if a device is open)

    logLine ("set_audio_threads", args, true, {}, false);     // machine preference — NOT undoable
    emitSnapshotInvalidated();

    auto* data = new DynamicObject();
    data->setProperty ("availableCores", cores);
    data->setProperty ("audioThreads", eng.effectiveAudioThreads());
    return okResult ("set_audio_threads", var (data));
}

juce::var MoshOps::cmdNewProject (const juce::var& args)
{
    // FU1 — new_project REPLACES the Edit outright, so a batch/agent transaction left open
    // across the swap has nothing left to commit onto. Clear it FIRST: setInBatch(false)
    // releases the real UndoTransactionInhibitor (see MoshOps.h) and, just as importantly,
    // stops `inBatch` from wedging true forever on the fresh Edit (beginTxn would then
    // never open a transaction for the new session's own commands). batchTurnId_ goes with
    // it, exactly like every other batch-closing path, so the swap's own log line — and
    // every command after it — is not mis-stamped with the abandoned batch's turn id.
    closeBatchForEditSwap();
    releaseAllVoices();                    // silence held notes while their Edit still exists
    unregisterAllMeterClients();           // old measurers valid here; dead after the swap
    const auto projectsDir = eng.sessionDir().getChildFile ("projects");
    const auto name = args.getProperty ("name", var()).toString().trim();

    auto fileFor = [&] (const String& n)
    {
        return projectsDir.getChildFile (File::createLegalFileName (n))
                          .withFileExtension (projectname::kProjectExtension);
    };

    File file;
    if (name.isNotEmpty())
    {
        file = fileFor (name);             // an explicit name is honoured verbatim (may overwrite)
    }
    else
    {
        // PRJ-NAME — "untitled - bearcat" instead of "untitled-1722693847234". The word
        // space is finite, so a re-roll on collision is mandatory: silently reusing the
        // path would blow away an existing unsaved project. Bounded tries, then a
        // numeric suffix, so this can never spin.
        for (int attempt = 0; attempt < 8 && file == File(); ++attempt)
            if (auto candidate = fileFor (projectname::generateName ((uint32) Random::getSystemRandom().nextInt()));
                ! candidate.exists())
                file = candidate;

        if (file == File())                // every roll collided — fall back to "<name> (2)"
            file = projectsDir.getNonexistentChildFile (
                       File::createLegalFileName (projectname::generateName ((uint32) Random::getSystemRandom().nextInt())),
                       String (".") + projectname::kProjectExtension, false);
    }

    endGestureWindow();                    // the inhibitor must not outlive the Edit it holds
    closeEditorsForEditSwap();             // an editor holds its plugin; the plugin must not outlive its Edit
    eng.newProject (file);                 // stops transport + frees ctx before swap, re-points retriever
    logFile = eng.sessionDir().getChildFile ("mosh-log.jsonl");
    invalidateCommandLogCache();
    refreshMpStemDir();   // PR-2: eng.editFile() just changed
    logLine ("new_project", args, true, {}, false);   // replaces the Edit — not undoable

    // TPL-001 — the recording template. Pure COMPOSITION of existing commands on the
    // fresh Edit (nothing new in the engine). Top to bottom (owner order, 2026-12-13):
    // "Recording", the loop's takes lane (armed, automatic input monitoring, the Lead's
    // chain); "Lead vocal" with the Tuned Lead chain (Mosh AutoTune first), where kept
    // takes go; an un-armed "Ad-libs" track with the lighter Clean Lead chain; and the
    // "Beat" track to drop the beat on. Then a
    // one-bar count-in, overdub takes (each loop pass stacks a take on the same clip),
    // and a four-bar loop from bar 1 so the rapper can go straight to Record. Every
    // step is the same command the producer could issue by hand, so the JSONL reads as
    // a recipe and any failure leaves an ordinary (partially set-up) project, never a
    // broken one.
    //
    // UNDO POSTURE. new_project is undoable:false, and the template is the project's
    // STARTING STATE, not a run of edits: the recipe's own undo steps are dropped when it
    // finishes, so a first Cmd+Z in a brand-new song is a no-op rather than peeling the
    // compressor off Ad-libs (or the tracks out from under the phone remote).
    auto* data = new DynamicObject();
    const auto tpl = args.getProperty ("template", var()).toString().trim().toLowerCase();
    if (tpl == "vocal")
    {
        auto run = [&] (const char* command, juce::var cmdArgs) -> juce::var
        {
            auto* c = new DynamicObject();
            c->setProperty ("command", command);
            c->setProperty ("args", cmdArgs);
            return execute (var (c));
        };
        auto obj = [] (std::initializer_list<std::pair<const char*, juce::var>> kv)
        {
            auto* o = new DynamicObject();
            for (auto& [k, v] : kv) o->setProperty (k, v);
            return var (o);
        };
        auto trackIdOf = [] (const juce::var& r)
        {
            return r.getProperty ("data", var()).getProperty ("trackId", var()).toString();
        };
        // The chain for each role: this Mac's default when one is set
        // (set_default_track_preset; defaults.json in the user preset root), else the
        // bundled one. A default whose file is gone, no longer parses, or is refused by
        // apply_track_preset falls back to the bundled chain, and the result says so
        // ("bundled-fallback"). The bundled file is read straight from the bundled root,
        // so a user file of the same stem cannot stand in for the fallback. A build that
        // does not ship one still gets its tracks: the result names no chain for it
        // instead of failing the project.
        struct Chain { String presetId, source; juce::File file; };
        auto applyFile = [&] (const String& trackId, const juce::File& file) -> String
        {
            if (trackId.isEmpty() || ! file.existsAsFile())
                return {};
            const auto applied = run ("apply_track_preset", obj ({ { "trackId", trackId }, { "file", file.getFullPathName() } }));
            if (! (bool) applied.getProperty ("ok", false))
                return {};
            return applied.getProperty ("data", var()).getProperty ("presetId", var()).toString();
        };
        auto applyRoleChain = [&] (const String& trackId, const char* role, const char* bundledStem) -> Chain
        {
            Chain out;
            const auto chosen = defaultTrackChain (role);
            if (chosen.valid)
                if (const auto id = applyFile (trackId, chosen.file); id.isNotEmpty())
                    return { id, "user-default", chosen.file };
            const auto bundled = presetsBundledRoot().getChildFile (trackpreset::kLibraryKey)
                                                     .getChildFile (String (bundledStem) + ".json");
            if (const auto id = applyFile (trackId, bundled); id.isNotEmpty())
                return { id, chosen.stem.isNotEmpty() ? "bundled-fallback" : "bundled", bundled };
            return out;
        };

        const auto lead  = trackIdOf (run ("create_track", obj ({ { "name", "Lead vocal" }, { "type", "audio" } })));
        const auto adlib = trackIdOf (run ("create_track", obj ({ { "name", "Ad-libs" },    { "type", "audio" } })));
        const auto beat  = trackIdOf (run ("create_track", obj ({ { "name", "Beat" },       { "type", "audio" } })));
        // Chains BEFORE the arm: apply_track_preset refuses while recording, and nothing
        // here should depend on whether an input device answered.
        const auto leadChain  = applyRoleChain (lead,  "lead",   "mosh-tuned-lead-v0");
        const auto adlibChain = applyRoleChain (adlib, "adlibs", "mosh-clean-lead-v0");
        // The takes lane (owner decision 2026-11-20): the song starts with it already
        // paired to the Lead, made by the same loop_setup the phone remote uses, so
        // pairing a phone later finds the pair instead of adding a track. The arm ends
        // where loop_setup leaves it (takes armed, Lead not): every pass lands on the takes
        // lane and a kept one moves up to the Lead. The mic is heard through the takes
        // lane, so it carries the Lead's chain too: the very file that went on the Lead.
        // loop_setup names it "Lead vocal · Takes" under the Lead (its generic rule, kept
        // for every other lead); the template then renames it "Recording" and moves it to
        // the top (owner, 2026-12-13). Nothing pairs by name -- loop.takesTrackId is the
        // pair -- so songs saved with the old name and order keep working.
        String takes, takesChain;
        if (lead.isNotEmpty())
        {
            run ("arm_track", obj ({ { "trackId", lead }, { "armed", true } }));
            const auto pair = run ("loop_setup", obj ({ { "trackId", lead } }));
            takes = pair.getProperty ("data", var()).getProperty ("takesTrackId", var()).toString();
            takesChain = applyFile (takes, leadChain.file);
            // Monitoring belongs to the input the armed track holds: Takes when the pair
            // was made, the Lead itself when it was not.
            run ("set_input_monitor", obj ({ { "trackId", takes.isNotEmpty() ? takes : lead }, { "mode", "automatic" } }));
            if (takes.isNotEmpty())
            {
                // Both BEFORE clearUndoHistory below, so they are part of the starting state.
                run ("rename_track", obj ({ { "trackId", takes }, { "name", "Recording" } }));
                run ("move_track",   obj ({ { "trackId", takes }, { "toIndex", 0 } }));
            }
        }
        // Ad-libs is deliberately NOT armed: two armed tracks on one mic record every
        // pass twice. The rapper arms it when they get to the doubles.
        run ("set_count_in",       obj ({ { "bars", 1 } }));
        run ("set_record_options", obj ({ { "overdub", true }, { "replaceExisting", false }, { "punchInOut", false } }));
        // Four bars from bar 1, in the Edit's own tempo/signature (16 beats in 4/4).
        const auto loopEnd = eng.edit().tempoSequence.toTime (tracktion::BeatPosition::fromBeats (16.0)).inSeconds();
        run ("set_transport", obj ({ { "loop", true }, { "loopStart", 0.0 }, { "loopEnd", loopEnd } }));
        // Tracktion sorts the Edit's children by track type on its next message-loop turn
        // (TrackList::handleAsyncUpdate, through the UndoManager). Run that sort now, so it
        // lands before the history is cleared instead of after it as a phantom undo step;
        // the deferred one then finds the order already sorted and records nothing.
        te::TrackList::sortTracksByType (eng.edit().state, &undoManager());
        undoManager().clearUndoHistory();   // the starting state is not a run of edits (see above)
        eng.markDirty();
        data->setProperty ("template", "vocal");
        // The original keys, for the consumers that already read them…
        data->setProperty ("backingTrackId", beat);
        data->setProperty ("vocalTrackId", lead);
        // …and one key per track the template makes.
        data->setProperty ("beatTrackId", beat);
        data->setProperty ("leadTrackId", lead);
        data->setProperty ("adlibTrackId", adlib);
        data->setProperty ("takesTrackId", takes);
        // The preset id that is on each track ("" when none went on): "mosh.tuned-lead"
        // and "mosh.clean-lead" unless this Mac has its own default…
        data->setProperty ("takesPreset", takesChain);
        data->setProperty ("leadPreset",  leadChain.presetId);
        data->setProperty ("adlibPreset", adlibChain.presetId);
        // …and where each came from: "user-default" | "bundled" | "bundled-fallback".
        data->setProperty ("leadPresetSource",  leadChain.source);
        data->setProperty ("adlibPresetSource", adlibChain.source);
        data->setProperty ("loopEnd", loopEnd);
    }
    else if (tpl.isNotEmpty())
    {
        // An unknown template still yields the empty project (already created above):
        // say so in the result rather than pretend a recipe ran.
        data->setProperty ("template", "");
        data->setProperty ("templateError", "unknown template: " + tpl + " (known: vocal)");
    }
    emitProjectReplaced ("new_project");

    data->setProperty ("editFile", eng.editFile().getFullPathName());
    return okResult ("new_project", var (data));
}

// Shared open-by-path body for open_project / open_recent. The caller has already
// validated the file exists; this performs the identical Edit-swap dance both ops
// need (one mutation path). `commandName` tags the log/result so each op stays
// distinguishable in the JSONL + the structured envelope.
juce::var MoshOps::openProjectFile (const File& file, const juce::var& args, const char* commandName)
{
    // FU1 — same reasoning as cmdNewProject: open_project/open_recent also replace the
    // Edit, so an open batch is force-closed before the swap rather than left stuck.
    closeBatchForEditSwap();
    unregisterAllMeterClients();           // old measurers valid here; dead after the swap
    endGestureWindow();                    // the inhibitor must not outlive the Edit it holds
    closeEditorsForEditSwap();             // an editor holds its plugin; the plugin must not outlive its Edit
    // PRJ-FMT — a newer-format file is refused; the current project stays loaded + saveable.
    if (auto refusal = eng.openProject (file); refusal.isNotEmpty())  // else: stops transport + frees ctx before swap
    {
        logLine (commandName, args, false, refusal, false);
        emitSnapshotInvalidated();         // re-attaches meters to the unchanged context
        return errResult (commandName, refusal);
    }
    logFile = eng.sessionDir().getChildFile ("mosh-log.jsonl");
    invalidateCommandLogCache();
    refreshMpStemDir();   // PR-2: eng.editFile() just changed
    logLine (commandName, args, true, {}, false);  // replaces the Edit — not undoable
    emitProjectReplaced (commandName);

    auto* data = new DynamicObject();
    data->setProperty ("editFile", eng.editFile().getFullPathName());
    return okResult (commandName, var (data));
}

juce::var MoshOps::cmdOpenProject (const juce::var& args)
{
    const auto path = args.getProperty ("file", var()).toString();
    if (path.isEmpty()) return errResult ("open_project", "missing 'file'");
    releaseAllVoices();                 // silence held notes while their Edit still exists

    File file (path);
    if (! file.existsAsFile()) return errResult ("open_project", "file not found: " + path);

    return openProjectFile (file, args, "open_project");
}

// PRJ — Open Recent by position in the recent list (0 = most-recent). The backend
// owns the resolution so the UI never round-trips a stale path: the index is mapped
// against the SAME existing-file Recent list the snapshot exposes (eng.recentProjects),
// which is already filtered to files that exist. Out-of-range indices and an
// already-pruned entry degrade to a clean error result. Replaces the Edit — not undoable.
juce::var MoshOps::cmdOpenRecent (const juce::var& args)
{
    if (! args.hasProperty ("index")) return errResult ("open_recent", "missing 'index'");
    const int index = (int) args.getProperty ("index", var (0));
    if (index < 0) return errResult ("open_recent", "index out of range: " + String (index));

    const auto recents = eng.recentProjects();   // newest-first, existing files only
    if (! recents.isArray() || index >= recents.size())
        return errResult ("open_recent", "no recent project at index " + String (index));

    const auto path = recents[index].getProperty ("path", var()).toString();
    File file (path);
    if (path.isEmpty() || ! file.existsAsFile())
        return errResult ("open_recent", "recent project no longer on disk: " + path);

    return openProjectFile (file, args, "open_recent");
}

juce::var MoshOps::cmdSaveAs (const juce::var& args)
{
    const auto path = args.getProperty ("file", var()).toString();
    if (path.isEmpty()) return errResult ("save_as", "missing 'file'");

    File file (path);
    if (file.getFileExtension().isEmpty())
        file = file.withFileExtension (projectname::kProjectExtension);
    // An explicit .tracktionedit path is still honoured verbatim — re-saving a legacy
    // project keeps it where and what it is (no silent migration).

    // AGT-MEM — capture the OLD edit file BEFORE saveProjectAs adopts the new one, so
    // the project-scope agent-memory sidecar (a sibling of the edit file, keyed by its
    // name) can be carried over below.
    const auto oldEditFile = eng.editFile();
    auto artifactPlan = eng.edit().state.createCopy();
    const std::initializer_list<Identifier> artifactProperties {
        ids::cacheArtifact, ids::originalSourceRef, Identifier ("committedArtifact"), Identifier ("directManifest") };
    std::function<void (ValueTree)> absolutize = [&] (ValueTree node)
    {
        if (node.hasType (ids::MOSH_RENDERLAYER))
            for (const auto& property : artifactProperties)
                if (node[property].toString().isNotEmpty())
                    node.setProperty (property, mosh::resolveCacheArtifact (node[property].toString(),
                        oldEditFile.getParentDirectory()).getFullPathName(), nullptr);
        for (auto child : node) absolutize (child);
    };
    absolutize (artifactPlan);
    const auto artifactResult = mosh::consolidateRenderArtifacts (artifactPlan, file.getParentDirectory());
    if (artifactResult.failed()) return errResult ("save_as", artifactResult.getErrorMessage());

    const bool didSave = eng.saveProjectAs (file);   // saveAs + adopt the new backing file + consolidate wave/sampler audio
    logLine ("save_as", args, didSave, didSave ? String() : String ("saveAs failed"), false);
    if (! didSave) return errResult ("save_as", "saveAs failed");

    // AGT-MEM — carry the project-scope agent-memory sidecar to the new location (the
    // engine's own saveProjectAs only consolidates audio/sampler sources; it knows
    // nothing about this sidecar). Best-effort: a copy failure must never fail the
    // save_as command itself (matches consolidateRenderArtifacts' posture below).
    mosh::AgentMemoryStore::copySidecarForSaveAs (oldEditFile, eng.editFile());

    std::map<te::EditItemID, ValueTree> preparedLayersByClip;
    std::function<void (ValueTree)> collect = [&] (ValueTree node)
    {
        if (auto layer = node.getChildWithName (ids::MOSH_RENDERLAYER); layer.isValid())
            preparedLayersByClip[te::EditItemID::fromID (node)] = layer;
        for (auto child : node) collect (child);
    };
    collect (artifactPlan);
    for (auto* track : te::getAudioTracks (eng.edit()))
        for (auto* clip : track->getClips())
        {
            auto layer = clip->state.getChildWithName (ids::MOSH_RENDERLAYER);
            const auto found = preparedLayersByClip.find (clip->itemID);
            if (! layer.isValid() || found == preparedLayersByClip.end()) continue;
            for (const auto& property : artifactProperties)
                if (found->second.hasProperty (property)) layer.setProperty (property, found->second[property], nullptr);
            if (layer[Identifier ("decisionPolicy")].toString() == "explicit")
                if (auto* wave = dynamic_cast<te::WaveAudioClip*> (clip))
                    mosh::repointWaveClipSource (*wave,
                        mosh::resolveCacheArtifact (layer[Identifier ("committedArtifact")].toString(), file.getParentDirectory()),
                        file.getParentDirectory(), true);
        }
    if (! eng.save()) return errResult ("save_as", "Could not persist the consolidated render assets.");
    refreshMpStemDir();   // PR-2: eng.editFile() just changed (saveProjectAs adopts the new backing file)
    emitSnapshotInvalidated();

    auto* data = new DynamicObject();
    data->setProperty ("file", eng.editFile().getFullPathName());
    return okResult ("save_as", var (data));
}

// Friends round 2 (2026-12-14): the V3 song title is a rename field. rename_project { name }
// renames the song's file on disk, next to where it is, keeping its extension (a legacy
// .tracktionedit stays one): the song is saved under the new name by the save_as path (which
// carries the render artifacts, the consolidated audio and the agent-memory sidecar), then
// the old file goes to the Trash. Not an undo step (a file operation, like save_as); the
// undo history is untouched. Refused: an empty name, a name another file already has, while
// recording (the save stops the transport, which would cut the take), and during a shared
// (multiplayer) session, where the song's path is the stem base both sides use.
//
// The song's "<name> Recordings" folder is COPIED into "<new name> Recordings" by the save_as
// path, not moved: the old folder stays where it is, because the undo history can still
// bring back a take whose WAV lives only there (Again's deleted pass, a deleted track's
// clips). A take already in the new folder under the same name is reused only when its bytes
// match (SongRecordings.h carriedTakeDestination), so renaming back to an earlier name never
// picks up that name's stale take.
juce::var MoshOps::cmdRenameProject (const juce::var& args)
{
    const auto raw = args.getProperty ("name", var()).toString().trim();
    auto fail = [&] (const String& why)
    {
        logLine ("rename_project", args, false, why, false);
        return errResult ("rename_project", why);
    };
    if (raw.isEmpty()) return fail ("give the song a name");
    if (lockManager_.isActive()) return fail ("leave the shared session before renaming the song");
    // MoshEngine::saveProjectAs stops the transport first: renaming mid-take would end the
    // take through a raw stop instead of stop_recording. Same wording as remove_track and
    // apply_track_preset.
    if (eng.edit().getTransport().isRecording() || renamePretendRecording_)
        return fail ("cannot rename the song while recording -- stop recording first");

    const auto oldFile = eng.editFile();
    const auto legal = File::createLegalFileName (raw).trim();
    if (legal.isEmpty() || legal == "." || legal == "..") return fail ("that name cannot be a file name");
    const auto extension = oldFile.getFileExtension().isNotEmpty() ? oldFile.getFileExtension()
                                                                   : String (projectname::kProjectExtension);
    const auto target = oldFile.getParentDirectory().getChildFile (legal + extension);

    auto data = [&] (const File& file)
    {
        auto* o = new DynamicObject();
        o->setProperty ("file", file.getFullPathName());
        o->setProperty ("name", file.getFileNameWithoutExtension());
        return var (o);
    };
    // Exactly the same name: nothing to do. Compared case-SENSITIVELY on purpose:
    // juce::File::operator== ignores case on macOS, which made "song" -> "Song" a silent
    // no-op that still answered ok.
    if (target.getFullPathName() == oldFile.getFullPathName())
    {
        logLine ("rename_project", args, true, {}, false);
        return okResult ("rename_project", data (oldFile));
    }
    // A different file already there is never overwritten. A case-only change on a
    // case-insensitive disk names the song's own file: that one is allowed. Whether the two
    // spellings ARE one file is asked of the disk, not of the names: on a case-sensitive disk
    // (Linux, some external drives) "song" and "Song" are two songs.
    const bool caseOnly = target.getFullPathName().equalsIgnoreCase (oldFile.getFullPathName());
    auto oneFile = [&] { return caseOnly && target.getFileIdentifier() == oldFile.getFileIdentifier(); };
    if (target.exists() && ! oneFile())
        return fail ("a song called \"" + legal + "\" is already there");

    auto saveArgs = new DynamicObject();
    saveArgs->setProperty ("file", target.getFullPathName());
    const auto saved = cmdSaveAs (var (saveArgs));
    if (! (bool) saved.getProperty ("ok", false))
        return fail ("could not save the song under the new name: " + saved.getProperty ("error", var()).toString());

    // A case-only change: save_as wrote through the old directory entry, which on a
    // case-insensitive disk (APFS default) keeps its old spelling. Rename the entry itself so
    // Finder shows the new spelling. The engine already names the song by the new spelling
    // (saveProjectAs adopted `target`), so only the entry moves. (A failed move leaves the
    // saved song under its old spelling: logged.)
    if (caseOnly && oldFile.getFileName() != target.getFileName())
    {
        const auto onDisk = target.getParentDirectory().findChildFiles (File::findFiles, false, "*" + extension);
        bool spelledRight = false;
        for (const auto& f : onDisk)
            spelledRight = spelledRight || f.getFileName() == target.getFileName();
        if (! spelledRight)
        {
            const auto via = target.getParentDirectory().getNonexistentChildFile (".mosh-rename", extension, false);
            if (! (eng.editFile().moveFileTo (via) && via.moveFileTo (target)))
                logLine ("rename_project", args, true, "the file could not be re-spelled on disk: " + target.getFullPathName(), false);
        }
    }

    // The old file goes to the Trash (recoverable), never deleted. A case-only rename on a
    // case-insensitive disk wrote over the same file: nothing to trash. (juce::File's !=
    // ignores case on macOS, so it cannot answer this.)
    if (oldFile.existsAsFile() && ! oneFile())
        if (! (renameTrash_ ? renameTrash_ (oldFile) : oldFile.moveToTrash()))
            logLine ("rename_project", args, true, "the old file could not be moved to the Trash: " + oldFile.getFullPathName(), false);

    refreshMpStemDir();
    emitSnapshotInvalidated();
    logLine ("rename_project", args, true, {}, false);
    return okResult ("rename_project", data (eng.editFile()));
}

} // namespace mosh
