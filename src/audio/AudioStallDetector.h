#pragma once

// The pure half of the audio-stall watchdog (src/audio/AudioStallWatchdog.h): the two
// detectors as state machines over an injected clock, the frame-pointer walk the stack
// capture uses, the report text, and the audio-stalls.jsonl entry / acknowledgement
// format. Header-only and juce_core only, so MoshTests covers all of it with no engine,
// no device and no threads.
//
// Why a watchdog at all (friends round 2, 2026-12-14): removing a third-party plugin from
// the master chain while playing left the playhead frozen and the speakers buzzing, while
// every transport command still answered ok. Nothing in Mosh noticed. These detectors are
// what notices next time, and the report is what says where the audio thread was.

#include <juce_core/juce_core.h>

#include <algorithm>
#include <cstdint>

namespace mosh::audiostall
{

enum class Kind { callbackStuck, playheadStuck };

inline const char* kindName (Kind kind)
{
    return kind == Kind::callbackStuck ? "callback_stuck" : "playhead_stuck";
}

/** What one detector step decided. `fired` starts an episode (write ONE report);
    `recovered` ends it (append a "recovered" line); `quiet` is everything else. */
enum class Step { quiet, fired, recovered };

/** callback_stuck: the device is running and the transport is playing, but the audio
    callback has not come back for longer than max(500 ms, 20 buffers).

    Polled from a low-priority thread every 50 ms with what the heartbeat last stored. The
    flat time is measured from the later of the last callback and the moment the detector
    became eligible, so a pause (system sleep, device reopen, offline export) or a transport
    start never counts the time before it. One report per episode: an episode ends only when
    the callback count moves again. */
class CallbackStuckDetector
{
public:
    struct Input
    {
        double nowMs = 0.0;
        std::uint64_t callbackCount = 0;
        double lastCallbackMs = 0.0;   // when the heartbeat last ran (same clock as nowMs)
        bool armed = false;            // between audioDeviceAboutToStart and audioDeviceStopped
        bool playing = false;          // the transport says it is playing
        bool paused = false;           // sleep / reopen / export / grace after any of them
        double bufferMs = 0.0;         // one device buffer, for the threshold
    };

    static double thresholdMs (double bufferMs)
    {
        return std::max (500.0, 20.0 * std::max (0.0, bufferMs));
    }

    Step update (const Input& in)
    {
        if (episode)
        {
            if (in.callbackCount != countAtFire)
            {
                episode = false;
                eligible = false;
                return Step::recovered;
            }
            return Step::quiet;
        }

        const bool canFire = in.armed && in.playing && ! in.paused;
        if (! canFire)
        {
            eligible = false;
            return Step::quiet;
        }
        if (! eligible)
        {
            eligible = true;
            eligibleSinceMs = in.nowMs;
        }

        const double since = std::max (in.lastCallbackMs, eligibleSinceMs);
        flat = in.nowMs - since;
        if (flat > thresholdMs (in.bufferMs))
        {
            episode = true;
            countAtFire = in.callbackCount;
            return Step::fired;
        }
        return Step::quiet;
    }

    bool inEpisode() const { return episode; }
    /** How long the callback had been flat at the last update (ms). */
    double flatMs() const { return flat; }

private:
    bool episode = false;
    bool eligible = false;
    double eligibleSinceMs = 0.0;
    double flat = 0.0;
    std::uint64_t countAtFire = 0;
};

/** playhead_stuck: the transport plays and the callback keeps running, yet the playback
    position has not moved for 1.5 s (the same block re-rendered: the buzz). Driven by a
    message-thread timer every 250 ms. A tick where the callback did NOT advance belongs to
    callback_stuck, so it restarts the window rather than counting toward this one. */
class PlayheadStuckDetector
{
public:
    static constexpr double kWindowMs = 1500.0;

    struct Input
    {
        double nowMs = 0.0;
        bool playing = false;
        bool paused = false;
        bool callbacksAdvancing = false;   // the callback count moved since the last tick
        double positionSeconds = 0.0;
    };

    Step update (const Input& in)
    {
        const bool moved = ! havePosition || std::abs (in.positionSeconds - lastPosition) > 1.0e-9;
        lastPosition = in.positionSeconds;
        havePosition = true;

        if (episode)
        {
            if (moved || ! in.playing)
            {
                episode = false;
                sinceMs = in.nowMs;
                return Step::recovered;
            }
            return Step::quiet;
        }

        if (! in.playing || in.paused || ! in.callbacksAdvancing || moved)
        {
            sinceMs = in.nowMs;
            return Step::quiet;
        }

        if (in.nowMs - sinceMs >= kWindowMs)
        {
            episode = true;
            return Step::fired;
        }
        return Step::quiet;
    }

    bool inEpisode() const { return episode; }
    double stuckForMs (double nowMs) const { return nowMs - sinceMs; }

private:
    bool episode = false;
    bool havePosition = false;
    double lastPosition = 0.0;
    double sinceMs = 0.0;
};

/** Walk a frame-pointer chain (arm64 / x86-64 AAPCS: [fp] = caller's fp, [fp + 8] = return
    address) into `out`, reading memory ONLY inside [stackLow, stackHigh). Every frame must
    be 8-byte aligned and strictly above the one before, so a corrupt or cyclic chain ends
    the walk instead of faulting or looping. No allocation, no locks, no formatting: it runs
    while the walked thread is suspended. Return addresses are stripped of pointer
    authentication bits. Returns how many PCs were written. */
inline int walkFramePointers (std::uint64_t fp, std::uint64_t stackLow, std::uint64_t stackHigh,
                              std::uint64_t* out, int capacity)
{
    constexpr std::uint64_t kAddressMask = 0x00007fffffffffffULL;
    int count = 0;
    std::uint64_t previous = 0;
    while (count < capacity)
    {
        if (fp == 0 || (fp & 7u) != 0) break;
        if (fp < stackLow || stackHigh < 16 || fp > stackHigh - 16) break;
        if (previous != 0 && fp <= previous) break;
        const auto* frame = reinterpret_cast<const std::uint64_t*> (static_cast<std::uintptr_t> (fp));
        const std::uint64_t next = frame[0];
        const std::uint64_t ret = frame[1] & kAddressMask;
        if (ret == 0) break;
        out[count++] = ret;
        previous = fp;
        fp = next;
    }
    return count;
}

/** Keep only a command's leading identifier token (letters, digits, '_' and '.'): a report
    names the commands that ran, never their arguments. */
inline juce::String commandNameOnly (const juce::String& raw)
{
    juce::String out;
    for (auto c : raw.trim())
    {
        if (juce::CharacterFunctions::isLetterOrDigit (c) || c == '_' || c == '.')
            out << juce::String::charToString (c);
        else
            break;
        if (out.length() >= 63) break;
    }
    return out;
}

struct ThreadStack
{
    juce::String name;          // pthread name, or "thread <port>"
    bool isAudioThread = false; // the IO thread the heartbeat last ran on
    juce::StringArray frames;   // symbolised after the thread was resumed
};

struct Report
{
    Kind kind = Kind::callbackStuck;
    juce::String atUtc;                 // ISO-8601
    double sinceMs = 0.0;               // ms since the last callback / since the position last moved
    juce::String deviceName;
    double sampleRate = 0.0;
    int bufferSize = 0;
    std::uint64_t callbackCount = 0;
    double positionSeconds = -1.0;
    juce::StringArray commands;         // the last commands, oldest first (names only)
    juce::StringArray pluginChains;     // "Master: A, B" / "Track 1: C" (cached by the message thread)
    juce::Array<ThreadStack> threads;
};

inline juce::String formatReport (const Report& r)
{
    juce::String s;
    s << "Mosh audio stall report\n"
      << "kind: " << kindName (r.kind) << "\n"
      << "at: " << r.atUtc << "\n"
      << (r.kind == Kind::callbackStuck ? "ms since the last audio callback: "
                                         : "ms the playhead has not moved: ")
      << juce::String (r.sinceMs, 0) << "\n"
      << "device: " << (r.deviceName.isEmpty() ? juce::String ("(none)") : r.deviceName)
      << ", " << juce::String (r.sampleRate, 0) << " Hz, " << r.bufferSize << " samples\n"
      << "callbacks so far: " << juce::String ((juce::int64) r.callbackCount) << "\n";
    if (r.positionSeconds >= 0.0)
        s << "playhead: " << juce::String (r.positionSeconds, 3) << " s\n";

    s << "\nlast commands (names only, oldest first):\n";
    int named = 0;
    for (const auto& c : r.commands)
    {
        const auto name = commandNameOnly (c);
        if (name.isNotEmpty()) { s << "  " << name << "\n"; ++named; }
    }
    if (named == 0) s << "  (none)\n";

    s << "\nplugin chains:\n";
    if (r.pluginChains.isEmpty()) s << "  (none)\n";
    for (const auto& chain : r.pluginChains)
        s << "  " << chain << "\n";

    s << "\nthreads (" << r.threads.size() << "):\n";
    for (const auto& t : r.threads)
    {
        s << "\n" << (t.isAudioThread ? "[audio IO thread] " : "") << t.name << "\n";
        if (t.frames.isEmpty()) s << "  (no frames)\n";
        int i = 0;
        for (const auto& f : t.frames)
            s << "  " << juce::String (i++).paddedLeft (' ', 2) << "  " << f << "\n";
    }
    return s;
}

/** The suspects a stall report names: every third-party plugin in the cached chains. The
    chain lines read "<where>: name, name"; built-ins are listed too, so the caller passes
    only the third-party names it wants surfaced. */
inline juce::var entryToVar (const juce::String& id, const juce::String& atUtc, Kind kind,
                             const juce::String& reportPath, double sinceMs,
                             const juce::StringArray& suspects)
{
    auto* o = new juce::DynamicObject();
    o->setProperty ("type", "stall");
    o->setProperty ("id", id);
    o->setProperty ("at", atUtc);
    o->setProperty ("kind", kindName (kind));
    o->setProperty ("reportPath", reportPath);
    o->setProperty ("sinceMs", juce::roundToInt (sinceMs));
    juce::Array<juce::var> list;
    for (const auto& s : suspects) list.add (s);
    o->setProperty ("suspects", list);
    return juce::var (o);
}

inline juce::String entryLine (const juce::var& entry)
{
    return juce::JSON::toString (entry, true) + "\n";
}

inline juce::String ackLine (const juce::String& id)
{
    auto* o = new juce::DynamicObject();
    o->setProperty ("type", "ack");
    o->setProperty ("id", id);
    return juce::JSON::toString (juce::var (o), true) + "\n";
}

inline juce::String recoveredLine (const juce::String& id, double afterMs)
{
    auto* o = new juce::DynamicObject();
    o->setProperty ("type", "recovered");
    o->setProperty ("id", id);
    o->setProperty ("afterMs", juce::roundToInt (afterMs));
    return juce::JSON::toString (juce::var (o), true) + "\n";
}

/** The newest stall entry in an audio-stalls.jsonl text that no ack line names, as the
    snapshot's session.lastAudioStall {id, at, kind, reportPath, sinceMs, suspects[],
    recovered}; void when there is none. `recovered` is true when a "recovered" line names
    it (the callback or the playhead moved again). Lines that do not parse, or lack an id,
    are skipped. */
inline juce::var latestPending (const juce::String& jsonlText)
{
    juce::StringArray acked, recovered;
    juce::var newest;
    for (const auto& line : juce::StringArray::fromLines (jsonlText))
    {
        if (line.trim().isEmpty()) continue;
        const auto v = juce::JSON::parse (line);
        if (! v.isObject()) continue;
        const auto type = v.getProperty ("type", {}).toString();
        const auto id = v.getProperty ("id", {}).toString();
        if (id.isEmpty()) continue;
        if (type == "ack") acked.addIfNotAlreadyThere (id);
        else if (type == "recovered") recovered.addIfNotAlreadyThere (id);
        else if (type == "stall") newest = v;
    }
    if (newest.isVoid() || acked.contains (newest.getProperty ("id", {}).toString()))
        return {};
    auto* o = new juce::DynamicObject();
    for (const auto* key : { "id", "at", "kind", "reportPath", "sinceMs", "suspects" })
        o->setProperty (key, newest.getProperty (key, {}));
    o->setProperty ("recovered", recovered.contains (newest.getProperty ("id", {}).toString()));
    return juce::var (o);
}

} // namespace mosh::audiostall
