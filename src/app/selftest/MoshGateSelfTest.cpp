// Mosh Gate against the live engine. A headless run has no audio thread, so the plugin is
// driven block by block the way the playback graph's PluginNode drives it (as
// PluginPanelsSelfTest does), and the render section goes through export_stems.
#include "MoshGateSelfTest.h"
#include "engine/MoshEngine.h"
#include "moshops/MoshOps.h"
#include "moshops/TrackPreset.h"
#include "plugins/MoshPluginTypes.h"
#include "plugins/moshfx/MoshFxPlugins.h"

#include <cmath>
#include <functional>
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

/** The track's one moshGate entry in the snapshot, or void. */
var gateVar (MoshOps& ops, const String& trackId)
{
    const auto plugins = trackVar (ops, trackId).getProperty ("plugins", var());
    for (int i = 0; i < plugins.size(); ++i)
        if (plugins[i].getProperty ("type", var()).toString() == "moshGate")
            return plugins[i];
    return {};
}

MoshGatePlugin* liveGate (MoshEngine& eng, const String& trackId)
{
    for (auto* t : te::getAudioTracks (eng.edit()))
        if (t != nullptr && t->itemID.toString() == trackId)
            for (auto* p : t->pluginList.getPlugins())
                if (auto* gate = dynamic_cast<MoshGatePlugin*> (p))
                    return gate;
    return nullptr;
}

double physical (const var& param)
{
    const double lo = (double) param.getProperty ("min", 0.0), hi = (double) param.getProperty ("max", 0.0);
    return lo + (double) param.getProperty ("value", 0.0) * (hi - lo);
}

double toDb (double linear) { return 20.0 * std::log10 (juce::jmax (linear, 1.0e-12)); }

float sine (double hz, int i, double amplitude)
{
    return (float) (amplitude * std::sin (juce::MathConstants<double>::twoPi * hz * i / 48000.0));
}

// The playback graph's PluginNode, by hand: initialise, one render context per block,
// deinitialise.
void drive (te::Plugin& plugin, juce::AudioBuffer<float>& io, int block)
{
    const double rate = 48000.0;
    plugin.baseClassInitialise ({ tracktion::TimePosition(), rate, block });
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
    plugin.baseClassDeinitialise();
}

var meterFor (const var& payload, const String& trackId, int index)
{
    const auto entries = payload.getProperty ("plugins", var());
    for (int i = 0; i < entries.size(); ++i)
        if (entries[i].getProperty ("trackId", var()).toString() == trackId
            && (int) entries[i].getProperty ("index", -1) == index)
            return entries[i];
    return {};
}

struct Stem
{
    std::vector<float> samples;   // the channels averaged
    double rate = 0.0;

    /** RMS over [from, to) seconds, in dBFS. */
    double rmsDb (double from, double to) const
    {
        const auto a = (size_t) (from * rate), b = juce::jmin (samples.size(), (size_t) (to * rate));
        if (rate <= 0.0 || b <= a) return -200.0;
        double sum = 0.0;
        for (size_t i = a; i < b; ++i) sum += (double) samples[i] * samples[i];
        return 10.0 * std::log10 (juce::jmax (sum / (double) (b - a), 1.0e-20));
    }
};
} // namespace

void runMoshGateSelfTest (MoshEngine& eng, MoshOps& ops, const VocalPresetSelfTestCallbacks& cb)
{
    auto section = [&cb] (const char* name)                   { cb.section (String (juce::CharPointer_UTF8 (name))); };
    auto check   = [&cb] (bool condition, const String& what) { cb.check (condition, what); };

    section ("MOSH-GATE: insert, persist, undo, zero latency");
    check (ok (command (ops, "new_project", object ({ { "name", "mosh-gate-selftest" } }))), "new_project (gate isolation) ok");

    auto setParam = [&] (const String& trackId, int paramIndex, double value)
    {
        const int index = (int) gateVar (ops, trackId).getProperty ("index", -1);
        return ok (command (ops, "set_plugin_param", object ({ { "trackId", trackId }, { "index", index },
                                                               { "paramIndex", paramIndex }, { "value", value } })));
    };
    auto undoSteps = [&] { return eng.edit().getUndoManager().getUndoDescriptions().size(); };

    // The catalog, and the list of types a saved project may hold.
    {
        bool listed = false;
        const auto builtins = dataOf (command (ops, "list_builtins")).getProperty ("plugins", var());
        for (int i = 0; i < builtins.size(); ++i)
            if (builtins[i].getProperty ("type", var()).toString() == "moshGate")
                listed = builtins[i].getProperty ("name", var()).toString() == "Mosh Gate"
                         && builtins[i].getProperty ("category", var()).toString() == "Dynamics"
                         && ! (bool) builtins[i].getProperty ("isInstrument", true);
        check (listed, "list_builtins has Mosh Gate (type moshGate, Dynamics, an effect)");
        check (moshPluginTypeNames().contains (MoshGatePlugin::xmlTypeName),
               "moshGate is registered before a saved project loads (registerMoshPluginTypes)");
    }

    const auto tid = dataOf (command (ops, "create_track", object ({ { "name", "Gate" } }))).getProperty ("trackId", var()).toString();
    check (tid.isNotEmpty(), "gate fixture track created");

    // Insert: one undo step, and one undo takes it out again.
    {
        const int before = undoSteps();
        const auto loaded = command (ops, "load_builtin", object ({ { "trackId", tid }, { "type", "moshGate" } }));
        check (ok (loaded) && (int) dataOf (loaded).getProperty ("index", -1) >= 0,
               "load_builtin moshGate ok" + (ok (loaded) ? String() : " -- " + errorOf (loaded)));
        check (undoSteps() == before + 1, "the insert is one undo step (" + String (undoSteps() - before) + ")");
        check (gateVar (ops, tid).isObject() && liveGate (eng, tid) != nullptr, "the gate is on the track, as a MoshGatePlugin");
        check (ok (command (ops, "undo")) && ! gateVar (ops, tid).isObject() && liveGate (eng, tid) == nullptr,
               "one undo removes it");
        check (ok (command (ops, "redo")) && gateVar (ops, tid).isObject() && liveGate (eng, tid) != nullptr,
               "redo brings it back");
    }

    // The snapshot: five parameters, in order, each with its physical range and default.
    {
        const auto g = gateVar (ops, tid);
        check (g.getProperty ("name", var()).toString() == "Mosh Gate" && (bool) g.getProperty ("builtin", false)
                   && ! (bool) g.getProperty ("external", true) && g.getProperty ("category", var()).toString() == "Dynamics"
                   && (bool) g.getProperty ("enabled", false) && g.getProperty ("itemId", var()).toString().isNotEmpty(),
               "snapshot: Mosh Gate, a built-in in Dynamics, on, with an itemId");
        struct Want { const char* name; double lo, hi, def; };
        const Want wants[] = { { "Threshold", -80.0, 0.0, -45.0 }, { "Attack", 0.1, 100.0, 1.0 }, { "Hold", 0.0, 1000.0, 80.0 },
                               { "Release", 5.0, 2000.0, 150.0 }, { "Range", -80.0, 0.0, -80.0 } };
        const auto params = g.getProperty ("params", var());
        check (params.size() == MoshGatePlugin::kNumParams && params.size() == (int) std::size (wants),
               "five parameters (" + String (params.size()) + ")");
        bool namesOk = true, rangesOk = true, defaultsOk = true;
        String got;
        for (int i = 0; i < juce::jmin (params.size(), (int) std::size (wants)); ++i)
        {
            const auto& p = params[i];
            namesOk = namesOk && p.getProperty ("name", var()).toString() == wants[i].name && (int) p.getProperty ("index", -1) == i;
            rangesOk = rangesOk && p.hasProperty ("min") && p.hasProperty ("max")
                       && std::abs ((double) p["min"] - wants[i].lo) < 1.0e-4 && std::abs ((double) p["max"] - wants[i].hi) < 1.0e-3;
            defaultsOk = defaultsOk && std::abs (physical (p) - wants[i].def) < 1.0e-3 * juce::jmax (1.0, std::abs (wants[i].hi - wants[i].lo));
            got << p.getProperty ("name", var()).toString() << "=" << String (physical (p), 3) << " ";
        }
        check (namesOk, "in the order Threshold, Attack, Hold, Release, Range");
        check (rangesOk, "each publishes its physical range (threshold -80..0 dB, attack 0.1..100 ms, hold 0..1000 ms, release 5..2000 ms, range -80..0 dB)");
        check (defaultsOk, "at the defaults -45 dB, 1 ms, 80 ms, 150 ms, -80 dB (" + got.trim() + ")");
        const auto readout = g.getProperty ("moshFx", var());
        check (readout.getProperty ("kind", var()).toString() == "gate"
                   && std::abs ((double) readout.getProperty ("thresholdDb", 0.0) + 45.0) < 1.0e-4
                   && std::abs ((double) readout.getProperty ("rangeDb", 0.0) + 80.0) < 1.0e-4,
               "moshFx read-out: kind gate, thresholdDb -45, rangeDb -80");
        check (! g.hasProperty ("state"), "no state object (every setting is a parameter)");
    }

    // Zero latency: nothing to compensate, so it can sit on a live-monitored voice.
    if (auto* gate = liveGate (eng, tid))
        check (gate->getLatencySeconds() == 0.0, "reports zero latency (" + String (gate->getLatencySeconds(), 6) + " s)");

    // A parameter write: lands in the DSP's value and the read-out, and one undo reverts both.
    {
        auto thresholdNow = [&] { auto* g = liveGate (eng, tid); return g != nullptr ? (double) g->getAutomatableParameterByID ("threshold")->getCurrentValue() : 1.0e9; };
        const int before = undoSteps();
        check (setParam (tid, 0, 0.75), "set_plugin_param threshold to 0.75 (-20 dB)");
        check (std::abs (thresholdNow() + 20.0) < 1.0e-3 && std::abs ((double) gateVar (ops, tid).getProperty ("moshFx", var()).getProperty ("thresholdDb", 0.0) + 20.0) < 1.0e-3,
               "the parameter the DSP reads is -20 dB, and so is the read-out (" + String (thresholdNow(), 3) + ")");
        check (undoSteps() == before + 1, "one undo step");
        check (ok (command (ops, "undo")) && std::abs (thresholdNow() + 45.0) < 1.0e-3
                   && std::abs (physical (gateVar (ops, tid).getProperty ("params", var())[0]) + 45.0) < 1.0e-3,
               "undo puts the threshold back to -45 dB, in the DSP's value and in the snapshot (" + String (thresholdNow(), 3) + ")");
    }

    // Persist: off-default values on all five, save, reload, and the rebuilt plugin holds them.
    {
        const double norms[] = { 0.75, 0.25, 0.4, 0.1, 0.5 };
        bool set = true;
        for (int i = 0; i < 5; ++i)
            set = setParam (tid, i, norms[i]) && set;
        check (set, "all five parameters moved off their defaults");
        const auto before = juce::JSON::toString (gateVar (ops, tid).getProperty ("params", var()));
        check (ok (command (ops, "save")), "save ok");
        const auto onDisk = eng.editFile().loadFileAsString();
        bool allOnDisk = onDisk.contains ("type=\"moshGate\"");
        for (auto* prop : { "moshGateThreshold", "moshGateAttack", "moshGateHold", "moshGateRelease", "moshGateRange" })
            allOnDisk = allOnDisk && onDisk.contains (String (prop) + "=\"");
        check (allOnDisk, "the saved edit carries the moshGate plugin and its five properties");
        check (ok (command (ops, "reload")), "reload ok");
        auto* rebuilt = liveGate (eng, tid);
        check (rebuilt != nullptr, "after reload the track still holds a MoshGatePlugin (the type was not dropped)");
        check (juce::JSON::toString (gateVar (ops, tid).getProperty ("params", var())) == before,
               "its five parameters read back exactly as saved");
        if (rebuilt != nullptr)
        {
            const double wantPhys[] = { -20.0, 0.1 + 0.25 * 99.9, 400.0, 5.0 + 0.1 * 1995.0, -40.0 };
            const char* ids[] = { "threshold", "attack", "hold", "release", "range" };
            bool live = true;
            for (int i = 0; i < 5; ++i)
            {
                auto p = rebuilt->getAutomatableParameterByID (ids[i]);
                live = live && p != nullptr && std::abs ((double) p->getCurrentValue() - wantPhys[i]) < 1.0e-2;
            }
            check (live, "and the values the DSP reads are the saved ones (threshold -20 dB, attack 25.1 ms, hold 400 ms, release 204.5 ms, range -40 dB)");
            check (rebuilt->getLatencySeconds() == 0.0, "still zero latency");
        }
    }

    // The live meter and the stereo link, driven block by block. Threshold -20 dB, range
    // -40 dB from the step above; attack and release back to short values first.
    {
        check (setParam (tid, 1, 0.9 / 99.9) && setParam (tid, 2, 0.0) && setParam (tid, 3, 0.0), "attack 1 ms, hold 0, release 5 ms");
        auto* gate = liveGate (eng, tid);
        const int index = (int) gateVar (ops, tid).getProperty ("index", -1);
        (void) ops.pluginMeters();    // the first call after a load reports nothing, by design
        (void) ops.pluginMeters();
        if (gate != nullptr)
        {
            // Quiet (-46 dBFS peak, under the -20 dB threshold) on both channels.
            juce::AudioBuffer<float> quiet (2, 24000);
            for (int ch = 0; ch < 2; ++ch)
                for (int i = 0; i < quiet.getNumSamples(); ++i)
                    quiet.setSample (ch, i, sine (1000.0, i, 0.005));
            drive (*gate, quiet, 256);
            const auto closed = meterFor (ops.pluginMeters(), tid, index);
            check (closed.isObject() && closed.getProperty ("type", var()).toString() == "moshGate"
                       && closed.getProperty ("open", var()).isBool() && ! (bool) closed.getProperty ("open", true),
                   "a quiet signal: the meter is there and says closed");
            check (std::abs ((double) closed.getProperty ("gainDb", 0.0) + 40.0) < 0.01
                       && std::abs ((double) closed.getProperty ("levelDb", 0.0) - toDb (0.005)) < 0.1,
                   "...gain " + closed.getProperty ("gainDb", var()).toString() + " dB is the Range (-40), level "
                       + closed.getProperty ("levelDb", var()).toString() + " dBFS is the INPUT peak (-46.0)");
            check (std::abs (toDb (quiet.getMagnitude (12000, 12000)) - (toDb (0.005) - 40.0)) < 0.05,
                   "...and the audio is 40 dB down (" + String (toDb (quiet.getMagnitude (12000, 12000)), 2) + " dBFS)");
            check (! meterFor (ops.pluginMeters(), tid, index).isObject(), "asked again with no new audio, the meter is gone (never stale)");

            // Loud on the LEFT only; the right stays quiet. One gain for both.
            juce::AudioBuffer<float> split (2, 24000), dry (2, 24000);
            for (int i = 0; i < split.getNumSamples(); ++i)
            {
                split.setSample (0, i, sine (1000.0, i, 0.5));
                split.setSample (1, i, sine (700.0, i, 0.005));
            }
            dry.makeCopyOf (split);
            drive (*gate, split, 256);
            const auto opened = meterFor (ops.pluginMeters(), tid, index);
            check (opened.isObject() && (bool) opened.getProperty ("open", false)
                       && std::abs ((double) opened.getProperty ("gainDb", -1.0)) < 1.0e-6
                       && std::abs ((double) opened.getProperty ("levelDb", 0.0) - toDb (0.5)) < 0.1,
                   "a loud left channel: open, gain 0 dB, level " + opened.getProperty ("levelDb", var()).toString() + " dBFS (the louder channel)");
            bool rightUntouched = true, leftUntouched = true;
            for (int i = 4800; i < split.getNumSamples(); ++i)
            {
                leftUntouched = leftUntouched && split.getSample (0, i) == dry.getSample (0, i);
                rightUntouched = rightUntouched && split.getSample (1, i) == dry.getSample (1, i);
            }
            check (leftUntouched, "open, the left channel is its input sample for sample");
            check (rightUntouched, "...and so is the quiet right channel: the channels share one gain (stereo-linked)");

            // Bypassed: untouched, and not on the meter rail.
            check (ok (command (ops, "bypass_plugin", object ({ { "trackId", tid }, { "index", index }, { "bypassed", true } }))), "bypass the gate");
            juce::AudioBuffer<float> through (2, 4800), throughDry (2, 4800);
            for (int ch = 0; ch < 2; ++ch)
                for (int i = 0; i < through.getNumSamples(); ++i)
                    through.setSample (ch, i, sine (1000.0, i, 0.005));
            throughDry.makeCopyOf (through);
            drive (*gate, through, 256);
            bool same = true;
            for (int ch = 0; ch < 2; ++ch)
                for (int i = 0; i < through.getNumSamples(); ++i)
                    same = same && through.getSample (ch, i) == throughDry.getSample (ch, i);
            check (same, "a bypassed gate passes a quiet signal untouched");
            check (! meterFor (ops.pluginMeters(), tid, index).isObject(), "a bypassed gate reports no meter");
            check (ok (command (ops, "undo")) && (bool) gateVar (ops, tid).getProperty ("enabled", false), "undo the bypass");
        }
    }

    // Remove and undo.
    {
        const int index = (int) gateVar (ops, tid).getProperty ("index", -1);
        check (ok (command (ops, "remove_plugin", object ({ { "trackId", tid }, { "index", index } }))) && ! gateVar (ops, tid).isObject(),
               "remove_plugin takes the gate off");
        check (ok (command (ops, "undo")) && liveGate (eng, tid) != nullptr
                   && std::abs ((double) liveGate (eng, tid)->getAutomatableParameterByID ("range")->getCurrentValue() + 40.0) < 1.0e-2,
               "undo restores it with its values (range -40 dB)");
    }

    // The preset table's row is this plugin (the generic guard is VOCAL-PRESET TABLE).
    {
        const auto* row = trackpreset::findProcessor ("moshGate");
        auto* gate = liveGate (eng, tid);
        bool matches = row != nullptr && gate != nullptr && row->numParams == gate->getAutomatableParameters().size();
        if (matches)
            for (int i = 0; i < row->numParams; ++i)
            {
                auto p = gate->getAutomatableParameters()[i];
                matches = matches && p->paramID == row->params[i].id
                          && p->getValueRange().getStart() == row->params[i].nativeMin
                          && p->getValueRange().getEnd() == row->params[i].nativeMax
                          && gate->state.hasProperty (row->params[i].stateProp);
            }
        check (matches, "the preset table's moshGate row names this plugin's five parameters, ranges and state properties, in order");
    }

    // ── RENDER ───────────────────────────────────────────────────────────────────────
    section ("MOSH-GATE RENDER: closed below threshold, open above, floor honoured");
    {
        // 3 s at 48 kHz: 1 kHz at -50 dBFS, then -12 dBFS from 1.0 s to 2.0 s, then -50 again.
        const double rate = 48000.0;
        const int n = (int) (3.0 * rate);
        juce::AudioBuffer<float> fixture (1, n);
        for (int i = 0; i < n; ++i)
        {
            const double t = i / rate;
            fixture.setSample (0, i, sine (1000.0, i, t >= 1.0 && t < 2.0 ? std::pow (10.0, -12.0 / 20.0) : std::pow (10.0, -50.0 / 20.0)));
        }
        auto dir = eng.sessionDir().getChildFile ("gate-test");
        dir.createDirectory();
        auto file = dir.getChildFile ("gate-steps.wav");
        file.deleteFile();
        {
            juce::WavAudioFormat format;
            if (auto os = std::unique_ptr<juce::FileOutputStream> (file.createOutputStream()))
            {
                std::unique_ptr<juce::AudioFormatWriter> writer (format.createWriterFor (os.get(), rate, 1u, 24, {}, 0));
                if (writer != nullptr) { os.release(); writer->writeFromAudioSampleBuffer (fixture, 0, n); }
            }
        }
        check (file.existsAsFile(), "gate fixture written (quiet, loud, quiet)");

        const auto rid = dataOf (command (ops, "create_track", object ({ { "name", "Gate Render" } }))).getProperty ("trackId", var()).toString();
        check (ok (command (ops, "import_clip", object ({ { "trackId", rid }, { "file", file.getFullPathName() } }))), "fixture imported");
        check (ok (command (ops, "load_builtin", object ({ { "trackId", rid }, { "type", "moshGate" } }))), "gate loaded on the render track");
        // Threshold -30 dB (between the two levels); attack 1 ms, hold 80 ms, release 150 ms.
        check (setParam (rid, 0, 50.0 / 80.0), "threshold -30 dB");
        const int index = (int) gateVar (ops, rid).getProperty ("index", -1);

        int renders = 0;
        auto render = [&] () -> Stem
        {
            Stem stem;
            auto out = cb.tempPath ("gate-render-" + String (++renders));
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
                            stem.samples.resize ((size_t) count);
                            for (int i = 0; i < count; ++i)
                            {
                                float sum = 0.0f;
                                for (int ch = 0; ch < buffer.getNumChannels(); ++ch)
                                    sum += buffer.getSample (ch, i);
                                stem.samples[(size_t) i] = sum / (float) buffer.getNumChannels();
                            }
                        }
                    }
            out.deleteRecursively();
            return stem;
        };
        auto bypass = [&] (bool bypassed)
        {
            return ok (command (ops, "bypass_plugin", object ({ { "trackId", rid }, { "index", index }, { "bypassed", bypassed } })));
        };

        // The ungated render is the reference: everything below is a difference from it.
        check (bypass (true), "gate bypassed for the reference render");
        const auto reference = render();
        check (reference.rate > 0.0 && reference.samples.size() >= (size_t) (2.9 * reference.rate), "reference stem rendered");
        const double refQuiet = reference.rmsDb (0.3, 0.9), refLoud = reference.rmsDb (1.2, 1.9);
        check (std::abs ((refLoud - refQuiet) - 38.0) < 0.5,
               "the reference holds the two levels 38 dB apart (" + String (refQuiet, 1) + " and " + String (refLoud, 1) + " dBFS)");
        check (bypass (false), "gate back on");

        // Range -80 dB (the default): the quiet parts all but vanish, the loud part is untouched.
        const auto gated = render();
        const bool sameShape = gated.rate == reference.rate && gated.samples.size() == reference.samples.size();
        check (sameShape, "gated stem rendered at the reference's rate and length");
        if (sameShape)
        {
            const double before = gated.rmsDb (0.3, 0.9) - refQuiet, during = gated.rmsDb (1.2, 1.9) - refLoud,
                         after = gated.rmsDb (2.5, 2.95) - refQuiet;
            check (before < -70.0, "under the threshold before the loud part: closed, " + String (before, 1) + " dB (Range -80)");
            check (std::abs (during) < 0.01, "over the threshold: open, " + String (during, 3) + " dB");
            check (after < -70.0, "under it again, after hold and release: closed, " + String (after, 1) + " dB");
            // Open and NOT delayed: the loud part is the ungated render, sample for sample.
            double worst = 0.0;
            for (size_t i = (size_t) (1.1 * gated.rate); i < (size_t) (1.95 * gated.rate); ++i)
                worst = juce::jmax (worst, (double) std::abs (gated.samples[i] - reference.samples[i]));
            check (worst < 1.0e-6, "the open part equals the ungated render sample for sample (worst difference " + String (worst, 9)
                                       + "): no latency in the render");
            // Hold: 80 ms + the 20 ms window after the loud part ends, the gate is still open.
            double holdWorst = 0.0;
            for (size_t i = (size_t) (2.0 * gated.rate) + 48; i < (size_t) (2.09 * gated.rate); ++i)
                holdWorst = juce::jmax (holdWorst, (double) std::abs (gated.samples[i] - reference.samples[i]));
            check (holdWorst < 1.0e-6, "for 90 ms after the level falls the gate is still fully open (hold; worst difference "
                                           + String (holdWorst, 9) + ")");
        }

        // Range -20 dB: the floor is 20 dB down, not 80.
        check (setParam (rid, 4, 0.75), "range -20 dB");
        const auto floored = render();
        if (floored.rate == reference.rate && floored.samples.size() == reference.samples.size())
        {
            const double before = floored.rmsDb (0.3, 0.9) - refQuiet, during = floored.rmsDb (1.2, 1.9) - refLoud,
                         after = floored.rmsDb (2.5, 2.95) - refQuiet;
            check (std::abs (before + 20.0) < 0.1 && std::abs (after + 20.0) < 0.1,
                   "with Range -20 dB the closed parts are 20 dB down (" + String (before, 2) + " and " + String (after, 2) + " dB)");
            check (std::abs (during) < 0.01, "...and the loud part is still untouched (" + String (during, 3) + " dB)");
        }
        else
            check (false, "Range -20 dB stem rendered at the reference's rate and length");

        // Threshold above everything: the loud part is closed too. Same floor.
        check (setParam (rid, 0, 1.0), "threshold 0 dB (above the loud part)");
        const auto shut = render();
        if (shut.rate == reference.rate && shut.samples.size() == reference.samples.size())
        {
            const double during = shut.rmsDb (1.2, 1.9) - refLoud;
            check (std::abs (during + 20.0) < 0.1, "a threshold above the loud part keeps it closed too (" + String (during, 2) + " dB)");
        }
        else
            check (false, "threshold 0 dB stem rendered at the reference's rate and length");

        // Automation reaches the DSP in a render. The gate is still shut (threshold 0 dB),
        // so its gain IS the Range. Range's knob stands at -20 dB; a curve takes it from
        // -80 dB at 0.5 s to 0 dB at 2.5 s. The audio thread reads the parameter the curve
        // drives; a read of the knob's stored value would render -20 dB throughout.
        auto point = [&] (double time, double value)
        {
            return ok (command (ops, "add_automation_point", object ({ { "trackId", rid }, { "pluginIndex", index }, { "paramIndex", 4 },
                                                                        { "time", time }, { "value", value } })));
        };
        check (point (0.5, 0.0) && point (2.5, 1.0), "two automation points on Range: -80 dB at 0.5 s, 0 dB at 2.5 s");
        const auto automated = render();
        if (automated.rate == reference.rate && automated.samples.size() == reference.samples.size())
        {
            const double early = automated.rmsDb (0.2, 0.45) - refQuiet, middle = automated.rmsDb (1.45, 1.55) - refLoud,
                         late = automated.rmsDb (2.6, 2.95) - refQuiet;
            check (early < -70.0, "before the first point the render sits at the curve's -80 dB, not the knob's -20 (" + String (early, 1) + " dB)");
            check (std::abs (middle + 40.0) < 2.0, "halfway along the curve the render is about 40 dB down (" + String (middle, 2) + " dB)");
            check (std::abs (late) < 0.2, "after the last point the render is at 0 dB (" + String (late, 2) + " dB)");
        }
        else
            check (false, "automated-Range stem rendered at the reference's rate and length");
        file.deleteFile();
    }
}
}
