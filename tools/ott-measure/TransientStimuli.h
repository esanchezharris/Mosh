#pragma once

// The ott-measure "transients" stimuli, shared by the tool (tools/ott-measure/main.cpp) and
// MoshTests (tests/test_moshfx_ott.cpp) so the committed reference numbers and the unit
// test run the very same samples: four drum-like hits of each kind after silence, 0.6 s
// apart, the first on a sample that is not a block boundary. Deterministic; no audio files.

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <vector>

namespace ottmeasure
{
inline constexpr double kTransientRate = 48000.0;
inline constexpr const char* kHitName[4] = { "kick", "snare", "clap", "hihat" };
inline constexpr double kHitSpacingSeconds = 0.6;
inline constexpr int kHits = 4;
inline constexpr std::size_t kFirstHit = 4801;
inline constexpr double kOnsetWindowMs = 6.0;

/** xorshift64* in [-1, 1). */
struct HitRng
{
    std::uint64_t state;
    explicit HitRng (std::uint64_t seed) : state (seed) {}
    double next()
    {
        state ^= state >> 12; state ^= state << 25; state ^= state >> 27;
        return (double) ((state * 0x2545F4914F6CDD1DULL) >> 11) / (double) (1ULL << 52) - 1.0;
    }
};

inline std::vector<std::size_t> hitOnsets()
{
    std::vector<std::size_t> at;
    for (int h = 0; h < kHits; ++h)
        at.push_back (kFirstHit + (std::size_t) std::llround (h * kHitSpacingSeconds * kTransientRate));
    return at;
}

/** One channel of hits of kind `which` (0 kick, 1 snare, 2 clap, 3 hi-hat); feed it to both. */
inline std::vector<float> transientStimulus (int which)
{
    constexpr double kTwoPi = 6.283185307179586476925;
    std::vector<float> x (kFirstHit + (std::size_t) ((kHits * kHitSpacingSeconds + 0.2) * kTransientRate), 0.0f);
    HitRng rng (0xA0761D6478BD642FULL + (std::uint64_t) which);
    for (const auto onset : hitOnsets())
    {
        double phase = 0.0, last = 0.0, last2 = 0.0;
        const auto length = (std::size_t) (0.4 * kTransientRate);
        for (std::size_t i = 0; i < length && onset + i < x.size(); ++i)
        {
            const double t = (double) i / kTransientRate;
            const double w = rng.next();
            double v = 0.0;
            if (which == 0)        // kick: a 160 -> 45 Hz sweep
            {
                phase += kTwoPi * (45.0 + 115.0 * std::exp (-t / 0.03)) / kTransientRate;
                v = 0.9 * std::exp (-t / 0.12) * std::sin (phase);
            }
            else if (which == 1)   // snare: a 180 Hz body under a noise burst
            {
                phase += kTwoPi * 180.0 / kTransientRate;
                v = 0.5 * std::exp (-t / 0.05) * std::sin (phase) + 0.45 * std::exp (-t / 0.08) * w;
            }
            else if (which == 2)   // clap: three 10 ms-apart bursts and a tail, brightened
            {
                double env = 0.0;
                for (int k = 0; k < 3; ++k)
                    if (t >= 0.01 * k) env = std::max (env, std::exp (-(t - 0.01 * k) / 0.004));
                env = std::max (env, t >= 0.02 ? 0.5 * std::exp (-(t - 0.02) / 0.09) : 0.0);
                v = 0.45 * env * (w - last);
            }
            else                   // hi-hat: noise, differenced twice, short
            {
                v = 0.22 * std::exp (-t / 0.03) * (w - 2.0 * last + last2);
            }
            last2 = last;
            last = w;
            x[onset + i] = (float) v;
        }
    }
    return x;
}

/** The two figures the section records for one output channel: the whole output's sample
    peak, and the mean over the hits of each hit's peak in its first kOnsetWindowMs. dBFS. */
struct TransientPeaks { double peakDb = -240.0, onsetPeakDb = -240.0; };

inline TransientPeaks transientPeaks (const std::vector<float>& out)
{
    auto db = [] (double a) { return 20.0 * std::log10 (std::max (a, 1.0e-12)); };
    double peak = 0.0, onsetSum = 0.0;
    for (auto v : out) peak = std::max (peak, (double) std::abs (v));
    const auto window = (std::size_t) (kOnsetWindowMs * 0.001 * kTransientRate);
    for (const auto onset : hitOnsets())
    {
        double p = 0.0;
        for (std::size_t i = onset; i < onset + window && i < out.size(); ++i)
            p = std::max (p, (double) std::abs (out[i]));
        onsetSum += db (p);
    }
    return { db (peak), onsetSum / kHits };
}
}
