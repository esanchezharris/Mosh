// The offline key estimate behind detect_clip_analysis (src/audio/KeyEstimate.h).
// Everything here is synthesised: chord progressions from harmonic tones, a drum bed, and
// the unpitched material that must give no key at all. That proves the arithmetic (the
// tuning fold, the profile rotation, the no-key gate), not accuracy on real beats; the
// real-beat check is the owner's START-key row.
#include <catch2/catch_test_macros.hpp>

#include "audio/KeyEstimate.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <initializer_list>
#include <limits>
#include <string>
#include <utility>
#include <vector>

namespace
{
using mosh::key::Estimate;
using mosh::key::kPi;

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
        for (int h = 1; h <= 6 && hz * h < 0.45 * sr; ++h) v += partial (timbre, h) * std::sin (2.0 * kPi * hz * h * t);
        const double env = std::min ({ 1.0, (double) i / attack, (double) (n - i) / release });
        y[i0 + i] += (float) (gain * env * v);
    }
}

enum class Shape { primary, relativeProne };

/** Triads over a tonic bass, one chord every 0.9 s.
    primary:       I-IV-V-I, or i-iv-v-i in minor (every note of the scale, tonic heaviest).
    relativeProne: i-VI-VII-i, whose chords are also vi-IV-V of the relative major. */
std::vector<float> progression (int tonic, bool minor, double sr = 44100.0, double refA = 440.0,
                                double seconds = 14.4, Shape shape = Shape::primary, Timbre timbre = Timbre::saw,
                                int bassMidi = 36, double bassGain = 0.20)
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
        tone (y, sr, bassMidi + tonic, at, step, bassGain, refA, timbre);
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
            phase += 2.0 * kPi * (50.0 + 90.0 * std::exp (-t / 0.03)) / sr; // a kick sweeping down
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

/** A kick that rings at one pitch: a sine at `hz` dying away over `tau` seconds, every
    `every` seconds. Unlike burst()'s kick it does not sweep, so it has a pitch of its own. */
void addRingingKick (std::vector<float>& y, double sr, double hz, double gain, double tau = 0.1, double every = 60.0 / 92.0)
{
    const double seconds = (double) y.size() / sr;
    const auto n = (size_t) (std::min (every, 6.0 * tau) * sr);
    for (int b = 0; (double) b * every < seconds; ++b)
    {
        const auto i0 = (size_t) std::llround ((double) b * every * sr);
        for (size_t i = 0; i < n && i0 + i < y.size(); ++i)
        {
            const double t = (double) i / sr;
            y[i0 + i] += (float) (gain * std::exp (-t / tau) * std::sin (2.0 * kPi * hz * t));
        }
    }
}

double peakOf (const std::vector<float>& y)
{
    double top = 0.0;
    for (const float v : y) top = std::max (top, (double) std::abs (v));
    return top;
}

/** Noise whose spectrum falls with frequency: pink (-3 dB an octave) or brown (-6 dB). */
std::vector<float> tiltedNoise (double seconds, double sr, bool brown, uint32_t seed = 7)
{
    Noise noise;
    noise.s = seed;
    std::vector<float> y ((size_t) (seconds * sr));
    double b0 = 0.0, b1 = 0.0, b2 = 0.0, acc = 0.0;
    for (auto& v : y)
    {
        const double w = noise.next();
        if (brown)
        {
            acc = 0.995 * acc + 0.05 * w; // a leaky integrator
            v = (float) acc;
        }
        else
        {
            // Paul Kellet's economy pink filter.
            b0 = 0.99765 * b0 + w * 0.0990460;
            b1 = 0.96300 * b1 + w * 0.2965164;
            b2 = 0.57000 * b2 + w * 1.0526913;
            v = (float) (0.2 * (b0 + b1 + b2 + w * 0.1848));
        }
    }
    return y;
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
        // The margin is against the best key that is NOT the relative (which shares the
        // scale), on the weighted scores: about 0.16 for a major profile and 0.21 for a
        // minor one, well clear of the card's "sure" margin (beatSuggest.ts, 0.05).
        CHECK (a.margin > 0.15);
        CHECK (b.margin > 0.15);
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

TEST_CASE ("key estimate: a bass below 55 Hz does not turn a minor beat major", "[key]")
{
    // Most 808 roots sit between C1 and A1 (32.7 to 55 Hz), under the band the key is read
    // from. Their overtones are in it, and the fifth one is a major third above the root:
    // undiscounted, a driven 808 on F1 puts an A natural into every frame of F minor.
    for (const auto timbre : { Timbre::bright, Timbre::saw })
        for (int tonic = 0; tonic < 12; ++tonic)
        {
            const auto y = progression (tonic, true, 44100.0, 440.0, 14.4, Shape::primary, timbre, 24);
            const auto e = keyOf (y);
            INFO ("timbre " << (int) timbre << ": played " << name (tonic, true) << " over a bass at "
                  << 440.0 * std::pow (2.0, (24.0 + tonic - 69.0) / 12.0) << " Hz, heard " << name (e)
                  << " (confidence " << e.confidence << ", margin " << e.margin << ")");
            CHECK (e.tonic == tonic);
            CHECK (e.minor);
        }
    // The low root is folded on the same tuning as everything else.
    for (const double refA : { 432.0, 448.0 })
    {
        const auto e = keyOf (progression (5, true, 44100.0, refA, 14.4, Shape::primary, Timbre::bright, 24));
        INFO ("A = " << refA << ": F minor over F1 heard as " << name (e));
        CHECK (e.tonic == 5);
        CHECK (e.minor);
    }
    // And the major stays major.
    for (int tonic = 0; tonic < 12; ++tonic)
    {
        const auto e = keyOf (progression (tonic, false, 44100.0, 440.0, 14.4, Shape::primary, Timbre::bright, 24));
        INFO ("played " << name (tonic, false) << " over a low bass, heard " << name (e));
        CHECK (e.tonic == tonic);
        CHECK_FALSE (e.minor);
    }
}

TEST_CASE ("key estimate: drums and a ringing kick over a bass below 55 Hz keep the minor key", "[key]")
{
    // The low root is what explains the bass's fifth partial (a major third). A kick that
    // thumps in the same octave could pull the root's measured pitch away from it, or lift
    // the local median so the root is no peak at all, and the third would come back.
    // Two kicks, each as loud (at its peak) as the whole bed: one 35 cents above the bass
    // root, one at a fixed 50 Hz (between G1 and G#1, wherever the key is).
    constexpr double sr = 44100.0;
    for (const auto timbre : { Timbre::bright, Timbre::saw })
        for (const bool nearRoot : { true, false })
            for (int tonic = 0; tonic < 12; ++tonic)
            {
                auto y = progression (tonic, true, sr, 440.0, 14.4, Shape::primary, timbre, 24);
                const double bed = peakOf (y);
                const double rootHz = 440.0 * std::pow (2.0, (24.0 + tonic - 69.0) / 12.0);
                const double kickHz = nearRoot ? rootHz * std::pow (2.0, 35.0 / 1200.0) : 50.0;
                addDrums (y, sr);
                addRingingKick (y, sr, kickHz, bed);
                const auto e = keyOf (y);
                INFO ("timbre " << (int) timbre << ": played " << name (tonic, true) << " over a bass at " << rootHz
                      << " Hz with drums and a kick ringing at " << kickHz << " Hz, heard " << name (e)
                      << " (confidence " << e.confidence << ", margin " << e.margin << ")");
                CHECK (e.tonic == tonic);
                CHECK (e.minor);
            }
}

TEST_CASE ("key estimate: the limit of a kick louder than the beat: the tonic holds, the mode may not", "[key]")
{
    // A documented limit, pinned as it is (KeyEstimate.h, "Known limits"). The kick is a
    // pitch of its own. At 50 Hz and 6 dB over everything else together it reads as a G:
    // over a driven sub bass that turns D, D# and A# minor into their parallel majors
    // (measured 2026-12-02; a wider overtone tolerance for low roots changes nothing, so
    // it is the kick's note, not a root the discount missed). A kick sitting near the bass
    // root does not do it. Whatever the mode, the tonic is right and a key is still named.
    constexpr double sr = 44100.0;
    int parallelMajor = 0;
    for (int tonic = 0; tonic < 12; ++tonic)
    {
        auto y = progression (tonic, true, sr, 440.0, 14.4, Shape::primary, Timbre::bright, 24);
        const double bed = peakOf (y);
        addDrums (y, sr);
        addRingingKick (y, sr, 50.0, bed * 2.0);
        const auto e = keyOf (y);
        INFO ("played " << name (tonic, true) << " under a 50 Hz kick at +6 dB, heard " << name (e));
        CHECK (e.tonic == tonic);
        if (! e.minor) ++parallelMajor;

        auto onRoot = progression (tonic, true, sr, 440.0, 14.4, Shape::primary, Timbre::bright, 24);
        addDrums (onRoot, sr);
        addRingingKick (onRoot, sr, 440.0 * std::pow (2.0, (24.0 + tonic - 69.0) / 12.0), bed * 2.0);
        const auto n = keyOf (onRoot);
        INFO ("played " << name (tonic, true) << " under a kick on the bass root at +6 dB, heard " << name (n));
        CHECK (n.tonic == tonic);
        CHECK (n.minor);
    }
    INFO (parallelMajor << " of 12 minor keys read as their parallel major");
    CHECK (parallelMajor <= 3); // 3 today; fewer is an improvement, more is a regression
}

TEST_CASE ("key estimate: a bass far louder than the chords does not turn a major beat minor", "[key]")
{
    // The bass's fifth partial is discounted at 1/sqrt(5) of the root, and it lands on the
    // major third. With the bass 12 or 18 dB over each chord note the discount is larger
    // than the third the chord really plays, so the tonic chord loses it; the key must
    // still read major from the rest. A dull bass is the hard case: it has almost no fifth
    // partial of its own, so everything the discount takes is the chord's.
    // (Measured 2026-12-02: it does, with room to spare. Even with the fifth partial
    // discounted in full, and on a one-chord vamp, root and fifth alone read major. So no
    // change to the discount share makes this case fail; it guards the mode itself.)
    for (const auto timbre : { Timbre::bright, Timbre::dull })
        for (const int bassMidi : { 24, 36 })
            for (const double db : { 12.0, 18.0 })
                for (int tonic = 0; tonic < 12; ++tonic)
                {
                    const auto e = keyOf (progression (tonic, false, 44100.0, 440.0, 14.4, Shape::primary, timbre, bassMidi,
                                                       0.10 * std::pow (10.0, db / 20.0)));
                    INFO ("timbre " << (int) timbre << ", bass at MIDI " << bassMidi + tonic << ", " << db
                          << " dB over each chord note: played " << name (tonic, false) << ", heard " << name (e)
                          << " (confidence " << e.confidence << ", margin " << e.margin << ")");
                    CHECK (e.tonic == tonic);
                    CHECK_FALSE (e.minor);
                }
    // The other way round, a minor beat under the same bass stays minor at +12 dB. At
    // +18 dB a DRIVEN bass below 55 Hz is a documented limit: its fifth partial then
    // outweighs the chords' minor third in 3 of 12 keys (D#, A, A#), which read as the
    // parallel major. The tonic holds.
    for (const int bassMidi : { 24, 36 })
        for (int tonic = 0; tonic < 12; ++tonic)
        {
            const auto e = keyOf (progression (tonic, true, 44100.0, 440.0, 14.4, Shape::primary, Timbre::bright, bassMidi,
                                               0.10 * std::pow (10.0, 12.0 / 20.0)));
            INFO ("bass at MIDI " << bassMidi + tonic << ", 12 dB over each chord note: played " << name (tonic, true) << ", heard " << name (e));
            CHECK (e.tonic == tonic);
            CHECK (e.minor);
        }
    int parallelMajor = 0;
    for (int tonic = 0; tonic < 12; ++tonic)
    {
        const auto e = keyOf (progression (tonic, true, 44100.0, 440.0, 14.4, Shape::primary, Timbre::bright, 24,
                                           0.10 * std::pow (10.0, 18.0 / 20.0)));
        INFO ("driven bass below 55 Hz, 18 dB over each chord note: played " << name (tonic, true) << ", heard " << name (e));
        CHECK (e.tonic == tonic);
        if (! e.minor) ++parallelMajor;
    }
    INFO (parallelMajor << " of 12 minor keys read as their parallel major");
    CHECK (parallelMajor <= 3); // 3 today
}

TEST_CASE ("key estimate: a loud kick ringing between the semitones does not take the key away", "[key]")
{
    // The kick is one source among many, however loud: it must neither out-vote the
    // instruments on the tuning (the notes would be rounded against the kick's grid) nor
    // spoil the agreement so that a plainly tonal beat reads as "no key".
    constexpr double sr = 44100.0;
    for (const double cents : { -45.0, -40.0, 40.0, 45.0 })
        for (const double gainDb : { 0.0, 6.0, 12.0 })
        {
            auto y = progression (5, true);
            const double bed = peakOf (y);
            // 58.27 Hz is A#1; `cents` away from it is between two semitones. The gain is
            // the kick's peak against the peak of everything else together.
            addRingingKick (y, sr, 58.27 * std::pow (2.0, cents / 1200.0), bed * std::pow (10.0, gainDb / 20.0));
            const auto a = mosh::key::detail::analyse (y.data(), (int) y.size(), sr);
            const auto e = keyOf (y);
            INFO ("kick " << cents << " cents off, " << gainDb << " dB over the bed: heard " << name (e)
                  << " (tuning agreement " << a.tuningAgreement << ", tuning " << a.tuningSemitones << ")");
            CHECK (a.tonal);
            CHECK (a.tuningAgreement > 0.7);
            CHECK (std::abs (a.tuningSemitones) < 0.05);
            CHECK (e.tonic == 5);
            // The kick is still a pitch (an A#, the fourth), and at +12 dB there is enough
            // of it to tip the mode. The key's letter and the tuning are what must hold.
            if (gainDb <= 6.0) CHECK (e.minor);
        }
}

TEST_CASE ("key estimate: tilted noise and single-partial drums give no key", "[key]")
{
    constexpr double sr = 44100.0;
    SECTION ("pink and brown noise, 2 s and 45 s")
    {
        for (const bool brown : { false, true })
            for (const double seconds : { 2.0, 45.0 })
                for (const uint32_t seed : { 7u, 1234567u, 99u })
                {
                    const auto y = tiltedNoise (seconds, sr, brown, seed);
                    const auto a = mosh::key::detail::analyse (y.data(), (int) y.size(), sr);
                    INFO ((brown ? "brown" : "pink") << " noise, " << seconds << " s, seed " << seed << ": tonal fraction "
                          << a.tonalFraction << ", agreement " << a.tuningAgreement);
                    CHECK (keyOf (y).tonic == -1);
                    CHECK (a.tonalFraction < mosh::key::kMinTonalFraction);
                }
    }
    SECTION ("a tom or snare one-shot: one dying partial")
    {
        for (const double hz : { 98.0, 147.0, 185.0, 220.0 }) // in tune with A = 440 on purpose
            for (const double seconds : { 0.6, 1.0 })
            {
                std::vector<float> y ((size_t) (seconds * sr), 0.0f);
                addRingingKick (y, sr, hz, 0.8, 0.25, 10.0);
                const auto a = mosh::key::detail::analyse (y.data(), (int) y.size(), sr);
                INFO (hz << " Hz one-shot, " << seconds << " s: tonal fraction " << a.tonalFraction << ", agreement "
                      << a.tuningAgreement << ", pitch classes " << a.pitchClasses);
                CHECK (keyOf (y).tonic == -1);
            }
    }
    SECTION ("a drum loop whose kick rings at one pitch")
    {
        std::vector<float> y ((size_t) (12.0 * sr), 0.0f);
        addDrums (y, sr);
        addRingingKick (y, sr, 55.0, 0.8, 0.15); // A1, dead in tune
        const auto a = mosh::key::detail::analyse (y.data(), (int) y.size(), sr);
        INFO ("tonal fraction " << a.tonalFraction << ", agreement " << a.tuningAgreement << ", pitch classes " << a.pitchClasses);
        CHECK (keyOf (y).tonic == -1);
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

/** A single-note line, one note at a time, over and over: (semitones over the tonic, seconds). */
static std::vector<float> melodyLine (int tonic, std::initializer_list<std::pair<int, double>> notes, double sr = 44100.0,
                               double seconds = 14.4)
{
    std::vector<float> y ((size_t) (seconds * sr), 0.0f);
    for (double at = 0.0; at < seconds;)
        for (const auto& [step, length] : notes)
        {
            if (at >= seconds) break;
            tone (y, sr, 60 + tonic + step, at, length, 0.3, 440.0);
            at += length;
        }
    return y;
}

// The commonest miss on the owner's loops (2026-12-14): a line that dwells on its fifth
// was read as the key a fifth up, by the profile alone, although the line plays the one
// note that key does not have. The scale term (kScaleWeight) puts it back.
TEST_CASE ("key estimate: a melody that dwells on its fifth keeps its own key", "[key]")
{
    for (int tonic = 0; tonic < 12; ++tonic)
    {
        // Minor: the fifth held, then down the scale through the flat sixth.
        const auto m = keyOf (melodyLine (tonic, { { 7, 1.35 }, { 8, 0.45 }, { 7, 0.9 }, { 5, 0.45 }, { 3, 0.45 },
                                                   { 2, 0.45 }, { 0, 0.45 }, { 10, 0.45 } }));
        INFO ("minor line on " << kNames[tonic] << ", heard " << name (m));
        CHECK (m.tonic == tonic);
        CHECK (m.minor);
        // Major: the fifth held, then down through the fourth.
        const auto M = keyOf (melodyLine (tonic, { { 7, 1.35 }, { 5, 0.45 }, { 7, 0.9 }, { 4, 0.45 }, { 2, 0.45 },
                                                   { 0, 0.45 }, { 11, 0.45 } }));
        INFO ("major line on " << kNames[tonic] << ", heard " << name (M));
        CHECK (M.tonic == tonic);
        CHECK_FALSE (M.minor);
    }
}

TEST_CASE ("key estimate: the scale decides between keys a fifth apart, the profile within a scale", "[key]")
{
    using namespace mosh::key;
    // An A minor fragment, weighted as the line above folds: E far the loudest, every other
    // note of A minor present, F (A minor's flat sixth, not in E minor) as loud as the rest.
    // C C# D D# E F F# G G# A A# B
    const std::array<double, 12> fragment { 0.09, 0, 0.10, 0, 0.47, 0.09, 0, 0.07, 0, 0.08, 0, 0.10 };
    // The profile alone prefers E minor (E is its tonic) ...
    CHECK (detail::correlate (fragment, kMinorProfile, 4) > detail::correlate (fragment, kMinorProfile, 9));
    // ... the weighted score does not.
    const auto e = detail::keyOfChroma (fragment);
    INFO ("heard " << name (e));
    CHECK (e.tonic == 9);
    CHECK (e.minor);
    // Confidence is still the chosen key's own profile correlation; the margin is on the
    // weighted scores, against the best key that is not the relative.
    CHECK (e.confidence == detail::correlate (fragment, kMinorProfile, 9));
    double other = -1.0;
    for (int k = 0; k < 24; ++k)
        if (k != 12 + 9 && k != 0) other = std::max (other, detail::keyScore (fragment, k));
    CHECK (std::abs (e.margin - (detail::keyScore (fragment, 12 + 9) - other)) < 1.0e-12);
    // Relative keys share a scale: the scale term is the same for both, so A minor against
    // C major is the profile's call alone.
    CHECK (detail::correlate (fragment, kMajorScale, 0) == detail::correlate (fragment, kMajorScale, (9 + 3) % 12));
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

// Retired on purpose 2026-12-14 (friends round 2): "only the first 45 seconds are heard".
// The key now reads the same parts as the tempo (mosh::bpm::plan: all of it up to 120 s,
// else 8 evenly spaced 15 s windows), so a beat whose harmony comes in late gets a key.
TEST_CASE ("key estimate: harmony that starts after 50 seconds of drums is heard", "[key]")
{
    constexpr double sr = 22050.0;
    std::vector<float> y ((size_t) (50.0 * sr), 0.0f);
    addDrums (y, sr);
    CHECK (keyOf (y, sr).tonic == -1); // the drums alone: no key, as before
    const auto later = progression (5, true, sr, 440.0, 40.0);
    y.insert (y.end(), later.begin(), later.end());
    const auto e = keyOf (y, sr);
    INFO ("heard " << name (e));
    CHECK (e.tonic == 5);
    CHECK (e.minor);
}

TEST_CASE ("key estimate: a long beat is read in windows across its whole length", "[key]")
{
    // 200 s: 70 s of drums, then F minor to the end. Past 120 s only 8 windows of 15 s are
    // read, spread from the start to the end; the late ones carry the key.
    constexpr double sr = 22050.0;
    std::vector<float> y ((size_t) (70.0 * sr), 0.0f);
    addDrums (y, sr);
    const auto later = progression (5, true, sr, 440.0, 130.0);
    y.insert (y.end(), later.begin(), later.end());
    const auto e = keyOf (y, sr);
    INFO ("heard " << name (e));
    CHECK (e.tonic == 5);
    CHECK (e.minor);

    // The windows are what is read: the same answer from the windows handed over directly.
    const auto segments = mosh::key::planSegments (y.data(), (int) y.size(), sr);
    CHECK (segments.size() == (size_t) mosh::bpm::kWindowCount);
    CHECK (same (mosh::key::estimateSegments (segments, sr), e));
}

TEST_CASE ("key estimate: a peak is stable only against a frame of its own window", "[key]")
{
    // The windows are separate stretches of the song: the last frame of one and the first of
    // the next are not neighbours in time, so a partial they share does not make either
    // stable. Twelve windows of exactly one analysis frame each (4096 points at ~11 kHz),
    // cut from F minor: within each window no frame has a neighbour, nothing is stable, and
    // there is no key. Pooling the frames across windows as neighbours would hear F minor.
    constexpr double sr = 44100.0;
    const auto y = progression (5, true, sr, 440.0, 40.0);
    const int oneFrame = 18000; // 4500 points after decimating by 4: one 4096 frame, not two
    std::vector<mosh::key::Segment> single;
    for (int w = 0; w < 12; ++w)
        single.push_back ({ y.data() + (size_t) w * (size_t) (3.0 * sr), oneFrame });
    const auto lone = mosh::key::estimateSegments (single, sr);
    INFO ("one-frame windows heard " << name (lone));
    CHECK (lone.tonic == -1);

    // The same twelve places, each window three frames long, do give the key: the frames
    // within a window are neighbours.
    std::vector<mosh::key::Segment> longer;
    for (int w = 0; w < 12; ++w)
        longer.push_back ({ y.data() + (size_t) w * (size_t) (3.0 * sr), oneFrame + 2 * 4096 });
    const auto heard = mosh::key::estimateSegments (longer, sr);
    INFO ("three-frame windows heard " << name (heard));
    CHECK (heard.tonic == 5);
    CHECK (heard.minor);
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
