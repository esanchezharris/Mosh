#pragma once

// Bus layouts as text, for the control channel: "<in buses>|<out buses>", each bus a
// comma-separated list of juce::AudioChannelSet::ChannelType values, buses separated by
// ';', and an empty bus meaning disabled. Shared by the helper and the proxy.

#include <juce_audio_processors/juce_audio_processors.h>

namespace mosh::sandbox
{
inline juce::String channelSetToString (const juce::AudioChannelSet& set)
{
    juce::StringArray types;
    for (auto t : set.getChannelTypes())
        types.add (juce::String ((int) t));
    return types.joinIntoString (",");
}

inline juce::AudioChannelSet channelSetFromString (const juce::String& s)
{
    if (s.trim().isEmpty())
        return juce::AudioChannelSet::disabled();
    juce::Array<juce::AudioChannelSet::ChannelType> types;
    for (auto& t : juce::StringArray::fromTokens (s, ",", ""))
        types.add ((juce::AudioChannelSet::ChannelType) t.getIntValue());
    return juce::AudioChannelSet::channelSetWithChannels (types);
}

inline juce::String layoutToString (const juce::AudioProcessor::BusesLayout& layout)
{
    juce::StringArray ins, outs;
    for (auto& b : layout.inputBuses)  ins.add (channelSetToString (b));
    for (auto& b : layout.outputBuses) outs.add (channelSetToString (b));
    return ins.joinIntoString (";") + "|" + outs.joinIntoString (";");
}

inline juce::AudioProcessor::BusesLayout layoutFromString (const juce::String& s, int numIn, int numOut)
{
    juce::AudioProcessor::BusesLayout layout;
    auto ins  = juce::StringArray::fromTokens (s.upToFirstOccurrenceOf ("|", false, false), ";", "");
    auto outs = juce::StringArray::fromTokens (s.fromFirstOccurrenceOf ("|", false, false), ";", "");
    // fromTokens drops nothing, but "" -> one empty token; pad or trim to the bus counts.
    for (int i = 0; i < numIn; ++i)  layout.inputBuses.add  (channelSetFromString (ins[i]));
    for (int i = 0; i < numOut; ++i) layout.outputBuses.add (channelSetFromString (outs[i]));
    return layout;
}
} // namespace mosh::sandbox
