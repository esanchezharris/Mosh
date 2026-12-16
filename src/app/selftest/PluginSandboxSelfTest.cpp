// Out-of-process hosting (S1) against the live engine: a real helper process serves the
// in-binary fixture, and the crash/hang cases are real signals to that process.
#include "PluginSandboxSelfTest.h"
#include "engine/MoshEngine.h"
#include "moshops/MoshOps.h"
#include "plugins/hosting/PluginHost.h"
#include "plugins/hosting/sandbox/Sandbox.h"
#include "plugins/hosting/sandbox/SandboxFixture.h"

#include <cmath>
#include <functional>
#include <vector>

#if JUCE_MAC
 #include <signal.h>
 #include <sys/sysctl.h>
 #include <unistd.h>
#endif

namespace mosh
{
namespace
{
using juce::File;
using juce::String;
using juce::var;

var object (std::initializer_list<std::pair<const char*, var>> fields)
{
    auto* value = new juce::DynamicObject();
    for (const auto& [name, field] : fields)
        value->setProperty (name, field);
    return var (value);
}

var command (MoshOps& ops, const String& name, var args = {})
{
    auto* value = new juce::DynamicObject();
    value->setProperty ("command", name);
    value->setProperty ("args", args.isVoid() ? var (new juce::DynamicObject()) : args);
    return ops.execute (var (value));
}

bool ok (const var& result)        { return (bool) result.getProperty ("ok", false); }
var dataOf (const var& result)     { return result.getProperty ("data", var()); }
String errorOf (const var& result) { return result.getProperty ("error", var()).toString(); }
String why (const var& result)     { return ok (result) ? String() : " -- " + errorOf (result); }

void pump (int ms)
{
    if (auto* mm = juce::MessageManager::getInstanceWithoutCreating())
        mm->runDispatchLoopUntil (ms);
}

/** Pumps the message loop until `done` holds or `ms` pass. */
bool waitFor (std::function<bool()> done, int ms)
{
    const auto until = juce::Time::getMillisecondCounter() + (juce::uint32) ms;
    while (! done())
    {
        if (juce::Time::getMillisecondCounter() > until) return false;
        pump (20);
    }
    return true;
}

std::vector<float> readMono (const File& file)
{
    std::vector<float> out;
    juce::AudioFormatManager formats;
    formats.registerBasicFormats();
    std::unique_ptr<juce::AudioFormatReader> reader (formats.createReaderFor (file));
    if (reader == nullptr || reader->lengthInSamples <= 0) return out;
    const int count = (int) reader->lengthInSamples;
    juce::AudioBuffer<float> buffer ((int) reader->numChannels, count);
    reader->read (&buffer, 0, count, 0, true, true);
    out.resize ((size_t) count);
    for (int i = 0; i < count; ++i)
    {
        float sum = 0.0f;
        for (int ch = 0; ch < buffer.getNumChannels(); ++ch) sum += buffer.getSample (ch, i);
        out[(size_t) i] = sum / (float) buffer.getNumChannels();
    }
    return out;
}

#if JUCE_MAC
/** The ONLY way this test signals a process. kill(-1, sig) signals every process the
    user owns and kill(0, sig) the whole process group: on 2026-12-14 an unchecked -1
    from the snapshot ended the owner's whole login session. So: a real pid, not ours,
    and a direct child of this process (a helper we spawned), or nothing is sent. */
bool signalHelper (int pid, int sig)
{
    if (pid <= 1 || pid == (int) getpid()) return false;
    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_PID, pid };
    struct kinfo_proc info {};
    size_t size = sizeof (info);
    if (sysctl (mib, 4, &info, &size, nullptr, 0) != 0 || size == 0) return false;
    if (info.kp_eproc.e_ppid != getpid()) return false;
    return ::kill (pid, sig) == 0;
}
#endif

float peak (const std::vector<float>& v)
{
    float p = 0.0f;
    for (auto s : v) p = juce::jmax (p, std::abs (s));
    return p;
}

/** Largest |a*scale - b| over the shorter length; +inf when either is empty. */
float maxDiff (const std::vector<float>& a, const std::vector<float>& b, float scale = 1.0f)
{
    if (a.empty() || b.empty()) return std::numeric_limits<float>::infinity();
    float d = 0.0f;
    for (size_t i = 0; i < juce::jmin (a.size(), b.size()); ++i)
        d = juce::jmax (d, std::abs (a[i] * scale - b[i]));
    return d;
}
} // namespace

void runPluginSandboxSelfTest (MoshEngine& eng, MoshOps& ops, const VocalPresetSelfTestCallbacks& cb)
{
    auto section = [&cb] (const char* name)                   { cb.section (String (juce::CharPointer_UTF8 (name))); };
    auto check   = [&cb] (bool condition, const String& what) { cb.check (condition, what); };

    section ("SANDBOX NULL: an effect in its own process renders bit-identically");
    if (! sandbox::available())
    {
        check (true, "plug-in sandboxing is unavailable on this platform: sections skipped");
        check (! ok (command (ops, "set_plugin_hosting", object ({ { "mode", "sandboxEffects" } }))),
               "set_plugin_hosting sandboxEffects is refused where it is unavailable");
        return;
    }
#if JUCE_MAC
    check (ok (command (ops, "new_project", object ({ { "name", "plugin-sandbox-selftest" } }))), "new_project (sandbox isolation) ok");

    // The fixture joins this harness run's private catalog (never the owner's), so
    // load_plugin finds it like any scanned VST3, and a reopened project finds it too.
    auto& known = eng.engine().getPluginManager().knownPluginList;
    const auto fixture = sandbox::fixtureDescription();
    known.addType (fixture);
    const auto pluginId = PluginHost::idFor (fixture);
    auto undoSteps = [&] { return eng.edit().getUndoManager().getUndoDescriptions().size(); };

    // 2 s of a 440 Hz sine at -12 dBFS.
    const double rate = 48000.0;
    auto source = cb.tempPath ("sandbox-source.wav");
    {
        source.deleteFile();
        const int n = (int) (2.0 * rate);
        juce::AudioBuffer<float> b (1, n);
        for (int i = 0; i < n; ++i)
            b.setSample (0, i, (float) (0.25 * std::sin (juce::MathConstants<double>::twoPi * 440.0 * i / rate)));
        juce::WavAudioFormat format;
        if (auto os = std::unique_ptr<juce::FileOutputStream> (source.createOutputStream()))
            if (auto* w = format.createWriterFor (os.get(), rate, 1u, 24, {}, 0))
            {
                os.release();
                std::unique_ptr<juce::AudioFormatWriter> writer (w);
                writer->writeFromAudioSampleBuffer (b, 0, n);
            }
    }
    const auto tid = dataOf (command (ops, "create_track", object ({ { "name", "Sandbox" } }))).getProperty ("trackId", var()).toString();
    check (tid.isNotEmpty() && ok (command (ops, "import_clip", object ({ { "trackId", tid }, { "file", source.getFullPathName() } }))),
           "fixture track with a 440 Hz clip");

    auto liveExternal = [&] (int index) -> te::ExternalPlugin*
    {
        for (auto* t : te::getAudioTracks (eng.edit()))
            if (t != nullptr && t->itemID.toString() == tid)
                return dynamic_cast<te::ExternalPlugin*> (t->pluginList.getPlugins()[index].get());
        return nullptr;
    };
    auto pluginVar = [&] (int index) -> var
    {
        const auto tracks = ops.snapshot().getProperty ("tracks", var());
        for (int i = 0; i < tracks.size(); ++i)
            if (tracks[i].getProperty ("id", var()).toString() == tid)
            {
                // The snapshot lists only visible plugins, so a chain index is not an array
                // position: match the entry's own `index`. A copy: never index a temporary.
                const var plugins = tracks[i].getProperty ("plugins", var());
                if (auto* list = plugins.getArray())
                    for (auto& p : *list)
                        if ((int) p.getProperty ("index", -1) == index)
                            return p;
                return {};
            }
        return {};
    };
    auto sandboxVar = [&] (int index) { return pluginVar (index).getProperty ("sandbox", var()); };
    auto load = [&] () -> int
    {
        const auto r = command (ops, "load_plugin", object ({ { "trackId", tid }, { "pluginId", pluginId } }));
        check (ok (r), "load_plugin fixture" + why (r));
        return (int) dataOf (r).getProperty ("index", -1);
    };
    // By name, never by position: a hosted plug-in's parameters 0 and 1 are Tracktion's own
    // Dry Level and Wet Level, and only the ones after them reach the plug-in.
    auto gainVar = [&] (int index) -> var
    {
        const var params = pluginVar (index).getProperty ("params", var());   // a copy, as above
        if (auto* list = params.getArray())
            for (auto& p : *list)
                if (p.getProperty ("name", var()).toString() == "Gain")
                    return p;
        return {};
    };
    auto setGain = [&] (int index, double v)
    {
        const int paramIndex = (int) gainVar (index).getProperty ("index", -1);
        return paramIndex >= 0
               && ok (command (ops, "set_plugin_param", object ({ { "trackId", tid }, { "index", index }, { "paramIndex", paramIndex }, { "value", v } })));
    };
    int renders = 0;
    auto render = [&] (String& error, double atRate = 48000.0) -> std::vector<float>
    {
        auto out = cb.tempPath ("sandbox-render-" + String (++renders) + ".wav");
        out.deleteFile();
        const auto r = command (ops, "export_audio", object ({ { "file", out.getFullPathName() }, { "format", "wav" },
                                                               { "bitDepth", 32 }, { "sampleRate", atRate }, { "range", "full" } }));
        error = ok (r) ? String() : errorOf (r);
        auto samples = ok (r) ? readMono (out) : std::vector<float>();
        out.deleteFile();
        return samples;
    };
    // The proxy's own record of its helper (never a value parsed from elsewhere); the
    // snapshot's pid is checked against it separately.
    auto pidOf = [&] (int index) -> int
    {
        auto* e = liveExternal (index);
        return e != nullptr ? sandbox::helperPidFor (e->getAudioPluginInstance()) : -1;
    };
    auto alive = [] (int pid) { return pid > 1 && ::kill (pid, 0) == 0; };   // signal 0: a probe, sends nothing

    // In-process reference.
    check (ok (command (ops, "set_plugin_hosting", object ({ { "mode", "inProcess" } }))), "hosting: inProcess");
    int index = load();
    check (index >= 0 && ! sandboxVar (index).isObject(), "in-process: the snapshot has no `sandbox` field");
    check (setGain (index, 0.25), "gain 0.25 (in-process)");
    String error;
    const auto reference = render (error);
    // 0.25 (the sine) x 0.25 (the gain) x 0.708 (the master's default -3 dB) = 0.044. The fixture's default gain
    // would give 0.088, so this also shows the parameter reached the plug-in.
    check (error.isEmpty() && peak (reference) > 0.042f && peak (reference) < 0.047f,
           "in-process render at gain 0.25 (peak " + String (peak (reference), 4) + ")" + (error.isEmpty() ? String() : " -- " + error));
    // The slow-to-prepare export below runs at another rate, so it needs its own reference.
    auto timer = juce::Time::getMillisecondCounterHiRes();
    const auto reference44 = render (error, 44100.0);
    const auto plainMs = juce::Time::getMillisecondCounterHiRes() - timer;
    check (error.isEmpty() && ! reference44.empty(), "in-process render at 44.1 kHz" + (error.isEmpty() ? String() : " -- " + error));
    check (ok (command (ops, "remove_plugin", object ({ { "trackId", tid }, { "index", index } }))), "in-process fixture removed");

    // The same chain, in a helper.
    {
        const auto r = command (ops, "set_plugin_hosting", object ({ { "mode", "sandboxEffects" } }));
        check (ok (r) && dataOf (r).getProperty ("mode", var()).toString() == "sandboxEffects"
                   && ops.snapshot().getProperty ("pluginHosting", var()).getProperty ("mode", var()).toString() == "sandboxEffects",
               "hosting: sandboxEffects (result and snapshot.pluginHosting)" + why (r));
    }
    const int stepsBeforeLoad = undoSteps();
    index = load();
    check (undoSteps() == stepsBeforeLoad + 1, "a sandboxed insert is one undo step, like any other");
    {
        const auto sb = sandboxVar (index);
        check (sb.getProperty ("mode", var()).toString() == "helper" && sb.getProperty ("state", var()).toString() == "running"
                   && (int) sb.getProperty ("restarts", -1) == 0,
               "snapshot: sandbox {mode helper, state running, restarts 0}");
        check (alive (pidOf (index)) && pidOf (index) != (int) getpid() && (int) sb.getProperty ("pid", -1) == pidOf (index),
               "the plug-in runs in a separate, live process, and the snapshot names it (pid " + String (pidOf (index)) + ")");
        check (pluginVar (index).getProperty ("name", var()).toString() == sandbox::kFixtureName,
               "the helper-hosted instance reports the plug-in's own name");
    }
    check (setGain (index, 0.25), "gain 0.25 (in a helper)");
    const auto sandboxed = render (error);
    check (error.isEmpty() && ! sandboxed.empty(), "helper render" + (error.isEmpty() ? String() : " -- " + error));
    check (maxDiff (reference, sandboxed) == 0.0f,
           "the helper render nulls against in-process (max difference " + String (maxDiff (reference, sandboxed), 9) + ")");
    {
        juce::MemoryBlock got;
        if (auto* e = liveExternal (index); e != nullptr && e->getAudioPluginInstance() != nullptr)
            e->getAudioPluginInstance()->getStateInformation (got);
        check (got.toString().contains ("gain=0.25"), "the gain set in Mosh is the plug-in's own, in the helper (" + got.toString() + ")");
    }

    // Getting ready is not a hang. A new rate makes Tracktion prepare the plug-in again; this
    // one takes longer over it than the hang limit (1 s), as a big sampler or a reverb can, and
    // as a helper still launching does on a busy machine. The export waits for it.
    {
        auto setChunk = [&] (const String& chunk)
        {
            if (auto* e = liveExternal (index); e != nullptr && e->getAudioPluginInstance() != nullptr)
                e->getAudioPluginInstance()->setStateInformation (chunk.toRawUTF8(), (int) chunk.getNumBytesAsUTF8());
        };
        setChunk ("mosh-sandbox-fixture-v1 gain=0.250000 trim=1.000000 prepareMs=1500");
        const auto t0 = juce::Time::getMillisecondCounterHiRes();
        const auto slow = render (error, 44100.0);
        const auto tookMs = juce::Time::getMillisecondCounterHiRes() - t0;
        check (tookMs - plainMs > 1000.0, "the fixture took over 1 s to get ready for a new rate (export " + String (juce::roundToInt (tookMs))
                                           + " ms, against " + String (juce::roundToInt (plainMs)) + " ms)");
        check (error.isEmpty() && maxDiff (reference44, slow) == 0.0f,
               "an export waits for a plug-in that is slow to get ready, and nulls against in-process (max difference "
                   + String (maxDiff (reference44, slow), 9) + ")" + (error.isEmpty() ? String() : " -- " + error));
        setChunk ("mosh-sandbox-fixture-v1 gain=0.250000 trim=1.000000");
    }

    // A graph rebuild can post a release and a prepare back to back. Whenever they reach the
    // helper, the prepare has to win: run the other way round, the plug-in would stay off and
    // every block would pass dry. An instance of its own, driven here directly.
    {
        String loadError;
        auto spare = eng.engine().getPluginManager().createPluginInstance (fixture, rate, 512, loadError);
        check (spare != nullptr && sandbox::isSandboxed (spare.get()), "a second sandboxed instance" + (loadError.isEmpty() ? String() : " -- " + loadError));
        if (spare != nullptr)
        {
            juce::MidiBuffer midi;
            // One block of ones; true when the plug-in processed it (its gain is 0.5; dry is 1).
            auto blockIsWet = [&]
            {
                juce::AudioBuffer<float> b (2, 512);
                for (int c = 0; c < 2; ++c)
                    juce::FloatVectorOperations::fill (b.getWritePointer (c), 1.0f, 512);
                spare->processBlock (b, midi);
                return b.getSample (0, 511) == 0.5f;
            };
            spare->setNonRealtime (true);
            spare->prepareToPlay (rate, 512);
            sandbox::setPostReadGapMsForTesting (spare.get(), 10);
            int off = 0;
            const int rounds = 42;
            for (int i = 0; i < rounds; ++i)
            {
                // Post at a different point of the helper's 20 ms pass each round, and only play
                // a block once a late release would have run as well.
                juce::Thread::sleep (i % 21);
                spare->releaseResources();
                spare->prepareToPlay (rate, 512);
                juce::Thread::sleep (30);
                if (! blockIsWet())
                    ++off;
            }
            sandbox::setPostReadGapMsForTesting (spare.get(), 0);
            check (off == 0, "release then prepare, back to back, always leaves the plug-in on (off in " + String (off) + " of " + String (rounds) + ")");

            // The same slow plug-in while Mosh is playing: the block passes dry, but that is not
            // a hang either. Restarting it would only start the same wait again, until the
            // restart budget is gone and the plug-in is off for good.
            const String slowChunk ("mosh-sandbox-fixture-v1 gain=0.500000 trim=1.000000 prepareMs=1500");
            spare->setStateInformation (slowChunk.toRawUTF8(), (int) slowChunk.getNumBytesAsUTF8());
            const int sparePid = sandbox::helperPidFor (spare.get());
            spare->setNonRealtime (false);
            spare->prepareToPlay (44100.0, 512);
            check (! blockIsWet(), "while playing, a plug-in that is still getting ready is passed dry, not waited for");
            spare->setNonRealtime (true);
            check (blockIsWet(), "an export that starts then waits for it, though a live block already found it late");

            spare->setNonRealtime (false);
            spare->prepareToPlay (rate, 512);
            blockIsWet();
            juce::Thread::sleep (1300);
            check (sandbox::helperPidFor (spare.get()) == sparePid, "getting ready for longer than the hang limit does not restart it");
            spare->setNonRealtime (true);
            check (blockIsWet(), "and it plays once it is ready");

            // But a helper that dies while getting ready is noticed at once.
            spare->prepareToPlay (44100.0, 512);
            if (signalHelper (sandbox::helperPidFor (spare.get()), SIGKILL))
            {
                const auto t = juce::Time::getMillisecondCounterHiRes();
                blockIsWet();
                const auto ms = juce::Time::getMillisecondCounterHiRes() - t;
                check (ms < 4000.0, "an export stops waiting for a helper that died while getting ready (" + String (juce::roundToInt (ms)) + " ms)");
            }
            else
                check (false, "could not signal the second instance's helper");
        }
    }

    // ── CRASH ────────────────────────────────────────────────────────────────────
    section ("SANDBOX CRASH: a killed helper is replaced, with its state, and no undo step");
    auto* ext = liveExternal (index);
    check (ext != nullptr && sandbox::isSandboxed (ext->getAudioPluginInstance()), "the live instance is the sandbox proxy");
    if (ext == nullptr) return;
    auto* inst = ext->getAudioPluginInstance();
    // "trim" lives only in the plug-in's chunk: it proves the chunk, not just the
    // parameters, survives a restart.
    {
        const String chunk ("mosh-sandbox-fixture-v1 gain=0.250000 trim=0.500000");
        inst->setStateInformation (chunk.toRawUTF8(), (int) chunk.getNumBytesAsUTF8());
        juce::MemoryBlock got;
        inst->getStateInformation (got);
        check (got.toString().contains ("trim=0.5"), "the helper took the chunk (" + got.toString() + ")");
    }
    const auto halved = render (error);
    check (error.isEmpty() && maxDiff (reference, halved, 0.5f) < 1.0e-6f, "trim 0.5 halves the render" + (error.isEmpty() ? String() : " -- " + error));

    const int steps = undoSteps();
    const int pid1 = pidOf (index);
    if (! signalHelper (pid1, SIGKILL)) { check (false, "could not signal the helper (pid " + String (pid1) + "): crash sections skipped"); return; }
    const bool back = waitFor ([&] { const auto sb = sandboxVar (index);
                                     return sb.getProperty ("state", var()).toString() == "running" && (int) sb.getProperty ("restarts", 0) == 1
                                            && pidOf (index) > 0 && pidOf (index) != pid1; }, 10000);
    check (back, "after SIGKILL a new helper runs (restarts 1, pid " + String (pid1) + " -> " + String (pidOf (index)) + ")");
    check (alive (pidOf (index)) && ! alive (pid1), "the old process is gone and the new one is alive");
    {
        juce::MemoryBlock got;
        inst->getStateInformation (got);
        check (got.toString().contains ("trim=0.5") && got.toString().contains ("gain=0.25"),
               "the new helper holds the chunk and the parameter value (" + got.toString() + ")");
        check (std::abs ((double) gainVar (index).getProperty ("value", -1.0) - 0.25) < 1.0e-6,
               "the snapshot still reads gain 0.25");
    }
    check (undoSteps() == steps, "a restart adds no undo step (" + String (undoSteps() - steps) + ")");
    const auto afterCrash = render (error);
    check (error.isEmpty() && maxDiff (halved, afterCrash) == 0.0f, "the render after the crash matches the one before" + (error.isEmpty() ? String() : " -- " + error));

    // ── HANG ─────────────────────────────────────────────────────────────────────
    section ("SANDBOX HANG: a stopped helper never stalls Mosh, and an export refuses a gap");
    {
        // A shorter hang limit for this section only: the others must not fail because a busy
        // machine paused a healthy helper for less than Mosh itself would allow.
        struct ShortLimit
        {
            ShortLimit()  { sandbox::setStallLimitMsForTesting (400); }
            ~ShortLimit() { sandbox::setStallLimitMsForTesting (0); }
        };
        auto shortLimit = std::make_unique<ShortLimit>();
        const int pid2 = pidOf (index);
        if (! signalHelper (pid2, SIGSTOP)) { check (false, "could not stop the helper (pid " + String (pid2) + "): hang sections skipped"); return; }
        auto t0 = juce::Time::getMillisecondCounterHiRes();
        const bool off = ok (command (ops, "bypass_plugin", object ({ { "trackId", tid }, { "index", index }, { "bypassed", true } })));
        const bool on  = ok (command (ops, "bypass_plugin", object ({ { "trackId", tid }, { "index", index }, { "bypassed", false } })));
        const auto bypassMs = juce::Time::getMillisecondCounterHiRes() - t0;
        check (off && on && bypassMs < 400.0, "bypass off and on with the helper stopped return in " + String (bypassMs, 0) + " ms (< 400)");
        t0 = juce::Time::getMillisecondCounterHiRes();
        const auto snap = sandboxVar (index);
        check (snap.isObject() && juce::Time::getMillisecondCounterHiRes() - t0 < 400.0, "the snapshot answers while the helper is stopped");

        const auto gap = render (error);
        check (error.contains ("not kept") && error.contains (sandbox::kFixtureName),
               "the export across the hang fails and names the plug-in (" + error + ")");
        const bool replaced = waitFor ([&] { return sandboxVar (index).getProperty ("state", var()).toString() == "running"
                                                    && (int) sandboxVar (index).getProperty ("restarts", 0) == 2; }, 10000);
        shortLimit.reset();
        check (replaced && pidOf (index) != pid2, "the supervisor replaced the hung helper (restarts 2; now "
                                                   + juce::JSON::toString (sandboxVar (index), true) + ")");
        // SIGKILL is immediate, but until it is reaped the pid still answers signal 0.
        check (waitFor ([&] { return ! alive (pid2); }, 2000), "the hung process was killed (and reaped)");
        const auto afterHang = render (error);
        check (error.isEmpty() && maxDiff (halved, afterHang) == 0.0f, "the next export is whole again" + (error.isEmpty() ? String() : " -- " + error));
    }

    // ── REOPEN ───────────────────────────────────────────────────────────────────
    section ("SANDBOX REOPEN: a saved project brings the plug-in back in a helper");
    check (ok (command (ops, "save")), "save ok");
    check (ok (command (ops, "reload")), "reload ok");
    // The reopened chain is the saved one: find the fixture in it rather than assume a slot.
    index = -1;
    for (auto* t : te::getAudioTracks (eng.edit()))
        if (t != nullptr && t->itemID.toString() == tid)
            for (int i = 0; i < t->pluginList.size(); ++i)
                if (auto* e = dynamic_cast<te::ExternalPlugin*> (t->pluginList[i]); e != nullptr && e->getName() == sandbox::kFixtureName)
                    index = i;
    check (index >= 0, "the reopened track has the fixture in its chain");
    {
        const auto sb = sandboxVar (index);
        check (sb.getProperty ("state", var()).toString() == "running" && (int) sb.getProperty ("restarts", -1) == 0,
               "reopened in a fresh helper (state running, restarts 0; " + juce::JSON::toString (sb, true) + ")");
        ext = liveExternal (index);
        inst = ext != nullptr ? ext->getAudioPluginInstance() : nullptr;
        juce::MemoryBlock got;
        if (inst != nullptr) inst->getStateInformation (got);
        check (inst != nullptr && sandbox::isSandboxed (inst) && got.toString().contains ("trim=0.5"),
               "the reopened instance has the saved chunk (" + got.toString() + ")");
        const auto reopened = render (error);
        check (error.isEmpty() && maxDiff (halved, reopened) == 0.0f, "the reopened project renders as before" + (error.isEmpty() ? String() : " -- " + error));
    }
    if (inst == nullptr) return;

    // ── BUDGET ───────────────────────────────────────────────────────────────────
    section ("SANDBOX BUDGET: a fourth crash in a minute stops it; restart_plugin brings it back");
    {
        bool restarted = true;
        for (int n = 1; n <= 3 && restarted; ++n)
        {
            restarted = signalHelper (pidOf (index), SIGKILL);
            restarted = restarted = waitFor ([&] { return (int) sandboxVar (index).getProperty ("restarts", 0) == n
                                              && sandboxVar (index).getProperty ("state", var()).toString() == "running"; }, 10000);
        }
        check (restarted, "three crashes, three restarts");
        if (! signalHelper (pidOf (index), SIGKILL)) { check (false, "could not signal the helper: budget section skipped"); return; }
        const bool stopped = waitFor ([&] { return sandboxVar (index).getProperty ("state", var()).toString() == "stopped"; }, 10000);
        check (stopped && ! sandboxVar (index).hasProperty ("pid"), "the fourth crash in a minute leaves it stopped (no helper)");
        const auto dry = render (error);
        check (error.contains ("not kept"), "an export with a stopped plug-in fails (" + error + ")");
        const int before = undoSteps();
        const auto r = command (ops, "restart_plugin", object ({ { "trackId", tid }, { "index", index } }));
        check (ok (r), "restart_plugin ok" + why (r));
        check (waitFor ([&] { return sandboxVar (index).getProperty ("state", var()).toString() == "running"; }, 10000)
                   && alive (pidOf (index)),
               "restart_plugin brings up a new helper");
        check (undoSteps() == before, "restart_plugin adds no undo step");
        juce::MemoryBlock got;
        inst->getStateInformation (got);
        check (got.toString().contains ("trim=0.5"), "the restarted helper holds the chunk");
        check (! ok (command (ops, "restart_master_plugin", object ({ { "index", 0 } }))), "restart_master_plugin refuses an empty slot");
    }

    // ── REMOVE ───────────────────────────────────────────────────────────────────
    {
        const int p = pidOf (index);
        check (ok (command (ops, "remove_plugin", object ({ { "trackId", tid }, { "index", index } }))), "remove_plugin ok");
        check (waitFor ([&] { return ! alive (p); }, 8000), "removing the plug-in ends its helper process");
    }

    command (ops, "set_plugin_hosting", object ({ { "mode", "inProcess" } }));
    sandbox::setStallLimitMsForTesting (0);
    known.removeType (fixture);
    check (! ok (command (ops, "set_plugin_hosting", object ({ { "mode", "everything" } }))), "set_plugin_hosting refuses an unknown mode");
#endif
}
}
