#include "MoshFxDsp.h"
#include "MoshFxMath.h"

#include <algorithm>
#include <cmath>

namespace mosh::moshfx
{
namespace
{
    // Range is a level, so a moved Range knob (or its automation) glides: a 20 ms one-pole
    // on the floor in dB, the time Mosh OTT's level knobs use. Within kFloorSnapDb of the
    // knob it lands on it exactly, so a settled gate holds the Range shown, to the bit.
    constexpr double kFloorSmoothingMs = 20.0;
    constexpr double kFloorSnapDb = 0.01;
}

void GateCore::prepare (double newSampleRate)
{
    sampleRate = newSampleRate > 0.0 ? newSampleRate : 48000.0;
    floorCoeff = 1.0 - std::exp (-1.0 / (kFloorSmoothingMs * 0.001 * sampleRate));
    reset();
}

void GateCore::reset()
{
    meter = {};
    open = false;
    primed = false;
    gainDb = 0.0f;
    gainLin = 1.0f;
    sinceAbove = 0;
}

void GateCore::processBlock (float* const* channels, int numChannels, int numSamples, const GateSettings& settings)
{
    meter = {};
    meter.gainDb = gainDb;
    meter.open = open;
    if (channels == nullptr || numSamples <= 0 || numChannels <= 0)
        return;
    numChannels = std::min (numChannels, kMaxChannels);

    const auto thresholdDb = std::clamp (settings.thresholdDb, -80.0f, 0.0f);
    // NaN fails both comparisons in std::clamp and would poison the smoother: read as closed-most.
    const auto floorDb = std::isfinite (settings.rangeDb) ? std::clamp (settings.rangeDb, -80.0f, 0.0f) : -80.0f;
    const auto openLevel = dbToGain (thresholdDb);
    const auto closeLevel = dbToGain (thresholdDb - kGateHysteresisDb);
    const auto msToSamples = [this] (float ms) { return (double) ms * 0.001 * sampleRate; };
    // The whole Range is crossed in Attack (opening) or Release (closing), so the step per
    // sample is Range over that many samples. A Range of 0 leaves nothing to cross.
    const auto span = -floorDb;
    const auto attackStep = (float) (span / std::max (1.0, msToSamples (std::clamp (settings.attackMs, 0.1f, 100.0f))));
    const auto releaseStep = (float) (span / std::max (1.0, msToSamples (std::clamp (settings.releaseMs, 5.0f, 2000.0f))));
    const auto waitSamples = (int) std::lround (msToSamples (kGateDetectorWindowMs + std::clamp (settings.holdMs, 0.0f, 1000.0f)));

    if (! primed)
    {
        // A gate starts closed: nothing is let through until something reaches Threshold.
        // The floor starts ON the knob: there is no earlier Range to glide from.
        primed = true;
        floorNow = floorDb;
        gainDb = floorDb;
        gainLin = dbToGain (gainDb);
    }

    for (int i = 0; i < numSamples; ++i)
    {
        float level = 0.0f;
        for (int ch = 0; ch < numChannels; ++ch)
            if (channels[ch] != nullptr)
                level = std::max (level, std::abs (channels[ch][i]));   // NaN compares false: read as silence
        meter.peak = std::max (meter.peak, level);

        if (level >= openLevel)
        {
            open = true;
            sinceAbove = 0;
        }
        else if (open)
        {
            if (level >= closeLevel)
                sinceAbove = 0;
            else if (++sinceAbove > waitSamples)
                open = false;
        }

        // The floor glides to the Range knob. A settled floor is not touched, so a gate
        // whose Range is not moving does exactly what it did before the glide existed.
        if (floorNow != (double) floorDb)
        {
            floorNow += floorCoeff * ((double) floorDb - floorNow);
            if (std::abs ((double) floorDb - floorNow) < kFloorSnapDb)
                floorNow = floorDb;
        }
        const auto floorHere = (float) floorNow;

        // The gain never sits under the floor, open or closed: a Range raised brings the
        // gain up with it (closed, it stays on the floor; open, it carries on to 0 dB
        // from there), and a Range lowered while closed is released down to. Without
        // this an opening gate whose Range was raised kept climbing from its old, lower
        // gain at the NEW Range's slower rate, and at Range 0 (rate 0) never arrived.
        // The floor it is held over is the gliding one, so raising Range under a gate that
        // is part-way open lifts the gain over about 20 ms instead of in one sample (a
        // 34 dB step, Range -80 to -6 at a gain of -40, is a click).
        const float from = std::max (floorHere, gainDb);
        const float next = open ? std::min (0.0f, from + attackStep)
                                : std::max (floorHere, from - releaseStep);
        if (next != gainDb)
        {
            gainDb = next;
            gainLin = gainDb >= 0.0f ? 1.0f : dbToGain (gainDb);
        }

        if (gainLin != 1.0f)
            for (int ch = 0; ch < numChannels; ++ch)
                if (channels[ch] != nullptr)
                    channels[ch][i] *= gainLin;
    }

    meter.gainDb = gainDb;
    meter.open = open;
}
}
