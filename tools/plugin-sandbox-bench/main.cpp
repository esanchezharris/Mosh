// MoshPluginSandboxBench: measures what it costs to host one third-party VST3 in a helper
// process instead of inside Mosh, and what happens when that helper crashes or hangs.
// It is the measuring half of docs/PLUGIN-SANDBOX-DESIGN-2026-12-13.md; it never touches
// Mosh's engine, MoshOps or a session.
//
//   MoshPluginSandboxBench dump  --plugin <X.vst3>
//   MoshPluginSandboxBench bench --plugin <X.vst3> [--rate 48000] [--block 256]
//                                [--seconds 20] [--spin-us 0] [--set "Name=0.42"]...
//                                [--fault none|crash|hang] [--stall-ms 300]
//                                [--late-state] [--replay-params]
//   MoshPluginSandboxBench --helper <shm-name>          (internal: the helper process)
//
// bench runs these phases one after another, on a thread with the time-constraint
// (real-time) policy that wakes once per block period like an audio callback would:
//   inproc   the plugin hosted in this process; processBlock timed per block
//   oop      the same plugin in a helper process; the host copies the block into shared
//            memory, wakes the helper, and waits for it (bounded) — the round trip timed
//   null     both at once on identical input; the largest sample difference between them
//   fault    (with --fault) both at once; the helper crashes or hangs 2 s in; the host
//            passes the dry signal while a supervisor kills it, starts a new helper and
//            restores the plug-in state; then the outputs are compared again. The state
//            restored is the chunk taken right after setup, or 1 s in with --late-state;
//            --replay-params re-applies the --set values after it (design doc §5)
// CPU is the driver thread's own CPU time and each process's rusage over the phase.
//
// Rules this tool keeps: no editor is created, nothing is written into the plug-in bundle,
// no audio that went through the plug-in is written to disk, and only numbers leave it.

#include <juce_audio_processors_headless/juce_audio_processors_headless.h>

#include <os/os_sync_wait_on_address.h>
#include <os/clock.h>
#include <mach/mach.h>
#include <mach/mach_time.h>
#include <mach/thread_policy.h>
#include <pthread.h>
#include <spawn.h>
#include <signal.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <sys/resource.h>

#include <algorithm>
#include <limits>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <memory>
#include <string>
#include <thread>
#include <vector>

extern char** environ;

namespace
{
constexpr int kMaxCh = 8;
constexpr int kMaxBlock = 2048;
constexpr size_t kBlobMax = 8u << 20;

enum : uint32_t { stStarting = 0, stReady = 1, stFailed = 2 };
enum : uint32_t { opNone = 0, opGetState, opSetState, opSetParam, opStats, opQuit };
enum : uint32_t { faultNone = 0, faultCrash = 1, faultHang = 2 };

// One segment per helper. 32-bit lock-free atomics are address-free, so they work across
// processes; the waits use os_sync_wait_on_address(..., SHARED), the futex of macOS 14.4+.
struct Shared
{
    alignas (64) std::atomic<uint32_t> hostSeq { 0 };     // host bumps: "process a block"
    alignas (64) std::atomic<uint32_t> helperSeq { 0 };   // helper stores hostSeq when done
    alignas (64) std::atomic<uint32_t> ctrlSeq { 0 };     // host bumps: "run ctrlOp"
    alignas (64) std::atomic<uint32_t> ctrlDone { 0 };    // helper stores ctrlSeq when done
    alignas (64) std::atomic<uint32_t> status { stStarting };
    std::atomic<uint64_t> audioThreadCpuNs { 0 };
    std::atomic<uint64_t> lastProcessNs { 0 };   // the helper's processBlock time for the block just done

    char pluginPath[1024];
    double rate;
    int32_t maxBlock;
    int32_t numChannels;
    uint32_t faultMode;
    uint32_t faultAtBlock;

    int32_t numSamples;
    float audio[kMaxCh * kMaxBlock];   // in place: input in, output out

    uint32_t ctrlOp;
    int32_t ctrlParam;
    float ctrlValue;
    int32_t ctrlResult;
    uint64_t statProcCpuNs;
    uint64_t statFootprintBytes;
    char error[512];
    uint32_t blobSize;
    uint8_t blob[kBlobMax];
};

uint64_t nowNs() { return clock_gettime_nsec_np (CLOCK_UPTIME_RAW); }
uint64_t threadCpuNs() { return clock_gettime_nsec_np (CLOCK_THREAD_CPUTIME_ID); }

uint64_t processCpuNs()
{
    rusage ru {};
    getrusage (RUSAGE_SELF, &ru);
    auto tv = [] (timeval t) { return (uint64_t) t.tv_sec * 1000000000ull + (uint64_t) t.tv_usec * 1000ull; };
    return tv (ru.ru_utime) + tv (ru.ru_stime);
}

uint64_t footprintBytes()
{
    task_vm_info_data_t info {};
    mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
    if (task_info (mach_task_self(), TASK_VM_INFO, (task_info_t) &info, &count) != KERN_SUCCESS)
        return 0;
    return info.phys_footprint;
}

mach_timebase_info_data_t timebase()
{
    static mach_timebase_info_data_t tb = [] { mach_timebase_info_data_t t {}; mach_timebase_info (&t); return t; }();
    return tb;
}
uint64_t nsToAbs (uint64_t ns) { auto tb = timebase(); return ns * tb.denom / tb.numer; }

void makeThreadRealtime (double periodNs)
{
    thread_time_constraint_policy_data_t p {};
    p.period = (uint32_t) nsToAbs ((uint64_t) periodNs);
    p.computation = (uint32_t) nsToAbs ((uint64_t) (periodNs * 0.5));
    p.constraint = (uint32_t) nsToAbs ((uint64_t) periodNs);
    p.preemptible = 1;
    thread_policy_set (pthread_mach_thread_np (pthread_self()), THREAD_TIME_CONSTRAINT_POLICY,
                       (thread_policy_t) &p, THREAD_TIME_CONSTRAINT_POLICY_COUNT);
}

void wake (std::atomic<uint32_t>& a)
{
    os_sync_wake_by_address_any (&a, sizeof (uint32_t), OS_SYNC_WAKE_BY_ADDRESS_SHARED);
}

// Waits until `a` no longer holds `old`. deadlineNs = 0 waits for ever. spinNs of polling
// first (it costs CPU but can save the scheduler's wake-up latency).
bool waitChange (std::atomic<uint32_t>& a, uint32_t old, uint64_t deadlineNs, uint64_t spinNs = 0)
{
    if (spinNs > 0)
    {
        const auto spinEnd = nowNs() + spinNs;
        while (nowNs() < spinEnd)
            if (a.load (std::memory_order_acquire) != old)
                return true;
    }
    while (a.load (std::memory_order_acquire) == old)
    {
        int r;
        if (deadlineNs == 0)
            r = os_sync_wait_on_address (&a, old, sizeof (uint32_t), OS_SYNC_WAIT_ON_ADDRESS_SHARED);
        else
        {
            // CLOCK_UPTIME_RAW and mach_absolute_time count the same thing.
            const auto deadlineAbs = nsToAbs (deadlineNs);
            r = os_sync_wait_on_address_with_deadline (&a, old, sizeof (uint32_t),
                                                       OS_SYNC_WAIT_ON_ADDRESS_SHARED,
                                                       OS_CLOCK_MACH_ABSOLUTE_TIME, deadlineAbs);
        }
        if (r < 0 && errno == ETIMEDOUT)
            return a.load (std::memory_order_acquire) != old;
        if (deadlineNs != 0 && nowNs() >= deadlineNs)
            return a.load (std::memory_order_acquire) != old;
    }
    return true;
}

Shared* mapShared (const std::string& name, bool create)
{
    const int fd = shm_open (name.c_str(), create ? (O_CREAT | O_EXCL | O_RDWR) : O_RDWR, 0600);
    if (fd < 0) return nullptr;
    if (create && ftruncate (fd, (off_t) sizeof (Shared)) != 0) { close (fd); return nullptr; }
    void* mem = mmap (nullptr, sizeof (Shared), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close (fd);
    if (mem == MAP_FAILED) return nullptr;
    return create ? new (mem) Shared() : static_cast<Shared*> (mem);
}

std::unique_ptr<juce::AudioPluginInstance> loadPlugin (const juce::String& path, double rate, int block,
                                                       juce::String& error)
{
    static juce::VST3PluginFormatHeadless format;
    juce::OwnedArray<juce::PluginDescription> found;
    format.findAllTypesForFile (found, path);
    if (found.isEmpty()) { error = "no VST3 plug-in found at " + path; return {}; }
    auto inst = format.createInstanceFromDescription (*found[0], rate, block, error);
    if (inst == nullptr) return {};
    inst->setNonRealtime (false);
    inst->prepareToPlay (rate, block);
    return inst;
}

int channelsFor (juce::AudioPluginInstance& p)
{
    return juce::jlimit (2, kMaxCh, juce::jmax (p.getTotalNumInputChannels(), p.getTotalNumOutputChannels()));
}

// ── helper process ───────────────────────────────────────────────────────────
int runHelper (const std::string& shmName)
{
    auto* sh = mapShared (shmName, false);
    if (sh == nullptr) return 10;
    const juce::ScopedJuceInitialiser_GUI juceInit;

    juce::String error;
    auto inst = loadPlugin (sh->pluginPath, sh->rate, sh->maxBlock, error);
    if (inst == nullptr)
    {
        std::snprintf (sh->error, sizeof (sh->error), "%s", error.toRawUTF8());
        sh->status.store (stFailed, std::memory_order_release);
        wake (sh->status);
        return 11;
    }
    sh->numChannels = channelsFor (*inst);

    std::thread audio ([&]
    {
        makeThreadRealtime (1.0e9 * sh->maxBlock / sh->rate);
        juce::MidiBuffer midi;
        float* chans[kMaxCh];
        for (int c = 0; c < kMaxCh; ++c) chans[c] = sh->audio + c * kMaxBlock;
        uint32_t seen = 0;   // nothing is sent before "ready", so the counter is still 0
        uint32_t blocks = 0;
        for (;;)
        {
            waitChange (sh->hostSeq, seen, 0);
            seen = sh->hostSeq.load (std::memory_order_acquire);
            ++blocks;
            if (sh->faultMode != faultNone && blocks == sh->faultAtBlock)
            {
                if (sh->faultMode == faultCrash) { volatile int* bad = nullptr; *bad = 1; }
                for (;;) pause();   // a deadlock: the thread never returns
            }
            juce::AudioBuffer<float> buf (chans, sh->numChannels, sh->numSamples);
            midi.clear();
            const auto p0 = nowNs();
            inst->processBlock (buf, midi);
            sh->lastProcessNs.store (nowNs() - p0, std::memory_order_relaxed);
            if ((blocks & 31) == 0) sh->audioThreadCpuNs.store (threadCpuNs(), std::memory_order_relaxed);
            sh->helperSeq.store (seen, std::memory_order_release);
            wake (sh->helperSeq);
        }
    });
    audio.detach();

    std::thread ctrl ([&]
    {
        uint32_t seen = 0;
        for (;;)
        {
            waitChange (sh->ctrlSeq, seen, 0);
            seen = sh->ctrlSeq.load (std::memory_order_acquire);
            sh->ctrlResult = 0;
            switch (sh->ctrlOp)
            {
                case opGetState:
                {
                    juce::MemoryBlock mb;
                    inst->getStateInformation (mb);
                    if (mb.getSize() > kBlobMax) { sh->ctrlResult = -1; break; }
                    sh->blobSize = (uint32_t) mb.getSize();
                    std::memcpy (sh->blob, mb.getData(), mb.getSize());
                    break;
                }
                case opSetState:
                    inst->setStateInformation (sh->blob, (int) sh->blobSize);
                    break;
                case opSetParam:
                {
                    auto& params = inst->getParameters();
                    if (sh->ctrlParam < 0 || sh->ctrlParam >= params.size()) { sh->ctrlResult = -1; break; }
                    params[sh->ctrlParam]->setValue (sh->ctrlValue);
                    break;
                }
                case opStats:
                    sh->statProcCpuNs = processCpuNs();
                    sh->statFootprintBytes = footprintBytes();
                    break;
                case opQuit:
                    sh->ctrlDone.store (seen, std::memory_order_release);
                    wake (sh->ctrlDone);
                    std::_Exit (0);   // the host never waits on a plug-in's destructor
                default:
                    sh->ctrlResult = -1;
            }
            sh->ctrlDone.store (seen, std::memory_order_release);
            wake (sh->ctrlDone);
        }
    });
    ctrl.detach();

    // "Ready" only once both threads exist; their counters start from 0 either way.
    sh->status.store (stReady, std::memory_order_release);
    wake (sh->status);

    // The plug-in's own timers and async messages run here. (runDispatchLoop is [NSApp run],
    // which returns at once in this headless build: it would end main under the threads.)
    for (;;)
        juce::MessageManager::getInstance()->runDispatchLoopUntil (100);
}

// ── host side ────────────────────────────────────────────────────────────────
struct Helper
{
    std::string shmName;
    Shared* sh = nullptr;
    pid_t pid = -1;
    std::atomic<bool> reaped { false };

    // Audio-thread-only bookkeeping for a late block.
    bool late = false;
    uint32_t pendingSeq = 0;
    std::atomic<uint64_t> lateSinceNs { 0 };
    std::atomic<uint64_t> lastDoneNs { 0 };
};

std::string executablePath()
{
    return juce::File::getSpecialLocation (juce::File::currentExecutableFile).getFullPathName().toStdString();
}

struct Config
{
    juce::String plugin;
    double rate = 48000.0;
    int block = 256;
    double seconds = 20.0;
    uint64_t spinNs = 0;
    uint32_t fault = faultNone;
    uint64_t stallNs = 300'000'000ull;
    bool lateState = false;     // --late-state: take the saved state 1 s in, after the plug-in has processed
    bool replayParams = false;  // --replay-params: re-apply the host's parameter values after restoring
    std::vector<std::pair<juce::String, float>> sets;
};

bool ctrlCall (Helper& h, uint32_t op, uint64_t timeoutNs = 5'000'000'000ull)
{
    h.sh->ctrlOp = op;
    const auto old = h.sh->ctrlDone.load (std::memory_order_acquire);
    h.sh->ctrlSeq.fetch_add (1, std::memory_order_acq_rel);
    wake (h.sh->ctrlSeq);
    return waitChange (h.sh->ctrlDone, old, nowNs() + timeoutNs) && h.sh->ctrlResult == 0;
}

std::unique_ptr<Helper> spawnHelper (const Config& cfg, uint32_t fault, uint32_t faultAtBlock,
                                     uint64_t& readyNs, juce::String& error)
{
    static std::atomic<int> counter { 0 };
    auto h = std::make_unique<Helper>();
    h->shmName = "/mpsb." + std::to_string (getpid()) + "." + std::to_string (counter++);
    h->sh = mapShared (h->shmName, true);
    if (h->sh == nullptr) { error = "shm_open failed"; return {}; }
    std::snprintf (h->sh->pluginPath, sizeof (h->sh->pluginPath), "%s", cfg.plugin.toRawUTF8());
    h->sh->rate = cfg.rate;
    h->sh->maxBlock = cfg.block;
    h->sh->faultMode = fault;
    h->sh->faultAtBlock = faultAtBlock;

    const auto t0 = nowNs();
    const auto exe = executablePath();
    const char* argv[] = { exe.c_str(), "--helper", h->shmName.c_str(), nullptr };
    if (posix_spawn (&h->pid, exe.c_str(), nullptr, nullptr, const_cast<char**> (argv), environ) != 0)
    {
        error = "posix_spawn failed";
        return {};
    }
    if (! waitChange (h->sh->status, stStarting, nowNs() + 30'000'000'000ull))
    {
        error = "helper did not come up in 30 s";
        kill (h->pid, SIGKILL);
        return {};
    }
    if (h->sh->status.load() != stReady)
    {
        error = juce::String ("helper failed: ") + juce::String (h->sh->error);
        return {};
    }
    readyNs = nowNs() - t0;
    return h;
}

// Runs one block through the helper. Never blocks past the deadline; returns false (and
// leaves the dry input in place) when the helper is late, crashed or restarting.
bool processRemote (Helper& h, float* const* io, int numCh, int n, uint64_t deadlineNs, uint64_t spinNs)
{
    auto* sh = h.sh;
    if (h.late)
    {
        if (sh->helperSeq.load (std::memory_order_acquire) != h.pendingSeq)
            return false;                      // still late: dry again
        h.late = false;
        h.lateSinceNs.store (0);
    }
    for (int c = 0; c < numCh; ++c) std::memcpy (sh->audio + c * kMaxBlock, io[c], sizeof (float) * (size_t) n);
    sh->numSamples = n;
    const auto old = sh->helperSeq.load (std::memory_order_acquire);
    const auto seq = sh->hostSeq.fetch_add (1, std::memory_order_acq_rel) + 1;
    wake (sh->hostSeq);
    const bool got = waitChange (sh->helperSeq, old, deadlineNs, spinNs);
    if (! got)
    {
        h.late = true;
        h.pendingSeq = seq;
        h.lateSinceNs.store (nowNs());
        return false;
    }
    for (int c = 0; c < numCh; ++c) std::memcpy (io[c], sh->audio + c * kMaxBlock, sizeof (float) * (size_t) n);
    h.lastDoneNs.store (nowNs(), std::memory_order_relaxed);
    return true;
}

struct Stats
{
    std::vector<uint64_t> ns;
    void add (uint64_t v) { ns.push_back (v); }
    double pct (double p) const
    {
        if (ns.empty()) return 0;
        auto s = ns;
        std::sort (s.begin(), s.end());
        return (double) s[(size_t) std::min ((double) s.size() - 1, p / 100.0 * (double) s.size())];
    }
    double mean() const
    {
        double t = 0; for (auto v : ns) t += (double) v;
        return ns.empty() ? 0 : t / (double) ns.size();
    }
    double max() const { return ns.empty() ? 0 : (double) *std::max_element (ns.begin(), ns.end()); }
    size_t over (double limitNs) const { return (size_t) std::count_if (ns.begin(), ns.end(), [&] (auto v) { return (double) v > limitNs; }); }
};

// Deterministic programme: two tones and noise under a slow swell, about -12 dBFS peak, so
// a compressor or limiter is working rather than idling.
struct Signal
{
    uint32_t lcg = 12345;
    double phase1 = 0, phase2 = 0, t = 0;
    void fill (float* const* ch, int numCh, int n, double rate)
    {
        for (int i = 0; i < n; ++i)
        {
            lcg = lcg * 1664525u + 1013904223u;
            const double noise = ((double) (lcg >> 8) / 8388608.0 - 1.0);
            const double env = 0.5 + 0.5 * std::sin (2.0 * juce::MathConstants<double>::pi * 0.25 * t);
            const double s = 0.25 * env * (0.6 * std::sin (phase1) + 0.3 * std::sin (phase2) + 0.15 * noise);
            phase1 += 2.0 * juce::MathConstants<double>::pi * 110.0 / rate;
            phase2 += 2.0 * juce::MathConstants<double>::pi * 2350.0 / rate;
            t += 1.0 / rate;
            for (int c = 0; c < numCh; ++c) ch[c][i] = c < 2 ? (float) s : 0.0f;
        }
    }
};

// std::max ignores a NaN operand, so a NaN on either side would read as "no difference".
// Non-finite samples are counted separately and make the difference infinite.
int nonFiniteSamples = 0;
void trackDiff (float& maxDiff, float x, float y)
{
    if (! std::isfinite (x) || ! std::isfinite (y))
    {
        ++nonFiniteSamples;
        maxDiff = std::numeric_limits<float>::infinity();
        return;
    }
    maxDiff = std::max (maxDiff, std::abs (x - y));
}

int paramIndex (juce::AudioPluginInstance& p, const juce::String& name)
{
    auto& params = p.getParameters();
    for (int i = 0; i < params.size(); ++i)
        if (params[i]->getName (128) == name) return i;
    return -1;
}

void printStats (const char* label, const Stats& s, double periodNs)
{
    std::printf ("  %-26s mean %7.1f us  p50 %7.1f  p99 %7.1f  p99.9 %7.1f  max %8.1f  (>25%% of period: %zu, >period: %zu of %zu)\n",
                 label, s.mean() / 1e3, s.pct (50) / 1e3, s.pct (99) / 1e3, s.pct (99.9) / 1e3, s.max() / 1e3,
                 s.over (periodNs * 0.25), s.over (periodNs), s.ns.size());
}

// Runs `body(blockIndex)` once per block period on a real-time thread until `blocks` have
// run; returns the driver thread's CPU time.
template <typename Body>
uint64_t drive (const Config& cfg, int blocks, Body&& body)
{
    uint64_t cpu = 0;
    std::atomic<bool> done { false };
    std::thread t ([&]
    {
        const double periodNs = 1.0e9 * cfg.block / cfg.rate;
        makeThreadRealtime (periodNs);
        const auto cpu0 = threadCpuNs();
        auto next = nowNs() + 5'000'000ull;
        for (int b = 0; b < blocks; ++b)
        {
            next += (uint64_t) periodNs;
            mach_wait_until (nsToAbs (next));
            body (b, next + (uint64_t) periodNs);   // deadline: the end of this period
        }
        cpu = threadCpuNs() - cpu0;
        done.store (true);
    });
    // Pump this process's message thread meanwhile, as the helper does, so an in-process
    // plug-in's timers run too.
    while (! done.load())
        juce::MessageManager::getInstance()->runDispatchLoopUntil (20);
    t.join();
    return cpu;
}

int runBench (const Config& cfg)
{
    const juce::ScopedJuceInitialiser_GUI juceInit;
    const double periodNs = 1.0e9 * cfg.block / cfg.rate;
    const int blocks = (int) (cfg.seconds * cfg.rate / cfg.block);

    std::printf ("plugin  %s\nrate    %.0f Hz, block %d (period %.1f us), %d blocks per phase, spin %llu us\n",
                 cfg.plugin.toRawUTF8(), cfg.rate, cfg.block, periodNs / 1e3, blocks,
                 (unsigned long long) (cfg.spinNs / 1000));

    const auto footBefore = footprintBytes();
    juce::String error;
    auto local = loadPlugin (cfg.plugin, cfg.rate, cfg.block, error);
    if (local == nullptr) { std::fprintf (stderr, "load failed: %s\n", error.toRawUTF8()); return 2; }
    const auto footPlugin = footprintBytes() - footBefore;
    const int numCh = channelsFor (*local);

    std::vector<std::pair<int, float>> sets;
    for (auto& [name, v] : cfg.sets)
    {
        const int i = paramIndex (*local, name);
        if (i < 0) { std::fprintf (stderr, "no parameter '%s' (run dump)\n", name.toRawUTF8()); return 3; }
        local->getParameters()[i]->setValue (v);
        sets.push_back ({ i, v });
    }

    auto applySets = [&] (Helper& h)
    {
        for (auto [i, v] : sets)
        {
            h.sh->ctrlParam = i;
            h.sh->ctrlValue = v;
            ctrlCall (h, opSetParam);
        }
    };

    std::vector<std::vector<float>> bufA (kMaxCh, std::vector<float> (kMaxBlock)), bufB = bufA;
    float* a[kMaxCh]; float* bb[kMaxCh];
    for (int c = 0; c < kMaxCh; ++c) { a[c] = bufA[c].data(); bb[c] = bufB[c].data(); }
    juce::MidiBuffer midi;

    // ── inproc ──
    {
        Signal sig;
        Stats st;
        const auto p0 = processCpuNs();
        const auto w0 = nowNs();
        const auto cpu = drive (cfg, blocks, [&] (int, uint64_t)
        {
            sig.fill (a, numCh, cfg.block, cfg.rate);
            juce::AudioBuffer<float> buf (a, numCh, cfg.block);
            const auto t0 = nowNs();
            local->processBlock (buf, midi);
            st.add (nowNs() - t0);
        });
        const double wall = (double) (nowNs() - w0);
        std::printf ("\n[inproc]\n");
        printStats ("processBlock", st, periodNs);
        std::printf ("  CPU: audio thread %.2f%% of a core, whole process %.2f%%\n",
                     100.0 * (double) cpu / wall, 100.0 * (double) (processCpuNs() - p0) / wall);
        std::printf ("  plug-in footprint in this process: %.1f MB\n", (double) footPlugin / 1048576.0);
    }

    // ── oop ──
    uint64_t readyNs = 0;
    auto helper = spawnHelper (cfg, faultNone, 0, readyNs, error);
    if (helper == nullptr) { std::fprintf (stderr, "%s\n", error.toRawUTF8()); return 4; }
    applySets (*helper);
    ctrlCall (*helper, opStats);
    const auto helperFoot = helper->sh->statFootprintBytes;
    {
        Signal sig;
        Stats st, inHelper, overhead;
        int dry = 0;
        const auto p0 = processCpuNs();
        ctrlCall (*helper, opStats);
        const auto hp0 = helper->sh->statProcCpuNs;
        const auto ha0 = helper->sh->audioThreadCpuNs.load();
        const auto w0 = nowNs();
        const auto cpu = drive (cfg, blocks, [&] (int, uint64_t deadline)
        {
            sig.fill (a, numCh, cfg.block, cfg.rate);
            const auto t0 = nowNs();
            const bool ok = processRemote (*helper, a, numCh, cfg.block, deadline, cfg.spinNs);
            const auto rt = nowNs() - t0;
            st.add (rt);
            if (! ok) { ++dry; return; }
            const auto ph = helper->sh->lastProcessNs.load (std::memory_order_relaxed);
            inHelper.add (ph);
            overhead.add (rt > ph ? rt - ph : 0);
        });
        const double wall = (double) (nowNs() - w0);
        ctrlCall (*helper, opStats);
        std::printf ("\n[oop]  helper start-up (spawn -> plug-in ready): %.1f ms\n", (double) readyNs / 1e6);
        printStats ("round trip (host view)", st, periodNs);
        printStats ("processBlock in helper", inHelper, periodNs);
        printStats ("hand-off overhead", overhead, periodNs);
        std::printf ("  blocks that missed their deadline (passed dry): %d\n", dry);
        std::printf ("  CPU: host audio thread %.2f%%, host process %.2f%%, helper audio thread %.2f%%, helper process %.2f%%\n",
                     100.0 * (double) cpu / wall, 100.0 * (double) (processCpuNs() - p0) / wall,
                     100.0 * (double) (helper->sh->audioThreadCpuNs.load() - ha0) / wall,
                     100.0 * (double) (helper->sh->statProcCpuNs - hp0) / wall);
        std::printf ("  helper process footprint: %.1f MB\n", (double) helperFoot / 1048576.0);
    }
    ctrlCall (*helper, opQuit, 1'000'000'000ull);
    waitpid (helper->pid, nullptr, 0);
    shm_unlink (helper->shmName.c_str());

    // ── null ── (fresh instances on both sides, identical input)
    local = loadPlugin (cfg.plugin, cfg.rate, cfg.block, error);
    for (auto [i, v] : sets) local->getParameters()[i]->setValue (v);
    helper = spawnHelper (cfg, faultNone, 0, readyNs, error);
    if (helper == nullptr) { std::fprintf (stderr, "%s\n", error.toRawUTF8()); return 4; }
    applySets (*helper);
    {
        Signal sig;
        float maxDiff = 0, maxOut = 0, maxIn = 0, maxChange = 0;
        int dry = 0;
        drive (cfg, (int) (5.0 * cfg.rate / cfg.block), [&] (int, uint64_t deadline)
        {
            sig.fill (a, numCh, cfg.block, cfg.rate);
            for (int c = 0; c < numCh; ++c) std::memcpy (bb[c], a[c], sizeof (float) * (size_t) cfg.block);
            for (int i = 0; i < cfg.block; ++i) maxIn = std::max (maxIn, std::abs (a[0][i]));
            juce::AudioBuffer<float> buf (a, numCh, cfg.block);
            std::vector<float> in0 (a[0], a[0] + cfg.block);
            local->processBlock (buf, midi);
            if (! processRemote (*helper, bb, numCh, cfg.block, deadline, cfg.spinNs)) ++dry;
            for (int c = 0; c < 2; ++c)
                for (int i = 0; i < cfg.block; ++i)
                {
                    trackDiff (maxDiff, a[c][i], bb[c][i]);
                    maxOut = std::max (maxOut, std::abs (a[c][i]));
                }
            for (int i = 0; i < cfg.block; ++i) maxChange = std::max (maxChange, std::abs (a[0][i] - in0[(size_t) i]));
        });
        std::printf ("\n[null]  5 s, in-process vs helper on identical input\n");
        std::printf ("  largest sample difference %.3g (%.1f dBFS), non-finite samples %d, dry blocks %d; in peak %.3f, out peak %.3f, largest change the plug-in made %.3f\n",
                     maxDiff, 20.0 * std::log10 (std::max (maxDiff, 1.0e-12f)), nonFiniteSamples, dry, maxIn, maxOut, maxChange);
    }

    // ── fault ──
    if (cfg.fault != faultNone)
    {
        ctrlCall (*helper, opQuit, 1'000'000'000ull);
        waitpid (helper->pid, nullptr, 0);
        shm_unlink (helper->shmName.c_str());
        local = loadPlugin (cfg.plugin, cfg.rate, cfg.block, error);
        for (auto [i, v] : sets) local->getParameters()[i]->setValue (v);

        const uint32_t faultBlock = (uint32_t) (2.0 * cfg.rate / cfg.block);
        std::shared_ptr<Helper> cur (spawnHelper (cfg, cfg.fault, faultBlock, readyNs, error).release());
        if (cur == nullptr) { std::fprintf (stderr, "%s\n", error.toRawUTF8()); return 4; }
        applySets (*cur);
        ctrlCall (*cur, opGetState);   // the host's copy of the state (Tracktion keeps this in the Edit)
        std::vector<uint8_t> savedState (cur->sh->blob, cur->sh->blob + cur->sh->blobSize);

        std::atomic<Helper*> active { cur.get() };
        std::vector<std::shared_ptr<Helper>> retired;   // kept mapped until the end (see design §5)
        std::atomic<bool> running { true };
        std::atomic<uint64_t> faultNs { 0 }, firstDryNs { 0 }, restoredNs { 0 }, reapedNs { 0 }, killedNs { 0 };
        uint64_t restartReadyNs = 0;
        int restarts = 0;

        std::atomic<int> driverBlock { 0 };
        bool lateCaptured = false;
        std::thread supervisor ([&]
        {
            while (running.load())
            {
                std::this_thread::sleep_for (std::chrono::milliseconds (2));
                auto* h = active.load();
                if (h == nullptr) continue;
                if (cfg.lateState && ! lateCaptured && driverBlock.load() >= (int) (1.0 * cfg.rate / cfg.block))
                {
                    // What Tracktion's flushPluginStateToValueTree does on save: ask a running plug-in.
                    if (ctrlCall (*h, opGetState))
                        savedState.assign (h->sh->blob, h->sh->blob + h->sh->blobSize);
                    lateCaptured = true;
                }
                int stat = 0;
                bool dead = h->reaped.load();
                if (! dead && waitpid (h->pid, &stat, WNOHANG) == h->pid)
                {
                    h->reaped.store (true);
                    dead = true;
                    if (reapedNs.load() == 0) reapedNs.store (nowNs());
                }
                const auto lateSince = h->lateSinceNs.load();
                const bool stalled = lateSince != 0 && nowNs() - lateSince > cfg.stallNs;
                if (! dead && ! stalled) continue;
                if (! dead)
                {
                    kill (h->pid, SIGKILL);   // a hung (or crash-reporting) helper is not waited for
                    if (killedNs.load() == 0) killedNs.store (nowNs());
                }
                // Swap in a fresh helper. The audio thread passes dry until it is published.
                active.store (nullptr);
                juce::String err;
                uint64_t ready = 0;
                std::shared_ptr<Helper> next (spawnHelper (cfg, faultNone, 0, ready, err).release());
                if (next == nullptr) { std::fprintf (stderr, "restart failed: %s\n", err.toRawUTF8()); running.store (false); return; }
                std::memcpy (next->sh->blob, savedState.data(), savedState.size());
                next->sh->blobSize = (uint32_t) savedState.size();
                ctrlCall (*next, opSetState);
                if (cfg.replayParams) applySets (*next);
                restartReadyNs = ready;
                retired.push_back (cur);
                cur = next;
                ++restarts;
                active.store (next.get());
                restoredNs.store (nowNs());
            }
        });

        Signal sig;
        int dry = 0, block = 0;
        const int total = (int) (8.0 * cfg.rate / cfg.block);
        const int tailFrom = total - (int) (1.0 * cfg.rate / cfg.block);
        float tailDiff = 0;
        drive (cfg, total, [&] (int b, uint64_t deadline)
        {
            block = b;
            driverBlock.store (b);
            sig.fill (a, numCh, cfg.block, cfg.rate);
            for (int c = 0; c < numCh; ++c) std::memcpy (bb[c], a[c], sizeof (float) * (size_t) cfg.block);
            juce::AudioBuffer<float> buf (a, numCh, cfg.block);
            local->processBlock (buf, midi);
            if ((uint32_t) b + 1 == faultBlock) faultNs.store (nowNs());
            auto* h = active.load();
            const bool ok = h != nullptr && processRemote (*h, bb, numCh, cfg.block, deadline, cfg.spinNs);
            if (! ok)
            {
                ++dry;
                if (firstDryNs.load() == 0) firstDryNs.store (nowNs());
            }
            if (b >= tailFrom)
                for (int c = 0; c < 2; ++c)
                    for (int i = 0; i < cfg.block; ++i) trackDiff (tailDiff, a[c][i], bb[c][i]);
        });
        running.store (false);
        supervisor.join();
        juce::ignoreUnused (block);

        auto ms = [&] (uint64_t t) { return t == 0 ? -1.0 : (double) (t - faultNs.load()) / 1e6; };
        std::printf ("\n[fault: %s at 2.0 s, stall limit %llu ms; restore = state %s%s]\n", cfg.fault == faultCrash ? "crash" : "hang",
                     (unsigned long long) (cfg.stallNs / 1000000),
                     cfg.lateState ? "taken 1 s in" : "taken right after setup",
                     cfg.replayParams ? " + parameter values re-applied" : " only");
        std::printf ("  first dry block          +%.1f ms\n", ms (firstDryNs.load()));
        std::printf ("  old helper reaped        %s\n", reapedNs.load() ? juce::String (ms (reapedNs.load()), 1).toRawUTF8() : "(not by waitpid before the kill)");
        std::printf ("  old helper SIGKILLed     %s\n", killedNs.load() ? juce::String (ms (killedNs.load()), 1).toRawUTF8() : "(not needed)");
        std::printf ("  new helper ready         %.1f ms after spawn\n", (double) restartReadyNs / 1e6);
        std::printf ("  state restored, live     +%.1f ms\n", ms (restoredNs.load()));
        std::printf ("  restarts %d, dry blocks %d (%.1f ms of dry signal), driver kept time throughout\n",
                     restarts, dry, dry * periodNs / 1e6);
        std::printf ("  last 1 s, in-process vs restored helper: largest difference %.3g (%.1f dBFS), non-finite samples so far %d\n",
                     tailDiff, 20.0 * std::log10 (std::max (tailDiff, 1.0e-12f)), nonFiniteSamples);
        for (auto& r : retired) if (! r->reaped.load()) waitpid (r->pid, nullptr, 0);
        helper.reset();
        ctrlCall (*cur, opQuit, 1'000'000'000ull);
        waitpid (cur->pid, nullptr, 0);
        for (auto& r : retired) shm_unlink (r->shmName.c_str());
        shm_unlink (cur->shmName.c_str());
    }
    else
    {
        ctrlCall (*helper, opQuit, 1'000'000'000ull);
        waitpid (helper->pid, nullptr, 0);
        shm_unlink (helper->shmName.c_str());
    }
    return 0;
}

int runDump (const juce::String& path)
{
    const juce::ScopedJuceInitialiser_GUI juceInit;
    juce::String error;
    auto inst = loadPlugin (path, 48000.0, 512, error);
    if (inst == nullptr) { std::fprintf (stderr, "load failed: %s\n", error.toRawUTF8()); return 2; }
    std::printf ("%s: %d in / %d out, latency %d samples, %d parameters\n", inst->getName().toRawUTF8(),
                 inst->getTotalNumInputChannels(), inst->getTotalNumOutputChannels(), inst->getLatencySamples(),
                 inst->getParameters().size());
    for (auto* p : inst->getParameters())
        std::printf ("  [%d] %-32s default %.3f  now %s\n", p->getParameterIndex(), p->getName (64).toRawUTF8(),
                     p->getDefaultValue(), p->getCurrentValueAsText().toRawUTF8());
    return 0;
}
} // namespace

int main (int argc, char* argv[])
{
    juce::StringArray args;
    for (int i = 1; i < argc; ++i) args.add (argv[i]);
    if (args.size() == 2 && args[0] == "--helper")
        return runHelper (args[1].toStdString());

    Config cfg;
    for (int i = 1; i < args.size(); ++i)
    {
        const auto& k = args[i];
        auto next = [&] { return i + 1 < args.size() ? args[++i] : juce::String(); };
        if (k == "--plugin") cfg.plugin = next();
        else if (k == "--rate") cfg.rate = next().getDoubleValue();
        else if (k == "--block") cfg.block = juce::jlimit (16, kMaxBlock, next().getIntValue());
        else if (k == "--seconds") cfg.seconds = next().getDoubleValue();
        else if (k == "--spin-us") cfg.spinNs = (uint64_t) next().getLargeIntValue() * 1000ull;
        else if (k == "--stall-ms") cfg.stallNs = (uint64_t) next().getLargeIntValue() * 1000000ull;
        else if (k == "--late-state") cfg.lateState = true;
        else if (k == "--replay-params") cfg.replayParams = true;
        else if (k == "--fault")
        {
            const auto f = next();
            cfg.fault = f == "crash" ? faultCrash : f == "hang" ? faultHang : faultNone;
        }
        else if (k == "--set")
        {
            const auto kv = next();
            cfg.sets.push_back ({ kv.upToLastOccurrenceOf ("=", false, false), kv.fromLastOccurrenceOf ("=", false, false).getFloatValue() });
        }
    }
    if (args.isEmpty() || cfg.plugin.isEmpty())
    {
        std::fprintf (stderr, "usage: MoshPluginSandboxBench dump|bench --plugin <X.vst3> [options] (see main.cpp)\n");
        return 1;
    }
    if (args[0] == "dump") return runDump (cfg.plugin);
    if (args[0] == "bench") return runBench (cfg);
    return 1;
}
