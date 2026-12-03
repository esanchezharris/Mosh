// The file half of detect_clip_analysis (src/audio/ClipAnalysis.h): one decode, then the
// tempo and the key. The command itself is a clip lookup around analyseFile and is covered
// in the app's --selftest (BEAT-KEY, src/app/selftest/StartFlowSelfTest.cpp). Here: real
// WAV files on disk, read on the calling thread and on a plain worker thread, because
// analyseFile must not need the message thread or an engine.
//
// The audio is synthesised (a click and a chord bed). That proves the plumbing, not the
// accuracy of either estimate on real beats.
#include <catch2/catch_test_macros.hpp>

#include "audio/ClipAnalysis.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstddef>
#include <iostream>
#include <memory>
#include <thread>
#include <vector>

namespace
{
using mosh::clipanalysis::Analysis;

constexpr double kSr = 44100.0;

/** A harmonic tone (six partials at 1/h) with a short fade each end, added into y. */
void tone (std::vector<float>& y, double midi, double at, double seconds, double gain)
{
    const double hz = 440.0 * std::pow (2.0, (midi - 69.0) / 12.0);
    const auto i0 = (size_t) std::llround (at * kSr);
    const auto n = (size_t) std::llround (seconds * kSr);
    for (size_t i = 0; i < n && i0 + i < y.size(); ++i)
    {
        const double t = (double) i / kSr;
        double v = 0.0;
        for (int h = 1; h <= 6; ++h) v += std::sin (2.0 * mosh::key::kPi * hz * h * t) / (double) h;
        const double env = std::min ({ 1.0, (double) i / (0.01 * kSr), (double) (n - i) / (0.04 * kSr) });
        y[i0 + i] += (float) (gain * env * v);
    }
}

/** An accented click on every beat at `bpm`. */
void addClick (std::vector<float>& y, double bpm)
{
    const int clickLen = (int) (kSr * 0.012);
    const double seconds = (double) y.size() / kSr;
    for (int beat = 0; (double) beat * 60.0 / bpm < seconds; ++beat)
    {
        const auto s0 = (size_t) std::llround ((double) beat * 60.0 / bpm * kSr);
        const float gain = beat % 4 == 0 ? 0.6f : 0.35f;
        for (int i = 0; i < clickLen && s0 + (size_t) i < y.size(); ++i)
            y[s0 + (size_t) i] += gain * (1.0f - (float) i / (float) clickLen) * std::sin ((float) i * (beat % 4 == 0 ? 0.6f : 0.9f));
    }
}

/** i-iv-v-i in F minor over an F bass, one chord every two beats of `bpm`. */
void addFMinorBed (std::vector<float>& y, double bpm)
{
    const int roots[4] = { 0, 5, 7, 0 };
    const double step = 2.0 * 60.0 / bpm, seconds = (double) y.size() / kSr;
    for (int c = 0; (double) c * step < seconds; ++c)
    {
        const double at = (double) c * step;
        const int root = 65 + roots[c % 4];   // F4
        tone (y, root, at, step, 0.08);
        tone (y, root + 3, at, step, 0.08);
        tone (y, root + 7, at, step, 0.08);
        tone (y, 41, at, step, 0.16);         // F2
    }
}

struct TempDir
{
    juce::File dir = juce::File::getSpecialLocation (juce::File::tempDirectory)
                         .getChildFile ("mosh-clip-analysis-" + juce::Uuid().toString());
    TempDir() { dir.createDirectory(); }
    ~TempDir() { dir.deleteRecursively(); }
};

juce::File writeWav (const juce::File& file, const std::vector<float>& mono, int channels = 2)
{
    juce::AudioBuffer<float> buf (channels, (int) mono.size());
    for (int c = 0; c < channels; ++c) buf.copyFrom (c, 0, mono.data(), (int) mono.size());
    juce::WavAudioFormat format;
    auto stream = file.createOutputStream();
    if (stream == nullptr) return {};
    std::unique_ptr<juce::AudioFormatWriter> writer (format.createWriterFor (stream.get(), kSr, (unsigned) channels, 16, {}, 0));
    if (writer == nullptr) return {};
    stream.release();
    const bool written = writer->writeFromAudioSampleBuffer (buf, 0, buf.getNumSamples());
    writer.reset();
    return written ? file : juce::File();
}

bool isFMinorOrRelative (const mosh::key::Estimate& k)
{
    return (k.tonic == 5 && k.minor) || (k.tonic == 8 && ! k.minor);
}

bool is88OrOctave (double bpm)
{
    return (bpm >= 86.0 && bpm <= 90.0) || (bpm >= 172.0 && bpm <= 180.0);
}

bool same (const Analysis& a, const Analysis& b)
{
    return a.readable == b.readable && a.tempo.bpm == b.tempo.bpm && a.tempo.confidence == b.tempo.confidence
        && a.key.tonic == b.key.tonic && a.key.minor == b.key.minor
        && a.key.confidence == b.key.confidence && a.key.margin == b.key.margin;
}
} // namespace

TEST_CASE ("clip analysis: a click over an F minor bed reads 88 BPM and F minor from the file", "[clipanalysis]")
{
    TempDir tmp;
    std::vector<float> y ((size_t) (kSr * 24.0), 0.0f);
    addClick (y, 88.0);
    addFMinorBed (y, 88.0);
    const auto file = writeWav (tmp.dir.getChildFile ("beat.wav"), y);
    REQUIRE (file.existsAsFile());

    const auto a = mosh::clipanalysis::analyseFile (file);
    INFO ("bpm " << a.tempo.bpm << ", key " << mosh::clipanalysis::tonicName (a.key.tonic) << (a.key.minor ? " minor" : " major"));
    REQUIRE (a.readable);
    REQUIRE (is88OrOctave (a.tempo.bpm));
    REQUIRE (a.tempo.confidence > 0.0);
    REQUIRE (isFMinorOrRelative (a.key));
    REQUIRE (a.key.confidence > 0.0);

    // A mono file reads the same key and tempo: the mixdown is an average, not a sum.
    const auto mono = writeWav (tmp.dir.getChildFile ("beat-mono.wav"), y, 1);
    const auto m = mosh::clipanalysis::analyseFile (mono);
    REQUIRE (m.readable);
    REQUIRE (m.tempo.bpm == a.tempo.bpm);
    REQUIRE (m.key.tonic == a.key.tonic);
    REQUIRE (m.key.minor == a.key.minor);
}

TEST_CASE ("clip analysis: a click alone has a tempo and no key", "[clipanalysis]")
{
    TempDir tmp;
    std::vector<float> y ((size_t) (kSr * 24.0), 0.0f);
    addClick (y, 88.0);
    const auto a = mosh::clipanalysis::analyseFile (writeWav (tmp.dir.getChildFile ("click.wav"), y));
    REQUIRE (a.readable);
    REQUIRE (is88OrOctave (a.tempo.bpm));
    REQUIRE (a.key.tonic == -1);
}

TEST_CASE ("clip analysis: the tempo is the first 30 seconds, however much the key reads", "[clipanalysis]")
{
    // detect_clip_bpm has always read 30 s. The key reads 45 s from the same decode, and
    // that must not move the tempo: 88 BPM for 30 s, then 131 BPM to the end.
    TempDir tmp;
    std::vector<float> head ((size_t) (kSr * 30.0), 0.0f), tail ((size_t) (kSr * 14.0), 0.0f);
    addClick (head, 88.0);
    addClick (tail, 131.0);
    std::vector<float> y (head);
    y.insert (y.end(), tail.begin(), tail.end());
    const auto file = writeWav (tmp.dir.getChildFile ("two-tempos.wav"), y);

    const auto whole = mosh::clipanalysis::analyseFile (file);
    const auto first30 = mosh::clipanalysis::tempoOf (mosh::clipanalysis::decodeMono (file, mosh::clipanalysis::kTempoSeconds));
    const auto headOnly = mosh::bpm::estimate (head.data(), (int) head.size(), kSr);
    REQUIRE (whole.readable);
    REQUIRE (whole.tempo.bpm == first30.bpm);
    REQUIRE (whole.tempo.confidence == first30.confidence);
    REQUIRE (is88OrOctave (whole.tempo.bpm));
    // 16-bit quantisation aside, it is the estimate of those 30 s and nothing else.
    REQUIRE (std::abs (whole.tempo.bpm - headOnly.bpm) < 0.01);
}

namespace
{
/** detect_clip_bpm's decode exactly as it was before it was shared with the key estimate
    (MoshOps.Clips.cpp detectBpmFromFile at 878fcf9c), copied here on purpose: this is the
    baseline the shared decode must still equal, so it must not call into ClipAnalysis.h. */
struct OldDecode
{
    std::vector<float> mono;
    double sampleRate = 0.0;
    mosh::bpm::Estimate tempo;
};

OldDecode bpmAsBeforeTheSharedDecode (const juce::File& file)
{
    juce::AudioFormatManager fm; fm.registerBasicFormats();
    std::unique_ptr<juce::AudioFormatReader> reader (fm.createReaderFor (file));
    if (reader == nullptr || reader->lengthInSamples <= 0 || reader->sampleRate <= 0.0)
        return {};

    const double sr = reader->sampleRate;
    const int chans = juce::jmax (1, (int) reader->numChannels);
    const int n = (int) juce::jmin ((double) reader->lengthInSamples, sr * 30.0);
    juce::AudioBuffer<float> buf (chans, n);
    reader->read (&buf, 0, n, 0, true, chans > 1);
    std::vector<float> mono ((size_t) n, 0.0f);
    for (int c = 0; c < chans; ++c)
    {
        const float* p = buf.getReadPointer (c);
        for (int i = 0; i < n; ++i) mono[(size_t) i] += p[i] / (float) chans;
    }
    return { mono, sr, mosh::bpm::estimate (mono.data(), n, sr) };
}

/** Two channels that differ: the click on the left, the bed on the right. */
juce::File writeSplitWav (const juce::File& file, const std::vector<float>& left, const std::vector<float>& right)
{
    juce::AudioBuffer<float> buf (2, (int) left.size());
    buf.copyFrom (0, 0, left.data(), (int) left.size());
    buf.copyFrom (1, 0, right.data(), (int) right.size());
    juce::WavAudioFormat format;
    auto stream = file.createOutputStream();
    if (stream == nullptr) return {};
    std::unique_ptr<juce::AudioFormatWriter> writer (format.createWriterFor (stream.get(), kSr, 2u, 16, {}, 0));
    if (writer == nullptr) return {};
    stream.release();
    const bool written = writer->writeFromAudioSampleBuffer (buf, 0, buf.getNumSamples());
    writer.reset();
    return written ? file : juce::File();
}
} // namespace

TEST_CASE ("clip analysis: the shared decode gives detect_clip_bpm the numbers it always gave", "[clipanalysis]")
{
    // detect_clip_bpm now reads through decodeMono/tempoOf. Compared with the old loop,
    // bit for bit: a short stereo file, a mono one, one whose two channels differ (the
    // mixdown), and one longer than the 30 s window (the read length).
    TempDir tmp;
    std::vector<float> click ((size_t) (kSr * 24.0), 0.0f), bed (click.size(), 0.0f);
    addClick (click, 97.0);
    addFMinorBed (bed, 97.0);
    std::vector<float> both (click);
    for (size_t i = 0; i < both.size(); ++i) both[i] += bed[i];
    std::vector<float> longer ((size_t) (kSr * 30.0), 0.0f), tail ((size_t) (kSr * 9.5), 0.0f);
    addClick (longer, 103.0);
    addClick (tail, 141.0);
    longer.insert (longer.end(), tail.begin(), tail.end());

    const juce::File files[] = {
        writeWav (tmp.dir.getChildFile ("stereo.wav"), both),
        writeWav (tmp.dir.getChildFile ("mono.wav"), both, 1),
        writeSplitWav (tmp.dir.getChildFile ("split.wav"), click, bed),
        writeWav (tmp.dir.getChildFile ("longer.wav"), longer),
    };
    for (const auto& file : files)
    {
        REQUIRE (file.existsAsFile());
        const auto old = bpmAsBeforeTheSharedDecode (file);
        const auto before = old.tempo;
        const auto decoded = mosh::clipanalysis::decodeMono (file, mosh::clipanalysis::kTempoSeconds);
        const auto now = mosh::clipanalysis::tempoOf (decoded);
        // The samples themselves: the same count (not one short), the same mixdown, the same rate.
        CHECK (decoded.sampleRate == old.sampleRate);
        CHECK (decoded.samples.size() == old.mono.size());
        CHECK (decoded.samples == old.mono);
        CHECK (old.mono.size() == (size_t) std::min (30.0 * kSr, (double) (file == files[3] ? longer.size() : both.size())));
        const auto withKey = mosh::clipanalysis::analyseFile (file).tempo; // detect_clip_analysis: a 45 s decode
        INFO (file.getFileName() << ": before " << before.bpm << " / " << before.confidence << ", now " << now.bpm << " / "
              << now.confidence << ", with the key " << withKey.bpm << " / " << withKey.confidence);
        CHECK (before.bpm > 0.0);
        CHECK (now.bpm == before.bpm);
        CHECK (now.confidence == before.confidence);
        CHECK (withKey.bpm == before.bpm);
        CHECK (withKey.confidence == before.confidence);
    }
    // The split file is the one a wrong mixdown would move: its left channel alone reads differently.
    CHECK (bpmAsBeforeTheSharedDecode (files[2]).tempo.confidence
           != mosh::bpm::estimate (click.data(), (int) click.size(), kSr).confidence);
}

TEST_CASE ("clip analysis: a file that is not audio is unreadable, not a crash", "[clipanalysis]")
{
    TempDir tmp;
    REQUIRE_FALSE (mosh::clipanalysis::analyseFile (tmp.dir.getChildFile ("not-there.wav")).readable);

    const auto text = tmp.dir.getChildFile ("notes.wav");
    text.replaceWithText ("this is not a wave file");
    REQUIRE_FALSE (mosh::clipanalysis::analyseFile (text).readable);

    const auto empty = tmp.dir.getChildFile ("empty.wav");
    writeWav (empty, {});   // a header and no samples
    REQUIRE (empty.existsAsFile());
    REQUIRE_FALSE (mosh::clipanalysis::analyseFile (empty).readable);

    REQUIRE (mosh::clipanalysis::decodeMono (text, 30.0).samples.empty());
    REQUIRE (mosh::clipanalysis::tempoOf ({}).bpm == 0.0);
}

TEST_CASE ("clip analysis: the same answer from a plain worker thread", "[clipanalysis]")
{
    TempDir tmp;
    std::vector<float> y ((size_t) (kSr * 20.0), 0.0f);
    addClick (y, 88.0);
    addFMinorBed (y, 88.0);
    const auto file = writeWav (tmp.dir.getChildFile ("beat.wav"), y);

    const auto here = mosh::clipanalysis::analyseFile (file);
    Analysis a, b;
    std::thread first ([&] { a = mosh::clipanalysis::analyseFile (file); });
    std::thread second ([&] { b = mosh::clipanalysis::analyseFile (file); });   // two at once: no shared state
    first.join();
    second.join();
    REQUIRE (here.readable);
    REQUIRE (same (here, a));
    REQUIRE (same (here, b));
}

TEST_CASE ("clip analysis: tonics are spelt with sharps, as set_key takes them", "[clipanalysis]")
{
    const char* const want[12] = { "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B" };
    for (int i = 0; i < 12; ++i)
        REQUIRE (juce::String (mosh::clipanalysis::tonicName (i)) == want[i]);
    REQUIRE (juce::String (mosh::clipanalysis::tonicName (-1)).isEmpty());
    REQUIRE (juce::String (mosh::clipanalysis::tonicName (12)).isEmpty());
}

// Not part of the suite (hidden tag). How long analyseFile takes on files you name:
//   MOSH_ANALYSIS_TIME_FILES="/a.wav:/b.mp3" MoshTests "[.timing]"
// It prints the best of five runs per file, split into decode, tempo and key.
TEST_CASE ("clip analysis: timing on named files", "[.timing]")
{
    const auto paths = juce::StringArray::fromTokens (
        juce::SystemStats::getEnvironmentVariable ("MOSH_ANALYSIS_TIME_FILES", {}), ":", "");
    using clock = std::chrono::steady_clock;
    auto ms = [] (clock::time_point a, clock::time_point b) { return std::chrono::duration<double, std::milli> (b - a).count(); };
    for (const auto& path : paths)
    {
        if (path.trim().isEmpty()) continue;
        const juce::File file (path.trim());
        double best = 1.0e9, decode = 0.0, tempo = 0.0, key = 0.0;
        Analysis last;
        for (int run = 0; run < 5; ++run)
        {
            const auto t0 = clock::now();
            const auto mono = mosh::clipanalysis::decodeMono (file, mosh::key::kMaxSeconds);
            const auto t1 = clock::now();
            const auto bpm = mosh::clipanalysis::tempoOf (mono);
            const auto t2 = clock::now();
            const auto k = mosh::key::estimate (mono.samples.data(), (int) mono.samples.size(), mono.sampleRate);
            const auto t3 = clock::now();
            if (ms (t0, t3) < best) { best = ms (t0, t3); decode = ms (t0, t1); tempo = ms (t1, t2); key = ms (t2, t3); }
            last.readable = ! mono.samples.empty(); last.tempo = bpm; last.key = k;
        }
        std::cout << "clip-analysis timing: " << file.getFileName() << "  total " << best << " ms (decode " << decode
                  << ", tempo " << tempo << ", key " << key << ")  readable " << last.readable << "  bpm " << last.tempo.bpm
                  << "  key " << mosh::clipanalysis::tonicName (last.key.tonic) << (last.key.tonic < 0 ? "none" : last.key.minor ? " minor" : " major")
                  << std::endl;
        CHECK (last.readable);
    }
}
