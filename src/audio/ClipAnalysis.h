#pragma once

// What a beat's audio file says about itself: one decode, then the tempo estimate
// (BpmEstimate.h) and the key estimate (KeyEstimate.h). Behind detect_clip_analysis and
// detect_clip_bpm (src/moshops/MoshOps.Clips.cpp).
//
// Free functions on purpose. They hold no engine or Edit pointer and build their own
// AudioFormatManager, so they are safe on any thread and MoshTests can call them
// (tests/test_clip_analysis.cpp).
//
// The tempo is read from the first 30 s and the key from the first 45 s. The 30 s window
// is the one detect_clip_bpm has always used, so that command's numbers do not move.

#include "audio/BpmEstimate.h"
#include "audio/KeyEstimate.h"

#include <juce_audio_formats/juce_audio_formats.h>

#include <memory>
#include <vector>

namespace mosh::clipanalysis
{
constexpr double kTempoSeconds = 30.0;

struct Mono
{
    std::vector<float> samples; // empty when the file could not be read
    double sampleRate = 0.0;
};

/** The first `maxSeconds` of an audio file, mixed to mono. Empty when unreadable. */
inline Mono decodeMono (const juce::File& file, double maxSeconds)
{
    juce::AudioFormatManager fm;
    fm.registerBasicFormats();
    std::unique_ptr<juce::AudioFormatReader> reader (fm.createReaderFor (file));
    if (reader == nullptr || reader->lengthInSamples <= 0 || reader->sampleRate <= 0.0)
        return {};

    const double sr = reader->sampleRate;
    const int chans = juce::jmax (1, (int) reader->numChannels);
    const int n = (int) juce::jmin ((double) reader->lengthInSamples, sr * maxSeconds);
    if (n <= 0) return {};
    juce::AudioBuffer<float> buf (chans, n);
    reader->read (&buf, 0, n, 0, true, chans > 1);

    Mono mono;
    mono.sampleRate = sr;
    mono.samples.assign ((size_t) n, 0.0f);
    for (int c = 0; c < chans; ++c)
    {
        const float* p = buf.getReadPointer (c);
        for (int i = 0; i < n; ++i) mono.samples[(size_t) i] += p[i] / (float) chans;
    }
    return mono;
}

/** Tempo of the first 30 s of `mono`. bpm 0 when there is no usable pulse. */
inline mosh::bpm::Estimate tempoOf (const Mono& mono)
{
    if (mono.samples.empty()) return {};
    const int n = (int) juce::jmin ((double) mono.samples.size(), mono.sampleRate * kTempoSeconds);
    return mosh::bpm::estimate (mono.samples.data(), n, mono.sampleRate);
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
    const auto mono = decodeMono (file, mosh::key::kMaxSeconds);
    if (mono.samples.empty()) return {};

    Analysis a;
    a.readable = true;
    a.tempo = tempoOf (mono);
    a.key = mosh::key::estimate (mono.samples.data(), (int) mono.samples.size(), mono.sampleRate);
    return a;
}

/** The tonic as set_key and the UI spell it (musicalKey.ts TONICS): sharps, never flats. */
inline const char* tonicName (int tonic)
{
    static const char* const names[12] = { "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B" };
    return tonic >= 0 && tonic < 12 ? names[tonic] : "";
}
} // namespace mosh::clipanalysis
