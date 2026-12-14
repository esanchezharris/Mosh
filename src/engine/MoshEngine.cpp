#include "MoshEngine.h"
#include "audio/CombinedAudioDevice.h"
#include "audio/AudioStallWatchdog.h"
#include "SessionMaintenance.h"
#include "AudioDeviceStartup.h"
#include "SessionPaths.h"
#include "SongRecordings.h"
#include "SourceRef.h"
#include "UndoTrace.h"
#include "state/Migrations.h"
#include "state/ProjectName.h"
#include "state/TakeIdentity.h"
#include "plugins/mixer/TrackMutePlugin.h"
#include "plugins/MoshPluginTypes.h"
#include "plugins/hosting/sandbox/Sandbox.h"
#include "plugins/moshfx/MoshCompressorPlugin.h"
#include "plugins/moshfx/MoshDelayLinePlugins.h"
#include "plugins/moshfx/MoshFourOscPlugin.h"
#include "plugins/moshfx/MoshLowPassPlugin.h"
#include "plugins/moshfx/MoshSamplerPlugin.h"
#include "state/SafeMode.h"
#include "plugins/hosting/SidechainBuses.h"
#include "app/MacMicrophonePermission.h"

#include <atomic>
#include <iostream>
#include <stdexcept>

namespace mosh
{
namespace
{
    // te::InputDeviceInstance keeps its deferred record-status update (recordStatusUpdater)
    // private and offers no way to run it early. An explicit template instantiation is
    // allowed to name a private member, which is what lets startRecord() reach that one
    // AsyncCaller without patching the engine. If Tracktion renames the member this stops
    // compiling, which is the failure we want.
    struct RecordStatusUpdater
    {
        using Member = te::AsyncCaller te::InputDeviceInstance::*;
        friend Member memberPointer (RecordStatusUpdater);
    };

    template <typename Tag, typename Tag::Member member>
    struct ExposeMember
    {
        friend typename Tag::Member memberPointer (Tag) { return member; }
    };

    template struct ExposeMember<RecordStatusUpdater, &te::InputDeviceInstance::recordStatusUpdater>;

    juce::File requireAllocatedDirectory (std::optional<juce::File> directory,
                                          const char* purpose)
    {
        if (! directory)
            throw std::runtime_error (std::string ("Unable to allocate isolated ") + purpose);
        return *directory;
    }

    // AUD-017 — Mosh ALWAYS suppresses the engine's automatic audio-device init and
    // opens the device itself, bounded (openAudioDeviceBounded below). The te::Engine
    // ctor calls Engine::initialise() → DeviceManager::initialise() → JUCE
    // AudioDeviceManager::initialise, which is a SYNCHRONOUS CoreAudio open on the
    // message thread with no timeout: when the HAL wedges it blocks forever, before
    // the window exists, so the user gets a bouncing dock icon and nothing else.
    // Headless/no-audio runs never open a device at all.
    struct MoshEngineBehaviour : te::EngineBehaviour
    {
        bool audio;
        explicit MoshEngineBehaviour (bool a) : audio (a) {}

        // Two jobs. (1) AUD-017 above: never let the engine open the device itself.
        // (2) The ONE hook between Tracktion constructing its PluginManager and
        // registering its own built-in types. Engine::initialise() (tracktion_Engine.cpp,
        // initialise()) does: pluginManager = make_unique<PluginManager>; then
        // `if (engineBehaviour->autoInitialiseDeviceManager()) ...`; then
        // pluginManager->initialise(), which calls createBuiltInType<CompressorPlugin>()
        // among the rest. PluginManager::registerBuiltInType keeps the FIRST
        // registration of a type string and ignores later ones, so registering
        // MoshCompressorPlugin (same xmlTypeName, "compressor") here makes every
        // compressor Mosh creates or loads a metered one (the live gain-reduction rail)
        // while its audio stays Tracktion's. This depends on that Tracktion init order;
        // --selftest ("plugin_meters: compressor") fails if a loaded "compressor" is not
        // a MoshCompressorPlugin, so an engine update that moves the call cannot slip by.
        // The delay, chorus, low/high-pass, 4OSC and sampler shadows below ride the same hook
        // and have the same guard.
        bool autoInitialiseDeviceManager() override
        {
            registerShadowingBuiltIns();
            return false;
        }

        void registerShadowingBuiltIns()
        {
            if (shadowingBuiltInsRegistered)
                return;
            // The Engine ctor adds itself to Engine::getEngines() before initialise(),
            // so the newest engine is the one being constructed. Confirm it is OURS
            // (it owns this behaviour) rather than trusting the list's order.
            const auto engines = te::Engine::getEngines();
            auto* engine = engines.isEmpty() ? nullptr : engines.getLast();
            if (engine == nullptr || &engine->getEngineBehaviour() != this)
                return;
            engine->getPluginManager().createBuiltInType<MoshCompressorPlugin>();
            // Delay and chorus: delay lines sized for set_plugin_state's ceiling on the
            // message thread, so a length/depth change never allocates on the audio
            // thread (src/plugins/moshfx/MoshDelayLinePlugins.h).
            engine->getPluginManager().createBuiltInType<MoshDelayPlugin>();
            engine->getPluginManager().createBuiltInType<MoshChorusPlugin>();
            // Low/high-pass with a selectable slope (6-48 dB/oct); at 12 dB/oct its audio
            // is Tracktion's bit for bit (src/plugins/moshfx/MoshLowPassPlugin.h).
            engine->getPluginManager().createBuiltInType<MoshLowPassPlugin>();
            // The 4OSC synth with a live keys/output entry on the plugin_meters rail; its
            // audio is Tracktion's (src/plugins/moshfx/MoshFourOscPlugin.h).
            engine->getPluginManager().createBuiltInType<MoshFourOscPlugin>();
            // The sampler with a live hits/keys/output entry on the plugin_meters rail; its
            // audio is Tracktion's (src/plugins/moshfx/MoshSamplerPlugin.h).
            engine->getPluginManager().createBuiltInType<MoshSamplerPlugin>();
            shadowingBuiltInsRegistered = true;
        }
        bool shadowingBuiltInsRegistered = false;

        // REC-FOLDER — a take lands in the song's own folder, "<editDir>/<editStem>
        // Recordings/<track>_Take_<n>.<ext>", not loose next to the .mosh file (the
        // default %projectdir% pattern put a song saved in ~/Documents's takes straight into
        // ~/Documents). WaveInputDevice's getDestinationRecordingFileToTry asks this first
        // and falls back to its own pattern on an empty File, so a folder that cannot be
        // made (read-only volume, no edit file yet) still records — where it always did.
        // Called on the message thread when a recording context is prepared, never on the
        // audio thread. Pure naming rules: engine/SongRecordings.h.
        juce::File getFileForNewAudioRecording (te::Track& track, const juce::String& fileExtension) override
        {
            if (! track.edit.editFileRetriever)
                return {};
            const auto folder = mosh::recordings::folderFor (track.edit.editFileRetriever());
            if (folder == juce::File() || ! folder.createDirectory().wasOk() || ! folder.hasWriteAccess())
                return {};
            return mosh::recordings::nextTakeFile (folder, track.getName(), fileExtension);
        }

        bool shouldOpenAudioInputByDefault() override { return false; }
        // No audio → don't enumerate audio I/O device types (avoids the macOS
        // mic-permission prompt on headless/no-audio launches).
        // On macOS the engine registers its own CoreAudio type instead of JUCE's (see
        // the MoshEngine ctor and audio/CombinedAudioDevice.h), so JUCE's must not be
        // added as well.
       #if JUCE_MAC
        bool addSystemAudioIODeviceTypes() override { return false; }
       #else
        bool addSystemAudioIODeviceTypes() override { return audio; }
       #endif

        // PRF-001 — the ONE knob Tracktion's parallel audio graph reads. The engine
        // applies setNumThreads(getNumberOfCPUsToUseForAudio() - 1) in EditPlaybackContext
        // (live) and NodeRenderContext (offline), so this is a genuine, load-bearing
        // preference, NOT a dead toggle. 0 == auto (all cores, the engine default);
        // a positive value clamps to [1..getNumCpus()]. UI value 1 => 0 workers =>
        // single-threaded. Read on the message thread during context build AND under
        // the audio-callback lock by DeviceManager::updateNumCPUs(), so it is atomic.
        std::atomic<int> audioThreads { 0 };
        int getNumberOfCPUsToUseForAudio() override
        {
            const int n = audioThreads.load (std::memory_order_relaxed);
            const int cores = juce::jmax (1, juce::SystemStats::getNumCpus());
            return n > 0 ? juce::jlimit (1, cores, n) : cores;
        }

        // The internal master-bus spectral tap (xmlTypeName moshMasterSpectralTap,
        // see MoshOps::ensureMasterSpectralTap/isInternalMasterPlugin) occupies ONE
        // master-plugin slot invisibly — masterVisibleBoundary() hides it from
        // master.plugins entirely, but it still counts against
        // te::EditLimits::maxNumMasterPlugins (default 4) — Tracktion's
        // PluginList::insertPlugin for every visible load, and ensureMasterSpectralTap
        // enforces the same budget for the tap itself. Without
        // this override, once the tap exists (created lazily the first time
        // transport plays, via emitSpectrum), the user's effective VISIBLE budget
        // silently drops from 4 to 3: the 4th load_master_plugin/load_master_builtin
        // hits PluginList::insertPlugin's `numPlugins >= limits.maxNumMasterPlugins`
        // guard and returns an empty Ptr — a SILENT no-op Tracktion gives no error
        // for, which cmdLoadMasterPlugin/cmdLoadMasterBuiltin didn't check either
        // (see the belt-and-suspenders fix there). +1 keeps the full 4-plugin
        // visible budget regardless of whether the tap has been created yet.
        te::EditLimits getEditLimits() override
        {
            auto limits = te::EngineBehaviour::getEditLimits();
            limits.maxNumMasterPlugins += 1;
            return limits;
        }
    };

    struct MoshPropertyStorage final : te::PropertyStorage
    {
        MoshPropertyStorage (juce::File appDataDirectory,
                             juce::File sessionDirectory,
                             juce::File directory,
                             juce::String tag,
                             bool ownerStorage)
            : te::PropertyStorage ("Mosh"),
              moshDirectory (std::move (appDataDirectory)),
              storageSessionDirectory (std::move (sessionDirectory)),
              prefsDirectory (std::move (directory)),
              uniqueTag (std::move (tag)),
              useOwnerStorage (ownerStorage)
        {
        }

        juce::File getAppPrefsFolder() override
        {
            if (! useOwnerStorage
                && (! mosh::sessionpaths::isContainedWithoutSymlinks (
                        storageSessionDirectory, prefsDirectory)
                    || prefsDirectory.createDirectory().failed()
                    || ! mosh::sessionpaths::isContainedWithoutSymlinks (
                        storageSessionDirectory, prefsDirectory)))
            {
                uniqueTag += "-" + juce::Uuid().toString().substring (0, 8);
                storageSessionDirectory = requireAllocatedDirectory (
                    mosh::sessionpaths::prepareSafetySessionDirectory (
                        moshDirectory, uniqueTag),
                    "settings session");
                prefsDirectory = storageSessionDirectory.getChildFile (
                    "_settings/run-" + uniqueTag);
            }
            if (prefsDirectory.createDirectory().failed())
                throw std::runtime_error ("Unable to create isolated settings directory");
            return prefsDirectory;
        }

        juce::File moshDirectory;
        juce::File storageSessionDirectory;
        juce::File prefsDirectory;
        juce::String uniqueTag;
        bool useOwnerStorage = false;
    };

    /** AUD-017 — the exact JUCE audio setup, opened only in a child process.

        Tracktion's DeviceManager::loadSettings delegates its audio open to these same
        AudioDeviceManager entry points. Passing the complete saved XML preserves the
        device type, names, sample rate, buffer, and channel masks; passing null takes
        the same default-device path. AudioDeviceManager also starts the IO proc, which
        reaches the AudioDeviceStart frame that wedged in the original failure.

        If CoreAudio never returns, the parent terminates this entire process. No
        blocked HAL call or half-initialised device survives in the UI process. */
    struct BoundedDeviceOpen
    {
        std::unique_ptr<juce::XmlElement> setupXml;
        int numInputChannels = 0;
        int numOutputChannels = 0;
        int stallMs = 0;
        juce::String error;

        void run()
        {
            // The test hook sleeps before touching hardware, so the request/argv and
            // timeout branch is reachable on healthy hardware. Without it the failure
            // path could only be "verified" by wedging a real HAL — i.e. not verified.
            if (stallMs > 0)
                juce::Thread::sleep (stallMs);

            juce::AudioDeviceManager manager;
           #if JUCE_MAC
            // The device type the engine itself registers (see the MoshEngine ctor), so a
            // microphone-plus-headphones setup is probed the way it will really be opened:
            // as one private aggregate, not through JUCE's two-device path.
            if (auto type = audio::createCoreAudioTypeWithPrivateAggregates())
                manager.addAudioDeviceType (std::move (type));
           #endif
            error = setupXml != nullptr
                        ? manager.initialise (numInputChannels, numOutputChannels,
                                              setupXml.get(), true)
                        : manager.initialiseWithDefaultDevices (numInputChannels,
                                                                numOutputChannels);
            manager.closeAudioDevice();
        }
    };
}

juce::String audiostartup::runProbeChild (const ProbeRequest& request)
{
    BoundedDeviceOpen job;
    if (! request.useDefaultSetup)
        job.setupXml = juce::XmlDocument::parse (request.setupXml);
    job.numInputChannels = request.numInputChannels;
    job.numOutputChannels = request.numOutputChannels;
    job.stallMs = request.stallMs;
    job.run();
    return job.error;
}

MoshEngine::MoshEngine (bool openAudioDevice, bool freshSession, const juce::String& freshSessionName,
                        bool nestedEngine)
{
    audioOpen = openAudioDevice
                && ! juce::SystemStats::getEnvironmentVariable ("MOSH_NO_AUDIO", {}).isNotEmpty();
    // AUD-017 — remember what was ASKED for. audioOpen can be cleared later by a
    // device that would not open; audioWanted stays true, and it is the flag that
    // separates "degraded, offer a retry" from "headless, never touch hardware".
    audioWanted = audioOpen;

    // Resolve both project and Tracktion-preference storage before constructing the
    // Engine: its constructor may read/write Settings.xml. The GUI keeps the historic
    // ~/Library/Mosh/Settings.xml location; every named harness/audit leaf is isolated.
    const auto explicitSession =
        juce::SystemStats::getEnvironmentVariable ("MOSH_SELFTEST_SESSION", {}).trim();
    const auto uniqueTag = mosh::sessionpaths::processTag();
    const auto sessionLeaf = mosh::sessionpaths::resolveSessionLeaf (
        freshSessionName,
        explicitSession,
        uniqueTag,
        nestedEngine);
    const bool useOwnerSession = ! freshSession
                              && freshSessionName.isEmpty()
                              && explicitSession.isEmpty();
    ownerSession = useOwnerSession;
    const auto moshDir = mosh::sessionpaths::moshDataDirectory (! useOwnerSession);
    session = mosh::sessionpaths::resolveSessionDirectory (
        moshDir, sessionLeaf, uniqueTag, useOwnerSession, explicitSession.isNotEmpty());
    if (session == mosh::sessionpaths::safetySessionDirectory (moshDir, uniqueTag))
        session = requireAllocatedDirectory (
            mosh::sessionpaths::prepareSafetySessionDirectory (moshDir, uniqueTag),
            "safety session");
    bool didResetHarnessSession = false;
    if (freshSession && mosh::sessionpaths::isOwnedHarnessSession (moshDir, session))
    {
        didResetHarnessSession = mosh::sessionpaths::resetOwnedHarnessSession (moshDir, session);
        if (! didResetHarnessSession)
            session = requireAllocatedDirectory (
                mosh::sessionpaths::prepareSafetySessionDirectory (moshDir, uniqueTag),
                "safety session after reset failure");
    }

    if (useOwnerSession)
    {
        if (session.createDirectory().failed())
            throw std::runtime_error ("Unable to create owner session directory");
    }
    if (mosh::sessionpaths::isHarnessSessionDirectory (moshDir, session)
        && ! mosh::sessionpaths::isOwnedHarnessSession (moshDir, session)
        && ! mosh::sessionpaths::createOwnedHarnessSession (moshDir, session))
    {
        session = requireAllocatedDirectory (
            mosh::sessionpaths::prepareSafetySessionDirectory (moshDir, uniqueTag),
            "safety session after harness ownership failure");
    }
    if (mosh::sessionpaths::isAutoSessionDirectory (moshDir, session)
        && ! mosh::sessionpaths::isOwnedAutoSession (moshDir, session)
        && ! mosh::sessionpaths::createOwnedAutoSession (moshDir, session))
    {
        session = requireAllocatedDirectory (
            mosh::sessionpaths::prepareSafetySessionDirectory (moshDir, uniqueTag),
            "safety session after automatic ownership failure");
    }

    if (! useOwnerSession
        && ! mosh::sessionpaths::isOwnedHarnessSession (moshDir, session)
        && ! mosh::sessionpaths::isOwnedAutoSession (moshDir, session))
        throw std::runtime_error ("Isolated session ownership could not be verified");

    const auto propertyStorageDir = requireAllocatedDirectory (
        mosh::sessionpaths::resolvePropertyStorageDir (
            moshDir, session, uniqueTag, useOwnerSession),
        "settings directory");
    if (propertyStorageDir.createDirectory().failed())
        throw std::runtime_error ("Unable to create settings directory");
    const auto propertyStorageSession = useOwnerSession
        ? moshDir
        : propertyStorageDir.getParentDirectory().getParentDirectory();

    // The plugin catalog, its block reasons and the scan pedal follow the same split:
    // the GUI (and the deep scan) own ~/Library/Mosh's copy, every other run keeps its
    // own beside its Settings.xml and only reads the owner's. moshDataDirectory(false)
    // is the exact path PluginHost always used, test root or not.
    const auto pluginState = mosh::sessionpaths::resolvePluginStateDirs (
        mosh::sessionpaths::moshDataDirectory (false), propertyStorageDir,
        useOwnerSession, freshSessionName);
    pluginStateDirectory = pluginState.directory;
    pluginSeedDirectory  = pluginState.seed;

    // 3-arg construction so we can disable auto device-init in no-audio mode
    // (the device opens during the Engine ctor otherwise — 01 §5).
    // te::Engine takes ownership of the behaviour unique_ptr; capture the raw
    // pointer FIRST (PRF-001) so we can mutate its audioThreads atomic later.
    // The Engine outlives every mutation, so this borrowed pointer stays valid.
    auto behaviour = std::make_unique<MoshEngineBehaviour> (audioOpen);
    behaviourPtr = behaviour.get();
    enginePtr = std::make_unique<te::Engine> (
        std::make_unique<MoshPropertyStorage> (
            moshDir, propertyStorageSession, propertyStorageDir, uniqueTag, useOwnerSession),
        std::make_unique<te::UIBehaviour>(),
        std::move (behaviour));

    // macOS: Mosh's CoreAudio type opens "input on one device, output on another" (a
    // laptop's built-in microphone and headphones) as ONE private aggregate device.
    // JUCE's own two-device path adds a FIFO that pays both device latencies a second
    // time, about 38 ms of monitoring delay with a MacBook microphone
    // (audio/CombinedAudioDevice.h). It must be registered before anything asks the
    // device manager for its types, or JUCE would create its default set first.
   #if JUCE_MAC
    if (audioOpen)
        if (auto type = audio::createCoreAudioTypeWithPrivateAggregates())
            enginePtr->getDeviceManager().deviceManager.addAudioDeviceType (std::move (type));
   #endif

    // Register EVERY Mosh-owned plugin type HERE, before this ctor loads the persisted
    // Edit below. PluginHost::initialise runs later, from the MoshOps ctor, and
    // PluginManager::createPlugin drops an unknown type with a log line
    // (tracktion_PluginManager.cpp:461), leaving the <PLUGIN> child orphaned in the tree.
    // CAP-AUT-006 first hit this with the mute gate (a second gate, a dead mute curve);
    // until 2026-10-14 only the gate was registered here, so every relaunch dropped the
    // saved Mosh AutoTune, OTT, Soft Clipper, X-FDBK and master spectral tap
    // (MoshPluginTypes.h). The Engine ctor has already run pluginManager->initialise(),
    // and registerBuiltInType ignores a duplicate type, so PluginHost's pass is a no-op.
    mosh::registerMoshPluginTypes (enginePtr->getPluginManager());

    // Out-of-process hosting (docs/PLUGIN-SANDBOX-DESIGN-2026-12-13.md): Mosh's factory
    // goes in front of Tracktion's before the persisted Edit loads, so every
    // ExternalPlugin instance, a reopened one included, is created through the policy.
    // Under the default "inProcess" setting it changes nothing. The setting is a machine
    // preference in this engine's plug-in state directory (a private one for harness runs).
    {
        mosh::sandbox::HostingMode mode;
        if (mosh::sandbox::parseHostingMode (pluginHostingFile().loadFileAsString().trim(), mode))
            mosh::sandbox::setHostingMode (mode);
        mosh::sandbox::installFactory (enginePtr->getPluginManager());
    }

    // Session directory: a stable per-app-data folder so save/reload round-trips.
    // Each harness run gets its own dir so it can't be polluted by (or clobber) a real
    // GUI session, or another concurrent harness — see freshSession below. Established
    // BEFORE the device init so PRE-001 can restore the persisted device setup from it.
    // freshSessionName is a BASE leaf ("session-selftest", ...); empty means the GUI.
    // resolveSessionLeaf captures MOSH_SELFTEST_SESSION; resolveSessionDirectory then
    // accepts it only inside the marker-owned _harness namespace. Unset overrides still
    // auto-isolate per process. See src/engine/SessionPaths.h.
    if (explicitSession.isEmpty() && mosh::sessionpaths::isAutoIsolatedLeaf (sessionLeaf))
        mosh::sessionpaths::publishLatestPointer (moshDir, freshSessionName, session);
    session.getChildFile ("audio").createDirectory();
    // A2 — latch the prior session's liveness sentinel BEFORE this run overwrites it. Present
    // ⇒ the last GUI session didn't shut down cleanly (crashed). Wiped freshSession dirs
    // (headless harnesses) never have it, so they always read clean.
    uncleanAtStartup = session.getChildFile ("session.running").existsAsFile();
    // FS-T2 — same discipline for the plugin crash breadcrumb: latch it BEFORE this run's
    // load overwrites it. A breadcrumb still on disk means the last launch died WHILE
    // instantiating the plugins it names, so those are the safe-mode suspects.
    {
        const auto crumb = pluginBreadcrumbFile();
        if (crumb.existsAsFile())
            for (auto& n : mosh::safemode::suspectsFromBreadcrumb (crumb.loadFileAsString()))
                pluginSuspectsAtStartup.add (n);
    }
    // gap 2 — reopen the last project on relaunch (GUI path). The harness keeps the fixed
    // session file: a freshSession dir is wiped above, so last-project.json never exists
    // there and startupEditFile() would fall back anyway — we short-circuit it explicitly.
    editPath = freshSession ? defaultSessionEditFile()
                            : startupEditFile();

    if (auto err = openAudioDeviceBounded(); err.isNotEmpty())
    {
        audioError = err;
        // Loud, not DBG: DBG compiles out in Release, and Release is the build a user
        // launches. A degraded start must leave a trace in the log either way.
        std::cerr << "MoshEngine: " << err.toRawUTF8() << "\n";
    }

    // The harness saves + reloads internally; wipe any prior run's persisted edit
    // so it always starts cold and is idempotent across repeated --selftest runs.
    if (didResetHarnessSession)
        editPath.deleteFile();

    bool loadedFromFile = false;
    if (editPath.existsAsFile())
    {
        // Persisted session: load it (tracks/clips/RenderLayers come back).
        // FS-T2 — bracketed: this is the load that a crashing third-party plugin kills, and
        // the breadcrumb it leaves is what makes the next launch able to offer safe mode.
        //
        // AUTO-DEGRADE on a surviving breadcrumb. This cannot be a UI "offer": the sentinel
        // that drives the recovery notice is written AFTER this load (Main.cpp — markSessionRunning
        // follows shell().load()), so a plugin that crashes HERE leaves no sentinel, shows no
        // notice, and re-crashes identically on every relaunch. The user would never reach a
        // window from which to accept any offer. So the second consecutive load attempt goes
        // safe automatically — the browser/Office pattern — and the UI then explains what
        // happened and offers to reopen normally.
        //
        // False-positive cost is deliberately small: force-quitting mid-load also strands a
        // breadcrumb, which costs exactly one read-only launch plus a dismissible notice.
        // The alternative failure — an unbreakable crash loop — is unrecoverable.
        safeModeActive = ! pluginSuspectsAtStartup.isEmpty();
        editPtr = loadEditBracketed (editPath, safeModeActive, nullptr);
        // PRJ-FMT — gate BEFORE the engine uses the Edit (before wireEditResolvers).
        // (A null Edit means an unreadable/invalid state tree; fall through to the safe
        // empty Edit below rather than dereferencing it.)
        auto mr = editPtr != nullptr ? mosh::migrateOrRefuse (editPtr->state)
                                     : mosh::MigrationResult { false, 0, 0, "Project file could not be read." };
        if (mr.ok)
            loadedFromFile = true;
        else
        {
            // Refused: a newer-format file. Fall through to a SAFE empty Edit, record the
            // reason (surfaced via snapshot.session.loadError), and DON'T persist over the
            // newer file — save() is a no-op while loadError is set.
            loadError = mr.error;
            editPtr.reset();
        }
    }

    if (! loadedFromFile)
    {
        // Fresh session (or a refused newer-format file). createEmptyEdit seeds a default
        // audio track; Mosh starts empty so every track is an explicit create_track command
        // (clean undo + gate semantics).
        editPtr = te::createEmptyEdit (*enginePtr, editPath);
        juce::Array<te::AudioTrack*> defaults (te::getAudioTracks (*editPtr));
        for (auto* t : defaults)
            editPtr->deleteTrack (t);

        editPtr->getSceneList();

        if (auto* mm = juce::MessageManager::getInstanceWithoutCreating())
            mm->runDispatchLoopUntil (1);

        editPtr->getUndoManager().clearUndoHistory();
    }
    wireEditResolvers();
    createStallWatchdog();
}

juce::File MoshEngine::logsDir() const
{
    const auto overrideDir = juce::SystemStats::getEnvironmentVariable ("MOSH_LOGS_DIR", {}).trim();
    if (overrideDir.isNotEmpty() && juce::File::isAbsolutePath (overrideDir))
        return juce::File (overrideDir);
    if (ownerSession)
        return mosh::sessionpaths::moshDataDirectory (false).getChildFile ("logs");
    return session.getChildFile ("logs");
}

void MoshEngine::createStallWatchdog()
{
    // Only where a device was asked for: headless runs stay hermetic. A degraded start
    // (the device did not open) still gets one, since Retry can bring the device up later
    // and the heartbeat is simply registered with JUCE's AudioDeviceManager.
    if (! audioWanted || stallWatchdogPtr != nullptr)
        return;

    AudioStallWatchdog::Hooks hooks;
    hooks.isPlaying = [this] { return editPtr != nullptr && editPtr->getTransport().isPlaying(); };
    hooks.positionSeconds = [this]
    {
        if (editPtr == nullptr) return -1.0;
        if (auto* context = editPtr->getCurrentPlaybackContext())
            return context->getPosition().inSeconds();
        return -1.0;
    };
    hooks.pluginChains = [this]
    {
        juce::StringArray lines;
        if (editPtr == nullptr) return lines;
        auto describe = [] (const juce::String& where, const te::Plugin::Array& plugins)
        {
            juce::StringArray names;
            for (auto* p : plugins)
                if (p != nullptr) names.add (p->getName());
            return where + ": " + (names.isEmpty() ? juce::String ("(empty)") : names.joinIntoString (", "));
        };
        lines.add (describe ("Master", editPtr->getMasterPluginList().getPlugins()));
        int index = 0;
        for (auto* track : te::getAudioTracks (*editPtr))
            lines.add (describe ("Track " + juce::String (++index), track->pluginList.getPlugins()));
        return lines;
    };
    hooks.suspects = [this]
    {
        juce::StringArray names;
        if (editPtr == nullptr) return names;
        for (auto* p : te::getAllPlugins (*editPtr, true))
            if (dynamic_cast<te::ExternalPlugin*> (p) != nullptr)
                names.addIfNotAlreadyThere (p->getName());
        return names;
    };
    stallWatchdogPtr = std::make_unique<AudioStallWatchdog> (
        enginePtr->getDeviceManager().deviceManager, logsDir(), std::move (hooks));
}

bool MoshEngine::audioReady() const
{
    auto* device = enginePtr->getDeviceManager().deviceManager.getCurrentAudioDevice();
    return device != nullptr
        && device->isOpen()
        && device->getActiveOutputChannels().countNumberOfSetBits() > 0;
}

juce::String MoshEngine::audioReadinessError() const
{
    if (! audioWanted)
        return "no audio device in this session";
    if (audioReady())
        return {};

    if (auto* device = enginePtr->getDeviceManager().deviceManager.getCurrentAudioDevice())
    {
        const auto deviceError = device->getLastError().trim();
        if (deviceError.isNotEmpty())
            return "Audio device \"" + device->getName() + "\" is unavailable: "
                 + deviceError;
        if (! device->isOpen())
            return "Audio device \"" + device->getName() + "\" is not open";
        if (device->getActiveOutputChannels().countNumberOfSetBits() == 0)
            return "Audio device \"" + device->getName()
                 + "\" has no active output channels";
    }

    if (audioError.isNotEmpty())
        return audioError;
    return juce::String (juce::CharPointer_UTF8 ("Audio unavailable \xe2\x80\x94 no open output device"));
}

MoshEngine::~MoshEngine()
{
    stallWatchdogPtr.reset();   // its hooks read the Edit; its heartbeat is a device callback
    undoTracer.reset();
    if (editPtr != nullptr)
        editPtr->getTransport().stop (false, false);
    editPtr.reset();
    enginePtr.reset();
}

void MoshEngine::ensurePlaybackContext()
{
    if (! audioOpen)
        return;

    // DeviceManager opens CoreAudio before its wave-output list and prepare-to-start
    // work are applied (both are AsyncUpdater tasks). Allocating an Edit context first
    // can therefore bind it to an empty device list: transport says "playing" but the
    // playhead never receives a block. Drain those device updates before allocating or
    // rebuilding the playback context.
    enginePtr->getDeviceManager().dispatchPendingUpdates();
    edit().getTransport().ensureContextAllocated();

    // LAT-001 — (re)decide the measured-latency residual for whatever device/rate is
    // live now. Cheap, idempotent, and the only place it needs to happen: every device
    // switch, retry and buffer-size change funnels through here.
    applyLatencyCalibrationToDevices();

    // One-time: enable the device manager's wave inputs so record-armed tracks
    // actually capture (without setEnabled(true) they exist but stay silent). Never
    // runs headless — guarded by audioOpen — and runs once via the latch. We default
    // monitor mode to automatic (audible only when record-enabled) per RecordingDemo.
    if (! inputsConfigured)
    {
        inputsConfigured = true;
        auto& dm = enginePtr->getDeviceManager();
        for (int i = 0; i < dm.getNumWaveInDevices(); ++i)
            if (auto* wip = dm.getWaveInDevice (i))
            {
                wip->setMonitorMode (te::InputDevice::MonitorMode::automatic);
                wip->setEnabled (true);
            }

        // ── Live MIDI inputs (CTL-001) ──────────────────────────────────────
        // Enable every physical/virtual MIDI input so a controller can drive an
        // ARMED instrument track live (exactly the wave path, just the MIDI device
        // family). Monitor=automatic matches the wave default: the synth only sounds
        // when the track is armed (isLivePlayEnabled() == acceptsInput AND a dest
        // targets the track AND (monitor==on OR (automatic AND recordEnabled))).
        // setEnabled defaults true on the device ctor but loadMidiProps can override
        // it from saved per-device engine props, so we set it unconditionally (a
        // global engine pref via saveProps — correctly NON-undoable, like the wave
        // path). This is the canonical MidiRecordingDemo enable-then-target sequence.
        for (auto& mi : dm.getMidiInDevices())
            if (mi != nullptr)
            {
                mi->setMonitorMode (te::InputDevice::MonitorMode::automatic);
                mi->setEnabled (true);
            }

        // setEnabled(true) on a MIDI device calls dm.rescanMidiDeviceList() which is
        // ASYNC (startTimer(5) -> timerCallback -> applyNewMidiDeviceList). Pump the
        // message loop briefly so the rescan applies and EditPlaybackContext rebuilds
        // its device list BEFORE restartPlayback(), otherwise the new MIDI instances
        // would not yet appear in getAllInputDevices() and the route would race.
        if (auto* mm = juce::MessageManager::getInstanceWithoutCreating())
            mm->runDispatchLoopUntil (30);

        edit().restartPlayback();
    }
}

juce::String MoshEngine::openAudioDeviceBounded()
{
    if (! audioOpen)
        return {};

    const int timeoutMs = audiostartup::timeoutMsFromEnv (
        juce::SystemStats::getEnvironmentVariable ("MOSH_AUDIO_OPEN_TIMEOUT_MS", {}));

    // Probe EXACTLY the setup that is about to be opened for real, or the probe proves
    // nothing: the session's persisted device first (PRE-001), then the engine's own
    // stored setup (what te::DeviceManager::loadSettings reads), else system defaults.
    std::unique_ptr<juce::XmlElement> setupXml;
    if (auto persisted = session.getChildFile ("audio-device.xml"); persisted.existsAsFile())
    {
        auto loaded = audiostartup::loadBoundedDeviceSetup (persisted);
        if (! loaded.valid)
        {
            audioOpen = false;
            return juce::String (juce::CharPointer_UTF8 ("The saved audio device setup is invalid or too large. Running "
                   "WITHOUT audio \xe2\x80\x94 playback and recording are off. Reset the "
                   "audio device, then press Retry."));
        }
        setupXml = std::move (loaded.xml);
    }
    if (setupXml == nullptr)
        setupXml = enginePtr->getPropertyStorage().getXmlProperty (te::SettingID::audio_device_setup);

    const auto requestedOutput = juce::SystemStats::getEnvironmentVariable (
        "MOSH_AUDIO_OUTPUT_DEVICE", {}).trim();
    const auto requestedInput = juce::SystemStats::getEnvironmentVariable (
        "MOSH_AUDIO_INPUT_DEVICE", {}).trim();
    if (requestedOutput.isNotEmpty() || requestedInput.isNotEmpty())
    {
        if (setupXml == nullptr)
            setupXml = std::make_unique<juce::XmlElement> ("DEVICESETUP");
        setupXml->setAttribute ("deviceType", audiostartup::probeDeviceTypeName());
        if (requestedOutput.isNotEmpty())
            setupXml->setAttribute ("audioOutputDeviceName", requestedOutput);
        if (requestedInput.isNotEmpty())
            setupXml->setAttribute ("audioInputDeviceName", requestedInput);
    }

    preferredInputDeviceName = audiostartup::inputNameFromSetup (setupXml.get());
    auto launchSetup = audiostartup::outputOnlySetup (setupXml.get());
    const auto label = audiostartup::deviceLabel (launchSetup.get());
    const int numIn  = 0;
    const int numOut = te::DeviceManager::defaultNumChannelsToOpen;

    const auto nonce = juce::Uuid().toString();
    const auto probeArguments = audiostartup::probeChildArguments (
        juce::File::getSpecialLocation (juce::File::currentExecutableFile),
        nonce,
        launchSetup.get(),
        numIn,
        numOut,
        juce::SystemStats::getEnvironmentVariable ("MOSH_AUDIO_OPEN_STALL_MS", {})
            .trim().getIntValue());

    if (probeArguments.isEmpty())
    {
        audioOpen = false;
        return juce::String (juce::CharPointer_UTF8 ("The saved audio device setup is invalid or too large. Running WITHOUT "
               "audio \xe2\x80\x94 playback and recording are off. Reset the audio device, then "
               "press Retry."));
    }

    const auto probe = audiostartup::runProbeProcess (probeArguments, timeoutMs);
    if (probe.status == audiostartup::ProbeProcessStatus::failedToStart)
    {
        audioOpen = false;
        return "Audio device " + label + juce::String (juce::CharPointer_UTF8 (" could not start the safety probe. "
               "Running WITHOUT audio \xe2\x80\x94 playback and recording are off. Press Retry."));
    }

    // Per device, not per run: the user may pick another output by hand after this, and
    // that one's unplug / replug must still be restored (audio/OutputRoute.h TimedOutOutputs).
    const auto launchOutput = launchSetup != nullptr
        ? launchSetup->getStringAttribute ("audioOutputDeviceName") : juce::String();
    if (probe.status == audiostartup::ProbeProcessStatus::timedOut)
    {
        timedOutOutputs.timedOut (launchOutput);
        audioOpen = false;
        return audiostartup::timeoutMessage (label, timeoutMs);
    }

    if (probe.status == audiostartup::ProbeProcessStatus::failedToTerminate)
    {
        audioOpen = false;
        return "Audio device " + label + juce::String (juce::CharPointer_UTF8 (" safety probe could not be terminated. "
               "Running WITHOUT audio \xe2\x80\x94 playback and recording are off. Press Retry."));
    }

    const auto response = audiostartup::parseProbeResponse (probe.output, nonce);
    const bool exitMatches = (probe.exitCode == 0) == response.error.isEmpty();
    if (! response.valid || ! exitMatches)
    {
        audioOpen = false;
        return "Audio device " + label + juce::String (juce::CharPointer_UTF8 (" safety probe exited without a valid result. "
               "Running WITHOUT audio \xe2\x80\x94 playback and recording are off. Press Retry."));
    }

    if (response.error.isNotEmpty())
    {
        audioOpen = false;
        return "Audio device " + label + " could not open: " + response.error
             + juce::String (juce::CharPointer_UTF8 (". Running WITHOUT audio \xe2\x80\x94 playback and recording are off. Press Retry."));
    }

    timedOutOutputs.opened (launchOutput);   // it answers now (a Retry after an earlier stall)

    // The HAL answered within the bound, so the real open is safe to do inline, exactly
    // where Tracktion has always done it (message thread, all its device bookkeeping in
    // the order it expects). Residual risk is the millisecond gap between probe and
    // open; the failure this guards against was persistent (reproducible 3/3, >63s), so
    // the probe catches it.
    if (launchSetup != nullptr)
        enginePtr->getPropertyStorage().setXmlProperty (
            te::SettingID::audio_device_setup, *launchSetup);
    enginePtr->getDeviceManager().initialise (numIn, numOut);

    // Tracktion schedules its first MIDI-device inventory a few milliseconds after
    // initialise(). If an Edit starts before that inventory lands, the scan's global
    // transport restart can replace a newly-playing graph and leave TransportState
    // latched at `playing` while the playhead is stopped. Drain only this initial
    // startup work before an Edit exists; periodic hot-plug scans remain enabled.
    if (auto* mm = juce::MessageManager::getInstanceWithoutCreating())
        mm->runDispatchLoopUntil (50);
    enginePtr->getDeviceManager().dispatchPendingUpdates();

    if (! audioReady())
    {
        audioOpen = false;
        return audioReadinessError();
    }

    return {};
}

juce::String MoshEngine::probeOutputOpen (const juce::String& outputName)
{
    if (! audioWanted || outputName.isEmpty())
        return "no audio output to probe";

    auto& manager = enginePtr->getDeviceManager().deviceManager;
    auto probeSetup = audiostartup::outputOnlySetup (
        std::unique_ptr<juce::XmlElement> (manager.createStateXml()).get());
    if (probeSetup == nullptr)
        probeSetup = std::make_unique<juce::XmlElement> ("DEVICESETUP");
    probeSetup->setAttribute ("audioOutputDeviceName", outputName);

    const int timeoutMs = audiostartup::timeoutMsFromEnv (
        juce::SystemStats::getEnvironmentVariable ("MOSH_AUDIO_OPEN_TIMEOUT_MS", {}));
    const auto nonce = juce::Uuid().toString();
    const auto arguments = audiostartup::probeChildArguments (
        juce::File::getSpecialLocation (juce::File::currentExecutableFile),
        nonce,
        probeSetup.get(),
        0,
        te::DeviceManager::defaultNumChannelsToOpen,
        juce::SystemStats::getEnvironmentVariable ("MOSH_AUDIO_OPEN_STALL_MS", {})
            .trim().getIntValue());
    if (arguments.isEmpty())
        return "The audio output setup is invalid or too large";

    const auto probe = audiostartup::runProbeProcess (arguments, timeoutMs);
    if (probe.status == audiostartup::ProbeProcessStatus::failedToStart)
        return "The audio output safety probe could not start";
    if (probe.status == audiostartup::ProbeProcessStatus::timedOut)
    {
        timedOutOutputs.timedOut (outputName);
        return "Audio output \"" + outputName + "\" did not open within "
             + juce::String (timeoutMs / 1000.0, 1) + "s";
    }
    if (probe.status == audiostartup::ProbeProcessStatus::failedToTerminate)
        return "The audio output safety probe could not be terminated";

    const auto response = audiostartup::parseProbeResponse (probe.output, nonce);
    const bool exitMatches = (probe.exitCode == 0) == response.error.isEmpty();
    if (! response.valid || ! exitMatches)
        return "The audio output safety probe exited without a valid result";
    if (response.error.isNotEmpty())
        return "Audio output \"" + outputName + "\" could not open: " + response.error;
    return {};
}

juce::String MoshEngine::retryAudioDevice()
{
    // AUD-017 recovery. Only meaningful in the degraded state: audio was WANTED for
    // this session but the device never opened. Headless sessions (audioWanted false)
    // never touch hardware here — that is what keeps --selftest hermetic.
    if (! audioWanted)
        return "no audio device in this session";
    if (audioReady())
        return {};   // already up; nothing to retry

    audioOpen = true;             // re-arm so openAudioDeviceBounded will run
    audioError = {};
    if (auto err = openAudioDeviceBounded(); err.isNotEmpty())
    {
        audioError = err;         // openAudioDeviceBounded already cleared audioOpen
        return err;
    }

    ensurePlaybackContext();
    return {};
}

void MoshEngine::adoptOpenedAudioDevice()
{
    if (! audioReady()) return;
    audioOpen = true;
    audioError = {};                // the banner clears on the next snapshot
    ensurePlaybackContext();
}

void MoshEngine::startRecord()
{
    for (auto* instance : edit().getAllInputDevices())
        if (instance != nullptr)
            (instance->*memberPointer (RecordStatusUpdater {})).handleUpdateNowIfNeeded();

    edit().getTransport().record (false);
}

juce::String MoshEngine::activateAudioInput (const juce::String& requestedInputName)
{
    if (! audioWanted || ! audioReady())
        return audioReadinessError();

    auto& manager = enginePtr->getDeviceManager().deviceManager;
    auto setup = manager.getAudioDeviceSetup();
    if (setup.inputDeviceName.isNotEmpty()
        && ! setup.inputChannels.isZero()
        && (requestedInputName.isEmpty() || setup.inputDeviceName == requestedInputName))
        return {};

    juce::String inputName;
    if (auto* type = manager.getCurrentDeviceTypeObject())
    {
        type->scanForDevices();
        const auto names = type->getDeviceNames (true);
        inputName = audiostartup::inputNameForActivation (
            requestedInputName, preferredInputDeviceName, names,
            type->getDefaultDeviceIndex (true));
    }
    else
    {
        inputName = requestedInputName.isNotEmpty() ? requestedInputName
                                                    : preferredInputDeviceName;
    }

    if (inputName.isEmpty())
        return "No audio input device is available";

    if (const auto permissionError = mac::microphonePermissionError (
            mac::requestMicrophonePermission()); permissionError.isNotEmpty())
        return permissionError;

    auto probeSetup = std::unique_ptr<juce::XmlElement> (manager.createStateXml());
    if (probeSetup == nullptr)
        probeSetup = std::make_unique<juce::XmlElement> ("DEVICESETUP");
    probeSetup->setAttribute ("audioInputDeviceName", inputName);
    const auto inputChannels = audiostartup::inputChannelMaskForOpen (
        te::DeviceManager::defaultNumChannelsToOpen);
    probeSetup->setAttribute ("audioDeviceInChans", inputChannels.toString (2));

    const int timeoutMs = audiostartup::timeoutMsFromEnv (
        juce::SystemStats::getEnvironmentVariable ("MOSH_AUDIO_OPEN_TIMEOUT_MS", {}));
    const auto nonce = juce::Uuid().toString();
    const auto arguments = audiostartup::probeChildArguments (
        juce::File::getSpecialLocation (juce::File::currentExecutableFile),
        nonce,
        probeSetup.get(),
        te::DeviceManager::defaultNumChannelsToOpen,
        te::DeviceManager::defaultNumChannelsToOpen,
        juce::SystemStats::getEnvironmentVariable ("MOSH_AUDIO_INPUT_OPEN_STALL_MS", {})
            .trim().getIntValue());
    if (arguments.isEmpty())
        return "The selected audio input setup is invalid or too large";

    const auto probe = audiostartup::runProbeProcess (arguments, timeoutMs);
    if (probe.status == audiostartup::ProbeProcessStatus::failedToStart)
        return "The audio input safety probe could not start";
    if (probe.status == audiostartup::ProbeProcessStatus::timedOut)
        return "Audio input \"" + inputName + "\" did not open within "
             + juce::String (timeoutMs / 1000.0, 1)
             + "s. Playback remains available, but recording input is off.";
    if (probe.status == audiostartup::ProbeProcessStatus::failedToTerminate)
        return "The audio input safety probe could not be terminated";

    const auto response = audiostartup::parseProbeResponse (probe.output, nonce);
    const bool exitMatches = (probe.exitCode == 0) == response.error.isEmpty();
    if (! response.valid || ! exitMatches)
        return "The audio input safety probe exited without a valid result";
    if (response.error.isNotEmpty())
        return "Audio input \"" + inputName + "\" could not open: " + response.error;

    setup.inputDeviceName = inputName;
    setup.inputChannels = inputChannels;
    setup.useDefaultInputChannels = false;
    if (const auto error = manager.setAudioDeviceSetup (setup, true); error.isNotEmpty())
        return error;

    preferredInputDeviceName = inputName;
    std::cerr << "[audio] input on: "
              << audio::describeOpenDevice (manager.getCurrentAudioDevice(), inputName, setup.outputDeviceName) << std::endl;
    enginePtr->getDeviceManager().rescanWaveDeviceList();
    if (auto* mm = juce::MessageManager::getInstanceWithoutCreating())
        mm->runDispatchLoopUntil (50);

    inputsConfigured = false;
    ensurePlaybackContext();
    if (auto stateXml = std::unique_ptr<juce::XmlElement> (manager.createStateXml()))
        stateXml->writeTo (session.getChildFile ("audio-device.xml"));
    return {};
}
// ── LAT-001 — measured round-trip latency calibration ─────────────────────────────
void MoshEngine::loadLatencyCalibrationIfNeeded()
{
    if (calibrationLoaded) return;
    calibrationLoaded = true;
    calibration.reset();
    const auto file = latencyCalibrationFile();
    if (! file.existsAsFile()) return;
    // Fails closed: a malformed or out-of-band record is ignored, not "repaired".
    calibration = latency::CalibrationRecord::fromVar (juce::JSON::parse (file));
}

std::optional<latency::CalibrationRecord> MoshEngine::latencyCalibration()
{
    loadLatencyCalibrationIfNeeded();
    return calibration;
}

void MoshEngine::setLatencyCalibration (const latency::CalibrationRecord& record)
{
    loadLatencyCalibrationIfNeeded();
    calibration = record;
    latencyCalibrationFile().replaceWithText (juce::JSON::toString (record.toVar()));
    applyLatencyCalibrationToDevices();
}

void MoshEngine::clearLatencyCalibration()
{
    loadLatencyCalibrationIfNeeded();
    calibration.reset();
    latencyCalibrationFile().deleteFile();
    applyLatencyCalibrationToDevices();
}

juce::int64 MoshEngine::deviceReportedLatencySamples() const
{
    if (enginePtr == nullptr) return 0;
    if (auto* device = enginePtr->getDeviceManager().deviceManager.getCurrentAudioDevice())
        return (juce::int64) device->getInputLatencyInSamples() + (juce::int64) device->getOutputLatencyInSamples();
    return 0;
}

void MoshEngine::applyLatencyCalibrationToDevices()
{
    loadLatencyCalibrationIfNeeded();
    calibrationApplied   = false;
    calibrationStale     = false;
    calibrationAppliedMs = 0.0;
    if (! audioOpen || enginePtr == nullptr) return;

    auto& dm = enginePtr->getDeviceManager();
    auto* device = dm.deviceManager.getCurrentAudioDevice();
    if (device == nullptr) return;

    double residual = 0.0;
    if (calibration.has_value())
    {
        const auto setup = dm.deviceManager.getAudioDeviceSetup();
        if (latency::isHonored (*calibration, device->getCurrentSampleRate(),
                                setup.inputDeviceName, setup.outputDeviceName))
        {
            residual = latency::residualMs (*calibration, deviceReportedLatencySamples());
            calibrationApplied   = true;
            calibrationAppliedMs = residual;
        }
        else
        {
            calibrationStale = true;
        }
    }

    // Always push explicitly — 0 when nothing is honoured — so Tracktion's own persisted
    // per-device adjustMs (which Mosh never exposes) can never silently win.
    for (int i = 0; i < dm.getNumWaveInDevices(); ++i)
        if (auto* wip = dm.getWaveInDevice (i))
            if (! wip->isTrackDevice())
                wip->setRecordAdjustmentMs (residual);
}

juce::File MoshEngine::generateTestTone (double seconds, double freqHz, const juce::String& name)
{
    auto file = session.getChildFile ("audio")
                    .getChildFile (name.isEmpty() ? "tone" : name)
                    .withFileExtension ("wav");
    file.deleteFile();

    const double sampleRate = 44100.0;
    const int    numSamples = (int) (seconds * sampleRate);
    const int    numChannels = 2;

    juce::AudioBuffer<float> buffer (numChannels, numSamples);
    const double inc = juce::MathConstants<double>::twoPi * freqHz / sampleRate;
    double phase = 0.0;
    for (int i = 0; i < numSamples; ++i)
    {
        // Gentle fade in/out so loops don't click.
        const double env = juce::jmin (1.0, juce::jmin (i, numSamples - i) / (0.01 * sampleRate));
        const auto s = (float) (std::sin (phase) * 0.25 * env);
        buffer.setSample (0, i, s);
        buffer.setSample (1, i, s);
        phase += inc;
    }

    juce::WavAudioFormat wav;
    if (auto out = std::unique_ptr<juce::FileOutputStream> (file.createOutputStream()))
    {
        if (auto writer = std::unique_ptr<juce::AudioFormatWriter> (
                wav.createWriterFor (out.get(), sampleRate, (unsigned) numChannels, 24, {}, 0)))
        {
            out.release();                          // writer owns the stream now
            writer->writeFromAudioSampleBuffer (buffer, 0, numSamples);
        }
    }
    return file;
}

// PRJ-FMT — stamp the current project format version on the MOSH_PROJECT node so on-disk
// files are always current. Written without the undo manager (a format stamp, like the
// other MOSH_PROJECT preferences). Idempotent.
void MoshEngine::stampFormatVersion()
{
    mosh::stampFormatVersion (editPtr->state);
}

bool MoshEngine::save()
{
    if (beforePersist) beforePersist();
    // PRJ-FMT — a refused (newer-format) project is loaded READ-ONLY: never overwrite the
    // newer file on disk with this build's fallback/empty Edit. Saving resumes only once a
    // different project is loaded (which clears loadError).
    if (loadError.isNotEmpty())
        return false;

    // FS-T2 — a SAFE-MODE Edit is loaded READ-ONLY for exactly the same reason: its
    // third-party plugin nodes were scrubbed so the project could open at all, so the
    // in-memory Edit is deliberately NOT what the user authored. Persisting it — and the
    // 30s auto-save timer would, silently, within half a minute of opening — would strip
    // every VST/AU from their project file. That is the data loss this whole lane exists to
    // prevent, so safe mode never writes. Saving resumes once a normal load succeeds.
    if (safeModeActive)
        return false;

    stampFormatVersion();                  // PRJ-FMT — always current on disk
    const bool ok = te::EditFileOperations (edit()).save (false, true, false);
    if (ok)
    {
        dirty = false;                     // on-disk now matches in-memory (gap 1)
        // A3 — the saved Edit now supersedes the crash-recovery journal's unsaved tail, so
        // clear it. Every save path funnels here, so this is the single truncation point.
        // (MoshOps reads the journal into memory at startup BEFORE any save, so this never
        // races recovery.) A render/replay is in progress ⇒ recover_session truncates AFTER.
        session.getChildFile ("recovery-journal.jsonl").deleteFile();
    }
    return ok;
}

// gap 1 — unsaved-changes flag. markDirty on every mutation; cleared on a successful
// save; saveIfDirty is what the GUI auto-save timer + save-on-quit call.
void MoshEngine::markDirty() { dirty = true; }
bool MoshEngine::isDirty() const { return dirty; }
bool MoshEngine::saveIfDirty() { return dirty ? save() : false; }

// A2 — liveness sentinel. Written once the GUI window is live; deleted last on a clean quit.
// Its presence at the next launch (captured by uncleanAtStartup in the ctor) means the prior
// session crashed. A plain empty file — its mere existence is the signal.
void MoshEngine::markSessionRunning()  { session.getChildFile ("session.running").create(); }
void MoshEngine::clearSessionRunning() { session.getChildFile ("session.running").deleteFile(); }

// ─── FS-T2 — plugin-crash safe mode ────────────────────────────────────────────────────
//
// The breadcrumb lives beside the sentinel, under the session dir (never ~/Documents).
juce::File MoshEngine::pluginBreadcrumbFile() const
{
    return session.getChildFile ("plugin-loading.json");
}

void MoshEngine::clearPluginCrashSuspects()
{
    pluginSuspectsAtStartup.clear();
    pluginBreadcrumbFile().deleteFile();
}

// The ONE load-from-file path. Replicates te::loadEditFromFile(engine, file)'s own two-step
// (tracktion_EditFileOperations.cpp:507-511 — load the state, then createEdit with a file
// retriever so save() still binds to `file`) so that non-safe-mode behaviour is unchanged;
// the additions are the breadcrumb bracket and the optional scrub.
//
// Threading: this runs on the message/load thread only (ctor, reload, open_project). It
// touches the filesystem, so it must never be reachable from applyToBuffer or any other RT
// path — and it is not: no audio callback calls into Edit loading.
std::unique_ptr<te::Edit> MoshEngine::loadEditBracketed (const juce::File& file, bool safeMode, int* scrubbed)
{
    auto editState = te::loadEditFromFile (*enginePtr, file, te::ProjectItemID{});
    if (! editState.isValid())
        return {};

    if (safeMode)
    {
        const int n = mosh::safemode::scrubThirdPartyPlugins (editState);
        if (scrubbed != nullptr) *scrubbed = n;
        // Nothing to bracket: the plugins that could crash the load are gone.
        pluginBreadcrumbFile().deleteFile();
    }
    else
    {
        // Record what we are ABOUT to instantiate. If the process dies inside createEdit
        // below, this file is the only evidence of which plugins were being brought up.
        const auto plugins = mosh::safemode::collectThirdPartyPlugins (editState);
        if (! plugins.empty())
            pluginBreadcrumbFile().replaceWithText (mosh::safemode::makeBreadcrumb (plugins));
        else
            pluginBreadcrumbFile().deleteFile();
    }

    auto id = te::ProjectItemID::fromProperty (editState, te::IDs::projectID);
    if (! id.isValid())
        id = te::ProjectItemID::createNewID (0);

    auto ed = te::Edit::createEdit (te::Edit::Options
    {
        *enginePtr,
        editState,
        id,
        te::Edit::forEditing,
        nullptr,
        te::Edit::getDefaultNumUndoLevels(),
        [file] { return file; },
        {}
    });

    // Projects saved before the sidechain fix store their plugins' key inputs enabled, and
    // Tracktion restores that layout. A reopened Waves C1 gate happened to key from its own
    // input anyway (only a FRESH load keyed from the silent bus, measured 2026-10-14), but
    // another plugin may honour the stored layout, and every instance should be in the same
    // state whether it was just loaded or reopened. Same normalisation as load_plugin
    // (SidechainBuses.h); never an undo step.
    if (ed != nullptr && ! safeMode)
        mosh::sidechain::disableUnroutedInputs (*ed);

    // Survived the load — the breadcrumb has done its job. Deleting it here (not on quit)
    // is what makes it a LOAD-time pedal: a crash later in the session is the sentinel's
    // business and must not be misattributed to a plugin.
    pluginBreadcrumbFile().deleteFile();
    return ed;
}

juce::String MoshEngine::reloadInSafeMode (int* pluginsSkipped)
{
    // Do NOT save() first: the live Edit may be a half-loaded casualty of the crash, and
    // persisting it over the user's project is precisely the loss this lane exists to
    // prevent. Read the file as it stands.
    int skipped = 0;
    auto fresh = loadEditBracketed (editPath, true, &skipped);
    if (fresh == nullptr)
        return "Project file could not be read.";

    auto mr = mosh::migrateOrRefuse (fresh->state);
    if (! mr.ok) return mr.error;          // newer-format file: keep the current Edit
    loadError.clear();

    editPtr->getTransport().stop (false, false);
    editPtr->getTransport().freePlaybackContext();
    editPtr = std::move (fresh);
    wireEditResolvers();
    dirty = false;                          // freshly loaded from disk
    safeModeActive = true;                  // READ-ONLY from here: save() must not strip the plugins

    if (pluginsSkipped != nullptr) *pluginsSkipped = skipped;
    // The offer has been taken; stop advertising it. The suspect (if unambiguous) is
    // quarantined by the MoshOps command via block_plugin — the existing lever.
    pluginSuspectsAtStartup.clear();
    return {};
}

// gap 2 — reopen-last-project. last-project.json = { "last": <abs>, "recent": [<abs>…] }
// in the session dir. The recent list is newest-first, deduped, capped at 10.
void MoshEngine::rememberProject (const juce::File& file)
{
    const auto path = file.getFullPathName();
    auto jsonFile = session.getChildFile ("last-project.json");

    juce::Array<juce::var> recent;
    recent.add (path);                                  // newest first
    if (auto prev = juce::JSON::parse (jsonFile); prev.isObject())
        if (auto* arr = prev.getProperty ("recent", juce::var()).getArray())
            for (auto& p : *arr)
                if (p.toString() != path && recent.size() < 10)
                    recent.add (p);

    auto* o = new juce::DynamicObject();
    o->setProperty ("last", path);
    o->setProperty ("recent", recent);
    jsonFile.replaceWithText (juce::JSON::toString (juce::var (o)));
}

juce::File MoshEngine::defaultSessionEditFile() const
{
    return projectname::resolveSessionEditFile (session);
}

juce::File MoshEngine::startupEditFile() const
{
    const auto fallback = defaultSessionEditFile();
    if (auto j = juce::JSON::parse (session.getChildFile ("last-project.json")); j.isObject())
    {
        const auto last = j.getProperty ("last", juce::var()).toString();
        if (last.isNotEmpty() && juce::File (last).existsAsFile())
            return juce::File (last);
    }
    return fallback;
}

juce::var MoshEngine::recentProjects() const
{
    juce::Array<juce::var> out;
    if (auto j = juce::JSON::parse (session.getChildFile ("last-project.json")); j.isObject())
        if (auto* arr = j.getProperty ("recent", juce::var()).getArray())
            for (auto& p : *arr)
            {
                juce::File f (p.toString());
                if (f.existsAsFile())
                {
                    auto* e = new juce::DynamicObject();
                    e->setProperty ("path", f.getFullPathName());
                    e->setProperty ("name", f.getFileNameWithoutExtension());
                    out.add (juce::var (e));
                }
            }
    return out;
}

namespace
{
    // gap 3 — the Edit's filePathResolver, against an explicit edit file. wireEditResolvers
    // binds it to the live editPath; consolidateAudioInto also needs it against the edit a
    // Save As is LEAVING (the resolver has already been re-pointed at the new file by then).
    juce::File resolveAgainstEdit (const juce::File& editFile, const juce::String& path)
    {
        if (juce::File::isAbsolutePath (path))
            return juce::File (path);

        // Resolve a relative ref against the edit file's directory. NOTE the asymmetry we
        // must absorb: Tracktion's setToDirectFileReference (used by relink_clip /
        // mp_commit_track / consolidateAudioInto) stores the string via
        // getRelativePathFrom(editFileRetriever()), and getRelativePathFrom treats the
        // edit *file* path as a *directory* — so it emits one extra "../" (e.g.
        // "../audio/by-hash/<sha>.wav" rather than "audio/by-hash/<sha>.wav"). Resolving
        // that against the file's parent then lands one level too high → a NON-EXISTENT
        // path → the clip reads as source-missing and the offline render HANGS
        // (RenderTask -> getNodes -> ArrangerLauncherSwitchingNode). This was the
        // "export hangs on a multiplayer-consolidated audio clip" bug. So resolve against
        // the parent first (legacy / already-correct refs), then fall back to the
        // edit-file-as-directory base (which matches how the string was computed).
        // (Aside: the WRITE side — setToDirectFileReference on an unsaved edit — trips a
        // Debug-only jassert in Tracktion's findPathFromFile; benign, fires in Debug only,
        // and is the very condition this resolver heals at read time.)
        if (auto byParent = editFile.getParentDirectory().getChildFile (path); byParent.existsAsFile())
            return byParent;
        if (auto byEditAsDir = editFile.getChildFile (path); byEditAsDir.existsAsFile())
            return byEditAsDir;
        return editFile.getParentDirectory().getChildFile (path);   // unchanged default for a genuinely-missing source
    }
}

// gap 3 — portable audio references. Set on every (re)wire of the Edit so relative paths
// resolve against the .tracktionedit's directory and absolute (legacy / external) paths
// resolve as-is. With both this and editFileRetriever set (and the edit file on disk),
// Tracktion stores audio refs RELATIVE to the edit — the precondition for portability.
void MoshEngine::wireEditResolvers()
{
    // Skill Foundry Slice B, Task 1 — stable take identity (state/TakeIdentity.h). This is
    // the ONE chokepoint every edit-adoption path already calls (ctor cold start,
    // reloadInSafeMode, reloadFromFile, adoptEditFile — itself called from newProject/
    // openProject/saveProjectAs), so backfilling here covers every case "on every edit
    // adoption" (Task 1) needs without a second call site per path. Idempotent and cheap
    // (a no-op recursive walk once every take already has an id) — see TakeIdentity.h.
    mosh::takeidentity::backfill (editPtr->state);

    // MOSH_UNDO_TRACE — debug-only; see engine/UndoTrace.h. Every edit-adoption path lands
    // here, so the tracer always watches the live Edit.
    if (undotrace::enabled())
    {
        if (undoTracer == nullptr)
            undoTracer = std::make_unique<undotrace::Tracer>();
        undoTracer->attach (*editPtr);
    }

    editPtr->editFileRetriever = [this] { return editPath; };
    editPtr->filePathResolver = [this] (const juce::String& path) { return resolveAgainstEdit (editPath, path); };
}

// gap 3 — make a project self-contained: copy every referenced wave-clip source that
// isn't already inside projectDir into projectDir/audio, and re-point the clip to it with
// a RELATIVE reference (so the project dir can be moved/copied wholesale). Missing sources
// are skipped (left for relink-on-load). Called from saveProjectAs after adopt, when
// editPath is the new on-disk file so the relative reference computes correctly;
// leavingEdit is the file the Edit was backed by before, which stored relative refs
// resolve against.
void MoshEngine::consolidateAudioInto (const juce::File& projectDir, const juce::File& leavingEdit)
{
    auto audioDir = projectDir.getChildFile ("audio");
    audioDir.createDirectory();

    // Copy an external source into audio/ (de-duping by name+size) and return the
    // local destination, or {} if the source is missing / already local. Shared by
    // the wave-clip and sampler-sound passes below.
    auto localiseInto = [&] (const juce::File& src) -> juce::File
    {
        if (! src.existsAsFile() || src.isAChildOf (projectDir))
            return {};                                    // missing (relink) or already local
        auto dest = audioDir.getChildFile (src.getFileName());
        for (int n = 2; dest.existsAsFile() && dest.getSize() != src.getSize(); ++n)
            dest = audioDir.getChildFile (src.getFileNameWithoutExtension()
                                          + "_" + juce::String (n) + src.getFileExtension());
        if (! dest.existsAsFile())
            src.copyFileTo (dest);
        return dest;
    };

    // REC-FOLDER — a take in the LEAVING song's "<stem> Recordings" folder is carried into
    // the new song's own folder under its own name (still "<track>_Take_<n>"), not into
    // audio/: the new song's takes then sit together, and a Save As beside the old song (same
    // directory, so localiseInto would leave it in the old song's folder) still gets its own
    // copy. COPIED, never moved — the song being left still references its files. {} when
    // the source is not one of the leaving song's takes, or the copy failed.
    auto carryTake = [&] (const juce::File& src) -> juce::File
    {
        auto dest = mosh::recordings::carriedTakeDestination (src, leavingEdit, editPath);
        if (dest == juce::File() || ! dest.getParentDirectory().createDirectory().wasOk())
            return {};
        if (! dest.existsAsFile() && ! src.copyFileTo (dest))
            return {};
        return dest;
    };
    auto relativeRef = [&] (const juce::File& f)
    {
        return f.getRelativePathFrom (editPath.getParentDirectory()).replaceCharacter ('\\', '/');
    };

    for (auto* t : te::getAudioTracks (*editPtr))
    {
        if (t == nullptr) continue;

        for (auto* c : t->getClips())
            if (auto* w = dynamic_cast<te::WaveAudioClip*> (c))
            {
                auto dest = carryTake (w->getCurrentSourceFile());
                if (dest == juce::File())
                    dest = localiseInto (w->getCurrentSourceFile());
                if (dest != juce::File())
                    // Re-point to a RELATIVE ref so the project dir moves/copies wholesale.
                    // The shared helper stores the path relative to the edit file's PARENT dir
                    // with portable '/' separators (a project saved on Windows must open on a
                    // friend's Mac) — matching the SamplerPlugin sounds below and the
                    // relink/commit paths, and never the edit-FILE-relative "../" form.
                    repointWaveClipSource (*w, dest, editPath.getParentDirectory(), true);

                // REC-FOLDER — a loop-recorded clip's other takes (its TAKES lanes) are files
                // in the same folder; carry those too, or the new song would keep reaching
                // back into the old song's folder for every take but the current one. Only
                // direct-file takes are touched (a ProjectItemID source never resolves to a
                // file here), and only ones in the leaving song's takes folder.
                auto takes = w->state.getChildWithName (te::IDs::TAKES);
                for (int i = 0; i < takes.getNumChildren(); ++i)
                {
                    auto take = takes.getChild (i);
                    const auto stored = take[te::IDs::source].toString();
                    if (stored.isEmpty())
                        continue;
                    if (auto carried = carryTake (resolveAgainstEdit (leavingEdit, stored)); carried != juce::File())
                        take.setProperty (te::IDs::source, relativeRef (carried), nullptr);
                }
            }

        // DRM-001 — also consolidate SamplerPlugin sounds (the bundled drum kit and any
        // assign_sample'd user files), re-pointing each to a path RELATIVE to the edit
        // so a drum project is portable wholesale. The absolute bundled-kit paths would
        // otherwise break when the project is moved to another machine/install.
        //
        // Each sound is read from its persisted SOUND child, NOT te::SamplerPlugin::
        // getSoundFile: that reads the plugin's LOADED sound list, which Tracktion rebuilds
        // only in handleAsyncUpdate on the message thread. A save_as that lands first (an
        // audio device is open, so MoshOps doesn't pump after a kit/sample load; or the
        // headless 5 ms pump runs out on a loaded machine) saw an empty list — the kit was
        // silently left pointing into the app bundle — or a stale one, re-pointing a pad
        // at a sample it no longer plays. The stored ref resolves against leavingEdit: an
        // already-relative "audio/kick.wav" is not in the new project dir yet.
        for (auto* p : t->pluginList.getPlugins())
            if (auto* s = dynamic_cast<te::SamplerPlugin*> (p))
                for (int child = 0, soundIndex = 0; child < s->state.getNumChildren(); ++child)
                {
                    const auto sound = s->state.getChild (child);
                    if (! sound.hasType (te::IDs::SOUND))
                        continue;
                    const auto stored = sound[te::IDs::source].toString();
                    if (stored.isNotEmpty())
                        if (auto dest = localiseInto (resolveAgainstEdit (leavingEdit, stored)); dest != juce::File())
                            s->setSoundMedia (soundIndex, dest.getRelativePathFrom (editPath.getParentDirectory())
                                                              .replaceCharacter ('\\', '/'));   // portable separators (cross-OS)
                    ++soundIndex;   // setSoundMedia counts SOUND children only
                }
    }
}

juce::String MoshEngine::reloadFromFile()
{
    save();
    // PRJ-FMT — temp-load → gate → swap-on-success so a newer-format file on disk never
    // clobbers the live Edit. On refusal keep the current Edit and RETURN the error (the
    // command surfaces it); on success swap it in.
    auto fresh = loadEditBracketed (editPath, false, nullptr);   // FS-T2 — bracketed like the cold start
    if (fresh == nullptr) return "Project file could not be read.";
    auto mr = mosh::migrateOrRefuse (fresh->state);
    if (! mr.ok) return mr.error;           // current Edit kept; not latched (it's still valid + saveable)
    loadError.clear();                      // any prior cold-start refusal is now resolved
    safeModeActive = false;                 // FS-T2 — a normal load succeeded; saving resumes

    editPtr->getTransport().stop (false, false);
    editPtr = std::move (fresh);
    wireEditResolvers();
    dirty = false;                          // freshly loaded from disk (gap 1)
    return {};
}

void MoshEngine::adoptEditFile (const juce::File& file)
{
    editPath = file;
    wireEditResolvers();
}

void MoshEngine::newProject (const juce::File& file)
{
    // Persist the outgoing Edit, then detach it from the device before swapping
    // (a live playback context bound to the old Edit asserts on destruction —
    // mirrors the export render-exclusivity dance).
    save();
    // gap 2 — remember the project we are LEAVING, not just the one we're opening.
    // rememberProject was only ever called for the incoming file, so the outgoing one
    // silently fell out of last-project.json — including the default session, which
    // nothing ever "opens" and which therefore never entered Recent at all. The launch
    // picker makes that load-bearing: it offers "Start empty" while showing the current
    // session's track count, so that session has to stay reachable afterwards.
    // Ordering is deliberate: outgoing first, then the incoming rememberProject below,
    // so the incoming project still ends up newest. save() above guarantees editPath
    // exists on disk, which is what recentProjects()'s existsAsFile() filter requires.
    rememberProject (editPath);
    editPtr->getTransport().stop (false, false);
    editPtr->getTransport().freePlaybackContext();
    editPtr.reset();

    file.getParentDirectory().createDirectory();

    // Fresh empty Edit — strip createEmptyEdit's default audio track so Mosh
    // starts empty (every track is an explicit create_track command), matching
    // the cold-session seeding in the ctor.
    editPtr = te::createEmptyEdit (*enginePtr, file);
    juce::Array<te::AudioTrack*> defaults (te::getAudioTracks (*editPtr));
    for (auto* t : defaults)
        editPtr->deleteTrack (t);

    editPtr->getSceneList();
    if (auto* mm = juce::MessageManager::getInstanceWithoutCreating())
        mm->runDispatchLoopUntil (1);

    editPtr->getUndoManager().clearUndoHistory();
    loadError.clear();                       // PRJ-FMT — a brand-new empty project is valid; resume saving
    adoptEditFile (file);
    save();                                  // write the new empty .tracktionedit to disk
    rememberProject (file);                  // gap 2 — record as last/recent project
}

juce::String MoshEngine::openProject (const juce::File& file)
{
    save();
    // gap 2 — same as newProject: keep the project we're leaving reachable from Recent.
    // Placed after save() (so the file exists) but BEFORE the format gate below, which is
    // correct either way: on refusal we keep the current project loaded, and it having
    // been (re)remembered is accurate — it is still the open project.
    rememberProject (editPath);
    // PRJ-FMT — temp-load → gate → swap-on-success. On refusal (newer-format file) keep the
    // CURRENT project loaded + playing and RETURN the error; the open_project command turns
    // that into an error envelope the UI shows. The current project stays saveable.
    auto fresh = loadEditBracketed (file, false, nullptr);   // FS-T2 — bracketed like the cold start
    if (fresh == nullptr) return "Project file could not be read.";
    auto mr = mosh::migrateOrRefuse (fresh->state);
    if (! mr.ok) return mr.error;            // current project kept; not latched
    loadError.clear();                       // any prior cold-start refusal is now resolved
    safeModeActive = false;                  // FS-T2 — a normal load succeeded; saving resumes

    editPtr->getTransport().stop (false, false);
    editPtr->getTransport().freePlaybackContext();
    editPtr = std::move (fresh);
    adoptEditFile (file);
    save();                                  // gap 2 — parity with newProject: persist on adopt (also clears dirty)
    rememberProject (file);                  // gap 2 — record as last/recent project
    return {};
}

bool MoshEngine::saveProjectAs (const juce::File& file)
{
    if (beforePersist) beforePersist();
    editPtr->getTransport().stop (false, false);
    file.getParentDirectory().createDirectory();
    const auto leavingEdit = editPath;                     // stored relative refs resolve against this (gap 3)
    // saveAs re-points the Edit's backing file; force-overwrite is safe because
    // the native save dialog (the only caller path) has already confirmed it.
    const bool ok = te::EditFileOperations (*editPtr).saveAs (file, true);
    if (ok)
    {
        adoptEditFile (file);                              // re-points editPath + resolvers (gap 3)
        consolidateAudioInto (file.getParentDirectory(), leavingEdit); // gap 3 — copy audio local + re-point relative
        save();                                            // persist the consolidated relative refs (clears dirty)
        rememberProject (file);                            // gap 2 — record as last/recent project
    }
    return ok;
}

// ── PRF-001 — multicore audio thread preference ──────────────────────────────
// behaviourPtr is a MoshEngineBehaviour* (the type is anonymous-namespace-local
// to this TU, stored in the header as the base te::EngineBehaviour*). The cast is
// safe: we constructed exactly that derived type in the ctor.
int MoshEngine::availableCores() const
{
    return juce::jmax (1, juce::SystemStats::getNumCpus());
}

int MoshEngine::audioThreadPref() const
{
    return static_cast<MoshEngineBehaviour*> (behaviourPtr)
               ->audioThreads.load (std::memory_order_relaxed);
}

int MoshEngine::effectiveAudioThreads() const
{
    // The value getNumberOfCPUsToUseForAudio() would return RIGHT NOW — i.e. the
    // resolved core count when 'auto' (pref 0), else the clamped preference. This is
    // what the engine actually feeds setNumThreads(N-1), so it is the honest readout.
    const int pref = audioThreadPref();
    return pref > 0 ? juce::jlimit (1, availableCores(), pref) : availableCores();
}

void MoshEngine::setAudioThreadPref (int n)
{
    static_cast<MoshEngineBehaviour*> (behaviourPtr)
        ->audioThreads.store (n, std::memory_order_relaxed);

    // Re-apply LIVE to any running playback context (no restart). updateNumCPUs()
    // locks the audio callback + context lock and calls setNumThreads on the running
    // graph (a brief audio gap while the thread pool resizes — never a crash).
    // Headless / no device: nothing to update, the preference + readout still hold.
    // Offline renders read getNumberOfCPUsToUseForAudio() fresh at NodeRenderContext
    // construction, so they pick up the new value with no extra call.
    if (audioOpen)
        enginePtr->getDeviceManager().updateNumCPUs();
}

} // namespace mosh
