#pragma once

// A deterministic effect compiled into Mosh, for the plug-in sandbox's self-test
// (design §11 S1). It stands in for a third-party VST3 so the gate needs no plug-in
// bundle: its description says "VST3", so the sandbox policy treats it exactly like one,
// and the helper process builds it from this header instead of loading a bundle. Mosh's
// own factory can also build it in-process, which is the reference for the null test.
//
// Output = input x gain. The gain is a parameter (an AudioParameterFloat, so its ID is
// "gain") and is also the whole state chunk; a separate "trim" lives only in the chunk,
// so a restore that replayed parameters but lost the chunk would show.

#include <juce_audio_processors/juce_audio_processors.h>

namespace mosh::sandbox
{
inline const juce::String kFixtureFile = "mosh-sandbox-fixture";
inline const juce::String kFixtureName = "Mosh Sandbox Fixture";

inline juce::PluginDescription fixtureDescription()
{
    juce::PluginDescription d;
    d.name = kFixtureName;
    d.descriptiveName = kFixtureName;
    d.pluginFormatName = "VST3";
    d.category = "Fx";
    d.manufacturerName = "Mosh";
    d.version = "1.0";
    d.fileOrIdentifier = kFixtureFile;
    d.uniqueId = 0x4d736278;          // "Msbx"
    d.deprecatedUid = 0x4d736278;
    d.isInstrument = false;
    d.numInputChannels = 2;
    d.numOutputChannels = 2;
    return d;
}

inline bool isFixture (const juce::PluginDescription& d)
{
    return d.fileOrIdentifier == kFixtureFile;
}

class SandboxFixtureInstance final : public juce::AudioPluginInstance
{
public:
    SandboxFixtureInstance()
        : AudioPluginInstance (BusesProperties()
              .withInput ("Input", juce::AudioChannelSet::stereo(), true)
              .withOutput ("Output", juce::AudioChannelSet::stereo(), true))
    {
        auto p = std::make_unique<juce::AudioParameterFloat> (juce::ParameterID { "gain", 1 }, "Gain",
                                                              juce::NormalisableRange<float> (0.0f, 1.0f), 0.5f);
        gain = p.get();
        addHostedParameter (std::move (p));
    }

    void fillInPluginDescription (juce::PluginDescription& d) const override { d = fixtureDescription(); }

    const juce::String getName() const override { return kFixtureName; }
    bool acceptsMidi() const override { return false; }
    bool producesMidi() const override { return false; }
    bool isMidiEffect() const override { return false; }
    double getTailLengthSeconds() const override { return 0.0; }

    void prepareToPlay (double, int) override {}
    void releaseResources() override {}

    bool isBusesLayoutSupported (const BusesLayout& layouts) const override
    {
        const auto out = layouts.getMainOutputChannelSet();
        return (out == juce::AudioChannelSet::mono() || out == juce::AudioChannelSet::stereo())
               && out == layouts.getMainInputChannelSet();
    }

    void processBlock (juce::AudioBuffer<float>& buffer, juce::MidiBuffer&) override
    {
        const float g = gain->get() * trim.load();
        for (int c = 0; c < buffer.getNumChannels(); ++c)
            buffer.applyGain (c, 0, buffer.getNumSamples(), g);
    }
    using AudioPluginInstance::processBlock;

    juce::AudioProcessorEditor* createEditor() override { return nullptr; }
    bool hasEditor() const override { return false; }

    int getNumPrograms() override { return 1; }
    int getCurrentProgram() override { return 0; }
    void setCurrentProgram (int) override {}
    const juce::String getProgramName (int) override { return "Default"; }
    void changeProgramName (int, const juce::String&) override {}

    void getStateInformation (juce::MemoryBlock& dest) override
    {
        const auto s = "mosh-sandbox-fixture-v1 gain=" + juce::String (gain->get(), 6)
                       + " trim=" + juce::String (trim.load(), 6);
        dest.replaceAll (s.toRawUTF8(), s.getNumBytesAsUTF8());
    }

    void setStateInformation (const void* data, int size) override
    {
        const auto s = juce::String::fromUTF8 (static_cast<const char*> (data), size);
        if (! s.startsWith ("mosh-sandbox-fixture-v1"))
            return;
        const auto g = s.fromFirstOccurrenceOf ("gain=", false, false).upToFirstOccurrenceOf (" ", false, false);
        const auto t = s.fromFirstOccurrenceOf ("trim=", false, false).upToFirstOccurrenceOf (" ", false, false);
        if (g.isNotEmpty()) *gain = g.getFloatValue();
        if (t.isNotEmpty()) trim.store (t.getFloatValue());
    }

    /** Chunk-only state (no parameter): the self-test sets it through a state chunk. */
    float getTrim() const { return trim.load(); }

private:
    juce::AudioParameterFloat* gain = nullptr;
    std::atomic<float> trim { 1.0f };
};
} // namespace mosh::sandbox
