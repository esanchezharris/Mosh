#pragma once

#include <juce_core/juce_core.h>

#include <cstdint>

/** Where the sound Mosh plays comes out: a loudspeaker the microphone can hear, or
    headphones it cannot. The speaker guard in the UI turns live monitoring off on the
    first and back on with the second, so this is deliberately a three-way answer:
    `unknown` means "the hardware does not say", and the UI then falls back to the
    device's name (ui/src/v3/vocalSetup.ts looksLikeSpeakers).

    What Mosh and JUCE do when the open output goes away (read from the sources on
    2026-12-02, not reproduced by pulling a plug):

      - On an Apple Silicon Mac the headphone jack is its own CoreAudio device
        ("External Headphones") that appears and disappears; the speakers are another
        ("MacBook Pro Speakers"). On older Macs it is one device ("Built-in Output") whose
        data source flips between 'hdpn' and 'ispk'.
      - JUCE's CoreAudioIODeviceType listens for kAudioHardwarePropertyDevices, rescans,
        and Mosh's aggregate-aware type (MacCoreAudioAggregateType.cpp) forwards the change
        unless only its own private aggregates came or went.
      - juce::AudioDeviceManager::audioDeviceListChanged then looks for the OPEN device's
        name in the list. Mosh's open device is named after the OUTPUT (a single device, a
        CombinedDeviceProxy, or JUCE's two-device combiner), so losing the output means
        "gone": JUCE closes it and re-initialises from its last explicit settings, which
        still name the lost device, fails, and falls back to the SYSTEM DEFAULT output.
        That fallback asks for the channel counts Mosh opened with at launch (no inputs),
        so the input closes too; the loop's claim (activateAudioInput) reopens it at the
        next record start.
      - After the fallback `getAudioDeviceSetup().outputDeviceName` -- and so
        `snapshot.audio.outputDevice` -- names the fallback device. Nothing told the UI.
      - When the lost device comes back, the open device is still listed, so JUCE does
        nothing on its own. Mosh puts the intended output back (planOutputRestore). Until
        2026-12-14 the intention existed only after a hand pick in Settings, so a friend who
        never picked stayed on the speakers after a replug; now the output JUCE lost is
        ADOPTED as the intention when there is none (lostOutputToAdopt).
      - audio-device.xml is not rewritten by the fallback itself, but the next
        activateAudioInput / set_buffer_size writes the manager's state with the fallback
        as the chosen output, so the next launch opens the speakers even with the
        headphones plugged in.

    Hence the two halves here: the route classifier, and the planner for putting back the
    output the user chose (MoshOps.AudioRoute.cpp keeps that choice in its own file).

    Pure and engine-free: tests/test_output_route.cpp. The CoreAudio half is
    MacOutputRouteWatcher.{h,cpp}. */
namespace mosh::audio
{
enum class OutputRoute { unknown, speakers, headphones };

[[nodiscard]] inline const char* outputRouteName (OutputRoute route) noexcept
{
    switch (route)
    {
        case OutputRoute::speakers:   return "speakers";
        case OutputRoute::headphones: return "headphones";
        case OutputRoute::unknown:    break;
    }
    return "unknown";
}

[[nodiscard]] constexpr std::uint32_t fourCC (char a, char b, char c, char d) noexcept
{
    return (std::uint32_t ((unsigned char) a) << 24) | (std::uint32_t ((unsigned char) b) << 16)
         | (std::uint32_t ((unsigned char) c) << 8) | std::uint32_t ((unsigned char) d);
}

// CoreAudio's kAudioDeviceTransportType* values, spelled out so this header (and its
// tests) need no CoreAudio headers. MacOutputRouteWatcher.cpp static_asserts them.
namespace transport
{
    inline constexpr std::uint32_t builtIn     = fourCC ('b', 'l', 't', 'n');
    inline constexpr std::uint32_t aggregate   = fourCC ('g', 'r', 'u', 'p');
    inline constexpr std::uint32_t virtualDev  = fourCC ('v', 'i', 'r', 't');
    inline constexpr std::uint32_t usb         = fourCC ('u', 's', 'b', ' ');
    inline constexpr std::uint32_t bluetooth   = fourCC ('b', 'l', 'u', 'e');
    inline constexpr std::uint32_t bluetoothLE = fourCC ('b', 'l', 'e', 'a');
    inline constexpr std::uint32_t hdmi        = fourCC ('h', 'd', 'm', 'i');
    inline constexpr std::uint32_t displayPort = fourCC ('d', 'p', 'r', 't');
    inline constexpr std::uint32_t airPlay     = fourCC ('a', 'i', 'r', 'p');
    inline constexpr std::uint32_t thunderbolt = fourCC ('t', 'h', 'u', 'n');
}

// The built-in output's data sources (kAudioDevicePropertyDataSource, output scope).
namespace dataSource
{
    inline constexpr std::uint32_t headphones      = fourCC ('h', 'd', 'p', 'n');
    inline constexpr std::uint32_t internalSpeaker = fourCC ('i', 's', 'p', 'k');
}

/** What the HAL says about the output device. `found` is false when no device of that
    name exists (headless, a non-Mac build, or the name is stale). */
struct OutputRouteFacts
{
    bool          found = false;
    std::uint32_t transportType = 0;
    bool          hasDataSource = false;
    std::uint32_t dataSource = 0;
    bool          hasJack = false;
    bool          jackConnected = false;
    juce::String  name;
};

/** The same test the UI makes (vocalSetup.ts looksLikeSpeakers): "MacBook Pro Speakers",
    "iMac Speakers", "Speaker", or the old "Built-in Output". */
[[nodiscard]] inline bool nameLooksLikeSpeakers (const juce::String& deviceName)
{
    const auto name = deviceName.trim().toLowerCase();
    if (name == "built-in output")
        return true;
    for (int at = name.indexOf ("speaker"); at >= 0; at = name.indexOf (at + 1, "speaker"))
    {
        int end = at + 7;
        if (end < name.length() && name[end] == 's')
            ++end;
        const auto next = end < name.length() ? name[end] : juce::juce_wchar (0);
        if (! (juce::CharacterFunctions::isLetterOrDigit (next) || next == '_'))
            return true;
    }
    return false;
}

[[nodiscard]] inline bool nameLooksLikeHeadphones (const juce::String& deviceName)
{
    return deviceName.containsIgnoreCase ("headphone");
}

/** Only what the hardware is sure of.
      - Built-in: the data source decides ('hdpn' / 'ispk'). Without one (Apple Silicon:
        the jack is its own device) the name does, then a connected jack.
      - HDMI, DisplayPort, AirPlay: a television or a room, i.e. speakers.
      - USB, Bluetooth, Thunderbolt, aggregate, virtual: an interface or a headset or a
        speaker -- the transport cannot tell, so `unknown`, even when the name says
        "Speakers". The UI's name tiebreak covers that; guessing here would let a
        Bluetooth speaker called "Headphones" switch monitoring on. */
[[nodiscard]] inline OutputRoute classifyOutputRoute (const OutputRouteFacts& facts)
{
    if (! facts.found)
        return OutputRoute::unknown;

    switch (facts.transportType)
    {
        case transport::hdmi:
        case transport::displayPort:
        case transport::airPlay:
            return OutputRoute::speakers;

        case transport::builtIn:
            if (facts.hasDataSource)
            {
                if (facts.dataSource == dataSource::headphones)      return OutputRoute::headphones;
                if (facts.dataSource == dataSource::internalSpeaker) return OutputRoute::speakers;
            }
            if (nameLooksLikeHeadphones (facts.name)) return OutputRoute::headphones;
            if (nameLooksLikeSpeakers (facts.name))   return OutputRoute::speakers;
            if (facts.hasJack && facts.jackConnected)  return OutputRoute::headphones;
            return OutputRoute::unknown;

        default:
            break;
    }
    return OutputRoute::unknown;
}

// ── Putting back the output the user chose ─────────────────────────────────────────

/** Everything the decision needs, gathered by MoshOps on the message thread. */
struct OutputRestoreFacts
{
    juce::String intendedType;       // the device type of the user's last explicit choice
    juce::String intendedOutput;     // its output device; empty = the user never chose one
    juce::String currentType;
    juce::String currentOutput;      // what is open now
    bool intendedListed = false;     // the intended output is in the type's device list
    bool audioWanted = false;        // this session uses audio at all (false headless)
    bool recording = false;          // a take is rolling
    bool commandRunning = false;     // inside execute(): never re-open a device under a command
    bool pinnedByEnvironment = false;// MOSH_AUDIO_OUTPUT_DEVICE chose this run's device
    bool failedSinceListed = false;  // already tried since it (re)appeared, and it failed
    bool openTimedOut = false;       // the bounded open already timed out on it in this run
};

/** The outputs whose BOUNDED open has timed out in this process: nothing opens one of them
    again unasked (planOutputRestore's openTimedOut). Kept per device NAME -- a launch that
    stalled on a Bluetooth output says nothing about the headphones the user then picked by
    hand, and their unplug / replug must still be put back.

    A launch setup that names no output (the system default) times out under the empty
    name, which matches no intended output: the restore's own probe (MoshEngine::
    probeOutputOpen) is bounded too, and records the real name if that one stalls. */
class TimedOutOutputs
{
public:
    /** The bounded open of `outputName` timed out. */
    void timedOut (const juce::String& outputName)   { names.addIfNotAlreadyThere (outputName); }
    /** `outputName` opened and answered -- at launch, on Retry, or because the user picked
        it by hand (set_audio_device). It may be put back unasked again. */
    void opened (const juce::String& outputName)     { names.removeString (outputName); }
    [[nodiscard]] bool contains (const juce::String& outputName) const { return names.contains (outputName); }

private:
    juce::StringArray names;
};

enum class OutputRestore
{
    nothing,   // nothing to put back
    wait,      // it should go back, but not now -- ask again on a later tick
    apply      // re-open the intended output now
};

/** What MoshOps knows when the open output may have just been lost (friends round 2,
    2026-12-14). Gathered on the relay path, before the route is re-published. */
struct LostOutputFacts
{
    juce::String previousOutput;     // the output the last audio_route published
    juce::String currentOutput;      // what is open now
    juce::String intendedOutput;     // the intention on file; empty = none
    bool previousListed = true;      // the previous output is still in the type's device list
    bool commandRunning = false;     // inside execute(): a command is switching devices
    bool restoring = false;          // planOutputRestore's own re-open is in progress
    bool pinnedByEnvironment = false;// MOSH_AUDIO_OUTPUT_DEVICE chose this run's device
};

/** The output to remember as the user's intention, or empty. An output that was open only
    because launch opened it (audio-device.xml, the system default) was never an intention,
    so on a replug planOutputRestore had nothing to put back (the owner, 2026-12-13: "replug
    did not restore"). When JUCE LOSES the open output -- it moved to another and the old one
    is no longer listed, which is the fallback and not a switch -- and nothing is on file, the
    lost one becomes the intention. An explicit pick still replaces it, so this never acts
    against a choice. Never under a command (a set_audio_device or a buffer change can swap
    devices for its own reasons), never during the restore itself, never when the
    environment pinned the device. On an unplug the first notification still sees the
    headphones open (previous == current): nothing; the one after JUCE's fallback adopts. */
[[nodiscard]] inline juce::String lostOutputToAdopt (const LostOutputFacts& f)
{
    if (f.previousOutput.isEmpty() || f.previousOutput == f.currentOutput)
        return {};
    if (f.previousListed || f.intendedOutput.isNotEmpty())
        return {};
    if (f.commandRunning || f.restoring || f.pinnedByEnvironment)
        return {};
    return f.previousOutput;
}

/** The intended output is put back whenever it is available and is not what is open --
    at launch (audio-device.xml may carry a fallback) and when a lost device returns.
    An explicit set_audio_device REPLACES the intention, so this can never undo a choice:
    after the user picks the speakers with the headphones still plugged in, the speakers
    ARE the intended output. Never during a take: re-opening the device would end it. */
[[nodiscard]] inline OutputRestore planOutputRestore (const OutputRestoreFacts& f)
{
    if (f.intendedOutput.isEmpty() || f.pinnedByEnvironment || ! f.audioWanted)
        return OutputRestore::nothing;
    if (f.intendedType.isNotEmpty() && f.intendedType != f.currentType)
        return OutputRestore::nothing;
    if (f.intendedOutput == f.currentOutput)
        return OutputRestore::nothing;
    if (! f.intendedListed || f.failedSinceListed)
        return OutputRestore::nothing;
    // A device whose open stalled once is never opened again unasked (AUD-017): the user
    // picks it by hand, or presses Retry.
    if (f.openTimedOut)
        return OutputRestore::nothing;
    if (f.recording || f.commandRunning)
        return OutputRestore::wait;
    return OutputRestore::apply;
}

/** A restore ASKED FOR by a click (set_audio_device {restoreIntended:true}, sent by a HEAR
    click over the speakers; friends round 2 review, 2026-12-14). The click is not a choice
    of device, so it goes by the same rules as the automatic restore: never during a take
    (re-opening the device would end it), never a device whose bounded open stalled or
    failed since it reappeared, never one that is not plugged in. Returns why not, in the
    singer's words, or empty when it may go ahead (the caller still probes the open first).
    `commandRunning` is ignored: the asking command is the one running. */
[[nodiscard]] inline juce::String restoreOnRequestRefusal (OutputRestoreFacts f)
{
    f.commandRunning = false;
    if (f.intendedOutput.isEmpty())
        return "No output was chosen to switch back to";
    if (f.intendedOutput == f.currentOutput && (f.intendedType.isEmpty() || f.intendedType == f.currentType))
        return {};                                   // already open: nothing to refuse
    if (f.recording)
        return "A take is recording: Mosh switches back to " + f.intendedOutput + " when it ends";
    if (! f.intendedListed)
        return f.intendedOutput + " is not plugged in";
    if (f.openTimedOut || f.failedSinceListed)
        return f.intendedOutput + " did not open last time; pick it in Settings to try again";
    switch (planOutputRestore (f))
    {
        case OutputRestore::apply:   return {};
        case OutputRestore::wait:    return "Mosh switches back to " + f.intendedOutput + " in a moment";
        case OutputRestore::nothing: break;
    }
    return "Mosh cannot switch back to " + f.intendedOutput + " now; pick it in Settings";
}
} // namespace mosh::audio
