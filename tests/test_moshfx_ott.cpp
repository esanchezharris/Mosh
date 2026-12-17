// Mosh OTT (moshfx::OTTCore) against the committed measurements of the plugin it clones.
//
// tests/fixtures/ott/reference-48k.json is what tools/ott-measure measured (static curves,
// crossover, step responses, stereo link, gains); law-points.json is the fitted gain law and
// single-band tone points. They are numbers only, read from the source tree, so these cases
// hold the clone on any machine, with no plugin installed. The stimuli and the analysis
// mirror the tool's (tools/ott-measure/main.cpp), so a difference here is a difference in
// the DSP, not in how it was measured.
//
// Like the measured plugin, Mosh OTT runs its audio two samples behind its detector (a real
// lookahead, reported as 2 samples of latency). One deliberate difference is pinned rather
// than hidden: it holds its output at +12 dBFS as a fault guard (the reference has no
// ceiling at all), so the few fixture points whose output would pass +11.5 dBFS are
// skipped, and counted.
#include <catch2/catch_test_macros.hpp>
#include <catch2/catch_approx.hpp>

#include <juce_core/juce_core.h>

#include "plugins/moshfx/MoshFxDsp.h"
#include "../tools/ott-measure/TransientStimuli.h"

#include <algorithm>
#include <cmath>
#include <complex>
#include <initializer_list>
#include <limits>
#include <utility>
#include <vector>

namespace
{
using mosh::moshfx::OTTCore;
using mosh::moshfx::OTTSettings;
using juce::var;

constexpr double kTwoPi = 6.283185307179586476925;

double ampOf (double db) { return db <= -190.0 ? 0.0 : std::pow (10.0, db / 20.0); }
double dbOf (double amp) { return 20.0 * std::log10 (std::max (amp, 1.0e-12)); }

const var& fixture (const char* name)
{
    static var reference, law;
    auto& slot = juce::String (name) == "reference-48k.json" ? reference : law;
    if (slot.isVoid())
        slot = juce::JSON::parse (juce::File (MOSH_SOURCE_DIR_STRING).getChildFile ("tests/fixtures/ott").getChildFile (name));
    return slot;
}

std::vector<double> numbers (const var& v)
{
    std::vector<double> out;
    if (auto* a = v.getArray())
        for (const auto& x : *a)
            out.push_back (x.isVoid() || x.isUndefined() ? std::nan ("") : (double) x);
    return out;
}

struct Stereo
{
    std::vector<float> l, r;
    explicit Stereo (size_t n = 0) : l (n, 0.0f), r (n, 0.0f) {}
    size_t size() const { return l.size(); }
};

/** The measuring tool's knobs (percent and dB) as Mosh OTT settings: Depth % / 100, Time %
    of 120 ms, strengths / 100, 0.24 dB of threshold per % from 100. */
OTTSettings settingsOf (double depthPct, double timePct, double upPct, double dnPct, const double threshPct[3],
                        const double bandGainDb[3], double inDb = 0.0, double outDb = 0.0)
{
    OTTSettings s;
    s.amount = (float) (depthPct / 100.0);
    s.timeMs = (float) (mosh::moshfx::kOttTimeRefMs * timePct / 100.0);
    s.upward = (float) (upPct / 100.0);
    s.downward = (float) (dnPct / 100.0);
    s.lowGainDb = (float) bandGainDb[0];
    s.midGainDb = (float) bandGainDb[1];
    s.highGainDb = (float) bandGainDb[2];
    s.lowThresholdDb = (float) (0.24 * (threshPct[0] - 100.0));
    s.midThresholdDb = (float) (0.24 * (threshPct[1] - 100.0));
    s.highThresholdDb = (float) (0.24 * (threshPct[2] - 100.0));
    s.mix = 1.0f;
    s.inGainDb = (float) inDb;
    s.outputDb = (float) outDb;
    return s;
}

OTTSettings settingsOf (const var& knobs)
{
    const auto thresh = numbers (knobs["threshPct"]), gain = numbers (knobs["bandGainDb"]);
    return settingsOf (knobs["depthPct"], knobs["timePct"], knobs["upPct"], knobs["dnPct"], thresh.data(), gain.data(),
                       knobs["inGainDb"], knobs["outGainDb"]);
}

/** Depth 100 %, Output 0 dB, everything else as the reference's defaults. */
OTTSettings full (double upward = 1.0, double downward = 1.0)
{
    OTTSettings s;
    s.amount = 1.0f;
    s.outputDb = 0.0f;
    s.upward = (float) upward;
    s.downward = (float) downward;
    return s;
}

/** Only band b reaches the output (the other two band gains at the tool's minimum). */
OTTSettings isolate (OTTSettings s, int b)
{
    if (b != 0) s.lowGainDb = -200.0f;
    if (b != 1) s.midGainDb = -200.0f;
    if (b != 2) s.highGainDb = -200.0f;
    return s;
}

void run (OTTCore& core, Stereo& io, const OTTSettings& s, int block = 512, size_t from = 0)
{
    for (size_t pos = from; pos < io.size(); pos += (size_t) block)
    {
        const int n = (int) std::min ((size_t) block, io.size() - pos);
        float* channels[2] = { io.l.data() + pos, io.r.data() + pos };
        core.processBlock (channels, 2, n, s);
    }
}

Stereo processed (Stereo io, const OTTSettings& s, double rate = 48000.0, int block = 512)
{
    OTTCore core;
    core.prepare (rate);
    run (core, io, s, block);
    return io;
}

Stereo tone (double hz, double levelDb, double seconds, double rate = 48000.0)
{
    Stereo io ((size_t) (seconds * rate));
    const double a = ampOf (levelDb);
    for (size_t i = 0; i < io.size(); ++i)
        io.l[i] = io.r[i] = (float) (a * std::sin (kTwoPi * hz * (double) i / rate));
    return io;
}

std::complex<double> component (const std::vector<float>& x, size_t from, size_t count, double hz, double rate = 48000.0)
{
    double re = 0.0, im = 0.0;
    const double w = kTwoPi * hz / rate;
    for (size_t i = 0; i < count; ++i)
    {
        const double ph = w * (double) (from + i);
        re += (double) x[from + i] * std::sin (ph);
        im += (double) x[from + i] * std::cos (ph);
    }
    return { 2.0 * re / (double) count, 2.0 * im / (double) count };
}

size_t wholeCycles (double hz, size_t count, double rate = 48000.0)
{
    const double period = rate / hz;
    return (size_t) std::llround (std::max (1.0, std::floor ((double) count / period)) * period);
}

/** Output over input in dB at the tones' own frequencies, over the last 0.3 s of a steady
    signal of `seconds` (a fresh core every time). */
double steadyGainDb (const OTTSettings& s, const std::vector<double>& tonesHz, double levelDb, double seconds, double rate = 48000.0)
{
    Stereo in ((size_t) (seconds * rate));
    const double a = ampOf (levelDb) / (double) tonesHz.size();
    for (size_t i = 0; i < in.size(); ++i)
    {
        double v = 0.0;
        for (auto hz : tonesHz)
            v += a * std::sin (kTwoPi * hz * (double) i / rate);
        in.l[i] = in.r[i] = (float) v;
    }
    const auto out = processed (in, s, rate);
    const auto window = (size_t) (0.3 * rate);
    double eOut = 0.0, eIn = 0.0;
    for (auto hz : tonesHz)
    {
        const auto n = wholeCycles (hz, window, rate);
        eOut += std::norm (component (out.l, in.size() - window, n, hz, rate));
        eIn += std::norm (component (in.l, in.size() - window, n, hz, rate));
    }
    return 10.0 * std::log10 (std::max (eOut, 1.0e-30) / std::max (eIn, 1.0e-30));
}

double peakOf (const std::vector<float>& x, size_t from = 0)
{
    double p = 0.0;
    for (size_t i = from; i < x.size(); ++i)
        p = std::max (p, std::abs ((double) x[i]));
    return p;
}

/** Deterministic programme-like material: gated noise over a low tone, different per channel. */
Stereo programme (size_t n)
{
    Stereo io (n);
    uint32_t state = 0x12345678u;
    for (size_t i = 0; i < n; ++i)
    {
        state = state * 1664525u + 1013904223u;
        const double noise = ((int) ((state >> 8) & 0xffffu) - 32768) / 32768.0;
        const double gate = (i / 4800) % 3 == 0 ? 1.0 : 0.03;
        io.l[i] = (float) (gate * (0.3 * noise + 0.4 * std::sin (kTwoPi * 70.0 * (double) i / 48000.0)));
        io.r[i] = (float) (gate * (0.2 * noise + 0.3 * std::sin (kTwoPi * 1300.0 * (double) i / 48000.0)));
    }
    return io;
}

/** The tool's impulse response: left channel, both channels fed. */
std::vector<double> impulseResponse (const OTTSettings& s, double amplitude, size_t length)
{
    Stereo io (length);
    io.l[0] = io.r[0] = (float) amplitude;
    const auto out = processed (io, s);
    std::vector<double> h (length);
    for (size_t i = 0; i < length; ++i)
        h[i] = (double) out.l[i] / amplitude;
    return h;
}

double magnitudeDbAt (const std::vector<double>& h, double hz)
{
    const double w = kTwoPi * hz / 48000.0;
    double re = 0.0, im = 0.0;
    for (size_t i = 0; i < h.size(); ++i)
    {
        re += h[i] * std::cos (w * (double) i);
        im -= h[i] * std::sin (w * (double) i);
    }
    return dbOf (std::sqrt (re * re + im * im));
}

double medianOf (std::vector<double> v)
{
    v.erase (std::remove_if (v.begin(), v.end(), [] (double x) { return ! std::isfinite (x); }), v.end());
    if (v.empty())
        return std::nan ("");
    std::nth_element (v.begin(), v.begin() + (std::ptrdiff_t) (v.size() / 2), v.end());
    return v[v.size() / 2];
}

double medianIn (const std::vector<double>& g, double from, double to)
{
    const auto a = (size_t) std::clamp (from, 0.0, (double) g.size()), b = (size_t) std::clamp (to, 0.0, (double) g.size());
    return b <= a ? std::nan ("") : medianOf (std::vector<double> (g.begin() + (std::ptrdiff_t) a, g.begin() + (std::ptrdiff_t) b));
}
} // namespace

// ── The gain law ─────────────────────────────────────────────────────────────────────
TEST_CASE ("Mosh OTT gain law is the fitted law, point for point", "[moshfx][ott][reference]")
{
    const auto& rows = fixture ("law-points.json")["points"]["rows"];
    REQUIRE (rows.isArray());
    REQUIRE (rows.size() == 690);
    double worst = 0.0;
    for (int i = 0; i < rows.size(); ++i)
    {
        // band, depthPct, upPct, dnPct, threshPct, detectorLevelDb, dynamicGainDb
        const auto& r = rows[i];
        const double got = mosh::moshfx::ottDynamicGainDb ((int) r[0], (double) r[5], (double) r[1] / 100.0, (double) r[2] / 100.0,
                                                           (double) r[3] / 100.0, 0.24 * ((double) r[4] - 100.0));
        worst = std::max (worst, std::abs (got - (double) r[6]));
    }
    INFO ("worst difference from law-points.json: " << worst << " dB");
    CHECK (worst < 0.01);

    // The landmarks, stated: hard knees, the ceiling and the floor, and what the strengths do.
    using mosh::moshfx::ottDynamicGainDb;
    CHECK (ottDynamicGainDb (1, -36.0, 1.0, 1.0, 1.0, 0.0) == 0.0);                                // between the mid thresholds
    CHECK (ottDynamicGainDb (1, -51.8, 1.0, 1.0, 1.0, 0.0) == Catch::Approx (7.5));                // 10 dB under: 0.75 dB per dB
    CHECK (ottDynamicGainDb (1, -20.2, 1.0, 1.0, 1.0, 0.0) == Catch::Approx (-9.9));               // 10 dB over: 0.99 dB per dB
    CHECK (ottDynamicGainDb (0, -23.8, 1.0, 1.0, 1.0, 0.0) == Catch::Approx (-9.99));              // the low band cuts 0.999
    CHECK (ottDynamicGainDb (1, -51.8, 1.0, 2.0, 1.0, 0.0) == Catch::Approx (15.0));               // Upward 200 %: 1.5 dB per dB
    CHECK (ottDynamicGainDb (1, -20.2, 1.0, 1.0, 2.0, 0.0) == Catch::Approx (-9.9));               // Downward past 100 % adds nothing
    CHECK (ottDynamicGainDb (1, -51.8, 0.5, 1.0, 1.0, 0.0) == Catch::Approx (3.75));               // Depth scales the dB
    CHECK (ottDynamicGainDb (1, -200.0, 1.0, 1.0, 1.0, 0.0) == 36.0);                              // ceiling
    CHECK (ottDynamicGainDb (1, 40.0, 1.0, 1.0, 1.0, 0.0) == -40.0);                               // floor
    CHECK (ottDynamicGainDb (1, -200.0, 0.25, 1.0, 1.0, 0.0) == Catch::Approx (0.25 * 0.75 * 158.2)); // the ceiling is applied AFTER Depth
    CHECK (ottDynamicGainDb (1, -31.0, 1.0, 1.0, 1.0, 5.0) == 0.0);                                // a threshold offset moves both knees
    CHECK (ottDynamicGainDb (1, -46.8, 1.0, 1.0, 1.0, 5.0) == Catch::Approx (7.5));
    CHECK (ottDynamicGainDb (1, -15.2, 1.0, 1.0, 1.0, 5.0) == Catch::Approx (-9.9));
    CHECK (mosh::moshfx::ottPreGain (0.0) == 1.0);
    CHECK (dbOf (mosh::moshfx::ottPreGain (1.0)) == Catch::Approx (3.637).margin (1.0e-6));
    CHECK (dbOf (mosh::moshfx::ottPreGain (0.5)) == Catch::Approx (dbOf (1.0 + 0.5 * (ampOf (3.637) - 1.0))).margin (1.0e-9));
    CHECK (dbOf (mosh::moshfx::ottMakeupGain (1, 1.0)) == Catch::Approx (5.7).margin (1.0e-6));
    CHECK (dbOf (mosh::moshfx::ottMakeupGain (0, 1.0)) == Catch::Approx (10.3).margin (1.0e-6));
}

// ── Static behaviour against the measurements ────────────────────────────────────────
TEST_CASE ("Mosh OTT: single-band tones land on the measured gains", "[moshfx][ott][reference]")
{
    const auto& rows = fixture ("law-points.json")["measuredChecks"]["rows"];
    REQUIRE (rows.isArray());
    REQUIRE (rows.size() == 550);
    double worst = 0.0;
    juce::String where;
    int compared = 0, pastGuard = 0;
    for (int i = 0; i < rows.size(); ++i)
    {
        // band, depthPct, upPct, dnPct, threshPct, toneHz, inputLevelDb, detectorLevelDb, measuredGainDb, lawGainDb
        const auto& r = rows[i];
        const int band = (int) r[0];
        const double level = r[6], measured = r[8];
        if (level + measured > 11.5) { ++pastGuard; continue; }   // would pass Mosh's +12 dBFS fault guard
        const double thresh[3] = { r[4], r[4], r[4] }, gains[3] = { 0.0, 0.0, 0.0 };
        const auto s = isolate (settingsOf (r[1], 100.0, r[2], r[3], thresh, gains), band);
        const double got = steadyGainDb (s, { (double) r[5] }, level, 0.6);
        ++compared;
        if (std::abs (got - measured) > worst)
        {
            worst = std::abs (got - measured);
            where = "row " + juce::String (i) + ": band " + juce::String (band) + " depth " + r[1].toString() + " up " + r[2].toString()
                    + " dn " + r[3].toString() + " thresh " + r[4].toString() + " at " + juce::String (level, 0) + " dB: measured "
                    + juce::String (measured, 3) + ", Mosh " + juce::String (got, 3);
        }
    }
    INFO ("worst: " << worst << " dB (" << where << "); compared " << compared << ", past the fault guard " << pastGuard);
    CHECK (compared >= 540);
    CHECK (pastGuard <= 10);
    CHECK (worst < 0.25);
}

TEST_CASE ("Mosh OTT: low-band, two-tone and all-band static curves match the reference", "[moshfx][ott][reference]")
{
    const auto& ref = fixture ("reference-48k.json");
    const auto sectionLevels = numbers (ref["static"]["levelsDb"]);
    auto* curves = ref["static"]["curves"].getArray();
    REQUIRE (curves != nullptr);
    REQUIRE (curves->size() == 104);

    double worst = 0.0;
    juce::String where;
    int curvesUsed = 0, points = 0, pastGuard = 0;
    for (const auto& c : *curves)
    {
        const auto id = c["id"].toString();
        const bool wanted = id.startsWith ("low/") || id.startsWith ("all/") || id.contains ("twoTone");
        if (! wanted || c.hasProperty ("levelsDb") || (double) c["knobs"]["timePct"] != 100.0)
            continue;
        ++curvesUsed;
        const auto gain = numbers (c["gainDb"]), tones = numbers (c["toneHz"]);
        REQUIRE (gain.size() == sectionLevels.size());
        const auto s = settingsOf (c["knobs"]);
        for (size_t i = 0; i < sectionLevels.size(); ++i)
        {
            const double level = sectionLevels[i];
            if (level < -70.0 || std::fmod (std::abs (level), 10.0) != 0.0)
                continue;
            if (level + gain[i] > 11.5) { ++pastGuard; continue; }
            const double got = steadyGainDb (s, tones, level, 1.0);
            ++points;
            if (std::abs (got - gain[i]) > worst)
            {
                worst = std::abs (got - gain[i]);
                where = id + " at " + juce::String (level, 0) + " dB: reference " + juce::String (gain[i], 3) + ", Mosh " + juce::String (got, 3);
            }
        }
    }
    INFO ("worst: " << worst << " dB (" << where << "); " << curvesUsed << " curves, " << points << " points, " << pastGuard << " past the fault guard");
    CHECK (curvesUsed >= 35);
    CHECK (points >= 250);
    CHECK (worst < 0.5);
}

TEST_CASE ("Mosh OTT: In, Out and band gain sit where the reference's do", "[moshfx][ott][reference]")
{
    // In gain is ahead of the detector (it moves the knee); the band gain and Out are after
    // it (they only move the level). Mid band alone, both dynamics on.
    const auto& g = fixture ("reference-48k.json")["gains"];
    const auto levels = numbers (g["positionLevelsDb"]);
    const auto base = numbers (g["positionBase"]), in6 = numbers (g["positionIn6"]), out6 = numbers (g["positionOut6"]),
               band6 = numbers (g["positionBand6"]);
    REQUIRE (levels.size() == 43);
    double worst = 0.0;
    for (size_t i = 0; i < levels.size(); i += 3)
    {
        auto s = isolate (full(), 1);
        worst = std::max (worst, std::abs (steadyGainDb (s, { 500.0 }, levels[i], 0.6) - base[i]));
        auto in = s; in.inGainDb = 6.0f;
        worst = std::max (worst, std::abs (steadyGainDb (in, { 500.0 }, levels[i], 0.6) - in6[i]));
        auto out = s; out.outputDb = 6.0f;
        worst = std::max (worst, std::abs (steadyGainDb (out, { 500.0 }, levels[i], 0.6) - out6[i]));
        auto band = s; band.midGainDb = 6.0f;
        worst = std::max (worst, std::abs (steadyGainDb (band, { 500.0 }, levels[i], 0.6) - band6[i]));
    }
    INFO ("worst: " << worst << " dB");
    CHECK (worst < 0.1);

    // Makeup against Depth (dynamics off): an amplitude blend, per band.
    const auto depths = numbers (g["makeupDepthPct"]);
    static const char* const names[3] = { "makeupDb_low", "makeupDb_mid", "makeupDb_high" };
    static const double hz[3] = { 30.0, 500.0, 12000.0 };
    double worstMakeup = 0.0;
    for (int b = 0; b < 3; ++b)
    {
        const auto want = numbers (g[names[b]]);
        for (size_t i = 0; i < depths.size(); ++i)
        {
            auto s = isolate (full (0.0, 0.0), b);
            s.amount = (float) (depths[i] / 100.0);
            worstMakeup = std::max (worstMakeup, std::abs (steadyGainDb (s, { hz[b] }, -30.0, 0.6) - want[i]));
        }
    }
    INFO ("worst makeup difference: " << worstMakeup << " dB");
    CHECK (worstMakeup < 0.05);
}

// ── Crossover ────────────────────────────────────────────────────────────────────────
TEST_CASE ("Mosh OTT crossover: the bands and their sum match the reference", "[moshfx][ott][reference]")
{
    const auto& x = fixture ("reference-48k.json")["crossover"];
    const auto hz = numbers (x["hz"]);
    const auto& mode = x["cleanOff"];
    const size_t length = 1 << 16;
    const auto flat = full (0.0, 0.0);   // dynamics off: a fixed linear path

    auto worstAgainst = [&] (const std::vector<double>& h, const char* name, bool isBand)
    {
        const auto want = numbers (mode[name]["magDb"]);
        const double top = *std::max_element (want.begin(), want.end());
        double worst = 0.0;
        for (size_t i = 0; i < hz.size(); ++i)
            if (hz[i] >= 20.0 && hz[i] <= 20000.0 && (! isBand || want[i] > top - 40.0))
                worst = std::max (worst, std::abs (magnitudeDbAt (h, hz[i]) - want[i]));
        return worst;
    };

    const auto sum = impulseResponse (flat, 0.25, length);
    auto depth0 = flat; depth0.amount = 0.0f;
    const auto sum0 = impulseResponse (depth0, 0.25, length);
    auto depth50 = flat; depth50.amount = 0.5f;
    CHECK (worstAgainst (sum, "sum", false) < 0.05);
    CHECK (worstAgainst (sum0, "sumDepth0", false) < 0.05);
    CHECK (worstAgainst (impulseResponse (depth50, 0.25, length), "sumDepth50", false) < 0.05);
    static const char* const names[3] = { "low", "mid", "high" };
    for (int b = 0; b < 3; ++b)
    {
        INFO (names[b]);
        CHECK (worstAgainst (impulseResponse (isolate (flat, b), 0.25, length), names[b], true) < 0.05);
    }

    // At Depth 0 the bands sum to an allpass: flat, but not the input (its phase turns).
    double ripple = 0.0;
    for (auto f : hz)
        if (f >= 20.0 && f <= 20000.0)
            ripple = std::max (ripple, std::abs (magnitudeDbAt (sum0, f)));
    INFO ("Depth 0 sum, largest departure from 0 dB: " << ripple);
    CHECK (ripple < 0.02);
    CHECK (sum0[0] < 0.9);                                    // an impulse does not come out an impulse
    // The path is linear with the dynamics off: a 40 dB smaller impulse gives the same response.
    const auto small = impulseResponse (flat, 0.0025, 4096);
    double nonlinear = 0.0;
    for (size_t i = 0; i < small.size(); ++i)
        nonlinear = std::max (nonlinear, std::abs (small[i] - sum[i]));
    CHECK (nonlinear < 1.0e-4);
    // A 4th-order Linkwitz-Riley filter is 6.02 dB down at its crossover frequency.
    CHECK (steadyGainDb (isolate (depth0, 0), { mosh::moshfx::kOttCrossoverHz[0] }, -20.0, 1.0) == Catch::Approx (-6.02).margin (0.02));
    CHECK (steadyGainDb (isolate (depth0, 2), { mosh::moshfx::kOttCrossoverHz[1] }, -20.0, 1.0) == Catch::Approx (-6.02).margin (0.02));
}

// ── Timing ───────────────────────────────────────────────────────────────────────────
TEST_CASE ("Mosh OTT time constants match the reference's step responses", "[moshfx][ott][reference]")
{
    // The tool's method: the gain is the output over the output with the dynamics off,
    // sample by sample, away from the tone's zero crossings; a transition's 10-90 % time is
    // between the first samples past 10 % and 90 % of the way (in dB).
    auto* cases = fixture ("reference-48k.json")["steps"]["cases"].getArray();
    REQUIRE (cases != nullptr);
    REQUIRE (cases->size() == 36);
    double worstPct = 0.0, worstEnd = 0.0;
    juce::String wherePct;
    int timed = 0;
    for (const auto& c : *cases)
    {
        const double timePct = c["timePct"];
        if (timePct != 25.0 && timePct != 100.0 && timePct != 400.0)   // inside Mosh's Time range (4..417 %)
            continue;
        const auto bandName = c["band"].toString(), kind = c["kind"].toString();
        const int b = bandName == "low" ? 0 : bandName == "mid" ? 1 : 2;
        const double up = kind == "downward" ? 0.0 : 1.0, dn = kind == "upward" ? 0.0 : 1.0;
        const double hz = c["toneHz"], fromDb = c["fromDb"], toDb = c["toDb"];
        const double scale = std::max (0.25, timePct / 100.0), settle = 2.0 + 3.0 * scale, window = 0.5 + 3.0 * scale;

        Stereo stim;
        std::vector<size_t> starts;
        double phase = 0.0;
        for (const auto& seg : std::initializer_list<std::pair<double, double>> { { fromDb, settle }, { toDb, window }, { fromDb, window } })
        {
            starts.push_back (stim.size());
            const auto n = wholeCycles (hz, (size_t) (seg.second * 48000.0));
            for (size_t i = 0; i < n; ++i)
            {
                stim.l.push_back ((float) (ampOf (seg.first) * std::sin (phase)));
                phase += kTwoPi * hz / 48000.0;
            }
            phase = std::fmod (phase, kTwoPi);
        }
        stim.r = stim.l;

        auto s = isolate (full (up, dn), b);
        s.timeMs = (float) (mosh::moshfx::kOttTimeRefMs * timePct / 100.0);
        auto flat = s;
        flat.upward = flat.downward = 0.0f;
        const auto ref = processed (stim, flat), out = processed (stim, s);
        std::vector<double> g (stim.size(), std::nan (""));
        for (size_t seg = 0; seg < starts.size(); ++seg)
        {
            const auto from = starts[seg], to = seg + 1 < starts.size() ? starts[seg + 1] : stim.size();
            float settled = 0.0f;
            for (size_t i = from + (to - from) / 2; i < to; ++i)
                settled = std::max (settled, std::abs (ref.l[i]));
            for (size_t i = from; i < to; ++i)
                if (std::abs (ref.l[i]) > 0.4f * settled && std::abs (ref.l[i]) > 1.0e-9f)
                    g[i] = dbOf (std::abs ((double) out.l[i] / (double) ref.l[i]));
        }

        const size_t ats[2] = { starts[1], starts[2] }, lengths[2] = { starts[2] - starts[1], stim.size() - starts[2] };
        static const char* const which[2] = { "there", "back" };
        for (int t = 0; t < 2; ++t)
        {
            const auto& want = c[which[t]];
            const auto at = ats[t], len = lengths[t];
            const double start = medianIn (g, (double) at - 0.05 * 48000.0, (double) at);
            const double end = medianIn (g, (double) (at + len) - 0.1 * (double) len, (double) (at + len));
            worstEnd = std::max (worstEnd, std::abs (end - (double) want["endDb"]));
            if (! want.hasProperty ("t10to90Ms") || want["t10to90Ms"].isVoid())
                continue;
            auto crossing = [&] (double fraction)
            {
                const double target = start + fraction * (end - start);
                for (size_t i = at; i < at + len && i < g.size(); ++i)
                    if (std::isfinite (g[i]) && (end > start ? g[i] >= target : g[i] <= target))
                        return (double) (i - at) * 1000.0 / 48000.0;
                return std::nan ("");
            };
            const double got = crossing (0.9) - crossing (0.1), wanted = want["t10to90Ms"];
            const double pct = 100.0 * std::abs (got - wanted) / std::max (wanted, 1.0e-6);
            ++timed;
            if (! (pct <= worstPct))
            {
                worstPct = std::isfinite (pct) ? pct : 1.0e9;
                wherePct = bandName + " " + kind + " Time " + juce::String (timePct, 0) + " % " + which[t] + ": reference "
                           + juce::String (wanted, 2) + " ms, Mosh " + juce::String (got, 2) + " ms";
            }
        }
    }
    INFO ("worst 10-90 % time difference: " << worstPct << " % (" << wherePct << "); " << timed << " transitions; worst settled gain "
          << worstEnd << " dB");
    CHECK (timed >= 20);
    CHECK (worstPct < 15.0);
    CHECK (worstEnd < 0.5);
}

TEST_CASE ("Mosh OTT release: a fixed number of dB per millisecond, slower with Time", "[moshfx][ott][reference]")
{
    // After a loud tone stops, the held level falls at kOttReleaseDbPerMs * 120 / Time, and
    // while it is over the down threshold the cut eases off by that times the down slope.
    // One sample per block, so the meter's end-of-block gain is the gain trace.
    auto slopeDbPerMs = [] (int band, double hz, double timeMs)
    {
        auto s = isolate (full (0.0, 1.0), band);
        s.timeMs = (float) timeMs;
        OTTCore core;
        core.prepare (48000.0);
        auto loud = tone (hz, -6.0, 0.5);
        run (core, loud, s);
        Stereo quiet (4800);
        std::vector<double> gain;
        for (size_t i = 0; i < quiet.size(); ++i)
        {
            float* channels[2] = { quiet.l.data() + i, quiet.r.data() + i };
            core.processBlock (channels, 2, 1, s);
            gain.push_back (core.lastBlockMeter().gainDb[(size_t) band]);
        }
        // 20 ms in (the 10 ms power stage has let go) to 60 ms in.
        return (gain[2880] - gain[960]) / 40.0;
    };
    CHECK (slopeDbPerMs (1, 500.0, 120.0) == Catch::Approx (0.1341 * 0.99).epsilon (0.03));
    CHECK (slopeDbPerMs (0, 60.0, 120.0) == Catch::Approx (0.1341 * 0.999).epsilon (0.03));
    CHECK (slopeDbPerMs (2, 9000.0, 120.0) == Catch::Approx (0.2865 * 0.99).epsilon (0.03));
    CHECK (slopeDbPerMs (1, 500.0, 480.0) == Catch::Approx (0.1341 * 0.99 / 4.0).epsilon (0.03));
    CHECK (slopeDbPerMs (1, 500.0, 60.0) == Catch::Approx (0.1341 * 0.99 * 2.0).epsilon (0.03));
}

TEST_CASE ("Mosh OTT looks two samples ahead: the audio is delayed, the detector is not", "[moshfx][ott][reference]")
{
    const auto& ref = fixture ("reference-48k.json");
    REQUIRE (mosh::moshfx::kOttLookaheadSamples == 2);
    REQUIRE (OTTCore::latencySamples() == (int) ref["reportedLatencySamples"]);

    // An impulse comes out where the reference's does, at every Depth, Mix and block size.
    for (const double depth : { 0.0, 0.5, 1.0 })
        for (const int block : { 1, 3, 512 })
        {
            auto s = full();
            s.amount = (float) depth;
            Stereo io (256);
            io.l[0] = io.r[0] = 0.25f;
            OTTCore core;
            core.prepare (48000.0);
            run (core, io, s, block);
            size_t first = 0;
            while (first < io.size() && std::abs (io.l[first]) < 1.0e-6f) ++first;
            INFO ("Depth " << depth << ", block " << block);
            CHECK ((int) first == (int) ref["neutral"]["defaults"]["impulseFirstSample"]);
        }

    // One sample per block: the meter's level is the detector after this sample, and its
    // gain is what this block's output sample got. That output sample is the input from
    // two samples ago, so a hit's first samples leave already turned down by the detector
    // that has heard two more of them.
    auto s = isolate (full (0.0, 1.0), 1);
    auto flat = s;
    flat.upward = flat.downward = 0.0f;   // same path, no dynamics
    OTTCore core, flatCore;
    core.prepare (48000.0);
    flatCore.prepare (48000.0);
    auto in = tone (200.0, -6.0, 0.05);
    auto ref2 = in;
    std::vector<double> level, gain, ratio;
    for (size_t i = 0; i < in.size(); ++i)
    {
        float* channels[2] = { in.l.data() + i, in.r.data() + i };
        core.processBlock (channels, 2, 1, s);
        float* flatChannels[2] = { ref2.l.data() + i, ref2.r.data() + i };
        flatCore.processBlock (flatChannels, 2, 1, flat);
        level.push_back (dbOf (core.lastBlockMeter().peakEnvelope[1]));
        gain.push_back (core.lastBlockMeter().gainDb[1]);
        ratio.push_back (std::abs (ref2.l[i]) > 1.0e-4f ? dbOf (std::abs ((double) in.l[i] / (double) ref2.l[i])) : std::nan (""));
    }
    double worstLaw = 0.0, worstApplied = 0.0;
    int compared = 0;
    for (size_t i = 24; i < 480; ++i)
    {
        worstLaw = std::max (worstLaw, std::abs (gain[i] - mosh::moshfx::ottDynamicGainDb (1, level[i], 1.0, 0.0, 1.0, 0.0)));
        if (std::isfinite (ratio[i]))
        {
            worstApplied = std::max (worstApplied, std::abs (ratio[i] - gain[i]));
            ++compared;
        }
    }
    INFO ("gain vs the law at the detector now: " << worstLaw << " dB; applied vs metered: " << worstApplied << " dB over " << compared);
    CHECK (worstLaw < 1.0e-4);        // no prediction any more: the law at what was heard
    CHECK (compared > 300);
    CHECK (worstApplied < 0.01);      // and that gain lands on the delayed sample
}

TEST_CASE ("Mosh OTT: drum hits' sample peaks match the reference's (transients)", "[moshfx][ott][reference]")
{
    // tests/fixtures/ott/reference-48k.json "transients": the installed plugin measured with
    // tools/ott-measure --only transients on the same stimuli (TransientStimuli.h).
    auto* cases = fixture ("reference-48k.json")["transients"]["cases"].getArray();
    REQUIRE (cases != nullptr);
    REQUIRE (cases->size() == 8);
    double worstPeak = 0.0, worstOnset = 0.0;
    juce::String wherePeak, whereOnset;
    for (const auto& c : *cases)
    {
        const auto id = c["id"].toString();
        int which = -1;
        for (int k = 0; k < 4; ++k)
            if (id.startsWith (juce::String (ottmeasure::kHitName[k]) + "/")) which = k;
        REQUIRE (which >= 0);
        const double depthPct = id.fromLastOccurrenceOf ("depth", false, false).getDoubleValue();
        // The tool's knobs: Depth, Output 0 dB, everything else the plugin's defaults.
        const double thr[3] = { 100.0, 100.0, 100.0 }, g[3] = { 0.0, 0.0, 0.0 };
        auto s = settingsOf (depthPct, 100.0, 100.0, 100.0, thr, g);
        s.sanityClamp = false;
        const auto mono = ottmeasure::transientStimulus (which);
        Stereo io (mono.size());
        io.l = io.r = mono;
        const auto out = processed (io, s);
        const auto peaks = ottmeasure::transientPeaks (out.l);
        const double dPeak = std::abs (peaks.peakDb - (double) c["peakDb"]);
        const double dOnset = std::abs (peaks.onsetPeakDb - (double) c["onsetPeakDb"]);
        if (dPeak >= worstPeak) { worstPeak = dPeak; wherePeak = id + ": Mosh " + juce::String (peaks.peakDb, 2) + ", reference " + c["peakDb"].toString(); }
        if (dOnset >= worstOnset) { worstOnset = dOnset; whereOnset = id + ": Mosh " + juce::String (peaks.onsetPeakDb, 2) + ", reference " + c["onsetPeakDb"].toString(); }
    }
    INFO ("worst sample peak: " << worstPeak << " dB (" << wherePeak << "); worst onset peak: " << worstOnset << " dB (" << whereOnset << ")");
    CHECK (worstPeak <= 0.25);
    CHECK (worstOnset <= 0.25);
}

TEST_CASE ("Mosh OTT smooths a moved knob over 20 ms instead of stepping the audio", "[moshfx][ott]")
{
    // Output, In gain, Depth, Mix and the band gains glide (a one-pole of 20 ms on the
    // amplitude); the first block after prepare starts AT its settings.
    auto envelopeDb = [] (const Stereo& x, double atSeconds)
    {
        // peak over one 500 Hz cycle (96 samples) starting there
        const auto from = (size_t) (atSeconds * 48000.0);
        double p = 0.0;
        for (size_t i = from; i < from + 96; ++i)
            p = std::max (p, std::abs ((double) x.l[i]));
        return dbOf (p);
    };
    auto off = full (0.0, 0.0);
    off.amount = 0.0f;                           // the crossover alone: unity
    OTTCore core;
    core.prepare (48000.0);
    auto first = tone (500.0, -20.0, 0.5);
    run (core, first, off);
    CHECK (envelopeDb (first, 0.02) == Catch::Approx (-20.0).margin (0.05));     // no fade-in: it started at its settings

    auto quieter = off;
    quieter.outputDb = -12.0f;
    auto second = tone (500.0, -20.0, 0.5);
    run (core, second, quieter);
    // Amplitude goes 1 -> 0.251 as 0.251 + 0.749 exp (-t / 20 ms).
    auto expectedDb = [] (double ms) { return -20.0 + dbOf (0.2512 + 0.7488 * std::exp (-ms / 20.0)); };
    CHECK (envelopeDb (second, 0.0) > -21.0);                                    // not a step: barely moved in the first 2 ms
    CHECK (envelopeDb (second, 0.019) == Catch::Approx (expectedDb (20.0)).margin (0.4));
    CHECK (envelopeDb (second, 0.059) == Catch::Approx (expectedDb (60.0)).margin (0.3));
    CHECK (envelopeDb (second, 0.4) == Catch::Approx (-32.0).margin (0.05));     // and it arrives

    // Depth glides too: with the dynamics off, raising it brings the makeup in gradually.
    auto deep = quieter;
    deep.amount = 1.0f;
    auto third = tone (500.0, -20.0, 0.5);
    run (core, third, deep);
    CHECK (envelopeDb (third, 0.0) < -31.0);
    CHECK (envelopeDb (third, 0.4) == Catch::Approx (-32.0 + 3.637 + 5.7).margin (0.05));

    // The glide is per sample, so a knob moved mid-stream still gives the same audio at any block size.
    auto moved = [&] (int block)
    {
        OTTCore c;
        c.prepare (48000.0);
        auto a = tone (500.0, -20.0, 0.25), b = tone (500.0, -20.0, 0.25);
        run (c, a, off, block);
        run (c, b, deep, block);
        return b.l;
    };
    CHECK (moved (64) == moved (4800));
}

TEST_CASE ("Mosh OTT glides Upward, Downward and the band thresholds too: a moved law knob never steps a band's gain",
           "[moshfx][ott]")
{
    // The knobs the gain law reads. Stepped, a quiet band at Depth 1 / Upward 1 loses about
    // 20 dB of lift in ONE sample when Upward goes to 0 (a click); gliding, the level has
    // moved by a tenth of that after 2 ms.
    struct Move { const char* what; double levelDb; OTTSettings from, to; };
    std::vector<Move> moves;
    {
        Move m { "Upward 1 -> 0 on a quiet band", -70.0, full(), full() };
        m.to.upward = 0.0f;
        moves.push_back (m);
    }
    {
        Move m { "mid threshold 0 -> -24 dB on a quiet band", -70.0, full(), full() };
        m.to.midThresholdDb = -24.0f;
        moves.push_back (m);
    }
    {
        Move m { "Downward 1 -> 0 on a loud band", -6.0, full(), full() };
        m.to.downward = 0.0f;
        moves.push_back (m);
    }

    for (const auto& m : moves)
    {
        INFO (m.what);
        OTTCore core;
        core.prepare (48000.0);
        auto before = tone (500.0, m.levelDb, 1.0);      // 500 cycles: the next buffer carries on in phase
        run (core, before, m.from);
        auto after = tone (500.0, m.levelDb, 1.0);
        run (core, after, m.to);

        auto peakDb = [] (const std::vector<float>& x, size_t from, size_t n)
        {
            double p = 0.0;
            for (size_t i = from; i < from + n; ++i)
                p = std::max (p, std::abs ((double) x[i]));
            return dbOf (p);
        };
        const double settledBefore = peakDb (before.l, before.size() - 96, 96);
        const double settledAfter = peakDb (after.l, after.size() - 96, 96);
        // The move is a big one (else nothing below proves a glide)...
        REQUIRE (std::abs (settledAfter - settledBefore) > 8.0);
        // ...it arrives where a core that started at the new settings sits...
        const auto fresh = processed (tone (500.0, m.levelDb, 1.0), m.to);
        CHECK (settledAfter == Catch::Approx (peakDb (fresh.l, fresh.size() - 96, 96)).margin (0.1));
        // ...and it gets there gradually: one cycle (2 ms) in, the level has covered under a
        // quarter of the way (a 20 ms one-pole has moved its knob 10 % by then; a step is 100 %).
        const double firstCycle = peakDb (after.l, 0, 96);
        CHECK (std::abs (firstCycle - settledBefore) < 0.25 * std::abs (settledAfter - settledBefore));
        // No sample-to-sample jump across the move beyond what the tone itself does.
        auto largestStep = [] (const std::vector<float>& x, size_t from, size_t to, double prev)
        {
            double step = 0.0;
            for (size_t i = from; i < to; ++i)
            {
                step = std::max (step, std::abs ((double) x[i] - prev));
                prev = (double) x[i];
            }
            return step;
        };
        const double toneStep = largestStep (before.l, before.size() - 960, before.size(), (double) before.l[before.size() - 961]);
        const double moveStep = largestStep (after.l, 0, 96, (double) before.l.back());
        CHECK (moveStep < 1.5 * toneStep);
    }

    // Per sample, so the same audio at any block size with these knobs moved mid-stream.
    auto moved = [&] (int block)
    {
        OTTCore c;
        c.prepare (48000.0);
        auto a = tone (500.0, -40.0, 0.25), b = tone (500.0, -40.0, 0.25);
        auto to = full (0.3, 0.4);
        to.lowThresholdDb = 6.0f;
        to.midThresholdDb = -12.0f;
        to.highThresholdDb = 9.0f;
        run (c, a, full(), block);
        run (c, b, to, block);
        return b.l;
    };
    const auto wholeBlock = moved (12000);
    CHECK (moved (1) == wholeBlock);
    CHECK (moved (64) == wholeBlock);
    CHECK (moved (4096) == wholeBlock);
}

// ── Stereo link ──────────────────────────────────────────────────────────────────────
TEST_CASE ("Mosh OTT is stereo-linked on mean power, as measured", "[moshfx][ott][reference]")
{
    auto* cases = fixture ("reference-48k.json")["link"]["cases"].getArray();
    REQUIRE (cases != nullptr);
    REQUIRE (cases->size() == 9);
    for (const auto& c : *cases)
    {
        const auto id = c["id"].toString();
        INFO (id);
        const bool down = id.startsWith ("down");
        const auto s = isolate (full (down ? 0.0 : 1.0, down ? 1.0 : 0.0), 1);
        const double aL = ampOf (c["leftDb"]), aR = ampOf (c["rightDb"]) * ((bool) c["rightInverted"] ? -1.0 : 1.0);
        Stereo io (96000);
        for (size_t i = 0; i < io.size(); ++i)
        {
            const double sn = std::sin (kTwoPi * 500.0 * (double) i / 48000.0);
            io.l[i] = (float) (aL * sn);
            io.r[i] = (float) (aR * sn);
        }
        const auto out = processed (io, s);
        const auto w = wholeCycles (500.0, 14400);
        if (! c["leftGainDb"].isVoid())
            CHECK (dbOf (std::abs (component (out.l, io.size() - w, w, 500.0))) - (double) c["leftDb"] == Catch::Approx ((double) c["leftGainDb"]).margin (0.1));
        if (! c["rightGainDb"].isVoid())
            CHECK (dbOf (std::abs (component (out.r, io.size() - w, w, 500.0))) - (double) c["rightDb"] == Catch::Approx ((double) c["rightGainDb"]).margin (0.1));
    }

    // One channel alone is not the same as both: a mono buffer reads its own power, a
    // stereo one the mean, so a tone on one side only reads 3 dB lower.
    OTTCore mono, stereo;
    mono.prepare (48000.0);
    stereo.prepare (48000.0);
    auto a = tone (500.0, -14.0, 0.5), b = tone (500.0, -14.0, 0.5);
    std::fill (b.r.begin(), b.r.end(), 0.0f);
    float* one[1] = { a.l.data() };
    mono.processBlock (one, 1, (int) a.size(), full());
    float* two[2] = { b.l.data(), b.r.data() };
    stereo.processBlock (two, 2, (int) b.size(), full());
    CHECK (dbOf (mono.lastBlockMeter().peakEnvelope[1]) - dbOf (stereo.lastBlockMeter().peakEnvelope[1]) == Catch::Approx (3.01).margin (0.02));
}

// ── Rate, block size, silence, bad input ─────────────────────────────────────────────
TEST_CASE ("Mosh OTT behaves the same at 44.1, 48 and 96 kHz", "[moshfx][ott][reference]")
{
    for (const double level : { -14.0, -60.0 })
    {
        const double at48 = steadyGainDb (full(), { 500.0 }, level, 1.0, 48000.0);
        CHECK (steadyGainDb (full(), { 500.0 }, level, 1.0, 44100.0) == Catch::Approx (at48).margin (0.05));
        CHECK (steadyGainDb (full(), { 500.0 }, level, 1.0, 96000.0) == Catch::Approx (at48).margin (0.05));
    }
    auto depth0 = full (0.0, 0.0);
    depth0.amount = 0.0f;
    for (const double rate : { 44100.0, 48000.0, 96000.0 })
    {
        INFO (rate);
        CHECK (steadyGainDb (isolate (depth0, 0), { mosh::moshfx::kOttCrossoverHz[0] }, -20.0, 1.0, rate) == Catch::Approx (-6.02).margin (0.02));
        CHECK (steadyGainDb (isolate (depth0, 1), { mosh::moshfx::kOttCrossoverHz[1] }, -20.0, 1.0, rate) == Catch::Approx (-6.02).margin (0.02));
        // The release, in dB per millisecond.
        OTTCore core;
        core.prepare (rate);
        auto s = isolate (full (0.0, 1.0), 1);
        auto loud = tone (500.0, -6.0, 0.5, rate);
        run (core, loud, s);
        Stereo quiet ((size_t) (0.08 * rate));
        std::vector<double> gain;
        for (size_t i = 0; i < quiet.size(); ++i)
        {
            float* channels[2] = { quiet.l.data() + i, quiet.r.data() + i };
            core.processBlock (channels, 2, 1, s);
            gain.push_back (core.lastBlockMeter().gainDb[1]);
        }
        const auto a = (size_t) (0.02 * rate), b = (size_t) (0.06 * rate);
        CHECK ((gain[b] - gain[a]) / 40.0 == Catch::Approx (0.1341 * 0.99).epsilon (0.03));
    }
}

TEST_CASE ("Mosh OTT output does not depend on the block size", "[moshfx][ott][reference]")
{
    const auto in = programme (48000);
    auto s = full();
    s.lowGainDb = 2.0f;
    s.mix = 0.8f;
    s.inGainDb = 3.0f;
    const auto whole = processed (in, s, 48000.0, 48000);
    for (const int block : { 1, 64, 512, 4096 })
    {
        INFO ("block " << block);
        const auto out = processed (in, s, 48000.0, block);
        CHECK (out.l == whole.l);      // bit for bit
        CHECK (out.r == whole.r);
    }
    // And it did something (else equal outputs prove nothing).
    double diff = 0.0;
    for (size_t i = 0; i < in.size(); ++i)
        diff = std::max (diff, std::abs ((double) whole.l[i] - (double) in.l[i]));
    CHECK (diff > 0.05);
}

TEST_CASE ("Mosh OTT: silence stays silence, bad samples and settings never escape", "[moshfx][ott][reference]")
{
    // Silence in: exact silence out, at full Depth (where the upward gain sits on its ceiling).
    const auto quiet = processed (Stereo (48000), full());
    CHECK (std::all_of (quiet.l.begin(), quiet.l.end(), [] (float v) { return v == 0.0f; }));

    // After a burst the tail decays to exact zero in the output: never a denormal float.
    OTTCore core;
    core.prepare (48000.0);
    auto burst = programme (9600);
    run (core, burst, full());
    Stereo tail (4 * 48000);
    run (core, tail, full());
    bool finite = true, subnormal = false;
    for (auto v : tail.l)
    {
        finite = finite && std::isfinite (v);
        subnormal = subnormal || std::fpclassify (v) == FP_SUBNORMAL;
    }
    CHECK (finite);
    CHECK_FALSE (subnormal);
    CHECK (std::all_of (tail.l.end() - 48000, tail.l.end(), [] (float v) { return v == 0.0f; }));
    CHECK (std::all_of (tail.r.end() - 48000, tail.r.end(), [] (float v) { return v == 0.0f; }));

    // NaN and infinity in the input become silence for that sample; the core carries on.
    auto dirty = tone (500.0, -20.0, 1.0);
    dirty.l[100] = std::numeric_limits<float>::quiet_NaN();
    dirty.r[200] = std::numeric_limits<float>::infinity();
    dirty.l[300] = -std::numeric_limits<float>::infinity();
    const auto cleaned = processed (dirty, full());
    CHECK (std::all_of (cleaned.l.begin(), cleaned.l.end(), [] (float v) { return std::isfinite (v); }));
    CHECK (std::all_of (cleaned.r.begin(), cleaned.r.end(), [] (float v) { return std::isfinite (v); }));
    const auto clean = processed (tone (500.0, -20.0, 1.0), full());
    CHECK (peakOf (cleaned.l, 24000) == Catch::Approx (peakOf (clean.l, 24000)).epsilon (0.01));

    // Settings that are not numbers fall back to something harmless.
    OTTSettings bad = full();
    bad.amount = bad.timeMs = bad.upward = bad.downward = bad.mix = bad.outputDb = bad.inGainDb = bad.lowGainDb
        = bad.midThresholdDb = std::numeric_limits<float>::quiet_NaN();
    const auto survived = processed (tone (500.0, -20.0, 0.25), bad);
    CHECK (std::all_of (survived.l.begin(), survived.l.end(), [] (float v) { return std::isfinite (v); }));
    CHECK (peakOf (survived.l) <= mosh::moshfx::kOttSanityClamp);
}

// ── Depth 0, Mix, and the output guard ───────────────────────────────────────────────
TEST_CASE ("Mosh OTT at Depth 0 is the crossover alone: unity, band gains and Output still apply", "[moshfx][ott][reference]")
{
    OTTSettings off;            // the plugin's state-less defaults, Depth down
    off.amount = 0.0f;
    for (const double hz : { 30.0, 88.31, 500.0, 2500.18, 12000.0 })
    {
        INFO (hz);
        CHECK (steadyGainDb (off, { hz }, -6.0, 1.0) == Catch::Approx (-1.0).margin (0.02));      // Output -1 dB, nothing else
    }
    auto trimmed = off;
    trimmed.lowGainDb = 6.0f;
    // The band gain still applies: +6 dB on the low band, which holds 0.987 of a 30 Hz tone.
    const double lowShare = 1.0 / (1.0 + std::pow (30.0 / mosh::moshfx::kOttCrossoverHz[0], 4.0));
    CHECK (steadyGainDb (trimmed, { 30.0 }, -20.0, 1.0) == Catch::Approx (dbOf (1.0 + (ampOf (6.0) - 1.0) * lowShare) - 1.0).margin (0.02));
    CHECK (steadyGainDb (trimmed, { 12000.0 }, -20.0, 1.0) == Catch::Approx (-1.0).margin (0.02));

    // No separate path: a Depth just above 0 is the same audio to within its tiny gain
    // change. (An output-only shortcut at Depth 0 would differ by the crossover's phase:
    // at 88 Hz that is a sign flip, a difference of twice the signal.)
    auto barely = off;
    barely.amount = 0.0002f;
    Stereo in (24000);
    for (size_t i = 0; i < in.size(); ++i)
        in.l[i] = in.r[i] = (float) (0.2 * std::sin (kTwoPi * 88.31 * (double) i / 48000.0) + 0.2 * std::sin (kTwoPi * 2500.18 * (double) i / 48000.0));
    const auto a = processed (in, off), b = processed (in, barely);
    double diff = 0.0, fromInput = 0.0;
    for (size_t i = 12000; i < in.size(); ++i)
    {
        diff = std::max (diff, std::abs ((double) a.l[i] - (double) b.l[i]));
        fromInput = std::max (fromInput, std::abs ((double) a.l[i] - 0.891 * (double) in.l[i]));
    }
    CHECK (diff < 0.001);
    CHECK (fromInput > 0.2);     // the Depth 0 output is NOT the input scaled: it went through the crossover
}

TEST_CASE ("Mosh OTT Mix blends against the recombined bands, so it never combs", "[moshfx][ott][reference]")
{
    // Dynamics off: the processed path is a fixed gain per band, in phase with the
    // unprocessed bands' sum. Half Mix is then exactly half way in amplitude, at every
    // frequency, including the crossover frequencies where the raw input is out of phase
    // with the bands' sum (a blend against the raw input would dip or cancel there).
    auto wet = full (0.0, 0.0), half = wet, dry = wet;
    half.mix = 0.5f;
    dry.mix = 0.0f;
    for (const double hz : { 30.0, 60.0, 88.31, 130.0, 500.0, 1800.0, 2500.18, 3500.0, 12000.0 })
    {
        INFO (hz);
        const double g = ampOf (steadyGainDb (wet, { hz }, -30.0, 1.0));
        CHECK (g > 2.5);
        CHECK (steadyGainDb (half, { hz }, -30.0, 1.0) == Catch::Approx (dbOf ((1.0 + g) / 2.0)).margin (0.03));
        CHECK (steadyGainDb (dry, { hz }, -30.0, 1.0) == Catch::Approx (0.0).margin (0.02));
    }
    // Mix 0 is the Depth 0 signal: the unprocessed bands recombined.
    auto depth0 = wet;
    depth0.amount = 0.0f;
    const auto in = programme (24000);
    const auto a = processed (in, dry), b = processed (in, depth0);
    double diff = 0.0;
    for (size_t i = 0; i < in.size(); ++i)
        diff = std::max (diff, std::abs ((double) a.l[i] - (double) b.l[i]));
    CHECK (diff < 1.0e-6);
}

TEST_CASE ("Mosh OTT passes overs: no clamp at full scale, a fault guard at +12 dBFS", "[moshfx][ott][reference]")
{
    // A full-scale mid tone with the dynamics off comes out at the measured peak (2.934),
    // not at 0.999, and the meter says the output went over.
    OTTCore core;
    core.prepare (48000.0);
    auto mid = tone (500.0, 0.0, 1.0);
    run (core, mid, full (0.0, 0.0));
    const double measured = fixture ("reference-48k.json")["gains"]["fullScaleToneOutputPeak"];
    CHECK (measured == Catch::Approx (2.934).margin (0.001));
    CHECK (peakOf (mid.l, 24000) == Catch::Approx (measured).epsilon (0.005));
    CHECK (core.lastBlockMeter().clipped);

    // A full-scale LOW tone would reach +13.9 dBFS (4.95): held at 4.0 exactly.
    const auto low = processed (tone (30.0, 0.0, 1.0), full (0.0, 0.0));
    CHECK (peakOf (low.l, 24000) == mosh::moshfx::kOttSanityClamp);
    // Measurement only: with the guard off the tool sees the plugin-like 4.95.
    auto unguarded = full (0.0, 0.0);
    unguarded.sanityClamp = false;
    CHECK (dbOf (peakOf (processed (tone (30.0, 0.0, 1.0), unguarded).l, 24000)) == Catch::Approx (13.9).margin (0.1));

    // The over flag is per block: a quiet block after a hot one is not flagged (a moment
    // of silence between them, for the hot tone's abrupt end to ring out of the filters).
    Stereo gap (4800);
    run (core, gap, full (0.0, 0.0));
    auto soft = tone (500.0, -40.0, 0.1);
    run (core, soft, full (0.0, 0.0), (int) soft.size());
    CHECK_FALSE (core.lastBlockMeter().clipped);
}

// ── The live meter ───────────────────────────────────────────────────────────────────
TEST_CASE ("Mosh OTT block meter: a loud band is cut, a quiet band is lifted, by the law", "[moshfx][ott][live-meter]")
{
    // Re-specified for the measured DSP: the meter's level is the detector's (a sine reads
    // as its peak, after the 3.64 dB pre gain at full Depth) and its gain is the law at
    // that level.
    const auto s = full();
    OTTCore loudCore;
    loudCore.prepare (48000.0);
    auto loud = tone (500.0, -6.0, 1.0);
    run (loudCore, loud, s, 256);
    const auto& lm = loudCore.lastBlockMeter();
    CHECK (lm.dynamicsRan);
    const double loudLevel = dbOf (lm.peakEnvelope[1]);
    CHECK (loudLevel == Catch::Approx (-6.0 + 3.637).margin (0.05));
    CHECK (lm.gainDb[1] < -20.0);
    CHECK (lm.gainDb[1] == Catch::Approx (mosh::moshfx::ottDynamicGainDb (1, loudLevel, 1.0, 1.0, 1.0, 0.0)).margin (0.05));
    CHECK_FALSE (lm.clipped);

    OTTCore quietCore;
    quietCore.prepare (48000.0);
    auto quiet = tone (500.0, -60.0, 1.0);
    run (quietCore, quiet, s, 256);
    const auto& qm = quietCore.lastBlockMeter();
    const double quietLevel = dbOf (qm.peakEnvelope[1]);
    CHECK (quietLevel == Catch::Approx (-60.0 + 3.637).margin (0.05));
    CHECK (qm.gainDb[1] > 10.0);
    CHECK (qm.gainDb[1] == Catch::Approx (mosh::moshfx::ottDynamicGainDb (1, quietLevel, 1.0, 1.0, 1.0, 0.0)).margin (0.05));
    CHECK_FALSE (qm.clipped);
    // The high band hears next to nothing and sits on the ceiling.
    CHECK (qm.gainDb[2] == Catch::Approx (36.0).margin (0.01));
}

TEST_CASE ("Mosh OTT block meter: Depth 0 reports no dynamics; the over flag is per block", "[moshfx][ott][live-meter]")
{
    OTTSettings settings;
    settings.amount = 0.0f;
    settings.outputDb = 0.0f;

    OTTCore core;
    core.prepare (48000.0);
    auto hot = tone (440.0, 3.5, 0.1);     // 1.5 peak
    run (core, hot, settings, (int) hot.size());
    CHECK (core.lastBlockMeter().clipped);
    CHECK_FALSE (core.lastBlockMeter().dynamicsRan);
    CHECK (core.lastBlockMeter().gainDb[0] == 0.0f);
    CHECK (core.lastBlockMeter().peakEnvelope[1] == 0.0f);
    // Re-specified: the over is reported and PASSED (it used to be clamped at 0.999).
    CHECK (peakOf (hot.l, 2400) == Catch::Approx (1.5).epsilon (0.01));

    auto soft = tone (440.0, -14.0, 0.1);
    run (core, soft, settings, (int) soft.size());
    CHECK_FALSE (core.lastBlockMeter().clipped);
}

TEST_CASE ("Mosh OTT block meter: gainDb excludes the band gain, the pre gain and the makeup", "[moshfx][ott][live-meter]")
{
    // The panel's gain bars show the DYNAMIC movement only (docs/02_MOSHOPS_CONTRACT.md,
    // plugin_meters moshOTT). The band gains act after detection, so the detector levels
    // are the same with or without them and gainDb must be too.
    const auto plain = full();
    auto trimmed = plain;
    trimmed.lowGainDb = 6.0f;
    trimmed.midGainDb = -4.0f;
    trimmed.highGainDb = 3.0f;

    auto make = []
    {
        Stereo io (24000);
        for (size_t i = 0; i < io.size(); ++i)
            io.l[i] = io.r[i] = (float) (0.5 * std::sin (kTwoPi * 60.0 * (double) i / 48000.0) + 0.1 * std::sin (kTwoPi * 1000.0 * (double) i / 48000.0)
                                         + 0.02 * std::sin (kTwoPi * 8000.0 * (double) i / 48000.0));
        return io;
    };
    auto x = make(), y = make();
    OTTCore p, t;
    p.prepare (48000.0);
    t.prepare (48000.0);
    run (p, x, plain, (int) x.size());
    run (t, y, trimmed, (int) y.size());

    double diff = 0.0;
    for (size_t i = 0; i < x.size(); ++i)
        diff = std::max (diff, std::abs ((double) x.l[i] - (double) y.l[i]));
    CHECK (diff > 1.0e-3);     // the band gains really were applied to the audio
    for (size_t b = 0; b < 3; ++b)
    {
        CHECK (t.lastBlockMeter().peakEnvelope[b] == p.lastBlockMeter().peakEnvelope[b]);
        CHECK (t.lastBlockMeter().gainDb[b] == p.lastBlockMeter().gainDb[b]);
    }
    // With the dynamics off the bands still gain 9.3..13.9 dB (pre gain and makeup), and
    // the meter says 0: none of that is "movement".
    OTTCore still;
    still.prepare (48000.0);
    auto z = make();
    run (still, z, full (0.0, 0.0), (int) z.size());
    for (size_t b = 0; b < 3; ++b)
        CHECK (still.lastBlockMeter().gainDb[b] == 0.0f);
}

// ── Old projects ─────────────────────────────────────────────────────────────────────
TEST_CASE ("Mosh OTT at the old defaults stays mild: the level rise is bounded", "[moshfx][ott]")
{
    // Re-specified from "conservative by default". A project saved before the measured DSP
    // carries Depth 0.12 and Output -1 dB and now gets the new sound at those positions.
    // What that does to a steady tone, per band and level (output over input, dB):
    const OTTSettings defaults;
    REQUIRE (defaults.amount == 0.12f);
    REQUIRE (defaults.outputDb == -1.0f);
    REQUIRE (defaults.upward == 1.0f);
    REQUIRE (defaults.downward == 1.0f);
    static const double hz[3] = { 60.0, 500.0, 12000.0 };
    double worstRiseLoud = -100.0, worstRiseQuiet = -100.0, deepestCut = 100.0;
    for (int b = 0; b < 3; ++b)
        for (double level = -60.0; level <= 0.0; level += 10.0)
        {
            const double g = steadyGainDb (defaults, { hz[b] }, level, 1.0);
            (level >= -40.0 ? worstRiseLoud : worstRiseQuiet) = std::max (level >= -40.0 ? worstRiseLoud : worstRiseQuiet, g);
            deepestCut = std::min (deepestCut, g);
        }
    INFO ("largest rise at -40 dBFS and above: " << worstRiseLoud << " dB; at -50 and -60 dBFS: " << worstRiseQuiet
          << " dB; deepest cut: " << deepestCut << " dB");
    CHECK (worstRiseLoud < 1.75);
    CHECK (worstRiseLoud > 1.0);       // it is a rise: the makeup at Depth 0.12
    CHECK (worstRiseQuiet < 3.5);
    CHECK (deepestCut > -3.5);
    // A full-scale tone still comes out under full scale at the old defaults.
    CHECK (peakOf (processed (tone (500.0, 0.0, 1.0), defaults).l, 24000) < 1.0);

    // And full Depth is a much bigger change than the old defaults.
    const double quietAtDefaults = steadyGainDb (defaults, { 500.0 }, -60.0, 1.0), quietAtFull = steadyGainDb (full(), { 500.0 }, -60.0, 1.0);
    CHECK (quietAtFull > quietAtDefaults + 15.0);
}
