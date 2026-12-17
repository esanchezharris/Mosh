// MoshOttMeasure: measures an installed Xfer OTT so Mosh OTT can be held to its behaviour.
//
//   MoshOttMeasure dump    [--plugin <OTT.vst3>]
//   MoshOttMeasure measure [--plugin <OTT.vst3>] --out <dir> [--only <section,...>]
//   MoshOttMeasure compare --reference <reference-48k.json> [--plugin <OTT.vst3>] [--out <dir>]
//
// dump     Every host parameter: name, unit, default and the value text across its range.
// measure  Runs the stimuli below through the hosted plugin and writes reference-48k.json
//          (48 kHz, 512-sample blocks). tools/ott-measure/fit.py turns that file into the
//          model constants and law-points.json.
// compare  Runs the same stimuli through Mosh's native OTT DSP and prints the residuals
//          against a reference file; with --plugin it also nulls the two on programme
//          material. Exits non-zero while any residual is over its target. --out also
//          writes the native measurements (native-48k.json) for a closer look.
//
// Sections of the reference file:
//   neutral    which settings switch the dynamics off, and the delay of an impulse
//   crossover  each band's complex response (band gain raised 6 dB, dynamics off)
//   static     steady tones, gain against level, one band at a time and all together
//   gains      In / Out / band gain laws, their place against the detector, makeup
//              against Depth, and whether the output passes samples over full scale
//   steps      the gain over time when a tone's level steps, at several Time settings
//   link       what one channel's level does to the other's gain
//   program    third-octave levels, a 50 ms envelope and the sample peak of the output
//              for noise bursts, swelling noise and kick-like bursts
//   transients sample peaks of drum-like hits (kick, snare, clap, hi-hat) after silence:
//              the whole output's peak and each hit's onset peak (its first 6 ms), the
//              figures a lookahead decides
//
// Rules this tool keeps:
//   - The plugin is hosted through juce_audio_processors_headless. No editor is created
//     or shown, and nothing is written into the plugin bundle.
//   - Every stimulus is synthesised here and is deterministic.
//   - Only numbers leave the tool. No audio that went through the plugin is written to
//     disk, and no Xfer code, text, art or audio is copied.
//
// Levels: a tone's level is its peak in dBFS. Output tone levels are the amplitude of the
// component at the tone's own frequency, so harmonics do not count.

#include <juce_audio_processors_headless/juce_audio_processors_headless.h>

#include "plugins/moshfx/MoshFxDsp.h"
#include "TransientStimuli.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <complex>
#include <cstdint>
#include <cstdio>
#include <functional>
#include <memory>
#include <vector>

namespace
{
constexpr double kRate = 48000.0;
constexpr int kBlock = 512;
constexpr double kPi = 3.14159265358979323846;
constexpr double kTwoPi = 2.0 * kPi;

double dbToAmp (double db) { return std::pow (10.0, db / 20.0); }
double ampToDb (double a) { return 20.0 * std::log10 (std::max (a, 1.0e-12)); }

struct Stereo
{
    std::vector<float> l, r;
    explicit Stereo (std::size_t n = 0) : l (n, 0.0f), r (n, 0.0f) {}
    std::size_t size() const { return l.size(); }
};

// ── Knobs, in the units the plugin shows ──────────────────────────────────────
struct Knobs
{
    double depthPct = 100.0;                    // 0..100
    double timePct = 100.0;                     // 0..1000
    double inGainDb = 0.0;
    double outGainDb = 0.0;
    std::array<double, 3> threshPct { 100.0, 100.0, 100.0 };   // 0..200, low/mid/high
    std::array<double, 3> gainDb { 0.0, 0.0, 0.0 };            // band gain
    double upPct = 100.0;                       // upward strength, 0..200
    double dnPct = 100.0;                       // downward strength, 0..200
    std::array<bool, 3> bypassUp { false, false, false };
    std::array<bool, 3> bypassDn { false, false, false };
    bool cleanXover = false;
    bool bypass = false;
};

juce::var knobsToVar (const Knobs& k)
{
    auto* o = new juce::DynamicObject();
    o->setProperty ("depthPct", k.depthPct);
    o->setProperty ("timePct", k.timePct);
    o->setProperty ("inGainDb", k.inGainDb);
    o->setProperty ("outGainDb", k.outGainDb);
    o->setProperty ("threshPct", juce::Array<juce::var> { k.threshPct[0], k.threshPct[1], k.threshPct[2] });
    o->setProperty ("bandGainDb", juce::Array<juce::var> { k.gainDb[0], k.gainDb[1], k.gainDb[2] });
    o->setProperty ("upPct", k.upPct);
    o->setProperty ("dnPct", k.dnPct);
    o->setProperty ("bypassUp", juce::Array<juce::var> { k.bypassUp[0], k.bypassUp[1], k.bypassUp[2] });
    o->setProperty ("bypassDn", juce::Array<juce::var> { k.bypassDn[0], k.bypassDn[1], k.bypassDn[2] });
    o->setProperty ("cleanXover", k.cleanXover);
    o->setProperty ("bypass", k.bypass);
    return o;
}

// The value laws the plugin's own value text shows (checked in `dump`, and the gains are
// checked again by ear-free measurement in the "gains" section).
double normFromDepth (double pct) { return std::clamp (pct / 100.0, 0.0, 1.0); }
double normFromTime (double pct) { return pct <= 100.0 ? pct / 200.0 : 0.5 + (pct - 100.0) / 1800.0; }
double normFromBigGain (double db) { const auto a = dbToAmp (db); return std::clamp (a <= 1.0 ? a / 2.0 : 0.5 + (a - 1.0) / 16.0, 0.0, 1.0); }
double normFromBandGain (double db) { return std::clamp (dbToAmp (db) / 2.0, 0.0, 1.0); }
double normFromPct200 (double pct) { return std::clamp (pct / 200.0, 0.0, 1.0); }

// ── Device under test ─────────────────────────────────────────────────────────
struct Dut
{
    virtual ~Dut() = default;
    // Fresh state with these knobs; the knobs have settled before `process` is called.
    virtual bool start (const Knobs&) = 0;
    virtual void process (Stereo&) = 0;
    virtual int latencySamples() const = 0;
    // Knob changes while running (no state reset).
    virtual void change (const Knobs&) = 0;
};

class XferDut final : public Dut
{
public:
    explicit XferDut (juce::String pluginPath) : path (std::move (pluginPath)) {}

    bool open (juce::String& error)
    {
        found.clear();
        format.findAllTypesForFile (found, path);
        if (found.isEmpty())
        {
            error = "no VST3 plugin found at " + path;
            return false;
        }
        return create (error);
    }

    bool start (const Knobs& k) override
    {
        juce::String error;
        if (! create (error))
        {
            std::fprintf (stderr, "MoshOttMeasure: %s\n", error.toRawUTF8());
            return false;
        }
        change (k);
        // Let any parameter smoothing finish before the stimulus.
        Stereo settle ((std::size_t) (kRate * 0.5));
        process (settle);
        return true;
    }

    void change (const Knobs& k) override
    {
        set ("Depth", normFromDepth (k.depthPct));
        set ("Time", normFromTime (k.timePct));
        set ("In Gain", normFromBigGain (k.inGainDb));
        set ("Out Gain", normFromBigGain (k.outGainDb));
        set ("Clean XOV", k.cleanXover ? 1.0 : 0.0);
        static const char* const band[3] = { "L", "M", "H" };
        for (int b = 0; b < 3; ++b)
        {
            set (juce::String ("Thresh ") + band[b], normFromPct200 (k.threshPct[(std::size_t) b]));
            set (juce::String ("Gain ") + band[b], normFromBandGain (k.gainDb[(std::size_t) b]));
            set (juce::String ("Byp Upwd ") + band[b], k.bypassUp[(std::size_t) b] ? 1.0 : 0.0);
            set (juce::String ("Byp Dnwd ") + band[b], k.bypassDn[(std::size_t) b] ? 1.0 : 0.0);
        }
        set ("Upwd Strgth", normFromPct200 (k.upPct));
        set ("Dnwd Strgth", normFromPct200 (k.dnPct));
        set ("Bypass", k.bypass ? 1.0 : 0.0);
    }

    void process (Stereo& io) override
    {
        const int channels = juce::jmax (2, instance->getTotalNumInputChannels(), instance->getTotalNumOutputChannels());
        juce::AudioBuffer<float> buffer (channels, kBlock);
        juce::MidiBuffer midi;
        for (std::size_t pos = 0; pos < io.size(); pos += (std::size_t) kBlock)
        {
            const int n = (int) std::min<std::size_t> ((std::size_t) kBlock, io.size() - pos);
            buffer.clear();
            buffer.copyFrom (0, 0, io.l.data() + pos, n);
            buffer.copyFrom (1, 0, io.r.data() + pos, n);
            juce::AudioBuffer<float> view (buffer.getArrayOfWritePointers(), channels, n);
            midi.clear();
            instance->processBlock (view, midi);
            std::copy_n (view.getReadPointer (0), n, io.l.data() + pos);
            std::copy_n (view.getReadPointer (1), n, io.r.data() + pos);
        }
    }

    int latencySamples() const override { return instance != nullptr ? instance->getLatencySamples() : 0; }

    juce::AudioPluginInstance* plugin() { return instance.get(); }

    // The number the plugin shows for a parameter at a normalised value.
    double shownValue (const juce::String& name, double norm)
    {
        for (auto* p : instance->getParameters())
            if (p->getName (64) == name)
                return p->getText ((float) norm, 64).trim().getDoubleValue();
        return std::nan ("");
    }

    // The knob laws above, checked against the plugin's own value text. A plugin
    // version that maps its knobs differently must stop the run rather than be measured
    // at the wrong settings.
    bool lawsHold (bool print)
    {
        struct Check { const char* name; double asked; double norm; double tolerance; };
        const std::vector<Check> checks {
            { "Depth", 25.0, normFromDepth (25.0), 0.6 },          { "Depth", 75.0, normFromDepth (75.0), 0.6 },
            { "Time", 25.0, normFromTime (25.0), 0.6 },            { "Time", 400.0, normFromTime (400.0), 0.6 },
            { "Time", 1000.0, normFromTime (1000.0), 0.6 },
            { "In Gain", -12.0, normFromBigGain (-12.0), 0.06 },   { "In Gain", 6.0, normFromBigGain (6.0), 0.06 },
            { "In Gain", 18.0, normFromBigGain (18.0), 0.06 },
            { "Out Gain", -6.0, normFromBigGain (-6.0), 0.06 },    { "Out Gain", 12.0, normFromBigGain (12.0), 0.06 },
            { "Gain L", -6.0, normFromBandGain (-6.0), 0.06 },     { "Gain M", 3.5, normFromBandGain (3.5), 0.06 },
            { "Gain H", 6.0, normFromBandGain (6.0), 0.06 },
            { "Thresh L", 50.0, normFromPct200 (50.0), 0.6 },      { "Thresh M", 150.0, normFromPct200 (150.0), 0.6 },
            { "Thresh H", 200.0, normFromPct200 (200.0), 0.6 },
            { "Upwd Strgth", 25.0, normFromPct200 (25.0), 0.6 },   { "Dnwd Strgth", 150.0, normFromPct200 (150.0), 0.6 },
        };
        bool ok = true;
        for (const auto& c : checks)
        {
            const auto shown = shownValue (c.name, c.norm);
            const bool good = std::abs (shown - c.asked) <= c.tolerance;
            ok = ok && good;
            if (print || ! good)
                std::fprintf (stderr, "  knob law %-12s asked %7.1f shown %7.1f %s\n", c.name, c.asked, shown, good ? "" : "MISMATCH");
        }
        return ok;
    }
    const juce::PluginDescription* description() const { return found.isEmpty() ? nullptr : found[0]; }

private:
    bool create (juce::String& error)
    {
        if (instance != nullptr)
            instance->releaseResources();
        instance = format.createInstanceFromDescription (*found[0], kRate, kBlock, error);
        if (instance == nullptr)
            return false;
        if (instance->getTotalNumInputChannels() < 2 || instance->getTotalNumOutputChannels() < 2)
        {
            error = "the plugin did not come up stereo";
            return false;
        }
        instance->setNonRealtime (false);
        instance->prepareToPlay (kRate, kBlock);
        return true;
    }

    void set (const juce::String& name, double norm)
    {
        for (auto* p : instance->getParameters())
            if (p->getName (64) == name)
            {
                p->setValue ((float) std::clamp (norm, 0.0, 1.0));
                return;
            }
        std::fprintf (stderr, "MoshOttMeasure: the plugin has no parameter named '%s'\n", name.toRawUTF8());
        std::exit (4);
    }

    juce::String path;
    juce::VST3PluginFormatHeadless format;
    juce::OwnedArray<juce::PluginDescription> found;
    std::unique_ptr<juce::AudioPluginInstance> instance;
};

// Mosh's native OTT, driven by the same knobs.
//   Depth %          -> amount 0..1
//   Time %           -> timeMs = 120 * Time / 100
//   Upwd/Dnwd %      -> upward / downward = strength / 100 (0 when all three bands' bypass is on)
//   Thresh %         -> that band's threshold offset, 0.24 dB per % from 100
//   band Gain        -> lowGainDb / midGainDb / highGainDb
//   In / Out Gain    -> inGainDb / outputDb
//   Clean XOV        -> not modelled
// One core for both channels, as in the plugin. The core is driven directly, so values
// outside the Mosh plugin's own parameter ranges (a band gain at minimum, Time at 1000 %)
// reach it unclamped: the measurements need them. Mosh OTT reports the 2 samples of its
// lookahead, as the reference does; `compare` aligns the null by the two impulses' first
// samples.
class NativeDut final : public Dut
{
public:
    bool start (const Knobs& k) override
    {
        core.prepare (kRate);
        change (k);
        return true;
    }

    void change (const Knobs& k) override
    {
        knobs = k;
        settings = {};
        settings.amount = (float) (k.depthPct / 100.0);
        settings.timeMs = (float) (mosh::moshfx::kOttTimeRefMs * k.timePct / 100.0);
        const bool upOff = k.bypassUp[0] && k.bypassUp[1] && k.bypassUp[2];
        const bool dnOff = k.bypassDn[0] && k.bypassDn[1] && k.bypassDn[2];
        settings.upward = upOff ? 0.0f : (float) (k.upPct / 100.0);
        settings.downward = dnOff ? 0.0f : (float) (k.dnPct / 100.0);
        settings.lowGainDb = (float) k.gainDb[0];
        settings.midGainDb = (float) k.gainDb[1];
        settings.highGainDb = (float) k.gainDb[2];
        settings.lowThresholdDb = (float) (0.24 * (k.threshPct[0] - 100.0));
        settings.midThresholdDb = (float) (0.24 * (k.threshPct[1] - 100.0));
        settings.highThresholdDb = (float) (0.24 * (k.threshPct[2] - 100.0));
        settings.mix = 1.0f;
        settings.sanityClamp = false;   // the reference passes +14 dBFS tones; Mosh's fault guard sits at +12
        settings.inGainDb = (float) k.inGainDb;
        settings.outputDb = (float) k.outGainDb;
    }

    void process (Stereo& io) override
    {
        if (knobs.bypass)
            return;
        for (std::size_t pos = 0; pos < io.size(); pos += (std::size_t) kBlock)
        {
            const int n = (int) std::min<std::size_t> ((std::size_t) kBlock, io.size() - pos);
            float* channels[2] = { io.l.data() + pos, io.r.data() + pos };
            core.processBlock (channels, 2, n, settings);
        }
    }

    int latencySamples() const override { return mosh::moshfx::OTTCore::latencySamples(); }

private:
    Knobs knobs;
    mosh::moshfx::OTTSettings settings;
    mosh::moshfx::OTTCore core;
};

// ── Stimuli and analysis ──────────────────────────────────────────────────────
// Amplitude and phase of the component at `hz` over [from, from + count).
std::complex<double> toneComponent (const std::vector<float>& x, std::size_t from, std::size_t count, double hz)
{
    double re = 0.0, im = 0.0;
    const double w = kTwoPi * hz / kRate;
    for (std::size_t i = 0; i < count; ++i)
    {
        const double ph = w * (double) (from + i);
        re += (double) x[from + i] * std::sin (ph);
        im += (double) x[from + i] * std::cos (ph);
    }
    return { 2.0 * re / (double) count, 2.0 * im / (double) count };
}

// The largest whole number of cycles of `hz` that fits in `count` samples.
std::size_t wholeCycles (double hz, std::size_t count)
{
    const double period = kRate / hz;
    const auto cycles = std::floor ((double) count / period);
    return (std::size_t) std::llround (std::max (1.0, cycles) * period);
}

double rmsDb (const std::vector<float>& x, std::size_t from, std::size_t count)
{
    double e = 0.0;
    for (std::size_t i = 0; i < count; ++i)
        e += (double) x[from + i] * x[from + i];
    return 10.0 * std::log10 (std::max (e / (double) std::max<std::size_t> (count, 1), 1.0e-24));
}

juce::var num (double v, int places = 3)
{
    if (! std::isfinite (v))
        return juce::var();
    const double scale = std::pow (10.0, places);
    return std::round (v * scale) / scale;
}

juce::var numArray (const std::vector<double>& v, int places = 3)
{
    juce::Array<juce::var> a;
    for (auto x : v)
        a.add (num (x, places));
    return a;
}

juce::DynamicObject* obj() { return new juce::DynamicObject(); }

// A staircase of steady tones: one start(), then each level held for `holdSeconds`.
// Returns the gain (out - in, dB) at each level for the left channel, and how far the
// level still moved over the last two measuring windows (settle check).
struct StaticCurve
{
    std::vector<double> gainDb, driftDb, extraDb;   // extraDb: total RMS over tone RMS (harmonics, other bands)
};

StaticCurve staticCurve (Dut& dut, const Knobs& knobs, const std::vector<double>& tonesHz,
                         const std::vector<double>& levelsDb, double holdSeconds, bool rightToo = true)
{
    StaticCurve out;
    if (! dut.start (knobs))
        std::exit (5);
    const auto hold = (std::size_t) (holdSeconds * kRate);
    const auto window = (std::size_t) (0.3 * kRate);
    double phase[8] = {};
    for (const auto levelDb : levelsDb)
    {
        Stereo io (hold);
        const double amp = dbToAmp (levelDb) / (double) tonesHz.size();
        for (std::size_t i = 0; i < hold; ++i)
        {
            double s = 0.0;
            for (std::size_t t = 0; t < tonesHz.size(); ++t)
            {
                s += amp * std::sin (phase[t]);
                phase[t] += kTwoPi * tonesHz[t] / kRate;
                if (phase[t] > kTwoPi) phase[t] -= kTwoPi;
            }
            io.l[i] = (float) s;
            io.r[i] = rightToo ? (float) s : 0.0f;
        }
        const Stereo in = io;
        dut.process (io);

        // Compare output and input component by component over the same window, so the
        // running phase does not matter.
        auto measure = [&] (std::size_t from, std::size_t count)
        {
            double eOut = 0.0, eIn = 0.0;
            for (const auto hz : tonesHz)
            {
                const auto n = wholeCycles (hz, count);
                eOut += std::norm (toneComponent (io.l, from, n, hz));
                eIn += std::norm (toneComponent (in.l, from, n, hz));
            }
            return 10.0 * std::log10 (std::max (eOut, 1.0e-30) / std::max (eIn, 1.0e-30));
        };
        const auto last = measure (hold - window, window);
        const auto before = measure (hold - 2 * window, window);
        out.gainDb.push_back (last);
        out.driftDb.push_back (last - before);
        out.extraDb.push_back (rmsDb (io.l, hold - window, window) - rmsDb (in.l, hold - window, window) - last);
    }
    return out;
}

std::vector<double> range (double from, double to, double step)
{
    std::vector<double> v;
    for (double x = from; step > 0 ? x <= to + 1.0e-9 : x >= to - 1.0e-9; x += step)
        v.push_back (x);
    return v;
}

// Impulse response of the left channel (the right gets the same impulse).
std::vector<double> impulseResponse (Dut& dut, const Knobs& knobs, double amplitude, std::size_t length)
{
    if (! dut.start (knobs))
        std::exit (5);
    Stereo io (length);
    io.l[0] = io.r[0] = (float) amplitude;
    dut.process (io);
    std::vector<double> h (length);
    for (std::size_t i = 0; i < length; ++i)
        h[i] = (double) io.l[i] / amplitude;
    return h;
}

std::complex<double> responseAt (const std::vector<double>& h, double hz)
{
    const double w = kTwoPi * hz / kRate;
    std::complex<double> acc {};
    for (std::size_t i = 0; i < h.size(); ++i)
        acc += h[i] * std::polar (1.0, -w * (double) i);
    return acc;
}

std::vector<double> logGrid (double from, double to, int perOctave)
{
    std::vector<double> f;
    const int steps = (int) std::floor (std::log2 (to / from) * perOctave);
    for (int i = 0; i <= steps; ++i)
        f.push_back (from * std::pow (2.0, (double) i / perOctave));
    return f;
}

Knobs neutralStrength()
{
    Knobs k;
    k.upPct = 0.0;
    k.dnPct = 0.0;
    return k;
}

// ── Sections ──────────────────────────────────────────────────────────────────
juce::var sectionNeutral (Dut& dut)
{
    // Which settings make the plugin level-independent (no dynamics)?
    auto* o = obj();
    const std::vector<double> levels { -80.0, -60.0, -40.0, -20.0, -6.0 };
    o->setProperty ("levelsDb", numArray (levels, 1));
    struct Case { const char* name; Knobs k; };
    std::vector<Case> cases;
    { Knobs k; cases.push_back ({ "defaults", k }); }
    { Knobs k; k.depthPct = 0.0; cases.push_back ({ "depth0", k }); }
    { cases.push_back ({ "strength0", neutralStrength() }); }
    { Knobs k; k.bypassUp = { true, true, true }; k.bypassDn = { true, true, true }; cases.push_back ({ "bandBypass", k }); }
    { Knobs k; k.bypassUp = { true, true, true }; cases.push_back ({ "bypassUpOnly", k }); }
    { Knobs k; k.bypassDn = { true, true, true }; cases.push_back ({ "bypassDnOnly", k }); }
    { Knobs k; k.bypass = true; cases.push_back ({ "bypass", k }); }
    for (auto& c : cases)
    {
        auto* co = obj();
        // Where an impulse comes out (a delay the plugin may not report as latency).
        {
            const auto h = impulseResponse (dut, c.k, 0.001, 4096);
            std::size_t first = 0;
            double peak = 0.0;
            for (auto v : h) peak = std::max (peak, std::abs (v));
            while (first < h.size() && std::abs (h[first]) < 1.0e-4 * peak) ++first;
            co->setProperty ("impulseFirstSample", (int) first);
        }
        for (const auto hz : { 30.0, 500.0, 12000.0 })
            co->setProperty (juce::String ((int) hz) + "Hz", numArray (staticCurve (dut, c.k, { hz }, levels, 1.5).gainDb));
        o->setProperty (c.name, co);
    }
    return o;
}

juce::var sectionCrossover (Dut& dut)
{
    auto* o = obj();
    const auto grid = logGrid (10.0, 23000.0, 12);
    o->setProperty ("hz", numArray (grid, 2));
    const std::size_t length = 1 << 16;

    for (const bool clean : { false, true })
    {
        auto* mode = obj();
        Knobs base = neutralStrength();
        base.cleanXover = clean;
        const auto h0 = impulseResponse (dut, base, 0.25, length);
        const auto h0small = impulseResponse (dut, base, 0.0025, length);

        // Where the impulse lands (group delay of the sum) and how linear the path is.
        std::size_t peak = 0;
        double worst = 0.0;
        for (std::size_t i = 0; i < length; ++i)
        {
            if (std::abs (h0[i]) > std::abs (h0[peak])) peak = i;
            worst = std::max (worst, std::abs (h0[i] - h0small[i]));
        }
        mode->setProperty ("impulsePeakSample", (int) peak);
        mode->setProperty ("impulsePeakValue", num (h0[peak], 5));
        mode->setProperty ("linearityWorstDiff", num (worst, 6));

        auto store = [&] (const juce::String& name, const std::function<std::complex<double> (double)>& at)
        {
            std::vector<double> mag, ph;
            for (const auto hz : grid)
            {
                const auto v = at (hz);
                mag.push_back (ampToDb (std::abs (v)));
                ph.push_back (std::arg (v));
            }
            auto* b = obj();
            b->setProperty ("magDb", numArray (mag, 3));
            b->setProperty ("phaseRad", numArray (ph, 4));
            mode->setProperty (name, b);
        };

        store ("sum", [&] (double hz) { return responseAt (h0, hz); });
        static const char* const names[3] = { "low", "mid", "high" };
        for (std::size_t b = 0; b < 3; ++b)
        {
            // Band gain +6.02 dB doubles that band: the difference is the band itself.
            Knobs up = base;
            up.gainDb[b] = ampToDb (2.0);
            const auto hUp = impulseResponse (dut, up, 0.25, length);
            store (names[b], [&] (double hz) { return responseAt (hUp, hz) - responseAt (h0, hz); });

            // Cross-check: band gain at minimum removes the band.
            Knobs off = base;
            off.gainDb[b] = -200.0;
            const auto hOff = impulseResponse (dut, off, 0.25, length);
            store (juce::String (names[b]) + "ByRemoval", [&] (double hz) { return responseAt (h0, hz) - responseAt (hOff, hz); });
        }
        for (const auto depth : { 0.0, 50.0 })
        {
            Knobs k = base;
            k.depthPct = depth;
            const auto h = impulseResponse (dut, k, 0.25, length);
            store ("sumDepth" + juce::String ((int) depth), [&] (double hz) { return responseAt (h, hz); });
        }
        o->setProperty (clean ? "cleanOn" : "cleanOff", mode);
    }
    return o;
}

const std::array<double, 3> kBandToneHz { 30.0, 500.0, 12000.0 };
const char* const kBandName[3] = { "low", "mid", "high" };

// Only band `b` reaches the output: the other two band gains are at minimum. A tone then
// shows that band's law alone, with no boosted leakage from its neighbours.
Knobs isolate (Knobs k, std::size_t b)
{
    for (std::size_t i = 0; i < 3; ++i)
        if (i != b)
            k.gainDb[i] = -200.0;
    return k;
}

juce::var curveVar (const Knobs& k, const std::vector<double>& tones, const StaticCurve& c, bool withKnobs = true)
{
    auto* o = obj();
    if (withKnobs)
        o->setProperty ("knobs", knobsToVar (k));
    o->setProperty ("toneHz", numArray (tones, 1));
    o->setProperty ("gainDb", numArray (c.gainDb));
    double drift = 0.0, extra = -200.0;
    for (auto d : c.driftDb) drift = std::max (drift, std::abs (d));
    for (auto e : c.extraDb) extra = std::max (extra, e);
    o->setProperty ("worstDriftDb", num (drift));
    o->setProperty ("worstExtraDb", num (extra));
    return o;
}

juce::var sectionStatic (Dut& dut)
{
    auto* o = obj();
    const auto levels = range (-100.0, 0.0, 1.0);
    o->setProperty ("levelsDb", numArray (levels, 1));
    o->setProperty ("holdSeconds", 1.5);
    juce::Array<juce::var> curves;

    auto add = [&] (const juce::String& id, int band, const Knobs& k, std::vector<double> tones = {}, double hold = 1.5,
                    const std::vector<double>* useLevels = nullptr)
    {
        if (tones.empty())
            tones = { kBandToneHz[(std::size_t) band] };
        const auto& lv = useLevels != nullptr ? *useLevels : levels;
        auto v = curveVar (k, tones, staticCurve (dut, k, tones, lv, hold));
        v.getDynamicObject()->setProperty ("id", id);
        v.getDynamicObject()->setProperty ("band", band >= 0 ? juce::var (kBandName[band]) : juce::var ("all"));
        if (useLevels != nullptr)
            v.getDynamicObject()->setProperty ("levelsDb", numArray (lv, 1));
        curves.add (v);
    };

    for (int b = 0; b < 3; ++b)
    {
        const auto bn = juce::String (kBandName[b]);
        // Depth x Upwd x Dnwd.
        for (const auto depth : { 25.0, 50.0, 100.0 })
            for (const auto up : { 0.0, 100.0 })
                for (const auto dn : { 0.0, 100.0 })
                {
                    Knobs k; k.depthPct = depth; k.upPct = up; k.dnPct = dn;
                    add (bn + "/depth" + juce::String ((int) depth) + "/up" + juce::String ((int) up) + "/dn" + juce::String ((int) dn), b, isolate (k, (std::size_t) b));
                }
        for (const auto depth : { 10.0, 75.0 })
        {
            Knobs k; k.depthPct = depth;
            add (bn + "/depth" + juce::String ((int) depth) + "/up100/dn100", b, isolate (k, (std::size_t) b));
        }
        // Strength laws.
        for (const auto pct : { 25.0, 50.0, 150.0, 200.0 })
        {
            if (b != 1 && (pct == 25.0 || pct == 150.0))
                continue;
            Knobs up; up.upPct = pct; up.dnPct = 0.0;
            add (bn + "/depth100/up" + juce::String ((int) pct) + "/dn0", b, isolate (up, (std::size_t) b));
            Knobs dn; dn.dnPct = pct; dn.upPct = 0.0;
            add (bn + "/depth100/up0/dn" + juce::String ((int) pct), b, isolate (dn, (std::size_t) b));
        }
        // Threshold law.
        for (const auto pct : { 0.0, 25.0, 50.0, 150.0, 200.0 })
        {
            Knobs k; k.threshPct[(std::size_t) b] = pct;
            add (bn + "/thresh" + juce::String ((int) pct), b, isolate (k, (std::size_t) b));
        }
    }

    // Detector: two tones in the mid band have 3 dB more crest than one.
    for (const auto& ud : std::vector<std::pair<double, double>> { { 0.0, 100.0 }, { 100.0, 0.0 }, { 100.0, 100.0 } })
    {
        Knobs k; k.upPct = ud.first; k.dnPct = ud.second;
        add ("mid/twoTone/up" + juce::String ((int) ud.first) + "/dn" + juce::String ((int) ud.second), 1, isolate (k, 1), { 400.0, 630.0 });
    }
    // The curve does not depend on direction or on Time.
    {
        const auto down = range (0.0, -100.0, -1.0);
        add ("mid/descending", 1, isolate (Knobs(), 1), {}, 1.5, &down);
        const auto coarse = range (-100.0, 0.0, 5.0);
        Knobs slow; slow.timePct = 400.0;
        add ("mid/time400", 1, isolate (slow, 1), {}, 8.0, &coarse);
        Knobs fast; fast.timePct = 10.0;
        add ("mid/time10", 1, isolate (fast, 1), {}, 1.5, &coarse);
    }
    // All three bands together, for checking that the whole is the sum of the bands.
    for (const auto hz : { 30.0, 60.0, 88.0, 150.0, 500.0, 1500.0, 2500.0, 5000.0, 12000.0 })
        add ("all/defaults/" + juce::String ((int) hz) + "Hz", -1, Knobs(), { hz });
    for (const auto hz : { 30.0, 500.0, 12000.0 })
    {
        Knobs k; k.depthPct = 50.0;
        add ("all/depth50/" + juce::String ((int) hz) + "Hz", -1, k, { hz });
    }
    // Ceiling and floor of the dynamic gain against Depth: far enough down to reach them.
    {
        const auto deep = range (-150.0, 0.0, 2.0);
        for (const auto depth : { 50.0, 75.0, 100.0 })
            for (const auto thresh : { 0.0, 200.0 })
            {
                Knobs k; k.depthPct = depth; k.threshPct[1] = thresh;
                add ("mid/deep/depth" + juce::String ((int) depth) + "/thresh" + juce::String ((int) thresh), 1, isolate (k, 1), {}, 1.5, &deep);
            }
    }
    // The detector reads the band after its filter: tones nearer the crossovers.
    for (const auto hz : { 45.0, 60.0, 80.0 })
        add ("low/defaults/" + juce::String ((int) hz) + "Hz", 0, isolate (Knobs(), 0), { hz });
    for (const auto hz : { 150.0, 1500.0 })
        add ("mid/defaults/" + juce::String ((int) hz) + "Hz", 1, isolate (Knobs(), 1), { hz });
    for (const auto hz : { 3000.0, 5000.0 })
        add ("high/defaults/" + juce::String ((int) hz) + "Hz", 2, isolate (Knobs(), 2), { hz });
    o->setProperty ("curves", curves);
    return o;
}

juce::var sectionGains (Dut& dut)
{
    auto* o = obj();
    const std::vector<double> probe { -30.0 };
    auto at = [&] (const Knobs& k, double hz) { return staticCurve (dut, k, { hz }, probe, 1.5).gainDb[0]; };

    // Value laws, measured with the dynamics off.
    {
        const std::vector<double> big { -24.0, -12.0, -6.0, 0.0, 6.0, 12.0, 18.0 };
        std::vector<double> in, outg;
        for (auto db : big)
        {
            Knobs a = neutralStrength(); a.inGainDb = db; in.push_back (at (a, 500.0));
            Knobs b = neutralStrength(); b.outGainDb = db; outg.push_back (at (b, 500.0));
        }
        o->setProperty ("askedDb", numArray (big, 1));
        o->setProperty ("inGainMeasuredDb", numArray (in));
        o->setProperty ("outGainMeasuredDb", numArray (outg));
        const std::vector<double> small { -12.0, -6.0, 0.0, 3.5, 6.0 };
        std::vector<double> band;
        for (auto db : small)
        {
            Knobs k = isolate (neutralStrength(), 1); k.gainDb[1] = db; band.push_back (at (k, 500.0));
        }
        o->setProperty ("bandAskedDb", numArray (small, 1));
        o->setProperty ("bandGainMeasuredDb", numArray (band));
    }

    // Static band gain against Depth, dynamics off.
    {
        const std::vector<double> depths { 0.0, 5.0, 10.0, 25.0, 50.0, 75.0, 90.0, 100.0 };
        o->setProperty ("makeupDepthPct", numArray (depths, 1));
        for (std::size_t b = 0; b < 3; ++b)
        {
            std::vector<double> g;
            for (auto d : depths)
            {
                Knobs k = isolate (neutralStrength(), b); k.depthPct = d; g.push_back (at (k, kBandToneHz[b]));
            }
            o->setProperty (juce::String ("makeupDb_") + kBandName[b], numArray (g));
        }
    }

    // Where In, Out and the band gain sit against the detector: the mid band's curve with
    // each raised by 6 dB.
    {
        const auto levels = range (-90.0, -6.0, 2.0);
        o->setProperty ("positionLevelsDb", numArray (levels, 1));
        const Knobs base = isolate (Knobs(), 1);
        o->setProperty ("positionBase", numArray (staticCurve (dut, base, { 500.0 }, levels, 1.5).gainDb));
        Knobs in = base; in.inGainDb = 6.0;
        o->setProperty ("positionIn6", numArray (staticCurve (dut, in, { 500.0 }, levels, 1.5).gainDb));
        Knobs out = base; out.outGainDb = 6.0;
        o->setProperty ("positionOut6", numArray (staticCurve (dut, out, { 500.0 }, levels, 1.5).gainDb));
        Knobs band = base; band.gainDb[1] = 6.0;
        o->setProperty ("positionBand6", numArray (staticCurve (dut, band, { 500.0 }, levels, 1.5).gainDb));
    }

    // Does the output pass samples over full scale?
    {
        if (! dut.start (neutralStrength()))
            std::exit (5);
        Stereo io ((std::size_t) kRate);
        for (std::size_t i = 0; i < io.size(); ++i)
            io.l[i] = io.r[i] = (float) std::sin (kTwoPi * 500.0 * (double) i / kRate);
        dut.process (io);
        float peak = 0.0f;
        for (std::size_t i = io.size() / 2; i < io.size(); ++i)
            peak = std::max (peak, std::abs (io.l[i]));
        o->setProperty ("fullScaleToneOutputPeak", num (peak, 4));
    }
    return o;
}

// A tone whose level changes at whole-cycle boundaries. Both channels carry it.
struct Segment { double levelDb; double seconds; };

Stereo toneSegments (double hz, const std::vector<Segment>& segments, std::vector<std::size_t>* starts = nullptr)
{
    Stereo io;
    double phase = 0.0;
    for (const auto& seg : segments)
    {
        if (starts != nullptr)
            starts->push_back (io.size());
        const auto n = wholeCycles (hz, (std::size_t) (seg.seconds * kRate));
        const auto amp = seg.levelDb <= -190.0 ? 0.0 : dbToAmp (seg.levelDb);
        for (std::size_t i = 0; i < n; ++i)
        {
            io.l.push_back ((float) (amp * std::sin (phase)));
            phase += kTwoPi * hz / kRate;
        }
        phase = std::fmod (phase, kTwoPi);
    }
    io.r = io.l;
    return io;
}

// The gain the plugin applied, sample by sample: its output over the output of the same
// plugin with the dynamics off (Upwd and Dnwd strength 0), which is a fixed linear path.
// Samples where the reference is near a zero crossing are left out (NaN).
std::vector<double> gainTraceDb (Dut& dut, const Knobs& knobs, const Stereo& stimulus, const std::vector<std::size_t>& starts)
{
    Knobs flat = knobs;
    flat.upPct = 0.0;
    flat.dnPct = 0.0;
    Stereo ref = stimulus, out = stimulus;
    if (! dut.start (flat)) std::exit (5);
    dut.process (ref);
    if (! dut.start (knobs)) std::exit (5);
    dut.process (out);

    std::vector<double> g (stimulus.size(), std::nan (""));
    for (std::size_t s = 0; s < starts.size(); ++s)
    {
        // The reference's settled size in this segment sets what counts as "near zero".
        const auto from = starts[s], to = s + 1 < starts.size() ? starts[s + 1] : stimulus.size();
        float settled = 0.0f;
        for (std::size_t i = from + (to - from) / 2; i < to; ++i)
            settled = std::max (settled, std::abs (ref.l[i]));
        for (std::size_t i = from; i < to; ++i)
            if (std::abs (ref.l[i]) > 0.4f * settled && std::abs (ref.l[i]) > 1.0e-9f)
                g[i] = ampToDb (std::abs ((double) out.l[i] / (double) ref.l[i]));
    }
    return g;
}

double medianOf (std::vector<double> v)
{
    v.erase (std::remove_if (v.begin(), v.end(), [] (double x) { return ! std::isfinite (x); }), v.end());
    if (v.empty())
        return std::nan ("");
    std::nth_element (v.begin(), v.begin() + (std::ptrdiff_t) (v.size() / 2), v.end());
    return v[v.size() / 2];
}

double medianIn (const std::vector<double>& g, double fromSample, double toSample)
{
    const auto a = (std::size_t) std::clamp (fromSample, 0.0, (double) g.size());
    const auto b = (std::size_t) std::clamp (toSample, 0.0, (double) g.size());
    if (b <= a)
        return std::nan ("");
    return medianOf (std::vector<double> (g.begin() + (std::ptrdiff_t) a, g.begin() + (std::ptrdiff_t) b));
}

// One transition of a gain trace: where it started, where it ended, how long it took to
// cover 10 / 50 / 90 % of the way (in dB), and the trace itself on a log time grid.
juce::var transitionVar (const std::vector<double>& g, std::size_t at, std::size_t windowSamples)
{
    auto* o = obj();
    const double start = medianIn (g, (double) at - 0.05 * kRate, (double) at);
    const double end = medianIn (g, (double) (at + windowSamples) - 0.1 * (double) windowSamples, (double) (at + windowSamples));
    o->setProperty ("startDb", num (start));
    o->setProperty ("endDb", num (end));

    auto crossing = [&] (double fraction)
    {
        const double target = start + fraction * (end - start);
        const bool rising = end > start;
        for (std::size_t i = at; i < at + windowSamples && i < g.size(); ++i)
            if (std::isfinite (g[i]) && (rising ? g[i] >= target : g[i] <= target))
                return (double) (i - at) * 1000.0 / kRate;
        return std::nan ("");
    };
    if (std::abs (end - start) > 0.5)
    {
        const double t10 = crossing (0.1), t50 = crossing (0.5), t90 = crossing (0.9);
        o->setProperty ("t10Ms", num (t10));
        o->setProperty ("t50Ms", num (t50));
        o->setProperty ("t90Ms", num (t90));
        o->setProperty ("t10to90Ms", num (t90 - t10));
    }

    std::vector<double> tMs, gDb;
    for (int k = 0;; ++k)
    {
        const double t = 0.0625 * std::pow (2.0, (double) k / 8.0);    // ms
        const double centre = (double) at + t * kRate / 1000.0;
        if (centre >= (double) (at + windowSamples))
            break;
        const double halfWidth = std::max (2.0, 0.03 * t * kRate / 1000.0);
        tMs.push_back (t);
        gDb.push_back (medianIn (g, centre - halfWidth, centre + halfWidth + 1.0));
    }
    o->setProperty ("tMs", numArray (tMs, 3));
    o->setProperty ("gainDb", numArray (gDb, 3));
    return o;
}

const std::array<double, 3> kStepToneHz { 70.0, 1000.0, 9871.0 };

juce::var sectionSteps (Dut& dut)
{
    auto* o = obj();
    juce::Array<juce::var> cases;
    struct Kind { const char* name; double up, dn, from, to; };
    const std::vector<Kind> kinds {
        { "downward", 0.0, 100.0, -42.0, -14.0 },
        { "upward", 100.0, 0.0, -42.0, -70.0 },
        { "both", 100.0, 100.0, -70.0, -14.0 },
    };
    for (std::size_t b = 0; b < 3; ++b)
        for (const auto timePct : { 0.0, 10.0, 25.0, 100.0, 400.0, 1000.0 })
            for (const auto& kind : kinds)
            {
                if (b != 1 && (timePct == 0.0 || timePct == 25.0 || timePct == 400.0))
                    continue;
                Knobs k = isolate (Knobs(), b);
                k.timePct = timePct;
                k.upPct = kind.up;
                k.dnPct = kind.dn;
                const double scale = std::max (0.25, timePct / 100.0);
                const double settle = 2.0 + 3.0 * scale, window = 0.5 + 3.0 * scale;
                std::vector<std::size_t> starts;
                const auto stim = toneSegments (kStepToneHz[b], { { kind.from, settle }, { kind.to, window }, { kind.from, window } }, &starts);
                const auto g = gainTraceDb (dut, k, stim, starts);
                auto* c = obj();
                c->setProperty ("band", kBandName[b]);
                c->setProperty ("kind", kind.name);
                c->setProperty ("toneHz", kStepToneHz[b]);
                c->setProperty ("timePct", timePct);
                c->setProperty ("fromDb", kind.from);
                c->setProperty ("toDb", kind.to);
                c->setProperty ("there", transitionVar (g, starts[1], starts[2] - starts[1]));
                c->setProperty ("back", transitionVar (g, starts[2], stim.size() - starts[2]));
                cases.add (c);
            }
    o->setProperty ("cases", cases);
    return o;
}

juce::var sectionLink (Dut& dut)
{
    // Mid band alone. Each case: the level on the left and on the right (R may be
    // inverted), and the gain each channel got.
    auto* o = obj();
    juce::Array<juce::var> cases;
    struct Case { const char* name; double up, dn, leftDb, rightDb; bool invertRight; };
    const std::vector<Case> list {
        { "down/both-14", 0, 100, -14, -14, false },
        { "down/L-14/R-42", 0, 100, -14, -42, false },
        { "down/L-14/Rsilent", 0, 100, -14, -200, false },
        { "down/L-42/R-42", 0, 100, -42, -42, false },
        { "down/both-14/Rinverted", 0, 100, -14, -14, true },
        { "up/both-70", 100, 0, -70, -70, false },
        { "up/L-42/R-70", 100, 0, -42, -70, false },
        { "up/L-70/Rsilent", 100, 0, -70, -200, false },
        { "up/both-70/Rinverted", 100, 0, -70, -70, true },
    };
    const double hz = 500.0;
    for (const auto& c : list)
    {
        Knobs k = isolate (Knobs(), 1);
        k.upPct = c.up;
        k.dnPct = c.dn;
        if (! dut.start (k)) std::exit (5);
        const auto n = (std::size_t) (2.0 * kRate);
        Stereo io (n);
        const double aL = c.leftDb <= -190 ? 0.0 : dbToAmp (c.leftDb), aR = (c.rightDb <= -190 ? 0.0 : dbToAmp (c.rightDb)) * (c.invertRight ? -1.0 : 1.0);
        for (std::size_t i = 0; i < n; ++i)
        {
            const double sn = std::sin (kTwoPi * hz * (double) i / kRate);
            io.l[i] = (float) (aL * sn);
            io.r[i] = (float) (aR * sn);
        }
        dut.process (io);
        const auto w = wholeCycles (hz, (std::size_t) (0.3 * kRate));
        auto* co = obj();
        co->setProperty ("id", c.name);
        co->setProperty ("leftDb", c.leftDb);
        co->setProperty ("rightDb", c.rightDb);
        co->setProperty ("rightInverted", c.invertRight);
        co->setProperty ("leftGainDb", aL == 0.0 ? juce::var() : num (ampToDb (std::abs (toneComponent (io.l, n - w, w, hz))) - c.leftDb));
        co->setProperty ("rightGainDb", aR == 0.0 ? juce::var() : num (ampToDb (std::abs (toneComponent (io.r, n - w, w, hz))) - c.rightDb));
        cases.add (co);
    }
    o->setProperty ("cases", cases);
    return o;
}

// ── Programme material ────────────────────────────────────────────────────────
struct Rng
{
    std::uint64_t state;
    explicit Rng (std::uint64_t seed) : state (seed) {}
    double next()   // uniform in [-1, 1)
    {
        state ^= state >> 12; state ^= state << 25; state ^= state >> 27;
        return (double) ((state * 0x2545F4914F6CDD1DULL) >> 11) / (double) (1ULL << 52) - 1.0;
    }
};

const char* const kProgramName[3] = { "pinkBursts", "amNoise", "kicks" };

Stereo programStimulus (int which)
{
    const auto n = (std::size_t) (4.0 * kRate);
    Stereo io (n);
    if (which == 0)
    {
        // Pink noise, 300 ms loud then 200 ms 30 dB down, independent left and right.
        for (int c = 0; c < 2; ++c)
        {
            Rng rng (c == 0 ? 0x9E3779B97F4A7C15ULL : 0xD1B54A32D192ED03ULL);
            double b0 = 0.0, b1 = 0.0, b2 = 0.0, gate = 0.0;
            auto& x = c == 0 ? io.l : io.r;
            for (std::size_t i = 0; i < n; ++i)
            {
                const double w = rng.next();
                b0 = 0.99765 * b0 + w * 0.0990460;
                b1 = 0.96300 * b1 + w * 0.2965164;
                b2 = 0.57000 * b2 + w * 1.0526913;
                const double t = std::fmod ((double) i / kRate, 0.5);
                gate += ((t < 0.3 ? 1.0 : 0.0316) - gate) * 0.01;
                x[i] = (float) (0.08 * gate * (b0 + b1 + b2 + w * 0.1848));
            }
        }
    }
    else if (which == 1)
    {
        // White noise swelling three times a second.
        Rng rng (0x2545F4914F6CDD1DULL);
        for (std::size_t i = 0; i < n; ++i)
        {
            const double swell = 0.5 - 0.5 * std::cos (kTwoPi * 3.0 * (double) i / kRate);
            io.l[i] = io.r[i] = (float) (0.25 * swell * swell * rng.next());
        }
    }
    else
    {
        // A kick-like sweep twice a second with a short noise tick between kicks.
        Rng rng (0x853C49E6748FEA9BULL);
        double phase = 0.0, last = 0.0;
        for (std::size_t i = 0; i < n; ++i)
        {
            const double t = (double) i / kRate;
            const double tk = std::fmod (t, 0.5), tt = std::fmod (t + 0.25, 0.5);
            if (tk < 1.0 / kRate) phase = 0.0;
            phase += kTwoPi * (45.0 + 115.0 * std::exp (-tk / 0.03)) / kRate;
            const double w = rng.next();
            const double tick = 0.1 * (w - last) * std::exp (-tt / 0.02);
            last = w;
            io.l[i] = io.r[i] = (float) (0.8 * std::exp (-tk / 0.15) * std::sin (phase) + tick);
        }
    }
    return io;
}

void fft (std::vector<std::complex<double>>& a)
{
    const auto n = a.size();
    for (std::size_t i = 1, j = 0; i < n; ++i)
    {
        auto bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) std::swap (a[i], a[j]);
    }
    for (std::size_t len = 2; len <= n; len <<= 1)
    {
        const auto wl = std::polar (1.0, -kTwoPi / (double) len);
        for (std::size_t i = 0; i < n; i += len)
        {
            std::complex<double> w (1.0);
            for (std::size_t k = 0; k < len / 2; ++k)
            {
                const auto u = a[i + k], v = a[i + k + len / 2] * w;
                a[i + k] = u + v;
                a[i + k + len / 2] = u - v;
                w *= wl;
            }
        }
    }
}

std::vector<double> thirdOctaveCentres()
{
    std::vector<double> f;
    for (int k = -16; k <= 12; ++k)
        f.push_back (1000.0 * std::pow (2.0, (double) k / 3.0));
    return f;
}

std::vector<double> thirdOctaveLevelsDb (const std::vector<float>& x)
{
    std::size_t n = 1;
    while (n < x.size()) n <<= 1;
    std::vector<std::complex<double>> a (n);
    for (std::size_t i = 0; i < x.size(); ++i)
        a[i] = x[i];
    fft (a);
    std::vector<double> out;
    for (const auto fc : thirdOctaveCentres())
    {
        const auto lo = (std::size_t) std::ceil (fc * std::pow (2.0, -1.0 / 6.0) * (double) n / kRate);
        const auto hi = (std::size_t) std::floor (fc * std::pow (2.0, 1.0 / 6.0) * (double) n / kRate);
        double e = 0.0;
        for (auto k = lo; k <= hi && k < n / 2; ++k)
            e += std::norm (a[k]);
        // Mean square of the band's part of the signal over the stimulus length.
        out.push_back (10.0 * std::log10 (std::max (2.0 * e / ((double) n * (double) x.size()), 1.0e-20)));
    }
    return out;
}

std::vector<double> envelopeDb (const std::vector<float>& x)
{
    std::vector<double> out;
    const auto hop = (std::size_t) (0.05 * kRate);
    for (std::size_t from = 0; from + hop <= x.size(); from += hop)
        out.push_back (std::max (-120.0, rmsDb (x, from, hop)));
    return out;
}

std::vector<Knobs> programKnobs()
{
    Knobs half;
    half.depthPct = 50.0;
    return { Knobs(), half };
}

Stereo runProgram (Dut& dut, int which, const Knobs& k)
{
    auto io = programStimulus (which);
    if (! dut.start (k)) std::exit (5);
    dut.process (io);
    return io;
}

juce::var sectionProgram (Dut& dut)
{
    auto* o = obj();
    o->setProperty ("thirdOctaveHz", numArray (thirdOctaveCentres(), 1));
    o->setProperty ("envelopeHopMs", 50);
    juce::Array<juce::var> cases;
    for (int which = 0; which < 3; ++which)
        for (const auto& k : programKnobs())
        {
            const auto out = runProgram (dut, which, k);
            auto* c = obj();
            c->setProperty ("id", juce::String (kProgramName[which]) + "/depth" + juce::String ((int) k.depthPct));
            c->setProperty ("thirdOctaveDb", numArray (thirdOctaveLevelsDb (out.l), 2));
            c->setProperty ("envelopeDb", numArray (envelopeDb (out.l), 2));
            c->setProperty ("rmsDb", num (rmsDb (out.l, 0, out.size()), 2));
            float peak = 0.0f;
            for (auto v : out.l) peak = std::max (peak, std::abs (v));
            c->setProperty ("peak", num (peak, 4));
            cases.add (c);
        }
    o->setProperty ("cases", cases);
    return o;
}

// ── Transients ────────────────────────────────────────────────────────────────
// Drum-like hits after silence (TransientStimuli.h, shared with MoshTests). What a
// lookahead decides is how much of a hit's first milliseconds gets through before the
// cut: the sample peaks.
juce::var sectionTransients (Dut& dut)
{
    using namespace ottmeasure;
    auto* o = obj();
    o->setProperty ("hits", kHits);
    o->setProperty ("hitSpacingSeconds", kHitSpacingSeconds);
    o->setProperty ("firstHitSample", (int) kFirstHit);
    o->setProperty ("onsetWindowMs", kOnsetWindowMs);
    juce::Array<juce::var> cases;
    for (int which = 0; which < 4; ++which)
        for (const auto& k : programKnobs())
        {
            const auto mono = transientStimulus (which);
            Stereo io (mono.size());
            io.l = io.r = mono;
            if (! dut.start (k)) std::exit (5);
            dut.process (io);
            float inPeak = 0.0f;
            for (auto v : mono) inPeak = std::max (inPeak, std::abs (v));
            const auto peaks = transientPeaks (io.l);
            auto* c = obj();
            c->setProperty ("id", juce::String (kHitName[which]) + "/depth" + juce::String ((int) k.depthPct));
            c->setProperty ("inputPeakDb", num (ampToDb (inPeak), 2));
            c->setProperty ("peakDb", num (peaks.peakDb, 2));
            c->setProperty ("onsetPeakDb", num (peaks.onsetPeakDb, 2));
            cases.add (c);
        }
    o->setProperty ("cases", cases);
    return o;
}

// ── Commands ──────────────────────────────────────────────────────────────────
int fail (const juce::String& message)
{
    std::fprintf (stderr, "MoshOttMeasure: %s\n", message.toRawUTF8());
    return 1;
}

juce::String argValue (const juce::StringArray& args, const juce::String& flag, const juce::String& fallback = {})
{
    const int i = args.indexOf (flag);
    return i >= 0 && i + 1 < args.size() ? args[i + 1] : fallback;
}

juce::var parameterDump (XferDut& xfer)
{
    juce::Array<juce::var> list;
    for (auto* p : xfer.plugin()->getParameters())
    {
        auto* o = obj();
        o->setProperty ("index", p->getParameterIndex());
        o->setProperty ("name", p->getName (64));
        o->setProperty ("unit", p->getLabel());
        o->setProperty ("default", num (p->getDefaultValue(), 4));
        o->setProperty ("defaultText", p->getText (p->getDefaultValue(), 64).trim());
        o->setProperty ("automatable", p->isAutomatable());
        o->setProperty ("discrete", p->isDiscrete());
        juce::Array<juce::var> texts;
        for (int i = 0; i <= 8; ++i)
            texts.add (p->getText ((float) i / 8.0f, 64).trim());
        o->setProperty ("textAtEighths", texts);
        list.add (o);
    }
    return list;
}

void writeJson (const juce::File& file, const juce::var& v)
{
    file.getParentDirectory().createDirectory();
    file.replaceWithText (juce::JSON::toString (v, juce::JSON::FormatOptions().withSpacing (juce::JSON::Spacing::singleLine).withMaxDecimalPlaces (6)) + "\n",
                          false, false, "\n");
}

juce::var runSections (Dut& dut, const juce::StringArray& only)
{
    auto* root = obj();
    struct Section { const char* name; std::function<juce::var (Dut&)> run; };
    const std::vector<Section> sections {
        { "neutral", sectionNeutral },
        { "crossover", sectionCrossover },
        { "static", sectionStatic },
        { "gains", sectionGains },
        { "steps", sectionSteps },
        { "link", sectionLink },
        { "program", sectionProgram },
        { "transients", sectionTransients },
    };
    for (auto& s : sections)
    {
        if (! only.isEmpty() && ! only.contains (s.name))
            continue;
        const auto t0 = juce::Time::getMillisecondCounterHiRes();
        root->setProperty (s.name, s.run (dut));
        std::fprintf (stderr, "  %-12s %.1f s\n", s.name, (juce::Time::getMillisecondCounterHiRes() - t0) / 1000.0);
    }
    return root;
}

// ── compare ───────────────────────────────────────────────────────────────────
std::vector<double> toVector (const juce::var& v)
{
    std::vector<double> out;
    if (auto* a = v.getArray())
        for (const auto& x : *a)
            out.push_back (x.isVoid() || x.isUndefined() ? std::nan ("") : (double) x);
    return out;
}

struct Row
{
    juce::String check;
    double worst = 0.0;
    juce::String unit;
    double target = 0.0;
    juce::String where;
    int count = 0;
    bool missing = false;      // the native side produced nothing to compare

    void take (double error, const juce::String& at)
    {
        ++count;
        if (! std::isfinite (error))
        {
            missing = true;
            if (where.isEmpty()) where = at + " (nothing to compare)";
            return;
        }
        if (error > worst || count == 1)
        {
            worst = error;
            where = at;
        }
    }
    bool passes() const { return count > 0 && ! missing && worst <= target; }
};

const juce::var* findById (const juce::var& list, const juce::String& id)
{
    if (auto* a = list.getArray())
        for (const auto& item : *a)
            if (item["id"].toString() == id)
                return &item;
    return nullptr;
}

int compare (const juce::var& ref, const juce::var& nat, XferDut* live)
{
    std::vector<Row> rows;
    auto row = [&] (const juce::String& name, const juce::String& unit, double target) -> Row&
    {
        for (auto& r : rows)
            if (r.check == name)
                return r;
        rows.push_back ({ name, 0.0, unit, target, {}, 0, false });
        return rows.back();
    };

    // Static curves, -70..0 dBFS.
    {
        const auto sectionLevels = toVector (ref["static"]["levelsDb"]);
        if (auto* curves = ref["static"]["curves"].getArray())
            for (const auto& c : *curves)
            {
                const auto id = c["id"].toString();
                const auto* n = findById (nat["static"]["curves"], id);
                const auto levels = c.hasProperty ("levelsDb") ? toVector (c["levelsDb"]) : sectionLevels;
                const auto a = toVector (c["gainDb"]), b = n != nullptr ? toVector ((*n)["gainDb"]) : std::vector<double>();
                const auto group = id.startsWith ("all/") ? "static curves, all bands (-70..0 dBFS)"
                                 : id.contains ("/thresh") ? "static curves, one band, Thresh moved"
                                 : id.contains ("twoTone") ? "static curves, two tones in the mid band"
                                 : "static curves, one band";
                auto& r = row (group, "dB", 0.5);
                for (std::size_t i = 0; i < a.size(); ++i)
                    if (levels[i] >= -70.0)
                        r.take (i < b.size() ? std::abs (a[i] - b[i]) : std::nan (""), id + " at " + juce::String (levels[i], 0) + " dB");
            }
    }

    // Crossover magnitude, 20 Hz..20 kHz.
    {
        const auto hz = toVector (ref["crossover"]["hz"]);
        for (const auto* name : { "sum", "sumDepth0", "sumDepth50", "low", "mid", "high" })
        {
            const auto a = toVector (ref["crossover"]["cleanOff"][name]["magDb"]);
            const auto b = toVector (nat["crossover"]["cleanOff"][name]["magDb"]);
            double top = -300.0;
            for (auto v : a) top = std::max (top, v);
            const bool isBand = juce::String (name) == "low" || juce::String (name) == "mid" || juce::String (name) == "high";
            auto& r = row (isBand ? "crossover, each band down to -40 dB (20 Hz..20 kHz)" : "crossover, sum of the bands (20 Hz..20 kHz)", "dB", 0.5);
            for (std::size_t i = 0; i < a.size(); ++i)
                if (hz[i] >= 20.0 && hz[i] <= 20000.0 && (! isBand || a[i] > top - 40.0))
                    r.take (i < b.size() ? std::abs (a[i] - b[i]) : std::nan (""), juce::String (name) + " at " + juce::String (hz[i], 0) + " Hz");
        }
    }

    // Static gain against Depth, the In/Out/band gain laws and where they sit.
    {
        auto& r = row ("gains: makeup against Depth, In/Out/band gain", "dB", 0.5);
        for (const auto* name : { "inGainMeasuredDb", "outGainMeasuredDb", "bandGainMeasuredDb", "makeupDb_low", "makeupDb_mid", "makeupDb_high",
                                  "positionBase", "positionIn6", "positionOut6", "positionBand6" })
        {
            const auto a = toVector (ref["gains"][name]), b = toVector (nat["gains"][name]);
            for (std::size_t i = 0; i < a.size(); ++i)
                r.take (i < b.size() ? std::abs (a[i] - b[i]) : std::nan (""), juce::String (name) + " [" + juce::String ((int) i) + "]");
        }
        const double pa = ref["gains"]["fullScaleToneOutputPeak"], pb = nat["gains"]["fullScaleToneOutputPeak"];
        row ("output peak for a full-scale tone, dynamics off", "dB", 0.5).take (std::abs (ampToDb (pa) - ampToDb (pb)),
                                                                                  "reference " + juce::String (pa, 3) + ", native " + juce::String (pb, 3));
    }

    // Time constants.
    if (auto* cases = ref["steps"]["cases"].getArray())
    {
        auto* natCases = nat["steps"]["cases"].getArray();
        for (int i = 0; i < cases->size(); ++i)
        {
            const auto& c = cases->getReference (i);
            const auto kind = c["kind"].toString();
            const auto label = c["band"].toString() + " " + kind + " Time " + c["timePct"].toString() + " %";
            for (const auto* which : { "there", "back" })
            {
                const bool rising = (kind == "upward") != (juce::String (which) == "there");
                const auto& a = c[which];
                const juce::var b = natCases != nullptr && i < natCases->size() ? natCases->getReference (i)[which] : juce::var();
                if (a.hasProperty ("t10to90Ms") && ! a["t10to90Ms"].isVoid())
                {
                    const double ta = a["t10to90Ms"];
                    const double tb = b.hasProperty ("t10to90Ms") && ! b["t10to90Ms"].isVoid() ? (double) b["t10to90Ms"] : std::nan ("");
                    row (rising ? "time: 10-90 % when the level rises" : "time: 10-90 % when the level falls", "%", 15.0)
                        .take (100.0 * std::abs (tb - ta) / std::max (ta, 1.0e-6), label + " " + which + " (reference " + juce::String (ta, 1) + " ms, native " + juce::String (tb, 1) + " ms)");
                }
                const double ea = a["endDb"], eb = b["endDb"].isVoid() ? std::nan ("") : (double) b["endDb"];
                row ("steps: gain change where the step settles", "dB", 0.5).take (std::abs (ea - eb), label + " " + which);
            }
        }
    }

    // Stereo link.
    if (auto* cases = ref["link"]["cases"].getArray())
        for (const auto& c : *cases)
        {
            const auto* n = findById (nat["link"]["cases"], c["id"].toString());
            for (const auto* key : { "leftGainDb", "rightGainDb" })
                if (! c[key].isVoid())
                    row ("stereo link", "dB", 0.5).take (n != nullptr && ! (*n)[key].isVoid() ? std::abs ((double) c[key] - (double) (*n)[key]) : std::nan (""),
                                                          c["id"].toString() + " " + key);
        }

    // Programme material: the magnitude-domain fallback, and the null when the plugin is here.
    if (auto* cases = ref["program"]["cases"].getArray())
        for (const auto& c : *cases)
        {
            const auto id = c["id"].toString();
            const auto* n = findById (nat["program"]["cases"], id);
            const auto a = toVector (c["thirdOctaveDb"]), b = n != nullptr ? toVector ((*n)["thirdOctaveDb"]) : std::vector<double>();
            const auto hz = toVector (ref["program"]["thirdOctaveHz"]);
            double top = -300.0;
            for (auto v : a) top = std::max (top, v);
            for (std::size_t i = 0; i < a.size(); ++i)
                if (a[i] > top - 60.0)
                    row ("programme: third-octave levels", "dB", 1.0).take (i < b.size() ? std::abs (a[i] - b[i]) : std::nan (""), id + " at " + juce::String (hz[i], 0) + " Hz");
            const auto ea = toVector (c["envelopeDb"]), eb = n != nullptr ? toVector ((*n)["envelopeDb"]) : std::vector<double>();
            double sum = 0.0;
            for (std::size_t i = 0; i < ea.size() && i < eb.size(); ++i)
                sum += (ea[i] - eb[i]) * (ea[i] - eb[i]);
            row ("programme: 50 ms envelope (RMS difference)", "dB", 1.0).take (eb.empty() ? std::nan ("") : std::sqrt (sum / (double) ea.size()), id);
            const double pa = c["peak"].isVoid() ? std::nan ("") : ampToDb ((double) c["peak"]);
            const double pb = n != nullptr && ! (*n)["peak"].isVoid() ? ampToDb ((double) (*n)["peak"]) : std::nan ("");
            row ("programme: sample peak", "dB", 0.25).take (std::abs (pa - pb), id + " (reference " + juce::String (pa, 2)
                                                                              + " dBFS, native " + juce::String (pb, 2) + ")");
        }

    // Transients: drum-like hits after silence (a reference measured before the section
    // existed has none, and the rows say so rather than passing).
    if (auto* cases = ref["transients"]["cases"].getArray())
        for (const auto& c : *cases)
        {
            const auto id = c["id"].toString();
            const auto* n = findById (nat["transients"]["cases"], id);
            for (const auto& [key, name] : { std::pair<const char*, const char*> { "peakDb", "transients: sample peak" },
                                             { "onsetPeakDb", "transients: onset peak, first 6 ms (mean of hits)" } })
            {
                const double a = c[key], b = n != nullptr ? (double) (*n)[key] : std::nan ("");
                row (name, "dB", 0.25).take (std::abs (a - b), id + " (reference " + juce::String (a, 2) + " dBFS, native "
                                                                   + juce::String (b, 2) + ")");
            }
        }
    else
        row ("transients: sample peak", "dB", 0.25).take (std::nan (""), "the reference has no transients section");

    if (live != nullptr)
    {
        // Aligned by where each side's impulse comes out (both 2 since Mosh OTT has its
        // lookahead; before it, the native side came out at 0).
        const int delay = (int) ref["neutral"]["defaults"]["impulseFirstSample"]
                        - (int) nat["neutral"]["defaults"]["impulseFirstSample"];
        NativeDut native;
        for (int which = 0; which < 3; ++which)
            for (const auto& k : programKnobs())
            {
                const auto a = runProgram (*live, which, k);
                const auto b = runProgram (native, which, k);
                double res = 0.0, sig = 0.0;
                for (std::size_t i = (std::size_t) std::max (0, delay); i < a.size(); ++i)
                {
                    const auto j = (std::ptrdiff_t) i - delay;
                    if (j < 0 || (std::size_t) j >= b.size()) continue;
                    const double d = (double) b.l[(std::size_t) j] - (double) a.l[i];
                    res += d * d;
                    sig += (double) a.l[i] * a.l[i];
                }
                // Residual relative to the reference output; the target is -30 dB.
                row ("programme: null against the plugin (residual re output)", "dB", -30.0)
                    .take (10.0 * std::log10 (std::max (res, 1.0e-30) / std::max (sig, 1.0e-30)),
                           juce::String (kProgramName[which]) + "/depth" + juce::String ((int) k.depthPct));
            }
    }

    std::printf ("\n%-58s %10s %8s  %-5s %s\n", "check", "worst", "target", "", "worst case");
    bool allPass = true;
    for (const auto& r : rows)
    {
        allPass = allPass && r.passes();
        std::printf ("%-58s %7.2f %-2s %5.1f %-2s  %-5s %s\n", r.check.toRawUTF8(), r.worst, r.unit.toRawUTF8(), r.target, r.unit.toRawUTF8(),
                     r.passes() ? "ok" : "OVER", r.where.toRawUTF8());
    }
    std::printf ("\nreported latency: reference %d samples, native %d; first sample of an impulse response: reference %d, native %d\n",
                 (int) ref["reportedLatencySamples"], (int) nat["reportedLatencySamples"],
                 (int) ref["neutral"]["defaults"]["impulseFirstSample"], (int) nat["neutral"]["defaults"]["impulseFirstSample"]);
    if (live == nullptr)
        std::printf ("null against the plugin: not run (pass --plugin <vst3> on a Mac that has it)\n");
    std::printf ("%s\n", allPass ? "all residuals within target" : "residuals over target");
    return allPass ? 0 : 1;
}
}

int main (int argc, char* argv[])
{
    const juce::StringArray args (argv + 1, argc - 1);
    if (args.isEmpty())
        return fail ("usage: MoshOttMeasure dump|measure|compare [--plugin <vst3>] [--out <dir>] [--reference <json>] [--only a,b]");

    const juce::ScopedJuceInitialiser_GUI juceInit;
    const auto command = args[0];
    const auto pluginPath = argValue (args, "--plugin", "/Library/Audio/Plug-Ins/VST3/OTT.vst3");
    juce::StringArray only;
    only.addTokens (argValue (args, "--only"), ",", "");
    only.removeEmptyStrings();

    if (command == "dump" || command == "measure")
    {
        XferDut xfer (pluginPath);
        juce::String error;
        if (! xfer.open (error))
            return fail (error);

        if (command == "dump")
        {
            std::printf ("%s\n", juce::JSON::toString (parameterDump (xfer)).toRawUTF8());
            std::fprintf (stderr, "plugin reports version %s, %d in / %d out, latency %d samples\n",
                          xfer.description()->version.toRawUTF8(), xfer.plugin()->getTotalNumInputChannels(),
                          xfer.plugin()->getTotalNumOutputChannels(), xfer.latencySamples());
            return xfer.lawsHold (true) ? 0 : 6;
        }
        if (! xfer.lawsHold (false))
            return fail ("the plugin's knobs do not follow the laws this tool assumes; nothing was measured");

        auto sections = runSections (xfer, only);
        sections.getDynamicObject()->setProperty ("about", "Measurements of an installed plugin's behaviour, taken by tools/ott-measure "
                                                              "with synthesised stimuli. Numbers only. Tone levels are peaks in dBFS; "
                                                              "gains are output over input at the tone's own frequency. Bands are low, mid, high.");
        sections.getDynamicObject()->setProperty ("pluginReportedVersion", xfer.description()->version.replaceCharacter (',', '.'));
        sections.getDynamicObject()->setProperty ("sampleRate", kRate);
        sections.getDynamicObject()->setProperty ("blockSize", kBlock);
        sections.getDynamicObject()->setProperty ("reportedLatencySamples", xfer.latencySamples());
        const auto out = juce::File::getCurrentWorkingDirectory().getChildFile (argValue (args, "--out", "."));
        writeJson (out.getChildFile ("reference-48k.json"), sections);
        return 0;
    }

    if (command == "compare")
    {
        const auto refFile = juce::File::getCurrentWorkingDirectory().getChildFile (argValue (args, "--reference"));
        const auto ref = juce::JSON::parse (refFile);
        if (! ref.isObject())
            return fail ("could not read the reference file " + refFile.getFullPathName());
        if ((double) ref["sampleRate"] != kRate)
            return fail ("the reference file is not a 48 kHz one");

        NativeDut native;
        auto nat = runSections (native, {});
        nat.getDynamicObject()->setProperty ("reportedLatencySamples", native.latencySamples());
        nat.getDynamicObject()->setProperty ("sampleRate", kRate);
        if (args.contains ("--out"))
            writeJson (juce::File::getCurrentWorkingDirectory().getChildFile (argValue (args, "--out")).getChildFile ("native-48k.json"), nat);

        std::unique_ptr<XferDut> live;
        if (args.contains ("--plugin"))
        {
            live = std::make_unique<XferDut> (pluginPath);
            juce::String error;
            if (! live->open (error))
                return fail (error);
        }
        return compare (ref, nat, live.get());
    }

    return fail ("unknown command " + command);
}
