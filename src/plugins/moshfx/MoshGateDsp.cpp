#include "MoshFxDsp.h"
#include "MoshFxMath.h"

#include <algorithm>
#include <cmath>

namespace mosh::moshfx
{
void GateCore::prepare (double newSampleRate)
{
    sampleRate = newSampleRate > 0.0 ? newSampleRate : 48000.0;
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
    const auto floorDb = std::clamp (settings.rangeDb, -80.0f, 0.0f);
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
        primed = true;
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

        // Closed, the gain never sits under the floor: a Range raised while closed brings
        // the gain up with it at once; a Range lowered is released down to.
        const float next = open ? std::min (0.0f, gainDb + attackStep)
                                : std::max (floorDb, gainDb - releaseStep);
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
