// The offline key estimate behind detect_clip_analysis (src/audio/KeyEstimate.h).
// Everything here is synthesised: chord progressions from harmonic tones, a drum bed, and
// the unpitched material that must give no key at all. That proves the arithmetic (the
// tuning fold, the profile rotation, the no-key gate), not accuracy on real beats; the
// real-beat check is the owner's START-key row.
#include <catch2/catch_test_macros.hpp>

#include "audio/KeyEstimate.h"

#include <array>
#include <cmath>
#include <cstdint>
#include <limits>
#include <string>
#include <vector>

namespace
{
using mosh::key::Estimate;

const char* const kNames[12] = { "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B" };

std::string name (int tonic, bool minor)
{
    if (tonic < 0 || tonic > 11) return "no key";
    return std::string (kNames[tonic]) + (minor ? " minor" : " major");
}
std::string name (const Estimate& e) { return name (e.tonic, e.minor); }

struct Noise
{
    uint32_t s = 7;
    float next() // deterministic white noise in [-1, 1)
    {
        s ^= s << 13; s ^= s >> 17; s ^= s << 5;
        return (float) ((double) s / 2147483648.0 - 1.0);
    }
};

/** How fast a tone's partials fall away: saw is 1/h, bright 1/sqrt(h) (a driven 808),
    dull 1/h^2, hollow odd partials only at 1/h. */
enum class Timbre { saw, bright, dull, hollow };

double partial (Timbre timbre, int h)
{
    switch (timbre)
    {
        case Timbre::bright: return 1.0 / std::sqrt ((double) h);
        case Timbre::dull:   return 1.0 / (double) (h * h);
        case Timbre::hollow: return h % 2 == 1 ? 1.0 / (double) h : 0.0;
        case Timbre::saw:    break;
    }
    return 1.0 / (double) h;
}

/** A harmonic tone with a short fade each end, added into y. */
void tone (std::vector<float>& y, double sr, double midi, double at, double seconds, double gain, double refA,
           Timbre timbre = Timbre::saw)
{
    const double hz = refA * std::pow (2.0, (midi - 69.0) / 12.0);
    const auto i0 = (size_t) std::llround (at * sr);
    const auto n = (size_t) std::llround (seconds * sr);
    const double attack = 0.01 * sr, release = 0.04 * sr;
    for (size_t i = 0; i < n && i0 + i < y.size(); ++i)
    {
        const double t = (double) i / sr;
        double v = 0.0;
        for (int h = 1; h <= 6 && hz * h < 0.45 * sr; ++h) v += partial (timbre, h) * std::sin (2.0 * M_PI * hz * h * t);
        const double env = std::min ({ 1.0, (double) i / attack, (double) (n - i) / release });
        y[i0 + i] += (float) (gain * env * v);
    }
}

enum class Shape { primary, relativeProne };

/** Triads over a tonic bass, one chord every 0.9 s.
    primary:       I-IV-V-I, or i-iv-v-i in minor (every note of the scale, tonic heaviest).
    relativeProne: i-VI-VII-i, whose chords are also vi-IV-V of the relative major. */
std::vector<float> progression (int tonic, bool minor, double sr = 44100.0, double refA = 440.0,
                                double seconds = 14.4, Shape shape = Shape::primary, Timbre timbre = Timbre::saw)
{
    std::vector<float> y ((size_t) (seconds * sr), 0.0f);
    const int third = minor ? 3 : 4;
    const int roots[4] = { 0, shape == Shape::primary ? 5 : 8, shape == Shape::primary ? 7 : 10, 0 };
    const int thirds[4] = { third, shape == Shape::primary ? third : 4, shape == Shape::primary ? third : 4, third };
    const double step = 0.9;
    for (int c = 0; (double) c * step < seconds; ++c)
    {
        const double at = (double) c * step;
        const int root = 60 + tonic + roots[c % 4];
        tone (y, sr, root, at, step, 0.10, refA, timbre);
        tone (y, sr, root + thirds[c % 4], at, step, 0.10, refA, timbre);
        tone (y, sr, root + 7, at, step, 0.10, refA, timbre);
        tone (y, sr, 36 + tonic, at, step, 0.20, refA, timbre);
    }
    return y;
}

void burst (std::vector<float>& y, double sr, double at, double seconds, double tau, Noise* noise, double gain)
{
    const auto i0 = (size_t) std::llround (at * sr);
    const auto n = (size_t) (seconds * sr);
    double phase = 0.0;
    for (size_t i = 0; i < n && i0 + i < y.size(); ++i)
    {
        const double t = (double) i / sr, e = std::exp (-t / tau);
        if (noise != nullptr) y[i0 + i] += (float) (gain * noise->next() * e);
        else
        {
            phase += 2.0 * M_PI * (50.0 + 90.0 * std::exp (-t / 0.03)) / sr; // a kick sweeping down
            y[i0 + i] += (float) (gain * std::sin (phase) * e);
        }
    }
}

/** Kick on every beat, snare on 2 and 4, eighth-note hats, at 92 BPM (not the chord rate). */
void addDrums (std::vector<float>& y, double sr)
{
    Noise noise;
    const double beat = 60.0 / 92.0, seconds = (double) y.size() / sr;
    for (int b = 0; (double) b * beat < seconds; ++b)
    {
        burst (y, sr, (double) b * beat, 0.3, 0.07, nullptr, 0.6);
        if (b % 2 == 1) burst (y, sr, (double) b * beat, 0.25, 0.05, &noise, 0.4);
        burst (y, sr, (double) b * beat, 0.05, 0.01, &noise, 0.15);
        burst (y, sr, ((double) b + 0.5) * beat, 0.05, 0.01, &noise, 0.15);
    }
}

Estimate keyOf (const std::vector<float>& y, double sr = 44100.0)
{
    return mosh::key::estimate (y.data(), (int) y.size(), sr);
}

/** The share of audible frames in which the estimator found any pitched peak at all. */
double tonalFraction (const std::vector<float>& y, double sr = 44100.0)
{
    return mosh::key::detail::analyse (y.data(), (int) y.size(), sr).tonalFraction;
}

bool same (const Estimate& a, const Estimate& b)
{
    return a.tonic == b.tonic && a.minor == b.minor && a.confidence == b.confidence && a.margin == b.margin;
}
} // namespace

TEST_CASE ("key estimate: all 24 keys from a plain progression", "[key]")
{
    for (int minor = 0; minor < 2; ++minor)
        for (int tonic = 0; tonic < 12; ++tonic)
        {
            const auto e = keyOf (progression (tonic, minor != 0));
            INFO ("played " << name (tonic, minor != 0) << ", heard " << name (e)
                  << " (confidence " << e.confidence << ", margin " << e.margin << ")");
            CHECK (e.tonic == tonic);
            CHECK (e.minor == (minor != 0));
            CHECK (e.confidence > 0.6);
            CHECK (e.confidence <= 1.0);
            CHECK (e.margin > 0.05);
        }
}

TEST_CASE ("key estimate: brighter, duller and hollow tones keep the mode", "[key]")
{
    // A bass note's fifth partial is a major third above it. With bright tones that is
    // what turns a minor key into its parallel major, which (unlike the relative) is a
    // different set of notes.
    for (const auto timbre : { Timbre::bright, Timbre::dull, Timbre::hollow })
        for (int minor = 0; minor < 2; ++minor)
            for (int tonic = 0; tonic < 12; ++tonic)
            {
                const auto e = keyOf (progression (tonic, minor != 0, 44100.0, 440.0, 14.4, Shape::primary, timbre));
                INFO ("timbre " << (int) timbre << ": played " << name (tonic, minor != 0) << ", heard " << name (e)
                      << " (confidence " << e.confidence << ", margin " << e.margin << ")");
                CHECK (e.tonic == tonic);
                CHECK (e.minor == (minor != 0));
            }
}

TEST_CASE ("key estimate: the profile rotation, on hand-made pitch-class profiles", "[key]")
{
    using namespace mosh::key;
    for (int tonic = 0; tonic < 12; ++tonic)
    {
        std::array<double, 12> major {}, minor {};
        for (int i = 0; i < 12; ++i)
        {
            major[(size_t) ((i + tonic) % 12)] = kMajorProfile[(size_t) i];
            minor[(size_t) ((i + tonic) % 12)] = kMinorProfile[(size_t) i];
        }
        const auto a = detail::keyOfChroma (major), b = detail::keyOfChroma (minor);
        INFO ("tonic " << kNames[tonic]);
        CHECK (a.tonic == tonic);
        CHECK_FALSE (a.minor);
        CHECK (a.confidence > 0.999);
        CHECK (b.tonic == tonic);
        CHECK (b.minor);
        CHECK (b.confidence > 0.999);
        // The margin is against the best key that is NOT the relative: C major's own
        // relative (A minor) correlates at about 0.65, the next best key lower.
        CHECK (a.margin > 1.0 - detail::correlate (major, kMinorProfile, (tonic + 9) % 12));
        CHECK (b.margin > 1.0 - detail::correlate (minor, kMajorProfile, (tonic + 3) % 12));
    }
    // An empty or flat profile names no key.
    CHECK (detail::keyOfChroma ({}).tonic == -1);
    std::array<double, 12> flat;
    flat.fill (1.0);
    CHECK (detail::keyOfChroma (flat).tonic == -1);
}

TEST_CASE ("key estimate: a beat tuned 30 cents away from A = 440 reads the same key", "[key]")
{
    for (const double refA : { 432.0, 448.0 }) // -31.8 and +31.2 cents
    {
        const auto fm = keyOf (progression (5, true, 44100.0, refA));
        INFO ("A = " << refA << ": F minor heard as " << name (fm));
        CHECK (fm.tonic == 5);
        CHECK (fm.minor);
        const auto d = keyOf (progression (2, false, 44100.0, refA));
        INFO ("A = " << refA << ": D major heard as " << name (d));
        CHECK (d.tonic == 2);
        CHECK_FALSE (d.minor);
    }
}

TEST_CASE ("key estimate: halfway between two tunings gives one of the two neighbouring keys", "[key]")
{
    for (const double cents : { -50.0, 50.0 })
    {
        const double refA = 440.0 * std::pow (2.0, cents / 1200.0);
        const auto e = keyOf (progression (5, true, 44100.0, refA));
        INFO (cents << " cents: F minor heard as " << name (e));
        const int neighbour = cents < 0.0 ? 4 : 6;
        CHECK ((e.tonic == 5 || e.tonic == neighbour));
        CHECK (e.minor);
    }
}

TEST_CASE ("key estimate: a drum bed over the chords does not move the key", "[key]")
{
    for (int minor = 0; minor < 2; ++minor)
        for (int tonic = 0; tonic < 12; ++tonic)
        {
            auto y = progression (tonic, minor != 0);
            addDrums (y, 44100.0);
            const auto e = keyOf (y);
            INFO ("played " << name (tonic, minor != 0) << " with drums, heard " << name (e));
            CHECK (e.tonic == tonic);
            CHECK (e.minor == (minor != 0));
        }
}

TEST_CASE ("key estimate: 22.05, 44.1 and 48 kHz", "[key]")
{
    for (const double sr : { 22050.0, 44100.0, 48000.0 })
    {
        auto y = progression (5, true, sr);
        addDrums (y, sr);
        const auto fm = keyOf (y, sr);
        INFO (sr << " Hz: F minor heard as " << name (fm));
        CHECK (fm.tonic == 5);
        CHECK (fm.minor);
        const auto a = keyOf (progression (9, false, sr), sr);
        INFO (sr << " Hz: A major heard as " << name (a));
        CHECK (a.tonic == 9);
        CHECK_FALSE (a.minor);
    }
}

TEST_CASE ("key estimate: silence, noise and unpitched clicks give no key", "[key]")
{
    constexpr double sr = 44100.0;
    const auto n = (size_t) (12.0 * sr);

    SECTION ("silence")
    {
        const std::vector<float> y (n, 0.0f);
        CHECK (keyOf (y).tonic == -1);
    }
    SECTION ("white noise, loud and quiet")
    {
        Noise noise;
        std::vector<float> y (n);
        for (auto& v : y) v = 0.8f * noise.next();
        CHECK (keyOf (y).tonic == -1);
        CHECK (tonalFraction (y) == 0.0); // not one peak stands clear of the noise
        for (auto& v : y) v *= 0.01f;
        CHECK (keyOf (y).tonic == -1);
        CHECK (tonalFraction (y) == 0.0);
    }
    SECTION ("the Start selftest's click: 12 ms bursts at 88 BPM")
    {
        std::vector<float> y (n, 0.0f);
        const int clickLen = (int) (sr * 0.012);
        for (int beat = 0; ; ++beat)
        {
            const auto s0 = (size_t) std::llround (beat * 60.0 / 88.0 * sr);
            if (s0 >= n) break;
            for (int i = 0; i < clickLen && s0 + (size_t) i < n; ++i)
                y[s0 + (size_t) i] = (beat % 4 == 0 ? 0.9f : 0.5f) * (1.0f - (float) i / (float) clickLen)
                                     * std::sin ((float) i * (beat % 4 == 0 ? 0.6f : 0.9f));
        }
        CHECK (keyOf (y).tonic == -1);
        CHECK (tonalFraction (y) == 0.0);
    }
    SECTION ("a fast impulse train: sharp, steady partials that sit between the semitones")
    {
        // A click train is a comb of partials, one every `hz`. From about 17 a second up
        // (a 32nd roll at 140 BPM is 18.7) they are far enough apart to pass every per-peak
        // test in every frame, and only the tuning agreement stops them. The slower ones
        // (16ths at 140 and 170 BPM) are already stopped by the valley test.
        for (const double hz : { 140.0 * 4.0 / 60.0, 170.0 * 4.0 / 60.0, 140.0 * 8.0 / 60.0, 20.0, 23.0, 30.0, 40.0 })
        {
            std::vector<float> y (n, 0.0f);
            for (int c = 0; ; ++c)
            {
                const auto i = (size_t) std::llround ((double) c / hz * sr);
                if (i >= n) break;
                y[i] = 0.9f;
            }
            const auto a = mosh::key::detail::analyse (y.data(), (int) y.size(), sr);
            INFO (hz << " clicks a second: tonal fraction " << a.tonalFraction << ", tuning agreement " << a.tuningAgreement);
            CHECK (keyOf (y).tonic == -1);
        }
    }
    SECTION ("noise-burst clicks on the eighths")
    {
        Noise noise;
        std::vector<float> y (n, 0.0f);
        for (int c = 0; (double) c * 0.25 < 12.0; ++c) burst (y, sr, (double) c * 0.25, 0.03, 0.006, &noise, 0.8);
        CHECK (keyOf (y).tonic == -1);
        CHECK (tonalFraction (y) == 0.0);
    }
    SECTION ("a drum bed alone")
    {
        std::vector<float> y (n, 0.0f);
        addDrums (y, sr);
        CHECK (keyOf (y).tonic == -1);
        CHECK (tonalFraction (y) == 0.0);
    }
    SECTION ("one short note in twelve seconds of drums is not a key")
    {
        // Pitched, in tune, and far too little of it: under a fifth of the frames.
        std::vector<float> y (n, 0.0f);
        addDrums (y, sr);
        tone (y, sr, 53, 4.0, 0.8, 0.3, 440.0);
        const auto a = mosh::key::detail::analyse (y.data(), (int) y.size(), sr);
        INFO ("tonal fraction " << a.tonalFraction << ", tuning agreement " << a.tuningAgreement);
        CHECK (a.tonalFraction > 0.0);
        CHECK (a.tonalFraction < mosh::key::kMinTonalFraction);
        CHECK (a.tuningAgreement > mosh::key::kMinTuningAgreement);
        CHECK (keyOf (y).tonic == -1);
        // The same note held through most of it is one (the documented single-note limit).
        for (int i = 0; i < 10; ++i) tone (y, sr, 53, 1.0 + (double) i, 0.95, 0.3, 440.0);
        CHECK (keyOf (y).tonic == 5);
    }
}

TEST_CASE ("key estimate: one sustained note reports that note", "[key]")
{
    // The documented limit: a tuned 808 by itself is "in" its own note.
    constexpr double sr = 44100.0;
    for (const int midi : { 29, 34, 41 }) // F1, A#1, F2
    {
        std::vector<float> y ((size_t) (8.0 * sr), 0.0f);
        for (int i = 0; i < 8; ++i) tone (y, sr, midi, (double) i, 0.95, 0.5, 440.0);
        const auto e = keyOf (y);
        INFO ("note " << kNames[midi % 12] << " heard as " << name (e));
        CHECK (e.tonic == midi % 12);
    }
}

TEST_CASE ("key estimate: i-VI-VII gives the key or its relative major", "[key]")
{
    // These three chords are also vi-IV-V of the relative major; either answer is the
    // same note set, which is all AutoTune uses.
    for (int tonic = 0; tonic < 12; ++tonic)
    {
        const auto e = keyOf (progression (tonic, true, 44100.0, 440.0, 14.4, Shape::relativeProne));
        INFO ("played " << name (tonic, true) << ", heard " << name (e));
        const bool exact = e.tonic == tonic && e.minor;
        const bool relative = e.tonic == (tonic + 3) % 12 && ! e.minor;
        CHECK ((exact || relative));
    }
}

TEST_CASE ("key estimate: only the first 45 seconds are heard", "[key]")
{
    constexpr double sr = 22050.0;
    auto y = progression (5, true, sr, 440.0, 45.0);
    const auto first = keyOf (y, sr);
    CHECK (first.tonic == 5);
    CHECK (first.minor);
    const auto later = progression (11, false, sr, 440.0, 60.0); // a minute of B major after it
    y.insert (y.end(), later.begin(), later.end());
    CHECK (same (keyOf (y, sr), first));
}

TEST_CASE ("key estimate: short, empty and broken input is safe", "[key]")
{
    constexpr double sr = 44100.0;
    const auto y = progression (5, true);
    const float nan = std::numeric_limits<float>::quiet_NaN(), inf = std::numeric_limits<float>::infinity();

    CHECK (mosh::key::estimate (nullptr, 0, sr).tonic == -1);
    CHECK (mosh::key::estimate (nullptr, 1000, sr).tonic == -1);
    CHECK (mosh::key::estimate (y.data(), 0, sr).tonic == -1);
    CHECK (mosh::key::estimate (y.data(), -5, sr).tonic == -1);
    CHECK (mosh::key::estimate (y.data(), 1, sr).tonic == -1);
    CHECK (mosh::key::estimate (y.data(), 8000, sr).tonic == -1); // under one analysis frame
    CHECK (mosh::key::estimate (y.data(), (int) y.size(), 0.0).tonic == -1);
    CHECK (mosh::key::estimate (y.data(), (int) y.size(), -44100.0).tonic == -1);
    CHECK (mosh::key::estimate (y.data(), (int) y.size(), (double) nan).tonic == -1);
    CHECK (mosh::key::estimate (y.data(), (int) y.size(), (double) inf).tonic == -1);

    const std::vector<float> allNan (y.size(), nan);
    CHECK (keyOf (allNan).tonic == -1);
    const std::vector<float> allInf (y.size(), inf);
    CHECK (keyOf (allInf).tonic == -1);

    // A broken sample every quarter second (one in every analysis frame) reads as a
    // silent sample: the key is still heard.
    auto dirty = y;
    for (size_t i = 100; i < dirty.size(); i += 9973) dirty[i] = (i / 9973) % 2 == 0 ? nan : -inf;
    const auto e = keyOf (dirty);
    CHECK (std::isfinite (e.confidence));
    CHECK (std::isfinite (e.margin));
    CHECK (e.tonic == 5);
    CHECK (e.minor);

    // Samples far outside [-1, 1] do not overflow anything.
    auto loud = y;
    for (auto& v : loud) v *= 1.0e6f;
    const auto big = keyOf (loud);
    CHECK (big.tonic == 5);
    CHECK (big.minor);
}

TEST_CASE ("key estimate: the same input gives the same answer", "[key]")
{
    auto y = progression (8, true);
    addDrums (y, 44100.0);
    const auto a = keyOf (y), b = keyOf (y);
    CHECK (a.tonic == 8);
    CHECK (same (a, b));
}
