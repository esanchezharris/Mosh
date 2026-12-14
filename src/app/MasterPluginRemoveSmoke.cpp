#include "MasterPluginRemoveSmoke.h"

#include "../audio/AudioStallWatchdog.h"
#include "../engine/MoshEngine.h"
#include "../moshops/MoshOps.h"

#include <atomic>
#include <cmath>
#include <cstdlib>
#include <iostream>
#include <thread>

namespace mosh
{
namespace
{
using namespace juce;

double nowMs() { return Time::getMillisecondCounterHiRes(); }

/** Counts callbacks and the longest gap between two of them (since the last reset). */
class GapProbe final : public AudioIODeviceCallback
{
public:
    void audioDeviceAboutToStart (AudioIODevice*) override {}
    void audioDeviceStopped() override {}

    void audioDeviceIOCallbackWithContext (const float* const*, int,
                                           float* const* outputs, int numOutputChannels,
                                           int numSamples,
                                           const AudioIODeviceCallbackContext&) override
    {
        const double now = nowMs();
        const double previous = last.exchange (now);
        if (previous > 0.0)
        {
            const double gap = now - previous;
            auto current = maxGap.load();
            while (gap > current && ! maxGap.compare_exchange_weak (current, gap)) {}
        }
        count.fetch_add (1);
        // The test hook: block this callback (and so the whole IOProc) once.
        if (const int ms = blockMs.exchange (0); ms > 0)
            Thread::sleep (ms);
        for (int channel = 0; channel < numOutputChannels; ++channel)
            if (outputs[channel] != nullptr)
                FloatVectorOperations::clear (outputs[channel], numSamples);
    }

    void resetGap() { maxGap.store (0.0); }

    std::atomic<std::uint64_t> count { 0 };
    std::atomic<double> last { 0.0 };
    std::atomic<double> maxGap { 0.0 };
    std::atomic<int> blockMs { 0 };
};

var object (std::initializer_list<std::pair<const char*, var>> fields)
{
    auto* value = new DynamicObject();
    for (const auto& [name, field] : fields)
        value->setProperty (name, field);
    return var (value);
}

bool succeeded (const var& result) { return (bool) result.getProperty ("ok", false); }

/** The evidence a stall exits with; shared by the main loop and the sentinel thread. */
struct Shared
{
    std::atomic<double> mainBeatMs { 0.0 };
    std::atomic<bool> expectPlaying { false };
    std::atomic<bool> expectBlock { false };   // the watchdog-block case blocks on purpose
    std::atomic<const char*> phase { "start" };
    std::atomic<bool> stop { false };
    File evidenceFile;
    String caseName;
};

void writeEvidence (const Shared& shared, const var& evidence)
{
    const auto text = JSON::toString (evidence, false);
    std::cout << text.toStdString() << std::endl;
    if (shared.evidenceFile != File())
        shared.evidenceFile.replaceWithText (text + "\n");
}

[[noreturn]] void stallExit (Shared& shared, GapProbe& probe, const String& kind, double frozenMs)
{
    auto threads = stackcapture::captureAllThreads (0);
    Array<var> stacks;
    for (const auto& t : threads)
    {
        Array<var> frames;
        for (const auto& f : t.frames) frames.add (f);
        stacks.add (object ({ { "name", t.name }, { "frames", frames } }));
    }
    auto* evidence = new DynamicObject();
    evidence->setProperty ("mode", "master_plugin_remove_smoke");
    evidence->setProperty ("case", shared.caseName);
    evidence->setProperty ("pass", false);
    evidence->setProperty ("stall", kind);
    evidence->setProperty ("frozenMs", frozenMs);
    evidence->setProperty ("phase", String (shared.phase.load()));
    evidence->setProperty ("callbackCount", (int64) probe.count.load());
    evidence->setProperty ("threads", stacks);
    std::cout << "STALL " << kind << " during " << shared.phase.load() << std::endl;
    writeEvidence (shared, var (evidence));
    std::cout.flush();
    std::_Exit (3);
}

/** Watches the callback and the message thread from outside both. */
void sentinel (Shared& shared, GapProbe& probe)
{
    std::uint64_t lastCount = probe.count.load();
    double lastChange = nowMs();
    while (! shared.stop.load())
    {
        Thread::sleep (100);
        const double now = nowMs();
        const auto count = probe.count.load();
        if (count != lastCount) { lastCount = count; lastChange = now; }
        if (shared.expectPlaying.load() && ! shared.expectBlock.load() && now - lastChange > 1000.0)
            stallExit (shared, probe, "callback", now - lastChange);
        const double beat = shared.mainBeatMs.load();
        if (beat > 0.0 && now - beat > 8000.0)
            stallExit (shared, probe, "message_thread", now - beat);
    }
}

String findParamIndex (const var& plugin, const String& wanted, int& index)
{
    index = -1;
    if (auto* params = plugin.getProperty ("params", var()).getArray())
        for (const auto& p : *params)
        {
            const auto name = p.getProperty ("name", var()).toString();
            if (name.equalsIgnoreCase (wanted) || name.containsIgnoreCase (wanted))
            {
                index = (int) p.getProperty ("index", -1);
                return name;
            }
        }
    return {};
}

int countLogLines (const File& log, const String& command)
{
    int n = 0;
    for (const auto& line : StringArray::fromLines (log.loadFileAsString()))
        if (line.contains ("\"" + command + "\"") && line.contains ("\"command\""))
            ++n;
    return n;
}
}

int runMasterPluginRemoveSmoke (MoshEngine& engine, MoshOps& ops)
{
    const auto pluginPath = SystemStats::getEnvironmentVariable (
        "MOSH_MASTER_SMOKE_PLUGIN", "/Library/Audio/Plug-Ins/VST3/Cradle The God Particle.vst3").trim();
    const bool openEditor = SystemStats::getEnvironmentVariable ("MOSH_MASTER_SMOKE_EDITOR", "1") != "0";
    const int iterations = jlimit (1, 20, SystemStats::getEnvironmentVariable ("MOSH_MASTER_SMOKE_ITER", "3").getIntValue());
    const auto caseName = SystemStats::getEnvironmentVariable ("MOSH_MASTER_SMOKE_CASE", "remove-playing").trim();
    const auto evidencePath = SystemStats::getEnvironmentVariable ("MOSH_MASTER_SMOKE_EVIDENCE", {}).trim();
    const bool builtinControl = caseName == "builtin-control";
    const bool watchdogBlock = caseName == "watchdog-block";

    Shared shared;
    shared.caseName = caseName;
    if (File::isAbsolutePath (evidencePath)) shared.evidenceFile = File (evidencePath);

    auto* mm = MessageManager::getInstanceWithoutCreating();
    auto exec = [&] (const String& name, const var& args = {})
    {
        auto* command = new DynamicObject();
        command->setProperty ("command", name);
        if (! args.isVoid()) command->setProperty ("args", args);
        const auto result = ops.execute (var (command));
        shared.mainBeatMs.store (nowMs());
        return result;
    };
    auto pump = [&] (int ms)
    {
        const double end = nowMs() + ms;
        while (nowMs() < end)
        {
            shared.mainBeatMs.store (nowMs());
            if (mm != nullptr) mm->runDispatchLoopUntil (10);
            else Thread::sleep (10);
        }
        shared.mainBeatMs.store (nowMs());
    };

    std::atomic<double> maxMasterDb { -1000.0 };
    std::atomic<int> stallEvents { 0 }, recoveredEvents { 0 };
    String stallEventKind, stallEventId, recoveredEventId;
    ops.setEventSink ([&] (const var& event)
    {
        const auto type = event.getProperty ("type", var()).toString();
        if (type == "audio_stall")
        {
            ++stallEvents;
            stallEventKind = event.getProperty ("payload", var()).getProperty ("kind", var()).toString();
            stallEventId = event.getProperty ("payload", var()).getProperty ("id", var()).toString();
            return;
        }
        if (type == "audio_stall_recovered")
        {
            ++recoveredEvents;
            recoveredEventId = event.getProperty ("payload", var()).getProperty ("id", var()).toString();
            return;
        }
        if (type != "levels") return;
        const auto master = event.getProperty ("payload", var()).getProperty ("master", var());
        const double db = jmax ((double) master.getProperty ("l", -1000.0), (double) master.getProperty ("r", -1000.0));
        auto current = maxMasterDb.load();
        while (db > current && ! maxMasterDb.compare_exchange_weak (current, db)) {}
    });

    const auto createTrack = exec ("create_track", object ({ { "name", "Master remove smoke" } }));
    const auto trackId = createTrack.getProperty ("data", var()).getProperty ("trackId", var()).toString();
    const auto addClip = exec ("add_test_tone_clip", object ({ { "trackId", trackId }, { "seconds", 20.0 }, { "freq", 220.0 } }));
    const auto meter = exec ("enable_track_meter", object ({ { "trackId", trackId } }));

    auto& deviceManager = engine.engine().getDeviceManager().deviceManager;
    GapProbe probe;
    deviceManager.addAudioCallback (&probe);
    std::thread watcher ([&] { sentinel (shared, probe); });

    auto contextPosition = [&]
    {
        if (auto* context = engine.edit().getCurrentPlaybackContext())
            return context->getPosition().inSeconds();
        return -1.0;
    };
    auto& um = engine.edit().getUndoManager();
    const auto logFile = engine.sessionDir().getChildFile ("mosh-log.jsonl");

    exec ("set_transport", object ({ { "position", 0.0 } }));
    const auto play = exec ("set_transport", object ({ { "action", "play" } }));
    shared.expectPlaying.store (succeeded (play));
    pump (1500);

    Array<var> runs;
    bool allPass = engine.audioReady() && succeeded (createTrack) && succeeded (addClip)
                && succeeded (meter) && succeeded (play);

    if (watchdogBlock)
    {
        // The detector's proof on a real device: block the IOProc for 2 s and require one
        // callback_stuck report, the audio_stall event, the recovered line, the snapshot's
        // session.lastAudioStall, and dismiss_audio_stall clearing it.
        auto* watchdog = engine.stallWatchdog();
        const int reportsBefore = watchdog != nullptr ? watchdog->reportsWritten() : -1;
        shared.phase.store ("block");
        shared.expectBlock.store (true);
        probe.blockMs.store (2000);
        pump (4000);
        shared.expectBlock.store (false);
        const auto report = watchdog != nullptr ? watchdog->lastReportFile() : File();
        const auto reportText = report.loadFileAsString();
        const auto jsonl = AudioStallWatchdog::jsonlFile (engine.logsDir()).loadFileAsString();
        const auto stall = ops.snapshot().getProperty ("session", var()).getProperty ("lastAudioStall", var());
        const auto dismiss = exec ("dismiss_audio_stall");
        const auto after = ops.snapshot().getProperty ("session", var()).getProperty ("lastAudioStall", var());
        const bool pass = watchdog != nullptr
            && watchdog->reportsWritten() == reportsBefore + 1
            && reportText.contains ("kind: callback_stuck")
            && reportText.contains ("[audio IO thread]")
            && stallEvents.load() == 1 && stallEventKind == "callback_stuck"
            && jsonl.contains ("\"type\": \"recovered\"")
            && recoveredEvents.load() == 1 && recoveredEventId == stallEventId && stallEventId.isNotEmpty()
            && stall.getProperty ("kind", var()).toString() == "callback_stuck"
            && (bool) stall.getProperty ("recovered", false)
            && succeeded (dismiss) && after.isVoid()
            && report.isAChildOf (engine.logsDir());
        allPass = allPass && pass;
        runs.add (object ({ { "case", caseName }, { "pass", pass },
                            { "reports", watchdog != nullptr ? watchdog->reportsWritten() - reportsBefore : -1 },
                            { "events", stallEvents.load() }, { "eventKind", stallEventKind },
                            { "report", report.getFullPathName() },
                            { "reportHasAudioThread", reportText.contains ("[audio IO thread]") },
                            { "jsonlRecovered", jsonl.contains ("\"type\": \"recovered\"") },
                            { "recoveredEvents", recoveredEvents.load() }, { "recoveredEventId", recoveredEventId },
                            { "snapshotRecovered", stall.getProperty ("recovered", var()) },
                            { "snapshotKind", stall.getProperty ("kind", var()) },
                            { "dismissOk", succeeded (dismiss) }, { "clearedAfterDismiss", after.isVoid() },
                            { "logsDir", engine.logsDir().getFullPathName() } }));
    }

    for (int iteration = 0; ! watchdogBlock && iteration < iterations; ++iteration)
    {
        shared.phase.store ("load");
        exec ("set_transport", object ({ { "position", 0.0 } }));
        const auto load = builtinControl
            ? exec ("load_master_builtin", object ({ { "type", "compressor" } }))
            : exec ("load_master_plugin", object ({ { "pluginId", pluginPath } }));
        const int index = (int) load.getProperty ("data", var()).getProperty ("index", -1);
        pump (300);

        var editor;
        if (openEditor && ! builtinControl && index >= 0)
        {
            shared.phase.store ("open_editor");
            editor = exec ("open_master_plugin_editor", object ({ { "index", index } }));
            pump (500);
        }

        // Three parameters, as the owner moved them, one through an agent gesture left open.
        shared.phase.store ("params");
        var masterPlugin;
        if (auto* plugins = ops.snapshot().getProperty ("master", var()).getProperty ("plugins", var()).getArray())
            if (index >= 0 && index < plugins->size()) masterPlugin = (*plugins)[index];
        Array<var> moved;
        int step = 0;
        for (const auto& [wanted, value] : { std::pair<const char*, double> { "EQ Bypass", 0.0 },
                                            { "Character", 1.0 }, { "Limiter Input Gain", 0.5 } })
        {
            int paramIndex = -1;
            const auto name = findParamIndex (masterPlugin, builtinControl ? (step == 0 ? "Threshold" : step == 1 ? "Ratio" : "Attack") : wanted, paramIndex);
            ++step;
            if (paramIndex < 0) continue;
            auto args = object ({ { "index", index }, { "paramIndex", paramIndex }, { "value", value } });
            if (step == 3) args.getDynamicObject()->setProperty ("gesture", "smoke-open-" + String (iteration));
            const auto r = exec ("set_master_plugin_param", args);
            moved.add (object ({ { "name", name }, { "ok", succeeded (r) } }));
            pump (100);
        }

        // A native-editor drag in progress: the plugin's own parameter begins a gesture
        // and moves, and nobody ends it before the removal (what a hand on the GUI does).
        bool editorGestureOpen = false;
        if (openEditor && ! builtinControl && index >= 0)
            if (auto* plugin = engine.edit().getMasterPluginList().getPlugins()[index].get())
                if (auto* external = dynamic_cast<tracktion::engine::ExternalPlugin*> (plugin))
                    if (auto* instance = external->getAudioPluginInstance())
                        for (auto* parameter : instance->getParameters())
                            if (parameter != nullptr && parameter->getName (64).containsIgnoreCase ("Character"))
                            {
                                parameter->beginChangeGesture();
                                parameter->setValueNotifyingHost (jlimit (0.0f, 1.0f, parameter->getValue() > 0.5f ? 0.2f : 0.8f));
                                editorGestureOpen = true;
                                break;
                            }
        pump (300);

        // Stop and play twice, as the owner did.
        shared.phase.store ("toggle");
        for (int t = 0; t < 2; ++t)
        {
            shared.expectPlaying.store (false);
            exec ("set_transport", object ({ { "action", "stop" } }));
            pump (250);
            exec ("set_transport", object ({ { "action", "play" } }));
            shared.expectPlaying.store (true);
            pump (400);
        }

        int extraIndex = -1;
        if (caseName == "reorder")
        {
            const auto eq = exec ("load_master_builtin", object ({ { "type", "eq" } }));
            extraIndex = (int) eq.getProperty ("data", var()).getProperty ("index", -1);
            pump (200);
        }

        // The action.
        const int paramLinesBefore = countLogLines (logFile, "set_master_plugin_param");
        const int depthBefore = um.getUndoDescriptions().size();
        probe.resetGap();
        const auto callbacksBefore = probe.count.load();
        var action;
        const double actionStart = nowMs();
        int actionIndex = index;
        if (caseName == "remove-playing" || builtinControl)
        {
            shared.phase.store ("remove");
            action = exec ("remove_master_plugin", object ({ { "index", index } }));
        }
        else if (caseName == "remove-stopped-then-play")
        {
            shared.phase.store ("remove_stopped");
            shared.expectPlaying.store (false);
            exec ("set_transport", object ({ { "action", "stop" } }));
            pump (200);
            action = exec ("remove_master_plugin", object ({ { "index", index } }));
            pump (100);
            exec ("set_transport", object ({ { "action", "play" } }));
            shared.expectPlaying.store (true);
        }
        else if (caseName == "close-editor-only")
        {
            shared.phase.store ("close_editor");
            if (auto* plugin = engine.edit().getMasterPluginList().getPlugins()[index].get())
                ops.pluginHostForScan().closeEditor (*plugin);
            action = object ({ { "ok", true } });
        }
        else if (caseName == "undo-load")
        {
            shared.phase.store ("undo_load");
            // Walk back to before the load (the parameter moves are their own steps).
            auto hasExternal = [&]
            {
                for (auto* p : engine.edit().getMasterPluginList().getPlugins())
                    if (dynamic_cast<tracktion::engine::ExternalPlugin*> (p) != nullptr) return true;
                return false;
            };
            for (int u = 0; u < 8 && hasExternal(); ++u)
                action = exec ("undo");
            if (hasExternal()) action = object ({ { "ok", false }, { "error", "undo did not remove the plugin" } });
        }
        else if (caseName == "reorder")
        {
            shared.phase.store ("reorder");
            const auto reorder = exec ("reorder_master_plugin", object ({ { "index", index }, { "toIndex", extraIndex } }));
            actionIndex = (int) reorder.getProperty ("data", var()).getProperty ("toIndex", index);
            pump (200);
            shared.phase.store ("remove_after_reorder");
            action = exec ("remove_master_plugin", object ({ { "index", actionIndex } }));
        }
        const double actionMs = nowMs() - actionStart;

        // Sample for 5 s.
        shared.phase.store ("sample");
        maxMasterDb.store (-1000.0);
        Array<var> positions;
        const double sampleStart = nowMs();
        double firstPosition = contextPosition(), lastPosition = firstPosition;
        double lastMoveMs = sampleStart, longestFlatMs = 0.0;
        while (nowMs() - sampleStart < 5000.0)
        {
            pump (50);
            const double position = contextPosition();
            if (std::abs (position - lastPosition) > 1.0e-6) lastMoveMs = nowMs();
            longestFlatMs = jmax (longestFlatMs, nowMs() - lastMoveMs);
            lastPosition = position;
            if (positions.size() < 120)
                positions.add (object ({ { "t", roundToInt (nowMs() - sampleStart) },
                                         { "transport", engine.edit().getTransport().getPosition().inSeconds() },
                                         { "context", position }, { "callbacks", (int64) probe.count.load() } }));
        }
        const int paramLinesAfter = countLogLines (logFile, "set_master_plugin_param");
        const int depthAfter = um.getUndoDescriptions().size();
        const double advance = lastPosition - firstPosition;
        const bool removes = caseName.startsWith ("remove") || builtinControl || caseName == "reorder";
        // Closing the window (and nothing else) ends the drag in flight: that drag is the
        // user's own edit, written once as one step. Every other case must write none.
        const bool closeOnly = caseName == "close-editor-only";
        const int expectedParamLines = closeOnly && editorGestureOpen ? 1 : 0;
        const bool pass = succeeded (load) && index >= 0 && succeeded (action)
            && probe.maxGap.load() < 250.0 && advance >= 4.0 && longestFlatMs < 500.0
            && maxMasterDb.load() > -80.0
            && paramLinesAfter - paramLinesBefore == expectedParamLines
            && (! removes || depthAfter == depthBefore + 1)
            && (! closeOnly || depthAfter == depthBefore + expectedParamLines);
        allPass = allPass && pass;

        runs.add (object ({
            { "case", caseName }, { "iteration", iteration }, { "pass", pass },
            { "loadOk", succeeded (load) }, { "loadError", load.getProperty ("error", var()) },
            { "plugin", load.getProperty ("data", var()).getProperty ("name", var()) },
            { "editorOpened", succeeded (editor) }, { "editorGestureOpen", editorGestureOpen },
            { "paramsMoved", moved },
            { "actionOk", succeeded (action) }, { "actionError", action.getProperty ("error", var()) },
            { "actionMs", actionMs },
            { "callbacksDuringAction", (int64) (probe.count.load() - callbacksBefore) },
            { "maxCallbackGapMs", probe.maxGap.load() },
            { "positionAdvance", advance }, { "longestFlatMs", longestFlatMs },
            { "maxMasterDb", maxMasterDb.load() },
            { "strayParamLines", paramLinesAfter - paramLinesBefore },
            { "undoStepsAdded", depthAfter - depthBefore },
            { "positions", positions } }));

        // Leave a clean master for the next iteration (an undo-load or a close-only case
        // can leave the plugin in place).
        shared.phase.store ("cleanup");
        for (int guard = 0; guard < 4; ++guard)
        {
            auto plugins = ops.snapshot().getProperty ("master", var()).getProperty ("plugins", var());
            if (! plugins.isArray() || plugins.getArray()->isEmpty()) break;
            exec ("remove_master_plugin", object ({ { "index", 0 } }));
            pump (200);
        }
    }

    shared.phase.store ("stop");
    shared.expectPlaying.store (false);
    const auto stop = exec ("set_transport", object ({ { "action", "stop" } }));
    pump (200);
    shared.stop.store (true);
    watcher.join();
    deviceManager.removeAudioCallback (&probe);
    ops.setEventSink ({});

    auto* evidence = new DynamicObject();
    evidence->setProperty ("mode", "master_plugin_remove_smoke");
    evidence->setProperty ("case", caseName);
    evidence->setProperty ("pass", allPass && succeeded (stop));
    evidence->setProperty ("plugin", pluginPath);
    evidence->setProperty ("editor", openEditor);
    evidence->setProperty ("iterations", watchdogBlock ? 1 : iterations);
    evidence->setProperty ("audioReady", engine.audioReady());
    evidence->setProperty ("device", deviceManager.getCurrentAudioDevice() != nullptr
                                         ? deviceManager.getCurrentAudioDevice()->getName() : String());
    evidence->setProperty ("sampleRate", engine.engine().getDeviceManager().getSampleRate());
    evidence->setProperty ("blockSize", engine.engine().getDeviceManager().getBlockSize());
    evidence->setProperty ("stallReports", engine.stallWatchdog() != nullptr ? engine.stallWatchdog()->reportsWritten() : -1);
    evidence->setProperty ("runs", runs);
    writeEvidence (shared, var (evidence));
    return allPass && succeeded (stop) ? 0 : 1;
}
}
