#pragma once

// What a beat's audio file says about itself: one read, then the tempo estimate
// (BpmEstimate.h) and the key estimate (KeyEstimate.h). Behind detect_clip_analysis,
// detect_clip_bpm and set_clip_warp's detect:true (src/moshops/MoshOps.Clips.cpp): all three
// read the same windows through the same functions, so they agree.
//
// Free functions on purpose. They hold no engine or Edit pointer and build their own
// AudioFormatManager, so they are safe on any thread and MoshTests can call them
// (tests/test_clip_analysis.cpp).
//
// How much is read (mosh::bpm::plan): the whole file up to 120 s, else 8 evenly spaced
// windows of 15 s from the start to the end. Tempo and key both read those windows. Each
// window is read straight into a mono buffer in blocks, so a long stereo file never sits
// in memory whole (a 250 s file reads 120 s, about 21 MB of mono floats at 44.1 kHz).

#include "audio/BpmEstimate.h"
#include "audio/KeyEstimate.h"

#include <juce_audio_formats/juce_audio_formats.h>

#include <limits>
#include <memory>
#include <vector>

namespace mosh::clipanalysis
{
/** The analysis windows of one file, mixed to mono, each with where it starts. */
struct Windows
{
    std::vector<std::vector<float>> mono; // one per window
    std::vector<long long> start;         // in samples from the start of the file
    double sampleRate = 0.0;
    long long totalSamples = 0;
    bool empty() const { return mono.empty(); }
};

/** The windows mosh::bpm::plan names for this file, mixed to mono (an average, not a sum).
    Empty when the file cannot be read. */
inline Windows decodeWindows (const juce::File& file)
{
    juce::AudioFormatManager fm;
    fm.registerBasicFormats();
    std::unique_ptr<juce::AudioFormatReader> reader (fm.createReaderFor (file));
    if (reader == nullptr || reader->lengthInSamples <= 0 || reader->sampleRate <= 0.0)
        return {};

    Windows w;
    w.sampleRate = reader->sampleRate;
    w.totalSamples = (long long) reader->lengthInSamples;
    const int chans = juce::jmax (1, (int) reader->numChannels);
    constexpr int kBlock = 1 << 16;
    juce::AudioBuffer<float> buf (chans, kBlock);
    for (const auto& span : mosh::bpm::plan (w.totalSamples, w.sampleRate))
    {
        if (span.length <= 0 || span.length > (long long) std::numeric_limits<int>::max()) continue;
        std::vector<float> mono ((size_t) span.length, 0.0f);
        for (long long done = 0; done < span.length;)
        {
            const int n = (int) juce::jmin ((long long) kBlock, span.length - done);
            buf.clear();
            reader->read (&buf, 0, n, span.start + done, true, chans > 1);
            for (int c = 0; c < chans; ++c)
            {
                const float* p = buf.getReadPointer (c);
                for (int i = 0; i < n; ++i) mono[(size_t) (done + i)] += p[i] / (float) chans;
            }
            done += n;
        }
        w.mono.push_back (std::move (mono));
        w.start.push_back (span.start);
    }
    return w;
}

/** Tempo of the windows. bpm 0 when there is no usable pulse. */
inline mosh::bpm::Estimate tempoOf (const Windows& w)
{
    std::vector<mosh::bpm::Segment> segments;
    for (size_t i = 0; i < w.mono.size(); ++i)
        segments.push_back ({ w.mono[i].data(), (int) w.mono[i].size(), w.start[i] });
    return mosh::bpm::estimateSegments (segments, w.sampleRate);
}

/** Key of the windows, their pitch-class profiles summed. Tonic -1 when no key was heard. */
inline mosh::key::Estimate keyOf (const Windows& w)
{
    std::vector<mosh::key::Segment> segments;
    for (size_t i = 0; i < w.mono.size(); ++i)
        segments.push_back ({ w.mono[i].data(), (int) w.mono[i].size() });
    return mosh::key::estimateSegments (segments, w.sampleRate);
}

struct Analysis
{
    bool readable = false;     // false: the file did not decode, and nothing else is set
    mosh::bpm::Estimate tempo; // bpm 0 when there is no usable pulse
    mosh::key::Estimate key;   // tonic -1 when no key was heard
};

/** Tempo and key of an audio file. Reads the file once. */
inline Analysis analyseFile (const juce::File& file)
{
    const auto w = decodeWindows (file);
    if (w.empty()) return {};

    Analysis a;
    a.readable = true;
    a.tempo = tempoOf (w);
    a.key = keyOf (w);
    return a;
}

/** The tonic as set_key and the UI spell it (musicalKey.ts TONICS): sharps, never flats. */
inline const char* tonicName (int tonic)
{
    static const char* const names[12] = { "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B" };
    return tonic >= 0 && tonic < 12 ? names[tonic] : "";
}
} // namespace mosh::clipanalysis
