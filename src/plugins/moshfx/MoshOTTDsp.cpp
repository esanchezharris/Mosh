#include "MoshFxDsp.h"
#include "MoshFxMath.h"

#include <algorithm>
#include <cmath>

namespace mosh::moshfx
{
namespace
{
    constexpr double kLn10Over20 = 0.11512925464970228;
    constexpr double kDbPerLog2 = 3.0102999566398120;      // 10 log10 (2)
    constexpr double kPowerFloor = 1.0e-30;                // -300 dB: keeps the detector out of denormals and log(0)
    constexpr double kSmoothingMs = 20.0;
    constexpr double kSilenceBelow = 1.0e-30;             // -600 dBFS

    double ampOfDb (double db) { return std::exp (db * kLn10Over20); }

    // A 2nd-order Butterworth section by the bilinear transform (the RBJ low/high-pass at
    // Q = 1/sqrt(2)); two in series are one Linkwitz-Riley 4th-order filter.
    void butterworth (double hz, double sampleRate, bool highPass, double& b0, double& b1, double& b2, double& a1, double& a2)
    {
        const double w = 2.0 * kPi * std::clamp (hz, 1.0, 0.45 * sampleRate) / sampleRate;
        const double c = std::cos (w), alpha = std::sin (w) / std::sqrt (2.0);
        const double a0 = 1.0 + alpha;
        if (highPass)
        {
            b0 = (1.0 + c) / 2.0 / a0;
            b1 = -(1.0 + c) / a0;
            b2 = b0;
        }
        else
        {
            b0 = (1.0 - c) / 2.0 / a0;
            b1 = (1.0 - c) / a0;
            b2 = b0;
        }
        a1 = -2.0 * c / a0;
        a2 = (1.0 - alpha) / a0;
    }

    double finiteOr (double v, double fallback) { return std::isfinite (v) ? v : fallback; }
}

double ottPreGain (double depth)
{
    return 1.0 + std::clamp (depth, 0.0, 1.0) * (ampOfDb (kOttPreDb) - 1.0);
}

double ottMakeupGain (int band, double depth)
{
    return 1.0 + std::clamp (depth, 0.0, 1.0) * (ampOfDb (kOttMakeupDb[std::clamp (band, 0, 2)]) - 1.0);
}

double ottDynamicGainDb (int band, double detectorLevelDb, double depth, double upward,
                         double downward, double thresholdOffsetDb)
{
    const int b = std::clamp (band, 0, 2);
    const double up = std::max (0.0, upward) * kOttUpSlope
                      * std::max (0.0, kOttUpThresholdDb[b] + thresholdOffsetDb - detectorLevelDb);
    const double down = std::clamp (downward, 0.0, 1.0) * kOttDownSlope[b]
                        * std::max (0.0, detectorLevelDb - (kOttDownThresholdDb[b] + thresholdOffsetDb));
    return std::clamp (std::clamp (depth, 0.0, 1.0) * (up - down), kOttFloorDb, kOttCeilDb);
}

void OTTCore::prepare (double newSampleRate)
{
    sampleRate = newSampleRate > 0.0 ? newSampleRate : 48000.0;
    for (int x = 0; x < 2; ++x)
    {
        butterworth (kOttCrossoverHz[x], sampleRate, false, lowpass[x].b0, lowpass[x].b1, lowpass[x].b2, lowpass[x].a1, lowpass[x].a2);
        butterworth (kOttCrossoverHz[x], sampleRate, true, highpass[x].b0, highpass[x].b1, highpass[x].b2, highpass[x].a1, highpass[x].a2);
    }
    detectorCoeff = 1.0 - std::exp (-1.0 / (kOttDetectorMs * 0.001 * sampleRate));
    smoothCoeff = 1.0 - std::exp (-1.0 / (kSmoothingMs * 0.001 * sampleRate));
    reset();
}

void OTTCore::reset()
{
    channelState = {};
    for (auto& channel : delayLine)
        for (auto& band : channel)
            for (auto& sample : band)
                sample = 0.0;
    delayPos = 0;
    for (int b = 0; b < 3; ++b)
        power[b] = held[b] = 0.0;
    primed = false;
    meter = {};
}

double OTTCore::runLR4 (const Biquad& c, LR4State& st, double x) noexcept
{
    // Transposed direct form II, twice.
    const double y1 = c.b0 * x + st.s[0];
    st.s[0] = c.b1 * x - c.a1 * y1 + st.s[1];
    st.s[1] = c.b2 * x - c.a2 * y1;
    const double y2 = c.b0 * y1 + st.s[2];
    st.s[2] = c.b1 * y1 - c.a1 * y2 + st.s[3];
    st.s[3] = c.b2 * y1 - c.a2 * y2;
    return y2;
}

void OTTCore::processBlock (float* const* channels, int numChannels, int numSamples, const OTTSettings& settings)
{
    meter = {};
    numChannels = std::min (numChannels, kMaxChannels);
    if (channels == nullptr || numChannels <= 0 || numSamples <= 0)
        return;

    // Targets. Anything not finite falls back to a neutral value rather than reaching a filter.
    const double depthTarget = std::clamp (finiteOr (settings.amount, 0.0), 0.0, 1.0);
    const double inTarget = ampOfDb (std::clamp (finiteOr (settings.inGainDb, 0.0), -200.0, 60.0));
    const double outTarget = ampOfDb (std::clamp (finiteOr (settings.outputDb, 0.0), -200.0, 60.0));
    const double mixTarget = std::clamp (finiteOr (settings.mix, 1.0), 0.0, 1.0);
    const double bandTarget[3] = { ampOfDb (std::clamp (finiteOr (settings.lowGainDb, 0.0), -200.0, 60.0)),
                                   ampOfDb (std::clamp (finiteOr (settings.midGainDb, 0.0), -200.0, 60.0)),
                                   ampOfDb (std::clamp (finiteOr (settings.highGainDb, 0.0), -200.0, 60.0)) };
    // The law's own knobs glide like the others: stepped, a quiet band at full Upward
    // would drop its +22 dB of lift in one sample when Upward went to 0. The clamps bound
    // a bad setting before it reaches the smoother's state.
    const double upwardTarget = std::clamp (finiteOr (settings.upward, 1.0), 0.0, 100.0);
    const double downwardTarget = std::clamp (finiteOr (settings.downward, 1.0), 0.0, 1.0);
    const double thresholdTarget[3] = { std::clamp (finiteOr (settings.lowThresholdDb, 0.0), -200.0, 200.0),
                                        std::clamp (finiteOr (settings.midThresholdDb, 0.0), -200.0, 200.0),
                                        std::clamp (finiteOr (settings.highThresholdDb, 0.0), -200.0, 200.0) };
    // The hold falls by a fixed number of dB per sample: a fixed factor on the power.
    const double timeMs = std::max (1.0e-3, finiteOr (settings.timeMs, kOttTimeRefMs));
    double fall[3];
    for (int b = 0; b < 3; ++b)
        fall[b] = std::exp (-(kOttReleaseDbPerMs[b] * (kOttTimeRefMs / timeMs) * 1000.0 / sampleRate) * 2.0 * kLn10Over20);

    if (! primed)
    {
        depth = depthTarget;
        inGain = inTarget;
        outGain = outTarget;
        mix = mixTarget;
        upwardNow = upwardTarget;
        downwardNow = downwardTarget;
        for (int b = 0; b < 3; ++b)
        {
            bandGain[b] = bandTarget[b];
            thresholdNow[b] = thresholdTarget[b];
        }
        primed = true;
    }

    const double preK = ampOfDb (kOttPreDb) - 1.0;
    const double makeupK[3] = { ampOfDb (kOttMakeupDb[0]) - 1.0, ampOfDb (kOttMakeupDb[1]) - 1.0, ampOfDb (kOttMakeupDb[2]) - 1.0 };
    const double channelWeight = 1.0 / (double) numChannels;
    double dyn[3] = { 0.0, 0.0, 0.0 };
    double peakPower[3] = { 0.0, 0.0, 0.0 };
    bool clipped = false;

    for (int i = 0; i < numSamples; ++i)
    {
        depth += smoothCoeff * (depthTarget - depth);
        inGain += smoothCoeff * (inTarget - inGain);
        outGain += smoothCoeff * (outTarget - outGain);
        mix += smoothCoeff * (mixTarget - mix);
        upwardNow += smoothCoeff * (upwardTarget - upwardNow);
        downwardNow += smoothCoeff * (downwardTarget - downwardNow);
        for (int b = 0; b < 3; ++b)
        {
            bandGain[b] += smoothCoeff * (bandTarget[b] - bandGain[b]);
            thresholdNow[b] += smoothCoeff * (thresholdTarget[b] - thresholdNow[b]);
        }

        // Split every channel; the detector sees the bands after In gain and the pre gain.
        const double drive = inGain * (1.0 + depth * preK);
        double bands[kMaxChannels][3];
        double sumSquares[3] = { 0.0, 0.0, 0.0 };
        for (int ch = 0; ch < numChannels; ++ch)
        {
            auto& st = channelState[(size_t) ch];
            const double x = finiteOr ((double) channels[ch][i], 0.0);
            const double lp1 = runLR4 (lowpass[0], st.lp1, x);
            const double hp1 = runLR4 (highpass[0], st.hp1, x);
            bands[ch][0] = lp1;
            bands[ch][1] = runLR4 (lowpass[1], st.lp2, hp1);
            bands[ch][2] = runLR4 (highpass[1], st.hp2, lp1 + hp1);
            for (int b = 0; b < 3; ++b)
                sumSquares[b] += bands[ch][b] * bands[ch][b];
        }

        double gain[3];
        for (int b = 0; b < 3; ++b)
        {
            const double p = sumSquares[b] * channelWeight * drive * drive + kPowerFloor;
            power[b] += detectorCoeff * (p - power[b]);
            held[b] = std::max (power[b], held[b] * fall[b]);
            peakPower[b] = std::max (peakPower[b], held[b]);
            // The detector has seen kOttLookaheadSamples more than the audio it gains.
            const double levelDb = 10.0 * std::log10 (held[b]) + kDbPerLog2;
            dyn[b] = ottDynamicGainDb (b, levelDb, depth, upwardNow, downwardNow, thresholdNow[b]);
            gain[b] = ampOfDb (dyn[b]) * (1.0 + depth * makeupK[b]) * bandGain[b] * drive;
        }

        for (int ch = 0; ch < numChannels; ++ch)
        {
            // The lookahead: swap this sample's bands into the ring and take out the ones
            // from kOttLookaheadSamples ago. Dry and wet both come from the delayed bands.
            double delayed[3];
            for (int b = 0; b < 3; ++b)
            {
                auto& slot = delayLine[ch][b][delayPos];
                delayed[b] = slot;
                slot = bands[ch][b];
            }
            const double dry = delayed[0] + delayed[1] + delayed[2];
            const double wet = delayed[0] * gain[0] + delayed[1] * gain[1] + delayed[2] * gain[2];
            double out = (dry + (wet - dry) * mix) * outGain;
            // Not a number, or a decaying tail so small a float could only hold it as a
            // denormal: silence. (The filters' own states are doubles; the plugin runs this
            // under ScopedNoDenormals, so they flush to zero there.)
            if (! std::isfinite (out) || std::abs (out) < kSilenceBelow)
                out = 0.0;
            clipped = clipped || std::abs (out) > 0.999;
            if (settings.sanityClamp)
                out = std::clamp (out, (double) -kOttSanityClamp, (double) kOttSanityClamp);
            channels[ch][i] = (float) out;
        }
        delayPos = (delayPos + 1) % kOttLookaheadSamples;
    }

    meter.dynamicsRan = depthTarget > 0.0001;
    meter.clipped = clipped;
    for (size_t b = 0; b < 3; ++b)
    {
        meter.peakEnvelope[b] = meter.dynamicsRan ? (float) std::sqrt (2.0 * peakPower[b]) : 0.0f;
        meter.gainDb[b] = meter.dynamicsRan ? (float) dyn[b] : 0.0f;
    }
}
}
