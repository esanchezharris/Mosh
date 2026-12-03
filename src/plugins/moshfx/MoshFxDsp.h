#pragma once

#include <array>
#include <vector>

namespace mosh::moshfx
{

struct OTTSettings
{
    float amount = 0.12f;
    float timeMs = 120.0f;
    float upward = 0.25f;
    float downward = 0.35f;
    float lowGainDb = 0.0f;
    float midGainDb = 0.0f;
    float highGainDb = 0.0f;
    float mix = 1.0f;
    float outputDb = -1.0f;
};

class OTTCore
{
public:
    void prepare (double newSampleRate);
    void reset();
    void processBlock (float* samples, int numSamples, const OTTSettings& settings);

    // What the last processBlock did, for the live meter (MoshOTTPlugin publishes it on
    // the audio thread right after processing; nothing here allocates or locks).
    // Bands are { low, mid, high }.
    struct BlockMeter
    {
        // True when the band dynamics ran. False for an Amount of 0 (the block was only
        // trimmed and limited): the envelopes did not move, so there is no band level.
        bool dynamicsRan = false;
        // The largest band envelope during the block (linear, as the detector sees it).
        std::array<float, 3> peakEnvelope {};
        // Each band's dynamic gain change at the end of the block in dB, EXCLUDING the
        // band's static Low/Mid/High Gain trim: positive is upward lift, negative a cut.
        std::array<float, 3> gainDb {};
        // The output clamp (softLimit, +-0.999) engaged on at least one sample.
        bool clipped = false;
    };
    const BlockMeter& lastBlockMeter() const noexcept { return meter; }

private:
    BlockMeter meter;
    double sampleRate = 48000.0;
    float lowState = 0.0f;
    float highLpState = 0.0f;
    float lowEnv = 0.0f;
    float midEnv = 0.0f;
    float highEnv = 0.0f;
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
