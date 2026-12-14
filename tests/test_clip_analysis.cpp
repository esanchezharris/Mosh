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
#include <map>
#include <memory>
#include <thread>
#include <utility>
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
    return bpm == 88.0 || bpm == 176.0; // exactly: the click is synthesised at 88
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

// Retired on purpose 2026-12-14 (friends round 2): "the tempo is the first 30 seconds" and
// "the shared decode gives detect_clip_bpm the numbers it always gave". Both pinned the
// 30 s window, which is what let a 250 s beat at 140 read 139.5 and drift two beats late
// by its end. The tempo now reads the whole file up to 120 s, else 8 windows of 15 s
// across it, and detect_clip_bpm's numbers move with it (they get better). What still
// holds is pinned below: one read, the same answer from every caller, the right mixdown.
TEST_CASE ("clip analysis: a 250 second beat is read across its whole span", "[clipanalysis]")
{
    // 140 BPM for 250 s (146 bars, the owner's Life2.wav), silent for the first 40 s of it.
    // The first 30 s alone has no pulse; the windows across the span do, and the tempo is
    // exact, not the 0.5-grid neighbour.
    TempDir tmp;
    std::vector<float> y ((size_t) (kSr * 250.2857), 0.0f), beat ((size_t) (kSr * 210.2857), 0.0f);
    addClick (beat, 140.0);
    std::copy (beat.begin(), beat.end(), y.begin() + (std::ptrdiff_t) (40.0 * kSr));
    const auto file = writeWav (tmp.dir.getChildFile ("life.wav"), y);
    REQUIRE (file.existsAsFile());

    const auto w = mosh::clipanalysis::decodeWindows (file);
    REQUIRE (w.mono.size() == (size_t) mosh::bpm::kWindowCount);
    REQUIRE (w.start.front() == 0);
    // The last window ends within one hop of the end of the file.
    const auto lastEnd = w.start.back() + (long long) w.mono.back().size();
    CHECK (lastEnd <= w.totalSamples);
    CHECK (w.totalSamples - lastEnd < mosh::bpm::hopFor (kSr));
    for (const auto& m : w.mono) CHECK (m.size() == (size_t) std::llround (mosh::bpm::kWindowSeconds * kSr));

    const auto a = mosh::clipanalysis::analyseFile (file);
    INFO ("bpm " << a.tempo.bpm << " coarse " << a.tempo.coarseBpm << " fit " << a.tempo.fit << " steady " << a.tempo.steady);
    REQUIRE (a.readable);
    CHECK (a.tempo.bpm == 140.0);
    CHECK (a.tempo.snapped);
}

namespace
{
/** A whole-file decode written out longhand (the read detect_clip_bpm had before the
    windows), copied here on purpose so it does not call into ClipAnalysis.h: up to 120 s
    the windowed read must be exactly this. */
struct PlainDecode
{
    std::vector<float> mono;
    double sampleRate = 0.0;
};

PlainDecode plainDecode (const juce::File& file)
{
    juce::AudioFormatManager fm; fm.registerBasicFormats();
    std::unique_ptr<juce::AudioFormatReader> reader (fm.createReaderFor (file));
    if (reader == nullptr || reader->lengthInSamples <= 0 || reader->sampleRate <= 0.0)
        return {};

    const double sr = reader->sampleRate;
    const int chans = juce::jmax (1, (int) reader->numChannels);
    const int n = (int) reader->lengthInSamples;
    juce::AudioBuffer<float> buf (chans, n);
    reader->read (&buf, 0, n, 0, true, chans > 1);
    std::vector<float> mono ((size_t) n, 0.0f);
    for (int c = 0; c < chans; ++c)
    {
        const float* p = buf.getReadPointer (c);
        for (int i = 0; i < n; ++i) mono[(size_t) i] += p[i] / (float) chans;
    }
    return { mono, sr };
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

TEST_CASE ("clip analysis: detect_clip_bpm's read and detect_clip_analysis agree bit for bit", "[clipanalysis]")
{
    // detect_clip_bpm and set_clip_warp detect:true call tempoOf (decodeWindows (file));
    // detect_clip_analysis calls analyseFile (file). Same read, same estimate: bit for bit,
    // on a short stereo file, a mono one, one whose two channels differ (the mixdown), one
    // of 40 s and one past 120 s (the windows).
    TempDir tmp;
    std::vector<float> click ((size_t) (kSr * 24.0), 0.0f), bed (click.size(), 0.0f);
    addClick (click, 97.0);
    addFMinorBed (bed, 97.0);
    std::vector<float> both (click);
    for (size_t i = 0; i < both.size(); ++i) both[i] += bed[i];
    std::vector<float> longer ((size_t) (kSr * 40.0), 0.0f), longest ((size_t) (kSr * 130.0), 0.0f);
    addClick (longer, 103.0);
    addClick (longest, 121.0);

    const juce::File files[] = {
        writeWav (tmp.dir.getChildFile ("stereo.wav"), both),
        writeWav (tmp.dir.getChildFile ("mono.wav"), both, 1),
        writeSplitWav (tmp.dir.getChildFile ("split.wav"), click, bed),
        writeWav (tmp.dir.getChildFile ("longer.wav"), longer),
        writeWav (tmp.dir.getChildFile ("longest.wav"), longest),
    };
    for (const auto& file : files)
    {
        REQUIRE (file.existsAsFile());
        const auto bpmPath = mosh::clipanalysis::tempoOf (mosh::clipanalysis::decodeWindows (file));
        const auto analysis = mosh::clipanalysis::analyseFile (file).tempo;
        INFO (file.getFileName() << ": detect_clip_bpm " << bpmPath.bpm << " / " << bpmPath.confidence
              << ", detect_clip_analysis " << analysis.bpm << " / " << analysis.confidence);
        CHECK (bpmPath.bpm > 0.0);
        CHECK (analysis.bpm == bpmPath.bpm);
        CHECK (analysis.confidence == bpmPath.confidence);

        // Up to 120 s the windowed read is the whole file, sample for sample.
        const auto w = mosh::clipanalysis::decodeWindows (file);
        if (file != files[4])
        {
            const auto plain = plainDecode (file);
            REQUIRE (w.mono.size() == 1);
            CHECK (w.start[0] == 0);
            CHECK (w.sampleRate == plain.sampleRate);
            CHECK (w.mono[0] == plain.mono);
        }
        else
        {
            CHECK (w.mono.size() == (size_t) mosh::bpm::kWindowCount);
        }
    }
    CHECK (mosh::clipanalysis::tempoOf (mosh::clipanalysis::decodeWindows (files[0])).bpm == 97.0);
    CHECK (mosh::clipanalysis::tempoOf (mosh::clipanalysis::decodeWindows (files[3])).bpm == 103.0);
    CHECK (mosh::clipanalysis::tempoOf (mosh::clipanalysis::decodeWindows (files[4])).bpm == 121.0);
    // The split file is the one a wrong mixdown would move: its left channel alone reads differently.
    CHECK (mosh::clipanalysis::tempoOf (mosh::clipanalysis::decodeWindows (files[2])).confidence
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

    REQUIRE (mosh::clipanalysis::decodeWindows (text).empty());
    REQUIRE (mosh::clipanalysis::tempoOf ({}).bpm == 0.0);
    REQUIRE (mosh::clipanalysis::keyOf ({}).tonic == -1);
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
// It prints the best of five runs per file, split into decode, tempo and key. detect_clip_bpm and
// set_clip_warp detect:true run decode + tempo on the message thread.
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
            const auto windows = mosh::clipanalysis::decodeWindows (file);
            const auto t1 = clock::now();
            const auto bpm = mosh::clipanalysis::tempoOf (windows);
            const auto t2 = clock::now();
            const auto k = mosh::clipanalysis::keyOf (windows);
            const auto t3 = clock::now();
            if (ms (t0, t3) < best) { best = ms (t0, t3); decode = ms (t0, t1); tempo = ms (t1, t2); key = ms (t2, t3); }
            last.readable = ! windows.empty(); last.tempo = bpm; last.key = k;
        }
        std::cout << "clip-analysis timing: " << file.getFileName() << "  total " << best << " ms (decode " << decode
                  << ", tempo " << tempo << ", key " << key << "; detect_clip_bpm = decode + tempo)  readable " << last.readable << "  bpm " << last.tempo.bpm
                  << " (coarse " << last.tempo.coarseBpm << ", fit " << last.tempo.fit << (last.tempo.snapped ? ", snapped" : "")
                  << (last.tempo.steady ? "" : ", unsteady") << ")"
                  << "  key " << mosh::clipanalysis::tonicName (last.key.tonic) << (last.key.tonic < 0 ? "none" : last.key.minor ? " minor" : " major")
                  << std::endl;
        CHECK (last.readable);
    }
}

// Not part of the suite (hidden tag). How well analyseFile reads a labelled corpus:
//   MOSH_ANALYSIS_CORPUS=/path/manifest.csv [MOSH_ANALYSIS_CORPUS_OUT=/path/results.tsv] MoshTests "[.corpus]"
// The manifest is one "path,key,bpm" line per file (a header line starting with "path" is
// skipped). The path may itself hold commas: the last two fields are the labels. A key is
// "F minor" / "C# major" (or empty: tempo only); a bpm is a number (or empty: key only).
// Nothing is copied and no session is made: the files are opened read-only, here.
//
// Key verdicts: exact, relative (same seven notes), fifth (same mode, a fifth away),
// parallel (same tonic, other mode), wrong, none (no key heard). Tempo verdicts: exact
// (within 0.05 BPM), octave (exact at x2 or /2), close (within 1 BPM of the tempo or its
// octave: still drifts), ratio (3:2, 2:3, 4:3 or 3:4 within 1%), wrong, none. For every
// tempo read, drift is how many beats the grid is off by the end of the file at that tempo.
// Files with an even index in the manifest are half A, odd ones half B (for fitting on one
// half and reporting on the other).
namespace
{
struct CorpusKey
{
    int tonic = -1;
    bool minor = false;
};

CorpusKey parseCorpusKey (juce::String s)
{
    s = s.trim();
    if (s.isEmpty()) return {};
    static const char* const names[12] = { "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B" };
    const auto parts = juce::StringArray::fromTokens (s, " ", "");
    if (parts.size() != 2) return {};
    CorpusKey k;
    for (int i = 0; i < 12; ++i)
        if (parts[0] == names[i]) k.tonic = i;
    if (parts[1] == "minor") k.minor = true;
    else if (parts[1] != "major") k.tonic = -1;
    return k;
}

juce::String keyVerdict (CorpusKey truth, const mosh::key::Estimate& e)
{
    if (e.tonic < 0) return "none";
    if (e.tonic == truth.tonic && e.minor == truth.minor) return "exact";
    const int rel = truth.minor ? (truth.tonic + 3) % 12 : (truth.tonic + 9) % 12;
    if (e.minor != truth.minor && e.tonic == rel) return "relative";
    if (e.minor == truth.minor && (e.tonic == (truth.tonic + 7) % 12 || e.tonic == (truth.tonic + 5) % 12)) return "fifth";
    if (e.tonic == truth.tonic) return "parallel";
    return "wrong";
}

/** The verdict, and the tempo error in BPM at the matched level (for the drift). */
std::pair<juce::String, double> tempoVerdict (double truth, double est)
{
    if (! (est > 0.0)) return { "none", 0.0 };
    if (std::abs (est - truth) < 0.05) return { "exact", est - truth };
    for (const double m : { 2.0, 0.5 })
        if (std::abs (est - truth * m) < 0.05 * m) return { "octave", (est - truth * m) / m };
    for (const double m : { 1.0, 2.0, 0.5 })
        if (std::abs (est - truth * m) <= 1.0 * m) return { "close", (est - truth * m) / m };
    for (const double r : { 1.5, 2.0 / 3.0, 4.0 / 3.0, 0.75 })
        for (const double m : { 1.0, 2.0, 0.5 })
            if (std::abs (est / (truth * r * m) - 1.0) <= 0.01) return { "ratio", 0.0 };
    return { "wrong", 0.0 };
}

double fileSeconds (const juce::File& file)
{
    juce::AudioFormatManager fm;
    fm.registerBasicFormats();
    std::unique_ptr<juce::AudioFormatReader> reader (fm.createReaderFor (file));
    return reader != nullptr && reader->sampleRate > 0.0 ? (double) reader->lengthInSamples / reader->sampleRate : 0.0;
}
} // namespace

TEST_CASE ("clip analysis: a labelled corpus", "[.corpus]")
{
    const juce::File manifest (juce::SystemStats::getEnvironmentVariable ("MOSH_ANALYSIS_CORPUS", {}));
    if (! manifest.existsAsFile()) { WARN ("MOSH_ANALYSIS_CORPUS is not a file"); return; }
    const auto outPath = juce::SystemStats::getEnvironmentVariable ("MOSH_ANALYSIS_CORPUS_OUT", {});
    // Optional: the pooled pitch-class profile per file (12 numbers, C first; empty when the
    // gate found no key), for trying key profiles offline on one half and scoring the other.
    const auto chromaPath = juce::SystemStats::getEnvironmentVariable ("MOSH_ANALYSIS_CORPUS_CHROMA", {});
    juce::String chromaOut;
    juce::StringArray lines;
    manifest.readLines (lines);

    std::map<juce::String, int> keyTally[2], tempoTally[2];
    int keyCount[2] = { 0, 0 }, tempoCount[2] = { 0, 0 }, unreadable = 0, index = -1;
    std::vector<double> drifts;
    juce::String out = "path\thalf\tseconds\tkey_truth\tkey_heard\tkey_conf\tkey_margin\tkey_verdict\tbpm_truth\tbpm_heard\tbpm_conf\tbpm_verdict\tdrift_beats\n";
    using clock = std::chrono::steady_clock;
    const auto started = clock::now();
    for (const auto& raw : lines)
    {
        const auto line = raw.trim();
        if (line.isEmpty() || line.startsWith ("path")) continue;
        ++index;
        const int c2 = line.lastIndexOfChar (','), c1 = line.substring (0, c2).lastIndexOfChar (',');
        if (c1 <= 0 || c2 <= c1) continue;
        const juce::File file (line.substring (0, c1).trim());
        const auto truthKey = parseCorpusKey (line.substring (c1 + 1, c2));
        const auto bpmText = line.substring (c2 + 1).trim();
        const double truthBpm = bpmText.isEmpty() ? 0.0 : bpmText.getDoubleValue();
        const int half = index % 2;

        const auto a = mosh::clipanalysis::analyseFile (file);
        if (! a.readable) { ++unreadable; continue; }
        const double seconds = fileSeconds (file);
        if (chromaPath.isNotEmpty())
        {
            const auto w = mosh::clipanalysis::decodeWindows (file);
            std::vector<mosh::key::Segment> segments;
            for (const auto& m : w.mono) segments.push_back ({ m.data(), (int) m.size() });
            const auto k = mosh::key::detail::analyseSegments (segments, w.sampleRate);
            chromaOut << file.getFullPathName() << "\t" << (half == 0 ? "A" : "B") << "\t"
                      << line.substring (c1 + 1, c2).trim() << "\t" << (k.tonal ? 1 : 0);
            for (const double v : k.chroma) chromaOut << "\t" << juce::String (v, 6);
            chromaOut << "\n";
        }
        juce::String kv = "-", tv = "-";
        double drift = 0.0;
        if (truthKey.tonic >= 0)
        {
            kv = keyVerdict (truthKey, a.key);
            ++keyTally[half][kv];
            ++keyCount[half];
        }
        if (truthBpm > 0.0)
        {
            const auto v = tempoVerdict (truthBpm, a.tempo.bpm);
            tv = v.first;
            drift = seconds * std::abs (v.second) / 60.0;
            ++tempoTally[half][tv];
            ++tempoCount[half];
            if (tv == "exact" || tv == "octave" || tv == "close") drifts.push_back (drift);
        }
        auto keyName = [] (int tonic, bool minor) {
            return tonic < 0 ? juce::String ("none") : juce::String (mosh::clipanalysis::tonicName (tonic)) + (minor ? " minor" : " major");
        };
        out << file.getFullPathName() << "\t" << (half == 0 ? "A" : "B") << "\t" << juce::String (seconds, 2) << "\t"
            << (truthKey.tonic < 0 ? juce::String ("-") : keyName (truthKey.tonic, truthKey.minor)) << "\t"
            << keyName (a.key.tonic, a.key.minor) << "\t" << juce::String (a.key.confidence, 3) << "\t"
            << juce::String (a.key.margin, 3) << "\t" << kv << "\t" << (truthBpm > 0.0 ? juce::String (truthBpm, 2) : juce::String ("-"))
            << "\t" << juce::String (a.tempo.bpm, 2) << "\t" << juce::String (a.tempo.confidence, 3) << "\t" << tv << "\t"
            << juce::String (drift, 2) << "\n";
    }
    const double secondsTaken = std::chrono::duration<double> (clock::now() - started).count();
    if (outPath.isNotEmpty()) juce::File (outPath).replaceWithText (out);
    if (chromaPath.isNotEmpty()) juce::File (chromaPath).replaceWithText (chromaOut);

    std::cout << "analysis corpus: " << manifest.getFullPathName() << "  (" << secondsTaken << " s, " << unreadable << " unreadable)\n";
    for (int h = 0; h < 3; ++h)
    {
        const char* label = h == 0 ? "A" : h == 1 ? "B" : "all";
        auto count = [&] (std::map<juce::String, int>* t, const char* v) {
            return h < 2 ? t[h][v] : t[0][v] + t[1][v];
        };
        const int kc = h < 2 ? keyCount[h] : keyCount[0] + keyCount[1];
        const int tc = h < 2 ? tempoCount[h] : tempoCount[0] + tempoCount[1];
        std::cout << "  key   " << label << " n=" << kc;
        for (const char* v : { "exact", "relative", "fifth", "parallel", "wrong", "none" }) std::cout << "  " << v << " " << count (keyTally, v);
        std::cout << "\n  tempo " << label << " n=" << tc;
        for (const char* v : { "exact", "octave", "close", "ratio", "wrong", "none" }) std::cout << "  " << v << " " << count (tempoTally, v);
        std::cout << "\n";
    }
    if (! drifts.empty())
    {
        std::sort (drifts.begin(), drifts.end());
        std::cout << "  drift at the end (beats, exact/octave/close only): median " << drifts[drifts.size() / 2] << "  max "
                  << drifts.back() << "  over 0.25: " << std::count_if (drifts.begin(), drifts.end(), [] (double d) { return d > 0.25; })
                  << " of " << drifts.size() << std::endl;
    }
}
