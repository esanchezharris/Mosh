#include "MoshFxPlugins.h"
#include "audio/RealtimeAudioGuard.h"

namespace mosh
{
using namespace juce;

const char* MoshGatePlugin::xmlTypeName = "moshGate";

namespace
{
    const Identifier idGateThreshold ("moshGateThreshold");
    const Identifier idGateAttack ("moshGateAttack");
    const Identifier idGateHold ("moshGateHold");
    const Identifier idGateRelease ("moshGateRelease");
    const Identifier idGateRange ("moshGateRange");
}

MoshGatePlugin::MoshGatePlugin (te::PluginCreationInfo info) : te::Plugin (info)
{
    const moshfx::GateSettings defaults;
    auto* um = getUndoManager();
    thresholdValue.referTo (state, idGateThreshold, um, defaults.thresholdDb);
    attackValue.referTo (state, idGateAttack, um, defaults.attackMs);
    holdValue.referTo (state, idGateHold, um, defaults.holdMs);
    releaseValue.referTo (state, idGateRelease, um, defaults.releaseMs);
    rangeValue.referTo (state, idGateRange, um, defaults.rangeDb);

    // The order is the snapshot's parameter index; the panel and the preset table use it.
    thresholdParam = addParam ("threshold", TRANS ("Threshold"), { -80.0f, 0.0f });
    attackParam = addParam ("attack", TRANS ("Attack"), { 0.1f, 100.0f });
    holdParam = addParam ("hold", TRANS ("Hold"), { 0.0f, 1000.0f });
    releaseParam = addParam ("release", TRANS ("Release"), { 5.0f, 2000.0f });
    rangeParam = addParam ("range", TRANS ("Range"), { -80.0f, 0.0f });

    thresholdParam->attachToCurrentValue (thresholdValue);
    attackParam->attachToCurrentValue (attackValue);
    holdParam->attachToCurrentValue (holdValue);
    releaseParam->attachToCurrentValue (releaseValue);
    rangeParam->attachToCurrentValue (rangeValue);
}

MoshGatePlugin::~MoshGatePlugin()
{
    notifyListenersOfDeletion();
    thresholdParam->detachFromCurrentValue();
    attackParam->detachFromCurrentValue();
    holdParam->detachFromCurrentValue();
    releaseParam->detachFromCurrentValue();
    rangeParam->detachFromCurrentValue();
}

void MoshGatePlugin::initialise (const te::PluginInitialisationInfo& info)
{
    core.prepare (info.sampleRate > 0.0 ? info.sampleRate : 48000.0);
}

void MoshGatePlugin::deinitialise()
{
    core.reset();
}

void MoshGatePlugin::applyToBuffer (const te::PluginRenderContext& fc)
{
    MOSH_RT_SCOPE();
    auto* buf = fc.destBuffer;
    if (buf == nullptr || ! isEnabled())
        return;

    moshfx::GateSettings settings;
    // Read the PARAMETERS, not the CachedValues: a parameter following an automation
    // curve updates its current value on the audio thread and writes the CachedValue
    // later from the message thread, so the CachedValue lags in playback and may not move
    // at all in an offline render (MoshAutoTunePlugin reads the same way).
    settings.thresholdDb = thresholdParam->getCurrentValue();
    settings.attackMs = attackParam->getCurrentValue();
    settings.holdMs = holdParam->getCurrentValue();
    settings.releaseMs = releaseParam->getCurrentValue();
    settings.rangeDb = rangeParam->getCurrentValue();

    const int channels = jmin (buf->getNumChannels(), moshfx::GateCore::kMaxChannels);
    if (channels <= 0 || fc.bufferNumSamples <= 0)
        return;
    float* pointers[moshfx::GateCore::kMaxChannels] = {};
    for (int ch = 0; ch < channels; ++ch)
        pointers[ch] = buf->getWritePointer (ch, fc.bufferStartSample);
    core.processBlock (pointers, channels, fc.bufferNumSamples, settings);

    const auto& m = core.lastBlockMeter();
    meter.accumulateMax (0, m.peak);
    meter.setLatest (0, m.gainDb);
    meter.setLatest (1, m.open ? 1.0f : 0.0f);
    meter.publish();
}

var MoshGatePlugin::takeLiveMeters()
{
    const auto reading = meter.take();
    if (! reading.live)
        return {};
    auto* o = new DynamicObject();
    o->setProperty ("levelDb", meterDb (reading.maxima[0]));
    o->setProperty ("gainDb", finiteDb (reading.latest[0], -100.0f, 0.0f));
    o->setProperty ("open", reading.latest[1] > 0.5f);
    return var (o);
}

void MoshGatePlugin::restorePluginStateFromValueTree (const ValueTree& v)
{
    te::copyPropertiesToCachedValues (v, thresholdValue, attackValue, holdValue, releaseValue, rangeValue);
    for (auto p : getAutomatableParameters())
        p->updateFromAttachedValue();
}

var MoshGatePlugin::describeMoshFx() const
{
    auto* o = new DynamicObject();
    o->setProperty ("kind", "gate");
    o->setProperty ("thresholdDb", thresholdValue.get());
    o->setProperty ("rangeDb", rangeValue.get());
    return var (o);
}
}
