// The audio-stall watchdog's MoshOps side (friends round 2, 2026-12-14).
//
//   - the "audio_stall" event {id, kind, reportPath, sinceMs}: additive, emitted on the
//     message thread when the watchdog (src/audio/AudioStallWatchdog.h) writes a report,
//     followed by one snapshot_invalidated so the UI re-reads session.lastAudioStall.
//   - the "audio_stall_recovered" event {id}: additive, when that episode's callback or
//     playhead moved again (also followed by snapshot_invalidated).
//   - snapshot.session.lastAudioStall {id, at, kind, reportPath, sinceMs, suspects[],
//     recovered}: additive, the newest audio-stalls.jsonl entry no one has dismissed. That
//     is what a next launch shows after a stall that ended in a quit.
//   - dismiss_audio_stall {}: acknowledges it. A machine-local note, not an edit to the
//     song: no transaction, logged undoable:false, then snapshot_invalidated.
//   - revealAudioStallReport(): the notice's "Reveal report" (a WebBridge native function,
//     not a command: it changes nothing). It reveals only the pending report, never a path
//     the page supplies.
#include "MoshOps.h"
#include "MoshOpsInternal.h"
#include "audio/AudioStallWatchdog.h"

namespace mosh
{
using namespace juce;

void MoshOps::wireAudioStallWatchdog()
{
    if (auto* watchdog = eng.stallWatchdog())
        watchdog->setStallListener ([this] (const juce::String& type, const juce::var& payload)
        {
            emit (type, payload);   // "audio_stall" or "audio_stall_recovered"
            emitSnapshotInvalidated();
        });
}

void MoshOps::unwireAudioStallWatchdog()
{
    if (auto* watchdog = eng.stallWatchdog())
        watchdog->setStallListener ({});
}

juce::var MoshOps::pendingAudioStall()
{
    const auto file = AudioStallWatchdog::jsonlFile (eng.logsDir());
    // A stat per snapshot; the file is parsed again only when it changed.
    const auto size = file.existsAsFile() ? file.getSize() : (int64) -1;
    const auto modified = file.getLastModificationTime().toMilliseconds();
    if (file != stallJsonlFile_ || size != stallJsonlSize_ || modified != stallJsonlModified_)
    {
        stallJsonlFile_ = file;
        stallJsonlSize_ = size;
        stallJsonlModified_ = modified;
        // A huge or unreadable file publishes nothing rather than stalling the snapshot.
        stallPending_ = (size > 0 && size < 4 * 1024 * 1024)
            ? audiostall::latestPending (file.loadFileAsString()) : var();
    }
    return stallPending_;
}

juce::var MoshOps::cmdDismissAudioStall (const juce::var& args)
{
    const auto pending = pendingAudioStall();
    const auto id = pending.getProperty ("id", var()).toString();
    if (id.isNotEmpty())
    {
        const auto file = AudioStallWatchdog::jsonlFile (eng.logsDir());
        // With a watchdog (a live device), its poller may be appending a stall or recovered
        // line right now: write under its lock. Headless there is no other writer.
        auto* watchdog = eng.stallWatchdog();
        const bool written = watchdog != nullptr && AudioStallWatchdog::jsonlFile (watchdog->logsDirectory()) == file
                           ? watchdog->appendJsonlLine (audiostall::ackLine (id))
                           : file.appendText (audiostall::ackLine (id));
        if (! written)
        {
            logLine ("dismiss_audio_stall", args, false, "could not write " + file.getFullPathName(), false);
            return errResult ("dismiss_audio_stall", "could not write " + file.getFullPathName());
        }
    }
    auto* data = new DynamicObject();
    data->setProperty ("dismissed", id.isNotEmpty());
    data->setProperty ("id", id);
    logLine ("dismiss_audio_stall", args, true, {}, false);
    emitSnapshotInvalidated();
    return okResult ("dismiss_audio_stall", var (data));
}

juce::var MoshOps::revealAudioStallReport()
{
    auto* result = new DynamicObject();
    const auto path = pendingAudioStall().getProperty ("reportPath", var()).toString();
    const File report = File::isAbsolutePath (path) ? File (path) : File();
    // Only a report inside the logs dir this session writes to.
    const bool ours = report != File() && report.existsAsFile()
                   && report.isAChildOf (eng.logsDir());
    if (ours)
        report.revealToUser();
    result->setProperty ("ok", ours);
    if (! ours)
        result->setProperty ("error", "no audio stall report to reveal");
    return var (result);
}

} // namespace mosh
