#include <catch2/catch_test_macros.hpp>
#include <catch2/catch_approx.hpp>

#include "plugins/moshfx/MoshFxDsp.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <numeric>
#include <vector>

namespace
{
    constexpr double kSampleRate = 48000.0;
    constexpr double kPi = 3.14159265358979323846;

    std::vector<float> sine (double hz, int samples, float gain = 0.3f)
    {
        std::vector<float> out ((size_t) samples);
        double phase = 0.0;
        const double inc = 2.0 * kPi * hz / kSampleRate;
        for (auto& s : out)
        {
            s = gain * (float) std::sin (phase);
            phase += inc;
        }
        return out;
    }

    std::vector<float> noise (int samples)
    {
        std::vector<float> out ((size_t) samples);
        uint32_t state = 0x12345678u;
        for (auto& s : out)
        {
            state = state * 1664525u + 1013904223u;
            const auto v = (int) ((state >> 8) & 0xffffu) - 32768;
            s = (float) v / 32768.0f * 0.1f;
        }
        return out;
    }

    double rmsDiff (const std::vector<float>& a, const std::vector<float>& b)
    {
        double sum = 0.0;
        for (size_t i = 0; i < a.size(); ++i)
        {
            const auto d = (double) a[i] - (double) b[i];
            sum += d * d;
        }
        return std::sqrt (sum / (double) a.size());
    }

    double peak (const std::vector<float>& a)
    {
        double p = 0.0;
        for (auto s : a)
            p = std::max (p, std::abs ((double) s));
        return p;
    }
}

// Mosh AutoTune's engine is covered by test_retune_core.cpp and test_retune_shifter.cpp.

TEST_CASE ("Mosh OTT is conservative by default and stronger at high amount", "[moshfx][ott]")
{
    auto input = sine (110.0, 8192, 0.55f);
    for (size_t i = 0; i < input.size(); ++i)
        input[i] *= (i % 512 < 32) ? 1.7f : 0.35f;

    std::vector<float> defaults = input;
    mosh::moshfx::OTTSettings subtle;
    mosh::moshfx::OTTCore subtleCore;
    subtleCore.prepare (kSampleRate);
    subtleCore.processBlock (defaults.data(), (int) defaults.size(), subtle);

    std::vector<float> pushed = input;
    mosh::moshfx::OTTSettings heavy = subtle;
    heavy.amount = 0.85f;
    heavy.downward = 0.8f;
    heavy.upward = 0.6f;
    mosh::moshfx::OTTCore heavyCore;
    heavyCore.prepare (kSampleRate);
    heavyCore.processBlock (pushed.data(), (int) pushed.size(), heavy);

    CHECK (peak (defaults) <= 1.0);
    CHECK (peak (pushed) <= 1.0);
    CHECK (rmsDiff (input, defaults) < 0.08);
    CHECK (rmsDiff (input, pushed) > rmsDiff (input, defaults) * 1.5);
}

namespace
{
    // The OTT band gain law (MoshOTTDsp.cpp ottGainDb) with the static trim removed,
    // restated here so the meter's gainDb is checked against the documented curve.
    double ottDynamicGainDb (double levelDb, double amount, double upward, double downward)
    {
        double g = 0.0;
        if (levelDb > -20.0)
            g += ((-20.0 + (levelDb + 20.0) / 4.0) - levelDb) * downward * amount;
        if (levelDb > -76.0 && levelDb < -38.0)
            g += std::min (18.0, (-38.0 - levelDb) * 0.45) * upward * amount;
        return g;
    }
}

TEST_CASE ("Mosh OTT block meter: a loud band is cut, a quiet band is lifted", "[moshfx][ott][live-meter]")
{
    mosh::moshfx::OTTSettings settings;
    settings.amount = 1.0f;

    // Loud low band: 110 Hz at 0.8 sits well above -20 dB in the low band.
    auto loud = sine (110.0, 48000, 0.8f);
    mosh::moshfx::OTTCore loudCore;
    loudCore.prepare (kSampleRate);
    loudCore.processBlock (loud.data(), (int) loud.size(), settings);
    const auto& lm = loudCore.lastBlockMeter();
    CHECK (lm.dynamicsRan);
    const double loudLevel = 20.0 * std::log10 ((double) lm.peakEnvelope[0]);
    CHECK (loudLevel > -20.0);
    CHECK (lm.gainDb[0] < -1.0);   // downward: a cut
    // The gain at the end of the block follows the band law at the envelope's level
    // (a steady tone: the final envelope sits within its ripple of the block peak).
    CHECK (std::abs (lm.gainDb[0] - ottDynamicGainDb (loudLevel, 1.0, settings.upward, settings.downward)) < 0.6);

    // Quiet low band: 110 Hz at 0.003 (about -50 dB) is inside the upward window.
    auto quiet = sine (110.0, 48000, 0.003f);
    mosh::moshfx::OTTCore quietCore;
    quietCore.prepare (kSampleRate);
    quietCore.processBlock (quiet.data(), (int) quiet.size(), settings);
    const auto& qm = quietCore.lastBlockMeter();
    const double quietLevel = 20.0 * std::log10 ((double) qm.peakEnvelope[0]);
    CHECK (quietLevel < -38.0);
    CHECK (quietLevel > -76.0);
    CHECK (qm.gainDb[0] > 0.5);    // upward: a lift
    CHECK (std::abs (qm.gainDb[0] - ottDynamicGainDb (quietLevel, 1.0, settings.upward, settings.downward)) < 0.6);
    CHECK_FALSE (qm.clipped);
}

TEST_CASE ("Mosh OTT block meter: clamp and amount-zero reporting", "[moshfx][ott][live-meter]")
{
    mosh::moshfx::OTTSettings settings;
    settings.amount = 0.0f;   // trim and limit only
    settings.outputDb = 0.0f;

    auto hot = sine (440.0, 4800, 1.5f);
    mosh::moshfx::OTTCore core;
    core.prepare (kSampleRate);
    core.processBlock (hot.data(), (int) hot.size(), settings);
    CHECK (core.lastBlockMeter().clipped);
    CHECK_FALSE (core.lastBlockMeter().dynamicsRan);
    CHECK (core.lastBlockMeter().gainDb[0] == 0.0f);
    CHECK (core.lastBlockMeter().peakEnvelope[1] == 0.0f);

    // The next block is metered from scratch: a quiet block does not inherit the clamp.
    auto soft = sine (440.0, 4800, 0.2f);
    core.processBlock (soft.data(), (int) soft.size(), settings);
    CHECK_FALSE (core.lastBlockMeter().clipped);
}

TEST_CASE ("Mosh X-FDBK detects and optionally suppresses a narrowband squeal", "[moshfx][xfeedback]")
{
    auto input = noise (8192);
    auto squeal = sine (2600.0, 8192, 0.35f);
    for (size_t i = 0; i < input.size(); ++i)
        input[i] += squeal[i];

    mosh::moshfx::XFeedbackSettings settings;
    settings.sensitivity = 0.85f;
    settings.maxCuts = 2;
    settings.maxDepthDb = 24.0f;

    const auto candidates = mosh::moshfx::detectFeedbackCandidates (input.data(), (int) input.size(), kSampleRate, settings);
    REQUIRE_FALSE (candidates.empty());
    CHECK (candidates.front().frequencyHz == Catch::Approx (2600.0).margin (80.0));

    std::vector<float> disabled = input;
    mosh::moshfx::XFeedbackCore idle;
    idle.prepare (kSampleRate);
    settings.autoSuppress = false;
    const auto idleState = idle.processBlock (disabled.data(), (int) disabled.size(), settings);
    CHECK (idleState.numActive == 0);
    CHECK (rmsDiff (input, disabled) < 1.0e-6);

    std::vector<float> suppressed = input;
    mosh::moshfx::XFeedbackCore active;
    active.prepare (kSampleRate);
    settings.autoSuppress = true;
    const auto activeState = active.processBlock (suppressed.data(), (int) suppressed.size(), settings);
    REQUIRE (activeState.numActive > 0);
    auto silence = std::vector<float> (2048, 0.0f);
    const auto releasedState = active.processBlock (silence.data(), (int) silence.size(), settings);
    REQUIRE (releasedState.numActive > 0);
    CHECK (releasedState.activeCuts[0].depthDb < activeState.activeCuts[0].depthDb);

    const auto before = mosh::moshfx::goertzelMagnitude (input.data(), (int) input.size(), kSampleRate, 2600.0);
    const auto after = mosh::moshfx::goertzelMagnitude (suppressed.data(), (int) suppressed.size(), kSampleRate, 2600.0);
    CHECK (after < before * 0.45);
    CHECK (peak (suppressed) <= 1.0);
}

TEST_CASE ("Mosh X-FDBK notch state persists across blocks (no per-block reset transient)", "[moshfx][xfeedback]")
{
    // A continuous squeal processed block-by-block. If the notch filter resets its
    // state every block, the start of each block rings up from zero and leaks the
    // tone for the filter's settling time — a periodic transient at the block rate.
    // With persistent state, suppression is uniform across a block.
    const int N = 1024;
    const int blocks = 6;
    auto full = noise (N * blocks);
    auto squeal = sine (2600.0, N * blocks, 0.45f);
    for (size_t i = 0; i < full.size(); ++i)
        full[i] += squeal[i];

    mosh::moshfx::XFeedbackSettings settings;
    settings.sensitivity = 0.9f;
    settings.maxCuts = 1;
    settings.maxDepthDb = 24.0f;
    settings.autoSuppress = true;

    mosh::moshfx::XFeedbackCore core;
    core.prepare (kSampleRate);

    std::vector<float> out (full.begin(), full.end());
    for (int b = 0; b < blocks; ++b)
        core.processBlock (out.data() + (size_t) (b * N), N, settings);

    // Pick a mid-stream block (notch fully converged by now on a correct impl).
    const int base = 3 * N;
    const auto headMag = mosh::moshfx::goertzelMagnitude (out.data() + (size_t) base, 192, kSampleRate, 2600.0);
    const auto midMag = mosh::moshfx::goertzelMagnitude (out.data() + (size_t) (base + 512), 192, kSampleRate, 2600.0);

    // Per-block reset leaks the tone across the head of the block while the notch
    // re-converges; the middle is already suppressed. Persistent state keeps them level.
    CHECK (headMag <= midMag * 2.5);
}

TEST_CASE ("Mosh OTT block meter: gainDb excludes the static band trim", "[moshfx][ott][live-meter]")
{
    // The panel scales its gain bars for the band law's DYNAMIC movement only; the
    // contract (docs/02_MOSHOPS_CONTRACT.md, plugin_meters moshOTT) pins gainDb as the
    // gain change EXCLUDING the Low/Mid/High Gain trim. The trims act after detection,
    // so the envelopes are the same with or without them and gainDb must be too.
    mosh::moshfx::OTTSettings plain;
    plain.amount = 1.0f;
    auto trimmed = plain;
    trimmed.lowGainDb = 6.0f;
    trimmed.midGainDb = -4.0f;
    trimmed.highGainDb = 3.0f;

    // Something in every band: 110 Hz (low), 1 kHz (mid), 8 kHz (high).
    auto make = [] {
        auto a = sine (110.0, 24000, 0.5f), b = sine (1000.0, 24000, 0.1f), c = sine (8000.0, 24000, 0.02f);
        for (size_t i = 0; i < a.size(); ++i) a[i] += b[i] + c[i];
        return a;
    };
    auto x = make(), y = make();
    mosh::moshfx::OTTCore p, t;
    p.prepare (kSampleRate);
    t.prepare (kSampleRate);
    p.processBlock (x.data(), (int) x.size(), plain);
    t.processBlock (y.data(), (int) y.size(), trimmed);

    // The trims really were applied to the audio (else this test proves nothing).
    CHECK (rmsDiff (x, y) > 1.0e-3);
    for (size_t b = 0; b < 3; ++b)
    {
        CHECK (t.lastBlockMeter().peakEnvelope[b] == p.lastBlockMeter().peakEnvelope[b]);
        CHECK (t.lastBlockMeter().gainDb[b] == p.lastBlockMeter().gainDb[b]);
    }
}

// ── Mosh Gate (GateCore) ─────────────────────────────────────────────────────────────
// Five controls, a fixed 3 dB hysteresis, one gain for every channel, no lookahead.
namespace
{
    using mosh::moshfx::GateCore;
    using mosh::moshfx::GateSettings;

    float dbGain (double db) { return (float) std::pow (10.0, db / 20.0); }
    double toDb (double linear) { return 20.0 * std::log10 (std::max (linear, 1.0e-12)); }
    int ms (double milliseconds, double rate = kSampleRate) { return (int) std::lround (milliseconds * 0.001 * rate); }

    /** Run `x` (mono) through a fresh gate in blocks of `block`; returns the output. */
    std::vector<float> gateMono (std::vector<float> x, const GateSettings& s, int block = 256, double rate = kSampleRate)
    {
        GateCore gate;
        gate.prepare (rate);
        for (size_t start = 0; start < x.size(); start += (size_t) block)
        {
            float* channel = x.data() + start;
            gate.processBlock (&channel, 1, (int) std::min ((size_t) block, x.size() - start), s);
        }
        return x;
    }

    /** The gain the gate applied at sample i, in dB (the input must be non-zero there). */
    double appliedDb (const std::vector<float>& in, const std::vector<float>& out, int i)
    {
        return toDb (std::abs ((double) out[(size_t) i]) / std::abs ((double) in[(size_t) i]));
    }

    /** A constant level `loud` for `loudSamples`, then `quiet` for the rest. */
    std::vector<float> step (float loud, int loudSamples, float quiet, int total)
    {
        std::vector<float> x ((size_t) total, quiet);
        std::fill (x.begin(), x.begin() + loudSamples, loud);
        return x;
    }
}

TEST_CASE ("Mosh Gate stays closed under the threshold and opens to exactly unity above it", "[moshfx][gate]")
{
    GateSettings s;                       // threshold -45 dBFS, range -80 dB, attack 1 ms
    const auto quiet = sine (1000.0, 24000, dbGain (-60.0));
    const auto quietOut = gateMono (quiet, s);
    // Closed from the first sample: a gate that started open would pass the first 100 ms.
    CHECK (peak (quietOut) == Catch::Approx (peak (quiet) * 1.0e-4).epsilon (0.01));
    CHECK (std::abs ((double) quietOut[12]) <= std::abs ((double) quiet[12]) * 1.001e-4);

    const auto loud = sine (1000.0, 24000, dbGain (-20.0));
    const auto loudOut = gateMono (loud, s);
    // Once the 1 ms attack is over the output IS the input: same sample, same index
    // (no delay line, no smoothing left on the gain).
    bool identical = true;
    for (size_t i = (size_t) ms (3.0); i < loud.size(); ++i)
        identical = identical && loudOut[i] == loud[i];
    CHECK (identical);
    // ...and the attack really attenuated the very start (else "opens" proves nothing).
    CHECK (std::abs ((double) loudOut[2]) < std::abs ((double) loud[2]) * 0.01);
}

TEST_CASE ("Mosh Gate has no latency: an impulse comes out at the sample it went in", "[moshfx][gate]")
{
    GateSettings s;
    std::vector<float> x (4800, 0.0f);
    x[1000] = 0.9f;
    const auto y = gateMono (x, s, 64);
    size_t first = y.size();
    for (size_t i = 0; i < y.size(); ++i)
        if (y[i] != 0.0f) { first = i; break; }
    CHECK (first == 1000);
    CHECK (y[1001] == 0.0f);
}

TEST_CASE ("Mosh Gate's range is the gain of a closed gate", "[moshfx][gate]")
{
    const auto quiet = sine (1000.0, 24000, dbGain (-60.0));
    for (float range : { -80.0f, -40.0f, -20.0f, -6.0f })
    {
        GateSettings s;
        s.rangeDb = range;
        const auto out = gateMono (quiet, s);
        INFO ("range " << range);
        CHECK (toDb (peak (out) / peak (quiet)) == Catch::Approx (range).margin (0.01));
    }
    // Range 0 dB: the gate does nothing at all, open or closed.
    GateSettings off;
    off.rangeDb = 0.0f;
    CHECK (gateMono (quiet, off) == quiet);
    auto mixed = step (0.5f, 4800, 0.0005f, 48000);
    CHECK (gateMono (mixed, off) == mixed);
}

TEST_CASE ("Mosh Gate opens over the attack time and closes over the release time, straight in dB", "[moshfx][gate]")
{
    GateSettings s;
    s.thresholdDb = -40.0f;
    s.attackMs = 20.0f;
    s.holdMs = 0.0f;
    s.releaseMs = 200.0f;
    s.rangeDb = -80.0f;
    const int loudFor = ms (300.0);
    const auto x = step (0.5f, loudFor, 0.001f, ms (900.0));      // -6 dBFS, then -60 dBFS (under the close level)
    const auto y = gateMono (x, s, 128);

    // Opening: -80 dB to 0 dB in 20 ms, so half way in time is half way in dB.
    CHECK (appliedDb (x, y, ms (5.0))  == Catch::Approx (-60.0).margin (0.5));
    CHECK (appliedDb (x, y, ms (10.0)) == Catch::Approx (-40.0).margin (0.5));
    CHECK (appliedDb (x, y, ms (15.0)) == Catch::Approx (-20.0).margin (0.5));
    CHECK (y[(size_t) ms (20.5)] == x[(size_t) ms (20.5)]);
    CHECK (y[(size_t) loudFor - 1] == x[(size_t) loudFor - 1]);

    // Closing: the fixed 20 ms detector window passes first (hold is 0), then 200 ms down.
    const int closeStart = loudFor + ms (mosh::moshfx::kGateDetectorWindowMs);
    CHECK (y[(size_t) closeStart - 2] == x[(size_t) closeStart - 2]);          // still fully open
    CHECK (appliedDb (x, y, closeStart + ms (50.0))  == Catch::Approx (-20.0).margin (0.5));
    CHECK (appliedDb (x, y, closeStart + ms (100.0)) == Catch::Approx (-40.0).margin (0.5));
    CHECK (appliedDb (x, y, closeStart + ms (150.0)) == Catch::Approx (-60.0).margin (0.5));
    CHECK (appliedDb (x, y, closeStart + ms (201.0)) == Catch::Approx (-80.0).margin (0.01));
    CHECK (appliedDb (x, y, (int) x.size() - 1)      == Catch::Approx (-80.0).margin (0.01));

    // A different release really is a different slope (the checks above can fail).
    auto slow = s;
    slow.releaseMs = 400.0f;
    const auto ySlow = gateMono (x, slow, 128);
    CHECK (appliedDb (x, ySlow, closeStart + ms (100.0)) == Catch::Approx (-20.0).margin (0.5));
}

TEST_CASE ("Mosh Gate holds open for the hold time after the level falls", "[moshfx][gate]")
{
    for (float hold : { 0.0f, 80.0f, 400.0f })
    {
        GateSettings s;
        s.thresholdDb = -40.0f;
        s.holdMs = hold;
        s.releaseMs = 5.0f;
        const int loudFor = ms (100.0);
        const auto x = step (0.5f, loudFor, 0.001f, ms (700.0));
        const auto y = gateMono (x, s, 64);
        // The first sample the gate turned down, counted from where the level fell.
        int firstDown = -1;
        for (int i = loudFor; i < (int) x.size(); ++i)
            if (y[(size_t) i] != x[(size_t) i]) { firstDown = i - loudFor; break; }
        INFO ("hold " << hold << " ms: first turned down " << firstDown << " samples after the fall");
        const int expected = ms (mosh::moshfx::kGateDetectorWindowMs + hold);
        CHECK (firstDown >= expected);
        CHECK (firstDown <= expected + 2);
    }
}

TEST_CASE ("Mosh Gate's hysteresis: 3 dB under the threshold keeps an open gate open and never opens a closed one",
           "[moshfx][gate]")
{
    GateSettings s;
    s.thresholdDb = -40.0f;
    s.holdMs = 0.0f;
    s.releaseMs = 5.0f;
    REQUIRE (mosh::moshfx::kGateHysteresisDb == 3.0f);

    // 1.5 dB under the threshold: inside the hysteresis band.
    const float between = dbGain (-41.5);
    const auto alone = std::vector<float> ((size_t) ms (500.0), between);
    const auto aloneOut = gateMono (alone, s);
    CHECK (toDb (peak (aloneOut) / between) == Catch::Approx (-80.0).margin (0.01));   // never opened

    const auto after = step (0.5f, ms (50.0), between, ms (500.0));
    const auto afterOut = gateMono (after, s);
    CHECK (afterOut.back() == after.back());                                             // never closed

    // 4 dB under: past the band, so the open gate does close.
    const auto past = step (0.5f, ms (50.0), dbGain (-44.0), ms (500.0));
    const auto pastOut = gateMono (past, s);
    CHECK (appliedDb (past, pastOut, (int) past.size() - 1) == Catch::Approx (-80.0).margin (0.01));
}

TEST_CASE ("Mosh Gate does not chatter on a level that wobbles around the threshold", "[moshfx][gate]")
{
    GateSettings s;
    s.thresholdDb = -40.0f;
    s.holdMs = 0.0f;
    // A 200 Hz tone whose level swings +-1 dB around the threshold eight times a second:
    // every swing crosses the open level, none reaches the close level 3 dB down.
    std::vector<float> x ((size_t) ms (1000.0));
    for (size_t i = 0; i < x.size(); ++i)
    {
        const double t = (double) i / kSampleRate;
        const double levelDb = -40.0 + 1.0 * std::sin (2.0 * kPi * 8.0 * t);
        x[i] = dbGain (levelDb) * (float) std::sin (2.0 * kPi * 200.0 * t);
    }
    GateCore gate;
    gate.prepare (kSampleRate);
    int transitions = 0;
    bool was = false;
    for (auto& sample : x)
    {
        float* channel = &sample;
        gate.processBlock (&channel, 1, 1, s);
        if (gate.lastBlockMeter().open != was) { ++transitions; was = ! was; }
    }
    CHECK (was);
    CHECK (transitions == 1);

    // The same wobble with a tone's zero crossings and NO hysteresis margin would close:
    // a swing of +-4 dB does reach the close level, and the gate follows it down and up.
    for (size_t i = 0; i < x.size(); ++i)
    {
        const double t = (double) i / kSampleRate;
        const double levelDb = -44.0 + 5.0 * std::sin (2.0 * kPi * 2.0 * t);
        x[i] = dbGain (levelDb) * (float) std::sin (2.0 * kPi * 200.0 * t);
    }
    gate.prepare (kSampleRate);
    transitions = 0;
    was = false;
    for (auto& sample : x)
    {
        float* channel = &sample;
        gate.processBlock (&channel, 1, 1, s);
        if (gate.lastBlockMeter().open != was) { ++transitions; was = ! was; }
    }
    CHECK (transitions >= 3);
}

TEST_CASE ("Mosh Gate does not read a low tone's zero crossings as silence", "[moshfx][gate]")
{
    GateSettings s;
    s.thresholdDb = -30.0f;
    s.holdMs = 0.0f;
    s.releaseMs = 5.0f;
    // 30 Hz, its peaks only 1 dB over the threshold: between two peaks the waveform spends
    // about 7 ms under the close level, which the 20 ms detector window rides out. (With
    // Hold at 0 and no window the gate would shut at every zero crossing.)
    const auto low = sine (30.0, ms (1000.0), dbGain (-29.0));
    const auto out = gateMono (low, s, 64);
    bool identical = true;
    for (size_t i = (size_t) ms (40.0); i < low.size(); ++i)
        identical = identical && out[i] == low[i];
    CHECK (identical);
}

TEST_CASE ("Mosh Gate is stereo-linked: one gain for both channels", "[moshfx][gate]")
{
    GateSettings s;
    s.thresholdDb = -40.0f;
    // Left: a loud burst then silence. Right: a steady level far under the threshold.
    auto left = step (0.5f, ms (100.0), 0.0f, ms (600.0));
    std::vector<float> right (left.size(), 0.0005f);
    const auto leftIn = left, rightIn = right;
    GateCore gate;
    gate.prepare (kSampleRate);
    for (size_t start = 0; start < left.size(); start += 256)
    {
        float* channels[2] = { left.data() + start, right.data() + start };
        gate.processBlock (channels, 2, (int) std::min ((size_t) 256, left.size() - start), s);
    }
    // While the left holds the gate open the right passes untouched...
    CHECK (right[(size_t) ms (50.0)] == rightIn[(size_t) ms (50.0)]);
    CHECK (left[(size_t) ms (50.0)] == leftIn[(size_t) ms (50.0)]);
    // ...and once it closes the right is at the floor.
    CHECK (appliedDb (rightIn, right, (int) right.size() - 1) == Catch::Approx (-80.0).margin (0.01));
    // The same right channel on its own never opens.
    const auto rightAlone = gateMono (rightIn, s);
    CHECK (appliedDb (rightIn, rightAlone, ms (50.0)) == Catch::Approx (-80.0).margin (0.01));
    // The detector is the louder channel, whichever it is.
    auto l2 = rightIn, r2 = leftIn;
    gate.prepare (kSampleRate);
    for (size_t start = 0; start < l2.size(); start += 256)
    {
        float* channels[2] = { l2.data() + start, r2.data() + start };
        gate.processBlock (channels, 2, (int) std::min ((size_t) 256, l2.size() - start), s);
    }
    CHECK (l2 == right);
    CHECK (r2 == left);
}

TEST_CASE ("Mosh Gate's output does not depend on the block size", "[moshfx][gate]")
{
    GateSettings s;
    s.thresholdDb = -30.0f;
    s.attackMs = 3.0f;
    s.holdMs = 30.0f;
    s.releaseMs = 60.0f;
    s.rangeDb = -50.0f;
    // Noise bursts over a quiet bed: the gate opens and closes several times.
    auto x = noise (48000);
    for (size_t i = 0; i < x.size(); ++i)
        x[i] *= ((i / 6000) % 2 == 0) ? 3.0f : 0.02f;
    const auto reference = gateMono (x, s, 1);
    CHECK (rmsDiff (reference, x) > 1.0e-4);                 // the gate did something
    for (int block : { 64, 512, 4096, 48000 })
    {
        INFO ("block " << block);
        CHECK (gateMono (x, s, block) == reference);
    }
    // Uneven blocks, as a host delivers them around a loop point.
    GateCore gate;
    gate.prepare (kSampleRate);
    auto y = x;
    const int sizes[] = { 1, 7, 480, 33, 2048, 5 };
    size_t at = 0;
    for (int n = 0; at < y.size(); ++n)
    {
        const int count = (int) std::min ((size_t) sizes[n % 6], y.size() - at);
        float* channel = y.data() + at;
        gate.processBlock (&channel, 1, count, s);
        at += (size_t) count;
    }
    CHECK (y == reference);
}

TEST_CASE ("Mosh Gate's times are times, at any sample rate", "[moshfx][gate]")
{
    GateSettings s;
    s.thresholdDb = -40.0f;
    s.attackMs = 10.0f;
    s.holdMs = 100.0f;
    s.releaseMs = 100.0f;
    for (double rate : { 44100.0, 48000.0, 96000.0 })
    {
        INFO ("rate " << rate);
        const int loudFor = ms (200.0, rate);
        const auto x = step (0.5f, loudFor, 0.001f, ms (700.0, rate));
        const auto y = gateMono (x, s, 256, rate);
        CHECK (appliedDb (x, y, ms (5.0, rate)) == Catch::Approx (-40.0).margin (0.5));
        const int closeStart = loudFor + ms (120.0, rate);
        CHECK (y[(size_t) closeStart - 2] == x[(size_t) closeStart - 2]);
        CHECK (appliedDb (x, y, closeStart + ms (50.0, rate)) == Catch::Approx (-40.0).margin (0.5));
    }
}

TEST_CASE ("Mosh Gate follows a range change while closed, and re-arms after reset", "[moshfx][gate]")
{
    GateSettings s;
    s.rangeDb = -80.0f;
    std::vector<float> x ((size_t) ms (400.0), 0.0005f);
    GateCore gate;
    gate.prepare (kSampleRate);
    float* channel = x.data();
    gate.processBlock (&channel, 1, 4800, s);
    CHECK (gate.lastBlockMeter().gainDb == Catch::Approx (-80.0f));
    s.rangeDb = -12.0f;                                      // floor raised: the gain comes up with it
    channel = x.data() + 4800;
    gate.processBlock (&channel, 1, 4800, s);
    CHECK (gate.lastBlockMeter().gainDb == Catch::Approx (-12.0f));
    CHECK (x[9000] == Catch::Approx (0.0005f * dbGain (-12.0)).epsilon (1.0e-4));
    s.rangeDb = -80.0f;                                      // floor lowered: it releases down to it
    channel = x.data() + 9600;
    gate.processBlock (&channel, 1, 9600, s);                // 200 ms > the 150 ms release
    CHECK (gate.lastBlockMeter().gainDb == Catch::Approx (-80.0f));

    // Opened, then reset: closed again, at the floor.
    std::vector<float> loud (4800, 0.5f);
    channel = loud.data();
    gate.processBlock (&channel, 1, 4800, s);
    REQUIRE (gate.lastBlockMeter().open);
    gate.reset();
    std::vector<float> quiet (480, 0.0005f);
    channel = quiet.data();
    gate.processBlock (&channel, 1, 480, s);
    CHECK_FALSE (gate.lastBlockMeter().open);
    CHECK (quiet[0] == Catch::Approx (0.0005f * 1.0e-4f).epsilon (1.0e-3));
}

TEST_CASE ("Mosh Gate reports the block's peak, its gain and whether it is open", "[moshfx][gate]")
{
    GateSettings s;
    s.thresholdDb = -40.0f;
    GateCore gate;
    gate.prepare (kSampleRate);
    auto quiet = sine (1000.0, 4800, 0.001f);
    float* channel = quiet.data();
    gate.processBlock (&channel, 1, 4800, s);
    CHECK (gate.lastBlockMeter().peak == Catch::Approx (0.001f).epsilon (0.01));   // the INPUT peak
    CHECK_FALSE (gate.lastBlockMeter().open);
    CHECK (gate.lastBlockMeter().gainDb == Catch::Approx (-80.0f));

    auto loud = sine (1000.0, 4800, 0.5f);
    channel = loud.data();
    gate.processBlock (&channel, 1, 4800, s);
    CHECK (gate.lastBlockMeter().peak == Catch::Approx (0.5f).epsilon (0.01));
    CHECK (gate.lastBlockMeter().open);
    CHECK (gate.lastBlockMeter().gainDb == 0.0f);

    // An empty block changes nothing and reports where the gate is.
    gate.processBlock (&channel, 1, 0, s);
    CHECK (gate.lastBlockMeter().open);
    CHECK (gate.lastBlockMeter().gainDb == 0.0f);
    CHECK (gate.lastBlockMeter().peak == 0.0f);
}

TEST_CASE ("Mosh Gate keeps silence silent and is not poisoned by a non-finite sample", "[moshfx][gate]")
{
    GateSettings s;
    std::vector<float> silence (4800, 0.0f);
    const auto out = gateMono (silence, s);
    bool allZero = true;
    for (auto v : out) allZero = allZero && v == 0.0f;
    CHECK (allZero);

    // NaN and inf arrive, then ordinary audio: the gate's own state stays finite, so the
    // audio after them is gated as usual.
    std::vector<float> x (9600, 0.0005f);
    x[100] = std::numeric_limits<float>::quiet_NaN();
    x[200] = std::numeric_limits<float>::infinity();
    std::fill (x.begin() + 4800, x.end(), 0.5f);
    GateCore gate;
    gate.prepare (kSampleRate);
    float* channel = x.data();
    gate.processBlock (&channel, 1, 4800, s);
    CHECK (std::isfinite (gate.lastBlockMeter().gainDb));
    channel = x.data() + 4800;
    gate.processBlock (&channel, 1, 4800, s);
    CHECK (gate.lastBlockMeter().gainDb == 0.0f);
    CHECK (x.back() == 0.5f);
    bool finiteTail = true;
    for (size_t i = 4800; i < x.size(); ++i) finiteTail = finiteTail && std::isfinite (x[i]);
    CHECK (finiteTail);
}
