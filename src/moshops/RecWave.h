#pragma once

#include <algorithm>
#include <cmath>
#include <string>

// The "rec_wave" rail's bookkeeping (MoshOps.RecWave.cpp), as pure functions so
// tests/test_recording_landing.cpp can pin it without an engine.
//
// The rail sends the waveform of a take WHILE it is being recorded: fixed-width bins of
// (min, max), each sent exactly once, in order. One cursor per recording lane remembers
// which take it is following and the next bin it owes the UI.
namespace mosh::recording
{
/** Seconds of audio one rec_wave bin covers. 40 ms is a little over one 30 Hz tick, so a
    tick usually carries one bin; the UI draws them one column each at most. */
inline constexpr double kRecWaveSecPerBin = 0.04;

/** The most bins one tick may carry (10 s of audio). A stalled message thread catches up
    over a few ticks instead of in one oversized event. */
inline constexpr int kRecWaveMaxBinsPerTick = 250;

/** Where the rail is in one lane's take. */
struct RecWaveCursor
{
    std::string file;       // the recording file this cursor follows
    int         key = 0;    // changes whenever the lane starts a new take
    int         nextBin = 0;
    bool        announced = false;   // has the UI been told this take exists?
};

/** What one tick sends for one lane. */
struct RecWaveStep
{
    bool send = false;   // false: nothing new, say nothing
    int  from = 0;       // index of the first bin sent
    int  count = 0;      // how many bins (0 on the announcing tick of a silent start)
};

/** Point the cursor at the take being recorded now. A different file is a new take; so is
    the same path with less audio than the cursor already sent (a discarded take whose file
    name was reused). `nextKey` is the caller's counter: a new take draws a fresh key from
    it, so a key is never reused in one run, even across lanes. */
inline void followRecWaveTake (RecWaveCursor& cursor, const std::string& file, double recordedSec, int& nextKey)
{
    const bool sameTake = cursor.key != 0 && cursor.file == file
                          && recordedSec + 1.0e-9 >= cursor.nextBin * kRecWaveSecPerBin;
    if (sameTake)
        return;
    cursor = {};
    cursor.file = file;
    cursor.key = ++nextKey;
}

/** The bins to send this tick, and the cursor advanced past them. Only COMPLETE bins are
    sent (the audio behind a bin is all there), so a bin never changes after it is sent.
    The first tick of a take always sends, bins or not, so the UI learns the take's key and
    start before the first 40 ms exists. */
inline RecWaveStep stepRecWave (RecWaveCursor& cursor, double recordedSec)
{
    const int complete = recordedSec > 0.0 ? (int) std::floor (recordedSec / kRecWaveSecPerBin + 1.0e-9) : 0;
    RecWaveStep step;
    step.from = cursor.nextBin;
    step.count = std::clamp (complete - cursor.nextBin, 0, kRecWaveMaxBinsPerTick);
    step.send = step.count > 0 || ! cursor.announced;
    cursor.nextBin += step.count;
    cursor.announced = true;
    return step;
}
} // namespace mosh::recording
