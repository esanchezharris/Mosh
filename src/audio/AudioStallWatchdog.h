#pragma once

// The audio-stall watchdog (friends round 2, 2026-12-14). Two detectors watch a live
// device and write one report per stall episode:
//
//   callback_stuck  the audio callback has not come back for max(500 ms, 20 buffers) while
//                   the transport plays. A passive heartbeat callback, added to JUCE's
//                   AudioDeviceManager after Tracktion's, runs in the same IOProc, so a
//                   render that never returns stops it. A low-priority thread polls it
//                   every 50 ms.
//   playhead_stuck  the callback runs but the playback position has not moved for 1.5 s.
//                   A message-thread timer, every 250 ms.
//
// The report (logs dir: ~/Library/Mosh/logs for the owner's session; a harness's session
// dir or MOSH_LOGS_DIR otherwise) carries the device, the last command names, the plugin
// chains (cached by the message thread every second, so a blocked message thread does not
// matter), and a stack for every thread, captured by suspending one thread at a time into
// fixed arrays and symbolised only after it is resumed. One JSON line per episode goes to
// audio-stalls.jsonl beside it; the next launch reads it into snapshot.session.lastAudioStall.
//
// It never tries to recover: freeing the playback context with a callback stuck would
// deadlock on the locks the callback holds. It reports, and the UI says to restart Mosh.
//
// The pure state machines, the frame walk and the report text are in AudioStallDetector.h.

#include "AudioStallDetector.h"

#include <juce_audio_devices/juce_audio_devices.h>
#include <juce_events/juce_events.h>

#include <atomic>
#include <functional>
#include <memory>
#include <mutex>

namespace mosh
{

class AudioStallWatchdog final : private juce::Timer,
                                 private juce::AsyncUpdater
{
public:
    /** Everything the watchdog reads from the session, all called on the message thread. */
    struct Hooks
    {
        std::function<bool()> isPlaying;
        std::function<double()> positionSeconds;          // the playback context's position, -1 when none
        std::function<juce::StringArray()> pluginChains;  // "Master: A, B" lines
        std::function<juce::StringArray()> suspects;      // third-party plugin names in the Edit
    };

    AudioStallWatchdog (juce::AudioDeviceManager&, juce::File logsDirectory, Hooks);
    ~AudioStallWatchdog() override;

    /** Message thread. `type` is "audio_stall" (payload {id, kind, reportPath, sinceMs}) when
        a report is written, and "audio_stall_recovered" (payload {id}) when that episode's
        callback or playhead moves again. */
    void setStallListener (std::function<void (const juce::String& type, const juce::var& payload)> listener);

    /** Append one line to audio-stalls.jsonl under the lock the poller writes it with
        (dismiss_audio_stall's ack: a JUCE append is open, seek to the end, write, so two
        unlocked appends can land on the same offset). False if the write failed. */
    bool appendJsonlLine (const juce::String& line);

    /** Hold the detectors off (offline export, a device reopen Mosh starts itself). Every
        pause ends with a 2 s grace so the first callbacks after it are not counted. */
    void pause();
    void resume();

    struct ScopedPause
    {
        explicit ScopedPause (AudioStallWatchdog* w) : watchdog (w) { if (watchdog != nullptr) watchdog->pause(); }
        ~ScopedPause() { if (watchdog != nullptr) watchdog->resume(); }
        ScopedPause (ScopedPause&& other) noexcept : watchdog (other.watchdog) { other.watchdog = nullptr; }
        ScopedPause (const ScopedPause&) = delete;
        ScopedPause& operator= (const ScopedPause&) = delete;
        AudioStallWatchdog* watchdog;
    };

    juce::File logsDirectory() const { return logsDir; }
    static juce::File jsonlFile (const juce::File& logsDirectory)
    {
        return logsDirectory.getChildFile ("audio-stalls.jsonl");
    }

    /** Readouts for the harness and the selftest. */
    std::uint64_t callbackCount() const { return heartbeat.count.load (std::memory_order_relaxed); }
    int reportsWritten() const { return reports.load(); }
    juce::File lastReportFile() const;
    bool inCallbackEpisode() const { return callbackEpisode.load(); }

private:
    struct Heartbeat final : juce::AudioIODeviceCallback
    {
        void audioDeviceAboutToStart (juce::AudioIODevice*) override;
        void audioDeviceStopped() override;
        void audioDeviceIOCallbackWithContext (const float* const*, int,
                                               float* const* outputs, int numOutputChannels,
                                               int numSamples,
                                               const juce::AudioIODeviceCallbackContext&) override;

        std::atomic<std::uint64_t> count { 0 };
        std::atomic<double> lastMs { 0.0 };
        std::atomic<bool> armed { false };
        std::atomic<double> armedAtMs { 0.0 };
        std::atomic<std::uint32_t> ioThreadPort { 0 };
        std::atomic<double> sampleRate { 0.0 };
        std::atomic<int> bufferSize { 0 };
        juce::SpinLock nameLock;
        juce::String deviceName;
    };

    struct Poller;

    void timerCallback() override;
    void handleAsyncUpdate() override;
    bool isPaused (double nowMs) const;
    void pollOnce (audiostall::CallbackStuckDetector&);   // the poller thread's own detector
    void postEvent (const juce::String& type, const juce::var& payload);   // any thread -> message thread
    void writeReport (audiostall::Kind, double sinceMs, double positionSeconds);
    void refreshCaches();

    juce::AudioDeviceManager& deviceManager;
    const juce::File logsDir;
    Hooks hooks;
    std::function<void (const juce::String&, const juce::var&)> stallListener;

    Heartbeat heartbeat;
    std::unique_ptr<Poller> poller;

    // Written by the message thread, read by the poller.
    std::atomic<bool> playing { false };
    std::atomic<int> pauseDepth { 0 };
    std::atomic<double> graceUntilMs { 0.0 };
    std::atomic<double> lastPositionSeconds { -1.0 };

    // The playhead detector (message thread) hands its episode to the poller to write.
    std::atomic<bool> playheadFirePending { false };
    std::atomic<double> playheadSinceMs { 0.0 };
    std::atomic<bool> playheadRecoveredPending { false };

    juce::SpinLock cacheLock;
    juce::StringArray cachedChains, cachedSuspects;

    std::atomic<int> reports { 0 };
    std::atomic<bool> callbackEpisode { false };
    mutable std::mutex fileLock;          // reports and the jsonl (poller + message thread)
    juce::File lastReport;
    juce::String callbackEpisodeId, playheadEpisodeId;

    std::mutex eventLock;                 // poller -> message thread
    juce::Array<std::pair<juce::String, juce::var>> pendingEvents;

    audiostall::PlayheadStuckDetector playheadDetector;   // message thread only
    std::uint64_t lastTimerCallbackCount = 0;
    int timerTicks = 0;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (AudioStallWatchdog)
};

namespace stackcapture
{
/** Capture every thread of this process except the caller: suspend one thread, read its
    registers, walk its frame pointers into a fixed array, resume it; symbolise only after
    all are resumed. `audioThreadPort` marks the IO thread. macOS only; elsewhere returns
    an empty list. */
juce::Array<audiostall::ThreadStack> captureAllThreads (std::uint32_t audioThreadPort);
}

} // namespace mosh
