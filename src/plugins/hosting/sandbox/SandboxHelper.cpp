#include "SandboxHelper.h"

#if JUCE_MAC
#include "SandboxProtocol.h"
#include "SandboxFixture.h"
#include "SandboxLayout.h"

#include <juce_audio_processors/juce_audio_processors.h>
#include <juce_events/juce_events.h>

#include <mach/mach.h>
#include <mach/mach_time.h>
#include <mach/thread_policy.h>
#include <pthread.h>
#include <sys/event.h>
#include <unistd.h>

#include <atomic>
#include <mutex>
#include <thread>

namespace mosh::sandbox
{
namespace
{
// Set while the helper applies a value or state the HOST sent, so the plug-in's own
// listener callbacks for it are not echoed back as "the plug-in changed this".
std::atomic<int> suppressEcho { 0 };

void makeThreadRealtime (double periodNs)
{
    mach_timebase_info_data_t tb {};
    mach_timebase_info (&tb);
    auto abs = [&] (double ns) { return (uint32_t) (ns * tb.denom / tb.numer); };
    thread_time_constraint_policy_data_t p {};
    p.period = abs (periodNs);
    p.computation = abs (periodNs * 0.5);
    p.constraint = abs (periodNs);
    p.preemptible = 1;
    thread_policy_set (pthread_mach_thread_np (pthread_self()), THREAD_TIME_CONSTRAINT_POLICY,
                       (thread_policy_t) &p, THREAD_TIME_CONSTRAINT_POLICY_COUNT);
}

/** The plug-in's AudioPlayHead: the host copies its position into every block. */
struct HelperPlayHead final : juce::AudioPlayHead
{
    PlayHeadData data {};
    juce::Optional<PositionInfo> getPosition() const override
    {
        if ((data.flags & phValid) == 0)
            return {};
        PositionInfo p;
        p.setIsPlaying ((data.flags & phPlaying) != 0);
        p.setIsRecording ((data.flags & phRecording) != 0);
        p.setIsLooping ((data.flags & phLooping) != 0);
        if (data.flags & phHasSamples) p.setTimeInSamples (data.timeInSamples);
        if (data.flags & phHasSeconds) p.setTimeInSeconds (data.timeInSeconds);
        if (data.flags & phHasBpm)     p.setBpm (data.bpm);
        if (data.flags & phHasTimeSig) p.setTimeSignature (TimeSignature { data.timeSigNum, data.timeSigDen });
        if (data.flags & phHasPpq)     p.setPpqPosition (data.ppqPosition);
        if (data.flags & phHasLastBar) p.setPpqPositionOfLastBarStart (data.ppqLastBar);
        if (data.flags & phHasLoop)    p.setLoopPoints (LoopPoints { data.loopStartPpq, data.loopEndPpq });
        return p;
    }
};

class Helper final : private juce::AudioProcessorParameter::Listener,
                     private juce::AudioProcessorListener
{
public:
    explicit Helper (Shared* s) : sh (s) {}

    int start()
    {
        watchHost();

        juce::String error;
        instance = load (error);
        if (instance == nullptr)
            return fail (error.isNotEmpty() ? error : juce::String ("the plug-in did not load"));

        const int chans = juce::jmax (instance->getTotalNumInputChannels(), instance->getTotalNumOutputChannels());
        if (chans > kMaxChannels)
            return fail ("unsupported: " + juce::String (chans) + " channels");
        params = instance->getParameters();
        if (params.size() > kMaxParams)
            return fail ("unsupported: " + juce::String (params.size()) + " parameters");

        instance->setPlayHead (&playHead);
        for (auto* p : params)
            p->addListener (this);
        instance->addListener (this);

        republish();
        if (! writeInfo())
            return fail ("unsupported: the plug-in's description is too large");

        // The baselines are read HERE, before "ready": once the host sees ready it may post
        // a block or a call at once, and a loop that read its baseline after that would
        // take the request as already served (the call times out, the helper is restarted).
        const uint32_t hostSeq0 = sh->hostSeq.load (std::memory_order_acquire);
        const uint32_t wake0 = sh->wakeSeq.load (std::memory_order_acquire);
        const uint32_t ctrl0 = sh->ctrlSeq.load (std::memory_order_acquire);
        audioThread = std::thread ([this, hostSeq0] { audioLoop (hostSeq0); });
        audioThread.detach();
        controlThread = std::thread ([this, wake0, ctrl0] { controlLoop (wake0, ctrl0); });
        controlThread.detach();

        sh->status.store (statusReady, std::memory_order_release);
        wake (sh->status);
        return 0;
    }

private:
    Shared* sh;
    std::unique_ptr<juce::AudioPluginInstance> instance;
    juce::Array<juce::AudioProcessorParameter*> params;
    HelperPlayHead playHead;
    std::mutex processLock;              // held by a block, and by prepare/reset/layout
    std::atomic<bool> prepared { false };
    std::atomic<uint64_t> lastBlockNs { 0 };
    std::thread audioThread, controlThread;
    juce::AudioPluginFormatManager formats;

    int fail (const juce::String& why)
    {
        std::snprintf (sh->error, sizeof (sh->error), "%s", why.toRawUTF8());
        sh->status.store (statusFailed, std::memory_order_release);
        wake (sh->status);
        return 3;
    }

    // No orphans (design §3): end the moment the Mosh that spawned us is gone.
    void watchHost()
    {
        const pid_t host = (pid_t) sh->hostPid;
        std::thread ([host]
        {
            const int kq = kqueue();
            struct kevent ev;
            EV_SET (&ev, host, EVFILT_PROC, EV_ADD | EV_ENABLE, NOTE_EXIT, 0, nullptr);
            if (kq < 0 || kevent (kq, &ev, 1, nullptr, 0, nullptr) < 0)
            {
                // The host may already be gone (ESRCH): nothing left to serve.
                if (kill (host, 0) != 0) _exit (0);
                for (;;) { sleep (1); if (getppid() != host) _exit (0); }
            }
            struct kevent out;
            while (kevent (kq, nullptr, 0, &out, 1, nullptr) != 1) {}
            _exit (0);
        }).detach();
    }

    std::unique_ptr<juce::AudioPluginInstance> load (juce::String& error)
    {
        juce::PluginDescription desc;
        const auto xml = juce::parseXML (juce::String::fromUTF8 (sh->descriptionXml));
        if (xml == nullptr || ! desc.loadFromXml (*xml))
        {
            error = "the helper could not read the plug-in description";
            return {};
        }
        std::unique_ptr<juce::AudioPluginInstance> inst;
        if (isFixture (desc))
            inst = std::make_unique<SandboxFixtureInstance>();
        else if (desc.pluginFormatName == "VST3")
        {
           #if JUCE_PLUGINHOST_VST3
            formats.addFormat (std::make_unique<juce::VST3PluginFormat>());
            inst = formats.createPluginInstance (desc, sh->sampleRate, sh->maxBlock, error);
           #else
            error = "this build cannot host VST3";
           #endif
        }
        else
            error = "unsupported format: " + desc.pluginFormatName;
        if (inst != nullptr)
            inst->setNonRealtime (false);
        return inst;
    }

    // ── what the host reads once at start-up ─────────────────────────────────
    bool writeInfo()
    {
        juce::XmlElement info ("SANDBOXINFO");
        auto& p = *instance;
        info.setAttribute ("name", p.getName());
        info.setAttribute ("latency", p.getLatencySamples());
        info.setAttribute ("tail", p.getTailLengthSeconds());
        info.setAttribute ("acceptsMidi", p.acceptsMidi());
        info.setAttribute ("producesMidi", p.producesMidi());
        info.setAttribute ("isMidiEffect", p.isMidiEffect());
        info.setAttribute ("currentProgram", p.getCurrentProgram());
        if (auto d = p.getPluginDescription().createXml())
            info.addChildElement (d.release());
        for (int dir = 0; dir < 2; ++dir)
        {
            const bool input = dir == 0;
            for (int i = 0; i < p.getBusCount (input); ++i)
            {
                auto* bus = p.getBus (input, i);
                auto* b = info.createNewChildElement ("BUS");
                b->setAttribute ("input", input);
                b->setAttribute ("name", bus->getName());
                b->setAttribute ("enabledByDefault", bus->isEnabledByDefault());
                b->setAttribute ("default", channelSetToString (bus->getDefaultLayout()));
                b->setAttribute ("current", channelSetToString (bus->getLastEnabledLayout()));
                b->setAttribute ("enabled", bus->isEnabled());
            }
        }
        for (int i = 0; i < p.getNumPrograms(); ++i)
            info.createNewChildElement ("PROGRAM")->setAttribute ("name", p.getProgramName (i));
        for (auto* prm : params)
        {
            auto* e = info.createNewChildElement ("PARAM");
            e->setAttribute ("name", prm->getName (1024));
            e->setAttribute ("label", prm->getLabel());
            e->setAttribute ("default", prm->getDefaultValue());
            e->setAttribute ("steps", prm->getNumSteps());
            e->setAttribute ("discrete", prm->isDiscrete());
            e->setAttribute ("boolean", prm->isBoolean());
            e->setAttribute ("automatable", prm->isAutomatable());
            e->setAttribute ("meta", prm->isMetaParameter());
            e->setAttribute ("inverted", prm->isOrientationInverted());
            e->setAttribute ("category", (int) prm->getCategory());
            e->setAttribute ("states", prm->getAllValueStrings().joinIntoString ("\n"));
            if (auto* withId = dynamic_cast<juce::AudioProcessorParameterWithID*> (prm))
                e->setAttribute ("id", withId->paramID);
            e->setAttribute ("value", prm->getValue());
            e->setAttribute ("text", prm->getCurrentValueAsText());
        }
        const auto text = info.toString (juce::XmlElement::TextFormat().singleLine().withoutHeader());
        const auto bytes = text.getNumBytesAsUTF8();
        if (bytes > kBlobMax)
            return false;
        std::memcpy (sh->blob, text.toRawUTF8(), bytes);
        sh->blobSize = (uint32_t) bytes;
        return true;
    }

    // ── parameters ───────────────────────────────────────────────────────────
    void parameterValueChanged (int index, float newValue) override
    {
        if (suppressEcho.load() > 0 || index < 0 || index >= params.size())
            return;
        sh->helperParamBits[index].store (floatBits (newValue), std::memory_order_relaxed);
        sh->helperParamDirty[index].store (1, std::memory_order_release);
        sh->helperParamSeq.fetch_add (1, std::memory_order_acq_rel);
    }
    void parameterGestureChanged (int, bool) override {}

    void audioProcessorParameterChanged (juce::AudioProcessor*, int, float) override {}
    void audioProcessorChanged (juce::AudioProcessor*, const ChangeDetails& details) override
    {
        if (details.latencyChanged)
            sh->latencySamples.store (instance->getLatencySamples(), std::memory_order_release);
        sh->processorChangedSeq.fetch_add (1, std::memory_order_acq_rel);
    }

    /** Every value as the plug-in has it now; the host reads these after a state load
        or a program change (no dirty flags: the host reads them synchronously). */
    void republish()
    {
        for (int i = 0; i < params.size(); ++i)
            sh->helperParamBits[i].store (floatBits (params[i]->getValue()), std::memory_order_relaxed);
        sh->latencySamples.store (instance->getLatencySamples(), std::memory_order_release);
    }

    /** Applies what the host wrote into its parameter table. Any thread. */
    void applyHostParams()
    {
        static thread_local uint32_t seen = 0;
        const auto seq = sh->hostParamSeq.load (std::memory_order_acquire);
        if (seq == seen)
            return;
        seen = seq;
        ++suppressEcho;
        for (int i = 0; i < params.size(); ++i)
            if (sh->hostParamDirty[i].exchange (0, std::memory_order_acq_rel) != 0)
                params[i]->setValue (bitsFloat (sh->hostParamBits[i].load (std::memory_order_relaxed)));
        --suppressEcho;
    }

    // ── the audio thread ─────────────────────────────────────────────────────
    void audioLoop (uint32_t seen)
    {
        makeThreadRealtime (1.0e9 * sh->maxBlock / juce::jmax (1.0, sh->sampleRate));
        juce::MidiBuffer midi;
        float* chans[kMaxChannels];
        for (int c = 0; c < kMaxChannels; ++c)
            chans[c] = sh->audio + c * kMaxBlock;
        for (;;)
        {
            waitChange (sh->hostSeq, seen, 0);
            seen = sh->hostSeq.load (std::memory_order_acquire);
            {
                std::lock_guard<std::mutex> lock (processLock);
                applyHostParams();
                const int n = juce::jlimit (0, kMaxBlock, sh->numSamples);
                const int nc = juce::jlimit (0, kMaxChannels, sh->numChannels);
                sh->blockProcessed = 0;
                if (prepared.load (std::memory_order_acquire) && n > 0 && nc > 0)
                {
                    sh->blockProcessed = 1;
                    playHead.data = sh->playHead;
                    juce::AudioBuffer<float> buffer (chans, nc, n);
                    midi.clear();
                    if (sh->blockFlags & blockBypassed)
                        instance->processBlockBypassed (buffer, midi);
                    else
                        instance->processBlock (buffer, midi);
                }
            }
            lastBlockNs.store (nowNs(), std::memory_order_relaxed);
            sh->helperSeq.store (seen, std::memory_order_release);
            wake (sh->helperSeq);
        }
    }

    // ── the control thread: posted operations and control calls ─────────────
    // The plug-in itself is only ever called on the message thread (as it would be in
    // Mosh) or the audio thread; this thread only waits and hands work over.
    template <typename Fn>
    void onMessageThread (Fn&& fn)
    {
        juce::WaitableEvent done;
        juce::MessageManager::callAsync ([&fn, &done] { fn(); done.signal(); });
        done.wait (-1);
    }

    void controlLoop (uint32_t wakeSeen, uint32_t ctrlSeen)
    {
        uint32_t prepSeen = 0, resetSeen = 0, releaseSeen = 0, nrtSeen = 0, quitSeen = 0;
        for (;;)
        {
            waitChange (sh->wakeSeq, wakeSeen, nowNs() + 20'000'000ull);
            wakeSeen = sh->wakeSeq.load (std::memory_order_acquire);

            if (sh->quitSeq.load() != quitSeen)
                _exit (0);   // the host never waits on a plug-in's destructor

            // Posted operations, in the order Tracktion issues them. The prepare is read BEFORE
            // the release: a prepare seen here means the release posted ahead of it is seen
            // below too. Read the other way round, a release and a prepare arriving between
            // the two reads ran prepare first, and the release then left the plug-in off.
            const auto prepareWanted = sh->prepareSeq.load (std::memory_order_acquire);
            if (const auto gap = sh->testReadGapMs.load (std::memory_order_relaxed); gap > 0)
                juce::Thread::sleep ((int) gap);
            if (const auto s = sh->releaseSeq.load(); s != releaseSeen)
            {
                releaseSeen = s;
                onMessageThread ([this]
                {
                    std::lock_guard<std::mutex> lock (processLock);
                    prepared.store (false);
                    instance->releaseResources();
                });
            }
            if (const auto s = prepareWanted; s != prepSeen)
            {
                prepSeen = s;
                const double rate = sh->prepareRate;
                const int block = juce::jlimit (1, kMaxBlock, (int) sh->prepareBlock);
                onMessageThread ([this, rate, block]
                {
                    std::lock_guard<std::mutex> lock (processLock);
                    instance->prepareToPlay (rate, block);
                    prepared.store (true);
                });
                sh->preparedAck.store (s, std::memory_order_release);
                wake (sh->preparedAck);
            }
            if (const auto s = sh->resetSeq.load(); s != resetSeen)
            {
                resetSeen = s;
                onMessageThread ([this] { std::lock_guard<std::mutex> lock (processLock); instance->reset(); });
            }
            if (const auto s = sh->nonRealtimeSeq.load (std::memory_order_acquire); s != nrtSeen)
            {
                nrtSeen = s;
                const bool nrt = sh->nonRealtime.load() != 0;
                onMessageThread ([this, nrt] { instance->setNonRealtime (nrt); });
            }

            if (const auto s = sh->ctrlSeq.load (std::memory_order_acquire); s != ctrlSeen)
            {
                ctrlSeen = s;
                onMessageThread ([this] { runControlOp(); });
                sh->ctrlDone.store (s, std::memory_order_release);
                wake (sh->ctrlDone);
            }

            // No blocks are flowing (no audio device, or the transport graph is idle):
            // values the host set still have to reach the plug-in, so its state is right.
            if (nowNs() - lastBlockNs.load (std::memory_order_relaxed) > 20'000'000ull)
                onMessageThread ([this]
                {
                    std::unique_lock<std::mutex> lock (processLock, std::try_to_lock);
                    if (lock.owns_lock())
                        applyHostParams();
                });
        }
    }

    void runControlOp()
    {
        sh->ctrlResult = 0;
        switch (sh->ctrlOp)
        {
            case opGetState:
            {
                { std::lock_guard<std::mutex> lock (processLock); applyHostParams(); }
                juce::MemoryBlock mb;
                instance->getStateInformation (mb);
                if (mb.getSize() > kBlobMax) { sh->ctrlResult = -1; break; }
                sh->blobSize = (uint32_t) mb.getSize();
                if (mb.getSize() > 0)
                    std::memcpy (sh->blob, mb.getData(), mb.getSize());
                break;
            }
            case opSetState:
            {
                ++suppressEcho;
                instance->setStateInformation (sh->blob, (int) juce::jmin<uint32_t> (sh->blobSize, (uint32_t) kBlobMax));
                --suppressEcho;
                republish();
                break;
            }
            case opApplyParams:
            {
                std::lock_guard<std::mutex> lock (processLock);
                applyHostParams();
                republish();
                break;
            }
            case opGetText:
            {
                const int i = sh->ctrlIndex;
                if (i < 0 || i >= params.size()) { sh->ctrlResult = -1; break; }
                const auto t = params[i]->getText (sh->ctrlValue, kTextMax - 1);
                std::snprintf (sh->ctrlText, sizeof (sh->ctrlText), "%s", t.toRawUTF8());
                break;
            }
            case opGetValueForText:
            {
                const int i = sh->ctrlIndex;
                if (i < 0 || i >= params.size()) { sh->ctrlResult = -1; break; }
                sh->ctrlValue = params[i]->getValueForText (juce::String::fromUTF8 (sh->ctrlText));
                break;
            }
            case opCheckLayout:
            case opApplyLayout:
            {
                const auto text = juce::String::fromUTF8 ((const char*) sh->blob, (int) juce::jmin<uint32_t> (sh->blobSize, 65536u));
                const auto layout = layoutFromString (text, instance->getBusCount (true), instance->getBusCount (false));
                if (sh->ctrlOp == opCheckLayout)
                    sh->ctrlResult = instance->checkBusesLayoutSupported (layout) ? 1 : 0;
                else
                {
                    std::lock_guard<std::mutex> lock (processLock);
                    prepared.store (false);
                    instance->releaseResources();
                    sh->ctrlResult = instance->setBusesLayout (layout) ? 1 : 0;
                }
                break;
            }
            case opSetProgram:
                instance->setCurrentProgram (sh->ctrlIndex);
                republish();
                break;
            case opRepublish:
                republish();
                break;
            default:
                sh->ctrlResult = -1;
        }
    }
};

Helper* theHelper = nullptr;   // lives until _exit
} // namespace

int startPluginHost (const juce::StringArray& args)
{
    auto* sh = mapShared (args[1].toRawUTF8(), false);
    if (sh == nullptr)
        return 2;
    // An accessory process: no second Mosh icon in the Dock, no menu bar of its own.
    juce::Process::setDockIconVisible (false);
    theHelper = new Helper (sh);
    return theHelper->start();
}
} // namespace mosh::sandbox

#else
namespace mosh::sandbox
{
int startPluginHost (const juce::StringArray&) { return 2; }
}
#endif
