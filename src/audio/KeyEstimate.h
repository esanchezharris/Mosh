#pragma once

// Offline key estimate for a beat, behind detect_clip_analysis. Header-only and JUCE-free so
// MoshTests can unit it (tests/test_key_estimate.cpp). It shares the FFT in BpmEstimate.h.
//
// What it does, in order:
//   1. low-passes and decimates to about 11 kHz the parts of the beat mosh::bpm::plan names
//      (all of it up to 120 s, else 8 evenly spaced 15 s windows), each on its own;
//   2. takes a Hann STFT (4096 points, ~0.37 s, a quarter-frame hop) and keeps, per frame,
//      the spectral peaks up to 2000 Hz that stand well above the median of the spectrum
//      around them, have a valley on both sides, and are there in a neighbouring frame too;
//   3. decides, from the peaks between 55 and 2000 Hz, whether there is any pitch to speak
//      of (the TONALNESS gate below) BEFORE it correlates anything. Unpitched material
//      stops here with no key;
//   4. finds how far the beat sits from A = 440 Hz (kept internal), discounts peaks that
//      a lower peak (down to 27 Hz: an 808's root) explains as its overtone, folds the rest
//      to twelve pitch classes, and scores that profile against each of the 24 keys (below).
//      The windows' frames are pooled: the gate counts them all and the profile sums them,
//      so a drumless opening does not hide a later key.
//
// How a key is scored: the correlation with that key's probe-tone profile, plus
// kScaleWeight times the correlation with its scale (its seven notes, all alike), over
// 1 + kScaleWeight so the score stays within -1..1. The profile alone leans on the tonic and
// the fifth, so a melody that dwells on its fifth reads as the key a fifth up, whose scale
// differs by one note the beat plays (a minor beat's flat sixth, a major beat's fourth). The
// scale term counts every note inside the scale alike, so the note the beat plays decides
// the scale and the profile picks the tonic within it. Relative keys share a scale, so the
// profile alone chooses between them, as before. Measured on the owner's 300 labelled loops
// and beats (2026-12-14; filename keys, A/B halves by manifest order): exact or relative went
// from 61 to 73 of 150 on half A (where the weight was chosen) and 73 to 82 on half B, with
// "sure" answers right 70 % of the time instead of 60 %.
//
// Why the gate is not the correlation: the best of 24 correlations over twelve random
// bins is typically 0.5 to 0.7, so "r below some floor" cannot tell noise from music.
// The correlation and the margin are only for the caller's "how sure" wording.
//
// Key profiles: the probe-tone ratings of Krumhansl & Kessler, "Tracing the dynamic
// changes in perceived tonal organization in a spatial representation of musical keys",
// Psychological Review 89(4), 1982 (also tabulated in Krumhansl, "Cognitive Foundations
// of Musical Pitch", 1990). The numbers below are those published ratings. Nothing here
// was taken from libKeyFinder (GPL) or Essentia (AGPL) source.
//
// Known limits:
//   - Relative major/minor are confused (A minor for C major and back). Harmless to
//     AutoTune: the note set is the same.
//   - Modal beats report the major or minor key with the same seven notes, not their own
//     tonic: a G dorian loop (G minor with E natural) reads as F major or D minor. Its notes
//     are right for AutoTune; its name differs from a producer's "G minor".
//   - A loop that hardly plays its own tonic (a fragment meant to sit over a bass that is
//     not in the file) can only be named from the notes it has: often the key a fifth away,
//     which shares six of its seven notes.
//   - A tuned 808 (or any single sustained note with overtones, a long distorted kick
//     included) on its own reports its own note as the tonic.
//   - A loud kick that rings at one pitch is heard as that note: it cannot move the tuning
//     or close the gate, but enough of it can tip major against minor. Measured on the
//     synthesised progressions (2026-12-02): a kick ringing at 50 Hz, 6 dB over everything
//     else together, turns 3 of 12 minor keys over a driven sub bass into their parallel
//     major; as loud as the rest, or sitting near the bass root, it turns none. Widening
//     the overtone tolerance for low roots does not change that: it is the kick's own note.
//   - A driven bass below 55 Hz that is 18 dB over each chord note does the same to 3 of
//     12 minor keys (its fifth partial outweighs the chords' minor third); at 12 dB, none.
//     A major key stays major under the loud bass (the kick case is tested in minor only).
//   - Unpitched drums give no key. So does one bare sine (a tom, a clean sub with nothing
//     over it), and a beat whose pitched part is too sparse, too short-noted or too far
//     out of tune with itself to pass the gate.
//   - A beat halfway between two tunings (about 50 cents off A = 440) reports one of the
//     two neighbouring keys.
//   - The windows are pooled into one profile: a key change is not followed, and a song
//     that moves between two keys reports a blend (often one of them, sometimes a
//     neighbour of both).
//   - On the owner's labelled corpus (300 files, mostly loops of 2 to 30 s, filename keys)
//     155 get the labelled key or its relative, 50 give no key (vocals that glide,
//     one-shots, drum stems) and the rest are a fifth off or wrong. The unit tests are synthesised; whether
//     the key is right on a real beat by ear is the owner's START-key row.

#include "audio/BpmEstimate.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <complex>
#include <cstddef>
#include <utility>
#include <vector>

namespace mosh::key
{
struct Estimate
{
    int tonic = -1;          // 0 = C .. 11 = B; -1 when no key was heard
    bool minor = false;
    double confidence = 0.0; // correlation with the chosen key's profile, 0..1
    double margin = 0.0;     // its key score (profile and scale) minus the best key that is not its relative
};

// Pi, spelt out: <cmath> has the usual macro only as an extension (not under MSVC or a
// strict ISO mode).
constexpr double kPi = 3.14159265358979323846;

constexpr double kTargetRate = 11025.0;
constexpr int kFftSize = 4096;
constexpr int kHop = 1024;
constexpr double kLowHz = 55.0;
constexpr double kHighHz = 2000.0;

// Peaks are also looked for from here up to kLowHz. Most 808 roots sit between C1 and A1
// (32.7 to 55 Hz), and their fifth partial (a major third over the root) is well inside
// the band above: without the root to explain it, it reads as a note of its own. These low
// peaks explain overtones and are folded into the profile, but the gate does not count
// them: down there a kick's thump and a note look too much alike.
constexpr double kDiscountLowHz = 27.0;

// A peak has to be this many times the median magnitude of the spectrum AROUND it (an
// octave either side, taken per half-octave band). Noise tops out near 3 to 4 times its
// median, so 8 leaves noise with no peaks. The median is local because a whole-band one
// sits near 1 kHz: under noise that falls with frequency (brown noise, a drum loop with a
// heavy low end) every low bin would already stand 8 times clear of it.
constexpr double kPeakToMedian = 8.0;
// ... within 30 dB of the frame's strongest peak,
constexpr double kPeakFloor = 0.03;
// ... and four times the lowest bin 3 to 6 bins away on each side. A single drum hit is a
// smooth hump in the spectrum and has no such valleys.
constexpr double kValleyRatio = 4.0;
// ... and within this many semitones of a peak in the previous or next frame.
constexpr double kStableSemitones = 0.3;

// The gate. A frame is "tonal" when it holds at least one such peak; the signal has a key
// only when enough of its audible frames are tonal and the peaks agree on a tuning. The
// second part is what stops a fast click or hat roll: a click train is a comb of evenly
// spaced partials, sharp and steady in every frame, but they fall anywhere between the
// semitones, while notes played on one instrument tuning cluster at one offset.
//
// Each frame has one vote on the tuning, shared among its peaks by the square root of their
// magnitude (as the pitch-class fold weights them): a kick that rings between the semitones
// is then one voice among the instruments however loud it is, and can neither take the
// tuning over nor spoil the agreement of a plainly tonal beat.
constexpr double kMinTonalFraction = 0.2;
constexpr double kMinTuningAgreement = 0.45;
// A key also needs at least three pitch classes among its peaks, each with this share of
// the total. One dying sine (a tom, a snare's body, a kick that rings) is a single pitch
// class that agrees with itself perfectly; it says nothing about major or minor. A single
// NOTE with overtones still passes: its third and fifth partials are two more classes.
constexpr int kMinPitchClasses = 3;
constexpr double kPitchClassShare = 0.05;

// Overtones 2..7 of a lower peak in the same frame are discounted before the fold.
constexpr int kOvertones = 7;
constexpr double kOvertoneSemitones = 0.25;

// Frames this far below the loudest one (and anything under -80 dBFS) are not counted.
constexpr double kQuietFrame = 0.01;
constexpr double kSilentRms = 1.0e-4;

// Krumhansl & Kessler (1982) probe-tone ratings, tonic first.
constexpr std::array<double, 12> kMajorProfile { 6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88 };
constexpr std::array<double, 12> kMinorProfile { 6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17 };

// The major scale from its tonic, every note alike (a minor key's scale is its relative
// major's). How much its correlation counts against the profile's: chosen on half A of the
// owner's labelled corpus from 1, 1.5, 2, 2.5, 3, 4 and 6 (3 scored best; 2 to 6 all
// beat the profile alone on both halves).
constexpr std::array<double, 12> kMajorScale { 1, 0, 1, 0, 1, 1, 0, 1, 0, 1, 0, 1 };
constexpr double kScaleWeight = 3.0;

namespace detail
{
struct Peak
{
    double pitch = 0.0; // MIDI note number, fractional, against A = 440
    double mag = 0.0;
    double own = 0.0;   // mag less what lower partials in the frame explain as their overtone
    bool stable = false;
    bool sub = false;   // below kLowHz: explains overtones and is folded, but has no say in the gate
};

struct Analysis
{
    std::array<double, 12> chroma {}; // tuning-corrected, zero when not tonal
    int audibleFrames = 0;
    double tonalFraction = 0.0;   // audible frames holding at least one stable peak
    double tuningAgreement = 0.0; // 0 = peaks anywhere between semitones, 1 = all at one offset
    double tuningSemitones = 0.0; // -0.5..0.5, how far the beat sits from A = 440
    int pitchClasses = 0;         // pitch classes holding kPitchClassShare of the peaks or more
    bool tonal = false;           // the gate's answer
};

/** Low-pass and keep every `factor`-th sample. Non-finite samples read as silence. */
inline std::vector<double> decimate (const float* mono, int numSamples, int factor)
{
    auto clean = [] (float v) { return std::isfinite (v) ? (double) v : 0.0; };
    if (factor <= 1)
    {
        std::vector<double> y ((size_t) numSamples);
        for (int i = 0; i < numSamples; ++i) y[(size_t) i] = clean (mono[i]);
        return y;
    }
    // Hann-windowed sinc, cut-off a quarter of the new rate: flat enough to 2 kHz, and
    // nothing above the new Nyquist folds back under 2 kHz.
    const int half = 6 * factor, taps = 2 * half + 1;
    const double fc = 0.25 / (double) factor; // cycles per input sample
    std::vector<double> h ((size_t) taps);
    double sum = 0.0;
    for (int t = 0; t < taps; ++t)
    {
        const double m = (double) (t - half);
        const double sinc = m == 0.0 ? 2.0 * fc : std::sin (2.0 * kPi * fc * m) / (kPi * m);
        h[(size_t) t] = sinc * (0.5 - 0.5 * std::cos (2.0 * kPi * (double) t / (double) (taps - 1)));
        sum += h[(size_t) t];
    }
    for (auto& v : h) v /= sum;

    const int outN = numSamples / factor;
    std::vector<double> y ((size_t) outN);
    for (int j = 0; j < outN; ++j)
    {
        const int centre = j * factor;
        const int t0 = std::max (0, half - centre), t1 = std::min (taps, numSamples - centre + half);
        double acc = 0.0;
        for (int t = t0; t < t1; ++t) acc += h[(size_t) t] * clean (mono[centre + t - half]);
        y[(size_t) j] = acc;
    }
    return y;
}

} // namespace detail

/** A part of the signal to read (see mosh::bpm::plan). */
struct Segment
{
    const float* samples = nullptr;
    int numSamples = 0;
};

namespace detail
{
inline Analysis analyseSegments (const std::vector<Segment>& segments, double sampleRate)
{
    Analysis out;
    if (! (sampleRate >= 4000.0) || ! std::isfinite (sampleRate)) return out;

    // Each segment is decimated on its own; frames never straddle two segments, and a
    // peak is "stable" only against a neighbouring frame of the same segment.
    const int factor = std::max (1, (int) std::lround (sampleRate / kTargetRate));
    const double rate = sampleRate / (double) factor;
    std::vector<double> x;
    std::vector<size_t> frameStart;
    std::vector<int> frameSeg;
    for (size_t si = 0; si < segments.size(); ++si)
    {
        const auto& seg = segments[si];
        if (seg.samples == nullptr || seg.numSamples <= 0) continue;
        const auto part = decimate (seg.samples, seg.numSamples, factor);
        if ((int) part.size() < kFftSize) continue;
        const size_t base = x.size();
        x.insert (x.end(), part.begin(), part.end());
        for (size_t at = 0; at + (size_t) kFftSize <= part.size(); at += (size_t) kHop)
        {
            frameStart.push_back (base + at);
            frameSeg.push_back ((int) si);
        }
    }
    const int frames = (int) frameStart.size();
    if (frames == 0) return out;

    const double binHz = rate / (double) kFftSize;
    const int valley = 6;
    const int subLo = std::max (valley + 1, (int) std::ceil (kDiscountLowHz / binHz));
    const int lo = std::max (subLo, (int) std::ceil (kLowHz / binHz));
    const int hi = std::min (kFftSize / 2 - valley - 2, (int) std::floor (std::min (kHighHz, 0.45 * rate) / binHz));
    if (hi - lo < 16) return out;

    // Half-octave bands from subLo up; each has the median of the octave either side of it.
    std::vector<int> bandOf ((size_t) (hi + 1), 0);
    std::vector<std::pair<int, int>> bandWindow; // first and last bin the band's median is taken over
    for (int b = 0; ; ++b)
    {
        const double from = (double) subLo * std::pow (2.0, 0.5 * (double) b);
        if (from > (double) hi) break;
        const double centre = from * std::pow (2.0, 0.25);
        bandWindow.push_back ({ std::max (subLo, (int) std::floor (0.5 * centre)), std::min (hi, (int) std::ceil (2.0 * centre)) });
        for (int k = (int) std::ceil (from); k <= hi && (double) k < from * std::sqrt (2.0); ++k) bandOf[(size_t) k] = b;
    }
    std::vector<double> bandMedian (bandWindow.size(), 0.0);

    std::vector<double> window ((size_t) kFftSize);
    for (int i = 0; i < kFftSize; ++i)
        window[(size_t) i] = 0.5 - 0.5 * std::cos (2.0 * kPi * (double) i / (double) (kFftSize - 1));

    std::vector<std::vector<Peak>> peaks ((size_t) frames);
    std::vector<double> rms ((size_t) frames, 0.0);
    std::vector<std::complex<double>> buf ((size_t) kFftSize);
    std::vector<double> mag ((size_t) (kFftSize / 2 + 1)), sorted;
    double loudest = 0.0;

    for (int f = 0; f < frames; ++f)
    {
        const double* s = x.data() + frameStart[(size_t) f];
        double energy = 0.0;
        for (int i = 0; i < kFftSize; ++i)
        {
            energy += s[i] * s[i];
            buf[(size_t) i] = { s[i] * window[(size_t) i], 0.0 };
        }
        rms[(size_t) f] = std::sqrt (energy / (double) kFftSize);
        loudest = std::max (loudest, rms[(size_t) f]);
        if (! (rms[(size_t) f] > kSilentRms)) continue;

        bpm::detail::fft (buf);
        for (int k = subLo - valley - 1; k <= hi + valley + 1; ++k) mag[(size_t) k] = std::abs (buf[(size_t) k]);

        const double top = *std::max_element (mag.begin() + lo, mag.begin() + hi + 1);
        if (! (top > 0.0)) continue;
        for (size_t b = 0; b < bandWindow.size(); ++b)
        {
            sorted.assign (mag.begin() + bandWindow[b].first, mag.begin() + bandWindow[b].second + 1);
            const auto mid = sorted.begin() + (std::ptrdiff_t) (sorted.size() / 2);
            std::nth_element (sorted.begin(), mid, sorted.end());
            bandMedian[b] = *mid;
        }

        for (int k = subLo; k <= hi; ++k)
        {
            const double b = mag[(size_t) k];
            const double need = std::max (kPeakToMedian * bandMedian[(size_t) bandOf[(size_t) k]], kPeakFloor * top);
            if (! (b >= need) || ! (b > mag[(size_t) k - 1]) || ! (b >= mag[(size_t) k + 1])) continue;
            double below = b, above = b;
            for (int d = 3; d <= valley; ++d)
            {
                below = std::min (below, mag[(size_t) (k - d)]);
                above = std::min (above, mag[(size_t) (k + d)]);
            }
            if (below * kValleyRatio > b || above * kValleyRatio > b) continue;

            // Parabola through the three log magnitudes around the peak.
            const double a = std::log (mag[(size_t) k - 1] + 1.0e-30), c = std::log (mag[(size_t) k + 1] + 1.0e-30), lb = std::log (b);
            const double denom = a - 2.0 * lb + c;
            const double shift = denom < 0.0 ? std::clamp (0.5 * (a - c) / denom, -0.5, 0.5) : 0.0;
            const double hz = ((double) k + shift) * binHz;
            peaks[(size_t) f].push_back ({ 69.0 + 12.0 * std::log2 (hz / 440.0), b, 0.0, false, k < lo });
        }
    }

    // Stable: the same partial is in the previous or the next frame too.
    auto hasNear = [&] (int f, int segment, double pitch)
    {
        if (f < 0 || f >= frames || frameSeg[(size_t) f] != segment) return false;
        for (const auto& p : peaks[(size_t) f])
            if (std::abs (p.pitch - pitch) <= kStableSemitones) return true;
        return false;
    };
    int tonalFrames = 0;
    double re = 0.0, im = 0.0, weight = 0.0;
    for (int f = 0; f < frames; ++f)
    {
        if (! (rms[(size_t) f] > kSilentRms) || rms[(size_t) f] < kQuietFrame * loudest)
        {
            peaks[(size_t) f].clear();
            continue;
        }
        ++out.audibleFrames;
        double frameRe = 0.0, frameIm = 0.0, frameWeight = 0.0;
        for (auto& p : peaks[(size_t) f])
        {
            p.stable = hasNear (f - 1, frameSeg[(size_t) f], p.pitch) || hasNear (f + 1, frameSeg[(size_t) f], p.pitch);
            if (! p.stable || p.sub) continue;
            const double turn = 2.0 * kPi * (p.pitch - std::round (p.pitch));
            const double w = std::sqrt (p.mag);
            frameRe += w * std::cos (turn);
            frameIm += w * std::sin (turn);
            frameWeight += w;
        }
        if (! (frameWeight > 0.0)) continue;
        ++tonalFrames;
        re += frameRe / frameWeight;
        im += frameIm / frameWeight;
        weight += 1.0;
    }
    if (out.audibleFrames == 0 || ! (weight > 0.0)) return out;

    out.tonalFraction = (double) tonalFrames / (double) out.audibleFrames;
    out.tuningAgreement = std::sqrt (re * re + im * im) / weight;
    out.tuningSemitones = std::atan2 (im, re) / (2.0 * kPi);

    // How many pitch classes the peaks cover, before any overtone is discounted.
    {
        std::array<double, 12> classes {};
        double total = 0.0;
        for (int f = 0; f < frames; ++f)
        {
            std::array<double, 12> v {};
            double sum = 0.0;
            for (const auto& p : peaks[(size_t) f])
            {
                if (! p.stable || p.sub) continue;
                const double w = std::sqrt (p.mag);
                v[(size_t) ((((int) std::lround (p.pitch - out.tuningSemitones)) % 12 + 12) % 12)] += w;
                sum += w;
            }
            if (! (sum > 0.0)) continue;
            for (int i = 0; i < 12; ++i) classes[(size_t) i] += v[(size_t) i] / sum;
            total += 1.0;
        }
        for (const double c : classes)
            if (total > 0.0 && c >= kPitchClassShare * total) ++out.pitchClasses;
    }

    out.tonal = out.tonalFraction >= kMinTonalFraction && out.tuningAgreement >= kMinTuningAgreement
                && out.pitchClasses >= kMinPitchClasses;
    if (! out.tonal) return out;

    // Fold to pitch classes. Each frame counts once, so one loud hit cannot run the profile.
    for (int f = 0; f < frames; ++f)
    {
        std::array<double, 12> v {};
        double sum = 0.0;
        auto& row = peaks[(size_t) f]; // ascending in pitch
        for (size_t i = 0; i < row.size(); ++i)
        {
            // Take out what the partials below would put here if this were their overtone:
            // a 1/h roll-off, an ordinary rich tone, for the octaves and fifths (partials
            // 2, 3, 4, 6), and 1/sqrt(h), a driven 808, for the 5th and 7th. Those two are
            // the ones that land on a note of their own: a bass note's fifth partial reads
            // as a major third and pulls a minor key towards its parallel major.
            double own = row[i].mag;
            for (int h = 2; h <= kOvertones && own > 0.0; ++h)
            {
                const double under = row[i].pitch - 12.0 * std::log2 ((double) h);
                const double share = (h == 5 || h == 7) ? 1.0 / std::sqrt ((double) h) : 1.0 / (double) h;
                for (size_t j = 0; j < i; ++j)
                    if (std::abs (row[j].pitch - under) <= kOvertoneSemitones) own -= row[j].own * share;
            }
            row[i].own = std::max (0.0, own);
        }
        for (const auto& p : row)
        {
            // A low root is folded like any other note (it is the bass, the strongest cue
            // there is), so its overtones are discounted exactly as an in-band note's are.
            if (! p.stable || ! (p.own > 0.0)) continue;
            const int pc = (((int) std::lround (p.pitch - out.tuningSemitones)) % 12 + 12) % 12;
            const double w = std::sqrt (p.own);
            v[(size_t) pc] += w;
            sum += w;
        }
        if (sum > 0.0)
            for (int i = 0; i < 12; ++i) out.chroma[(size_t) i] += v[(size_t) i] / sum;
    }
    return out;
}

/** Pearson correlation of a pitch-class profile with a key profile rotated to `tonic`. */
inline double correlate (const std::array<double, 12>& chroma, const std::array<double, 12>& profile, int tonic)
{
    double mc = 0.0, mp = 0.0;
    for (int i = 0; i < 12; ++i) { mc += chroma[(size_t) i]; mp += profile[(size_t) i]; }
    mc /= 12.0; mp /= 12.0;
    double num = 0.0, dc = 0.0, dp = 0.0;
    for (int i = 0; i < 12; ++i)
    {
        // pitch class i is (i - tonic) semitones above the tonic
        const double c = chroma[(size_t) i] - mc, p = profile[(size_t) ((i - tonic + 12) % 12)] - mp;
        num += c * p; dc += c * c; dp += p * p;
    }
    return dc > 1.0e-18 && dp > 0.0 ? num / std::sqrt (dc * dp) : 0.0;
}

/** Key k (0..11 major from C, 12..23 minor from C): the profile's correlation and the
    scale's, weighted (see kScaleWeight), within -1..1. */
inline double keyScore (const std::array<double, 12>& chroma, int k)
{
    const int tonic = k % 12;
    const int scaleTonic = k < 12 ? tonic : (tonic + 3) % 12; // a minor key's relative major
    const double profile = correlate (chroma, k < 12 ? kMajorProfile : kMinorProfile, tonic);
    return (profile + kScaleWeight * correlate (chroma, kMajorScale, scaleTonic)) / (1.0 + kScaleWeight);
}

/** The key of a pitch-class profile; no key when the profile is empty or flat. Confidence
    is the chosen key's profile correlation; the margin is on the weighted scores. */
inline Estimate keyOfChroma (const std::array<double, 12>& chroma)
{
    double scores[24];
    int best = -1;
    for (int k = 0; k < 24; ++k)
    {
        scores[k] = keyScore (chroma, k);
        if (best < 0 || scores[k] > scores[best]) best = k;
    }
    if (! (scores[best] > 0.0)) return {};
    // C major (0) and A minor (12 + 9) share their notes: major t <-> minor t + 9.
    const int relative = best < 12 ? 12 + (best + 9) % 12 : (best - 12 + 3) % 12;
    double other = -1.0;
    for (int k = 0; k < 24; ++k)
        if (k != best && k != relative) other = std::max (other, scores[k]);
    Estimate e;
    e.tonic = best % 12;
    e.minor = best >= 12;
    e.confidence = std::clamp (correlate (chroma, e.minor ? kMinorProfile : kMajorProfile, e.tonic), 0.0, 1.0);
    e.margin = scores[best] - other;
    return e;
}
} // namespace detail

/** Key of parts of one signal, their frames pooled; tonic -1 when they carry no pitch. */
inline Estimate estimateSegments (const std::vector<Segment>& segments, double sampleRate)
{
    const auto a = detail::analyseSegments (segments, sampleRate);
    if (! a.tonal) return {};
    return detail::keyOfChroma (a.chroma);
}

/** The parts of a mono signal of this length that are read: mosh::bpm::plan's windows. */
inline std::vector<Segment> planSegments (const float* mono, int numSamples, double sampleRate)
{
    std::vector<Segment> segments;
    if (mono == nullptr || numSamples <= 0 || ! (sampleRate > 0.0) || ! std::isfinite (sampleRate)) return segments;
    for (const auto& s : bpm::plan (numSamples, sampleRate))
        segments.push_back ({ mono + s.start, (int) s.length });
    return segments;
}

/** Key of a mono signal, or tonic -1 when it carries no pitch to name one from. Reads the
    parts mosh::bpm::plan names: all of it up to 120 s, else evenly spaced windows. */
inline Estimate estimate (const float* mono, int numSamples, double sampleRate)
{
    return estimateSegments (planSegments (mono, numSamples, sampleRate), sampleRate);
}

namespace detail
{
/** The analysis of a mono signal over the parts mosh::bpm::plan names (for tests). */
inline Analysis analyse (const float* mono, int numSamples, double sampleRate)
{
    return analyseSegments (planSegments (mono, numSamples, sampleRate), sampleRate);
}
} // namespace detail
} // namespace mosh::key
