#pragma once

#include <array>
#include <vector>

namespace mosh::moshfx
{

// Mosh OTT: a three-band upward/downward compressor held to the measured behaviour of
// Xfer OTT (tools/ott-measure; the numbers are tests/fixtures/ott). Nothing of Xfer's is
// here but measurements of what its plugin does to synthesised signals.
//
//   chain      In gain -> pre gain -> crossover -> per band (detector -> gain law ->
//              makeup -> band gain) -> sum -> Mix -> Output
//   crossover  4th-order Linkwitz-Riley at kOttCrossoverHz: low = LP(f1), mid =
//              LP(f2) HP(f1), high = HP(f2) (LP(f1) + HP(f1)). The bands sum to an allpass
//              of the input, not to the input, so Mix blends against that sum (the
//              unprocessed bands recombined) and Depth 0 runs the same crossover: no
//              phase jump anywhere on either knob.
//   detector   one per band for every channel: the mean over the channels of the band
//              squared, a one-pole of kOttDetectorMs on that power, then a hold that falls
//              at kOttReleaseDbPerMs * (kOttTimeRefMs / Time). Read as 10 log10 (2 p): a
//              steady sine reads as its peak. It sits after In gain and the pre gain.
//   lookahead  the audio (every band, so the dry sum Mix blends against too) is delayed
//              kOttLookaheadSamples per channel, through a ring that persists across
//              blocks, while the detector reads the undelayed input: the gain leads its
//              audio by two samples, as the reference's does (it reports 2 samples of
//              latency and an impulse comes out 2 samples late). Mosh OTT reports the
//              same 2 samples, so Tracktion compensates them in playback and on takes.
//   gain law   ottDynamicGainDb below: hard knees, upward below the up threshold, downward
//              above the down threshold, the sum scaled by Depth and then held inside
//              kOttFloorDb..kOttCeilDb.
//   Depth      scales the dynamic gain in dB, and blends the pre gain and each band's
//              makeup in amplitude: 1 + depth * (10^(dB/20) - 1).
//   output     NOT clamped at full scale: like the plugin it is measured from, overs pass.
//              A non-finite sample becomes 0 and anything past kOttSanityClamp (+12 dBFS)
//              is held there; that is a fault guard, not a limiter.
//
// Latency: kOttLookaheadSamples (2 samples, 0.04 ms at 48 kHz). Against the installed plugin,
// the compare's residuals and the transients section (kick / snare / clap / hi-hat sample
// peaks) are tools/ott-measure's; the numbers are in docs/VERIFICATION.md FX-ott.
inline constexpr double kOttCrossoverHz[2] = { 88.31, 2500.18 };
inline constexpr double kOttPreDb = 3.637;
inline constexpr double kOttMakeupDb[3] = { 10.30, 5.70, 10.30 };
inline constexpr double kOttUpThresholdDb[3] = { -40.8, -41.8, -40.8 };
inline constexpr double kOttDownThresholdDb[3] = { -33.8, -30.2, -35.5 };
inline constexpr double kOttUpSlope = 0.75;                        // dB of lift per dB under, at Upward 1
inline constexpr double kOttDownSlope[3] = { 0.999, 0.99, 0.99 };  // dB of cut per dB over, at Downward 1
inline constexpr double kOttCeilDb = 36.0;
inline constexpr double kOttFloorDb = -40.0;
inline constexpr double kOttDetectorMs = 10.0;
inline constexpr double kOttReleaseDbPerMs[3] = { 0.1341, 0.1341, 0.2865 };   // at Time = kOttTimeRefMs
inline constexpr double kOttTimeRefMs = 120.0;                     // Mosh's Time that is the reference's 100 %
inline constexpr float kOttSanityClamp = 4.0f;
inline constexpr int kOttLookaheadSamples = 2;   // the reference reports 2 samples
/** Depth for a newly inserted Mosh OTT (the measured plugin's own default, 100 %). The
    plugin's state-less default stays OTTSettings::amount so stored projects keep theirs. */
inline constexpr float kOttNewInsertDepth = 1.0f;

struct OTTSettings
{
    float amount = 0.12f;          // Depth, 0..1
    float timeMs = 120.0f;         // 5..500; kOttTimeRefMs is the reference's Time 100 %
    float upward = 1.0f;           // 0..2: upward strength (1 = the reference's 100 %)
    float downward = 1.0f;         // 0..1: downward strength (the reference does nothing more past 100 %)
    float lowGainDb = 0.0f;        // band gain, after the detector
    float midGainDb = 0.0f;
    float highGainDb = 0.0f;
    float mix = 1.0f;              // 0 = the unprocessed bands recombined, 1 = processed
    float outputDb = -1.0f;
    float inGainDb = 0.0f;         // ahead of the detector
    float lowThresholdDb = 0.0f;   // moves that band's up AND down threshold together
    float midThresholdDb = 0.0f;
    float highThresholdDb = 0.0f;
    // Measurement only (tools/ott-measure compares against a plugin that has no clamp at
    // all, with tones that reach +14 dBFS). The plugin never clears it.
    bool sanityClamp = true;
};

/** The band's dynamic gain in dB for a detector level in dB: after Depth and the
    ceiling/floor, without pre gain, makeup or the band gain. band is 0 low, 1 mid, 2 high.
    This is the law tests/fixtures/ott/law-points.json pins (and ui/src/v3/panels/ott.ts
    mirrors). */
double ottDynamicGainDb (int band, double detectorLevelDb, double depth, double upward,
                         double downward, double thresholdOffsetDb);
/** The pre gain at a Depth (amplitude). */
double ottPreGain (double depth);
/** The band's makeup at a Depth (amplitude). */
double ottMakeupGain (int band, double depth);

class OTTCore
{
public:
    static constexpr int kMaxChannels = 8;

    void prepare (double newSampleRate);
    /** The audio is this many samples behind the input (the plugin reports it). */
    static constexpr int latencySamples() noexcept { return kOttLookaheadSamples; }
    void reset();
    /** In place, every channel through one shared detector per band (stereo-linked on mean
        power). Channels past kMaxChannels are left untouched. No allocation, no locks; the
        result does not depend on the block size. */
    void processBlock (float* const* channels, int numChannels, int numSamples, const OTTSettings& settings);

    // What the last processBlock did, for the live meter (MoshOTTPlugin publishes it on
    // the audio thread right after processing; nothing here allocates or locks).
    // Bands are { low, mid, high }.
    struct BlockMeter
    {
        // False for a Depth of 0: the bands still run (same crossover), but nothing moves
        // them, so the meter shows no band level and no gain change.
        bool dynamicsRan = false;
        // The largest detector level during the block, linear (a sine reads as its peak;
        // after In gain and the pre gain, as the thresholds see it).
        std::array<float, 3> peakEnvelope {};
        // Each band's dynamic gain change at the end of the block in dB, after Depth,
        // EXCLUDING pre gain, makeup and the Low/Mid/High Gain: positive is upward lift,
        // negative a cut.
        std::array<float, 3> gainDb {};
        // The output reached full scale (|out| > 0.999) on at least one sample. It is
        // passed, not clamped.
        bool clipped = false;
    };
    const BlockMeter& lastBlockMeter() const noexcept { return meter; }

private:
    // Two cascaded Butterworth biquads make one 4th-order Linkwitz-Riley filter.
    struct Biquad { double b0 = 1.0, b1 = 0.0, b2 = 0.0, a1 = 0.0, a2 = 0.0; };
    struct LR4State { double s[4] {}; };
    // Per channel: LP(f1), HP(f1), LP(f2) on the HP(f1) output, HP(f2) on LP(f1) + HP(f1).
    struct ChannelState { LR4State lp1, hp1, lp2, hp2; };

    static double runLR4 (const Biquad& c, LR4State& st, double x) noexcept;

    BlockMeter meter;
    double sampleRate = 48000.0;
    Biquad lowpass[2], highpass[2];           // per crossover
    std::array<ChannelState, kMaxChannels> channelState {};
    double power[3] {}, held[3] {};           // detector, per band
    double detectorCoeff = 0.0, smoothCoeff = 0.0;
    // The lookahead: each channel's three bands, kOttLookaheadSamples behind the detector.
    double delayLine[kMaxChannels][3][kOttLookaheadSamples] {};
    int delayPos = 0;
    // 20 ms one-pole smoothing so a moved knob does not step the audio: Depth, In gain,
    // Output, Mix and the three band gains (amplitudes), and the knobs the gain law
    // reads: Upward, Downward and the three threshold offsets (dB). Snapped on the first
    // block. Time is not smoothed: it sets how fast the detector's hold falls, so a
    // moved Time changes a slope, never a level.
    double depth = 0.0, inGain = 1.0, outGain = 1.0, mix = 1.0, bandGain[3] { 1.0, 1.0, 1.0 };
    double upwardNow = 1.0, downwardNow = 1.0, thresholdNow[3] { 0.0, 0.0, 0.0 };
    bool primed = false;
};

// Mosh Gate: a noise gate for a vocal or a drum mic. Zero latency: no lookahead, so the
// very start of a sound passes through the Attack ramp rather than ahead of it.
//
//   Detector  the sample peak |x|, the largest over the channels (stereo-linked: one gain
//             for every channel, so the image never shifts).
//   Opens     when the detector reaches Threshold.
//   Closes    once the detector has stayed under Threshold - kGateHysteresisDb for
//             kGateDetectorWindowMs + Hold. The fixed window is what stops the gate
//             reading a waveform's own zero crossings as silence (it covers a half cycle
//             down to 25 Hz), so with Hold at 0 the gate still waits that long.
//   Gain      moves in a straight line in dB between 0 dB (open) and Range (closed):
//             Attack is the time to open all the way from Range, Release the time to
//             close all the way to it. A gate that is fully open multiplies by exactly 1.
//   Range     a moved Range glides (20 ms one-pole on the floor in dB, landing exactly
//             on the knob), so turning it under a closed or part-open gate never steps
//             the gain. The first block after prepare/reset starts on the knob.
struct GateSettings
{
    float thresholdDb = -45.0f;   // -80..0 dBFS
    float attackMs = 1.0f;        // 0.1..100
    float holdMs = 80.0f;         // 0..1000
    float releaseMs = 150.0f;     // 5..2000
    float rangeDb = -80.0f;       // -80..0: the gain of a closed gate (0 = the gate does nothing)
};

inline constexpr float kGateHysteresisDb = 3.0f;
inline constexpr float kGateDetectorWindowMs = 20.0f;

class GateCore
{
public:
    static constexpr int kMaxChannels = 8;

    void prepare (double newSampleRate);
    /** Closed, at the floor of whatever Range the next block brings. */
    void reset();
    /** In place, every channel with the same gain. Channels past kMaxChannels are left
        untouched. No allocation, no locks; the result does not depend on the block size. */
    void processBlock (float* const* channels, int numChannels, int numSamples, const GateSettings& settings);

    // What the last processBlock did, for the live meter.
    struct BlockMeter
    {
        float peak = 0.0f;      // the largest detector value in the block (linear)
        float gainDb = 0.0f;    // the gain where the block ended (<= 0)
        bool open = false;      // the gate's state where the block ended
    };
    const BlockMeter& lastBlockMeter() const noexcept { return meter; }

private:
    BlockMeter meter;
    double sampleRate = 48000.0;
    bool open = false;
    bool primed = false;        // false until the first block sets the gain to its floor
    double floorNow = -80.0;    // the Range the gain is held over: glides 20 ms to the knob
    double floorCoeff = 0.0010411;   // 20 ms at the 48 kHz default; prepare() sets the real one
    float gainDb = 0.0f;
    float gainLin = 1.0f;
    int sinceAbove = 0;         // samples since the detector was last at or over the close level
};

struct FeedbackCandidate
{
    double frequencyHz = 0.0;
    float score = 0.0f;
    float depthDb = 0.0f;
};

struct XFeedbackSettings
{
    float sensitivity = 0.65f;
    int maxCuts = 2;
    float maxDepthDb = 18.0f;
    float releaseMs = 500.0f;
    bool autoSuppress = false;
    float mix = 1.0f;
    float outputDb = 0.0f;
    float minHz = 250.0f;
    float maxHz = 10000.0f;
};

// Fixed-capacity (max 4 cuts) so processBlock returns by value with no heap allocation.
struct XFeedbackState
{
    std::array<FeedbackCandidate, 4> candidates {};
    int numCandidates = 0;
    std::array<FeedbackCandidate, 4> activeCuts {};
    int numActive = 0;
};

// Persistent biquad-notch state so the filter is not re-zeroed every block.
struct NotchState
{
    double x1 = 0.0, x2 = 0.0, y1 = 0.0, y2 = 0.0;
    double frequencyHz = 0.0;
};

double goertzelMagnitude (const float* samples, int numSamples, double sampleRate, double frequencyHz);

// RT-safe: writes up to maxOut candidates into out[] and returns the count. Allocation-free.
int detectFeedbackCandidates (const float* samples, int numSamples, double sampleRate,
                              const XFeedbackSettings& settings, FeedbackCandidate* out, int maxOut);
// Convenience overload for off-audio-thread callers (preview readout, tests).
std::vector<FeedbackCandidate> detectFeedbackCandidates (const float* samples, int numSamples,
                                                         double sampleRate, const XFeedbackSettings& settings);

class XFeedbackCore
{
public:
    void prepare (double newSampleRate);
    void reset();
    XFeedbackState processBlock (float* samples, int numSamples, const XFeedbackSettings& settings);

private:
    double sampleRate = 48000.0;
    std::array<FeedbackCandidate, 4> activeCuts {};
    int numActiveCuts = 0;
    std::array<NotchState, 4> notches {};
};

}
