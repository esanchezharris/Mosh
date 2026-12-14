// Mosh OTT against the live engine. A headless run has no audio thread, so the plugin is
// driven block by block the way the playback graph's PluginNode drives it (as
// PluginPanelsSelfTest and MoshGateSelfTest do), and the render section goes through
// export_stems.
#include "MoshOttSelfTest.h"
#include "engine/MoshEngine.h"
#include "moshops/MoshOps.h"
#include "plugins/MoshPluginTypes.h"
#include "plugins/moshfx/MoshFxPlugins.h"

#include <cmath>
#include <map>
#include <complex>
#include <vector>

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

var trackVar (MoshOps& ops, const String& trackId)
{
    const auto tracks = ops.snapshot().getProperty ("tracks", var());
    for (int i = 0; i < tracks.size(); ++i)
        if (tracks[i].getProperty ("id", var()).toString() == trackId)
            return tracks[i];
    return {};
}

var ottIn (const var& plugins)
{
    for (int i = 0; i < plugins.size(); ++i)
        if (plugins[i].getProperty ("type", var()).toString() == "moshOTT")
            return plugins[i];
    return {};
}

/** The track's one moshOTT entry in the snapshot, or void. */
var ottVar (MoshOps& ops, const String& trackId) { return ottIn (trackVar (ops, trackId).getProperty ("plugins", var())); }

MoshOTTPlugin* liveOtt (MoshEngine& eng, const String& trackId)
{
    for (auto* t : te::getAudioTracks (eng.edit()))
        if (t != nullptr && t->itemID.toString() == trackId)
            for (auto* p : t->pluginList.getPlugins())
                if (auto* ott = dynamic_cast<MoshOTTPlugin*> (p))
                    return ott;
    return nullptr;
}

double physical (const var& param)
{
    const double lo = (double) param.getProperty ("min", 0.0), hi = (double) param.getProperty ("max", 0.0);
    return lo + (double) param.getProperty ("value", 0.0) * (hi - lo);
}

double toDb (double linear) { return 20.0 * std::log10 (juce::jmax (linear, 1.0e-12)); }

// The playback graph's PluginNode, by hand: `io` in blocks through an initialised plugin.
void processBlocks (te::Plugin& plugin, juce::AudioBuffer<float>& io, int block)
{
    const double rate = 48000.0;
    const auto layout = io.getNumChannels() >= 2 ? juce::AudioChannelSet::stereo() : juce::AudioChannelSet::mono();
    for (int start = 0; start < io.getNumSamples(); start += block)
    {
        const int n = juce::jmin (block, io.getNumSamples() - start);
        const tracktion::TimeRange time (tracktion::TimePosition::fromSeconds (start / rate),
                                         tracktion::TimePosition::fromSeconds ((start + n) / rate));
        te::PluginRenderContext context (&io, layout, start, n, nullptr, 0.0, time,
                                         /*playing*/ true, /*scrubbing*/ false, /*rendering*/ true,
                                         /*allowBypassedProcessing*/ false);
        plugin.applyToBufferWithAutomation (context);
    }
}

// ...and prepared for it first, released after (a fresh plugin each call).
void drive (te::Plugin& plugin, juce::AudioBuffer<float>& io, int block)
{
    plugin.baseClassInitialise ({ tracktion::TimePosition(), 48000.0, block });
    processBlocks (plugin, io, block);
    plugin.baseClassDeinitialise();
}

/** A stereo sine of `amp` at `hz`, `n` samples, 48 kHz. */
juce::AudioBuffer<float> sine (int n, double hz, double amp)
{
    juce::AudioBuffer<float> b (2, n);
    for (int ch = 0; ch < 2; ++ch)
        for (int i = 0; i < n; ++i)
            b.setSample (ch, i, (float) (amp * std::sin (juce::MathConstants<double>::twoPi * hz * i / 48000.0)));
    return b;
}

double maxAbsDifference (const juce::AudioBuffer<float>& a, const juce::AudioBuffer<float>& b)
{
    double worst = 0.0;
    for (int ch = 0; ch < juce::jmin (a.getNumChannels(), b.getNumChannels()); ++ch)
        for (int i = 0; i < juce::jmin (a.getNumSamples(), b.getNumSamples()); ++i)
            worst = juce::jmax (worst, (double) std::abs (a.getSample (ch, i) - b.getSample (ch, i)));
    return worst;
}

/** The amplitude of the component at `hz` over [from, from + count) of `x`. */
double componentAmp (const float* x, int from, int count, double hz, double rate)
{
    double re = 0.0, im = 0.0;
    const double w = juce::MathConstants<double>::twoPi * hz / rate;
    for (int i = 0; i < count; ++i)
    {
        re += (double) x[from + i] * std::sin (w * (from + i));
        im += (double) x[from + i] * std::cos (w * (from + i));
    }
    return 2.0 * std::sqrt (re * re + im * im) / (double) count;
}

/** Output over input in dB for a steady stereo tone driven through the plugin (the last 0.3 s of 1 s). */
double drivenGainDb (te::Plugin& plugin, double hz, double levelDb)
{
    const int n = 48000;
    const double amp = std::pow (10.0, levelDb / 20.0);
    juce::AudioBuffer<float> io (2, n);
    for (int ch = 0; ch < 2; ++ch)
        for (int i = 0; i < n; ++i)
            io.setSample (ch, i, (float) (amp * std::sin (juce::MathConstants<double>::twoPi * hz * i / 48000.0)));
    drive (plugin, io, 256);
    const int window = (int) std::llround (std::floor (14400.0 * hz / 48000.0) * 48000.0 / hz);
    return toDb (componentAmp (io.getReadPointer (0), n - window, window, hz, 48000.0) / amp);
}

struct Want { const char* id; const char* name; double lo, hi, def; const char* prop; };
// Index order. The first seven are the original parameters: same ids, ranges and state
// properties as before the measured DSP. def is the plugin's state-less default.
const Want kWants[] = {
    { "amount", "Depth", 0.0, 1.0, 0.12, "moshOttAmount" },
    { "time", "Time", 5.0, 500.0, 120.0, "moshOttTime" },
    { "low", "Low Gain", -12.0, 12.0, 0.0, "moshOttLow" },
    { "mid", "Mid Gain", -12.0, 12.0, 0.0, "moshOttMid" },
    { "high", "High Gain", -12.0, 12.0, 0.0, "moshOttHigh" },
    { "mix", "Mix", 0.0, 1.0, 1.0, "moshOttMix" },
    { "output", "Output", -18.0, 6.0, -1.0, "moshOttOutput" },
    { "inGain", "In Gain", -24.0, 24.0, 0.0, "moshOttInGain" },
    { "upward", "Upward", 0.0, 2.0, 1.0, "moshOttUpward" },
    { "downward", "Downward", 0.0, 1.0, 1.0, "moshOttDownward" },
    { "lowThreshold", "Low Threshold", -24.0, 24.0, 0.0, "moshOttThrLow" },
    { "midThreshold", "Mid Threshold", -24.0, 24.0, 0.0, "moshOttThrMid" },
    { "highThreshold", "High Threshold", -24.0, 24.0, 0.0, "moshOttThrHigh" },
};

/** Writes a copy of a saved edit with its moshOTT plugin element changed. Returns false
    when there is none. (A copy, opened with open_project: `reload` saves the live edit
    over its file first, so an edit rewritten in place would never be read.) */
bool writeEditWithOtt (const File& savedEdit, const File& copy, const std::function<void (juce::XmlElement&)>& change)
{
    auto xml = juce::parseXML (savedEdit);
    if (xml == nullptr)
        return false;
    bool found = false;
    std::function<void (juce::XmlElement&)> walk = [&] (juce::XmlElement& e)
    {
        if (e.getStringAttribute ("type") == "moshOTT")
        {
            change (e);
            found = true;
        }
        for (auto* child : e.getChildIterator())
            walk (*child);
    };
    walk (*xml);
    copy.deleteFile();
    return found && xml->writeTo (copy);
}
} // namespace

void runMoshOttSelfTest (MoshEngine& eng, MoshOps& ops, const VocalPresetSelfTestCallbacks& cb)
{
    auto section = [&cb] (const char* name)                   { cb.section (String (juce::CharPointer_UTF8 (name))); };
    auto check   = [&cb] (bool condition, const String& what) { cb.check (condition, what); };

    section ("MOSH-OTT: thirteen parameters, old state loads with the same first seven");
    check (ok (command (ops, "new_project", object ({ { "name", "mosh-ott-selftest" } }))), "new_project (OTT isolation) ok");

    auto undoSteps = [&] { return eng.edit().getUndoManager().getUndoDescriptions().size(); };
    auto setParam = [&] (const String& trackId, int paramIndex, double value)
    {
        const int index = (int) ottVar (ops, trackId).getProperty ("index", -1);
        return ok (command (ops, "set_plugin_param", object ({ { "trackId", trackId }, { "index", index },
                                                               { "paramIndex", paramIndex }, { "value", value } })));
    };
    auto depthOf = [&] (const String& trackId)
    {
        auto* ott = liveOtt (eng, trackId);
        return ott != nullptr ? (double) ott->getAutomatableParameterByID ("amount")->getCurrentValue() : -1.0;
    };

    check (MoshOTTPlugin::kNumParams == (int) std::size (kWants) && MoshOTTPlugin::kNumParams <= 16,
           "thirteen parameters, inside the snapshot's sixteen");
    check (moshPluginTypeNames().contains (MoshOTTPlugin::xmlTypeName), "moshOTT is registered before a saved project loads");

    const auto tid = dataOf (command (ops, "create_track", object ({ { "name", "OTT" } }))).getProperty ("trackId", var()).toString();
    check (tid.isNotEmpty(), "OTT fixture track created");

    // A NEW insert: one undo step, and it starts at the measured plugin's Depth (100 %).
    {
        const int before = undoSteps();
        const auto loaded = command (ops, "load_builtin", object ({ { "trackId", tid }, { "type", "moshOTT" } }));
        check (ok (loaded) && (int) dataOf (loaded).getProperty ("index", -1) >= 0,
               "load_builtin moshOTT ok" + (ok (loaded) ? String() : " -- " + errorOf (loaded)));
        check (undoSteps() == before + 1, "the insert, Depth included, is one undo step (" + String (undoSteps() - before) + ")");
        auto* ott = liveOtt (eng, tid);
        check (ott != nullptr && std::abs (depthOf (tid) - (double) moshfx::kOttNewInsertDepth) < 1.0e-6 && moshfx::kOttNewInsertDepth == 1.0f,
               "a new insert is at Depth 100 % in the value the DSP reads (" + String (depthOf (tid), 3) + ")");
        check (ott != nullptr && std::abs ((double) ott->state.getProperty ("moshOttAmount", -1.0) - 1.0) < 1.0e-6,
               "...and in its saved state (moshOttAmount = 1)");
        check (std::abs (physical (ottVar (ops, tid).getProperty ("params", var())[0]) - 1.0) < 1.0e-6, "...and in the snapshot");
        check (ok (command (ops, "undo")) && ! ottVar (ops, tid).isObject() && liveOtt (eng, tid) == nullptr, "one undo removes it");
        check (ok (command (ops, "redo")) && liveOtt (eng, tid) != nullptr && std::abs (depthOf (tid) - 1.0) < 1.0e-6,
               "redo brings it back, still at Depth 100 %");
    }

    // The snapshot: thirteen parameters, in order, each with its physical range.
    {
        const auto o = ottVar (ops, tid);
        check (o.getProperty ("name", var()).toString() == "Mosh OTT" && (bool) o.getProperty ("builtin", false)
                   && o.getProperty ("category", var()).toString() == "Mosh FX" && (bool) o.getProperty ("enabled", false),
               "snapshot: Mosh OTT, a built-in in Mosh FX, on");
        const auto params = o.getProperty ("params", var());
        check (params.size() == (int) std::size (kWants), "thirteen parameters in the snapshot (" + String (params.size()) + ")");
        bool namesOk = true, rangesOk = true, defaultsOk = true, idsOk = true;
        String got;
        auto* ott = liveOtt (eng, tid);
        for (int i = 0; i < juce::jmin (params.size(), (int) std::size (kWants)); ++i)
        {
            const auto& p = params[i];
            const auto& w = kWants[i];
            namesOk = namesOk && p.getProperty ("name", var()).toString() == w.name && (int) p.getProperty ("index", -1) == i;
            rangesOk = rangesOk && p.hasProperty ("min") && p.hasProperty ("max")
                       && std::abs ((double) p["min"] - w.lo) < 1.0e-4 && std::abs ((double) p["max"] - w.hi) < 1.0e-3;
            // Depth is the one a new insert moves (checked above); the rest are the defaults.
            defaultsOk = defaultsOk && (i == 0 || std::abs (physical (p) - w.def) < 1.0e-3 * juce::jmax (1.0, w.hi - w.lo));
            idsOk = idsOk && ott != nullptr && ott->getAutomatableParameters()[i]->paramID == w.id;
            got << w.id << "=" << String (physical (p), 3) << " ";
        }
        check (idsOk, "parameter ids in order: amount, time, low, mid, high, mix, output (unchanged), then inGain, upward, downward, "
                      "lowThreshold, midThreshold, highThreshold");
        check (namesOk, "names in order: Depth, Time, Low/Mid/High Gain, Mix, Output, In Gain, Upward, Downward, Low/Mid/High Threshold");
        check (rangesOk, "each publishes its physical range (the first seven as before; in gain -24..24 dB, upward 0..2, downward 0..1, "
                         "thresholds -24..24 dB)");
        check (defaultsOk, "everything but Depth is at its default (" + got.trim() + ")");
        const auto readout = o.getProperty ("moshFx", var());
        check (readout.getProperty ("kind", var()).toString() == "ott"
                   && std::abs ((double) readout.getProperty ("amount", 0.0) - 1.0) < 1.0e-6
                   && std::abs ((double) readout.getProperty ("timeMs", 0.0) - 120.0) < 1.0e-4,
               "moshFx read-out keeps kind, amount and timeMs");
        check (std::abs ((double) readout.getProperty ("depth", 0.0) - 1.0) < 1.0e-6
                   && std::abs ((double) readout.getProperty ("timePct", 0.0) - 100.0) < 1.0e-3
                   && std::abs ((double) readout.getProperty ("upward", 0.0) - 1.0) < 1.0e-6
                   && std::abs ((double) readout.getProperty ("downward", 0.0) - 1.0) < 1.0e-6,
               "...and adds depth 1, timePct 100 (Time 120 ms), upward 1, downward 1");
    }

    // Its 2-sample lookahead is reported (Tracktion compensates it); bypassed, nothing.
    if (auto* ott = liveOtt (eng, tid))
    {
        // Whatever rate the plugin was prepared at (te::Plugin::sampleRate is protected):
        // 2 samples at one of the rates Mosh runs.
        const double seconds = ott->getLatencySeconds();
        bool twoSamples = false;
        for (const double rate : { 44100.0, 48000.0, 88200.0, 96000.0 })
            twoSamples = twoSamples || std::abs (seconds * rate - 2.0) < 1.0e-6;
        check (twoSamples, "reports its 2-sample lookahead (" + String (seconds * 1000.0, 4) + " ms)");
        const int ottIndex = (int) ottVar (ops, tid).getProperty ("index", -1);
        auto bypassed = [&] (bool b)
        {
            return ok (command (ops, "bypass_plugin", object ({ { "trackId", tid }, { "index", ottIndex }, { "bypassed", b } })));
        };
        check (bypassed (true) && ott->getLatencySeconds() == 0.0,
               "bypassed, it reports none (Tracktion does not delay a bypassed built-in)");
        check (bypassed (false) && ott->getLatencySeconds() == seconds, "back on, the lookahead again");

        // The graph reads a plugin's latency when it is built, so a bypass change restarts
        // playback (on a timer, after the toggle) -- but never under a take, whose timing
        // was captured with the old latency: then it waits.
        check (ott->latencyRestartPendingForSelfTest(), "a bypass change leaves a playback restart pending");
        const int restarts = ott->latencyRestartsForSelfTest();
        ott->runLatencyRestartForSelfTest (/*pretendRecording*/ true);
        check (ott->latencyRestartsForSelfTest() == restarts && ott->latencyRestartPendingForSelfTest(),
               "while a take rolls, the restart waits (none run, still pending)");
        ott->runLatencyRestartForSelfTest (false);
        check (ott->latencyRestartsForSelfTest() == restarts + 1 && ! ott->latencyRestartPendingForSelfTest(),
               "after it, one restart, and nothing pending");
        const int undoBefore = undoSteps();
        check (setParam (tid, 8, 0.25) && ! ott->latencyRestartPendingForSelfTest(),
               "a parameter change does not restart playback");
        check (undoSteps() == undoBefore + 1 && ok (command (ops, "undo")), "(and its undo)");

        // Re-enabled after a bypass it starts from silence: the lookahead ring and the band
        // detectors forget what played before the bypass, so its next block is exactly what
        // a freshly prepared Mosh OTT makes of that block.
        const int block = 256;
        auto loud = sine (block * 16, 80.0, 0.9);
        auto after = sine (block * 4, 1000.0, 0.05);
        auto fresh = after, carried = after, carriedLoud = loud;
        drive (*ott, fresh, block);
        ott->baseClassInitialise ({ tracktion::TimePosition(), 48000.0, block });
        processBlocks (*ott, loud, block);
        const bool toggled = bypassed (true) && bypassed (false);
        processBlocks (*ott, after, block);
        ott->baseClassDeinitialise();
        ott->baseClassInitialise ({ tracktion::TimePosition(), 48000.0, block });   // anti-vacuity: no toggle
        processBlocks (*ott, carriedLoud, block);
        processBlocks (*ott, carried, block);
        ott->baseClassDeinitialise();
        const double resetDiff = maxAbsDifference (after, fresh), carriedDiff = maxAbsDifference (carried, fresh);
        check (toggled && resetDiff < 1.0e-6,
               "re-enabled after a bypass, the next block matches a fresh plugin's (max difference " + String (resetDiff, 9) + ")");
        check (carriedDiff > 1.0e-3,
               "...whereas without the bypass the loud audio before still shapes it (" + String (carriedDiff, 6) + "): the check can fail");
        ott->runLatencyRestartForSelfTest (false);   // the toggles' restart, now
    }

    // The master bus gets the same new-insert Depth, in the same one step.
    {
        const int before = undoSteps();
        const auto loaded = command (ops, "load_master_builtin", object ({ { "type", "moshOTT" } }));
        const auto masterOtt = ottIn (ops.snapshot().getProperty ("master", var()).getProperty ("plugins", var()));
        check (ok (loaded) && masterOtt.isObject() && std::abs (physical (masterOtt.getProperty ("params", var())[0]) - 1.0) < 1.0e-6,
               "load_master_builtin moshOTT: on the master at Depth 100 %" + (ok (loaded) ? String() : " -- " + errorOf (loaded)));
        check (undoSteps() == before + 1, "one undo step");
        check (ok (command (ops, "undo")) && ! ottIn (ops.snapshot().getProperty ("master", var()).getProperty ("plugins", var())).isObject(),
               "one undo takes it off the master");
    }

    // A parameter write undoes, in the DSP's value and the read-out.
    {
        const int before = undoSteps();
        check (setParam (tid, 8, 0.75), "set_plugin_param upward to 0.75 (1.5)");
        auto upwardNow = [&] { auto* o = liveOtt (eng, tid); return o != nullptr ? (double) o->getAutomatableParameterByID ("upward")->getCurrentValue() : -1.0; };
        check (std::abs (upwardNow() - 1.5) < 1.0e-4
                   && std::abs ((double) ottVar (ops, tid).getProperty ("moshFx", var()).getProperty ("upward", 0.0) - 1.5) < 1.0e-4,
               "the value the DSP reads is 1.5, and so is the read-out");
        check (undoSteps() == before + 1 && ok (command (ops, "undo")) && std::abs (upwardNow() - 1.0) < 1.0e-4, "one undo puts Upward back to 1");
    }

    // Persist: every parameter off its default, save, reload.
    const double norms[] = { 0.6, 0.25, 0.75, 0.25, 0.625, 0.8, 0.5, 0.625, 0.3, 0.7, 0.25, 0.75, 0.4 };
    {
        bool set = true;
        for (int i = 0; i < (int) std::size (norms); ++i)
            set = setParam (tid, i, norms[i]) && set;
        check (set, "all thirteen parameters moved off their defaults");
        const auto before = juce::JSON::toString (ottVar (ops, tid).getProperty ("params", var()));
        check (ok (command (ops, "save")), "save ok");
        const auto onDisk = eng.editFile().loadFileAsString();
        bool allOnDisk = onDisk.contains ("type=\"moshOTT\"");
        for (const auto& w : kWants)
            allOnDisk = allOnDisk && onDisk.contains (String (w.prop) + "=\"");
        check (allOnDisk, "the saved edit carries the moshOTT plugin and its thirteen properties");
        check (ok (command (ops, "reload")), "reload ok");
        check (liveOtt (eng, tid) != nullptr && juce::JSON::toString (ottVar (ops, tid).getProperty ("params", var())) == before,
               "after reload its thirteen parameters read back exactly as saved");
    }

    // A project saved BEFORE the measured DSP: the plugin's state holds only the seven old
    // properties. They load untouched; the new six come up at their defaults.
    const auto savedEdit = eng.editFile();
    {
        const auto oldEdit = savedEdit.getSiblingFile ("ott-old-seven" + savedEdit.getFileExtension());
        const bool rewritten = writeEditWithOtt (savedEdit, oldEdit, [] (juce::XmlElement& e)
        {
            for (int i = 7; i < (int) std::size (kWants); ++i)
                e.removeAttribute (kWants[i].prop);
        });
        check (rewritten, "a copy of the saved edit written as an old one (the six new properties removed)");
        const auto onDisk = oldEdit.loadFileAsString();
        check (! onDisk.contains ("moshOttInGain") && ! onDisk.contains ("moshOttThrMid") && onDisk.contains ("moshOttAmount=\""),
               "on disk: seven OTT properties, none of the new ones");
        const auto opened = command (ops, "open_project", object ({ { "file", oldEdit.getFullPathName() } }));
        check (ok (opened) && eng.editFile() == oldEdit, "open_project of the old-format edit ok" + (ok (opened) ? String() : " -- " + errorOf (opened)));
        auto* ott = liveOtt (eng, tid);
        check (ott != nullptr, "the old project's Mosh OTT loaded");
        const auto params = ottVar (ops, tid).getProperty ("params", var());
        bool firstSeven = params.size() == (int) std::size (kWants), newSix = firstSeven, liveValues = ott != nullptr;
        String got;
        for (int i = 0; i < juce::jmin (params.size(), (int) std::size (kWants)); ++i)
        {
            const auto& w = kWants[i];
            const double want = i < 7 ? w.lo + norms[i] * (w.hi - w.lo) : w.def;
            const bool same = std::abs (physical (params[i]) - want) < 1.0e-3 * juce::jmax (1.0, w.hi - w.lo);
            (i < 7 ? firstSeven : newSix) = (i < 7 ? firstSeven : newSix) && same;
            liveValues = liveValues && ott != nullptr
                         && std::abs ((double) ott->getAutomatableParameterByID (w.id)->getCurrentValue() - want) < 1.0e-3 * juce::jmax (1.0, w.hi - w.lo);
            got << w.id << "=" << String (physical (params[i]), 3) << " ";
        }
        check (firstSeven, "its first seven are the stored knob positions (Depth 0.6, Time 128.75 ms, ...): " + got.trim());
        check (newSix, "its new six are at their defaults (in gain 0 dB, upward 1, downward 1, thresholds 0 dB)");
        check (liveValues, "and those are the values the DSP reads");
    }

    // A project that held a Mosh OTT nobody had touched: no OTT property at all. It stays
    // at the OLD Depth (0.12), not the new-insert one, and the level rise there is bounded.
    {
        const auto untouchedEdit = savedEdit.getSiblingFile ("ott-old-untouched" + savedEdit.getFileExtension());
        const bool rewritten = writeEditWithOtt (savedEdit, untouchedEdit, [] (juce::XmlElement& e)
        {
            for (const auto& w : kWants)
                e.removeAttribute (w.prop);
        });
        const auto onDisk = untouchedEdit.loadFileAsString();
        check (rewritten && onDisk.contains ("type=\"moshOTT\"") && ! onDisk.contains ("moshOtt"),
               "a copy written as an old edit whose Mosh OTT was never touched (no OTT property stored)");
        const auto opened = command (ops, "open_project", object ({ { "file", untouchedEdit.getFullPathName() } }));
        check (ok (opened) && eng.editFile() == untouchedEdit, "open_project of it ok" + (ok (opened) ? String() : " -- " + errorOf (opened)));
        auto* ott = liveOtt (eng, tid);
        check (ott != nullptr && std::abs (depthOf (tid) - 0.12) < 1.0e-6,
               "it keeps the old default Depth, 12 % (" + String (depthOf (tid), 3) + "): only NEW inserts start at 100 %");
        bool defaults = ott != nullptr;
        if (ott != nullptr)
            for (const auto& w : kWants)
                defaults = defaults && std::abs ((double) ott->getAutomatableParameterByID (w.id)->getCurrentValue() - w.def) < 1.0e-6;
        check (defaults, "every parameter is at the plugin's state-less default (Depth 0.12, Time 120 ms, Output -1 dB, the new six neutral)");

        if (ott != nullptr)
        {
            // What the new DSP does to a steady tone at those old positions (output over input).
            double riseLoud = -100.0, riseQuiet = -100.0, deepest = 100.0;
            for (const double hz : { 60.0, 500.0, 12000.0 })
                for (const double level : { -60.0, -40.0, -20.0, 0.0 })
                {
                    const double g = drivenGainDb (*ott, hz, level);
                    (level >= -40.0 ? riseLoud : riseQuiet) = juce::jmax (level >= -40.0 ? riseLoud : riseQuiet, g);
                    deepest = juce::jmin (deepest, g);
                }
            (void) ops.pluginMeters();
            check (riseLoud < 1.75 && riseLoud > 1.0,
                   "old defaults, tones at -40 dBFS and louder: the level rises by at most " + String (riseLoud, 2) + " dB (bound 1.75)");
            check (riseQuiet < 3.5, "old defaults, a tone at -60 dBFS rises by at most " + String (riseQuiet, 2) + " dB (bound 3.5)");
            check (deepest > -3.5, "old defaults, the deepest cut (a full-scale tone) is " + String (deepest, 2) + " dB (bound -3.5)");
        }
    }

    // ── RENDER ───────────────────────────────────────────────────────────────────────
    section ("MOSH-OTT RENDER: band curves through the engine match the reference");
    {
        // One second each. The reference numbers are tests/fixtures/ott/reference-48k.json's
        // all-band static curves at the measured plugin's defaults (all/defaults/30Hz,
        // /500Hz, /5000Hz: output over input in dB at that input level). Every output
        // here stays far below the +12 dBFS fault guard, where the two can be compared.
        // The high tone is 5 kHz, not the 12 kHz the single-band curves use: the engine's
        // clip playback delivers 12 kHz 0.75 dB low (measured in the dry render), which
        // would move the level the plugin sees off the reference's.
        struct Step { double hz, levelDb, referenceGainDb; };
        const Step steps[] = {
            { 30.0, -50.0, 19.325 }, { 30.0, -30.0, 7.241 }, { 30.0, -10.0, -12.024 },
            { 500.0, -60.0, 20.841 }, { 500.0, -40.0, 11.286 }, { 500.0, -20.0, -1.783 }, { 500.0, -6.0, -14.631 },
            { 5000.0, -50.0, 20.016 }, { 5000.0, -30.0, 6.55 }, { 5000.0, -10.0, -9.503 },
        };
        const double rate = 48000.0;
        const int perStep = (int) rate, n = perStep * (int) std::size (steps);
        juce::AudioBuffer<float> fixture (1, n);
        for (int s = 0; s < (int) std::size (steps); ++s)
            for (int i = 0; i < perStep; ++i)
                fixture.setSample (0, s * perStep + i,
                                   (float) (std::pow (10.0, steps[s].levelDb / 20.0)
                                            * std::sin (juce::MathConstants<double>::twoPi * steps[s].hz * (s * perStep + i) / rate)));
        auto dir = eng.sessionDir().getChildFile ("ott-test");
        dir.createDirectory();
        auto file = dir.getChildFile ("ott-steps.wav");
        file.deleteFile();
        {
            juce::WavAudioFormat format;
            if (auto os = std::unique_ptr<juce::FileOutputStream> (file.createOutputStream()))
            {
                std::unique_ptr<juce::AudioFormatWriter> writer (format.createWriterFor (os.get(), rate, 1u, 24, {}, 0));
                if (writer != nullptr) { os.release(); writer->writeFromAudioSampleBuffer (fixture, 0, n); }
            }
        }
        check (file.existsAsFile(), "OTT fixture written (ten one-second tones: 30 Hz, 500 Hz and 5 kHz at rising levels)");

        const auto rid = dataOf (command (ops, "create_track", object ({ { "name", "OTT Render" } }))).getProperty ("trackId", var()).toString();
        check (ok (command (ops, "import_clip", object ({ { "trackId", rid }, { "file", file.getFullPathName() } }))), "fixture imported");
        check (ok (command (ops, "load_builtin", object ({ { "trackId", rid }, { "type", "moshOTT" } }))), "Mosh OTT loaded on the render track (Depth 100 %)");
        // Output 0 dB, as the reference was measured (the default is -1 dB): (0 + 18) / 24.
        check (setParam (rid, 6, 0.75), "Output 0 dB");
        const int index = (int) ottVar (ops, rid).getProperty ("index", -1);

        int renders = 0;
        struct Stem { std::vector<float> samples; double rate = 0.0; };
        auto render = [&] () -> Stem
        {
            Stem stem;
            auto out = cb.tempPath ("ott-render-" + String (++renders));
            out.deleteRecursively();
            const auto exported = command (ops, "export_stems", object ({ { "dir", out.getFullPathName() } }));
            if (auto* stems = dataOf (exported).getProperty ("stems", var()).getArray())
                for (auto& s : *stems)
                    if (s.getProperty ("trackId", var()).toString() == rid)
                    {
                        juce::AudioFormatManager formats;
                        formats.registerBasicFormats();
                        std::unique_ptr<juce::AudioFormatReader> reader (formats.createReaderFor (File (s.getProperty ("file", var()).toString())));
                        if (reader != nullptr && reader->lengthInSamples > 0)
                        {
                            const int count = (int) reader->lengthInSamples;
                            juce::AudioBuffer<float> buffer ((int) reader->numChannels, count);
                            reader->read (&buffer, 0, count, 0, true, true);
                            stem.rate = reader->sampleRate;
                            stem.samples.assign (buffer.getReadPointer (0), buffer.getReadPointer (0) + count);
                        }
                    }
            out.deleteRecursively();
            return stem;
        };
        auto bypass = [&] (bool bypassed)
        {
            return ok (command (ops, "bypass_plugin", object ({ { "trackId", rid }, { "index", index }, { "bypassed", bypassed } })));
        };

        // The render with OTT bypassed is the input as the engine delivers it.
        check (bypass (true), "OTT bypassed for the reference render");
        const auto dry = render();
        check (dry.rate > 0.0 && dry.samples.size() >= (size_t) (0.99 * dry.rate * (double) std::size (steps)), "dry stem rendered");
        check (bypass (false), "OTT back on");
        const auto wet = render();
        const bool sameShape = wet.rate == dry.rate && wet.samples.size() == dry.samples.size() && dry.rate > 0.0;
        check (sameShape, "processed stem rendered at the dry stem's rate and length");
        if (sameShape)
        {
            double worst = 0.0, peak = 0.0;
            String worstWhere, table;
            for (int s = 0; s < (int) std::size (steps); ++s)
            {
                // The last 0.3 s of the step (a whole number of cycles), in both renders.
                const double hz = steps[s].hz;
                const int window = (int) std::llround (std::floor (0.3 * wet.rate * hz / wet.rate) * wet.rate / hz);
                const int from = (int) ((s + 1) * wet.rate) - window - (int) (0.01 * wet.rate);
                if (from < 0 || (size_t) (from + window) > wet.samples.size())
                    continue;
                const double in = componentAmp (dry.samples.data(), from, window, hz, wet.rate),
                             out = componentAmp (wet.samples.data(), from, window, hz, wet.rate);
                const double gain = toDb (out / juce::jmax (in, 1.0e-12));
                check (std::abs (toDb (in) - steps[s].levelDb) < 0.2,
                       String (hz, 0) + " Hz step arrives at its level in the dry render (" + String (toDb (in), 2) + " dBFS)");
                table << String (hz, 0) << " Hz " << String (steps[s].levelDb, 0) << " dBFS: " << String (gain, 2) << " (reference "
                      << String (steps[s].referenceGainDb, 2) << "); ";
                if (std::abs (gain - steps[s].referenceGainDb) > worst)
                {
                    worst = std::abs (gain - steps[s].referenceGainDb);
                    worstWhere = String (hz, 0) + " Hz at " + String (steps[s].levelDb, 0) + " dBFS";
                }
            }
            for (auto v : wet.samples)
                peak = juce::jmax (peak, (double) std::abs (v));
            check (worst < 0.5, "every step's gain is within 0.5 dB of the reference curve (worst " + String (worst, 3) + " dB, " + worstWhere
                                    + "). " + table.trim());
            check (peak < (double) moshfx::kOttSanityClamp * 0.5,
                   "the render's peak, " + String (toDb (peak), 1) + " dBFS, is far under the +12 dBFS fault guard (so nothing here was held)");
        }

        // Automation reaches the DSP in a render (the twin of MOSH-GATE's Range check).
        // Output is the last gain in the plugin, so against the render above (Output's
        // knob at 0 dB) the difference IS the Output the audio thread read. A curve takes
        // it from -18 dB at 2 s to +6 dB at 8 s. A read of the knob's stored value would
        // render 0 dB of difference throughout.
        auto point = [&] (double time, double value)
        {
            return ok (command (ops, "add_automation_point", object ({ { "trackId", rid }, { "pluginIndex", index }, { "paramIndex", 6 },
                                                                        { "time", time }, { "value", value } })));
        };
        check (point (2.0, 0.0) && point (8.0, 1.0), "two automation points on Output: -18 dB at 2 s, +6 dB at 8 s");
        const auto automated = render();
        if (sameShape && automated.rate == wet.rate && automated.samples.size() == wet.samples.size())
        {
            // The last 0.3 s of a step, automated over un-automated, in dB.
            auto outputAt = [&] (int s)
            {
                const double hz = steps[s].hz;
                const int window = (int) std::llround (std::floor (0.3 * hz) * wet.rate / hz);
                const int from = (int) ((s + 1) * wet.rate) - window - (int) (0.01 * wet.rate);
                return toDb (componentAmp (automated.samples.data(), from, window, hz, wet.rate)
                             / juce::jmax (componentAmp (wet.samples.data(), from, window, hz, wet.rate), 1.0e-12));
            };
            // Step 1 ends before the first point, step 8 starts at the last, and step 4's
            // window is centred 4.84 s in: -18 + 24 * (4.84 - 2) / 6 = -6.64 dB.
            const double early = outputAt (1), middle = outputAt (4), late = outputAt (8);
            check (std::abs (early + 18.0) < 0.3, "before the first point the render is at the curve's -18 dB, not the knob's 0 (" + String (early, 2) + " dB)");
            check (std::abs (middle + 6.64) < 1.0, "along the curve the render follows it: about -6.6 dB at 4.84 s (" + String (middle, 2) + " dB)");
            check (std::abs (late - 6.0) < 0.3, "after the last point the render is at +6 dB (" + String (late, 2) + " dB)");
        }
        else
            check (false, "automated-Output stem rendered at the un-automated stem's rate and length");
        file.deleteFile();
    }

    // Friends round 2: the lookahead is real latency, so it must be compensated. A take is a
    // clip like any other once recorded; here the same short noise burst sits on two tracks,
    // one plain and one through Mosh OTT (Depth 0: the crossover and the lookahead, no
    // dynamics), and the two stems must line up. The crossover's own phase moves the burst a
    // little (its all-pass sum is not a pure delay); that is measured by running the plain stem
    // through moshfx::OTTCore directly (minus its 2 samples), so the only thing left to
    // differ is whether Tracktion compensated the 2 samples. Uncompensated, the OTT stem
    // would sit 2 samples late. (A recorded take, through a loopback device, is
    // --latency-calibration-smoke with MOSH_LAT_MOSH_OTT=1: the click track through Mosh
    // OTT, the take compared with a plain one. Hearing it is docs/VERIFICATION.md FX-ott.)
    section ("MOSH-OTT LATENCY: a clip through Mosh OTT lands on the plain track's sample");
    {
        const double fileRate = 48000.0;
        const int n = (int) fileRate;
        juce::AudioBuffer<float> burst (1, n);
        burst.clear();
        // Noise, so the cross-correlation has one peak (a tone's repeats every cycle).
        const int at = 24007, length = 48;
        juce::Random noise (0x5eed);
        for (int i = 0; i < length; ++i)
        {
            const double w = 0.5 - 0.5 * std::cos (juce::MathConstants<double>::twoPi * i / (length - 1));
            burst.setSample (0, at + i, (float) (0.5 * w * (2.0 * noise.nextDouble() - 1.0)));
        }
        auto dir = eng.sessionDir().getChildFile ("ott-test");
        dir.createDirectory();
        auto file = dir.getChildFile ("ott-burst.wav");
        file.deleteFile();
        {
            juce::WavAudioFormat format;
            if (auto os = std::unique_ptr<juce::FileOutputStream> (file.createOutputStream()))
            {
                std::unique_ptr<juce::AudioFormatWriter> writer (format.createWriterFor (os.get(), fileRate, 1u, 24, {}, 0));
                if (writer != nullptr) { os.release(); writer->writeFromAudioSampleBuffer (burst, 0, n); }
            }
        }
        const auto plainId = dataOf (command (ops, "create_track", object ({ { "name", "OTT Latency Plain" } }))).getProperty ("trackId", var()).toString();
        const auto ottId = dataOf (command (ops, "create_track", object ({ { "name", "OTT Latency Through" } }))).getProperty ("trackId", var()).toString();
        check (ok (command (ops, "import_clip", object ({ { "trackId", plainId }, { "file", file.getFullPathName() } })))
                   && ok (command (ops, "import_clip", object ({ { "trackId", ottId }, { "file", file.getFullPathName() } }))),
               "the burst on a plain track and on a track for Mosh OTT");
        check (ok (command (ops, "load_builtin", object ({ { "trackId", ottId }, { "type", "moshOTT" } }))) && setParam (ottId, 0, 0.0),
               "Mosh OTT on the second track at Depth 0");

        std::map<String, std::vector<float>> stems;
        double stemRate = 0.0;
        {
            auto out = cb.tempPath ("ott-latency");
            out.deleteRecursively();
            const auto exported = command (ops, "export_stems", object ({ { "dir", out.getFullPathName() } }));
            if (auto* list = dataOf (exported).getProperty ("stems", var()).getArray())
                for (auto& s : *list)
                {
                    const auto id = s.getProperty ("trackId", var()).toString();
                    if (id != plainId && id != ottId) continue;
                    juce::AudioFormatManager formats;
                    formats.registerBasicFormats();
                    std::unique_ptr<juce::AudioFormatReader> reader (formats.createReaderFor (File (s.getProperty ("file", var()).toString())));
                    if (reader == nullptr || reader->lengthInSamples <= 0) continue;
                    juce::AudioBuffer<float> buffer ((int) reader->numChannels, (int) reader->lengthInSamples);
                    reader->read (&buffer, 0, (int) reader->lengthInSamples, 0, true, true);
                    stemRate = reader->sampleRate;
                    stems[id].assign (buffer.getReadPointer (0), buffer.getReadPointer (0) + buffer.getNumSamples());
                }
            out.deleteRecursively();
        }
        const auto& plain = stems[plainId];
        const auto& through = stems[ottId];
        check (! plain.empty() && plain.size() == through.size() && stemRate > 0.0, "both stems rendered, the same length");
        if (! plain.empty() && plain.size() == through.size())
        {
            // Lag of b behind a, to a fraction of a sample (parabola through the peak).
            auto lagOf = [] (const std::vector<float>& a, const std::vector<float>& b)
            {
                const int maxLag = 12;
                std::vector<double> r;
                for (int lag = -maxLag; lag <= maxLag; ++lag)
                {
                    double sum = 0.0;
                    for (int i = maxLag; i + maxLag < (int) a.size(); ++i)
                        sum += (double) b[(size_t) i] * (double) a[(size_t) (i - lag)];
                    r.push_back (sum);
                }
                int best = 1;
                for (int k = 1; k + 1 < (int) r.size(); ++k)
                    if (r[(size_t) k] > r[(size_t) best]) best = k;
                const double y0 = r[(size_t) best - 1], y1 = r[(size_t) best], y2 = r[(size_t) best + 1];
                const double den = y0 - 2.0 * y1 + y2;
                return (double) (best - maxLag) + (std::abs (den) > 1.0e-30 ? 0.5 * (y0 - y2) / den : 0.0);
            };
            // What the crossover alone does to this burst at the stem's rate.
            moshfx::OTTCore core;
            core.prepare (stemRate);
            moshfx::OTTSettings settings;
            settings.amount = 0.0f;
            std::vector<float> l (plain), r (plain);
            float* channels[2] = { l.data(), r.data() };
            core.processBlock (channels, 2, (int) l.size(), settings);
            const double crossoverLag = lagOf (plain, l) - (double) moshfx::OTTCore::latencySamples();
            const double rendered = lagOf (plain, through);
            check (std::abs (rendered - crossoverLag) < 0.25,
                   "the OTT stem lines up with the plain one: " + String (rendered, 3) + " samples behind, the crossover's own "
                       + String (crossoverLag, 3) + " (uncompensated it would be " + String (crossoverLag + 2.0, 3) + ")");
        }
        file.deleteFile();
    }
}
}
