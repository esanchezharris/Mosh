// The worker hop behind the WebView's detect_clip_analysis (src/webview/ClipAnalysisHop.h):
// the lookup on the calling thread through the ordinary command seam, the listening on a
// worker, the answer back on the message thread. The app's --selftest (BEAT-KEY) calls
// MoshOps directly and never crosses the bridge, so this glue is tested here, with a fake
// command handler and a fake worker.
#include <catch2/catch_test_macros.hpp>

#include "webview/ClipAnalysisHop.h"

#include <initializer_list>
#include <thread>
#include <utility>
#include <vector>

namespace
{
using juce::var;

var object (std::initializer_list<std::pair<const char*, var>> fields)
{
    auto* o = new juce::DynamicObject();
    for (const auto& f : fields) o->setProperty (f.first, f.second);
    return var (o);
}

/** What the UI sends: {command, args: {clipId}, requestId}. */
var uiCommand (const juce::String& clipId)
{
    return object ({ { "command", "detect_clip_analysis" }, { "args", object ({ { "clipId", clipId } }) }, { "requestId", "r-7" } });
}

struct Hop
{
    std::vector<var> resolveCalls;              // what the command handler was asked
    std::vector<std::pair<juce::String, juce::String>> workerCalls;
    std::vector<var> completions;
    std::thread::id caller = std::this_thread::get_id(), workerRanOn, completedOn;
    int workerJobs = 0, messageJobs = 0;
    std::vector<mosh::bridge::Job> posted;      // jobs waiting for the "message thread"
    var resolveAnswer, workerAnswer;

    void run (const var& command)
    {
        mosh::bridge::runClipAnalysis (
            command,
            [this] (const var& c) { resolveCalls.push_back (c); return resolveAnswer; },
            [this] (const juce::String& clipId, const juce::String& file)
            {
                workerRanOn = std::this_thread::get_id();
                workerCalls.push_back ({ clipId, file });
                return workerAnswer;
            },
            [this] (mosh::bridge::Job job) { ++workerJobs; std::thread t (std::move (job)); t.join(); },
            [this] (mosh::bridge::Job job) { ++messageJobs; posted.push_back (std::move (job)); },
            [this] (const var& result) { completedOn = std::this_thread::get_id(); completions.push_back (result); });
    }
    /** The message thread gets round to what was posted to it. */
    void pump()
    {
        auto jobs = std::move (posted);
        posted.clear();
        for (auto& job : jobs) job();
    }
};
} // namespace

TEST_CASE ("clip analysis hop: the lookup carries the UI's command with __resolveOnly added", "[clipanalysishop]")
{
    const auto sent = uiCommand ("clip-9");
    const auto asked = mosh::bridge::resolveOnlyCommand (sent);
    CHECK (asked.getProperty ("command", var()).toString() == "detect_clip_analysis");
    CHECK (asked.getProperty ("requestId", var()).toString() == "r-7");
    const auto args = asked.getProperty ("args", var());
    CHECK (args.getProperty ("clipId", var()).toString() == "clip-9");
    CHECK (args.getProperty ("__resolveOnly", var()).isBool());
    CHECK ((bool) args.getProperty ("__resolveOnly", false));
    REQUIRE (args.getDynamicObject() != nullptr);
    CHECK (args.getDynamicObject()->getProperties().size() == 2);
    // The UI's own command object is not written to.
    CHECK_FALSE (sent.getProperty ("args", var()).hasProperty ("__resolveOnly"));

    // A command with no args at all still asks for the lookup only.
    const auto bare = mosh::bridge::resolveOnlyCommand (object ({ { "command", "detect_clip_analysis" } }));
    CHECK ((bool) bare.getProperty ("args", var()).getProperty ("__resolveOnly", false));
}

TEST_CASE ("clip analysis hop: a refused lookup is the answer, and nothing listens", "[clipanalysishop]")
{
    Hop hop;
    hop.resolveAnswer = object ({ { "ok", false }, { "command", "detect_clip_analysis" }, { "error", "no wave clip: gone" } });
    hop.workerAnswer = object ({ { "ok", true } });
    hop.run (uiCommand ("gone"));

    REQUIRE (hop.resolveCalls.size() == 1);
    REQUIRE (hop.completions.size() == 1);
    CHECK (juce::JSON::toString (hop.completions[0], true) == juce::JSON::toString (hop.resolveAnswer, true));
    CHECK (hop.completedOn == hop.caller);
    CHECK (hop.workerJobs == 0);
    CHECK (hop.messageJobs == 0);
    CHECK (hop.workerCalls.empty());
}

TEST_CASE ("clip analysis hop: a resolved clip is listened to on the worker and answered on the message thread", "[clipanalysishop]")
{
    Hop hop;
    // Distinct values in every field, so a swap of clipId and file cannot pass.
    hop.resolveAnswer = object ({ { "ok", true }, { "command", "detect_clip_analysis" },
                                  { "data", object ({ { "clipId", "clip-RESOLVED" }, { "file", "/songs/a beat.wav" } }) } });
    hop.workerAnswer = object ({ { "ok", true }, { "command", "detect_clip_analysis" },
                                 { "data", object ({ { "clipId", "clip-RESOLVED" }, { "bpm", 88.0 }, { "bpmConfidence", 0.5 }, { "key", var() } }) } });
    hop.run (uiCommand ("clip-ASKED"));

    // The lookup went through the command seam once, as a lookup.
    REQUIRE (hop.resolveCalls.size() == 1);
    CHECK ((bool) hop.resolveCalls[0].getProperty ("args", var()).getProperty ("__resolveOnly", false));
    CHECK (hop.resolveCalls[0].getProperty ("args", var()).getProperty ("clipId", var()).toString() == "clip-ASKED");

    // The worker got exactly what the lookup resolved, off the calling thread.
    REQUIRE (hop.workerJobs == 1);
    REQUIRE (hop.workerCalls.size() == 1);
    CHECK (hop.workerCalls[0].first == "clip-RESOLVED");
    CHECK (hop.workerCalls[0].second == "/songs/a beat.wav");
    CHECK (hop.workerRanOn != hop.caller);

    // Its answer is not delivered from the worker: it waits for the message thread.
    CHECK (hop.completions.empty());
    REQUIRE (hop.messageJobs == 1);
    hop.pump();
    REQUIRE (hop.completions.size() == 1);
    CHECK (hop.completedOn == hop.caller);
    CHECK (juce::JSON::toString (hop.completions[0], true) == juce::JSON::toString (hop.workerAnswer, true));

    // Nothing answers twice.
    hop.pump();
    CHECK (hop.completions.size() == 1);
}

TEST_CASE ("clip analysis hop: the worker's refusal reaches the UI as it is", "[clipanalysishop]")
{
    Hop hop;
    hop.resolveAnswer = object ({ { "ok", true }, { "data", object ({ { "clipId", "c" }, { "file", "/x.wav" } }) } });
    hop.workerAnswer = object ({ { "ok", false }, { "command", "detect_clip_analysis" }, { "error", "cannot read the audio file" } });
    hop.run (uiCommand ("c"));
    hop.pump();
    REQUIRE (hop.completions.size() == 1);
    CHECK_FALSE ((bool) hop.completions[0].getProperty ("ok", true));
    CHECK (hop.completions[0].getProperty ("error", var()).toString() == "cannot read the audio file");
}

TEST_CASE ("clip analysis hop: the app wires the bridge to it", "[clipanalysishop]")
{
    // Without a worker the bridge would listen on the message thread (0.2 s of frozen UI)
    // and nothing else would notice. These two lines are the wiring.
    const auto src = juce::File (MOSH_SOURCE_DIR_STRING).getChildFile ("src");
    const auto mainCpp = src.getChildFile ("Main.cpp").loadFileAsString();
    const auto bridgeCpp = src.getChildFile ("webview/WebBridge.cpp").loadFileAsString();
    REQUIRE (mainCpp.isNotEmpty());
    REQUIRE (bridgeCpp.isNotEmpty());
    CHECK (mainCpp.contains ("bridge.setClipAnalysisWorker ("));
    CHECK (mainCpp.contains ("MoshOps::clipAnalysisResult (clipId, juce::File (filePath))"));
    CHECK (bridgeCpp.contains ("mosh::bridge::runClipAnalysis ("));
    CHECK (bridgeCpp.contains ("juce::Thread::launch (std::move (job))"));
    CHECK (bridgeCpp.contains ("juce::MessageManager::callAsync (std::move (job))"));
}
