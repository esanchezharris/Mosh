#pragma once

// "Hear the scale" (preview_scale): the chosen key's scale, tonic up one octave, one note per
// beat, played over the beat in time. This is the engine-free part: which notes, where the
// first bar line falls, and the small synth that renders them into an output block.
// Header-only and JUCE-free so MoshTests can unit it (tests/test_scale_preview.cpp). The
// engine wiring (a device callback beside the Edit's, latency compensated) is
// src/moshops/MoshOps.ScalePreview.cpp.

#include <algorithm>
#include <array>
#include <cmath>
#include <string_view>
#include <utility>
#include <vector>

namespace mosh::scalepreview
{
constexpr int kNotes = 8;               // tonic, six degrees, the octave
constexpr int kLowestTonic = 57;        // A3: the tonic sits in A3..G#4 (MIDI 57..68)
constexpr double kLookaheadSeconds = 0.12; // the first note is at least this far ahead
constexpr double kAttackSeconds = 0.01;
constexpr double kReleaseSeconds = 0.06;
constexpr double kPeak = 0.2;           // about -14 dBFS
constexpr double kNoteFill = 0.85;      // a note sounds this share of its beat(s), then releases

// The same intervals as ui/src/musicalKey.ts SCALES, with the octave on top.
constexpr std::array<int, kNotes> kMajor { 0, 2, 4, 5, 7, 9, 11, 12 };
constexpr std::array<int, kNotes> kMinor { 0, 2, 3, 5, 7, 8, 10, 12 };

struct Note
{
    int pitch = 0;       // MIDI
    double time = 0.0;   // seconds on the caller's time line (the Edit's, unlooped)
    double length = 0.0; // seconds the note is held before its release
};

/** The pitch class of a set_key tonic name (the voice.js NOTE_PC spellings: C, C#, Db .. B),
    or -1 for anything else. */
inline int pitchClassOf (std::string_view name)
{
    static constexpr std::pair<std::string_view, int> kNames[] = {
        { "C", 0 }, { "C#", 1 }, { "Db", 1 }, { "D", 2 }, { "D#", 3 }, { "Eb", 3 }, { "E", 4 },
        { "F", 5 }, { "F#", 6 }, { "Gb", 6 }, { "G", 7 }, { "G#", 8 }, { "Ab", 8 }, { "A", 9 },
        { "A#", 10 }, { "Bb", 10 }, { "B", 11 } };
    for (const auto& [n, pc] : kNames)
        if (n == name) return pc;
    return -1;
}

/** The eight MIDI notes of the scale on `tonicPc` (0 = C .. 11 = B), the tonic in A3..G#4. */
inline std::array<int, kNotes> scaleNotes (int tonicPc, bool minor)
{
    const int pc = ((tonicPc % 12) + 12) % 12;
    const int tonic = kLowestTonic + ((pc - kLowestTonic % 12) + 12) % 12;
    std::array<int, kNotes> out {};
    const auto& steps = minor ? kMinor : kMajor;
    for (int i = 0; i < kNotes; ++i) out[(size_t) i] = tonic + steps[(size_t) i];
    return out;
}

/** The first bar line of the grid `anchor + k * barSeconds` (k any whole number) at or after
    `position + lookahead`. */
inline double nextBarStart (double position, double anchor, double barSeconds, double lookahead)
{
    if (! (barSeconds > 0.0)) return position + lookahead;
    const double k = std::ceil ((position + lookahead - anchor) / barSeconds - 1.0e-9);
    return anchor + k * barSeconds;
}

/** The notes, one every `beatsPerNote` beats of `beatSeconds` from `start`. */
inline std::vector<Note> schedule (int tonicPc, bool minor, double start, double beatSeconds, int beatsPerNote)
{
    std::vector<Note> notes;
    if (! (beatSeconds > 0.0)) return notes;
    const double step = beatSeconds * (double) std::max (1, beatsPerNote);
    const auto pitches = scaleNotes (tonicPc, minor);
    for (int i = 0; i < kNotes; ++i)
        notes.push_back ({ pitches[(size_t) i], start + step * (double) i, step * kNoteFill });
    return notes;
}

/** When the last note has finished its release. */
inline double endOf (const std::vector<Note>& notes)
{
    double end = 0.0;
    for (const auto& n : notes) end = std::max (end, n.time + n.length + kReleaseSeconds);
    return end;
}

/** Where the playhead will be when the scale's grid is laid: a posted, not yet applied seek
    (set_transport play from stopped posts one) wins; else the playing context's position;
    else the transport's stored position. */
inline double basisPosition (bool hasPendingSeek, double pendingSeek, bool playing, bool hasContext,
                             double contextPosition, double transportPosition)
{
    if (hasPendingSeek) return pendingSeek;
    return playing && hasContext ? contextPosition : transportPosition;
}

/** Whether the device-time offset can be latched now. A play or a seek that Tracktion has
    posted but not applied (it applies them at the next audio block) would move the offset a
    block later, and a moved offset reads as a jump and stops the scale: wait instead. */
inline bool canLatch (bool playPending, bool seekPending) { return ! playPending && ! seekPending; }

inline double hzOf (int pitch) { return 440.0 * std::pow (2.0, ((double) pitch - 69.0) / 12.0); }

/** Adds the notes into an output block. Frame 0 of the block is `blockStart` on the notes'
    time line; every note comes out `latencySamples` late, the delay the Edit's own output has
    after plugin delay compensation, so the scale lines up with the beat as it is heard.
    A triangle wave: 10 ms attack, held, 60 ms release, peak kPeak. Sample-exact: a note's
    first non-zero sample is at round((time - blockStart) * sampleRate) + latencySamples. */
inline void render (float* const* out, int numChannels, int numFrames, double blockStart, double sampleRate,
                    int latencySamples, const std::vector<Note>& notes)
{
    if (out == nullptr || numChannels <= 0 || numFrames <= 0 || ! (sampleRate > 0.0)) return;
    const double attack = kAttackSeconds * sampleRate, release = kReleaseSeconds * sampleRate;
    for (const auto& n : notes)
    {
        const long long onset = (long long) std::llround ((n.time - blockStart) * sampleRate) + latencySamples;
        const double held = n.length * sampleRate;
        const long long end = onset + (long long) std::ceil (held + release);
        if (end <= 0 || onset >= numFrames) continue;
        const double cycle = sampleRate / hzOf (n.pitch);
        const int from = (int) std::max (0LL, onset), to = (int) std::min ((long long) numFrames, end);
        for (int i = from; i < to; ++i)
        {
            const double t = (double) ((long long) i - onset); // samples since the onset
            double env = 1.0;
            if (t < attack) env = (t + 1.0) / (attack + 1.0);
            if (t > held) env = std::max (0.0, 1.0 - (t - held) / release);
            const double ph = std::fmod (t / cycle, 1.0);
            const double tri = 4.0 * std::abs (ph - 0.5) - 1.0; // +1 at the onset, under the attack ramp
            const auto v = (float) (kPeak * env * tri);
            for (int c = 0; c < numChannels; ++c)
                if (out[c] != nullptr) out[c][i] += v;
        }
    }
}
} // namespace mosh::scalepreview
