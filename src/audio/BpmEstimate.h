#pragma once

// Offline tempo estimate for a beat or loop, behind detect_clip_bpm, set_clip_warp's
// detect:true and detect_clip_analysis (src/moshops/MoshOps.Clips.cpp, through
// src/audio/ClipAnalysis.h). Header-only and JUCE-free so MoshTests can unit it
// (tests/test_bpm_estimate.cpp).
//
// The 2026-11-15 owner check (START-beat) put ten real beats through the previous
// estimator, which autocorrelated the positive difference of a 5 ms full-band RMS
// envelope and took the single best lag. On six of the ten it landed on a ratio no
// half/double tap can fix (142.5 for a ~104 BPM beat): hi-hat rolls, triplets and 808
// tails all made off-beat lags look as periodic as the beat. The COARSE stage here:
//   1. builds an onset envelope from log-compressed spectral flux in 8 log-spaced bands,
//      with a ~0.5 s local mean subtracted, so a sustained 808 or a swell is not an onset;
//   2. scores each tempo on a 0.5 BPM grid by its autocorrelation plus half its 2-beat
//      and a quarter of its 4-beat lag, because a real beat period repeats at the half bar
//      and the bar;
//   3. weights that score with a log-normal prior centred on 120 BPM (one octave wide),
//      which settles the half/double choice the way the singer most likely counts.
// Evidence: ~/Library/Mosh/task-evidence/2026-11-15-owner-checks/tempo-fix/.
//
// The 2026-12-13 owner drop (Life2.wav, 250 s, exactly 146 bars at 140) read 139.5 and the
// grid drifted two beats late by the end. Two causes: with a 10 ms hop, 140 BPM is 42.86
// hops, onsets land on whole hops, and the short-lag autocorrelation peaks at the whole lag
// of 43 hops (139.53); and nothing refined or snapped the 0.5 grid. So, after the coarse
// stage (which still picks the metrical level):
//   4. COVERAGE: the whole file when it is kWholeFileSeconds or shorter, else kWindowCount
//      evenly spaced windows of kWindowSeconds (plan()). The coarse autocorrelation pools
//      the windows, weighted by their onset energy, so a drumless intro cannot decide it.
//   5. STEADINESS: each kWindowSeconds stretch with a clear pulse of its own is fitted on its
//      own near the whole's tempo. If the whole's grid fits one much worse than that
//      stretch's own tempo does (another pulse), or the stretches' fits disagree by more
//      than kSteadySpread, the beat is not one steady tempo: the answer is the first such
//      stretch's own tempo, to 0.01 BPM, confidence halved, so the card asks.
//   6. LONG-SPAN REFINE: on the Gaussian-smoothed envelope, F(bpm) is how far above the
//      envelope's mean the best-phased grid of that tempo sits, across the whole span.
//      F is searched within kRefineSpan BPM of the coarse tempo, finer than a quarter of a
//      hop of drift across the span, then fitted with a parabola.
//   7. SNAP: producer beats are whole-number tempos. The answer snaps to a whole number
//      within kSnapBpm of the fit (nearest first; below 90 BPM then a half: the half time of
//      an odd tempo, 72.5 for 145) whose grid explains kSnapFit of what the free fit
//      explains; otherwise it is the fit, to 0.01 BPM. Over a long beat the fit is sharp and
//      the 95% test alone decides (a 140 grid on a 139.85 beat is half a beat out after
//      200 s); on a short loop the fit is broad and the distance bounds it. kSnapBpm was
//      0.2 in the first cut (and in the round-2 spec); 0.5 scored better on half A of the
//      2026-12-14 labelled corpus (exact 55 -> 57, close 7 -> 4 of 138 WAVs) and held on half
//      B (exact 63 -> 64, octave 12 -> 14, close 14 -> 11 of 142), and after the 2-bar fix
//      below 0.2 gives 119 exact of 280 WAVs against 122; ~/Library/Mosh/task-evidence/
//      2026-12-14-round2/key-bpm. A half-integer tempo is not snapped to a neighbour on a
//      short span either: 92.5 and 123.4 held for 20-41 s keep their fraction (the 0.95 test
//      refuses a grid a third of a beat out by the end), pinned in tests/test_bpm_estimate.cpp.
//   8. SHORT LOOPS: the refine scores every phase of a grid by its mean, however many grid
//      points it has, and needs kMinRefineBeats beats in all. A 2-bar loop whose first hit is
//      on sample 0 has no onset for that hit; when the refine dropped phases with fewer than
//      8 points, the true phase (7 points) lost to a faster grid with 8, and 4 s at 120 read
//      121. Now 2- and 4-bar loops at 90, 120 and 140 read exactly.
// Known limits: a pure steady tone (no beat at all) still reports a tempo with high
// confidence, from window-leakage ripple in near-silent bands; real beats are unaffected.
// The refine cannot fix a wrong metrical level (a 3:2 or 4:3 reading); the snap refuses
// there, so the answer stays fractional, but it is still the wrong level.

#include <algorithm>
#include <cmath>
#include <complex>
#include <utility>
#include <vector>

namespace mosh::bpm
{
struct Estimate
{
    double bpm = 0.0;        // 0 when there is no usable pulse
    double confidence = 0.0; // normalised autocorrelation at the chosen beat lag, 0..1 (halved when unsteady)
    // Diagnostics, not in any command result:
    double coarseBpm = 0.0;  // the 0.5-grid coarse tempo the refine started from
    bool steady = true;      // false: the stretches disagreed, bpm is the coarse tempo of the first
    bool snapped = false;    // bpm is the whole-number (or half below 90) grid the fit agreed with
    double fit = 0.0;        // F at the refined tempo (1 = no better than the envelope's mean)
};

constexpr double kMinBpm = 70.0;
constexpr double kMaxBpm = 180.0;
constexpr double kStepBpm = 0.5;
constexpr double kPriorCentreBpm = 120.0;
constexpr int kFftSize = 2048;
constexpr int kBands = 8;

constexpr double kWholeFileSeconds = 120.0; // up to this long, the whole file is read
constexpr int kWindowCount = 8;             // longer: this many evenly spaced windows
constexpr double kWindowSeconds = 15.0;     // ... of this length (also the steadiness stretch)

constexpr double kRefineSpan = 1.5;      // BPM either side of the coarse tempo
constexpr double kSmoothHops = 1.5;      // Gaussian sigma on the envelope before the refine
constexpr double kSnapBpm = 0.5;         // whole numbers (and halves below 90) this close to the fit are candidates
constexpr double kSnapFit = 0.95;        // ... and explain this share of what the fit explains
constexpr double kHalfSnapBelow = 90.0;  // below this, the nearest half is a candidate too
constexpr double kSteadySpread = 0.01;   // stretches disagreeing by more than 1% are unsteady
constexpr double kPulsedChunk = 0.2;     // a stretch's own autocorrelation for it to count
constexpr double kForeignFit = 0.7;      // the whole's grid fitting a stretch this much worse than its own: another pulse
constexpr int kMinRefineBeats = 7;      // grid beats the refine needs: a 2-bar loop, less its first hit (no frame precedes it)

/** A part of the signal, and where it starts in the whole (in samples). */
struct Segment
{
    const float* samples = nullptr;
    int numSamples = 0;
    long long start = 0;
};

/** Where the analysis windows sit: start and length in samples. */
struct Span
{
    long long start = 0;
    long long length = 0;
};

/** The hop the onset envelope uses at this rate (about 10 ms). */
inline int hopFor (double sampleRate) { return std::max (1, (int) std::lround (sampleRate / 100.0)); }

/** Which parts of a signal of `totalSamples` the tempo and key read: all of it up to
    kWholeFileSeconds, else kWindowCount evenly spaced windows of kWindowSeconds, the first
    at the start and the last ending at the end. Window starts sit on the hop grid, so the
    onset envelopes of all windows share one time axis. */
inline std::vector<Span> plan (long long totalSamples, double sampleRate)
{
    if (totalSamples <= 0 || ! (sampleRate > 0.0)) return {};
    if ((double) totalSamples <= kWholeFileSeconds * sampleRate) return { { 0, totalSamples } };
    const long long len = (long long) std::llround (kWindowSeconds * sampleRate);
    const long long hop = hopFor (sampleRate);
    std::vector<Span> spans;
    for (int w = 0; w < kWindowCount; ++w)
    {
        long long start = (long long) std::floor ((double) (totalSamples - len) * (double) w / (double) (kWindowCount - 1));
        start = start / hop * hop;
        spans.push_back ({ start, std::min (len, totalSamples - start) });
    }
    return spans;
}

namespace detail
{
inline void fft (std::vector<std::complex<double>>& a)
{
    const size_t n = a.size();
    for (size_t i = 1, j = 0; i < n; ++i)
    {
        size_t bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) std::swap (a[i], a[j]);
    }
    for (size_t len = 2; len <= n; len <<= 1)
    {
        const double ang = -2.0 * M_PI / (double) len;
        const std::complex<double> wl (std::cos (ang), std::sin (ang));
        for (size_t i = 0; i < n; i += len)
        {
            std::complex<double> w (1.0, 0.0);
            for (size_t k = 0; k < len / 2; ++k)
            {
                const auto u = a[i + k], v = a[i + k + len / 2] * w;
                a[i + k] = u + v;
                a[i + k + len / 2] = u - v;
                w *= wl;
            }
        }
    }
}

/** A radix-2 FFT of a fixed size with its twiddles and bit reversal worked out once, and
    two real frames transformed in one complex pass (x1 + i x2). The onset envelope runs
    one 2048-point FFT per 10 ms hop, so this is where its time goes. */
class PairFft
{
public:
    explicit PairFft (int size) : n ((size_t) size), rev (n), tw (n / 2), z (n)
    {
        for (size_t i = 0, j = 0; i < n; ++i)
        {
            rev[i] = j;
            size_t bit = n >> 1;
            for (; j & bit; bit >>= 1) j ^= bit;
            j ^= bit;
        }
        for (size_t k = 0; k < n / 2; ++k)
            tw[k] = std::polar (1.0, -2.0 * M_PI * (double) k / (double) n);
    }

    /** |X1[k]| and |X2[k]| for k = 0..n/2 of two real frames (already windowed). */
    void magnitudes (const double* x1, const double* x2, double* m1, double* m2)
    {
        for (size_t i = 0; i < n; ++i) z[rev[i]] = { x1[i], x2[i] };
        for (size_t len = 2, step = n / 2; len <= n; len <<= 1, step >>= 1)
            for (size_t i = 0; i < n; i += len)
                for (size_t k = 0; k < len / 2; ++k)
                {
                    const auto u = z[i + k], v = z[i + k + len / 2] * tw[k * step];
                    z[i + k] = u + v;
                    z[i + k + len / 2] = u - v;
                }
        for (size_t k = 0; k <= n / 2; ++k)
        {
            const auto a = z[k], b = std::conj (z[(n - k) % n]);
            m1[k] = 0.5 * std::abs (a + b);
            m2[k] = 0.5 * std::abs (a - b);
        }
    }

private:
    size_t n;
    std::vector<size_t> rev;
    std::vector<std::complex<double>> tw, z;
};

/** Onset envelope (one value per hop) and its rate in hops per second. */
inline std::vector<double> onsetEnvelope (const float* mono, int numSamples, double sampleRate, double& hopsPerSecond)
{
    const int hop = hopFor (sampleRate);
    hopsPerSecond = sampleRate / (double) hop;
    if (mono == nullptr || numSamples < kFftSize) return {};
    const int frames = 1 + (numSamples - kFftSize) / hop;
    if (frames < 16) return {};

    std::vector<double> window ((size_t) kFftSize);
    for (int i = 0; i < kFftSize; ++i)
        window[(size_t) i] = 0.5 - 0.5 * std::cos (2.0 * M_PI * (double) i / (double) (kFftSize - 1));

    // Band b covers bins whose centre frequency is in [edge[b], edge[b+1]): log-spaced 30 Hz..16 kHz.
    const double top = std::min (16000.0, sampleRate / 2.0 - 1.0);
    std::vector<int> bandOf ((size_t) (kFftSize / 2 + 1), -1);
    for (int k = 0; k <= kFftSize / 2; ++k)
    {
        const double hz = (double) k * sampleRate / (double) kFftSize;
        if (hz < 30.0 || hz >= top) continue;
        const int b = (int) std::floor (std::log (hz / 30.0) / std::log (top / 30.0) * (double) kBands);
        bandOf[(size_t) k] = std::clamp (b, 0, kBands - 1);
    }

    std::vector<double> flux ((size_t) frames, 0.0), prev ((size_t) kBands, 0.0), cur ((size_t) kBands, 0.0);
    PairFft fft (kFftSize);
    std::vector<double> x1 ((size_t) kFftSize), x2 ((size_t) kFftSize, 0.0);
    std::vector<double> m1 ((size_t) (kFftSize / 2 + 1)), m2 ((size_t) (kFftSize / 2 + 1));
    auto fluxOf = [&] (int f, const std::vector<double>& mag)
    {
        std::fill (cur.begin(), cur.end(), 0.0);
        for (int k = 0; k <= kFftSize / 2; ++k)
            if (const int b = bandOf[(size_t) k]; b >= 0) cur[(size_t) b] += mag[(size_t) k];
        double sum = 0.0;
        for (int b = 0; b < kBands; ++b)
        {
            const double l = std::log1p (1000.0 * cur[(size_t) b]);
            if (f > 0) sum += std::max (0.0, l - prev[(size_t) b]);
            prev[(size_t) b] = l;
        }
        flux[(size_t) f] = sum;
    };
    for (int f = 0; f < frames; f += 2)
    {
        const float* a = mono + (size_t) f * (size_t) hop;
        for (int i = 0; i < kFftSize; ++i) x1[(size_t) i] = (double) a[i] * window[(size_t) i];
        const bool pair = f + 1 < frames;
        if (pair)
        {
            const float* b = mono + (size_t) (f + 1) * (size_t) hop;
            for (int i = 0; i < kFftSize; ++i) x2[(size_t) i] = (double) b[i] * window[(size_t) i];
        }
        else
            std::fill (x2.begin(), x2.end(), 0.0);
        fft.magnitudes (x1.data(), x2.data(), m1.data(), m2.data());
        fluxOf (f, m1);
        if (pair) fluxOf (f + 1, m2);
    }

    // Subtract a ~0.5 s centred moving average (zero-padded at the edges), keep what's above it.
    int k = (int) std::lround (hopsPerSecond * 0.5) | 1;
    const int half = k / 2;
    std::vector<double> prefix ((size_t) frames + 1, 0.0);
    for (int f = 0; f < frames; ++f) prefix[(size_t) f + 1] = prefix[(size_t) f] + flux[(size_t) f];
    std::vector<double> env ((size_t) frames, 0.0);
    for (int f = 0; f < frames; ++f)
    {
        const int lo = std::max (0, f - half), hi = std::min (frames, f + half + 1);
        const double local = (prefix[(size_t) hi] - prefix[(size_t) lo]) / (double) k;
        env[(size_t) f] = std::max (0.0, flux[(size_t) f] - local);
    }
    return env;
}

/** One stretch of onset envelope, placed on the whole signal's hop axis. */
struct Piece
{
    std::vector<double> env; // raw envelope (>= 0)
    long long offset = 0;    // in hops from the start of the signal
    double mean = 0.0;
    double var0 = 0.0;       // variance about the mean
    bool usable = false;     // long enough, not silent, not flat
};

inline Piece makePiece (std::vector<double> env, long long offset)
{
    Piece p;
    p.env = std::move (env);
    p.offset = offset;
    const int n = (int) p.env.size();
    if (n < 16) return p;
    for (double v : p.env) p.mean += v;
    p.mean /= (double) n;
    if (p.mean <= 1.0e-6) return p; // digital silence: no onsets at all
    for (double v : p.env) p.var0 += (v - p.mean) * (v - p.mean);
    p.var0 /= (double) n;
    p.usable = p.var0 > 1.0e-12; // silence or a steady tone otherwise
    return p;
}

/** Pooled, normalised autocorrelation of the pieces at a fractional lag in hops: the sum of
    the pieces' lagged products over the sum of their counts times their variance. For one
    piece this is that piece's ordinary normalised autocorrelation. */
inline double pooledAutocorr (const std::vector<const Piece*>& pieces, double lag)
{
    double num = 0.0, den = 0.0;
    if (lag < 1.0) return 0.0;
    const int L = (int) std::floor (lag);
    const double frac = lag - (double) L;
    for (const auto* p : pieces)
    {
        const int n = (int) p->env.size();
        if (lag >= (double) (n - 2)) continue;
        const int m = n - L - 1;
        const double mu = p->mean;
        const double* e = p->env.data();
        double acc = 0.0;
        for (int i = 0; i < m; ++i)
            acc += (e[i] - mu) * ((e[i + L] - mu) * (1.0 - frac) + (e[i + L + 1] - mu) * frac);
        num += acc;
        den += (double) m * p->var0;
    }
    return den > 0.0 ? num / den : 0.0;
}

/** The coarse scan: the prior-weighted 1/2/4-beat comb on the 0.5 BPM grid. */
inline Estimate coarse (const std::vector<const Piece*>& pieces, double hopsPerSecond)
{
    Estimate best;
    double bestScore = -1.0e30;
    for (double bpm = kMinBpm; bpm <= kMaxBpm + 1.0e-9; bpm += kStepBpm)
    {
        const double lag = 60.0 / bpm * hopsPerSecond;
        const double raw = pooledAutocorr (pieces, lag);
        const double comb = raw + 0.5 * pooledAutocorr (pieces, 2.0 * lag) + 0.25 * pooledAutocorr (pieces, 4.0 * lag);
        const double octaves = std::log2 (bpm / kPriorCentreBpm);
        const double score = comb * std::exp (-0.5 * octaves * octaves);
        if (score > bestScore)
        {
            bestScore = score;
            best.bpm = bpm;
            best.confidence = std::clamp (raw, 0.0, 1.0);
        }
    }
    if (bestScore <= 0.0) return {};
    best.coarseBpm = best.bpm;
    return best;
}

/** A Gaussian-smoothed copy of an envelope (zero-padded at the edges). */
inline std::vector<double> smooth (const std::vector<double>& e, double sigma)
{
    const int r = (int) std::ceil (4.0 * sigma), n = (int) e.size();
    std::vector<double> k ((size_t) (2 * r + 1));
    double sum = 0.0;
    for (int i = -r; i <= r; ++i) sum += (k[(size_t) (i + r)] = std::exp (-0.5 * (double) (i * i) / (sigma * sigma)));
    for (auto& v : k) v /= sum;
    std::vector<double> out ((size_t) n, 0.0);
    for (int i = 0; i < n; ++i)
    {
        double acc = 0.0;
        for (int j = std::max (-r, -i); j <= r && i + j < n; ++j) acc += k[(size_t) (j + r)] * e[(size_t) (i + j)];
        out[(size_t) i] = acc;
    }
    return out;
}

/** How well a grid of `bpm` lines up with the smoothed pieces: the best over phase (in
    `phaseStep`-hop steps) of the mean envelope at the grid's beats, over the pieces' mean.
    1 means no better than chance; the beats of a steady beat score well above it. */
inline double gridFit (const std::vector<const Piece*>& pieces, double hopsPerSecond, double bpm, double phaseStep,
                       double meanEnv, int* beatsOut = nullptr)
{
    if (! (meanEnv > 0.0) || ! (bpm > 0.0)) return 0.0;
    const double P = 60.0 / bpm * hopsPerSecond;
    double best = 0.0;
    int bestBeats = 0;
    for (double phi = 0.0; phi < P; phi += phaseStep)
    {
        double acc = 0.0;
        int count = 0;
        for (const auto* p : pieces)
        {
            const double lo = (double) p->offset, hi = (double) p->offset + (double) p->env.size() - 2.0;
            const long long k0 = (long long) std::ceil ((lo - phi) / P), k1 = (long long) std::floor ((hi - phi) / P);
            const double* e = p->env.data();
            for (long long k = k0; k <= k1; ++k)
            {
                const double t = phi + (double) k * P - lo;
                const int i = (int) t;
                const double fr = t - (double) i;
                acc += e[i] * (1.0 - fr) + e[i + 1] * fr;
                ++count;
            }
        }
        // Every phase is scored, whatever its grid-point count: a gate on the count here
        // dropped the right phase of a 2-bar loop (its last beat falls just past the
        // envelope's end) and let a faster grid with one more point win, so a 4 s 120 BPM
        // loop read 121. The span's length is checked once, by the caller (kMinRefineBeats).
        if (count == 0) continue;
        const double v = acc / (double) count;
        if (v > best) { best = v; bestBeats = count; }
    }
    if (beatsOut != nullptr) *beatsOut = bestBeats;
    return best / meanEnv;
}

struct Refined
{
    double bpm = 0.0;
    double fit = 0.0;
    int beats = 0;
};

/** The tempo within `span` BPM of `centre` whose grid fits the smoothed pieces best: a
    0.01 BPM scan, then a scan fine enough that the grid drifts less than a quarter hop
    across the whole span, then a parabola through the best three. */
inline Refined refine (const std::vector<const Piece*>& smoothed, double hopsPerSecond, double centre, double span, double meanEnv)
{
    Refined r;
    if (smoothed.empty()) return r;
    double first = 1.0e300, last = -1.0e300;
    for (const auto* p : smoothed)
    {
        first = std::min (first, (double) p->offset);
        last = std::max (last, (double) p->offset + (double) p->env.size());
    }
    const double spanHops = std::max (1.0, last - first);
    const double lo = std::max (kMinBpm * 0.5, centre - span), hi = centre + span;
    double best = lo, bestFit = -1.0;
    for (double b = lo; b <= hi + 1.0e-9; b += 0.01)
        if (const double f = gridFit (smoothed, hopsPerSecond, b, 0.5, meanEnv); f > bestFit) { bestFit = f; best = b; }
    if (! (bestFit > 0.0)) return r;

    const double step = std::min (0.01, 0.25 * centre / spanHops);
    double fineBest = best, fineFit = -1.0, left = 0.0, right = 0.0;
    std::vector<std::pair<double, double>> curve;
    for (double b = best - 0.012; b <= best + 0.012 + 1.0e-12; b += step)
        curve.push_back ({ b, gridFit (smoothed, hopsPerSecond, b, 0.25, meanEnv) });
    size_t at = 0;
    for (size_t i = 0; i < curve.size(); ++i)
        if (curve[i].second > fineFit) { fineFit = curve[i].second; fineBest = curve[i].first; at = i; }
    if (at > 0 && at + 1 < curve.size())
    {
        left = curve[at - 1].second;
        right = curve[at + 1].second;
        const double denom = left - 2.0 * fineFit + right;
        if (denom < 0.0) fineBest += std::clamp (0.5 * (left - right) / denom, -0.5, 0.5) * step;
    }
    r.bpm = fineBest;
    r.fit = gridFit (smoothed, hopsPerSecond, fineBest, 0.25, meanEnv, &r.beats);
    if (r.fit < fineFit) r.fit = fineFit;
    return r;
}

/** `bpm` moved by octaves to the one nearest `towards`. */
inline double foldOctave (double bpm, double towards)
{
    if (! (bpm > 0.0) || ! (towards > 0.0)) return bpm;
    return bpm * std::pow (2.0, std::round (std::log2 (towards / bpm)));
}
} // namespace detail

/** Tempo from parts of one signal (see plan()). Each segment's `start` places it on the
    signal's time axis; segments should start on the hop grid (plan() does that). */
inline Estimate estimateSegments (const std::vector<Segment>& segments, double sampleRate)
{
    if (! (sampleRate > 0.0) || ! std::isfinite (sampleRate)) return {};
    const int hop = hopFor (sampleRate);
    double hopsPerSecond = sampleRate / (double) hop;

    std::vector<detail::Piece> pieces;
    for (const auto& s : segments)
    {
        if (s.samples == nullptr || s.numSamples <= 0) continue;
        auto env = detail::onsetEnvelope (s.samples, s.numSamples, sampleRate, hopsPerSecond);
        pieces.push_back (detail::makePiece (std::move (env), (long long) std::llround ((double) s.start / (double) hop)));
    }
    std::vector<const detail::Piece*> usable;
    double energy = 0.0;
    long long hops = 0;
    for (const auto& p : pieces)
        if (p.usable)
        {
            usable.push_back (&p);
            energy += p.mean * (double) p.env.size();
            hops += (long long) p.env.size();
        }
    if (usable.empty()) return {};

    auto est = detail::coarse (usable, hopsPerSecond);
    if (! (est.bpm > 0.0)) return {};
    const double c = est.bpm;

    // Stretches for the steadiness check: each window, and a long window cut into
    // kWindowSeconds pieces (a short tail joins the piece before it).
    const int chunkHops = (int) std::lround (kWindowSeconds * hopsPerSecond);
    std::vector<detail::Piece> chunks;
    for (const auto* p : usable)
    {
        const int n = (int) p->env.size();
        if (n < chunkHops * 3 / 2) { chunks.push_back (*p); continue; }
        for (int from = 0; from < n;)
        {
            int to = std::min (n, from + chunkHops);
            if (n - to < chunkHops / 2) to = n;
            chunks.push_back (detail::makePiece (std::vector<double> (p->env.begin() + from, p->env.begin() + to), p->offset + from));
            from = to;
        }
    }
    const double meanAll = energy / (double) std::max (1LL, hops);
    if (chunks.size() >= 2)
    {
        // Each stretch with a clear pulse of its own is fitted near the whole's tempo. When
        // its own coarse reading names another tempo, that one is fitted too: a stretch the
        // whole's grid fits much worse than its own (kForeignFit) carries a different
        // pulse. A stretch that merely counts the same beat differently (a 4:5 or 2:3 level
        // the prior prefers on 15 s) fits the whole's grid as well as its own.
        std::vector<double> local;
        double firstLocal = 0.0;
        bool foreign = false;
        for (const auto& ch : chunks)
        {
            if (! ch.usable || ch.mean < 0.25 * meanAll) continue;
            const auto e = detail::coarse ({ &ch }, hopsPerSecond);
            if (! (e.bpm > 0.0) || e.confidence < kPulsedChunk) continue;
            auto sm = detail::makePiece (detail::smooth (ch.env, kSmoothHops), ch.offset);
            const auto r = detail::refine ({ &sm }, hopsPerSecond, c, kRefineSpan, sm.mean);
            if (std::abs (e.bpm - c) > kRefineSpan)
            {
                const auto own = detail::refine ({ &sm }, hopsPerSecond, e.bpm, kRefineSpan, sm.mean);
                if (own.fit > 0.0 && r.fit < kForeignFit * own.fit)
                {
                    foreign = true;
                    if (firstLocal <= 0.0) firstLocal = own.bpm;
                    continue;
                }
            }
            const double f = r.bpm > 0.0 ? r.bpm : c;
            local.push_back (f);
            if (firstLocal <= 0.0) firstLocal = f;
        }
        bool spread = false;
        if (local.size() >= 2)
        {
            const auto [mn, mx] = std::minmax_element (local.begin(), local.end());
            spread = (*mx - *mn) > kSteadySpread * c;
        }
        if (foreign || spread)
        {
            // The first stretch with a pulse, fitted on its own (to 0.01 BPM), at its own level.
            est.bpm = std::round (firstLocal * 100.0) / 100.0;
            est.confidence *= 0.5;
            est.steady = false;
            return est;
        }
    }

    // Long-span refine on the smoothed envelope, then the snap.
    std::vector<detail::Piece> smoothedPieces;
    smoothedPieces.reserve (usable.size());
    double sum = 0.0;
    long long count = 0;
    for (const auto* p : usable)
    {
        smoothedPieces.push_back (detail::makePiece (detail::smooth (p->env, kSmoothHops), p->offset));
        for (double v : smoothedPieces.back().env) sum += v;
        count += (long long) p->env.size();
    }
    std::vector<const detail::Piece*> smoothed;
    for (const auto& p : smoothedPieces) smoothed.push_back (&p);
    const double meanEnv = sum / (double) std::max (1LL, count);
    const auto r = detail::refine (smoothed, hopsPerSecond, c, kRefineSpan, meanEnv);
    if (! (r.bpm > 0.0) || r.beats < kMinRefineBeats) return est; // too little to refine: the coarse grid
    est.fit = r.fit;

    // Whole numbers within kSnapBpm of the fit, nearest first, then (below kHalfSnapBelow)
    // the halves; the first whose grid explains kSnapFit of what the fit explains wins.
    std::vector<double> candidates;
    for (double B = std::floor (r.bpm - kSnapBpm); B <= r.bpm + kSnapBpm + 1.0e-9; B += 1.0)
        if (B > 0.0 && std::abs (B - r.bpm) <= kSnapBpm) candidates.push_back (B);
    if (r.bpm < kHalfSnapBelow)
        for (double B = std::floor (r.bpm - kSnapBpm) + 0.5; B <= r.bpm + kSnapBpm + 1.0e-9; B += 1.0)
            if (B > 0.0 && std::abs (B - r.bpm) <= kSnapBpm) candidates.push_back (B);
    std::stable_sort (candidates.begin(), candidates.end(), [&] (double x, double y)
    {
        const bool wx = x == std::round (x), wy = y == std::round (y);
        if (wx != wy) return wx; // whole numbers before halves
        return std::abs (x - r.bpm) < std::abs (y - r.bpm);
    });
    for (const double B : candidates)
    {
        if (detail::gridFit (smoothed, hopsPerSecond, B, 0.25, meanEnv) >= kSnapFit * r.fit)
        {
            est.bpm = B;
            est.snapped = true;
            return est;
        }
    }
    est.bpm = std::round (r.bpm * 100.0) / 100.0;
    return est;
}

/** Tempo of a mono signal: reads the parts plan() names (the whole of it up to
    kWholeFileSeconds, else evenly spaced windows), so the caller can hand over a whole file. */
inline Estimate estimate (const float* mono, int numSamples, double sampleRate)
{
    if (mono == nullptr || numSamples <= 0 || ! (sampleRate > 0.0)) return {};
    std::vector<Segment> segments;
    for (const auto& s : plan (numSamples, sampleRate))
        segments.push_back ({ mono + s.start, (int) s.length, s.start });
    return estimateSegments (segments, sampleRate);
}
} // namespace mosh::bpm
