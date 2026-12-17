#include <juce_gui_extra/juce_gui_extra.h>
#include <tracktion_engine/tracktion_engine.h>
#include "app/MainWindow.h"
#include "app/MacStateRestoration.h"
#include "files/SampleFolderAccess.h"
#include "app/MenuController.h"
#include "app/RecentMenuSignature.h"
#include "app/SelfTest.h"
#include "app/LiveInstrumentSmoke.h"
#include "app/MasterPluginRemoveSmoke.h"
#include "engine/AudioDeviceStartup.h"
#include "app/SparkleUpdater.h"
#include "engine/MoshEngine.h"
#include "engine/SessionPaths.h"
#include "moshops/MoshOps.h"
#include "plugins/hosting/Vst3ScanWorker.h"
#include "plugins/hosting/sandbox/SandboxHelper.h"
#include "state/ProjectName.h"
#include "remote/RemoteCompanionServer.h"
#include "brain/BrainProxy.h"
#include "brain/OwnerRuntime.h"
#include "generative/AiToolsInstaller.h"
#include "telemetry/CrashHandler.h"
#include "util/Env.h"
#include <exception>
#include <iostream>
#include <thread>
#include <utility>

namespace mosh
{
namespace te = tracktion::engine;

namespace
{
    // Non-interactive live brain round-trip — the command-line smoke for the native
    // brain_chat proxy. Resolves the provider from the env and prints the reply (or a
    // clean error). Returns 0 on a successful round-trip, 1 otherwise.
    int runBrainSmoke()
    {
        const auto prompt = juce::SystemStats::getEnvironmentVariable (
            "MOSH_BRAIN_SMOKE_PROMPT", "Greet me as Moshi in one short, upbeat line.");
        // Optional provider override for the smoke (so all three can be demoed without
        // touching MOSHI_BRAIN_PROVIDER, which .env.local sets). Empty → default pick.
        const auto requested = juce::SystemStats::getEnvironmentVariable ("MOSH_BRAIN_SMOKE_PROVIDER", {});

        juce::Array<juce::var> messages;
        auto* sys = new juce::DynamicObject();
        sys->setProperty ("role", "system");
        sys->setProperty ("content",
            "You are Moshi, a friendly in-app music collaborator. Reply ONLY with a "
            "compact JSON object of the form {\"say\": \"<one short line>\"}. JSON only.");
        messages.add (juce::var (sys));
        auto* usr = new juce::DynamicObject();
        usr->setProperty ("role", "user");
        usr->setProperty ("content", prompt);
        messages.add (juce::var (usr));

        const auto chosen = BrainProxy::resolve (requested);
        std::cerr << "brain-smoke: provider="
                  << (chosen.isComplete() ? chosen.id.toStdString() : std::string ("<none configured>"))
                  << "  model=" << chosen.model.toStdString()
                  << "\n             prompt=\"" << prompt.toStdString() << "\"" << std::endl;

        const auto r  = BrainProxy::chat (juce::var (messages), requested);
        const bool ok = (bool) r.getProperty ("ok", false);
        if (ok)
            std::cerr << "  OK  [" << r.getProperty ("provider", {}).toString().toStdString() << "/"
                      << r.getProperty ("model", {}).toString().toStdString() << "  "
                      << (int) r.getProperty ("ms", 0) << "ms]\n"
                      << "  content: " << r.getProperty ("content", {}).toString().toStdString() << std::endl;
        else
            std::cerr << "  FAIL: " << r.getProperty ("error", {}).toString().toStdString() << std::endl;
        return ok ? 0 : 1;
    }
}

class MoshApplication : public juce::JUCEApplication
{
public:
    MoshApplication() = default;

    const juce::String getApplicationName() override    { return "Mosh"; }
    const juce::String getApplicationVersion() override { return MOSH_VERSION_STRING; }
    bool moreThanOneInstanceAllowed() override          { return true; }   // allow scan children + headless runs

    void initialise (const juce::String& commandLine) override
    {
        // Plug-in sandbox helper (docs/PLUGIN-SANDBOX-DESIGN-2026-12-13.md §3): this
        // launch hosts ONE third-party plug-in for the Mosh that spawned it. It is
        // dispatched BEFORE the crash handler below, which is not signal-safe and counts a
        // launch with a heartbeat: a plug-in crash in a helper keeps macOS's default
        // behaviour (the system writes the report) and sends no telemetry. No engine,
        // MoshOps or window is ever built in a helper.
        if (const auto args = juce::JUCEApplicationBase::getCommandLineParameterArray();
            mosh::sandbox::isPluginHostCommand (args))
        {
            if (const int rc = mosh::sandbox::startPluginHost (args); rc != 0)
            {
                setApplicationReturnValue (rc);
                quit();
            }
            return;
        }

        // Crash/telemetry module (src/telemetry/, opt-in, privacy-respecting — see
        // docs/telemetry/PRIVACY.md). Installed as the very first statement so it
        // covers as much of the app's lifetime as possible. This is the ONE line
        // that module owns in Main.cpp.
        mosh::telemetry::installCrashHandler();

        // Out-of-process VST3 scan worker hook (04 §1.1): if this launch is a
        // scan child, handle it and bail before building any UI/engine.
        //
        // SCAN GUARD (tier wall): a scan path must NEVER reach the generative
        // GenerativeJobManager / the SA3 service. This child returns here BEFORE
        // MoshOps (and thus jobManager) is ever constructed, so plugin scanning is
        // structurally isolated from generative job orchestration. If a deep-scan CLI
        // entry (e.g. "--scan-plugins-deep") is ever (re)introduced, it MUST likewise
        // early-return before constructing MoshOps, and force MOSH_ENABLE_SA3=0 for
        // that process, so a scan can never warm SA3. (The in-session rescan_plugins
        // command runs on the message thread and also never touches jobManager — see
        // MoshOps::cmdRescanPlugins / PluginHost::rescan.)
        if (te::PluginManager::startChildProcessPluginScan (commandLine))
            return;

        const auto commandLineParameters =
            juce::JUCEApplicationBase::getCommandLineParameterArray();
        if (isVst3ScanWorkerCommand (commandLineParameters))
        {
            setApplicationReturnValue (runVst3ScanWorker (commandLineParameters));
            quit();
            return;
        }
        if (! commandLineParameters.isEmpty()
            && commandLineParameters[0] == "--audio-probe")
        {
            const auto request = audiostartup::parseProbeRequest (
                commandLineParameters);
            if (! request.valid)
            {
                setApplicationReturnValue (2);
                quit();
                return;
            }
            const auto error = audiostartup::runProbeChild (request);
            std::cout << audiostartup::probeResultLine (request.nonce, error).toStdString();
            setApplicationReturnValue (error.isEmpty() ? 0 : 1);
            quit();
            return;
        }

        // Non-interactive live brain round-trip (no engine/audio needed). Proves the
        // native brain_chat path end-to-end against the real provider resolved from
        // the environment. Prompt overridable via MOSH_BRAIN_SMOKE_PROMPT.
        if (commandLine.contains ("--brain-smoke"))
        {
            setApplicationReturnValue (runBrainSmoke());
            quit();
            return;
        }

        const bool undoSelfTest = commandLine.contains ("--selftest-undo");
        const bool goldenSelfTest = commandLine.contains ("--golden-selftest");
        const bool liveAudioSmoke = commandLine.contains ("--live-audio-smoke");
        const bool liveInstrumentSmoke = commandLine.contains ("--live-instrument-smoke");
        // Friends round 2 — the master-chain removal stall, reproduced on a real device
        // (src/app/MasterPluginRemoveSmoke.h; driven by scripts/master-plugin-remove-gate.sh).
        const bool masterPluginRemoveSmoke = commandLine.contains ("--master-plugin-remove-smoke");
        // REC-002 — live MIDI capture end-to-end. Needs a REAL device (no device ⇒ no
        // input instances ⇒ the routing fork is never taken), so it joins liveAudio below.
        const bool midiRecordSmoke = commandLine.contains ("--midi-record-smoke");
        const bool recordHoldSmoke = commandLine.contains ("--record-hold-smoke");   // CAP-001 run 1
        const bool latencyCalibrationSmoke = commandLine.contains ("--latency-calibration-smoke");   // LAT-001
        const bool v3VocalSmoke = commandLine.contains ("--v3-vocal-smoke");   // V3-vocal acceptance row, live loopback
        const bool v3BoothSmoke = commandLine.contains ("--v3-booth-smoke");   // the Booth's own UI path, live loopback
        const bool chordsStress = commandLine.contains ("--chords-stress");   // + Chords / undo on a live device (2026-09-23 heap corruption)
        // FINDINGS.md #7 follow-up (2026-09-24, coordinator review of commit 9b205295):
        // real mosh-log.jsonl showed the walkthrough's undo reverted a HIDDEN transaction
        // (not Keep) that appeared specifically while the transport was rolling between
        // Keep and the Source/Result audition -- a --run-script reproduction can't see
        // this because --run-script forces noAudio unconditionally (see `noAudio` below),
        // so transport.play() never actually engages there.
        const bool directReimagineAudioSmoke = commandLine.contains ("--direct-reimagine-audio-smoke");
        const bool disarmAfterExportSmoke = commandLine.contains ("--disarm-after-export-smoke");   // PR #730 round-3: disarm must survive export_audio's freed context
        const bool audioRecoverySmoke = commandLine.contains ("--audio-recovery-smoke");
        const bool audioRecoveryIsolationSmoke =
            commandLine.contains ("--audio-recovery-isolation-smoke");
        const bool scanDeep = commandLine.contains ("--scan-plugins-deep");
        const bool runScript = commandLine.contains ("--run-script");   // headless batch command runner
        const bool demoGui = commandLine.contains ("--demo3")
                          || commandLine.contains ("--demo5")
                          || commandLine.contains ("--demo6");
        const bool envNoAudio = juce::SystemStats::getEnvironmentVariable ("MOSH_NO_AUDIO", "0") == "1";
        const bool liveAudio = liveAudioSmoke || liveInstrumentSmoke || masterPluginRemoveSmoke || midiRecordSmoke || recordHoldSmoke || latencyCalibrationSmoke || v3VocalSmoke || v3BoothSmoke || chordsStress || directReimagineAudioSmoke || disarmAfterExportSmoke;
        const bool headless = undoSelfTest || goldenSelfTest
                           || commandLine.contains ("--selftest")
                           || audioRecoverySmoke || audioRecoveryIsolationSmoke;
        const bool noAudio = envNoAudio
                          || (headless
                              && ! audioRecoverySmoke
                              && ! audioRecoveryIsolationSmoke)
                          || scanDeep || runScript;

        // Owner-only Finder runtime: loading this mode-600 JSON is opt-in and
        // machine-local. startAsync sets the SA3 release policy immediately, then
        // loads/verifies the exact local model without delaying engine/audio/UI startup.
        if (! headless && ! liveAudio && ! scanDeep && ! runScript)
        {
            ownerRuntime = std::make_unique<LocalBrainManager> (OwnerRuntimeConfig::load());
            // Owner decision 2026-09-03: Local AI stays OFF until switched on.
            // launchAutoStart applies the SA3 release policy either way and only
            // spawns when owner-runtime.json sets autoStart.
            ownerRuntime->launchAutoStart();
        }

        // "Add AI tools" (docs/AI-TOOLS-OPTIONAL-BRIEF-2026-11-02.md). Idle until the
        // person asks; GUI only, so headless runs never install anything.
        if (! headless && ! liveAudio && ! scanDeep && ! runScript)
            aiTools = std::make_unique<mosh::AiToolsInstaller> (mosh::AiToolsInstaller::Paths::forThisApp());

        // SCAN GUARD (tier wall): a deep scan must NEVER warm the generative service.
        // Force MOSH_ENABLE_SA3=0 for THIS process BEFORE MoshOps (and thus jobManager)
        // is constructed below, so a scan can never spawn/warm SA3. (MOSH_SCAN_AU opts
        // the AU sweep in — a deep scan is the full VST3 + AU catalog.)
        if (scanDeep)
        {
            mosh::setEnvVar ("MOSH_ENABLE_SA3", "0");
            mosh::setEnvVar ("MOSH_SCAN_AU", "1");
        }

        // The session BASE leaf for this launch. MoshEngine turns it into the actual dir
        // (applying MOSH_SELFTEST_SESSION and per-process auto-isolation) — one place owns
        // that policy, see src/engine/SessionPaths.h.
        //
        // An empty base means "the interactive GUI", i.e. the owner's real "session" dir.
        // This ternary previously fell through to "session-selftest" for EVERY launch, and
        // #246 then inverted MoshEngine's precedence so that name won over the GUI leaf —
        // which quietly moved the interactive app into the very dir `--selftest` wipes with
        // deleteRecursively(). harnessSessionBase() keeps the GUI out of harness dirs, and
        // deliberately still hands a bare MOSH_NO_AUDIO=1 launch a harness base (it wipes,
        // so it must not land on "session").
        mosh::sessionpaths::HarnessModes modes;
        modes.selfTest       = commandLine.contains ("--selftest");   // also true for --selftest-undo
        modes.undoSelfTest   = undoSelfTest;                          // ...so undo is matched FIRST
        modes.goldenSelfTest = goldenSelfTest;
        modes.liveAudioSmoke = liveAudioSmoke || liveInstrumentSmoke || masterPluginRemoveSmoke || v3VocalSmoke || v3BoothSmoke || chordsStress || directReimagineAudioSmoke || disarmAfterExportSmoke;
        modes.midiRecordSmoke = midiRecordSmoke;
        modes.scanDeep       = scanDeep;
        modes.runScript      = runScript;
        modes.demoGui        = demoGui;
        modes.envNoAudio     = envNoAudio;
        const juce::String sessionBaseName =
            (audioRecoverySmoke || audioRecoveryIsolationSmoke)
            ? "session-audio-recovery-smoke"
            : mosh::sessionpaths::harnessSessionBase (modes);

        // Any non-interactive CLI launch (no one to dismiss a dialog) must suppress
        // AppKit's window-restoration "reopen after crash" modal BEFORE the engine ctor
        // pumps the run loop — otherwise a repeated-crash history makes NSPersistentUIRestorer
        // block the run forever (see MacStateRestoration.h). No-op off macOS.
        if (noAudio || liveAudio || demoGui
            || audioRecoverySmoke || audioRecoveryIsolationSmoke)
            disableAppKitStateRestoration();

        // Headless: no audio device, and an isolated cold session so the harness is
        // idempotent (it saves/reloads itself) and never touches the GUI session.
        // A3: MOSH_RUNSCRIPT_KEEP_SESSION=1 opts a run-script out of the cold-session wipe so a
        // crash-recovery test can stage state in run 1 and recover it in run 2 (same dir).
        // REQUIRES an explicit MOSH_SELFTEST_SESSION (an isolated leaf) so a non-wiping run can
        // never land on — and clobber — the owner's GUI "session" dir.
        const bool keepSession = runScript
            && juce::SystemStats::getEnvironmentVariable ("MOSH_RUNSCRIPT_KEEP_SESSION", {}).trim() == "1"
            && juce::SystemStats::getEnvironmentVariable ("MOSH_SELFTEST_SESSION", {}).trim().isNotEmpty();
        try
        {
            engine = std::make_unique<MoshEngine> ((! noAudio) || liveAudio,
                                                   /*freshSession=*/ (noAudio || liveAudio || demoGui
                                                                     || audioRecoverySmoke
                                                                     || audioRecoveryIsolationSmoke)
                                                                     && ! keepSession,
                                                   sessionBaseName);
        }
        catch (const std::exception& error)
        {
            std::cerr << "Mosh startup failed: " << error.what() << std::endl;
            setApplicationReturnValue (1);
            quit();
            return;
        }
        moshOps = std::make_unique<MoshOps> (*engine);
        if (ownerRuntime != nullptr)
            moshOps->setStableAudioUnloadSink ([this] (const juce::var& metrics)
            {
                if (ownerRuntime != nullptr) ownerRuntime->prewarmAfterStableAudioUnload (metrics);
            });
        remoteServer = std::make_unique<RemoteCompanionServer> (
            engine->sessionDir().getChildFile ("phone-takes"));
        remoteServer->setCommandHandler ([this] (const juce::var& cmd) { return moshOps->execute (cmd); });
        remoteServer->setSnapshotProvider ([this] { return moshOps->snapshot(); });

        if (audioRecoverySmoke || audioRecoveryIsolationSmoke)
        {
            const bool physicalMode = audioRecoverySmoke;
            auto probeTransportSurvivesArgv = [] (const juce::XmlElement* setup)
            {
                const auto result = audiostartup::runProbeProcess (
                    audiostartup::probeChildArguments (
                        juce::File::getSpecialLocation (juce::File::currentExecutableFile),
                        juce::Uuid().toString(),
                        setup,
                        2,
                        2,
                        60000),
                    audiostartup::kMinTimeoutMs);
                return result.status == audiostartup::ProbeProcessStatus::timedOut;
            };

            juce::XmlElement outputOnlySetup ("DEVICESETUP");
            outputOnlySetup.setAttribute ("audioOutputDeviceName",
                                          "MacBook Pro Speakers");
            juce::XmlElement inputOnlySetup ("DEVICESETUP");
            inputOnlySetup.setAttribute ("audioInputDeviceName", "BlackHole 2ch");
            const bool defaultArgvRoundTrip = probeTransportSurvivesArgv (nullptr);
            const bool outputOnlyArgvRoundTrip =
                probeTransportSurvivesArgv (&outputOnlySetup);
            const bool inputOnlyArgvRoundTrip =
                probeTransportSurvivesArgv (&inputOnlySetup);

            auto execute = [this] (const juce::String& name)
            {
                auto* command = new juce::DynamicObject();
                command->setProperty ("command", name);
                return moshOps->execute (juce::var (command));
            };

            const auto firstListStarted = juce::Time::getMillisecondCounterHiRes();
            const auto firstList = execute ("list_audio_devices");
            const auto firstListElapsedMs =
                juce::Time::getMillisecondCounterHiRes() - firstListStarted;
            const auto firstData = firstList.getProperty ("data", juce::var());
            const auto firstTypes = firstData.getProperty ("types", juce::var());
            const auto timeoutDeviceError = engine->audioDeviceError();

            auto* degradedPlayCommand = new juce::DynamicObject();
            degradedPlayCommand->setProperty ("command", "set_transport");
            auto* degradedPlayArgs = new juce::DynamicObject();
            degradedPlayArgs->setProperty ("action", "play");
            degradedPlayCommand->setProperty ("args", juce::var (degradedPlayArgs));
            const auto degradedPlay = moshOps->execute (juce::var (degradedPlayCommand));
            const auto degradedPlayError =
                degradedPlay.getProperty ("error", juce::var()).toString();
            const bool degradedPlayRejected =
                ! (bool) degradedPlay.getProperty ("ok", true)
                && degradedPlayError.isNotEmpty()
                && ! engine->edit().getTransport().isPlaying();

            const auto countDeviceNames = [] (const juce::var& types)
            {
                std::pair<int, int> counts;
                if (auto* typeArray = types.getArray())
                    for (const auto& type : *typeArray)
                    {
                        const auto outputs = type.getProperty ("outputs", juce::var());
                        const auto inputs = type.getProperty ("inputs", juce::var());
                        if (auto* outputArray = outputs.getArray())
                            counts.first += outputArray->size();
                        if (auto* inputArray = inputs.getArray())
                            counts.second += inputArray->size();
                    }
                return counts;
            };
            const auto firstDeviceCounts = countDeviceNames (firstTypes);

            const auto invalidSetupFile =
                engine->sessionDir().getChildFile ("audio-device.xml");
            const bool invalidSetupWritten =
                invalidSetupFile.replaceWithText ("<NOTDEVICE/>");
            const auto invalidRetryStarted =
                juce::Time::getMillisecondCounterHiRes();
            const auto invalidRetry = execute ("retry_audio_device");
            const auto invalidRetryElapsedMs =
                juce::Time::getMillisecondCounterHiRes() - invalidRetryStarted;
            const auto invalidRetryError =
                invalidRetry.getProperty ("error", juce::var()).toString();
            const bool invalidSetupRemoved = invalidSetupFile.deleteFile();

            if (physicalMode)
            {
                // The initial stall is a one-shot fault injection. The physical
                // retry must exercise a real device open rather than the injected
                // timeout a second time.
                mosh::unsetEnvVar ("MOSH_AUDIO_OPEN_STALL_MS");
                mosh::unsetEnvVar ("MOSH_AUDIO_OPEN_TIMEOUT_MS");
            }

            const auto retryStarted = juce::Time::getMillisecondCounterHiRes();
            const auto retry = execute ("retry_audio_device");
            const auto retryElapsedMs =
                juce::Time::getMillisecondCounterHiRes() - retryStarted;
            const auto retryError = retry.getProperty ("error", juce::var()).toString();

            const auto secondListStarted = juce::Time::getMillisecondCounterHiRes();
            const auto secondList = execute ("list_audio_devices");
            const auto secondListElapsedMs =
                juce::Time::getMillisecondCounterHiRes() - secondListStarted;
            const auto secondData = secondList.getProperty ("data", juce::var());
            const auto secondTypes = secondData.getProperty ("types", juce::var());
            const auto secondDeviceCounts = countDeviceNames (secondTypes);
            const int deviceTypeCount =
                secondTypes.isArray() ? secondTypes.getArray()->size() : 0;
            const int liveAudioFailures =
                physicalMode && (bool) retry.getProperty ("ok", false)
                    ? runLiveAudioSmoke (*engine, *moshOps) : 1;

            audiostartup::RecoveryGateEvidence recoveryEvidence;
            recoveryEvidence.degradedBeforeRetry =
                (bool) firstList.getProperty ("ok", false)
                && ! (bool) firstData.getProperty ("audioEnabled", true)
                && firstTypes.isArray() && ! firstTypes.getArray()->isEmpty()
                && firstDeviceCounts.first + firstDeviceCounts.second > 0
                && timeoutDeviceError.contains ("did not open within");
            recoveryEvidence.retryOk = (bool) retry.getProperty ("ok", false);
            recoveryEvidence.audioEnabledAfterRetry =
                (bool) secondData.getProperty ("audioEnabled", false);
            recoveryEvidence.deviceTypeCountAfterRetry = deviceTypeCount;
            recoveryEvidence.liveAudioFailures = liveAudioFailures;

            const bool commonPass = defaultArgvRoundTrip
                                 && outputOnlyArgvRoundTrip
                                 && inputOnlyArgvRoundTrip
                                 && recoveryEvidence.degradedBeforeRetry
                                 && degradedPlayRejected
                                 && firstListElapsedMs < 1000.0
                                 && invalidSetupWritten
                                 && ! (bool) invalidRetry.getProperty ("ok", true)
                                 && invalidRetryElapsedMs < audiostartup::kMinTimeoutMs
                                 && invalidRetryError.contains ("invalid or too large")
                                 && invalidSetupRemoved
                                 && (bool) secondList.getProperty ("ok", false)
                                 && secondTypes.isArray() && ! secondTypes.getArray()->isEmpty()
                                 && secondDeviceCounts.first + secondDeviceCounts.second > 0
                                 && secondListElapsedMs < 1000.0;
            const bool isolationPass = commonPass
                                    && ! (bool) retry.getProperty ("ok", true)
                                    && retryError.contains ("did not open within")
                                    && retryElapsedMs < 2000.0
                                    && ! (bool) secondData.getProperty ("audioEnabled", true)
                                    && engine->audioDeviceError().contains ("did not open within")
                                    && ! engine->hasAudio();
            const bool physicalPass = commonPass
                                   && retryElapsedMs
                                          < audiostartup::kDefaultTimeoutMs + 1000.0
                                   && audiostartup::physicalRecoveryPassed (recoveryEvidence)
                                   && engine->audioDeviceError().isEmpty()
                                   && engine->hasAudio();
            const bool pass = physicalMode ? physicalPass : isolationPass;

            auto* evidence = new juce::DynamicObject();
            evidence->setProperty ("mode",
                                   physicalMode ? "physical_recovery" : "isolation");
            if (physicalMode)
                evidence->setProperty ("pass", physicalPass);
            else
                evidence->setProperty ("isolationPass", isolationPass);
            evidence->setProperty ("defaultArgvRoundTrip", defaultArgvRoundTrip);
            evidence->setProperty ("outputOnlyArgvRoundTrip", outputOnlyArgvRoundTrip);
            evidence->setProperty ("inputOnlyArgvRoundTrip", inputOnlyArgvRoundTrip);
            evidence->setProperty ("audioEnabled",
                                   secondData.getProperty ("audioEnabled", false));
            evidence->setProperty ("firstDeviceTypeCount",
                                   firstTypes.isArray() ? firstTypes.getArray()->size() : -1);
            evidence->setProperty ("firstOutputDeviceCount", firstDeviceCounts.first);
            evidence->setProperty ("firstInputDeviceCount", firstDeviceCounts.second);
            evidence->setProperty ("deviceTypeCount", deviceTypeCount);
            evidence->setProperty ("outputDeviceCount", secondDeviceCounts.first);
            evidence->setProperty ("inputDeviceCount", secondDeviceCounts.second);
            evidence->setProperty ("firstListElapsedMs", firstListElapsedMs);
            evidence->setProperty ("degradedPlayRejected", degradedPlayRejected);
            evidence->setProperty ("degradedPlayError", degradedPlayError);
            evidence->setProperty ("retryOk", retry.getProperty ("ok", false));
            evidence->setProperty ("retryElapsedMs", retryElapsedMs);
            evidence->setProperty ("retryError", retryError);
            evidence->setProperty ("secondListElapsedMs", secondListElapsedMs);
            evidence->setProperty ("invalidSetupRetryOk",
                                   invalidRetry.getProperty ("ok", true));
            evidence->setProperty ("invalidSetupRetryElapsedMs",
                                   invalidRetryElapsedMs);
            evidence->setProperty ("invalidSetupRetryError", invalidRetryError);
            evidence->setProperty ("invalidSetupRemoved", invalidSetupRemoved);
            evidence->setProperty ("startupAudioDeviceError", timeoutDeviceError);
            if (physicalMode)
                evidence->setProperty ("liveAudioFailures", liveAudioFailures);
            evidence->setProperty ("audioDeviceError", engine->audioDeviceError());
            std::cout << juce::JSON::toString (juce::var (evidence), false).toStdString()
                      << std::endl;
            setApplicationReturnValue (pass ? 0 : 1);
            quit();
            return;
        }

        // Design-lab feed (opt-in): MOSH_LAB_FEED=1 autostarts the companion server
        // with a stable token (MOSH_LAB_TOKEN, default "mosh-lab") and a 24h TTL so
        // the playground at localhost:5180 can poll transport/levels. Never in
        // headless/selftest runs.
        if (! headless
            && juce::SystemStats::getEnvironmentVariable ("MOSH_LAB_FEED", "0") == "1")
        {
            const auto labToken = juce::SystemStats::getEnvironmentVariable ("MOSH_LAB_TOKEN", "mosh-lab");
            // Log the outcome either way: a silently-discarded bind failure here is
            // indistinguishable from "MOSH_LAB_FEED never reached the process" (e.g. an
            // `open` launch drops env vars), which has already cost a live-verification
            // session a misdiagnosis (PR #267).
            const auto labResult = remoteServer->startLabFeed (labToken);
            if (labResult.getProperty ("ok", false))
                std::cerr << "MOSH_LAB_FEED: companion server listening on port "
                          << (int) labResult.getProperty ("data", {}).getProperty ("port", 0) << std::endl;
            else
                std::cerr << "MOSH_LAB_FEED: companion server FAILED to start: "
                          << labResult.getProperty ("error", {}).toString().toStdString() << std::endl;
        }

        // Headless command-surface harness (06 §4): `Mosh --selftest`.
        if (undoSelfTest)
        {
            const int fails = runUndoSelfTest (*engine, *moshOps);
            setApplicationReturnValue (fails);
            quit();
            return;
        }

        if (goldenSelfTest)
        {
            const int fails = runGoldenSelfTest (*engine, *moshOps);
            setApplicationReturnValue (fails);
            quit();
            return;
        }

        // Headless deep plugin catalog sweep (terminal utility) — runs the hardened
        // out-of-process VST3 + AU scan with the hang-watchdog, prints the catalog +
        // quarantine list, and exits. Never builds the UI.
        //
        // The scan runs on a BACKGROUND thread and we RETURN (don't quit) so the JUCE
        // message loop keeps pumping — te's out-of-process child scanner is driven via
        // the message thread, so blocking it here would force in-process scanning and a
        // hostile plugin (NSWindow-on-load) would crash us off the main thread. On
        // completion the worker hops back to the message thread to print + quit.
        if (scanDeep)
        {
            std::thread ([this]
            {
                const int rc = runDeepPluginScan (*moshOps);
                juce::MessageManager::callAsync ([this, rc]
                {
                    setApplicationReturnValue (rc);
                    quit();
                });
            }).detach();
            return;
        }

        // Headless batch command runner (`Mosh --run-script`): execute a JSONL command
        // script against this isolated session, then exit. Composed with export_audio,
        // this drives the offline render-to-WAV verification harness. noAudio above, so
        // export_audio renders the chain offline (no device needed).
        if (runScript)
        {
            const int rc = runCommandScript (*engine, *moshOps);
            setApplicationReturnValue (rc);
            quit();
            return;
        }

        if (headless)
        {
            const int fails = runSelfTest (*engine, *moshOps);
            setApplicationReturnValue (fails);
            quit();
            return;
        }

        if (liveAudioSmoke)
        {
            const int fails = runLiveAudioSmoke (*engine, *moshOps);
            setApplicationReturnValue (fails);
            quit();
            return;
        }

        if (liveInstrumentSmoke)
        {
            const int fails = runLiveInstrumentSmoke (*engine, *moshOps);
            setApplicationReturnValue (fails);
            quit();
            return;
        }

        if (masterPluginRemoveSmoke)
        {
            const int fails = runMasterPluginRemoveSmoke (*engine, *moshOps);
            setApplicationReturnValue (fails);
            quit();
            return;
        }

        if (latencyCalibrationSmoke)
        {
            const int fails = runLatencyCalibrationSmoke (*engine, *moshOps);
            setApplicationReturnValue (fails);
            quit();
            return;
        }

        if (v3VocalSmoke)
        {
            const int fails = runV3VocalSmoke (*engine, *moshOps);
            setApplicationReturnValue (fails);
            quit();
            return;
        }

        if (v3BoothSmoke)
        {
            const int fails = runV3BoothSmoke (*engine, *moshOps);
            setApplicationReturnValue (fails);
            quit();
            return;
        }

        if (chordsStress)
        {
            const int fails = runChordsStress (*engine, *moshOps);
            setApplicationReturnValue (fails);
            quit();
            return;
        }

        if (directReimagineAudioSmoke)
        {
            const int fails = runDirectReimagineAudioSmoke (*engine, *moshOps);
            setApplicationReturnValue (fails);
            quit();
            return;
        }

        if (disarmAfterExportSmoke)
        {
            const int fails = runDisarmAfterExportSmoke (*engine, *moshOps);
            setApplicationReturnValue (fails);
            quit();
            return;
        }

        if (recordHoldSmoke)
        {
            const int fails = runRecordHoldSmoke (*engine, *moshOps);   // holds until killed
            setApplicationReturnValue (fails);
            quit();
            return;
        }

        if (midiRecordSmoke)
        {
            const int fails = runMidiRecordSmoke (*engine, *moshOps);
            setApplicationReturnValue (fails);
            quit();
            return;
        }

        mainWindow = std::make_unique<MainWindow> (getApplicationName());

        // Wire the swappable seam to the MoshOps spine (the ONLY backend coupling).
        auto& bridge = mainWindow->shell().bridge();
        bridge.setCommandHandler  ([this] (const juce::var& cmd) { return moshOps->executeFromUi (cmd); });
        const auto browserSessionDir = engine->sessionDir();
        auto generativeRead = moshOps->generativeReadHandler();
        bridge.setAsyncCommandHandler ([browserSessionDir, generativeRead] (const juce::var& cmd)
        {
            if (cmd.getProperty ("command", {}).toString() != "list_directory")
                return generativeRead (cmd);
            return MoshOps::executeFileBrowserReadOnly (
                browserSessionDir, cmd, sampleFolderPlaces());
        });
        // The engine-free fetch leg of generate_beat_recipe (worker thread); the
        // bridge re-enters executeFromUi on the message thread with the program
        // attached, so the apply leg keeps ordinary undo/logging semantics.
        bridge.setBeatRecipeFetchHandler ([this] (const juce::var& cmd)
        {
            return moshOps->fetchBeatRecipeProgram (cmd.getProperty ("args", juce::var()));
        });
        // The listening half of detect_clip_analysis (worker thread). Static: it is
        // handed a file path the message thread already resolved, and no engine.
        bridge.setClipAnalysisWorker ([] (const juce::String& clipId, const juce::String& filePath)
        {
            return MoshOps::clipAnalysisResult (clipId, juce::File (filePath));
        });
        bridge.setSnapshotProvider([this] { return moshOps->snapshot(); });
        bridge.setRevealAudioStallReportHandler ([this] { return moshOps->revealAudioStallReport(); });
        bridge.setRemoteStartHandler ([this] (const juce::var& args) { return remoteServer->startPairing (args); });
        bridge.setRemoteStopHandler  ([this] (const juce::var&) { return remoteServer->stopServer(); });
        bridge.setRemoteStatusProvider ([this] { return remoteServer->status(); });
        bridge.setBrainRuntimeStatusProvider ([this]
        {
            return ownerRuntime != nullptr ? ownerRuntime->status() : juce::var();
        });
        bridge.setBrainRuntimeStartHandler ([this]
        {
            if (ownerRuntime == nullptr) return juce::var();
            ownerRuntime->startAsync();
            return ownerRuntime->status();
        });
        bridge.setBrainRuntimeStopHandler ([this]
        {
            if (ownerRuntime == nullptr) return juce::var();
            ownerRuntime->stop();
            return ownerRuntime->status();
        });
        if (ownerRuntime != nullptr)
            ownerRuntime->setStatusCallback ([this] (juce::var status)
            {
                if (mainWindow != nullptr)
                    mainWindow->shell().bridge().emitEvent (juce::Identifier ("brain_runtime"), status);
            });
        if (aiTools != nullptr)
        {
            auto* installer = aiTools.get();
            bridge.setAiToolsHandlers ([installer] { return installer->status(); },
                                       [installer] { return installer->install(); },
                                       [installer] { return installer->cancel(); },
                                       [installer] { return installer->remove(); });
            // The installer reports from its worker thread; events go out on the
            // message thread. The UI re-reads snapshot.aiTools when a job ends.
            installer->setStatusCallback ([this] (juce::var status)
            {
                juce::MessageManager::callAsync ([this, status]
                {
                    if (mainWindow != nullptr)
                        mainWindow->shell().bridge().emitEvent (juce::Identifier ("ai_tools"), status);
                });
            });
        }
        // WP-11 best-of-n relays (brain traffic is UI-domain — same layering as
        // brain_chat, NOT MoshOps commands; the bridge runs these off-thread).
        bridge.setEscalateHandler ([this] (const juce::var& p) { return moshOps->escalateCandidates (p); });
        bridge.setArchivePairHandler ([this] (const juce::var& r)
        {
            auto* o = new juce::DynamicObject();
            o->setProperty ("ok", true);
            o->setProperty ("archived", moshOps->archiveDpoPair (r));
            return juce::var (o);
        });

        // Native macOS menu bar (File + Edit). It only forwards intents to the WebView
        // over the bridge event channel — the UI's runAction dispatcher turns each into
        // the matching MoshOps command (one definition of every command). The Recent
        // submenu reads the live session snapshot. (GUI only — never in headless runs.)
        //
        // FS-K2: the Sparkle updater is built here, BEFORE the menu, because the menu's
        // "Check for Updates…" item is only added when an updater actually exists —
        // isAvailable() is false unless Sparkle was compiled in AND a feed URL is
        // configured. It is not a MoshOps command (it mutates nothing in the session);
        // see src/app/SparkleUpdater.h.
        updater = std::make_unique<SparkleUpdater>();
        MenuController::UpdateAction onCheckForUpdates;
        if (updater->isAvailable())
        {
            std::cerr << "updates: Sparkle feed " << updater->feedUrl().toStdString() << std::endl;
            onCheckForUpdates = [this] { if (updater != nullptr) updater->checkForUpdates(); };
        }

        auto* bridgePtr = &bridge;
        // The Recent list straight from the engine: exactly what snapshot().session
        // .recentProjects is built from, without building a whole snapshot per read.
        auto currentRecents = [this]() -> juce::var
        {
            return engine != nullptr ? engine->recentProjects() : juce::var();
        };
        menuController = std::make_unique<MenuController> (
            [bridgePtr] (const juce::var& action) { bridgePtr->emitEvent (juce::Identifier ("mosh_menu"), action); },
            currentRecents,
            std::move (onCheckForUpdates));
        recentMenuGate.prime (currentRecents());   // the menu bar is built from this list

        moshOps->setEventSink ([&bridge, this, currentRecents] (const juce::var& e)
                               {
                                   bridge.emitEvent (juce::Identifier ("mosh_event"), e);
                                   if (remoteServer != nullptr)
                                       remoteServer->pushEvent (e);
                                   // Keep the File ▸ Open Recent submenu fresh after a
                                   // structural change (open/save-as/new updates the list) --
                                   // and ONLY then. JUCE rebuilds the whole NSMenu bar on
                                   // refresh(); doing that on every snapshot_invalidated
                                   // (several per batch) crashed inside the rebuild on
                                   // 2026-09-23 (PopupMenu::Item::~Item from NSMenuItem
                                   // dealloc). See app/RecentMenuSignature.h.
                                   if (menuController != nullptr
                                       && e.getProperty ("type", {}).toString() == "snapshot_invalidated"
                                       && recentMenuGate.shouldRefresh (currentRecents()))
                                       menuController->refresh();
                               });
        mainWindow->shell().load();

        // A2 — write the liveness sentinel now the GUI is up. If we crash before shutdown()
        // deletes it, the next launch detects the unclean exit (uncleanAtStartup) and the UI
        // surfaces a recovery notice. Must come AFTER the engine ctor latched the prior value.
        if (engine != nullptr)
            engine->markSessionRunning();

        // gap 1 — periodic auto-save once the GUI is live: every 30s, persist iff the
        // Edit is dirty, so a window-close or crash never loses more than ~30s of work.
        // Save-on-quit (shutdown) is the belt-and-suspenders. GUI-only — headless
        // harnesses return/quit before reaching here, so the timer is never armed.
        // The timer goes through MoshOps::autosaveTick so it waits out a Direct Re-Imagine
        // audition instead of restoring committed audio under the producer's ears. Explicit
        // Save, save-on-quit (shutdown below) and project switches are unchanged.
        autoSave.onTick = [this]
        {
            if (moshOps != nullptr)      moshOps->autosaveTick();
            else if (engine != nullptr)  engine->saveIfDirty();
        };
        autoSave.startTimer (30000);

        // Scripted Stage 3 demo: build a hosted-plugin session + open a native
        // editor, then leave the GUI running for visual verification.
        if (commandLine.contains ("--demo3"))
            juce::MessageManager::callAsync ([this] { runPluginDemo (*moshOps); });
        if (commandLine.contains ("--demo5"))
            juce::MessageManager::callAsync ([this] { runGenerativeDemo (*moshOps); });
        if (commandLine.contains ("--demo6"))
            juce::MessageManager::callAsync ([this] { runConsolidationDemo (*moshOps); });
    }

    void shutdown() override
    {
        autoSave.stopTimer();
        // gap 1 — save-on-quit: persist any unsaved work before teardown (GUI only;
        // headless harnesses have no mainWindow and manage their own isolated session).
        if (engine != nullptr && mainWindow != nullptr)
        {
            engine->saveIfDirty();
            engine->clearSessionRunning();   // A2 — clean exit: drop the sentinel LAST (after the save)
        }
        menuController.reset();   // tears down the macOS main menu before the window
        if (ownerRuntime != nullptr) ownerRuntime->setStatusCallback ({});
        ownerRuntime.reset();
        aiTools.reset();   // cancels a running install and waits for its step to stop
        mainWindow.reset();
        remoteServer.reset();
        moshOps.reset();
        engine.reset();
    }

    void systemRequestedQuit() override { quit(); }

    /** PRJ-NAME — double-clicking a .mosh in Finder.

        macOS routes BOTH "opened while Mosh was closed" (an openFiles event delivered
        just after applicationDidFinishLaunching) and "opened while it was already
        running" through this one callback, so handling it here covers both without a
        separate cold-start path.

        The open goes through MoshOps like every other mutation — never through the
        engine directly — so it gets the same validation, undo transaction, JSONL line
        and snapshot_invalidated as File → Open. That last part is what makes the WebView
        actually redraw the newly-opened project.

        Silently ignored when the arguments name no project (the headless/CLI modes all
        land here too) or when moshOps does not exist (a plugin-scan child, or a headless
        run that already quit). */
    void anotherInstanceStarted (const juce::String& commandLine) override
    {
        if (moshOps == nullptr)
            return;

        const auto path = mosh::projectname::projectPathFromOpenArgs (commandLine);
        if (path.isEmpty())
            return;

        auto* args = new juce::DynamicObject();
        args->setProperty ("command", "open_project");
        auto* inner = new juce::DynamicObject();
        inner->setProperty ("file", path);
        args->setProperty ("args", juce::var (inner));
        moshOps->execute (juce::var (args));

        if (mainWindow != nullptr)
            mainWindow->toFront (true);
    }

private:
    // GUI-only periodic auto-save (gap 1). Lambda-driven juce::Timer; armed after the
    // window loads, stopped + flushed in shutdown().
    struct AutoSaveTimer : juce::Timer
    {
        std::function<void()> onTick;
        void timerCallback() override { if (onTick) onTick(); }
    };

    std::unique_ptr<MoshEngine> engine;
    std::unique_ptr<MoshOps>    moshOps;
    std::unique_ptr<RemoteCompanionServer> remoteServer;
    std::unique_ptr<LocalBrainManager> ownerRuntime;
    std::unique_ptr<mosh::AiToolsInstaller> aiTools;
    std::unique_ptr<MainWindow> mainWindow;
    std::unique_ptr<MenuController> menuController;
    // N1: the menu bar is rebuilt only when File > Open Recent changed (message thread).
    recentmenu::RefreshGate recentMenuGate;
    // FS-K2. GUI-only, constructed before the menu so the menu knows whether an
    // updater exists at all. Never built in a headless run.
    std::unique_ptr<SparkleUpdater> updater;
    AutoSaveTimer autoSave;
};

} // namespace mosh

START_JUCE_APPLICATION (mosh::MoshApplication)
