#include "Sandbox.h"
#include "SandboxFixture.h"
#include "SandboxHelper.h"
#include "SandboxLayout.h"
#include "SandboxProtocol.h"

#include <atomic>
#include <mutex>
#include <thread>
#include <vector>

#if JUCE_MAC
 #include <spawn.h>
 #include <signal.h>
 #include <sys/mman.h>
 #include <sys/wait.h>
 #include <unistd.h>
extern char** environ;
#endif

namespace mosh::sandbox
{
namespace
{
std::atomic<int> modeValue { (int) HostingMode::inProcess };
std::atomic<uint64_t> globalDryBlocks { 0 };
std::atomic<int> stallLimitMs { 1000 };

constexpr uint64_t kSpawnTimeoutNs   = 20'000'000'000ull;   // load, incl. a slow plug-in
constexpr uint64_t kStateTimeoutNs   = 5'000'000'000ull;
constexpr uint64_t kShortTimeoutNs   = 200'000'000ull;      // text, layout checks
constexpr uint64_t kTextTimeoutNs    = 50'000'000ull;
constexpr int      kRestartBudget    = 3;                   // restarts per window ...
constexpr uint64_t kRestartWindowNs  = 60'000'000'000ull;   // ... of 60 s, then "stopped"
constexpr uint64_t kReconcileDelayNs = 500'000'000ull;
constexpr double   kFadeSeconds      = 0.005;

uint64_t stallLimitNs() { return (uint64_t) juce::jmax (50, stallLimitMs.load()) * 1'000'000ull; }

// MOSH_SANDBOX_TRACE=1: supervisor decisions on stderr (never on the audio thread).
bool traceOn()
{
    static const bool on = juce::SystemStats::getEnvironmentVariable ("MOSH_SANDBOX_TRACE", {}).isNotEmpty();
    return on;
}
} // namespace

#define SBX_TRACE(...) do { if (traceOn()) { std::fprintf (stderr, "[sandbox] " __VA_ARGS__); std::fputc ('\n', stderr); std::fflush (stderr); } } while (0)

juce::String toString (HostingMode m) { return m == HostingMode::sandboxEffects ? "sandboxEffects" : "inProcess"; }

bool parseHostingMode (const juce::String& s, HostingMode& out)
{
    if (s == "inProcess")      { out = HostingMode::inProcess; return true; }
    if (s == "sandboxEffects") { out = HostingMode::sandboxEffects; return true; }
    return false;
}

HostingMode hostingMode()
{
    HostingMode env;
    if (parseHostingMode (juce::SystemStats::getEnvironmentVariable ("MOSH_PLUGIN_HOSTING", {}), env))
        return env;
    return (HostingMode) modeValue.load();
}

void setHostingMode (HostingMode m) { modeValue.store ((int) m); }
bool available() { return platformSupported(); }
uint64_t totalDryBlocks() { return globalDryBlocks.load(); }
void setStallLimitMsForTesting (int ms) { stallLimitMs.store (ms > 0 ? ms : 1000); }

bool wouldSandbox (const juce::PluginDescription& d)
{
    return available()
        && hostingMode() == HostingMode::sandboxEffects
        && d.pluginFormatName == "VST3"
        && ! d.isInstrument;
}

#if JUCE_MAC
namespace
{
enum class State : int { running = 0, late, restarting, stopped };

const char* stateName (State s)
{
    switch (s)
    {
        case State::running:    return "running";
        case State::late:       return "late";
        case State::restarting: return "restarting";
        case State::stopped:    return "stopped";
    }
    return "running";
}

// ── one helper process ───────────────────────────────────────────────────────
class Link
{
public:
    ~Link()
    {
        kill();
        if (pid > 0 && ! reaped.load())
            std::thread ([p = pid] { waitpid (p, nullptr, 0); }).detach();   // reap, never block here
        unmapShared (sh);
        if (shmName.isNotEmpty())
            shm_unlink (shmName.toRawUTF8());
    }

    static std::unique_ptr<Link> spawn (const juce::PluginDescription& desc, double rate, int maxBlock,
                                        juce::String& error)
    {
        static std::atomic<int> counter { 0 };
        auto link = std::unique_ptr<Link> (new Link());
        link->shmName = "/msbx." + juce::String ((int) getpid()) + "." + juce::String (counter++);
        link->sh = mapShared (link->shmName.toRawUTF8(), true);
        if (link->sh == nullptr) { error = "the sandbox could not create shared memory"; link->shmName = {}; return {}; }
        auto* sh = link->sh;
        sh->hostPid = (int32_t) getpid();
        sh->sampleRate = rate > 0 ? rate : 44100.0;
        sh->maxBlock = juce::jlimit (16, kMaxBlock, maxBlock > 0 ? maxBlock : 512);
        const auto xml = desc.createXml()->toString (juce::XmlElement::TextFormat().singleLine().withoutHeader());
        if ((size_t) xml.getNumBytesAsUTF8() >= sizeof (sh->descriptionXml)) { error = "the plug-in description is too long"; return {}; }
        std::snprintf (sh->descriptionXml, sizeof (sh->descriptionXml), "%s", xml.toRawUTF8());

        const auto exe = juce::File::getSpecialLocation (juce::File::currentExecutableFile).getFullPathName();
        const char* argv[] = { exe.toRawUTF8(), kHelperFlag, link->shmName.toRawUTF8(),
                               "-ApplePersistenceIgnoreState", "YES", nullptr };
        // Hand over stdin/out/err and nothing else: no session file, socket or device.
        posix_spawnattr_t attr;
        posix_spawnattr_init (&attr);
        posix_spawnattr_setflags (&attr, POSIX_SPAWN_CLOEXEC_DEFAULT);
        posix_spawn_file_actions_t fa;
        posix_spawn_file_actions_init (&fa);
        for (int fd = 0; fd <= 2; ++fd)
            posix_spawn_file_actions_addinherit_np (&fa, fd);
        const int rc = posix_spawn (&link->pid, exe.toRawUTF8(), &fa, &attr, const_cast<char**> (argv), environ);
        posix_spawn_file_actions_destroy (&fa);
        posix_spawnattr_destroy (&attr);
        if (rc != 0) { link->pid = -1; error = "the sandbox could not start its helper"; return {}; }

        const auto deadline = nowNs() + kSpawnTimeoutNs;
        while (sh->status.load (std::memory_order_acquire) == statusStarting && nowNs() < deadline)
        {
            waitChange (sh->status, statusStarting, juce::jmin (deadline, nowNs() + 20'000'000ull));
            if (link->pollExited()) break;
        }
        const auto status = sh->status.load (std::memory_order_acquire);
        if (status == statusReady)
            return link;
        if (status == statusFailed)
            error = juce::String::fromUTF8 (sh->error);
        else if (link->reaped.load())
            error = "the plug-in crashed while loading (in its helper; Mosh kept running)";
        else
            error = "the plug-in did not finish loading in 20 s (in its helper; Mosh kept running)";
        return {};
    }

    /** True once the process is gone (reaps it). Supervisor thread or message thread. */
    bool pollExited()
    {
        if (reaped.load()) return true;
        int st = 0;
        if (pid > 0 && waitpid (pid, &st, WNOHANG) == pid) { reaped.store (true); return true; }
        return false;
    }

    void kill()
    {
        // Only ever our own spawned child: never 0 or -1 (a process group / every process).
        if (pid > 1 && pid != getpid() && ! reaped.load())
            ::kill (pid, SIGKILL);
        dead.store (true);
    }

    /** One control call: serialised, bounded, and abandoned early if the helper dies.
        A call that outlives its timeout still owns the control area until the helper
        answers it, so the next call first waits (within its own budget) for that. A
        state-sized timeout means the helper is hung: the supervisor restarts it. */
    template <typename Fill, typename Read>
    bool call (Op op, uint64_t timeoutNs, Fill&& fill, Read&& read)
    {
        std::lock_guard<std::mutex> g (ctrlMutex);
        const auto deadline = nowNs() + timeoutNs;
        auto waitFor = [&] (uint32_t seq)
        {
            for (;;)
            {
                const auto cur = sh->ctrlDone.load (std::memory_order_acquire);
                if (cur == seq) return true;
                if (dead.load() || nowNs() >= deadline) return false;
                waitChange (sh->ctrlDone, cur, juce::jmin (deadline, nowNs() + 20'000'000ull));
            }
        };
        if (dead.load() || ! waitFor (lastSeq)) return false;
        sh->ctrlOp = op;
        fill (*sh);
        lastSeq = sh->ctrlSeq.fetch_add (1, std::memory_order_acq_rel) + 1;
        bumpWake();
        if (! waitFor (lastSeq))
        {
            lastTimeoutNs.store (nowNs());
            if (timeoutNs >= kStateTimeoutNs) timedOut.store (true);
            SBX_TRACE ("call op %d to pid %d timed out after %llu ms%s", (int) op, (int) pid,
                       (unsigned long long) (timeoutNs / 1'000'000ull), dead.load() ? " (helper dead)" : "");
            return false;
        }
        read (*sh);
        return sh->ctrlResult >= 0;
    }
    bool call (Op op, uint64_t timeoutNs) { return call (op, timeoutNs, [] (Shared&) {}, [] (Shared&) {}); }

    void bumpWake() { sh->wakeSeq.fetch_add (1, std::memory_order_acq_rel); wake (sh->wakeSeq); }

    void postPrepare (double rate, int block)
    {
        sh->prepareRate = rate;
        sh->prepareBlock = block;
        sh->prepareSeq.fetch_add (1, std::memory_order_acq_rel);
        bumpWake();
    }
    void postReset()   { sh->resetSeq.fetch_add (1);   bumpWake(); }
    void postRelease() { sh->releaseSeq.fetch_add (1); bumpWake(); }
    void postNonRealtime (bool b)
    {
        sh->nonRealtime.store (b ? 1 : 0);
        sh->nonRealtimeSeq.fetch_add (1, std::memory_order_acq_rel);
        bumpWake();
    }
    void postQuit() { if (sh != nullptr) { sh->quitSeq.fetch_add (1); bumpWake(); } }

    juce::String shmName;
    Shared* sh = nullptr;
    pid_t pid = -1;
    std::atomic<bool> reaped { false }, dead { false }, timedOut { false };
    std::mutex ctrlMutex;
    uint32_t lastSeq = 0;   // the last control call issued (guarded by ctrlMutex)
    std::atomic<uint64_t> lastTimeoutNs { 0 };

    /** A helper that is behind on audio, or missed a call in the last second, is not
        asked for display text: the snapshot answers from the cache instead of waiting. */
    bool unresponsive() const
    {
        const auto t = lastTimeoutNs.load();
        return lateSinceNs.load() != 0 || (t != 0 && nowNs() - t < 1'000'000'000ull);
    }

    // Audio-thread bookkeeping for a late block.
    // late: 0 = on time; 1 = a block is outstanding (pendingSeq); 2 = a prepare is
    // unacknowledged (pendingPrepare). Written by the audio thread, read by the supervisor.
    std::atomic<int> late { 0 };
    std::atomic<uint32_t> pendingSeq { 0 }, pendingPrepare { 0 };

    /** Is what made this helper late still outstanding? */
    bool stillLate() const
    {
        switch (late.load (std::memory_order_acquire))
        {
            case 1:  return sh->helperSeq.load (std::memory_order_acquire) != pendingSeq.load();
            // The helper acknowledges the newest prepare it applied: anything at or past ours.
            case 2:  return (int32_t) (sh->preparedAck.load (std::memory_order_acquire) - pendingPrepare.load()) < 0;
            default: return false;
        }
    }
    std::atomic<uint64_t> lateSinceNs { 0 };
    uint32_t offlineGaveUpOn = 0;   // audio thread: the prepare an offline block already waited out

    /** How long this helper may stay late before it counts as hung. Getting ready is set-up
        work (a plug-in may load samples), so it gets the time a state load gets. Restarting
        it sooner only starts the same wait again, until the restart budget is gone. */
    uint64_t lateLimitNs() const { return late.load() == 2 ? kStateTimeoutNs : stallLimitNs(); }

private:
    Link() = default;
};

struct ParamInfo
{
    juce::String name, label, id, text;
    float defaultValue = 0, value = 0;
    int steps = 0x7fffffff, category = 0;
    bool discrete = false, boolean = false, automatable = true, meta = false, inverted = false, hasId = false;
    juce::StringArray states;
};

struct BusInfo
{
    bool input = true, enabled = true;
    juce::String name;
    juce::AudioChannelSet layout;
};

struct Info
{
    juce::PluginDescription desc;
    juce::String name;
    int latency = 0, currentProgram = 0;
    double tail = 0;
    bool acceptsMidi = false, producesMidi = false, isMidiEffect = false;
    std::vector<BusInfo> buses;
    juce::StringArray programs;
    std::vector<ParamInfo> params;

    bool parse (const juce::String& text)
    {
        auto xml = juce::parseXML (text);
        if (xml == nullptr || ! xml->hasTagName ("SANDBOXINFO")) return false;
        name = xml->getStringAttribute ("name");
        latency = xml->getIntAttribute ("latency");
        tail = xml->getDoubleAttribute ("tail");
        acceptsMidi = xml->getBoolAttribute ("acceptsMidi");
        producesMidi = xml->getBoolAttribute ("producesMidi");
        isMidiEffect = xml->getBoolAttribute ("isMidiEffect");
        currentProgram = xml->getIntAttribute ("currentProgram");
        bool haveDesc = false;
        for (auto* e : xml->getChildIterator())
        {
            if (e->hasTagName ("PLUGIN")) haveDesc = desc.loadFromXml (*e);
            else if (e->hasTagName ("BUS"))
            {
                BusInfo b;
                b.input = e->getBoolAttribute ("input");
                b.name = e->getStringAttribute ("name");
                b.enabled = e->getBoolAttribute ("enabled");
                b.layout = channelSetFromString (e->getStringAttribute ("current"));
                if (b.layout.isDisabled()) b.layout = channelSetFromString (e->getStringAttribute ("default"));
                buses.push_back (b);
            }
            else if (e->hasTagName ("PROGRAM")) programs.add (e->getStringAttribute ("name"));
            else if (e->hasTagName ("PARAM"))
            {
                ParamInfo p;
                p.name = e->getStringAttribute ("name");
                p.label = e->getStringAttribute ("label");
                p.defaultValue = (float) e->getDoubleAttribute ("default");
                p.steps = e->getIntAttribute ("steps");
                p.discrete = e->getBoolAttribute ("discrete");
                p.boolean = e->getBoolAttribute ("boolean");
                p.automatable = e->getBoolAttribute ("automatable", true);
                p.meta = e->getBoolAttribute ("meta");
                p.inverted = e->getBoolAttribute ("inverted");
                p.category = e->getIntAttribute ("category");
                p.hasId = e->hasAttribute ("id");
                p.id = e->getStringAttribute ("id");
                p.value = (float) e->getDoubleAttribute ("value");
                p.text = e->getStringAttribute ("text");
                const auto states = e->getStringAttribute ("states");
                if (states.isNotEmpty()) p.states = juce::StringArray::fromLines (states);
                params.push_back (std::move (p));
            }
        }
        return haveDesc;
    }
};

class Proxy;

// ── everything a restart needs, shared by the proxy and the supervisor ────────
struct Core
{
    juce::PluginDescription desc;
    int numParams = 0;
    std::unique_ptr<std::atomic<uint32_t>[]> values;   // the cached parameter values (bits)

    std::mutex linkMutex;                  // guards `current` and `retired`; held only briefly
    std::shared_ptr<Link> current;         // written by the supervisor (and at creation)
    std::atomic<Link*> active { nullptr };  // what the audio thread uses; nullptr = dry
    std::atomic<uint32_t> audioEpoch { 0 }; // odd while the audio thread is inside a block
    struct Retired { std::shared_ptr<Link> link; uint32_t epoch; };
    std::vector<Retired> retired;

    juce::CriticalSection stateLock;
    juce::MemoryBlock stateCache;
    bool hasState = false;
    juce::String layout;                    // the proxy's current layout, to replay

    std::atomic<double> rate { 0 };
    std::atomic<int> block { 0 };
    std::atomic<bool> prepared { false }, nonRealtime { false };

    std::atomic<int> state { (int) State::running };
    std::atomic<int> restarts { 0 };
    std::atomic<uint64_t> dryBlocks { 0 };
    std::atomic<bool> restartRequested { false }, dying { false };
    std::atomic<uint64_t> ignoreHelperUntilNs { 0 }, reconcileAtNs { 0 };
    std::vector<uint64_t> restartTimes;     // supervisor thread only
    std::atomic<uint32_t> helperParamSeen { 0 }, processorChangedSeen { 0 };
    std::atomic<bool> notifyPending { false };
    uint64_t dyingSinceNs = 0;              // supervisor thread only

    std::shared_ptr<Link> link() { std::lock_guard<std::mutex> g (linkMutex); return current; }

    Proxy* owner = nullptr;                 // message thread only; cleared by ~Proxy

    float cached (int i) const { return bitsFloat (values[(size_t) i].load (std::memory_order_relaxed)); }

    /** Host -> helper: the latest value wins. Real-time safe. */
    void pushValue (Link& l, int i, float v)
    {
        l.sh->hostParamBits[i].store (floatBits (v), std::memory_order_relaxed);
        l.sh->hostParamDirty[i].store (1, std::memory_order_release);
        l.sh->hostParamSeq.fetch_add (1, std::memory_order_acq_rel);
    }
};

// ── the supervisor: a watch thread, plus message-thread notifications ─────────
class Supervisor
{
public:
    static Supervisor& get()
    {
        static Supervisor* s = new Supervisor();   // lives for the process (helpers die with it)
        return *s;
    }

    void add (std::shared_ptr<Core> c)
    {
        std::lock_guard<std::mutex> g (mutex);
        cores.push_back (std::move (c));
        if (! started) { started = true; std::thread ([this] { run(); }).detach(); }
    }

    std::function<void (juce::AudioPluginInstance&)> listener;

    std::vector<std::shared_ptr<Core>> all()
    {
        std::lock_guard<std::mutex> g (mutex);
        return cores;
    }

private:
    std::mutex mutex;
    std::vector<std::shared_ptr<Core>> cores;
    bool started = false;

    void run();
    void watch (const std::shared_ptr<Core>&);
    void restartCore (const std::shared_ptr<Core>&, bool manual);
    void reconcile (Core&);
    void notify (const std::shared_ptr<Core>&);
};

std::function<void (juce::AudioPluginInstance&)> pendingListener;

// ── the proxy instance ────────────────────────────────────────────────────────
class ProxyParam;

class Proxy final : public juce::AudioPluginInstance
{
public:
    static BusesProperties busesFor (const Info& info)
    {
        BusesProperties buses;
        for (auto& b : info.buses)
            buses.addBus (b.input, b.name, b.layout, b.enabled);
        return buses;
    }

    Proxy (std::shared_ptr<Core> c, const Info& info)
        : AudioPluginInstance (busesFor (info)), core (std::move (c)), realDesc (info.desc), pluginName (info.name),
          tail (info.tail), midiIn (info.acceptsMidi), midiOut (info.producesMidi), midiEffect (info.isMidiEffect),
          programs (info.programs), currentProgram (info.currentProgram)
    {
        core->owner = this;
        addParams (info);
        setLatencySamples (info.latency);
    }

    ~Proxy() override
    {
        core->owner = nullptr;
        core->active.store (nullptr);
        if (auto l = core->link())
            l->postQuit();               // the supervisor SIGKILLs it if it has not gone in 1 s
        core->dying.store (true);
    }

    Core& getCore() { return *core; }
    std::shared_ptr<Core> sharedCore() { return core; }

    // ── description ─────────────────────────────────────────────────────────
    void fillInPluginDescription (juce::PluginDescription& d) const override { d = realDesc; }
    const juce::String getName() const override { return pluginName; }
    bool acceptsMidi() const override { return midiIn; }
    bool producesMidi() const override { return midiOut; }
    bool isMidiEffect() const override { return midiEffect; }
    double getTailLengthSeconds() const override { return tail; }
    bool hasEditor() const override { return false; }   // S1: the generic editor (S3: native)
    juce::AudioProcessorEditor* createEditor() override { return nullptr; }

    // ── programs (answered from the cache; only a change is a call) ─────────
    int getNumPrograms() override { return juce::jmax (1, programs.size()); }
    int getCurrentProgram() override { return currentProgram; }
    const juce::String getProgramName (int i) override { return programs[i]; }
    void changeProgramName (int, const juce::String&) override {}
    void setCurrentProgram (int i) override
    {
        if (i == currentProgram || i < 0 || i >= programs.size()) return;
        currentProgram = i;
        if (withLink ([&] (Link& l) { return l.call (opSetProgram, kStateTimeoutNs, [i] (Shared& s) { s.ctrlIndex = i; }, [] (Shared&) {}); }))
            readBackValues (true);
    }

    // ── lifecycle: posted, never waited for (they run under Tracktion's processMutex) ──
    void prepareToPlay (double sampleRate, int maximumExpectedSamplesPerBlock) override
    {
        setRateAndBufferSizeDetails (sampleRate, maximumExpectedSamplesPerBlock);
        core->rate.store (sampleRate);
        core->block.store (maximumExpectedSamplesPerBlock);
        core->prepared.store (true);
        allocateDry (maximumExpectedSamplesPerBlock);
        if (auto* l = core->active.load()) l->postPrepare (sampleRate, juce::jmin (kMaxBlock, maximumExpectedSamplesPerBlock));
    }
    void releaseResources() override
    {
        core->prepared.store (false);
        if (auto* l = core->active.load()) l->postRelease();
    }
    void reset() override
    {
        if (auto* l = core->active.load()) l->postReset();
    }
    void setNonRealtime (bool b) noexcept override
    {
        AudioPluginInstance::setNonRealtime (b);
        core->nonRealtime.store (b);
        if (auto* l = core->active.load()) l->postNonRealtime (b);
    }

    // ── audio ───────────────────────────────────────────────────────────────
    void processBlock (juce::AudioBuffer<float>& buffer, juce::MidiBuffer&) override { process (buffer, false); }
    void processBlockBypassed (juce::AudioBuffer<float>& buffer, juce::MidiBuffer&) override { process (buffer, true); }
    using AudioPluginInstance::processBlock;
    using AudioPluginInstance::processBlockBypassed;

    // ── state ───────────────────────────────────────────────────────────────
    void getStateInformation (juce::MemoryBlock& dest) override
    {
        juce::MemoryBlock got;
        bool ok = withLink ([&] (Link& l)
        {
            return l.call (opGetState, kStateTimeoutNs, [] (Shared&) {},
                           [&] (Shared& s) { got.replaceAll (s.blob, s.blobSize); });
        });
        const juce::ScopedLock sl (core->stateLock);
        if (ok)
        {
            core->stateCache = got;
            core->hasState = true;
        }
        // A dead or late helper never blocks a save, and never loses the last good state.
        dest = core->stateCache;
    }

    void setStateInformation (const void* data, int size) override
    {
        {
            const juce::ScopedLock sl (core->stateLock);
            core->stateCache.replaceAll (data, (size_t) juce::jmax (0, size));
            core->hasState = size > 0;
        }
        if ((size_t) size > kBlobMax) return;
        if (withLink ([&] (Link& l)
            {
                return l.call (opSetState, kStateTimeoutNs,
                               [&] (Shared& s) { std::memcpy (s.blob, data, (size_t) size); s.blobSize = (uint32_t) size; },
                               [] (Shared&) {});
            }))
            readBackValues (true);
    }

    // ── buses: the helper decides, the proxy mirrors ────────────────────────
    bool isBusesLayoutSupported (const BusesLayout& layout) const override
    {
        const auto text = layoutToString (layout);
        if (auto it = layoutCache.find (text); it != layoutCache.end()) return it->second;
        int result = 0;
        const bool ok = const_cast<Proxy*> (this)->withLink ([&] (Link& l)
        {
            return l.call (opCheckLayout, kShortTimeoutNs,
                           [&] (Shared& s) { std::memcpy (s.blob, text.toRawUTF8(), text.getNumBytesAsUTF8()); s.blobSize = (uint32_t) text.getNumBytesAsUTF8(); },
                           [&] (Shared& s) { result = s.ctrlResult; });
        });
        const bool supported = ok && result == 1;
        if (ok) layoutCache[text] = supported;
        return supported;
    }

    void processorLayoutsChanged() override
    {
        const auto text = layoutToString (getBusesLayout());
        { const juce::ScopedLock sl (core->stateLock); core->layout = text; }
        withLink ([&] (Link& l) { return applyLayout (l, text); });
    }

    static bool applyLayout (Link& l, const juce::String& text)
    {
        return l.call (opApplyLayout, kStateTimeoutNs,
                       [&] (Shared& s) { std::memcpy (s.blob, text.toRawUTF8(), text.getNumBytesAsUTF8()); s.blobSize = (uint32_t) text.getNumBytesAsUTF8(); },
                       [] (Shared&) {});
    }

    // ── for the parameters ──────────────────────────────────────────────────
    void setParam (int index, float v)
    {
        core->values[(size_t) index].store (floatBits (v), std::memory_order_relaxed);
        if (auto* l = core->active.load()) core->pushValue (*l, index, v);
    }

    juce::String textFor (int index, float v);
    float valueForText (int index, const juce::String& text);

    /** Message thread: drain what the plug-in changed itself, and follow its latency. */
    void pollFromHelper();

    /** Reads every value back after a state load or program change; `notify` tells
        Tracktion about the ones that moved, as the plug-in itself would have. */
    void readBackValues (bool notify);

    template <typename Fn>
    bool withLink (Fn&& fn)
    {
        auto l = core->link();
        if (l == nullptr || l->dead.load()) return false;
        const auto s = (State) core->state.load();
        if (s == State::restarting || s == State::stopped) return false;
        return fn (*l);
    }

private:
    std::shared_ptr<Core> core;
    const juce::PluginDescription realDesc;
    const juce::String pluginName;
    const double tail;
    const bool midiIn, midiOut, midiEffect;
    const juce::StringArray programs;
    int currentProgram = 0;
    mutable std::map<juce::String, bool> layoutCache;
    juce::Array<ProxyParam*> proxyParams;

    // Dry path: the input delayed by the plug-in's latency, so a stopped plug-in keeps the
    // chain time-aligned (design §6), and fades so a switch does not click.
    juce::AudioBuffer<float> dryRing, inputCopy;
    int dryWrite = 0;
    bool lastWasWet = true;
    int fadeSamples = 0;

    void addParams (const Info& info);

    void allocateDry (int maxBlock)
    {
        const int chans = juce::jmax (1, juce::jmax (getTotalNumInputChannels(), getTotalNumOutputChannels()));
        const int cap = juce::jmax (0, getLatencySamples()) + juce::jmax (maxBlock, kMaxBlock) + 1;
        dryRing.setSize (chans, cap, false, true, false);
        dryRing.clear();
        inputCopy.setSize (chans, juce::jmax (maxBlock, kMaxBlock), false, true, false);
        dryWrite = 0;
        fadeSamples = juce::jmax (1, (int) (kFadeSeconds * juce::jmax (8000.0, getSampleRate())));
    }

    void process (juce::AudioBuffer<float>& buffer, bool bypassed);
    bool processRemote (Link& l, juce::AudioBuffer<float>& buffer, bool bypassed);
    void writePlayHead (PlayHeadData&);
};

// Mirrors one parameter of the hosted plug-in. Values come from the core's cache, so
// getValue is free; setValue writes the cache and the shared table (real-time safe, so
// Tracktion automation can call it from the audio thread).
class ProxyParamBase
{
public:
    ProxyParamBase (Proxy& p, int i, const ParamInfo& pi) : proxy (p), index (i), info (pi) {}
    Proxy& proxy;
    const int index;
    const ParamInfo info;
    juce::SpinLock textLock;
    float textValue = -1.0f;
    juce::String text;
};

class ProxyParam : public juce::HostedAudioProcessorParameter, public ProxyParamBase
{
public:
    ProxyParam (Proxy& p, int i, const ParamInfo& pi) : ProxyParamBase (p, i, pi)
    {
        textValue = pi.value;
        text = pi.text;
    }
    juce::String getParameterID() const override { return juce::String (index); }
    float getValue() const override { return proxy.getCore().cached (index); }
    void setValue (float v) override { proxy.setParam (index, v); }
    float getDefaultValue() const override { return info.defaultValue; }
    juce::String getName (int max) const override { return info.name.substring (0, max); }
    juce::String getLabel() const override { return info.label; }
    int getNumSteps() const override { return info.steps; }
    bool isDiscrete() const override { return info.discrete; }
    bool isBoolean() const override { return info.boolean; }
    bool isAutomatable() const override { return info.automatable; }
    bool isMetaParameter() const override { return info.meta; }
    bool isOrientationInverted() const override { return info.inverted; }
    Category getCategory() const override { return (Category) info.category; }
    juce::StringArray getAllValueStrings() const override { return info.states; }
    juce::String getText (float v, int max) const override { return proxy.textFor (index, v).substring (0, max); }
    float getValueForText (const juce::String& t) const override { return proxy.valueForText (index, t); }
};

class ProxyParamWithId : public juce::AudioProcessorParameterWithID, public ProxyParamBase
{
public:
    ProxyParamWithId (Proxy& p, int i, const ParamInfo& pi)
        : AudioProcessorParameterWithID (juce::ParameterID { pi.id, 1 }, pi.name), ProxyParamBase (p, i, pi)
    {
        textValue = pi.value;
        text = pi.text;
    }
    float getValue() const override { return proxy.getCore().cached (index); }
    void setValue (float v) override { proxy.setParam (index, v); }
    float getDefaultValue() const override { return info.defaultValue; }
    juce::String getName (int max) const override { return info.name.substring (0, max); }
    juce::String getLabel() const override { return info.label; }
    int getNumSteps() const override { return info.steps; }
    bool isDiscrete() const override { return info.discrete; }
    bool isBoolean() const override { return info.boolean; }
    bool isAutomatable() const override { return info.automatable; }
    bool isMetaParameter() const override { return info.meta; }
    bool isOrientationInverted() const override { return info.inverted; }
    Category getCategory() const override { return (Category) info.category; }
    juce::StringArray getAllValueStrings() const override { return info.states; }
    juce::String getText (float v, int max) const override { return proxy.textFor (index, v).substring (0, max); }
    float getValueForText (const juce::String& t) const override { return proxy.valueForText (index, t); }
};

ProxyParamBase* baseOf (juce::AudioProcessorParameter* p)
{
    if (auto* a = dynamic_cast<ProxyParam*> (p)) return a;
    if (auto* b = dynamic_cast<ProxyParamWithId*> (p)) return b;
    return nullptr;
}

void Proxy::addParams (const Info& info)
{
    core->numParams = (int) info.params.size();
    core->values.reset (new std::atomic<uint32_t>[(size_t) juce::jmax (1, core->numParams)]);
    for (int i = 0; i < core->numParams; ++i)
    {
        const auto& pi = info.params[(size_t) i];
        core->values[(size_t) i].store (floatBits (pi.value));
        if (pi.hasId) addHostedParameter (std::make_unique<ProxyParamWithId> (*this, i, pi));
        else          addHostedParameter (std::make_unique<ProxyParam> (*this, i, pi));
    }
}

juce::String Proxy::textFor (int index, float v)
{
    auto* p = baseOf (getParameters()[index]);
    if (p == nullptr) return juce::String (v, 2);
    {
        const juce::SpinLock::ScopedLockType sl (p->textLock);
        if (juce::exactlyEqual (p->textValue, v)) return p->text;
    }
    // The audio thread never asks for text; anything else may wait briefly for it.
    juce::String got;
    if (withLink ([&] (Link& l)
        {
            if (l.unresponsive()) return false;
            return l.call (opGetText, kTextTimeoutNs, [&] (Shared& s) { s.ctrlIndex = index; s.ctrlValue = v; },
                           [&] (Shared& s) { got = juce::String::fromUTF8 (s.ctrlText); });
        }))
    {
        const juce::SpinLock::ScopedLockType sl (p->textLock);
        p->textValue = v;
        p->text = got;
        return got;
    }
    const juce::SpinLock::ScopedLockType sl (p->textLock);
    return p->text.isNotEmpty() ? p->text : juce::String (v, 2);
}

float Proxy::valueForText (int index, const juce::String& text)
{
    float got = text.getFloatValue();
    withLink ([&] (Link& l)
    {
        if (l.unresponsive()) return false;
        return l.call (opGetValueForText, kShortTimeoutNs,
                       [&] (Shared& s) { s.ctrlIndex = index; std::snprintf (s.ctrlText, sizeof (s.ctrlText), "%s", text.toRawUTF8()); },
                       [&] (Shared& s) { got = s.ctrlValue; });
    });
    return got;
}

void Proxy::readBackValues (bool notify)
{
    auto l = core->link();
    if (l == nullptr) return;
    for (int i = 0; i < core->numParams; ++i)
    {
        l->sh->helperParamDirty[i].store (0);   // read here: the drain must not repeat it
        const float v = bitsFloat (l->sh->helperParamBits[i].load (std::memory_order_relaxed));
        if (juce::exactlyEqual (v, core->cached (i))) continue;
        core->values[(size_t) i].store (floatBits (v));
        if (notify)
            if (auto* p = getParameters()[i]) p->sendValueChangedMessageToListeners (v);
    }
    const int lat = l->sh->latencySamples.load();
    if (lat != getLatencySamples()) setLatencySamples (lat);
}

void Proxy::pollFromHelper()
{
    auto l = core->link();
    if (l == nullptr || l->dead.load()) return;
    auto* sh = l->sh;
    const bool ignoring = nowNs() < core->ignoreHelperUntilNs.load();
    if (const auto seq = sh->helperParamSeq.load (std::memory_order_acquire); seq != core->helperParamSeen.load())
    {
        core->helperParamSeen.store (seq);
        for (int i = 0; i < core->numParams; ++i)
        {
            if (sh->helperParamDirty[i].exchange (0, std::memory_order_acq_rel) == 0) continue;
            if (ignoring) continue;   // right after a restart the replay wins (Supervisor::reconcile)
            const float v = bitsFloat (sh->helperParamBits[i].load (std::memory_order_relaxed));
            if (juce::exactlyEqual (v, core->cached (i))) continue;   // never an echo of our own value
            core->values[(size_t) i].store (floatBits (v));
            if (auto* p = getParameters()[i]) p->sendValueChangedMessageToListeners (v);
        }
    }
    if (const auto seq = sh->processorChangedSeq.load (std::memory_order_acquire); seq != core->processorChangedSeen.load())
    {
        core->processorChangedSeen.store (seq);
        const int lat = sh->latencySamples.load();
        if (lat != getLatencySamples()) setLatencySamples (lat);   // Tracktion rebuilds PDC
        else updateHostDisplay();
    }
}

void Proxy::writePlayHead (PlayHeadData& d)
{
    d.flags = 0;
    auto* ph = getPlayHead();
    if (ph == nullptr) return;
    const auto pos = ph->getPosition();
    if (! pos.hasValue()) return;
    d.flags = phValid;
    if (pos->getIsPlaying())   d.flags |= phPlaying;
    if (pos->getIsRecording()) d.flags |= phRecording;
    if (pos->getIsLooping())   d.flags |= phLooping;
    if (auto v = pos->getTimeInSamples())  { d.flags |= phHasSamples; d.timeInSamples = *v; }
    if (auto v = pos->getTimeInSeconds())  { d.flags |= phHasSeconds; d.timeInSeconds = *v; }
    if (auto v = pos->getBpm())            { d.flags |= phHasBpm; d.bpm = *v; }
    if (auto v = pos->getTimeSignature())  { d.flags |= phHasTimeSig; d.timeSigNum = v->numerator; d.timeSigDen = v->denominator; }
    if (auto v = pos->getPpqPosition())    { d.flags |= phHasPpq; d.ppqPosition = *v; }
    if (auto v = pos->getPpqPositionOfLastBarStart()) { d.flags |= phHasLastBar; d.ppqLastBar = *v; }
    if (auto v = pos->getLoopPoints())     { d.flags |= phHasLoop; d.loopStartPpq = v->ppqStart; d.loopEndPpq = v->ppqEnd; }
}

bool Proxy::processRemote (Link& l, juce::AudioBuffer<float>& buffer, bool bypassed)
{
    auto* sh = l.sh;
    const bool offline = core->nonRealtime.load (std::memory_order_relaxed);
    if (const int late = l.late.load(); late != 0)
    {
        // A live block may have found it still getting ready just before an export began: the
        // export waits for it all the same, once.
        const bool waitForPrepare = offline && late == 2 && l.offlineGaveUpOn != sh->prepareSeq.load (std::memory_order_acquire);
        if (! waitForPrepare && l.stillLate())
            return false;   // still late: dry again, and never two blocks in flight
        l.late.store (0);
        l.lateSinceNs.store (0);
    }
    const int nc = juce::jmin (kMaxChannels, buffer.getNumChannels());
    const double rate = juce::jmax (8000.0, getSampleRate());
    // A prepare is posted, not waited for. Until the helper has applied it, its plug-in
    // cannot run: an offline render waits for it, real time does not. Getting ready is set-up
    // work, so it gets the time a state load gets, not the hang limit: a plug-in may load
    // samples here, and a new helper says "ready" before its message loop runs, so the first
    // prepare also waits out the rest of its launch.
    if (const auto want = sh->prepareSeq.load (std::memory_order_acquire);
        sh->preparedAck.load (std::memory_order_acquire) != want)
    {
        const auto until = nowNs() + (offline ? kStateTimeoutNs : (uint64_t) (0.5e9 * buffer.getNumSamples() / rate));
        // In slices: a helper that dies here will never answer.
        for (auto ack = sh->preparedAck.load(); ack != want && nowNs() < until && ! l.dead.load(); ack = sh->preparedAck.load())
            waitChange (sh->preparedAck, ack, juce::jmin (until, nowNs() + 20'000'000ull));
        if (sh->preparedAck.load (std::memory_order_acquire) != want)
        {
            // Late once; every block after this one passes dry at once until it answers.
            if (offline) l.offlineGaveUpOn = want;
            l.pendingPrepare.store (want);
            l.lateSinceNs.store (nowNs());
            l.late.store (2, std::memory_order_release);
            return false;
        }
    }
    PlayHeadData ph;
    writePlayHead (ph);
    for (int start = 0; start < buffer.getNumSamples(); start += kMaxBlock)
    {
        const int n = juce::jmin (kMaxBlock, buffer.getNumSamples() - start);
        for (int c = 0; c < nc; ++c)
            std::memcpy (sh->audio + c * kMaxBlock, buffer.getReadPointer (c, start), sizeof (float) * (size_t) n);
        sh->numSamples = n;
        sh->numChannels = nc;
        sh->blockFlags = bypassed ? blockBypassed : 0u;
        sh->playHead = ph;
        const auto old = sh->helperSeq.load (std::memory_order_acquire);
        const auto seq = sh->hostSeq.fetch_add (1, std::memory_order_acq_rel) + 1;
        wake (sh->hostSeq);
        // Real time: never past half the block period (a miss costs this block, never an
        // xrun). Offline renders wait for the plug-in, up to the hang limit.
        const uint64_t budget = offline ? stallLimitNs() : (uint64_t) (0.5e9 * n / rate);
        if (! waitChange (sh->helperSeq, old, nowNs() + budget))
        {
            l.pendingSeq.store (seq);
            l.lateSinceNs.store (nowNs());
            l.late.store (1, std::memory_order_release);
            return false;
        }
        if (sh->blockProcessed == 0)
            return false;   // handed back untouched (not prepared): that is a dry block
        for (int c = 0; c < nc; ++c)
            std::memcpy (buffer.getWritePointer (c, start), sh->audio + c * kMaxBlock, sizeof (float) * (size_t) n);
    }
    return true;
}

void Proxy::process (juce::AudioBuffer<float>& buffer, bool bypassed)
{
    core->audioEpoch.fetch_add (1);   // odd: inside
    const int n = buffer.getNumSamples(), nc = buffer.getNumChannels();
    const bool haveDry = dryRing.getNumSamples() > n && inputCopy.getNumSamples() >= n
                         && dryRing.getNumChannels() >= nc && inputCopy.getNumChannels() >= nc;
    if (haveDry)
        for (int c = 0; c < nc; ++c)
            inputCopy.copyFrom (c, 0, buffer, c, 0, n);

    auto* l = core->active.load();
    const bool wet = l != nullptr && core->prepared.load() && processRemote (*l, buffer, bypassed);

    if (haveDry)
    {
        // The delayed input, aligned with what the plug-in would have output.
        const int cap = dryRing.getNumSamples();
        const int delay = juce::jlimit (0, cap - n - 1, getLatencySamples());
        for (int c = 0; c < nc; ++c)
        {
            auto* ring = dryRing.getWritePointer (c);
            const auto* in = inputCopy.getReadPointer (c);
            auto* out = buffer.getWritePointer (c);
            for (int i = 0; i < n; ++i)
            {
                ring[(dryWrite + i) % cap] = in[i];
                const float dry = ring[(dryWrite + i - delay + cap) % cap];
                if (wet)
                {
                    if (! lastWasWet && i < fadeSamples)   // dry -> wet: crossfade
                    {
                        const float g = (float) i / (float) fadeSamples;
                        out[i] = g * out[i] + (1.0f - g) * dry;
                    }
                }
                else
                {
                    const float g = lastWasWet && i < fadeSamples ? (float) i / (float) fadeSamples : 1.0f;
                    out[i] = dry * g;                  // wet -> dry: fade the dry in
                }
            }
        }
        dryWrite = (dryWrite + n) % cap;
    }
    if (! wet)
    {
        core->dryBlocks.fetch_add (1, std::memory_order_relaxed);
        globalDryBlocks.fetch_add (1, std::memory_order_relaxed);
    }
    lastWasWet = wet;
    core->audioEpoch.fetch_add (1);   // even: outside
}

// ── supervisor ───────────────────────────────────────────────────────────────
void Supervisor::run()
{
    for (;;)
    {
        std::this_thread::sleep_for (std::chrono::milliseconds (5));
        std::vector<std::shared_ptr<Core>> snapshot;
        {
            std::lock_guard<std::mutex> g (mutex);
            cores.erase (std::remove_if (cores.begin(), cores.end(), [] (const std::shared_ptr<Core>& c)
            {
                if (! c->dying.load()) return false;
                std::lock_guard<std::mutex> lg (c->linkMutex);
                if (c->current != nullptr)
                {
                    // ~Proxy posted quit; give it 1 s, then SIGKILL (no destructor runs in Mosh).
                    if (c->dyingSinceNs == 0) c->dyingSinceNs = nowNs();
                    if (! c->current->pollExited() && nowNs() - c->dyingSinceNs < 1'000'000'000ull) return false;
                    c->current->kill();
                    c->current->pollExited();
                    c->current.reset();
                }
                c->retired.clear();
                return true;
            }), cores.end());
            snapshot = cores;
        }
        for (auto& c : snapshot)
            watch (c);
    }
}

void Supervisor::watch (const std::shared_ptr<Core>& c)
{
    if (c->dying.load()) return;

    // Free retired helpers once the audio thread can no longer hold them.
    {
        std::lock_guard<std::mutex> g (c->linkMutex);
        const auto e = c->audioEpoch.load();
        c->retired.erase (std::remove_if (c->retired.begin(), c->retired.end(),
                                          [e] (const Core::Retired& r) { return (r.epoch & 1u) == 0 || e != r.epoch; }),
                          c->retired.end());
    }

    const auto state = (State) c->state.load();
    if (c->restartRequested.exchange (false))
    {
        restartCore (c, true);
        return;
    }
    if (state == State::stopped) return;

    auto l = c->link();
    if (l == nullptr)
    {
        restartCore (c, false);   // the last spawn failed: try again, within the budget
        return;
    }

    const bool dead = l->pollExited();
    const auto lateSince = l->lateSinceNs.load();
    // Late = a block is still outstanding (if the graph stopped right after a late block,
    // the helper may have caught up since: that is not a hang).
    const bool outstanding = lateSince != 0 && l->stillLate();
    const auto lateFor = outstanding ? nowNs() - lateSince : 0;
    const bool hung = lateFor > l->lateLimitNs() || l->timedOut.load();
    if (dead || hung)
    {
        SBX_TRACE ("watch: pid %d dead=%d late=%d lateFor=%llu ms timedOut=%d -> restart",
                   (int) l->pid, (int) dead, l->late.load(), (unsigned long long) (lateFor / 1'000'000ull), (int) l->timedOut.load());
        restartCore (c, false);
        return;
    }
    // One late block is not news; a helper that stays late for 50 ms is.
    const auto now = lateFor > 50'000'000ull ? State::late : State::running;
    if (now != state)
    {
        c->state.store ((int) now);
        notify (c);
    }
    if (const auto at = c->reconcileAtNs.load(); at != 0 && nowNs() >= at)
    {
        c->reconcileAtNs.store (0);
        reconcile (*c);
    }
    // Plug-in-side changes and latency: drained on the message thread.
    if (l->sh->helperParamSeq.load() != c->helperParamSeen.load()
        || l->sh->processorChangedSeq.load() != c->processorChangedSeen.load())
    {
        if (! c->notifyPending.exchange (true))
        {
            std::weak_ptr<Core> weak = c;
            juce::MessageManager::callAsync ([weak]
            {
                if (auto core = weak.lock())
                {
                    core->notifyPending.store (false);
                    if (core->owner != nullptr) core->owner->pollFromHelper();
                }
            });
        }
    }
}

void Supervisor::restartCore (const std::shared_ptr<Core>& c, bool manual)
{
    const auto now = nowNs();
    auto& times = c->restartTimes;
    if (manual) times.clear();
    times.erase (std::remove_if (times.begin(), times.end(), [now] (uint64_t t) { return now - t > kRestartWindowNs; }), times.end());

    // Take the old helper out of the audio path. Kill it BEFORE taking the lock, so a
    // control call stuck on it (which holds its own lock, not this one) returns at once.
    c->active.store (nullptr);
    if (auto old = c->link())
        old->kill();
    {
        std::lock_guard<std::mutex> g (c->linkMutex);
        if (c->current != nullptr)
        {
            c->current->pollExited();
            c->retired.push_back ({ std::move (c->current), c->audioEpoch.load() });
        }
    }
    auto setState = [&] (State s)
    {
        if (c->state.exchange ((int) s) != (int) s)
            notify (c);
    };
    if ((int) times.size() >= kRestartBudget)
    {
        SBX_TRACE ("restart: budget spent (%d in the window) -> stopped", (int) times.size());
        setState (State::stopped);
        return;
    }
    times.push_back (now);
    setState (State::restarting);

    juce::String error;
    auto next = std::shared_ptr<Link> (Link::spawn (c->desc, c->rate.load() > 0 ? c->rate.load() : 44100.0,
                                                    c->block.load() > 0 ? c->block.load() : 512, error));
    SBX_TRACE ("restart%s #%d: spawn %s in %llu ms (pid %d)%s%s", manual ? " (manual)" : "", (int) times.size(),
               next != nullptr ? "ok" : "FAILED", (unsigned long long) ((nowNs() - now) / 1'000'000ull),
               next != nullptr ? (int) next->pid : -1, error.isNotEmpty() ? ": " : "", error.toRawUTF8());
    if (c->dying.load())
        return;
    if (next == nullptr)
    {
        // No helper: watch() tries again on its next pass until the budget is spent.
        if ((int) times.size() >= kRestartBudget) setState (State::stopped);
        return;
    }

    // Restore: the last state chunk, then every cached parameter value (design §5), into
    // the helper only. Nothing here notifies Tracktion, so a restart is never an edit.
    juce::MemoryBlock state;
    juce::String layout;
    bool hasState;
    {
        const juce::ScopedLock sl (c->stateLock);
        state = c->stateCache;
        hasState = c->hasState;
        layout = c->layout;
    }
    if (layout.isNotEmpty())
        Proxy::applyLayout (*next, layout);
    if (hasState && state.getSize() <= kBlobMax)
        next->call (opSetState, kStateTimeoutNs,
                    [&] (Shared& s) { std::memcpy (s.blob, state.getData(), state.getSize()); s.blobSize = (uint32_t) state.getSize(); },
                    [] (Shared&) {});
    for (int i = 0; i < c->numParams; ++i)
        c->pushValue (*next, i, c->cached (i));
    next->call (opApplyParams, kStateTimeoutNs);
    // What the plug-in now reports about itself was caused by the restore, not by the
    // user: mark it seen, so the message thread never forwards it to Tracktion.
    for (int i = 0; i < c->numParams; ++i)
        next->sh->helperParamDirty[i].store (0);
    c->helperParamSeen.store (next->sh->helperParamSeq.load());
    c->processorChangedSeen.store (next->sh->processorChangedSeq.load());
    if (c->nonRealtime.load()) next->postNonRealtime (true);
    if (c->prepared.load()) next->postPrepare (c->rate.load(), juce::jmin (kMaxBlock, c->block.load()));

    c->ignoreHelperUntilNs.store (nowNs() + kReconcileDelayNs);
    c->reconcileAtNs.store (nowNs() + kReconcileDelayNs);
    {
        std::lock_guard<std::mutex> g (c->linkMutex);
        c->current = next;
    }
    c->active.store (next.get());
    // A value set while the helper was being replaced reached only the cache: send the
    // cache once more now that blocks reach the new helper (the latest value wins).
    for (int i = 0; i < c->numParams; ++i)
        c->pushValue (*next, i, c->cached (i));
    c->restarts.fetch_add (1);
    setState (State::running);
}

// Some plug-ins apply a state chunk asynchronously, after the restart's parameter replay.
// Half a second later, whatever still differs from the cache is set again: the replay wins.
void Supervisor::reconcile (Core& c)
{
    auto l = c.link();
    if (l == nullptr || ! l->call (opRepublish, kShortTimeoutNs)) return;
    bool any = false;
    for (int i = 0; i < c.numParams; ++i)
        if (! juce::exactlyEqual (bitsFloat (l->sh->helperParamBits[i].load()), c.cached (i)))
        {
            c.pushValue (*l, i, c.cached (i));
            any = true;
        }
    if (any) l->call (opApplyParams, kShortTimeoutNs);
    for (int i = 0; i < c.numParams; ++i)
        l->sh->helperParamDirty[i].store (0);
    c.helperParamSeen.store (l->sh->helperParamSeq.load());
}

void Supervisor::notify (const std::shared_ptr<Core>& c)
{
    std::weak_ptr<Core> weak = c;
    juce::MessageManager::callAsync ([this, weak]
    {
        if (auto core = weak.lock())
            if (core->owner != nullptr && listener)
                listener (*core->owner);
    });
}

Proxy* asProxy (juce::AudioPluginInstance* p) { return dynamic_cast<Proxy*> (p); }

} // namespace

struct RenderCheck::Impl
{
    uint64_t total = 0;
    std::vector<std::pair<std::weak_ptr<Core>, uint64_t>> per;
};

RenderCheck::RenderCheck() : impl (std::make_unique<Impl>())
{
    impl->total = globalDryBlocks.load();
    for (auto& c : Supervisor::get().all())
        impl->per.push_back ({ c, c->dryBlocks.load() });
}
RenderCheck::~RenderCheck() = default;

juce::String RenderCheck::failure() const
{
    if (globalDryBlocks.load() == impl->total) return {};
    juce::StringArray names;
    for (auto& [weak, before] : impl->per)
        if (auto c = weak.lock(); c != nullptr && c->dryBlocks.load() != before)
            names.addIfNotAlreadyThere (c->desc.name);
    for (auto& c : Supervisor::get().all())   // one created during the render
        if (std::none_of (impl->per.begin(), impl->per.end(), [&] (auto& p) { return p.first.lock() == c; })
            && c->dryBlocks.load() != 0)
            names.addIfNotAlreadyThere (c->desc.name);
    const auto who = names.isEmpty() ? juce::String ("a plug-in") : names.joinIntoString (", ");
    return who + " stopped or fell behind during the render, so the file would have a gap; it was not kept"
               " (the plug-in runs in its own process; Mosh kept running)";
}

namespace
{

std::unique_ptr<juce::AudioPluginInstance> createSandboxed (const juce::PluginDescription& desc, double rate, int block,
                                                            juce::String& error, bool& fallBack)
{
    fallBack = false;
    const auto t0 = nowNs();
    auto link = Link::spawn (desc, rate, block, error);
    SBX_TRACE ("load %s: spawn %s in %llu ms (pid %d)%s%s", desc.name.toRawUTF8(), link != nullptr ? "ok" : "FAILED",
               (unsigned long long) ((nowNs() - t0) / 1'000'000ull), link != nullptr ? (int) link->pid : -1,
               error.isNotEmpty() ? ": " : "", error.toRawUTF8());
    if (link == nullptr)
    {
        // "unsupported" is a limit of the sandbox, not the plug-in: host it as before.
        fallBack = error.startsWith ("unsupported");
        return {};
    }
    Info info;
    if (! info.parse (juce::String::fromUTF8 ((const char*) link->sh->blob, (int) link->sh->blobSize)))
    {
        error = "the plug-in's helper sent an unreadable description";
        return {};
    }
    auto core = std::make_shared<Core>();
    core->desc = desc;
    core->rate.store (rate);
    core->block.store (block);
    core->helperParamSeen.store (link->sh->helperParamSeq.load());
    core->processorChangedSeen.store (link->sh->processorChangedSeq.load());
    auto proxy = std::make_unique<Proxy> (core, info);
    {
        std::lock_guard<std::mutex> g (core->linkMutex);
        core->current = std::shared_ptr<Link> (std::move (link));
        core->active.store (core->current.get());
    }
    {
        const juce::ScopedLock sl (core->stateLock);
        core->layout = layoutToString (proxy->getBusesLayout());
    }
    if (! Supervisor::get().listener && pendingListener)
        Supervisor::get().listener = pendingListener;
    Supervisor::get().add (core);
    return proxy;
}
} // namespace

void installFactory (te::PluginManager& pm)
{
    auto previous = pm.createPluginInstance;
    pm.createPluginInstance = [previous] (const juce::PluginDescription& desc, double rate, int block, juce::String& error)
        -> std::unique_ptr<juce::AudioPluginInstance>
    {
        if (wouldSandbox (desc))
        {
            bool fallBack = false;
            if (auto inst = createSandboxed (desc, rate, block, error, fallBack))
                return inst;
            if (! fallBack)
                return {};   // the plug-in failed or crashed while loading: loadError says why
            error = {};
        }
        if (isFixture (desc))
            return std::make_unique<SandboxFixtureInstance>();
        return previous ? previous (desc, rate, block, error) : nullptr;
    };
}

juce::var describe (juce::AudioPluginInstance* inst)
{
    auto* p = asProxy (inst);
    if (p == nullptr) return {};
    auto& c = p->getCore();
    auto* o = new juce::DynamicObject();
    o->setProperty ("mode", "helper");
    o->setProperty ("state", stateName ((State) c.state.load()));
    o->setProperty ("restarts", c.restarts.load());
    o->setProperty ("dryBlocks", (juce::int64) c.dryBlocks.load());
    if (auto l = c.link(); l != nullptr && ! l->dead.load())
        o->setProperty ("pid", (int) l->pid);
    return juce::var (o);
}

bool isSandboxed (juce::AudioPluginInstance* inst) { return asProxy (inst) != nullptr; }

juce::String restart (juce::AudioPluginInstance* inst)
{
    auto* p = asProxy (inst);
    if (p == nullptr) return "this plug-in is not sandboxed";
    p->getCore().restartRequested.store (true);
    return {};
}

void setStateListener (std::function<void (juce::AudioPluginInstance&)> fn)
{
    pendingListener = fn;
    Supervisor::get().listener = std::move (fn);
}

int helperPidFor (juce::AudioPluginInstance* inst)
{
    auto* p = asProxy (inst);
    if (p == nullptr) return -1;
    auto l = p->getCore().link();
    return l != nullptr ? (int) l->pid : -1;
}

void setPostReadGapMsForTesting (juce::AudioPluginInstance* inst, int ms)
{
    if (auto* p = asProxy (inst))
        if (auto l = p->getCore().link())
            l->sh->testReadGapMs.store ((uint32_t) juce::jlimit (0, 100, ms));
}

#else   // ── not macOS: no sandbox; the factory only adds the fixture ─────────
struct RenderCheck::Impl {};
RenderCheck::RenderCheck() {}
RenderCheck::~RenderCheck() = default;
juce::String RenderCheck::failure() const { return {}; }
void installFactory (te::PluginManager& pm)
{
    auto previous = pm.createPluginInstance;
    pm.createPluginInstance = [previous] (const juce::PluginDescription& desc, double rate, int block, juce::String& error)
        -> std::unique_ptr<juce::AudioPluginInstance>
    {
        if (isFixture (desc))
            return std::make_unique<SandboxFixtureInstance>();
        return previous ? previous (desc, rate, block, error) : nullptr;
    };
}
juce::var describe (juce::AudioPluginInstance*) { return {}; }
bool isSandboxed (juce::AudioPluginInstance*) { return false; }
juce::String restart (juce::AudioPluginInstance*) { return "plug-in sandboxing needs macOS 14.4 or later"; }
void setStateListener (std::function<void (juce::AudioPluginInstance&)>) {}
int helperPidFor (juce::AudioPluginInstance*) { return -1; }
void setPostReadGapMsForTesting (juce::AudioPluginInstance*, int) {}
#endif
} // namespace mosh::sandbox
