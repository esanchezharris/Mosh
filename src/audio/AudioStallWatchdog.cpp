#include "AudioStallWatchdog.h"

#include "telemetry/Breadcrumbs.h"

#if JUCE_MAC
 #include <dlfcn.h>
 #include <mach/mach.h>
 #include <mach/mach_time.h>
 #include <mach/thread_act.h>
 #include <pthread.h>
#endif

#include <array>
#include <vector>

namespace mosh
{
namespace
{
double nowMs() { return juce::Time::getMillisecondCounterHiRes(); }

constexpr double kPauseGraceMs = 2000.0;
constexpr double kArmGraceMs = 1000.0;
constexpr double kSleepGraceMs = 5000.0;

#if JUCE_MAC
/** ms the system has spent asleep since boot: mach_continuous_time keeps counting through
    sleep, mach_absolute_time does not. A jump between two polls means the Mac slept. */
double sleptMs()
{
    static const double nsPerTick = []
    {
        mach_timebase_info_data_t info {};
        mach_timebase_info (&info);
        return info.denom != 0 ? (double) info.numer / (double) info.denom : 1.0;
    }();
    const auto gap = mach_continuous_time() - mach_absolute_time();
    return (double) gap * nsPerTick / 1.0e6;
}
#else
double sleptMs() { return 0.0; }
#endif
}

// ── the heartbeat (audio thread) ────────────────────────────────────────────────────

void AudioStallWatchdog::Heartbeat::audioDeviceAboutToStart (juce::AudioIODevice* device)
{
    if (device != nullptr)
    {
        sampleRate.store (device->getCurrentSampleRate());
        bufferSize.store (device->getCurrentBufferSizeSamples());
        const juce::SpinLock::ScopedLockType lock (nameLock);
        deviceName = device->getName();
    }
    armedAtMs.store (nowMs());
    armed.store (true);
}

void AudioStallWatchdog::Heartbeat::audioDeviceStopped()
{
    armed.store (false);
}

void AudioStallWatchdog::Heartbeat::audioDeviceIOCallbackWithContext (const float* const*, int,
                                                                     float* const* outputs, int numOutputChannels,
                                                                     int numSamples,
                                                                     const juce::AudioIODeviceCallbackContext&)
{
    lastMs.store (nowMs(), std::memory_order_relaxed);
    count.fetch_add (1, std::memory_order_release);
   #if JUCE_MAC
    ioThreadPort.store ((std::uint32_t) pthread_mach_thread_np (pthread_self()), std::memory_order_relaxed);
   #endif
    // A passive callback must contribute silence: AudioDeviceManager mixes every callback
    // after the first through a reused buffer, so leaving it untouched re-adds stale audio.
    for (int channel = 0; channel < numOutputChannels; ++channel)
        if (outputs[channel] != nullptr)
            juce::FloatVectorOperations::clear (outputs[channel], numSamples);
}

// ── the poller (its own low-priority thread) ────────────────────────────────────────

struct AudioStallWatchdog::Poller final : juce::Thread
{
    explicit Poller (AudioStallWatchdog& o) : juce::Thread ("Mosh audio stall watchdog"), owner (o) {}
    ~Poller() override { stopThread (2000); }

    void run() override
    {
        lastSlept = sleptMs();
        while (! threadShouldExit())
        {
            const double slept = sleptMs();
            if (slept - lastSlept > 500.0)
                owner.graceUntilMs.store (nowMs() + kSleepGraceMs);   // the Mac just woke
            lastSlept = slept;
            owner.pollOnce (detector);   // never through owner.poller, which the destructor resets
            wait (50);
        }
    }

    AudioStallWatchdog& owner;
    audiostall::CallbackStuckDetector detector;
    double lastSlept = 0.0;
};

AudioStallWatchdog::AudioStallWatchdog (juce::AudioDeviceManager& dm, juce::File logsDirectory, Hooks h)
    : deviceManager (dm), logsDir (std::move (logsDirectory)), hooks (std::move (h))
{
    deviceManager.addAudioCallback (&heartbeat);
    refreshCaches();
    poller = std::make_unique<Poller> (*this);
    poller->startThread (juce::Thread::Priority::low);
    startTimer (250);
}

AudioStallWatchdog::~AudioStallWatchdog()
{
    stopTimer();
    cancelPendingUpdate();
    if (poller != nullptr)
        poller->stopThread (2000);   // stop it before the pointer it was started from is released
    poller.reset();
    deviceManager.removeAudioCallback (&heartbeat);
}

void AudioStallWatchdog::setStallListener (std::function<void (const juce::String&, const juce::var&)> listener)
{
    stallListener = std::move (listener);
}

bool AudioStallWatchdog::appendJsonlLine (const juce::String& line)
{
    const std::lock_guard<std::mutex> lock (fileLock);
    logsDir.createDirectory();
    return jsonlFile (logsDir).appendText (line);
}

void AudioStallWatchdog::postEvent (const juce::String& type, const juce::var& payload)
{
    {
        const std::lock_guard<std::mutex> lock (eventLock);
        pendingEvents.add ({ type, payload });
    }
    triggerAsyncUpdate();
}

void AudioStallWatchdog::pause()
{
    ++pauseDepth;
}

void AudioStallWatchdog::resume()
{
    graceUntilMs.store (nowMs() + kPauseGraceMs);
    if (pauseDepth.load() > 0) --pauseDepth;
}

bool AudioStallWatchdog::isPaused (double now) const
{
    return pauseDepth.load() > 0
        || now < graceUntilMs.load()
        || now < heartbeat.armedAtMs.load() + kArmGraceMs;
}

juce::File AudioStallWatchdog::lastReportFile() const
{
    const std::lock_guard<std::mutex> lock (fileLock);
    return lastReport;
}

void AudioStallWatchdog::pollOnce (audiostall::CallbackStuckDetector& detector)
{
    const double now = nowMs();
    const double bufferMs = heartbeat.sampleRate.load() > 0.0
        ? 1000.0 * heartbeat.bufferSize.load() / heartbeat.sampleRate.load() : 0.0;

    audiostall::CallbackStuckDetector::Input in;
    in.nowMs = now;
    in.callbackCount = heartbeat.count.load (std::memory_order_acquire);
    in.lastCallbackMs = heartbeat.lastMs.load (std::memory_order_relaxed);
    in.armed = heartbeat.armed.load();
    in.playing = playing.load();
    in.paused = isPaused (now);
    in.bufferMs = bufferMs;

    // An episode that ends says so: a "recovered" line (session.lastAudioStall.recovered)
    // and an audio_stall_recovered event, so the notice stops asking for a restart.
    auto recoveredEpisode = [this] (juce::String& episodeId, double afterMs)
    {
        juce::String id;
        {
            const std::lock_guard<std::mutex> lock (fileLock);
            if (episodeId.isNotEmpty())
                jsonlFile (logsDir).appendText (audiostall::recoveredLine (episodeId, afterMs));
            id = episodeId;
            episodeId.clear();
        }
        if (id.isNotEmpty())
        {
            auto* payload = new juce::DynamicObject();
            payload->setProperty ("id", id);
            postEvent ("audio_stall_recovered", juce::var (payload));
        }
    };

    const auto step = detector.update (in);
    if (step == audiostall::Step::fired)
    {
        callbackEpisode.store (true);
        writeReport (audiostall::Kind::callbackStuck, detector.flatMs(), lastPositionSeconds.load());
    }
    else if (step == audiostall::Step::recovered)
    {
        callbackEpisode.store (false);
        recoveredEpisode (callbackEpisodeId, now - in.lastCallbackMs);
    }

    if (playheadFirePending.exchange (false))
        writeReport (audiostall::Kind::playheadStuck, playheadSinceMs.load(), lastPositionSeconds.load());
    if (playheadRecoveredPending.exchange (false))
        recoveredEpisode (playheadEpisodeId, 0.0);
}

// ── the message-thread side ─────────────────────────────────────────────────────────

void AudioStallWatchdog::refreshCaches()
{
    juce::StringArray chains, suspects;
    if (hooks.pluginChains) chains = hooks.pluginChains();
    if (hooks.suspects) suspects = hooks.suspects();
    const juce::SpinLock::ScopedLockType lock (cacheLock);
    cachedChains = chains;
    cachedSuspects = suspects;
}

void AudioStallWatchdog::timerCallback()
{
    const double now = nowMs();
    const bool isPlayingNow = hooks.isPlaying ? hooks.isPlaying() : false;
    playing.store (isPlayingNow);
    const double position = hooks.positionSeconds ? hooks.positionSeconds() : -1.0;
    lastPositionSeconds.store (position);

    if ((++timerTicks % 4) == 0)
        refreshCaches();

    const auto count = heartbeat.count.load (std::memory_order_acquire);
    audiostall::PlayheadStuckDetector::Input in;
    in.nowMs = now;
    in.playing = isPlayingNow && position >= 0.0;
    in.paused = isPaused (now) || ! heartbeat.armed.load();
    in.callbacksAdvancing = count != lastTimerCallbackCount;
    in.positionSeconds = position;
    lastTimerCallbackCount = count;

    const auto step = playheadDetector.update (in);
    if (step == audiostall::Step::fired)
    {
        playheadSinceMs.store (playheadDetector.stuckForMs (now));
        playheadFirePending.store (true);
    }
    else if (step == audiostall::Step::recovered)
        playheadRecoveredPending.store (true);
}

void AudioStallWatchdog::handleAsyncUpdate()
{
    juce::Array<std::pair<juce::String, juce::var>> events;
    {
        const std::lock_guard<std::mutex> lock (eventLock);
        events.swapWith (pendingEvents);
    }
    if (stallListener)
        for (const auto& [type, payload] : events)
            stallListener (type, payload);
}

void AudioStallWatchdog::writeReport (audiostall::Kind kind, double sinceMs, double positionSeconds)
{
    audiostall::Report report;
    report.kind = kind;
    const auto now = juce::Time::getCurrentTime();
    report.atUtc = now.toISO8601 (true);
    report.sinceMs = sinceMs;
    {
        const juce::SpinLock::ScopedLockType lock (heartbeat.nameLock);
        report.deviceName = heartbeat.deviceName;
    }
    report.sampleRate = heartbeat.sampleRate.load();
    report.bufferSize = heartbeat.bufferSize.load();
    report.callbackCount = heartbeat.count.load();
    report.positionSeconds = positionSeconds;

    std::array<telemetry::Breadcrumbs::Slot, telemetry::Breadcrumbs::kCapacity> crumbs {};
    const int n = telemetry::Breadcrumbs::snapshot (crumbs.data(), (int) crumbs.size());
    for (int i = 0; i < n; ++i)
        report.commands.add (juce::String (crumbs[(size_t) i].name));

    juce::StringArray suspects;
    {
        const juce::SpinLock::ScopedTryLockType lock (cacheLock);
        if (lock.isLocked())
        {
            report.pluginChains = cachedChains;
            suspects = cachedSuspects;
        }
    }

    report.threads = stackcapture::captureAllThreads (heartbeat.ioThreadPort.load());

    // One file name per episode: the UTC stamp to the millisecond, plus the kind.
    const auto stamp = now.formatted ("%Y%m%d-%H%M%S") + juce::String::formatted ("%03d", now.getMilliseconds())
                     + "Z";
    const auto id = stamp + "-" + audiostall::kindName (kind);
    logsDir.createDirectory();
    const auto file = logsDir.getChildFile ("audio-stall-" + id + ".txt");
    file.replaceWithText (audiostall::formatReport (report));

    {
        const std::lock_guard<std::mutex> lock (fileLock);
        jsonlFile (logsDir).appendText (audiostall::entryLine (
            audiostall::entryToVar (id, report.atUtc, kind, file.getFullPathName(), sinceMs, suspects)));
        lastReport = file;
        (kind == audiostall::Kind::callbackStuck ? callbackEpisodeId : playheadEpisodeId) = id;
    }
    ++reports;

    auto* payload = new juce::DynamicObject();
    payload->setProperty ("id", id);
    payload->setProperty ("kind", audiostall::kindName (kind));
    payload->setProperty ("reportPath", file.getFullPathName());
    payload->setProperty ("sinceMs", juce::roundToInt (sinceMs));
    postEvent ("audio_stall", juce::var (payload));
}

// ── stack capture ───────────────────────────────────────────────────────────────────

namespace stackcapture
{
#if JUCE_MAC
namespace
{
constexpr int kMaxThreads = 256;
constexpr int kMaxFrames = 64;

struct RawThread
{
    std::uint32_t port = 0;
    std::uint64_t pcs[kMaxFrames] {};
    int frames = 0;
    char name[64] {};
};

juce::String symbolise (std::uint64_t pc)
{
    Dl_info info {};
    if (dladdr (reinterpret_cast<const void*> (static_cast<std::uintptr_t> (pc)), &info) != 0)
    {
        const auto image = info.dli_fname != nullptr
            ? juce::File (juce::String (info.dli_fname)).getFileName() : juce::String ("?");
        if (info.dli_sname != nullptr)
            return image + "  " + juce::String (info.dli_sname) + " + "
                 + juce::String ((juce::int64) (pc - (std::uint64_t) (std::uintptr_t) info.dli_saddr));
        return image + "  0x" + juce::String::toHexString ((juce::int64) pc);
    }
    return "0x" + juce::String::toHexString ((juce::int64) pc);
}
}

juce::Array<audiostall::ThreadStack> captureAllThreads (std::uint32_t audioThreadPort)
{
    // Every buffer is allocated BEFORE any thread is suspended: a suspended thread may hold
    // the malloc lock, so nothing between suspend and resume may allocate.
    static std::vector<RawThread> raw (kMaxThreads);
    static std::mutex captureLock;   // two detectors could fire at once
    const std::lock_guard<std::mutex> guard (captureLock);

    thread_act_array_t list = nullptr;
    mach_msg_type_number_t listCount = 0;
    if (task_threads (mach_task_self(), &list, &listCount) != KERN_SUCCESS)
        return {};

    const auto self = mach_thread_self();
    int captured = 0;
    for (mach_msg_type_number_t i = 0; i < listCount && captured < kMaxThreads; ++i)
    {
        const auto port = list[i];
        if (port == self) continue;
        auto& t = raw[(size_t) captured];
        t = RawThread {};
        t.port = port;

        // Stack bounds and the name come from the pthread, read BEFORE the suspend
        // (pthread_from_mach_thread_np takes the thread-list lock).
        std::uint64_t low = 0, high = 0;
        if (auto pt = pthread_from_mach_thread_np (port))
        {
            high = (std::uint64_t) (std::uintptr_t) pthread_get_stackaddr_np (pt);
            low = high - (std::uint64_t) pthread_get_stacksize_np (pt);
            pthread_getname_np (pt, t.name, sizeof (t.name));
        }

        if (thread_suspend (port) != KERN_SUCCESS) continue;
       #if defined (__arm64__)
        arm_thread_state64_t state {};
        mach_msg_type_number_t stateCount = ARM_THREAD_STATE64_COUNT;
        if (thread_get_state (port, ARM_THREAD_STATE64, (thread_state_t) &state, &stateCount) == KERN_SUCCESS)
        {
            constexpr std::uint64_t mask = 0x00007fffffffffffULL;
            t.pcs[t.frames++] = (std::uint64_t) arm_thread_state64_get_pc (state) & mask;
            t.pcs[t.frames++] = (std::uint64_t) arm_thread_state64_get_lr (state) & mask;
            if (high > low)
                t.frames += audiostall::walkFramePointers ((std::uint64_t) arm_thread_state64_get_fp (state),
                                                           low, high, t.pcs + t.frames, kMaxFrames - t.frames);
        }
       #elif defined (__x86_64__)
        x86_thread_state64_t state {};
        mach_msg_type_number_t stateCount = x86_THREAD_STATE64_COUNT;
        if (thread_get_state (port, x86_THREAD_STATE64, (thread_state_t) &state, &stateCount) == KERN_SUCCESS)
        {
            t.pcs[t.frames++] = state.__rip;
            if (high > low)
                t.frames += audiostall::walkFramePointers (state.__rbp, low, high,
                                                           t.pcs + t.frames, kMaxFrames - t.frames);
        }
       #endif
        thread_resume (port);
        ++captured;
    }

    // Everything below runs with every thread running again.
    juce::Array<audiostall::ThreadStack> out;
    for (int i = 0; i < captured; ++i)
    {
        const auto& t = raw[(size_t) i];
        audiostall::ThreadStack stack;
        stack.isAudioThread = audioThreadPort != 0 && t.port == audioThreadPort;
        stack.name = t.name[0] != 0 ? juce::String (t.name) : "thread " + juce::String ((int) t.port);
        for (int f = 0; f < t.frames; ++f)
            if (t.pcs[f] != 0)
                stack.frames.add (symbolise (t.pcs[f]));
        out.add (stack);
    }
    // The audio thread first: it is the one the report is about.
    for (int i = 0; i < out.size(); ++i)
        if (out.getReference (i).isAudioThread && i > 0)
            out.move (i, 0);

    for (mach_msg_type_number_t i = 0; i < listCount; ++i)
        mach_port_deallocate (mach_task_self(), list[i]);
    vm_deallocate (mach_task_self(), (vm_address_t) list, listCount * sizeof (thread_act_t));
    mach_port_deallocate (mach_task_self(), self);
    return out;
}
#else
juce::Array<audiostall::ThreadStack> captureAllThreads (std::uint32_t) { return {}; }
#endif
} // namespace stackcapture

} // namespace mosh
