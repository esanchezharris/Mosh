#include "PluginHost.h"
#include "PluginEditorParamGesture.h"
#include "Vst3ScanWorker.h"
#include "plugins/mixer/TrackMutePlugin.h"
#include "plugins/moshfx/MoshFxPlugins.h"
#include "plugins/spectral/MasterSpectralTapPlugin.h"
#include "plugins/MoshPluginTypes.h"
#if MOSH_HAVE_ANIRA
 #include "plugins/transform/RaveInsertPlugin.h"
#endif
#include <thread>
#include <memory>
#include <vector>
#if ! JUCE_WINDOWS
 #include <unistd.h>   // getpid (POSIX scan-watchdog kill)
#endif

namespace mosh
{
using namespace juce;

namespace
{
    // Kill the out-of-process plugin-scan child (Tracktion launches it with a
    // "--PluginScan:<pipe>" command line). The deep-scan watchdog calls this when a
    // child hangs loading a plugin (e.g. a license/cloud helper blocked on a socket):
    // te's master sees the broken pipe as a crash, gives the plugin one retry, then
    // blocklists it and continues — turning an unrecoverable hang into a skip.
    //
    // Scoped to DIRECT CHILDREN of THIS process (-P getpid) so a second Mosh instance's
    // scan worker — or any unrelated process — is never collaterally killed; the te
    // master is in-process, so its worker is always our direct child.
    void killScanWorkers()
    {
       #if JUCE_WINDOWS
        // The POSIX `pkill -P <pid>` watchdog has no safe one-liner on Windows:
        // Tracktion relaunches THIS executable as the scan child, so killing by
        // image name would also kill the parent, and taskkill cannot filter by
        // command line. The precise equivalent is a Toolhelp32 snapshot that
        // TerminateProcess()es only direct children (th32ParentProcessID ==
        // GetCurrentProcessId()) — deferred. Until then the deep `--scan-plugins-deep`
        // hang-watchdog is a no-op on Windows; core scanning + --selftest never hit
        // this path (they use the in-process VST3 scan).
       #else
        juce::ChildProcess pk;
        pk.start (juce::StringArray { "/usr/bin/pkill", "-9",
                                      "-P", juce::String ((int) getpid()),
                                      "-f", "PluginScan:" });
        pk.waitForProcessToFinish (2000);
       #endif
    }

    // One listener per Tracktion parameter. ExternalAutomatableParameter already
    // converts processor callbacks to message-thread parameterChanged/gesture calls;
    // this layer only coalesces them and hands the exact before/after pair back to
    // MoshOps. Holding the ref-counted parameter keeps listener teardown safe until
    // the editor window is closed (remove_plugin closes it before deleting the plugin).
    struct EditorParameterWatcher final : te::AutomatableParameter::Listener
    {
        EditorParameterWatcher (te::AutomatableParameter::Ptr parameter,
                                PluginHost::EditorParameterCallback callbackToUse)
            : param (std::move (parameter)), callback (std::move (callbackToUse)),
              gesture (param->getCurrentValue())
        {
            param->addListener (this);
        }

        ~EditorParameterWatcher() override
        {
            param->removeListener (this);
            deliver (gesture.finish());
        }

        void curveHasChanged (te::AutomatableParameter&) override {}
        void parameterChanged (te::AutomatableParameter&, float newValue) override
        {
            deliver (gesture.valueChanged (newValue));
        }
        void parameterChangeGestureBegin (te::AutomatableParameter&) override
        {
            gesture.begin();
        }
        void parameterChangeGestureEnd (te::AutomatableParameter&) override
        {
            deliver (gesture.end());
        }

        void deliver (const std::optional<PluginEditorParamGesture::Change>& change)
        {
            if (! change.has_value() || ! callback)
                return;
            if (! callback (*param, change->before, change->after))
                gesture.sync (change->before);
        }

        void cancelPending()
        {
            callback = {};
            gesture.cancel();
        }

        te::AutomatableParameter::Ptr param;
        PluginHost::EditorParameterCallback callback;
        PluginEditorParamGesture gesture;
    };

    struct EditorParameterMirror
    {
        EditorParameterMirror (te::Plugin& plugin,
                               const PluginHost::EditorParameterCallback& callback)
        {
            if (! callback)
                return;
            for (int i = 0; i < plugin.getNumAutomatableParameters(); ++i)
                if (auto param = plugin.getAutomatableParameter (i))
                    watchers.push_back (std::make_unique<EditorParameterWatcher> (param, callback));
        }

        void cancelPending()
        {
            for (auto& watcher : watchers)
                watcher->cancelPending();
        }

        std::vector<std::unique_ptr<EditorParameterWatcher>> watchers;
    };

    // A native plugin-editor pop-out (03 §4) that notifies on close. It holds its plugin:
    // an undo can take the plugin out of the Edit while the window is open, and the
    // plugin (with the processor the editor draws) must outlive the editor. The editor
    // goes first, then the mirror, then the plugin reference.
    struct EditorWindow : DocumentWindow
    {
        std::function<void()> onClose;
        te::Plugin::Ptr plugin;
        std::unique_ptr<EditorParameterMirror> parameterMirror;
        EditorWindow (const String& name) : DocumentWindow (name, Colours::black, closeButton)
        {
            setUsingNativeTitleBar (true);
            setResizable (true, false);
        }
        ~EditorWindow() override
        {
            clearContentComponent();
            parameterMirror.reset();
        }
        void closeButtonPressed() override { if (onClose) onClose(); }
    };

    String keyFor (te::Plugin& p) { return String ((pointer_sized_int) &p); }

    bool hasModuleInfo (const File& vst3)
    {
        return vst3.getChildFile ("Contents")
                   .getChildFile ("Resources")
                   .getChildFile ("moduleinfo.json")
                   .existsAsFile()
            || vst3.getChildFile ("Contents")
                   .getChildFile ("moduleinfo.json")
                   .existsAsFile();
    }
}

struct PluginHost::TestMirror
{
    te::Plugin::Ptr plugin;
    std::unique_ptr<EditorParameterMirror> mirror;
};

PluginHost::PluginHost (te::Engine& e, File stateDirectory, File seedDirectory)
    : engine (e), stateDir (std::move (stateDirectory)), seedDir (std::move (seedDirectory)) {}
PluginHost::~PluginHost()
{
    for (auto* mirror : testMirrors)
        if (mirror->mirror) mirror->mirror->cancelPending();
    testMirrors.clear();
    windowByPlugin.clear();
    editorWindows.clear();
}

String PluginHost::idFor (const PluginDescription& d)
{
    return te::createIdentifierString (d);
}

// The persisted catalog + dead-mans-pedal live in the state dir MoshEngine picks: the
// machine-wide ~/Library/Mosh copy for the GUI and the deep scan, a private dir for
// every harness run (which still reads the GUI's catalog as its seed, so it sees the
// same plugins but can never rewrite the file the GUI loads at launch). See
// sessionpaths::resolvePluginStateDirs.
File PluginHost::catalogFile() const
{
    return stateDir.getChildFile ("plugin-catalog.xml");
}

File PluginHost::deadMansPedal() const
{
    return stateDir.getChildFile ("plugin-scan-inflight.txt");
}

// FIT-003 — a separate small sidecar (NOT the JUCE-owned catalog XML) recording WHY
// each blocklist entry was added. One "reason\trawId" line per entry.
File PluginHost::blockReasonsFile() const
{
    return stateDir.getChildFile ("plugin-block-reasons.txt");
}

File PluginHost::readableStateFile (const File& own) const
{
    if (own.existsAsFile() || seedDir == File())
        return own;
    return seedDir.getChildFile (own.getFileName());
}

void PluginHost::loadBlockReasons()
{
    blockReasons.clear();
    auto f = readableStateFile (blockReasonsFile());
    if (! f.existsAsFile()) return;
    StringArray lines;
    f.readLines (lines);
    for (auto& line : lines)
    {
        const int tab = line.indexOfChar ('\t');
        if (tab <= 0) continue;
        blockReasons.set (line.substring (tab + 1), line.substring (0, tab));
    }
}

void PluginHost::saveBlockReasons()
{
    auto f = blockReasonsFile();
    f.getParentDirectory().createDirectory();
    String out;
    const auto keys = blockReasons.getAllKeys();
    const auto vals = blockReasons.getAllValues();
    for (int i = 0; i < keys.size(); ++i)
        out << vals[i] << '\t' << keys[i] << '\n';
    f.replaceWithText (out);
}

void PluginHost::loadCatalog()
{
    auto f = readableStateFile (catalogFile());
    if (! f.existsAsFile()) return;
    if (auto xml = parseXML (f))                     // restores BOTH types and the blocklist
        engine.getPluginManager().knownPluginList.recreateFromXml (*xml);
}

void PluginHost::saveCatalog()
{
    auto f = catalogFile();
    f.getParentDirectory().createDirectory();
    if (auto xml = engine.getPluginManager().knownPluginList.createXml())
        xml->writeTo (f);
}

// Periodic catalog persistence DURING a rescan sweep, so a long scan that the user
// kills (e.g. a ~1000-component Waves AU sweep) keeps the plugins cataloged so far
// instead of discarding everything back to the last phase boundary -- the next launch
// then resumes from a fuller catalog. Called from scanFile()/scanAUComponents() right
// after the per-plugin heartbeat bump, so it runs ON the scan thread between plugin
// additions (never concurrently with knownPluginList mutation). Gated by scanInProgress
// so the cold initialise() populate and lazy findDescription() scans never checkpoint.
// saveCatalog() writes atomically (temp file + rename), so an interrupted save is safe.
void PluginHost::checkpointCatalog()
{
    if (! scanInProgress.load (std::memory_order_relaxed))
        return;
    const int processed = scanFilesProcessed.load (std::memory_order_relaxed);
    if (processed - lastCatalogCheckpoint.load (std::memory_order_relaxed) < kCatalogCheckpointInterval)
        return;
    lastCatalogCheckpoint.store (processed, std::memory_order_relaxed);
    saveCatalog();
}

// If the pedal file survived from the last run, the plugin named in it crashed
// (or hung) mid-scan -> blocklist it so it is skipped from now on, then clear the
// pedal. This is the safety net that makes AU cataloging non-fatal.
void PluginHost::recoverFromDeadMansPedal()
{
    auto f = deadMansPedal();
    if (! f.existsAsFile()) return;
    const auto crasherId = f.loadFileAsString().trim();
    if (crasherId.isNotEmpty())
        blockPluginWithReason (crasherId, "crash_or_hang");   // FIT-003: tag the reason
    f.deleteFile();
}

void PluginHost::debugSimulateCrashRecovery (const juce::String& pluginId)
{
    deadMansPedal().replaceWithText (pluginId);
    recoverFromDeadMansPedal();
}

void PluginHost::initialise()
{
    if (initialised)
        return;

    // Default OFF at startup: the cold catalog populate below + --selftest scan only
    // the cheap moduleinfo.json fast path in-process (no module load, no child). The
    // out-of-process scanner is enabled TRANSIENTLY inside rescan() for an explicit
    // deep (module-loading) sweep, so launch/headless never spawn a scan child.
    engine.getPluginManager().setUsesSeparateProcessForScanning (false);
    if (engine.getPluginManager().pluginFormatManager.getNumFormats() == 0)
        engine.getPluginManager().initialise();

    // Mosh-owned plugin types (mute gate, master spectral tap, AutoTune, OTT, Soft
    // Clipper, X-FDBK, and the anira build's RAVE insert). Belt-and-braces: MoshEngine's
    // ctor already registers them, because they must be known BEFORE the persisted Edit
    // is loaded there and PluginHost::initialise only runs later, from the MoshOps ctor
    // (MoshPluginTypes.h). registerBuiltInType ignores a type it already has, so this is a
    // no-op in the app and a safety net for any path that builds a PluginHost on its own
    // engine. The mute gate and the tap are deliberately NOT in the curated `builtins`
    // table: they must never appear in list_builtins for a user to load by hand.
    registerMoshPluginTypes (engine.getPluginManager());

    // FIT-003 — load persisted block reasons BEFORE recovery runs, so a fresh
    // "crash_or_hang" tag from THIS launch's recovery below is layered on top of
    // (not clobbered by) whatever was already persisted from prior launches.
    loadBlockReasons();

    // Restore the persisted catalog. recreateFromXml brings back both the types
    // and the blocklist in one shot, so launch 2+ is instant and quarantines stick.
    loadCatalog();

    // A pedal left from the previous run means a component crashed mid-scan ->
    // quarantine it before we scan anything (INS-005 crash recovery). This runs
    // AFTER loadCatalog() so persisting the new quarantine cannot overwrite an
    // otherwise healthy catalog with an empty type list.
    recoverFromDeadMansPedal();

    // Cold catalog -> populate it. The curated VST3 sweep is cheap + safe and
    // always runs on the message thread. AU is the slow/risky path: only when
    // explicitly opted in (MOSH_SCAN_AU=1), and we run it inline here ONLY for the
    // opt-in interactive case -- the dead-mans-pedal makes a crasher recoverable.
    // --selftest never sets MOSH_SCAN_AU, so the harness performs NO AU sweep.
    if (engine.getPluginManager().knownPluginList.getNumTypes() == 0)
    {
        scanInstalledVST3();
        if (SystemStats::getEnvironmentVariable ("MOSH_SCAN_AU", {}) == "1")
        {
            // D2 — protect the cold-start AU sweep the same way rescan() does: persist the
            // VST3 catalog first, then load each AU OUT-OF-PROCESS with the stall watchdog, so
            // a HANGING AudioUnit is killed (~25 s) instead of freezing the app at first launch.
            // (The dead-mans-pedal already makes a CRASH recoverable; this covers an in-session
            // HANG.) AU is opt-in + cold-catalog-only, so the default/cached launch is untouched.
            saveCatalog();
            auto& pm = engine.getPluginManager();
            std::atomic<bool> scanRunning { true };
            pm.setUsesSeparateProcessForScanning (true);
            std::thread watchdog ([this, &scanRunning]
            {
                constexpr int kStallMs = 25000;
                int last = scanFilesProcessed.load (std::memory_order_relaxed);
                auto lastAdvance = juce::Time::getMillisecondCounter();
                while (scanRunning.load (std::memory_order_relaxed))
                {
                    juce::Thread::sleep (500);
                    const int now = scanFilesProcessed.load (std::memory_order_relaxed);
                    const auto t = juce::Time::getMillisecondCounter();
                    if (now != last) { last = now; lastAdvance = t; continue; }
                    if (t - lastAdvance > (juce::uint32) kStallMs)
                    {
                        scanWatchdog.requestAbort();
                        engine.getPluginManager().abortCurrentPluginScan();
                        killScanWorkers();
                        lastAdvance = t;
                    }
                }
            });
            scanAUComponents();
            scanRunning.store (false, std::memory_order_relaxed);
            if (watchdog.joinable()) watchdog.join();
            pm.setUsesSeparateProcessForScanning (false);
        }
        saveCatalog();
    }

    initialised = true;
}

void PluginHost::scanInstalledVST3()
{
    // Enumerate EVERY .vst3 bundle in the standard macOS locations and catalog each
    // via scanFile(). This replaces the old hardcoded curated-filename list (which
    // only ever surfaced a fixed handful) so the browser reflects what the user
    // actually has installed. scanFile() keeps the moduleinfo.json fast-path (no
    // module load) unless MOSH_SCAN_SLOW_VST3=1, and honors the blocklist, so this
    // stays in-process and crash-safe. Bundles without moduleinfo still need the
    // slow-scan opt-in (Debug shutdown noise is why it is not the default).
    // Standard VST3 install locations, per platform.
   #if JUCE_WINDOWS
    juce::Array<File> roots;
    {
        const auto common = juce::SystemStats::getEnvironmentVariable (
            "CommonProgramFiles", "C:\\Program Files\\Common Files");
        roots.add (File (common).getChildFile ("VST3"));
        if (const auto local = juce::SystemStats::getEnvironmentVariable ("LOCALAPPDATA", {});
            local.isNotEmpty())
            roots.add (File (local).getChildFile ("Programs").getChildFile ("Common").getChildFile ("VST3"));
    }
   #else
    const File sysDir ("/Library/Audio/Plug-Ins/VST3");
    const File usrDir (File::getSpecialLocation (File::userHomeDirectory)
                           .getChildFile ("Library/Audio/Plug-Ins/VST3"));
    const juce::Array<File> roots { sysDir, usrDir };
   #endif
    for (const auto& root : roots)
    {
        if (! root.isDirectory())
            continue;

        // Standard flat layout: top-level *.vst3 bundles.
        for (const auto& f : root.findChildFiles (File::findDirectories, false, "*.vst3"))
            scanFile (f);

        // Plus one level of vendor subfolders (e.g. .../VST3/Vendor/Name.vst3),
        // WITHOUT recursing into the bundles' own internals.
        for (const auto& sub : root.findChildFiles (File::findDirectories, false, "*"))
            if (! sub.getFileName().endsWithIgnoreCase (".vst3"))
                for (const auto& f : sub.findChildFiles (File::findDirectories, false, "*.vst3"))
                    scanFile (f);
    }
}

// AudioUnit cataloging (INS-002). UNLIKE VST3 there is no moduleinfo.json
// fast-path: findAllTypesForFile (via scanAndAddFile) ALWAYS instantiates the
// component, so a bad one can hang or hard-crash.
//
// HONEST CAVEAT: JUCE's AudioPluginFormat::createInstanceFromDescription marshals
// component instantiation BACK to the message thread, so a HANGING AU will still
// freeze the UI even though this function is called from a background thread.  There
// is NO per-component timeout -- a hang requires a forced app restart.  Only a CRASH
// is recoverable: the dead-mans-pedal names the current id; on the next launch
// recoverFromDeadMansPedal() quarantines it so it is never loaded again.
//
// Summary of mitigations (all that are practically achievable with stock JUCE):
//   * a dead-mans-pedal naming the id we are about to load, deleted on clean
//     return -> a crasher is blocklisted on the NEXT launch.
//   * repeated in-session rescans call recoverFromDeadMansPedal() first (rescan()).
//   * already-blocklisted ids are skipped.
//   * this function MUST be called from a background thread (MoshOps enforces this).
//   * only ONE Mosh process should run this at a time (shared pedal file, no lock).
// v0 scope: AUv2 .component only (allowAsync=false). AUv3 (.appex) is a later rung.
void PluginHost::scanAUComponents()
{
   #if JUCE_PLUGINHOST_AU && JUCE_MAC
    AudioUnitPluginFormat au;

    // Cheap enumeration -- AudioComponentFindNext, no component load. Returns
    // 'AudioUnit:...' identifier strings (NOT file paths).
    const auto ids = au.searchPathsForPlugins (FileSearchPath(), false, false);

    auto& list = engine.getPluginManager().knownPluginList;
    // Snapshot the blocklist by value. Holding a const-ref across the scan loop
    // is a data race: the message thread can call addToBlacklist() at any time and
    // getBlacklistedFiles() takes no lock in this JUCE build.
    const juce::StringArray blocked = list.getBlacklistedFiles();
    auto pedal = deadMansPedal();

    for (auto& id : ids)
    {
        if (blocked.contains (id))
            continue;   // a prior crasher -- never load it again

        // Arm the pedal: if loading this id crashes/hangs, the file survives and
        // names the culprit so the next launch quarantines it.
        pedal.replaceWithText (id);

        OwnedArray<PluginDescription> found;
        list.scanAndAddFile (id, true /*dontRescanIfAlreadyInList*/, found, au);

        finishWatchedPluginScan (id);

        pedal.deleteFile();   // clean return -> disarm
        scanFilesProcessed.fetch_add (1, std::memory_order_relaxed);   // watchdog heartbeat
        checkpointCatalog();  // persist AU progress periodically so a killed sweep isn't lost
    }
   #endif
}

int PluginHost::rescan (bool clearFirst, bool includeVST3, bool includeAU, bool slowVST3)
{
    auto& pm = engine.getPluginManager();
    auto& list = pm.knownPluginList;

    // Single-flight: only one scan at a time. A second concurrent rescan (the remote
    // command surface firing again, or CLI + GUI) would race the OOP flag, the watchdog
    // heartbeat, and the dead-mans-pedal. If one is already running, return the current
    // count rather than launching a racing second sweep.
    bool expected = false;
    if (! scanInProgress.compare_exchange_strong (expected, true))
        return list.getNumTypes();

    // Seed the incremental-checkpoint baseline to the current heartbeat so the first
    // mid-scan save lands kCatalogCheckpointInterval plugins into THIS sweep (the
    // heartbeat is a monotonic lifetime counter, never reset between scans).
    lastCatalogCheckpoint.store (scanFilesProcessed.load (std::memory_order_relaxed),
                                 std::memory_order_relaxed);

    std::atomic<bool> scanRunning { false };
    std::thread watchdog;
    bool auIsolationStarted = false;

    // RAII teardown — runs on EVERY exit path (normal return OR stack-unwind from an
    // exception in scanInstalledVST3/scanAUComponents/saveCatalog). It always stops +
    // joins the watchdog (an un-joined std::thread dtor would call std::terminate and
    // hard-crash the app, defeating the crash isolation), restores the OOP flag, and
    // releases the single-flight latch. Declared AFTER scanRunning + watchdog so it
    // destructs FIRST — joining the thread while scanRunning is still alive.
    struct ScanGuard
    {
        te::PluginManager& pm; std::atomic<bool>& running; std::thread& wd;
        bool& slowFlag; std::atomic<bool>& inProgress; bool& auStarted;
        ~ScanGuard()
        {
            running.store (false, std::memory_order_relaxed);
            if (wd.joinable()) wd.join();
            slowFlag = false;
            if (auStarted)
            {
                pm.knownPluginList.scanFinished();
                pm.setUsesSeparateProcessForScanning (false);
            }
            inProgress.store (false, std::memory_order_relaxed);
        }
    } guard { pm, scanRunning, watchdog, vst3SlowScan, scanInProgress,
              auIsolationStarted };

    // Re-arm crash recovery BEFORE a module-loading sweep (quarantine a prior crasher
    // before re-scanning it).
    if (includeAU || (includeVST3 && slowVST3))
        recoverFromDeadMansPedal();

    // Deep VST3 bundles use Mosh's one-bundle-per-child protocol in scanFile().
    // Tracktion's scanner is reserved for the AU phase; its failed connection path
    // falls back to loading the VST3 in this parent process, which is never safe.
    vst3SlowScan = slowVST3;

    if (clearFirst)
        list.clear();          // drops types; the blocklist is preserved

    if (includeVST3)
        scanInstalledVST3();
    if (includeVST3 && includeAU)
        saveCatalog();         // persist the VST3 result BEFORE the in-process AU sweep,
                               // so a slow/hanging AU can never lose a good VST3 catalog.
    if (includeAU)
    {
        // AU still uses Tracktion's scanner. Start its OOP flag and watchdog only
        // around this phase so a legitimate long-running VST3 child cannot trip the
        // shorter AU watchdog or leak a cancellation request into the AU sweep.
        auIsolationStarted = true;
        scanRunning.store (true, std::memory_order_relaxed);
        pm.setUsesSeparateProcessForScanning (true);
        watchdog = std::thread ([this, &scanRunning]
        {
            constexpr int kStallMs = 25000;
            int last = scanFilesProcessed.load (std::memory_order_relaxed);
            auto lastAdvance = juce::Time::getMillisecondCounter();
            while (scanRunning.load (std::memory_order_relaxed))
            {
                juce::Thread::sleep (500);
                const int now = scanFilesProcessed.load (std::memory_order_relaxed);
                const auto t = juce::Time::getMillisecondCounter();
                if (now != last) { last = now; lastAdvance = t; continue; }
                if (t - lastAdvance > (uint32) kStallMs)
                {
                    scanWatchdog.requestAbort();
                    engine.getPluginManager().abortCurrentPluginScan();
                    killScanWorkers();
                    lastAdvance = t;
                }
            }
        });
        scanAUComponents();
        scanRunning.store (false, std::memory_order_relaxed);
        if (watchdog.joinable()) watchdog.join();
        pm.knownPluginList.scanFinished();
        pm.setUsesSeparateProcessForScanning (false);
        auIsolationStarted = false;
    }

    saveCatalog();
    return list.getNumTypes();   // guard runs here: stops watchdog, restores OOP flag, releases latch
}

void PluginHost::scanFile (const File& file)
{
    const bool allowSlowScan = vst3SlowScan
        || SystemStats::getEnvironmentVariable ("MOSH_SCAN_SLOW_VST3", {}) == "1";
    const bool needsModuleLoad = ! hasModuleInfo (file);   // no moduleinfo -> JUCE loads the binary
    if (needsModuleLoad && ! allowSlowScan)
        return;

    auto& list = engine.getPluginManager().knownPluginList;
    const auto path = file.getFullPathName();
    if (list.getBlacklistedFiles().contains (path))
        return;

    VST3PluginFormat vst3;
    OwnedArray<PluginDescription> found;

    if (needsModuleLoad)
    {
        // Read exactly one bundle's factory metadata in a direct Mosh child, without
        // instantiating every class just to count its I/O buses. There is deliberately
        // no in-process fallback: a crash, non-zero exit, invalid result, or 60-second
        // timeout quarantines this bundle while the parent scan continues.
        deadMansPedal().replaceWithText (path);
        auto result = scanVst3InChild (file);
        bool validOutput = result.outcome == Vst3ScanOutcome::completed
                        && result.descriptions != nullptr;
        Array<PluginDescription> parsed;
        if (validOutput)
        {
            for (auto* child = result.descriptions->getFirstChildElement();
                 child != nullptr; child = child->getNextElement())
            {
                PluginDescription description;
                if (! child->hasTagName ("PLUGIN") || ! description.loadFromXml (*child))
                {
                    validOutput = false;
                    break;
                }
                parsed.add (std::move (description));
            }
        }

        if (validOutput)
            for (const auto& description : parsed)
                list.addType (description);
        else
            blockPluginWithReason (path, "crash_or_hang");

        deadMansPedal().deleteFile();
    }
    else
    {
        // moduleinfo.json fast path: JUCE reads the JSON without loading the binary --
        // safe + instant in-process, no child spawn. findAllTypesForFile only FINDS,
        // so add the results here (honoring the blocklist).
        vst3.findAllTypesForFile (found, path);
        for (auto* d : found)
            if (! list.getBlacklistedFiles().contains (d->fileOrIdentifier))
                list.addType (*d);
    }

    scanFilesProcessed.fetch_add (1, std::memory_order_relaxed);   // per-plugin heartbeat (watchdog)
    checkpointCatalog();   // persist VST3 progress periodically so a killed sweep isn't lost
}

void PluginHost::finishWatchedPluginScan (const String& pluginId)
{
    if (! scanWatchdog.consumeAbortRequest())
        return;

    auto& list = engine.getPluginManager().knownPluginList;

    // cancelScan() is sticky until CustomScanner::scanFinished(). Reset it now,
    // between plug-ins, otherwise every remaining bundle would be rejected and
    // blacklisted without being scanned. scanAndAddFile() already blacklisted the
    // timed-out id when the cancelled custom scanner returned false; this call adds
    // the durable reason and checkpoints both files before the sweep continues.
    list.scanFinished();
    blockPluginWithReason (pluginId, "crash_or_hang");
}

Array<PluginDescription> PluginHost::available() const
{
    // Filter out blocklisted entries: JUCE's getTypes() returns ALL known types
    // without consulting the blacklist, so we must exclude them here to ensure
    // list_plugins and the plugin browser never surface a blocked plugin.
    const auto& list = engine.getPluginManager().knownPluginList;
    const auto blocked = list.getBlacklistedFiles();
    Array<PluginDescription> result;
    for (auto& d : list.getTypes())
        if (! blocked.contains (d.fileOrIdentifier))
            result.add (d);
    return result;
}

StringArray PluginHost::blocklist() const
{
    return engine.getPluginManager().knownPluginList.getBlacklistedFiles();
}

void PluginHost::blockPlugin (const String& pluginId)
{
    blockPluginWithReason (pluginId, "manual");
}

bool PluginHost::unblockPlugin (const String& pluginId)
{
    auto& list = engine.getPluginManager().knownPluginList;
    if (! list.getBlacklistedFiles().contains (pluginId))
        return false;

    list.removeFromBlacklist (pluginId);
    const int reasonIndex = blockReasons.getAllKeys().indexOf (pluginId);
    if (reasonIndex >= 0)
        blockReasons.remove (reasonIndex);
    saveBlockReasons();
    saveCatalog();
    return true;
}

// FIT-003 — the one place that actually blacklists + tags a reason. Both the manual
// block_plugin command (above) and the crash/hang dead-mans-pedal recovery
// (recoverFromDeadMansPedal()) route through here so blockReasonFor() is always
// accurate and the reason is persisted in lock-step with the blacklist itself.
void PluginHost::blockPluginWithReason (const String& pluginId, const String& reason)
{
    engine.getPluginManager().knownPluginList.addToBlacklist (pluginId);
    blockReasons.set (pluginId, reason);
    saveBlockReasons();
    saveCatalog();
}

String PluginHost::blockReasonFor (const String& pluginId) const
{
    return blockReasons[pluginId];   // "" if never recorded (StringPairArray default)
}

void PluginHost::clearBlocklist()
{
    engine.getPluginManager().knownPluginList.clearBlacklistedFiles();
    blockReasons.clear();
    saveBlockReasons();
    saveCatalog();
}

bool PluginHost::findDescription (const String& pluginId, PluginDescription& out)
{
    for (auto& d : available())
        if (idFor (d) == pluginId || d.name == pluginId)
            { out = d; return true; }

    // Lazily scan if the id is an absolute VST3 path we haven't indexed yet.
    // Guard with an absolute-path check to avoid a JUCE assertion (juce_File.cpp)
    // which fires when File() is constructed from a non-absolute/non-relative string.
    if (pluginId.startsWithChar ('/'))
    {
        File f (pluginId);
        if (f.existsAsFile() || f.exists())
        {
            scanFile (f);
            for (auto& d : available())
                if (idFor (d) == pluginId || d.fileOrIdentifier == pluginId)
                    { out = d; return true; }
        }
    }
    return false;
}

void PluginHost::openEditor (te::Plugin& plugin, EditorParameterCallback onParameterChanged)
{
    const auto key = keyFor (plugin);
    if (windowByPlugin.contains (key))
    {
        windowByPlugin[key]->toFront (true);
        return;
    }

    auto* ext = dynamic_cast<te::ExternalPlugin*> (&plugin);
    if (ext == nullptr) return;
    auto* inst = ext->getAudioPluginInstance();
    if (inst == nullptr) return;

    auto win = std::make_unique<EditorWindow> (plugin.getName());
    win->plugin = &plugin;
    AudioProcessorEditor* ed = inst->hasEditor() ? inst->createEditorIfNeeded() : nullptr;
    if (ed != nullptr) win->setContentOwned (ed, true);
    else               win->setContentOwned (new GenericAudioProcessorEditor (*inst), true);
    // Attach only after editor creation: several plugins emit harmless setup callbacks
    // from createEditorIfNeeded(), which are not user mutations and must not enter JSONL.
    win->parameterMirror = std::make_unique<EditorParameterMirror> (plugin, onParameterChanged);

    win->onClose = [this, key] { closeEditorByKey (key); };
    win->centreWithSize (jmax (320, win->getWidth()), jmax (240, win->getHeight()));
    win->setVisible (true);

    windowByPlugin.set (key, win.get());
    editorWindows.add (win.release());
}

void PluginHost::closeEditor (te::Plugin& plugin, bool discardPending)
{
    closeEditorByKey (keyFor (plugin), discardPending);
}

void PluginHost::closeEditorsNotIn (const juce::Array<te::Plugin*>& live, std::function<void()> beforeClosing)
{
    StringArray gone;
    for (auto* window : editorWindows)
        if (auto* editorWindow = dynamic_cast<EditorWindow*> (window))
            if (editorWindow->plugin != nullptr && ! live.contains (editorWindow->plugin.get()))
                gone.add (keyFor (*editorWindow->plugin));
    for (auto* mirror : testMirrors)
        if (mirror->plugin != nullptr && ! live.contains (mirror->plugin.get()))
            gone.addIfNotAlreadyThere (keyFor (*mirror->plugin));
    if (! gone.isEmpty() && beforeClosing)
        beforeClosing();
    for (const auto& key : gone)
        closeEditorByKey (key, true);
}

void PluginHost::attachParameterMirrorForTests (te::Plugin& plugin, EditorParameterCallback callback)
{
    auto* mirror = testMirrors.add (new TestMirror());
    mirror->plugin = &plugin;
    mirror->mirror = std::make_unique<EditorParameterMirror> (plugin, std::move (callback));
}

void PluginHost::closeAllEditors()
{
    // Full-app teardown happens after MainWindow (and therefore the WebView bridge)
    // is gone. Do not flush an in-flight native-editor gesture into a dead event sink;
    // an ordinary user close still goes through closeEditor() and flushes normally.
    // MoshOps also calls this before it replaces the Edit: a gesture on the outgoing
    // song must not land as an edit on the incoming one.
    for (auto* window : editorWindows)
        if (auto* editorWindow = dynamic_cast<EditorWindow*> (window))
            if (editorWindow->parameterMirror)
                editorWindow->parameterMirror->cancelPending();
    windowByPlugin.clear();
    editorWindows.clear();
    for (auto* mirror : testMirrors)
        if (mirror->mirror) mirror->mirror->cancelPending();
    testMirrors.clear();
}

void PluginHost::closeEditorByKey (const juce::String& key, bool discardPending)
{
    for (int i = testMirrors.size(); --i >= 0;)
        if (auto* mirror = testMirrors[i]; mirror->plugin != nullptr && keyFor (*mirror->plugin) == key)
        {
            if (discardPending && mirror->mirror) mirror->mirror->cancelPending();
            testMirrors.remove (i);
        }
    if (! windowByPlugin.contains (key)) return;
    auto* w = windowByPlugin[key];
    windowByPlugin.remove (key);
    if (discardPending)
        if (auto* editorWindow = dynamic_cast<EditorWindow*> (w))
            if (editorWindow->parameterMirror)
                editorWindow->parameterMirror->cancelPending();
    for (int i = editorWindows.size(); --i >= 0;)
        if (editorWindows[i] == w)
            editorWindows.remove (i);   // OwnedArray deletes it
}

} // namespace mosh
