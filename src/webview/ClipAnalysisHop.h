#pragma once

// The worker hop behind the WebView's detect_clip_analysis: the only route the shipped UI
// uses. Kept out of WebBridge.cpp, and free of the WebView, so MoshTests can drive it with
// a fake command handler and a fake worker (tests/test_clip_analysis_hop.cpp).
//
// detect_clip_analysis reads a beat's tempo and key: a decode and about 3,400 FFTs, 0.17 s
// for a WAV and 0.23 s for an MP3 on an M1 Max (measured 2026-12-02). Too long for the
// message thread, so it is split:
//   1. the clip lookup goes through the ordinary command seam first, with the private
//      args.__resolveOnly, on the calling (message) thread. Every chokepoint in
//      MoshOps::execute() stays in force: an open agent transaction, a lock or a busy
//      render refuses it here exactly as it refuses the inline command;
//   2. only a resolved {clipId, file} goes to the worker, which holds no engine pointer. A
//      project swap or an undo while it listens cannot hurt it, and the UI drops an answer
//      for a clip that is gone;
//   3. the worker's result envelope is handed back on the message thread.

#include <juce_core/juce_core.h>

#include <functional>
#include <utility>

namespace mosh::bridge
{
using CommandHandler = std::function<juce::var (const juce::var& command)>;
using ClipAnalysisWorker = std::function<juce::var (const juce::String& clipId, const juce::String& filePath)>;
using Completion = std::function<void (const juce::var& result)>;
using Job = std::function<void()>;
/** Runs a job somewhere else: on a worker thread, or back on the message thread. */
using Runner = std::function<void (Job)>;

/** The command envelope as the UI sent it, with args.__resolveOnly added. Every other
    field of the envelope and of its args is carried over untouched. */
inline juce::var resolveOnlyCommand (const juce::var& command)
{
    auto* rewrapped = new juce::DynamicObject();
    if (auto* envelope = command.getDynamicObject())
        for (const auto& p : envelope->getProperties())
            rewrapped->setProperty (p.name, p.value);
    auto* newArgs = new juce::DynamicObject();
    if (auto* obj = command.getProperty ("args", juce::var()).getDynamicObject())
        for (const auto& p : obj->getProperties())
            newArgs->setProperty (p.name, p.value);
    newArgs->setProperty ("__resolveOnly", true);
    rewrapped->setProperty ("args", juce::var (newArgs));
    return juce::var (rewrapped);
}

/** Resolve on this thread, listen on `onWorker`, answer on `onMessageThread`.
    A refused lookup is the answer: `completion` gets it at once and no worker runs.
    `completion` is called exactly once. */
inline void runClipAnalysis (const juce::var& command, const CommandHandler& resolve, ClipAnalysisWorker worker,
                             const Runner& onWorker, Runner onMessageThread, Completion completion)
{
    const auto resolved = resolve (resolveOnlyCommand (command));
    if (! (bool) resolved.getProperty ("ok", false))
    {
        completion (resolved);
        return;
    }
    const auto data = resolved.getProperty ("data", juce::var());
    const auto clipId = data.getProperty ("clipId", juce::var()).toString();
    const auto filePath = data.getProperty ("file", juce::var()).toString();
    onWorker ([worker = std::move (worker), clipId, filePath, onMessageThread = std::move (onMessageThread),
               completion = std::move (completion)]() mutable
    {
        auto result = worker (clipId, filePath);
        onMessageThread ([completion = std::move (completion), result]() mutable { completion (result); });
    });
}
} // namespace mosh::bridge
