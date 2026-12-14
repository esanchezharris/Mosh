#include "MoshFxPlugins.h"
#include "audio/RealtimeAudioGuard.h"

namespace mosh
{
using namespace juce;

const char* MoshOTTPlugin::xmlTypeName = "moshOTT";

// The snapshot emits at most 16 parameters per plugin (MoshOps.cpp pluginToVar).
static_assert (MoshOTTPlugin::kNumParams <= 16, "Mosh OTT may not publish more than 16 parameters");

namespace
{
    const Identifier idOttAmount ("moshOttAmount");
    const Identifier idOttTime ("moshOttTime");
    const Identifier idOttLow ("moshOttLow");
    const Identifier idOttMid ("moshOttMid");
    const Identifier idOttHigh ("moshOttHigh");
    const Identifier idOttMix ("moshOttMix");
    const Identifier idOttOutput ("moshOttOutput");
    const Identifier idOttInGain ("moshOttInGain");
    const Identifier idOttUpward ("moshOttUpward");
    const Identifier idOttDownward ("moshOttDownward");
    const Identifier idOttThrLow ("moshOttThrLow");
    const Identifier idOttThrMid ("moshOttThrMid");
    const Identifier idOttThrHigh ("moshOttThrHigh");
}

MoshOTTPlugin::MoshOTTPlugin (te::PluginCreationInfo info) : te::Plugin (info)
{
    // A project saved before the measured DSP carries only the first seven properties; the
    // rest come up at these defaults (same knob positions, the new sound).
    const moshfx::OTTSettings defaults;
    auto* um = getUndoManager();
    amountValue.referTo (state, idOttAmount, um, defaults.amount);
    timeValue.referTo (state, idOttTime, um, defaults.timeMs);
    lowGainValue.referTo (state, idOttLow, um, defaults.lowGainDb);
    midGainValue.referTo (state, idOttMid, um, defaults.midGainDb);
    highGainValue.referTo (state, idOttHigh, um, defaults.highGainDb);
    mixValue.referTo (state, idOttMix, um, defaults.mix);
    outputValue.referTo (state, idOttOutput, um, defaults.outputDb);
    inGainValue.referTo (state, idOttInGain, um, defaults.inGainDb);
    upwardValue.referTo (state, idOttUpward, um, defaults.upward);
    downwardValue.referTo (state, idOttDownward, um, defaults.downward);
    lowThresholdValue.referTo (state, idOttThrLow, um, defaults.lowThresholdDb);
    midThresholdValue.referTo (state, idOttThrMid, um, defaults.midThresholdDb);
    highThresholdValue.referTo (state, idOttThrHigh, um, defaults.highThresholdDb);

    // The order is the snapshot's parameter index; the panel and automation use it.
    amountParam = addParam ("amount", TRANS ("Depth"), { 0.0f, 1.0f });
    timeParam = addParam ("time", TRANS ("Time"), { 5.0f, 500.0f });
    lowGainParam = addParam ("low", TRANS ("Low Gain"), { -12.0f, 12.0f });
    midGainParam = addParam ("mid", TRANS ("Mid Gain"), { -12.0f, 12.0f });
    highGainParam = addParam ("high", TRANS ("High Gain"), { -12.0f, 12.0f });
    mixParam = addParam ("mix", TRANS ("Mix"), { 0.0f, 1.0f });
    outputParam = addParam ("output", TRANS ("Output"), { -18.0f, 6.0f });
    inGainParam = addParam ("inGain", TRANS ("In Gain"), { -24.0f, 24.0f });
    upwardParam = addParam ("upward", TRANS ("Upward"), { 0.0f, 2.0f });
    downwardParam = addParam ("downward", TRANS ("Downward"), { 0.0f, 1.0f });
    lowThresholdParam = addParam ("lowThreshold", TRANS ("Low Threshold"), { -24.0f, 24.0f });
    midThresholdParam = addParam ("midThreshold", TRANS ("Mid Threshold"), { -24.0f, 24.0f });
    highThresholdParam = addParam ("highThreshold", TRANS ("High Threshold"), { -24.0f, 24.0f });

    amountParam->attachToCurrentValue (amountValue);
    timeParam->attachToCurrentValue (timeValue);
    lowGainParam->attachToCurrentValue (lowGainValue);
    midGainParam->attachToCurrentValue (midGainValue);
    highGainParam->attachToCurrentValue (highGainValue);
    mixParam->attachToCurrentValue (mixValue);
    outputParam->attachToCurrentValue (outputValue);
    inGainParam->attachToCurrentValue (inGainValue);
    upwardParam->attachToCurrentValue (upwardValue);
    downwardParam->attachToCurrentValue (downwardValue);
    lowThresholdParam->attachToCurrentValue (lowThresholdValue);
    midThresholdParam->attachToCurrentValue (midThresholdValue);
    highThresholdParam->attachToCurrentValue (highThresholdValue);
}

MoshOTTPlugin::~MoshOTTPlugin()
{
    stopTimer();
    notifyListenersOfDeletion();
    for (auto* p : { &amountParam, &timeParam, &lowGainParam, &midGainParam, &highGainParam, &mixParam, &outputParam,
                     &inGainParam, &upwardParam, &downwardParam, &lowThresholdParam, &midThresholdParam, &highThresholdParam })
        (*p)->detachFromCurrentValue();
}

void MoshOTTPlugin::initialise (const te::PluginInitialisationInfo& info)
{
    core.prepare (info.sampleRate > 0.0 ? info.sampleRate : 48000.0);
}

void MoshOTTPlugin::deinitialise()
{
    core.reset();
}

double MoshOTTPlugin::getLatencySeconds()
{
    // A bypassed built-in is not processed (and not delayed) by Tracktion, so it must not
    // claim the lookahead. te::Plugin::sampleRate is set before the graph reads this.
    if (! isEnabled() || sampleRate <= 0.0)
        return 0.0;
    return (double) moshfx::OTTCore::latencySamples() / sampleRate;
}

void MoshOTTPlugin::valueTreePropertyChanged (ValueTree& tree, const Identifier& property)
{
    te::Plugin::valueTreePropertyChanged (tree, property);
    if (tree == state && property == te::IDs::enabled)
    {
        pendingReset.store (true, std::memory_order_release);
        startTimer (150);   // the reported latency changed; the graph reads it when built
    }
}

void MoshOTTPlugin::timerCallback()
{
    // Never rebuild under a take: its timing was captured with the old latency.
    if (edit.getTransport().isRecording() || pretendRecordingForSelfTest)
    {
        startTimer (500);
        return;
    }
    stopTimer();
    ++latencyRestarts;
    edit.restartPlayback();
}

void MoshOTTPlugin::applyToBuffer (const te::PluginRenderContext& fc)
{
    MOSH_RT_SCOPE();
    auto* buf = fc.destBuffer;
    if (buf == nullptr || ! isEnabled())
        return;
    // Re-enabled: the detector and the lookahead ring hold audio from before the bypass.
    if (pendingReset.exchange (false, std::memory_order_acq_rel))
        core.reset();

    const int channels = jmin (buf->getNumChannels(), moshfx::OTTCore::kMaxChannels);
    if (channels <= 0 || fc.bufferNumSamples <= 0)
        return;

    moshfx::OTTSettings settings;
    // Read the PARAMETERS, not the CachedValues: a parameter following an automation
    // curve updates its current value on the audio thread and writes the CachedValue
    // later from the message thread, so the CachedValue lags in playback and may not move
    // at all in an offline render (MoshAutoTunePlugin reads the same way).
    settings.amount = amountParam->getCurrentValue();
    settings.timeMs = timeParam->getCurrentValue();
    settings.lowGainDb = lowGainParam->getCurrentValue();
    settings.midGainDb = midGainParam->getCurrentValue();
    settings.highGainDb = highGainParam->getCurrentValue();
    settings.mix = mixParam->getCurrentValue();
    settings.outputDb = outputParam->getCurrentValue();
    settings.inGainDb = inGainParam->getCurrentValue();
    settings.upward = upwardParam->getCurrentValue();
    settings.downward = downwardParam->getCurrentValue();
    settings.lowThresholdDb = lowThresholdParam->getCurrentValue();
    settings.midThresholdDb = midThresholdParam->getCurrentValue();
    settings.highThresholdDb = highThresholdParam->getCurrentValue();

    const ScopedNoDenormals noDenormals;
    float* pointers[moshfx::OTTCore::kMaxChannels] = {};
    for (int ch = 0; ch < channels; ++ch)
        pointers[ch] = buf->getWritePointer (ch, fc.bufferStartSample);
    core.processBlock (pointers, channels, fc.bufferNumSamples, settings);

    const auto& m = core.lastBlockMeter();
    for (size_t b = 0; b < 3; ++b)
    {
        meter.accumulateMax (b, m.peakEnvelope[b]);
        meter.setLatest (b, m.gainDb[b]);
    }
    meter.accumulateMax (3, m.clipped ? 1.0f : 0.0f);
    meter.setLatest (3, m.dynamicsRan ? 1.0f : 0.0f);
    meter.publish();
}

var MoshOTTPlugin::takeLiveMeters()
{
    const auto reading = meter.take();
    if (! reading.live)
        return {};
    // With Depth at 0 nothing moves the bands: there is no band level to show and no gain
    // change (the signal only passes the crossover, the band gains and Output).
    const bool dynamicsRan = reading.latest[3] > 0.5f;
    juce::Array<var> bands;
    for (size_t b = 0; b < 3; ++b)
    {
        auto* band = new DynamicObject();
        band->setProperty ("levelDb", dynamicsRan ? meterDb (reading.maxima[b]) : -100.0f);
        band->setProperty ("gainDb", dynamicsRan ? finiteDb (reading.latest[b], -100.0f, 100.0f) : 0.0f);
        bands.add (var (band));
    }
    auto* o = new DynamicObject();
    o->setProperty ("bands", bands);
    o->setProperty ("clipped", reading.maxima[3] > 0.5f);
    return var (o);
}

void MoshOTTPlugin::restorePluginStateFromValueTree (const ValueTree& v)
{
    te::copyPropertiesToCachedValues (v, amountValue, timeValue, lowGainValue, midGainValue, highGainValue, mixValue, outputValue,
                                      inGainValue, upwardValue, downwardValue, lowThresholdValue, midThresholdValue, highThresholdValue);
    for (auto p : getAutomatableParameters())
        p->updateFromAttachedValue();
}

var MoshOTTPlugin::describeMoshFx() const
{
    auto* o = new DynamicObject();
    o->setProperty ("kind", "ott");
    // amount and timeMs are the original read-out; the rest is additive.
    o->setProperty ("amount", amountValue.get());
    o->setProperty ("timeMs", timeValue.get());
    o->setProperty ("depth", amountValue.get());
    o->setProperty ("timePct", 100.0 * (double) timeValue.get() / moshfx::kOttTimeRefMs);
    o->setProperty ("upward", upwardValue.get());
    o->setProperty ("downward", downwardValue.get());
    return var (o);
}
}
