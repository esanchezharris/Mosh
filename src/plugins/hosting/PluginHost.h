#pragma once

#include <tracktion_engine/tracktion_engine.h>
#include "PluginScanWatchdog.h"
#include <atomic>
#include <functional>

namespace mosh
{
namespace te = tracktion::engine;

/** VST3 hosting (04 PART 1), driven entirely through MoshOps commands.
    Owns plugin scanning (into the engine's KnownPluginList) and the native
    editor pop-out windows (03 §4). No UI coupling beyond the command surface. */
class PluginHost
{
public:
    /** @param stateDirectory  where the catalog, block reasons and scan pedal are
                                read + written (MoshEngine::pluginStateDir()).
        @param seedDirectory   read-only fallback for a catalog / reasons file not yet
                                written in stateDirectory; empty = none. */
    PluginHost (te::Engine& e, juce::File stateDirectory, juce::File seedDirectory);
    ~PluginHost();

    /** Initialise formats + load/scan plugins into the KnownPluginList. The
        catalog is PERSISTED (plugin-catalog.xml in the state directory: the shared
        ~/Library/Mosh copy for the GUI, a private one for harness runs) and
        restored on startup; the curated VST3 scan runs only on a cold catalog.
        Metadata scans are in-process; bundles without VST3 moduleinfo use the
        slow scan only when MOSH_SCAN_SLOW_VST3=1 is set, with each bundle loaded
        in its own bounded Mosh child and no in-process fallback.
        AU cataloging is an opt-in (MOSH_SCAN_AU=1) experimental feature.
        D2: the cold-start AU sweep now runs OUT-OF-PROCESS with the same stall
        watchdog rescan() uses, so a HANGING AudioUnit is killed (~25 s) instead of
        freezing first launch; a CRASH is still recovered next launch via the
        dead-mans-pedal/blocklist. VST3 (the primary format) is always scanned + safe.
        NOTE: only one GUI / deep-scan process should scan AUs at a time -- their
        dead-mans-pedal file is shared under ~/Library/Mosh/ and is not
        multi-process-safe.  INS-002 / INS-005. */
    void initialise();

    /** Re-enumerate the catalog (INS-005). VST3 (curated, fast) and/or AudioUnit
        (env/opt-in, slow + risky) are cataloged into the KnownPluginList and the
        result persisted.
        IMPORTANT: when includeAU is true, this function MUST be called from a
        background thread.  JUCE marshals AU component instantiation to the message
        thread and there is no per-component timeout, so a hanging AU stalls the UI.
        Only crashes are recovered on the next launch (dead-mans-pedal/blocklist);
        a hang requires a forced restart.  MoshOps.cmdRescanPlugins() always routes
        AU-including scans to a background std::thread for this reason.
        VST3-only rescans (includeAU=false) are fast + safe on any thread.
        @param clearFirst  drop the existing types before scanning.
        @param includeVST3  re-enumerate the VST3 plug-in folders.
        @param includeAU    also enumerate+catalog .component AudioUnits.
        @param slowVST3    load modules for VST3 bundles without moduleinfo.json
                           (catches plug-ins the fast path can't see); each bundle
                           is isolated in a bounded direct child. Must NOT run on
                           the message thread — MoshOps drives it on a background
                           thread, like the AU path. */
    int rescan (bool clearFirst, bool includeVST3, bool includeAU, bool slowVST3 = false);

    /** Available plugin descriptions (from the KnownPluginList). */
    juce::Array<juce::PluginDescription> available() const;

    /** The plugin blocklist (INS-005) — file identifiers a crashing scan quarantined
        (via the dead-mans-pedal) or the user blocked manually. These never appear in
        available()/list_plugins. */
    juce::StringArray blocklist() const;
    void blockPlugin   (const juce::String& pluginId);   // manual quarantine
    bool unblockPlugin (const juce::String& pluginId);   // retry one quarantine
    void clearBlocklist();                                // un-quarantine all

    /** FIT-003 — why `pluginId` (a raw fileOrIdentifier, as returned by blocklist())
        is blocked: "crash_or_hang" if the dead-mans-pedal auto-quarantined it after a
        scan crash/hang, "manual" if blockPlugin() was called directly, or an empty
        string if it isn't blocked / predates this tracking. Persisted alongside the
        catalog so the reason survives a relaunch. */
    juce::String blockReasonFor (const juce::String& pluginId) const;

    /** TEST-ONLY: simulate a dead-mans-pedal crash/hang recovery without an actual
        relaunch, by writing `pluginId` to the pedal file and then running the exact
        same recovery path initialise() runs at real startup. Production code never
        calls this — recovery normally happens exactly once, automatically, at the
        top of initialise(). Used by --selftest to prove the "crash_or_hang" reason
        is recorded correctly (a genuine hang cannot be simulated headlessly — see
        PROGRESS/PR notes — but the recovery-and-tag bookkeeping this exercises is the
        same code path a real hang's next launch runs). */
    void debugSimulateCrashRecovery (const juce::String& pluginId);

    /** Where this host reads + writes its catalog, block reasons and scan pedal. */
    juce::File stateDirectory() const { return stateDir; }

    /** Find a description by Tracktion identifier string; scans the file lazily
        if the id looks like a path we haven't seen. Slow VST3 scanning is
        opt-in via MOSH_SCAN_SLOW_VST3=1. Returns false if unknown. */
    bool findDescription (const juce::String& pluginId, juce::PluginDescription& out);

    /** Called after a distinct user change in a native editor. Returning false means
        the mutation was rejected by the command seam and the listener must resync to
        `before` (for example, a collaborator currently owns the track). */
    using EditorParameterCallback =
        std::function<bool (te::AutomatableParameter&, float before, float after)>;

    /** Open (or focus) the native editor window for a hosted plugin (03 §4).
        Parameter gestures are mirrored through callback for the lifetime of the window. */
    void openEditor (te::Plugin&, EditorParameterCallback = {});
    /** Close the plugin's editor. With discardPending, a gesture still in flight in it
        (a drag the user has not let go of) is dropped instead of being delivered through
        the callback: a plugin being removed must not write a parameter step on its way
        out (friends round 2: remove_master_plugin used to add a stray
        set_master_plugin_param undo step and log line). */
    void closeEditor (te::Plugin&, bool discardPending = false);
    /** Close every editor and test mirror, discarding pending gestures: at teardown and
        before MoshOps replaces the Edit (an editor holds its plugin, which must be released
        while its Edit still exists). */
    void closeAllEditors();
    /** Close, discarding pending gestures, every editor (and test mirror) whose plugin is
        not in `live`: after undo / redo / a history jump took a plugin out of the Edit.
        `beforeClosing` runs once, only when there is something to close (MoshOps waits
        there for the audio thread to leave the old graph). */
    void closeEditorsNotIn (const juce::Array<te::Plugin*>& live, std::function<void()> beforeClosing = {});
    /** How many editor windows are open (selftests). */
    int numOpenEditors() const { return editorWindows.size(); }
    /** TEST-ONLY: the parameter mirror an editor window would attach, without a window (a
        headless selftest has no native editor; built-in plugins have none either). It
        lives until closeEditor / closeEditorsNotIn for that plugin, exactly like an
        editor's mirror. */
    void attachParameterMirrorForTests (te::Plugin&, EditorParameterCallback);
    int numTestMirrors() const { return testMirrors.size(); }

    static juce::String idFor (const juce::PluginDescription&);

private:
    void scanFile (const juce::File&);                   // VST3 (path-based)
    void scanInstalledVST3();                            // enumerate the VST3 plug-in folders
    void scanAUComponents();                             // AudioUnit (.component) catalog (slow/risky)
    void loadCatalog();                                  // recreateFromXml if present
    void saveCatalog();                                  // createXml → plugin-catalog.xml
    void checkpointCatalog();                            // periodic saveCatalog() during a rescan sweep
    void recoverFromDeadMansPedal();                     // blocklist a prior crasher, then clear
    void finishWatchedPluginScan (const juce::String&);  // reset + persist an AU watchdog quarantine
    juce::File catalogFile()   const;
    juce::File deadMansPedal() const;
    juce::File readableStateFile (const juce::File& own) const;   // own copy, else the seed's
    void closeEditorByKey (const juce::String& key, bool discardPending = false);

    // FIT-003 — WHY each blocklist entry was added, keyed by the raw fileOrIdentifier
    // (the same key blocklist()/blockPlugin() use). "crash_or_hang" | "manual".
    // Persisted in its own small file (NOT inside the JUCE-owned catalog XML, which
    // createXml()/recreateFromXml() fully own the shape of) so a relaunch remembers it.
    void blockPluginWithReason (const juce::String& pluginId, const juce::String& reason);
    void loadBlockReasons();
    void saveBlockReasons();
    juce::File blockReasonsFile() const;
    juce::StringPairArray blockReasons;

    te::Engine& engine;
    const juce::File stateDir;
    const juce::File seedDir;
    juce::OwnedArray<juce::DocumentWindow> editorWindows;
    juce::HashMap<juce::String, juce::DocumentWindow*> windowByPlugin;
    struct TestMirror;
    juce::OwnedArray<TestMirror> testMirrors;
    bool initialised = false;
    bool vst3SlowScan = false;   // set during a rescan(slowVST3=true): scanFile loads modules
    // Bumped per plugin (scanFile + the AU sweep): progress for UI/checkpoints and the
    // AU-only Tracktion watchdog. Deep VST3 children own their timeout individually.
    std::atomic<int> scanFilesProcessed { 0 };
    PluginScanWatchdogState scanWatchdog;
    // Single-flight latch: only one rescan() runs at a time (a second concurrent scan
    // would race the OOP flag, the watchdog, and the dead-mans-pedal).
    std::atomic<bool> scanInProgress { false };
    // Incremental catalog checkpoint: during a deep rescan() the catalog is re-saved
    // every kCatalogCheckpointInterval plugins, so an interrupted sweep (the user
    // killing a slow Waves AU scan, or a crash) keeps the progress made so far instead
    // of discarding everything back to the last phase boundary. saveCatalog() writes
    // atomically (temp file + rename), so a kill mid-write never corrupts the catalog.
    // Touched only on the scan thread (rescan() seeds it; scanFile/scanAUComponents
    // advance it in lock-step with scanFilesProcessed), so it needs no extra locking.
    static constexpr int kCatalogCheckpointInterval = 20;
    std::atomic<int> lastCatalogCheckpoint { 0 };

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (PluginHost)
};

} // namespace mosh
