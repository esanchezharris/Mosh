// The audio-stall watchdog's pure half (src/audio/AudioStallDetector.h): the two detectors
// against an injected clock, the frame-pointer walk on a synthetic stack, the report's
// redaction, and the pending-stall reader behind snapshot.session.lastAudioStall. The
// live half (a blocked real callback) is --master-plugin-remove-smoke's watchdog-block case.
#include <catch2/catch_test_macros.hpp>

#include "audio/AudioStallDetector.h"

#include <cstdint>
#include <vector>

using namespace mosh::audiostall;

namespace
{
CallbackStuckDetector::Input live (double now, std::uint64_t count, double last, double bufferMs = 5.33)
{
    CallbackStuckDetector::Input in;
    in.nowMs = now;
    in.callbackCount = count;
    in.lastCallbackMs = last;
    in.armed = true;
    in.playing = true;
    in.bufferMs = bufferMs;
    return in;
}
}

TEST_CASE ("callback_stuck fires once after the threshold and recovers when the count moves", "[audiostall]")
{
    CallbackStuckDetector d;
    REQUIRE (CallbackStuckDetector::thresholdMs (5.33) == 500.0);
    REQUIRE (CallbackStuckDetector::thresholdMs (42.67) > 850.0);   // 2048 @ 48k: 20 buffers

    // Callbacks flowing: quiet.
    double now = 1000.0;
    std::uint64_t count = 100;
    for (int i = 0; i < 20; ++i, now += 50.0, count += 10)
        REQUIRE (d.update (live (now, count, now - 3.0)) == Step::quiet);

    // The callback stops at `last`.
    const double last = now - 3.0;
    Step s = Step::quiet;
    int fired = 0;
    for (; now < last + 2000.0; now += 50.0)
    {
        s = d.update (live (now, count, last));
        if (s == Step::fired) { ++fired; REQUIRE (now - last > 500.0); REQUIRE (now - last <= 560.0); }
    }
    REQUIRE (fired == 1);                         // one report per episode, not one per poll
    REQUIRE (d.inEpisode());
    REQUIRE (d.update (live (now, count + 1, now)) == Step::recovered);
    REQUIRE_FALSE (d.inEpisode());
}

TEST_CASE ("callback_stuck never fires while stopped, disarmed or paused, nor counts time before them", "[audiostall]")
{
    CallbackStuckDetector d;
    auto in = live (0.0, 5, 0.0);

    for (double t = 0.0; t < 3000.0; t += 50.0)
    {
        in.nowMs = t;
        in.playing = false;
        REQUIRE (d.update (in) == Step::quiet);
    }
    in.playing = true;
    in.armed = false;
    for (double t = 3000.0; t < 6000.0; t += 50.0) { in.nowMs = t; REQUIRE (d.update (in) == Step::quiet); }
    in.armed = true;
    in.paused = true;   // sleep, a device reopen, an export
    for (double t = 6000.0; t < 9000.0; t += 50.0) { in.nowMs = t; REQUIRE (d.update (in) == Step::quiet); }

    // Eligible again at 9000 with the last callback long ago: the flat time starts at 9000,
    // not at the stale callback, so nothing fires until 9000 + 500.
    in.paused = false;
    in.nowMs = 9000.0;
    REQUIRE (d.update (in) == Step::quiet);
    in.nowMs = 9450.0;
    REQUIRE (d.update (in) == Step::quiet);
    in.nowMs = 9550.0;
    REQUIRE (d.update (in) == Step::fired);
}

TEST_CASE ("playhead_stuck: callbacks run, position frozen for 1.5 s", "[audiostall]")
{
    PlayheadStuckDetector d;
    PlayheadStuckDetector::Input in;
    in.playing = true;
    in.callbacksAdvancing = true;

    // Moving: quiet.
    for (int i = 0; i < 10; ++i)
    {
        in.nowMs = i * 250.0;
        in.positionSeconds = i * 0.25;
        REQUIRE (d.update (in) == Step::quiet);
    }
    // Frozen from 2250 ms on.
    int fired = 0;
    double firedAt = 0.0;
    for (double t = 2500.0; t <= 6000.0; t += 250.0)
    {
        in.nowMs = t;
        if (d.update (in) == Step::fired) { ++fired; firedAt = t; }
    }
    // The window is 1.5 s by design (a literal here, so a changed constant is seen).
    REQUIRE (fired == 1);
    REQUIRE (firedAt - 2250.0 >= 1500.0);
    REQUIRE (firedAt - 2250.0 < 1500.0 + 260.0);

    in.nowMs = 6250.0;
    in.positionSeconds += 0.25;
    REQUIRE (d.update (in) == Step::recovered);
}

TEST_CASE ("playhead_stuck leaves a stopped transport, a pause and a stuck callback alone", "[audiostall]")
{
    PlayheadStuckDetector d;
    PlayheadStuckDetector::Input in;
    in.positionSeconds = 3.0;

    in.playing = false;
    in.callbacksAdvancing = true;
    for (double t = 0.0; t < 4000.0; t += 250.0) { in.nowMs = t; REQUIRE (d.update (in) == Step::quiet); }

    in.playing = true;
    in.paused = true;
    for (double t = 4000.0; t < 8000.0; t += 250.0) { in.nowMs = t; REQUIRE (d.update (in) == Step::quiet); }

    in.paused = false;
    in.callbacksAdvancing = false;   // that is callback_stuck's episode, not this one
    for (double t = 8000.0; t < 12000.0; t += 250.0) { in.nowMs = t; REQUIRE (d.update (in) == Step::quiet); }
}

TEST_CASE ("the frame-pointer walk follows a chain and stops at a bad one", "[audiostall]")
{
    // A synthetic stack: frame k at words[2k] = next fp, words[2k + 1] = return address.
    std::vector<std::uint64_t> words (64, 0);
    const auto base = reinterpret_cast<std::uint64_t> (words.data());
    const auto lo = base;
    const auto hi = base + words.size() * sizeof (std::uint64_t);
    for (int k = 0; k < 5; ++k)
    {
        words[(size_t) (2 * k)] = base + (std::uint64_t) (2 * (k + 1)) * 8;
        words[(size_t) (2 * k + 1)] = 0x1000 + (std::uint64_t) k;
    }
    words[10] = 0;   // the chain ends
    words[11] = 0x1005;

    std::uint64_t out[16] = {};
    const int n = walkFramePointers (base, lo, hi, out, 16);
    REQUIRE (n == 6);
    for (int k = 0; k < 6; ++k)
        REQUIRE (out[k] == 0x1000 + (std::uint64_t) k);

    // Pointer-authentication bits are stripped.
    words[1] = 0xABCD000000001000ull;
    REQUIRE (walkFramePointers (base, lo, hi, out, 16) == 6);
    REQUIRE (out[0] == 0x1000);
    words[1] = 0x1000;

    // A cycle (a frame pointing back down) ends the walk instead of looping.
    words[4] = base;
    REQUIRE (walkFramePointers (base, lo, hi, out, 16) == 3);

    // A misaligned or out-of-range fp is never read.
    REQUIRE (walkFramePointers (base + 4, lo, hi, out, 16) == 0);
    REQUIRE (walkFramePointers (hi, lo, hi, out, 16) == 0);
    REQUIRE (walkFramePointers (base, lo, hi, out, 2) == 2);   // capacity
}

TEST_CASE ("a stall report names commands only and says which thread was the audio thread", "[audiostall]")
{
    Report r;
    r.kind = Kind::callbackStuck;
    r.atUtc = "2026-12-14T12:00:00.000Z";
    r.sinceMs = 1840.0;
    r.deviceName = "BlackHole 2ch";
    r.sampleRate = 48000.0;
    r.bufferSize = 256;
    r.callbackCount = 1234;
    r.commands = { "remove_master_plugin {\"index\":0}", "rename_project /Users/someone/Song.mosh", "  " };
    r.pluginChains = { "Master: The God Particle" };
    ThreadStack audio;
    audio.name = "com.apple.audio.IOThread.client";
    audio.isAudioThread = true;
    audio.frames = { "GodParticle processBlock" };
    r.threads.add (audio);

    const auto text = formatReport (r);
    REQUIRE (text.contains ("kind: callback_stuck"));
    REQUIRE (text.contains ("ms since the last audio callback: 1840"));
    REQUIRE (text.contains ("  remove_master_plugin\n"));
    REQUIRE (text.contains ("  rename_project\n"));
    REQUIRE_FALSE (text.contains ("index"));          // no arguments
    REQUIRE_FALSE (text.contains ("/Users/someone")); // no paths
    REQUIRE (text.contains ("[audio IO thread] com.apple.audio.IOThread.client"));
    REQUIRE (text.contains ("Master: The God Particle"));
}

TEST_CASE ("the pending stall is the newest one nobody acknowledged", "[audiostall]")
{
    REQUIRE (latestPending ({}).isVoid());
    REQUIRE (latestPending ("not json\n{\"type\":\"stall\"}\n[1]\n").isVoid());

    const auto a = entryToVar ("a", "2026-12-13T09:00:00.000Z", Kind::playheadStuck, "/l/a.txt", 1500.0, {});
    const auto b = entryToVar ("b", "2026-12-14T12:00:00.000Z", Kind::callbackStuck, "/l/b.txt", 1840.0,
                               juce::StringArray { "The God Particle" });

    auto pending = latestPending (entryLine (a) + recoveredLine ("a", 200.0) + "junk\n" + entryLine (b));
    REQUIRE (pending.getProperty ("id", {}).toString() == "b");
    REQUIRE (pending.getProperty ("kind", {}).toString() == "callback_stuck");
    REQUIRE (pending.getProperty ("reportPath", {}).toString() == "/l/b.txt");
    REQUIRE ((int) pending.getProperty ("sinceMs", 0) == 1840);
    REQUIRE (pending.getProperty ("suspects", {})[0].toString() == "The God Particle");
    // Only "a" recovered: "b" is still stuck as far as the file knows.
    REQUIRE (pending.getProperty ("recovered", {}).isBool());
    REQUIRE_FALSE ((bool) pending.getProperty ("recovered", true));
    // A recovered line for the newest one: still pending (nobody dismissed it), but recovered.
    const auto recoveredB = latestPending (entryLine (a) + entryLine (b) + recoveredLine ("b", 600.0));
    REQUIRE (recoveredB.getProperty ("id", {}).toString() == "b");
    REQUIRE ((bool) recoveredB.getProperty ("recovered", false));

    // The newest one acknowledged: nothing pending, even though an older one was not.
    REQUIRE (latestPending (entryLine (a) + entryLine (b) + ackLine ("b")).isVoid());
    // A newer stall after an ack is pending again.
    const auto c = entryToVar ("c", "2026-12-14T13:00:00.000Z", Kind::playheadStuck, "/l/c.txt", 1500.0, {});
    REQUIRE (latestPending (entryLine (b) + ackLine ("b") + entryLine (c)).getProperty ("id", {}).toString() == "c");
}
