// "Hear the scale" (preview_scale): the notes, the first bar line and the synth, from
// src/audio/ScalePreview.h. The engine wiring (device callback, latency, transport) is
// covered by the app's --selftest and the owner's START-hear-scale row.
#include <catch2/catch_test_macros.hpp>

#include "audio/ScalePreview.h"

#include <cmath>
#include <vector>

namespace sp = mosh::scalepreview;

TEST_CASE ("scale preview: the notes of a major and a minor scale, tonic in A3..G#4", "[scalepreview]")
{
    const auto g = sp::scaleNotes (7, false);   // G major
    const std::array<int, 8> gMajor { 67, 69, 71, 72, 74, 76, 78, 79 };
    CHECK (g == gMajor);
    const auto e = sp::scaleNotes (4, true);    // E minor
    const std::array<int, 8> eMinor { 64, 66, 67, 69, 71, 72, 74, 76 };
    CHECK (e == eMinor);
    // Every tonic lands in 57..68, and the octave is 12 above it.
    for (int pc = 0; pc < 12; ++pc)
        for (const bool minor : { false, true })
        {
            const auto n = sp::scaleNotes (pc, minor);
            CHECK (n[0] >= 57);
            CHECK (n[0] <= 68);
            CHECK (n[0] % 12 == pc);
            CHECK (n[7] == n[0] + 12);
        }
    CHECK (sp::scaleNotes (9, false)[0] == 57);  // A
    CHECK (sp::scaleNotes (8, false)[0] == 68);  // G#
    CHECK (sp::scaleNotes (-5, false) == sp::scaleNotes (7, false)); // wraps
}

TEST_CASE ("scale preview: tonic names are set_key's spellings", "[scalepreview]")
{
    CHECK (sp::pitchClassOf ("C") == 0);
    CHECK (sp::pitchClassOf ("F#") == 6);
    CHECK (sp::pitchClassOf ("Gb") == 6);
    CHECK (sp::pitchClassOf ("Bb") == 10);
    CHECK (sp::pitchClassOf ("B") == 11);
    CHECK (sp::pitchClassOf ("H") == -1);
    CHECK (sp::pitchClassOf ("c") == -1);
    CHECK (sp::pitchClassOf ("") == -1);
    CHECK (sp::pitchClassOf ("C#/Db") == -1);
}

TEST_CASE ("scale preview: the first bar line ahead of the playhead", "[scalepreview]")
{
    // A beat at 88 BPM in 4/4 that starts at 2.0 s on the timeline (not warped): bars every
    // 4 * 60 / 88 s from 2.0.
    const double bar = 4.0 * 60.0 / 88.0;
    CHECK (std::abs (sp::nextBarStart (2.0, 2.0, bar, 0.0) - 2.0) < 1e-12);       // on the line, no lookahead
    CHECK (std::abs (sp::nextBarStart (2.0, 2.0, bar, 0.12) - (2.0 + bar)) < 1e-12); // on the line, inside the lookahead: next bar
    CHECK (std::abs (sp::nextBarStart (2.0 + bar - 0.05, 2.0, bar, 0.12) - (2.0 + 2.0 * bar)) < 1e-12);
    CHECK (std::abs (sp::nextBarStart (2.0 + 0.5, 2.0, bar, 0.12) - (2.0 + bar)) < 1e-12);
    CHECK (std::abs (sp::nextBarStart (0.0, 2.0, bar, 0.12) - 2.0) < 1e-12);       // before the clip: its first bar
    CHECK (std::abs (sp::nextBarStart (0.0, 3.0, bar, 0.0) - (3.0 - bar)) < 1e-12); // the grid runs back before the anchor too
}

TEST_CASE ("scale preview: from stopped, the grid follows the posted seek and the offset waits for it", "[scalepreview]")
{
    // The owner's case: transport stopped at 30 s, "Hear the scale" plays from the beat's start
    // (set_transport play, then a seek to 2.0 s that Tracktion applies at the next block).
    // Until that block the context still says 30 s: the grid must start from 2.0 s, ...
    CHECK (sp::basisPosition (true, 2.0, true, true, 30.0, 30.0) == 2.0);
    // ... and the offset must not be latched while the play or the seek is still posted.
    CHECK_FALSE (sp::canLatch (true, false));
    CHECK_FALSE (sp::canLatch (false, true));
    CHECK_FALSE (sp::canLatch (true, true));
    CHECK (sp::canLatch (false, false));
    // Already rolling, nothing posted: the live position; stopped: the stored one.
    CHECK (sp::basisPosition (false, 0.0, true, true, 12.5, 12.0) == 12.5);
    CHECK (sp::basisPosition (false, 0.0, false, true, 12.5, 12.0) == 12.0);
    CHECK (sp::basisPosition (false, 0.0, true, false, 12.5, 12.0) == 12.0);
    // The bar grid laid from the posted seek starts at the beat's second bar (88 BPM, 4/4).
    const double bar = 4.0 * 60.0 / 88.0;
    CHECK (std::abs (sp::nextBarStart (sp::basisPosition (true, 2.0, true, true, 30.0, 30.0), 2.0, bar, sp::kLookaheadSeconds)
                     - (2.0 + bar)) < 1e-12);
}

TEST_CASE ("scale preview: eight notes, one per beat, rising", "[scalepreview]")
{
    const auto notes = sp::schedule (7, false, 10.0, 0.5, 1);
    REQUIRE (notes.size() == 8);
    for (size_t i = 0; i < notes.size(); ++i)
    {
        CHECK (std::abs (notes[i].time - (10.0 + 0.5 * (double) i)) < 1e-12);
        CHECK (notes[i].length < 0.5);
        if (i > 0) CHECK (notes[i].pitch > notes[i - 1].pitch);
    }
    CHECK (sp::schedule (7, false, 10.0, 0.5, 2)[1].time == 11.0);  // beatsPerNote
    CHECK (sp::schedule (7, false, 10.0, 0.0, 1).empty());
    CHECK (std::abs (sp::endOf (notes) - (13.5 + 0.5 * sp::kNoteFill + sp::kReleaseSeconds)) < 1e-12);
}

namespace
{
/** Renders the notes in blocks of `block` frames from time 0 and returns one channel. */
std::vector<float> renderAll (const std::vector<sp::Note>& notes, double sr, int frames, int block, int latency)
{
    std::vector<float> left ((size_t) frames, 0.0f), right ((size_t) frames, 0.0f);
    for (int at = 0; at < frames; at += block)
    {
        const int n = std::min (block, frames - at);
        float* chans[2] = { left.data() + at, right.data() + at };
        sp::render (chans, 2, n, (double) at / sr, sr, latency, notes);
    }
    CHECK (left == right);
    return left;
}

/** Frames where sound starts after at least 64 silent frames (a triangle can touch exactly
    zero inside a note; that is not an onset). */
std::vector<int> onsets (const std::vector<float>& y)
{
    std::vector<int> out;
    int silent = 64;
    for (size_t i = 0; i < y.size(); ++i)
    {
        if (y[i] == 0.0f) { ++silent; continue; }
        if (silent >= 64) out.push_back ((int) i);
        silent = 0;
    }
    return out;
}
} // namespace

TEST_CASE ("scale preview: each note starts on its frame, across block edges, and nothing sounds between", "[scalepreview]")
{
    constexpr double sr = 48000.0;
    const auto notes = sp::schedule (4, true, 0.1, 60.0 / 120.0, 1); // E minor at 120 from 0.1 s
    const int frames = (int) (sr * 5.0);
    for (const int block : { 64, 512, 4096 })
    {
        const auto y = renderAll (notes, sr, frames, block, 0);
        const auto on = onsets (y);
        REQUIRE (on.size() == notes.size());
        for (size_t i = 0; i < notes.size(); ++i)
        {
            const int want = (int) std::llround (notes[i].time * sr);
            CHECK (std::abs (on[i] - want) <= 1);
            // silent from the end of its release to the next onset
            const int end = want + (int) std::ceil ((notes[i].length + sp::kReleaseSeconds) * sr);
            const int next = i + 1 < notes.size() ? (int) std::llround (notes[i + 1].time * sr) : frames;
            for (int k = end + 1; k < next; ++k)
                if (y[(size_t) k] != 0.0f) { FAIL ("sound between notes at frame " << k); break; }
        }
        for (int k = 0; k < on.front(); ++k) REQUIRE (y[(size_t) k] == 0.0f);
        float peak = 0.0f;
        for (float v : y) peak = std::max (peak, std::abs (v));
        CHECK (peak <= (float) sp::kPeak + 1e-6f);
        CHECK (peak > 0.15f);
    }
}

TEST_CASE ("scale preview: the latency delays every onset by exactly that many frames", "[scalepreview]")
{
    constexpr double sr = 44100.0;
    const auto notes = sp::schedule (0, false, 0.25, 0.4, 1);
    const int frames = (int) (sr * 4.5);
    const auto plain = renderAll (notes, sr, frames, 256, 0);
    for (const int latency : { 1, 37, 1024 })
    {
        const auto late = renderAll (notes, sr, frames, 256, latency);
        const auto a = onsets (plain), b = onsets (late);
        REQUIRE (a.size() == b.size());
        for (size_t i = 0; i < a.size(); ++i) CHECK (b[i] - a[i] == latency);
        for (int k = 0; k + latency < frames; ++k)
            if (late[(size_t) (k + latency)] != plain[(size_t) k]) { FAIL ("shifted signal differs at " << k); break; }
    }
}
