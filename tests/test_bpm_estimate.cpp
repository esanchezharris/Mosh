// The offline tempo estimate behind detect_clip_bpm (src/audio/BpmEstimate.h). Synthetic
// beats at known tempos, built from the patterns that broke the previous estimator on the
// owner's real beats (2026-11-15 START-beat run): 16th hats with 32nd and triplet rolls,
// long 808 tails, a half-time snare, swing, and a long quiet intro. The real-beat check
// lives with the evidence (task-evidence/2026-11-15-owner-checks/tempo-fix), since the
// beats are not ours to commit.
#include <catch2/catch_test_macros.hpp>

#include "audio/BpmEstimate.h"

#include <cmath>
#include <cstdint>
#include <string>
#include <vector>

namespace
{
constexpr double kSr = 44100.0;

struct Noise
{
    uint32_t s = 7;
    float next() // deterministic white noise in [-1, 1)
    {
        s ^= s << 13; s ^= s >> 17; s ^= s << 5;
        return (float) ((double) s / 2147483648.0 - 1.0);
    }
};

void place (std::vector<float>& y, const std::vector<float>& x, double at)
{
    const auto i0 = (size_t) std::lround (at * kSr);
    for (size_t i = 0; i < x.size() && i0 + i < y.size(); ++i) y[i0 + i] += x[i];
}

std::vector<float> decay (int n, double tau, Noise* noise, double hz, double gain)
{
    std::vector<float> x ((size_t) n);
    double phase = 0.0;
    for (int i = 0; i < n; ++i)
    {
        const double t = (double) i / kSr, e = std::exp (-t / tau);
        if (noise != nullptr) x[(size_t) i] = (float) (gain * noise->next() * e);
        else
        {
            // a kick sweeps down from ~140 Hz; a plain tone (the 808) stays put
            const double f = hz > 0.0 ? hz : 50.0 + 90.0 * std::exp (-t / 0.03);
            phase += 2.0 * M_PI * f / kSr;
            x[(size_t) i] = (float) (gain * std::sin (phase) * e);
        }
    }
    return x;
}

enum class Kind { trap, boomBap, house, sparse };

std::vector<float> beat (Kind kind, double bpm, double seconds = 24.0, double intro = 0.0)
{
    Noise noise;
    std::vector<float> y ((size_t) ((seconds + intro) * kSr), 0.0f);
    for (size_t i = 0; i < (size_t) (intro * kSr); ++i) // a quiet rising pad, no pulse
        y[i] = (float) (0.05 * std::sin (2.0 * M_PI * 220.0 * (double) i / kSr) * (double) i / (intro * kSr));

    const double b = 60.0 / bpm;
    const auto kick = decay ((int) (0.25 * kSr), 0.12, nullptr, 0.0, 1.0);
    const auto snare = decay ((int) (0.2 * kSr), 0.06, &noise, 0.0, 0.6);
    const auto hat = [&] (double g) { return decay ((int) (0.04 * kSr), 0.012, &noise, 0.0, g); };
    const int beats = (int) (seconds / b);
    for (int k = 0; k < beats; ++k)
    {
        const double t0 = intro + k * b;
        const int bar = k % 4;
        switch (kind)
        {
            case Kind::trap:
            {
                if (bar == 0 || (bar == 2 && k % 8 == 6))
                {
                    place (y, kick, t0);
                    place (y, decay ((int) (1.6 * b * kSr), 0.9, nullptr, 45.0, 0.6), t0);
                }
                if (bar == 2) place (y, snare, t0);
                const int sub = k % 8 == 7 ? 6 : (k % 8 == 3 ? 8 : 4); // triplet and 32nd rolls
                for (int s = 0; s < sub; ++s) place (y, hat (s % 2 == 0 ? 0.28 : 0.18), t0 + s * b / sub);
                break;
            }
            case Kind::boomBap:
                if (bar == 0 || k % 8 == 5) place (y, kick, t0);
                if (bar == 1 || bar == 3) place (y, snare, t0);
                for (int s = 0; s < 4; ++s) place (y, hat (0.2), t0 + s * b / 4 + (s % 2 == 1 ? 0.12 * b : 0.0));
                break;
            case Kind::house:
                place (y, kick, t0);
                place (y, hat (0.3), t0 + b / 2);
                if (bar == 1 || bar == 3) place (y, snare, t0);
                break;
            case Kind::sparse:
                place (y, kick, t0);
                break;
        }
    }
    float peak = 0.0f;
    for (float v : y) peak = std::max (peak, std::abs (v));
    for (auto& v : y) v = v / (peak + 1.0e-9f) * 0.9f;
    return y;
}

// The tempo, or the octave a single ÷2/×2 tap on the Start page fixes, within 2.5%.
bool octaveEquivalent (double est, double truth)
{
    for (double m : { 0.5, 1.0, 2.0 })
        if (std::abs (est - m * truth) <= 0.025 * m * truth) return true;
    return false;
}

void requireTempo (Kind kind, double bpm, double intro = 0.0)
{
    const auto y = beat (kind, bpm, 24.0, intro);
    const auto e = mosh::bpm::estimate (y.data(), (int) y.size(), kSr);
    INFO ("truth " << bpm << " BPM, intro " << intro << " s -> estimate " << e.bpm << " (confidence " << e.confidence << ")");
    CHECK (octaveEquivalent (e.bpm, bpm));
    CHECK (e.confidence > 0.0);
}
} // namespace

TEST_CASE ("bpm estimate: trap with hat rolls and 808 tails lands on the beat or its octave", "[bpm]")
{
    requireTempo (Kind::trap, 130.0); // the previous estimator said 174.5 (a 4:3 ratio)
    requireTempo (Kind::trap, 140.0);
    requireTempo (Kind::trap, 150.0);
    requireTempo (Kind::trap, 160.0);
}

TEST_CASE ("bpm estimate: swung boom bap, house and a bare kick", "[bpm]")
{
    requireTempo (Kind::boomBap, 84.0);
    requireTempo (Kind::boomBap, 90.0);
    requireTempo (Kind::boomBap, 96.0);
    requireTempo (Kind::house, 124.0);
    requireTempo (Kind::sparse, 88.0);
}

TEST_CASE ("bpm estimate: a long quiet intro does not move the tempo", "[bpm]")
{
    requireTempo (Kind::trap, 140.0, 12.0);
}

TEST_CASE ("bpm estimate: the reported tempo stays in the scanned range", "[bpm]")
{
    const auto y = beat (Kind::sparse, 60.0);
    const auto e = mosh::bpm::estimate (y.data(), (int) y.size(), kSr);
    CHECK (e.bpm >= mosh::bpm::kMinBpm);
    CHECK (e.bpm <= mosh::bpm::kMaxBpm);
    CHECK (octaveEquivalent (e.bpm, 60.0)); // a 60 BPM beat reads as 120
}

// Not asserted: a pure synthetic sine. Window leakage in bands 60+ dB under it ripples with
// the hop/period beat and reads as a strong pulse; no floor tried fixed it without losing
// quiet real hits (task-evidence/2026-11-15-owner-checks/tempo-fix/delta2.py).
TEST_CASE ("bpm estimate: silence and too little audio give no tempo", "[bpm]")
{
    std::vector<float> silence ((size_t) (10.0 * kSr), 0.0f);
    CHECK (mosh::bpm::estimate (silence.data(), (int) silence.size(), kSr).bpm == 0.0);

    std::vector<float> blip (1000, 0.5f);
    CHECK (mosh::bpm::estimate (blip.data(), (int) blip.size(), kSr).bpm == 0.0);
    CHECK (mosh::bpm::estimate (nullptr, 0, kSr).bpm == 0.0);
}

// Precision (friends round 2, 2026-12-14). The owner's Life2.wav is 250 s, exactly 146 bars
// at 140, and read 139.5: the click drifted two beats late by the end. The checks above
// allow 2.5% and 24 s, which is why they never saw it. These hold the answer to the exact
// tempo over a beat as long as a song.
namespace
{
/** The tempo, exactly, or exactly its octave. */
bool exactOrOctave (double est, double truth)
{
    for (double m : { 0.5, 1.0, 2.0 })
        if (std::abs (est - m * truth) < 1.0e-9) return true;
    return false;
}

mosh::bpm::Estimate estimateOf (const std::vector<float>& y)
{
    return mosh::bpm::estimate (y.data(), (int) y.size(), kSr);
}
} // namespace

TEST_CASE ("bpm estimate: a 240 second trap beat at 140 reads exactly 140", "[bpm]")
{
    const auto e = estimateOf (beat (Kind::trap, 140.0, 240.0));
    INFO ("estimate " << e.bpm << " (coarse " << e.coarseBpm << ", fit " << e.fit << ", steady " << e.steady << ")");
    CHECK (e.bpm == 140.0);
    CHECK (e.snapped);
    CHECK (e.steady);
    CHECK (e.confidence > 0.0);
}

TEST_CASE ("bpm estimate: whole-number tempos from 70 to 176 over 200 s read exactly, or exactly their octave", "[bpm]")
{
    // Spread across the range, odd ones included: the hop-lag bias pulled most whole tempos
    // to a 0.5-grid neighbour. The metrical level is the coarse stage's (70, 77 and 88 read
    // double, 160 half: one ÷2/×2 tap); the number itself must be exact. 180 is the case
    // below, a known wrong level.
    for (const double bpm : { 70.0, 77.0, 84.0, 88.0, 93.0, 99.0, 104.0, 110.0, 117.0, 128.0, 133.0, 140.0, 151.0, 160.0, 171.0, 176.0 })
    {
        const auto kind = bpm < 100.0 ? Kind::boomBap : bpm < 125.0 ? Kind::house : Kind::trap;
        const auto e = estimateOf (beat (kind, bpm, 200.0));
        INFO ("truth " << bpm << " -> " << e.bpm << " (coarse " << e.coarseBpm << ", fit " << e.fit << ", steady " << e.steady << ")");
        CHECK (exactOrOctave (e.bpm, bpm));
    }
}

// Known limit, kept visible: a trap beat at 180 reads 120, a 2:3 level the coarse stage and
// its 120 BPM prior choose (the refine keeps the level it is given). [!shouldfail] turns red
// the day it starts reading 180 (or 90), so this note gets updated. VERIFICATION.md START-beat.
TEST_CASE ("bpm estimate: a trap beat at 180 reads its own tempo (known to fail: reads 120)", "[bpm][!shouldfail]")
{
    const auto e = estimateOf (beat (Kind::trap, 180.0, 200.0));
    INFO ("180 -> " << e.bpm);
    CHECK (exactOrOctave (e.bpm, 180.0));
}

namespace
{
/** The selftest's click: a 10 ms ping on every beat, the first on sample 0. */
std::vector<float> clickLoop (double bpm, double seconds)
{
    std::vector<float> y ((size_t) (seconds * kSr), 0.0f);
    const int len = (int) (0.01 * kSr);
    for (double t = 0.0; t < seconds; t += 60.0 / bpm)
    {
        const auto s0 = (size_t) (t * kSr);
        for (int i = 0; i < len && s0 + (size_t) i < y.size(); ++i)
            y[s0 + (size_t) i] = (1.0f - (float) i / (float) len) * std::sin ((float) i * 0.9f);
    }
    return y;
}
} // namespace

TEST_CASE ("bpm estimate: 2- and 4-bar loops whose first hit is on sample 0 read the exact tempo", "[bpm]")
{
    // A dropped sample-pack loop. The first hit has no frame before it, so it gives no onset;
    // the refine once dropped every grid phase with fewer than 8 points, which threw away the
    // true phase of a 2-bar loop and read 121 for 120 and 141 for 140. (A 2-bar trap loop at
    // 90 reads 120, a 4:3 level the coarse stage picks on so little; not asserted.)
    for (const double bpm : { 90.0, 120.0, 140.0 })
        for (const int bars : { 2, 4 })
        {
            const double seconds = bars * 4 * 60.0 / bpm;
            const auto check = [&] (const char* what, const std::vector<float>& y)
            {
                const auto e = estimateOf (y);
                INFO (what << " " << bpm << " BPM, " << bars << " bars (" << seconds << " s) -> " << e.bpm
                           << " (coarse " << e.coarseBpm << ", fit " << e.fit << ")");
                CHECK (e.bpm == bpm);
            };
            check ("click", clickLoop (bpm, seconds));
            check ("house", beat (Kind::house, bpm, seconds));
            check ("bare kick", beat (Kind::sparse, bpm, seconds));
            check ("boom bap", beat (Kind::boomBap, bpm, seconds));
            if (bpm > 100.0) check ("trap", beat (Kind::trap, bpm, seconds));
        }
}

TEST_CASE ("bpm estimate: a fractional tempo on a short loop is not snapped either", "[bpm]")
{
    // The snap window is 0.5 BPM, so 92.5 sits exactly between 92 and 93 and 123.4 is 0.4 from
    // 123. Over 20-41 s the fit is broader than over 200 s, but those grids are still an eighth
    // of a beat or more out by the end, and the 0.95 test refuses them.
    for (const double bpm : { 92.5, 123.4 })
        for (const double seconds : { 20.0, 30.0, 41.0 })
            for (const auto kind : { Kind::boomBap, Kind::house, Kind::trap })
            {
                const auto e = estimateOf (beat (kind, bpm, seconds));
                INFO ("kind " << (int) kind << ", truth " << bpm << " over " << seconds << " s -> " << e.bpm << " (fit " << e.fit << ")");
                CHECK_FALSE (e.snapped);
                CHECK (std::abs (e.bpm - bpm) <= 0.03);
            }
}

TEST_CASE ("bpm estimate: a fractional tempo held steady is not snapped", "[bpm]")
{
    // Each is within the snap distance of a whole number (139.85 of 140, 123.4 of 123, 92.5
    // of 92 and 93); over 200 s those grids are a third of a beat off or more by the end,
    // so the fit refuses them.
    for (const double bpm : { 92.5, 123.4, 139.85 })
    {
        const auto e = estimateOf (beat (bpm < 100.0 ? Kind::boomBap : Kind::trap, bpm, 200.0));
        INFO ("truth " << bpm << " -> " << e.bpm << " (coarse " << e.coarseBpm << ", fit " << e.fit << ")");
        CHECK_FALSE (e.snapped);
        CHECK (std::abs (e.bpm - bpm) <= 0.03);
    }
}

TEST_CASE ("bpm estimate: a beat after a 40 second drumless intro still reads exactly", "[bpm]")
{
    const auto e = estimateOf (beat (Kind::trap, 140.0, 200.0, 40.0));
    INFO ("estimate " << e.bpm << " (coarse " << e.coarseBpm << ", fit " << e.fit << ", steady " << e.steady << ")");
    CHECK (e.bpm == 140.0);
    CHECK (e.steady);
}

TEST_CASE ("bpm estimate: below 90 the half of an odd tempo is a snap target", "[bpm]")
{
    // A kick on every beat at 72.5 is 145 read in half time: 72.5 exactly, so x2 gives 145.
    const auto half = estimateOf (beat (Kind::sparse, 72.5, 200.0));
    INFO ("72.5 -> " << half.bpm << " (coarse " << half.coarseBpm << ", fit " << half.fit << ")");
    CHECK (half.bpm == 72.5);
    CHECK (half.snapped);
    // ... but 72.6 is not 72.5: a tenth of a BPM is a third of a beat over 200 s.
    const auto off = estimateOf (beat (Kind::sparse, 72.6, 200.0));
    INFO ("72.6 -> " << off.bpm << " (fit " << off.fit << ")");
    CHECK_FALSE (off.snapped);
    CHECK (std::abs (off.bpm - 72.6) <= 0.03);
}

TEST_CASE ("bpm estimate: a beat that changes tempo is not averaged, and asks", "[bpm]")
{
    // 100 s at 88, then 100 s at 104: the windows disagree, so the answer is the tempo the
    // beat starts at, with half the confidence, and steady is false. (Not 88 then 131: 131
    // is within 1% of 3:2 of 88, a hemiola, the same pulse counted another way.)
    auto y = beat (Kind::boomBap, 88.0, 100.0);
    const auto tail = beat (Kind::house, 104.0, 100.0);
    y.insert (y.end(), tail.begin(), tail.end());
    const auto e = estimateOf (y);
    const auto steady = estimateOf (beat (Kind::boomBap, 88.0, 200.0));
    INFO ("two tempos -> " << e.bpm << " conf " << e.confidence << " steady " << e.steady << "; 88 alone conf " << steady.confidence);
    CHECK_FALSE (e.steady);
    CHECK (exactOrOctave (std::round (e.bpm), 88.0));
    CHECK (std::abs (e.bpm - std::round (e.bpm)) <= 0.05);
    CHECK (e.confidence < 0.75 * steady.confidence);
    CHECK (steady.steady);
}

TEST_CASE ("bpm estimate: plan reads the whole signal up to 120 s, else 8 windows of 15 s", "[bpm]")
{
    using mosh::bpm::plan;
    const auto whole = plan ((long long) (119.0 * kSr), kSr);
    REQUIRE (whole.size() == 1);
    CHECK (whole[0].start == 0);
    CHECK (whole[0].length == (long long) (119.0 * kSr));

    const long long total = (long long) (250.2857 * kSr);
    const auto windows = plan (total, kSr);
    REQUIRE (windows.size() == (size_t) mosh::bpm::kWindowCount);
    const long long hop = mosh::bpm::hopFor (kSr);
    for (size_t i = 0; i < windows.size(); ++i)
    {
        CHECK (windows[i].start % hop == 0);
        CHECK (windows[i].length == (long long) std::llround (15.0 * kSr));
        if (i > 0) CHECK (windows[i].start > windows[i - 1].start + windows[i - 1].length); // spread out, not overlapping
    }
    CHECK (windows.front().start == 0);
    CHECK (total - (windows.back().start + windows.back().length) < hop);
    CHECK (plan (0, kSr).empty());
    CHECK (plan (1000, 0.0).empty());
}
