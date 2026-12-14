// The "audio_route" event and putting back the output the user chose.
//
// The owner, 2026-11: "HEAR did not automatically turn off when I unplugged headphones and
// also didn't switch back automatically when I plugged them back in."
//
// WHAT HAPPENS WITHOUT THIS (audio/OutputRoute.h has the full account, read from the JUCE
// and Mosh sources): pulling the headphones removes the open output device; JUCE closes it
// and falls back to the system default (the speakers), and the snapshot's
// audio.outputDevice changes -- but no event says so. Plugging them back in does nothing:
// the speakers are still a listed device, so JUCE stays on them, and the next
// activateAudioInput writes the speakers into audio-device.xml as the chosen output, so
// the next launch opens the speakers as well. The owner's log shows the result: a
// hand-made set_audio_device "External Headphones" right after launch and again later.
//
// WHAT THIS ADDS.
//   - snapshot.audio.outputRoute: "speakers" | "headphones" | "unknown" (additive; always
//     "unknown" headless and off macOS), and audio.intendedOutputDevice once there is one.
//   - "audio_route" {outputRoute, outputDevice}: emitted when either changes. Volatile-style
//     notice, not a command, never in the JSONL log. The UI's speaker guard acts on the
//     payload and does one snapshot refresh; this side sends no snapshot_invalidated with it.
//   - The intended output. An explicit set_audio_device {outputDevice} records the choice
//     in <session>/audio-output-intent.json, apart from audio-device.xml (which JUCE's state
//     overwrites with whatever is open). When that device is available and is not the open
//     one -- at launch, or when it reappears -- it is re-opened through the same path as
//     set_audio_device and logged as set_audio_device, origin "native", undoable:false,
//     args.restoredIntended:true. Never during a take or inside a command (it waits for the
//     next idle timer tick), once per reappearance if it fails, and never against a choice:
//     picking another output REPLACES the intention.
//   - The LOST output as the intention (friends round 2, 2026-12-14). A friend who never
//     picked an output in Settings had no intention on file, so a replug restored nothing
//     and HEAR then fed back through the speakers. When JUCE loses the open output and no
//     intention exists, the lost one is adopted (audio/OutputRoute.h lostOutputToAdopt) and
//     written to the same file with "implicit": true; the replug restore then applies.
//
// The watcher exists only when this session asked for audio, so --selftest and every other
// headless run never touch CoreAudio here.
#include "MoshOps.h"
#include "MoshOpsInternal.h"

namespace mosh
{
using namespace juce;

namespace
{
constexpr const char* kIntentFile = "audio-output-intent.json";
constexpr int64 kMaxIntentBytes = 4096;
}

void MoshOps::destroyOutputRouteWatcher()
{
    audioDeviceChangeRelay_.reset();
    outputRouteWatcher_.reset();
}

void MoshOps::ensureOutputRouteWatcher()
{
    if (outputRouteWatcher_ != nullptr || ! eng.audioRequested())
        return;

    // A run whose device was named in the environment (a harness, the live smoke) keeps
    // that device until someone picks another by hand.
    outputPinnedByEnvironment_ = SystemStats::getEnvironmentVariable ("MOSH_AUDIO_OUTPUT_DEVICE", {}).trim().isNotEmpty();

    outputRouteWatcher_ = std::make_unique<audio::OutputRouteWatcher> ([this] { outputRouteChanged(); });
    audioDeviceChangeRelay_ = std::make_unique<AudioDeviceChangeRelay> (*this, adm());
    outputRouteChanged();   // the first reading, and the launch-time restore
}

bool MoshOps::publishOutputRoute()
{
    if (outputRouteWatcher_ == nullptr)
        return false;

    const auto output = adm().getAudioDeviceSetup().outputDeviceName;
    outputRouteWatcher_->setOutputName (output);
    const String route = audio::outputRouteName (outputRouteWatcher_->route());
    if (route == outputRoute_ && output == outputRouteDevice_)
        return false;

    outputRoute_ = route;
    outputRouteDevice_ = output;
    auto* payload = new DynamicObject();
    payload->setProperty ("outputRoute", route);
    payload->setProperty ("outputDevice", output);
    emit ("audio_route", var (payload));
    return true;
}

void MoshOps::outputRouteChanged()
{
    if (outputRouteWatcher_ == nullptr || restoringIntendedOutput_)
        return;
    // BEFORE publishing: outputRouteDevice_ still names what the last audio_route said, which
    // is the output that may just have been lost.
    {
        auto& dm = adm();
        juce::StringArray listed;
        if (auto* type = dm.getCurrentDeviceTypeObject())
            listed = type->getDeviceNames (false);
        adoptLostOutputIfDue (outputRouteDevice_, dm.getAudioDeviceSetup().outputDeviceName, listed);
    }
    publishOutputRoute();
    restoreIntendedOutputIfDue();
}

juce::String MoshOps::adoptLostOutputIfDue (const juce::String& previous, const juce::String& current,
                                            const juce::StringArray& listedOutputs)
{
    audio::LostOutputFacts facts;
    facts.previousOutput = previous;
    facts.currentOutput = current;
    facts.intendedOutput = intendedOutput().output;
    facts.previousListed = listedOutputs.contains (previous);
    facts.commandRunning = execDepth_ > 0;
    facts.restoring = restoringIntendedOutput_;
    facts.pinnedByEnvironment = outputPinnedByEnvironment_;
    const auto adopt = audio::lostOutputToAdopt (facts);
    if (adopt.isEmpty())
        return {};
    // Persisted like a hand pick (audio-output-intent.json, with "implicit": true for the
    // reader of the file; intendedOutput() ignores extra keys). A later hand pick replaces it.
    rememberIntendedOutput (adm().getCurrentAudioDeviceType(), adopt);
    const auto file = eng.sessionDir().getChildFile (kIntentFile);
    auto parsed = JSON::parse (file);
    if (auto* o = parsed.getDynamicObject())
    {
        o->setProperty ("implicit", true);
        file.replaceWithText (JSON::toString (parsed));
    }
    return adopt;
}

MoshOps::IntendedOutput MoshOps::intendedOutput()
{
    if (! intendedOutputLoaded_)
    {
        intendedOutputLoaded_ = true;
        intendedOutput_ = {};
        const auto file = eng.sessionDir().getChildFile (kIntentFile);
        if (file.existsAsFile() && file.getSize() <= kMaxIntentBytes)
        {
            const auto parsed = JSON::parse (file);
            intendedOutput_.type = parsed.getProperty ("type", var()).toString();
            intendedOutput_.output = parsed.getProperty ("outputDevice", var()).toString();
        }
    }
    return intendedOutput_;
}

void MoshOps::rememberIntendedOutput (const juce::String& type, const juce::String& output)
{
    intendedOutputLoaded_ = true;
    intendedOutput_ = { type, output };
    outputPinnedByEnvironment_ = false;   // a choice made by hand outranks the environment
    outputRestoreFailed_ = false;
    outputRestorePending_ = false;

    const auto file = eng.sessionDir().getChildFile (kIntentFile);
    if (output.isEmpty())
    {
        file.deleteFile();
        return;
    }
    auto* o = new DynamicObject();
    o->setProperty ("type", type);
    o->setProperty ("outputDevice", output);
    file.replaceWithText (JSON::toString (var (o)));
}

audio::OutputRestoreFacts MoshOps::outputRestoreFacts()
{
    const auto intended = intendedOutput();
    auto& dm = adm();
    audio::OutputRestoreFacts facts;
    facts.intendedType = intended.type;
    facts.intendedOutput = intended.output;
    facts.currentType = dm.getCurrentAudioDeviceType();
    facts.currentOutput = dm.getAudioDeviceSetup().outputDeviceName;
    if (intended.output.isNotEmpty())
        if (auto* type = dm.getCurrentDeviceTypeObject())
            facts.intendedListed = type->getDeviceNames (false).contains (intended.output);
    facts.audioWanted = eng.audioRequested();
    facts.recording = eng.edit().getTransport().isRecording() || loopCurrent_.active;
    facts.commandRunning = execDepth_ > 0;
    facts.pinnedByEnvironment = outputPinnedByEnvironment_;
    facts.failedSinceListed = outputRestoreFailed_ && facts.intendedListed;
    facts.openTimedOut = eng.outputOpenTimedOut (intended.output);
    return facts;
}

juce::String MoshOps::restoreOnRequestRefusal()
{
    const auto facts = outputRestoreFacts();
    if (const auto why = audio::restoreOnRequestRefusal (facts); why.isNotEmpty())
        return why;
    if (facts.intendedOutput == facts.currentOutput)
        return {};
    // Nobody picked this device by hand, so its open is bounded first, exactly as the
    // automatic restore's is (a Bluetooth output can be listed before it can be opened).
    if (const auto refused = eng.probeOutputOpen (facts.intendedOutput); refused.isNotEmpty())
    {
        outputRestoreFailed_ = true;
        return facts.intendedOutput + " did not open: " + refused;
    }
    return {};
}

void MoshOps::restoreIntendedOutputIfDue()
{
    if (outputRouteWatcher_ == nullptr || restoringIntendedOutput_)
        return;

    const auto intended = intendedOutput();
    const auto previousOutput = adm().getAudioDeviceSetup().outputDeviceName;

    auto facts = outputRestoreFacts();
    if (! facts.intendedListed)
        outputRestoreFailed_ = false;   // gone again: its next appearance gets a fresh try
    facts.failedSinceListed = outputRestoreFailed_;

    const auto plan = audio::planOutputRestore (facts);
    outputRestorePending_ = plan == audio::OutputRestore::wait;
    if (plan != audio::OutputRestore::apply)
        return;

    const ScopedValueSetter<bool> restoring (restoringIntendedOutput_, true);
    auto* a = new DynamicObject();
    a->setProperty ("outputDevice", intended.output);
    a->setProperty ("restoredIntended", true);
    const var args (a);

    // Nobody asked for this open, so it is bounded first: a device can be listed before it
    // can be opened (Bluetooth), and applyAudioDeviceSetup opens on the message thread with
    // no limit. A probe that fails leaves the open device exactly as it is.
    if (const auto refused = eng.probeOutputOpen (intended.output); refused.isNotEmpty())
    {
        outputRestoreFailed_ = true;
        logLine ("set_audio_device", args, false, refused, false);
        return;
    }

    const auto error = applyAudioDeviceSetup (args);
    if (error.isNotEmpty())
    {
        outputRestoreFailed_ = true;
        logLine ("set_audio_device", args, false, error, false);
        // A failed open can leave no device at all. Go back to the one that was playing.
        if (! eng.audioReady() && previousOutput.isNotEmpty())
        {
            auto* back = new DynamicObject();
            back->setProperty ("outputDevice", previousOutput);
            if (applyAudioDeviceSetup (var (back)).isEmpty())
                eng.adoptOpenedAudioDevice();
        }
    }
    else
    {
        eng.adoptOpenedAudioDevice();
        logLine ("set_audio_device", args, true, {}, false);   // origin "native": no execute() owns it
    }

    // The audio_route event carries the UI's one refresh; without a change of route or
    // name (the failed case) the snapshot still moved (audioReady, the error text).
    if (! publishOutputRoute())
        emitSnapshotInvalidated();
}
} // namespace mosh
