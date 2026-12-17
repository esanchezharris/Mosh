// Where Mosh's sound comes out, and when the output the user chose is put back
// (audio/OutputRoute.h). Pure: the CoreAudio facts are handed in. The watcher itself
// (audio/MacOutputRouteWatcher.cpp) gets one read-only case against whatever hardware
// this machine has -- it adds listeners and reads properties, and changes nothing.

#include <catch2/catch_test_macros.hpp>
#include "audio/MacOutputRouteWatcher.h"
#include "audio/OutputRoute.h"

using namespace mosh::audio;

namespace
{
OutputRouteFacts device (std::uint32_t transportType, const juce::String& name)
{
    OutputRouteFacts f;
    f.found = true;
    f.transportType = transportType;
    f.name = name;
    return f;
}

OutputRouteFacts withSource (OutputRouteFacts f, std::uint32_t source)
{
    f.hasDataSource = true;
    f.dataSource = source;
    return f;
}

OutputRestoreFacts fellBack()
{
    // The owner's case: chose the headphones, they were pulled, JUCE fell back to the
    // speakers, and now the headphones are listed again.
    OutputRestoreFacts f;
    f.intendedType = "CoreAudio";
    f.intendedOutput = "External Headphones";
    f.currentType = "CoreAudio";
    f.currentOutput = "MacBook Pro Speakers";
    f.intendedListed = true;
    f.audioWanted = true;
    return f;
}
}

TEST_CASE ("output route: names", "[output-route]")
{
    CHECK (juce::String (outputRouteName (OutputRoute::unknown)) == "unknown");
    CHECK (juce::String (outputRouteName (OutputRoute::speakers)) == "speakers");
    CHECK (juce::String (outputRouteName (OutputRoute::headphones)) == "headphones");
    CHECK (transport::builtIn == 0x626c746eu);       // 'bltn'
    CHECK (dataSource::headphones == 0x6864706eu);   // 'hdpn'
    CHECK (dataSource::internalSpeaker == 0x6973706bu); // 'ispk'
}

TEST_CASE ("output route: a device that is not there is unknown", "[output-route]")
{
    CHECK (classifyOutputRoute ({}) == OutputRoute::unknown);
    auto gone = device (transport::builtIn, "MacBook Pro Speakers");
    gone.found = false;
    CHECK (classifyOutputRoute (gone) == OutputRoute::unknown);
}

TEST_CASE ("output route: Apple Silicon, the jack is its own built-in device", "[output-route]")
{
    // The primary path: no data source on either device, the name tells them apart.
    CHECK (classifyOutputRoute (device (transport::builtIn, "External Headphones")) == OutputRoute::headphones);
    CHECK (classifyOutputRoute (device (transport::builtIn, "MacBook Pro Speakers")) == OutputRoute::speakers);
    CHECK (classifyOutputRoute (device (transport::builtIn, "Mac Studio Speakers")) == OutputRoute::speakers);
    CHECK (classifyOutputRoute (device (transport::builtIn, "iMac Speaker")) == OutputRoute::speakers);
    CHECK (classifyOutputRoute (device (transport::builtIn, "Front Line Out")) == OutputRoute::unknown);
}

TEST_CASE ("output route: one built-in device, the data source decides", "[output-route]")
{
    const auto builtIn = device (transport::builtIn, "Built-in Output");
    CHECK (classifyOutputRoute (withSource (builtIn, dataSource::headphones)) == OutputRoute::headphones);
    CHECK (classifyOutputRoute (withSource (builtIn, dataSource::internalSpeaker)) == OutputRoute::speakers);
    // The data source beats the name, both ways.
    CHECK (classifyOutputRoute (withSource (device (transport::builtIn, "MacBook Pro Speakers"), dataSource::headphones))
           == OutputRoute::headphones);
    CHECK (classifyOutputRoute (withSource (device (transport::builtIn, "External Headphones"), dataSource::internalSpeaker))
           == OutputRoute::speakers);
    // A source this does not know ('lout') falls through to the name, then to the jack.
    CHECK (classifyOutputRoute (withSource (builtIn, fourCC ('l', 'o', 'u', 't'))) == OutputRoute::speakers);
    CHECK (classifyOutputRoute (builtIn) == OutputRoute::speakers);   // "Built-in Output", nothing else known

    auto jack = device (transport::builtIn, "Line Out");
    jack.hasJack = true;
    CHECK (classifyOutputRoute (jack) == OutputRoute::unknown);       // nothing plugged in
    jack.jackConnected = true;
    CHECK (classifyOutputRoute (jack) == OutputRoute::headphones);
    // A connected jack does not overrule a device that is plainly the speakers.
    auto speakers = device (transport::builtIn, "MacBook Pro Speakers");
    speakers.hasJack = true;
    speakers.jackConnected = true;
    CHECK (classifyOutputRoute (speakers) == OutputRoute::speakers);
}

TEST_CASE ("output route: a television or a room is speakers", "[output-route]")
{
    CHECK (classifyOutputRoute (device (transport::hdmi, "LG TV")) == OutputRoute::speakers);
    CHECK (classifyOutputRoute (device (transport::displayPort, "Studio Display")) == OutputRoute::speakers);
    CHECK (classifyOutputRoute (device (transport::airPlay, "Living Room")) == OutputRoute::speakers);
    // ...whatever it is called.
    CHECK (classifyOutputRoute (device (transport::hdmi, "Headphones")) == OutputRoute::speakers);
}

TEST_CASE ("output route: the transport cannot tell for interfaces and headsets", "[output-route]")
{
    CHECK (classifyOutputRoute (device (transport::usb, "Scarlett 2i2 USB")) == OutputRoute::unknown);
    CHECK (classifyOutputRoute (device (transport::bluetooth, "AirPods Pro")) == OutputRoute::unknown);
    CHECK (classifyOutputRoute (device (transport::bluetoothLE, "Hearing Aid")) == OutputRoute::unknown);
    CHECK (classifyOutputRoute (device (transport::thunderbolt, "Apollo Twin")) == OutputRoute::unknown);
    CHECK (classifyOutputRoute (device (transport::aggregate, "Aggregate Device")) == OutputRoute::unknown);
    CHECK (classifyOutputRoute (device (transport::virtualDev, "BlackHole 2ch")) == OutputRoute::unknown);
    CHECK (classifyOutputRoute (device (0, "Mystery")) == OutputRoute::unknown);
    // The name is not trusted off the built-in transport: the UI's own tiebreak covers it.
    CHECK (classifyOutputRoute (device (transport::bluetooth, "JBL Headphones")) == OutputRoute::unknown);
    CHECK (classifyOutputRoute (device (transport::usb, "USB Speakers")) == OutputRoute::unknown);
}

TEST_CASE ("output route: the speakers name test matches the UI's", "[output-route]")
{
    // ui/src/v3/vocalSetup.ts looksLikeSpeakers: /speakers?\b/i or exactly "Built-in Output".
    CHECK (nameLooksLikeSpeakers ("MacBook Pro Speakers"));
    CHECK (nameLooksLikeSpeakers ("iMac Speakers"));
    CHECK (nameLooksLikeSpeakers ("speaker"));
    CHECK (nameLooksLikeSpeakers ("Speakers (2)"));
    CHECK (nameLooksLikeSpeakers ("  Built-in Output  "));
    CHECK (nameLooksLikeSpeakers ("Speakerphone Speakers"));   // the second occurrence counts
    CHECK_FALSE (nameLooksLikeSpeakers ("Speakerphone"));
    CHECK_FALSE (nameLooksLikeSpeakers ("Speakers2"));
    CHECK_FALSE (nameLooksLikeSpeakers ("Built-in Output 2"));
    CHECK_FALSE (nameLooksLikeSpeakers ("External Headphones"));
    CHECK_FALSE (nameLooksLikeSpeakers (""));
    CHECK (nameLooksLikeHeadphones ("External Headphones"));
    CHECK (nameLooksLikeHeadphones ("headphone"));
    CHECK_FALSE (nameLooksLikeHeadphones ("MacBook Pro Speakers"));
}

TEST_CASE ("output restore: the chosen output goes back when it returns", "[output-route][output-restore]")
{
    CHECK (planOutputRestore (fellBack()) == OutputRestore::apply);
}

TEST_CASE ("output restore: never during a take or under a command; asked again later", "[output-route][output-restore]")
{
    auto f = fellBack();
    f.recording = true;
    CHECK (planOutputRestore (f) == OutputRestore::wait);
    f = fellBack();
    f.commandRunning = true;
    CHECK (planOutputRestore (f) == OutputRestore::wait);
}

TEST_CASE ("output restore: nothing to do", "[output-route][output-restore]")
{
    SECTION ("the user never chose an output")
    {
        auto f = fellBack();
        f.intendedOutput.clear();
        CHECK (planOutputRestore (f) == OutputRestore::nothing);
    }
    SECTION ("it is already what is open")
    {
        auto f = fellBack();
        f.currentOutput = f.intendedOutput;
        CHECK (planOutputRestore (f) == OutputRestore::nothing);
    }
    SECTION ("it is still unplugged -- even mid-take this is nothing, not wait")
    {
        auto f = fellBack();
        f.intendedListed = false;
        CHECK (planOutputRestore (f) == OutputRestore::nothing);
        f.recording = true;
        CHECK (planOutputRestore (f) == OutputRestore::nothing);
    }
    SECTION ("an explicit choice replaced the intention: the speakers ARE intended")
    {
        // set_audio_device "MacBook Pro Speakers" with the headphones still plugged in.
        auto f = fellBack();
        f.intendedOutput = "MacBook Pro Speakers";
        CHECK (planOutputRestore (f) == OutputRestore::nothing);
    }
    SECTION ("a headless session")
    {
        auto f = fellBack();
        f.audioWanted = false;
        CHECK (planOutputRestore (f) == OutputRestore::nothing);
    }
    SECTION ("this run's device was named in the environment (a harness, the live smoke)")
    {
        auto f = fellBack();
        f.pinnedByEnvironment = true;
        CHECK (planOutputRestore (f) == OutputRestore::nothing);
    }
    SECTION ("it was tried since it reappeared and would not open: once, not every tick")
    {
        auto f = fellBack();
        f.failedSinceListed = true;
        CHECK (planOutputRestore (f) == OutputRestore::nothing);
    }
    SECTION ("its bounded open already timed out in this run: never opened again unasked")
    {
        auto f = fellBack();
        f.openTimedOut = true;
        CHECK (planOutputRestore (f) == OutputRestore::nothing);
        f.recording = true;       // ...and it is not parked as "wait" either
        CHECK (planOutputRestore (f) == OutputRestore::nothing);
    }
    SECTION ("the choice was made under another device type")
    {
        auto f = fellBack();
        f.currentType = "Windows Audio";
        CHECK (planOutputRestore (f) == OutputRestore::nothing);
        f.intendedType.clear();   // an intention with no recorded type still applies
        CHECK (planOutputRestore (f) == OutputRestore::apply);
    }
}

TEST_CASE ("output route watcher: builds and lets go; a name nothing has reads unknown", "[output-route][output-route-watcher]")
{
    // What this proves: the watcher constructs and destructs with the system listeners, and
    // a name no device has is "not found / unknown". It does NOT exercise the per-device
    // listeners (that needs a real device name: the hidden HAL dump below, and the live
    // smoke) nor the callback (there is no message loop in this binary).
    {
        OutputRouteWatcher watcher ([] {});

        // A name nothing has: not found, unknown.
        watcher.setOutputName ("no such output device 7f3a");
        CHECK_FALSE (watcher.facts().found);
        CHECK (watcher.facts().name == "no such output device 7f3a");
        CHECK (watcher.route() == OutputRoute::unknown);

        watcher.setOutputName ({});
        CHECK_FALSE (watcher.facts().found);
        CHECK (watcher.facts().name.isEmpty());
        CHECK (watcher.route() == OutputRoute::unknown);
    }
   #if JUCE_MAC
    CHECK (OutputRouteWatcher::supported());
   #else
    CHECK_FALSE (OutputRouteWatcher::supported());
   #endif
}

#if JUCE_MAC
#include "audio/CombinedAudioDevice.h"
#include <iostream>

// Hidden: prints what the HAL says about every output device on THIS machine, through
// the same watcher and the same device list the app uses. Read-only (a device scan and
// property reads; nothing is opened or changed). Run it to see how a given Mac presents
// its jack:   MoshTests "[.output-route-live]"
TEST_CASE ("output route, live: every output device on this machine", "[.output-route-live]")
{
    auto type = createCoreAudioTypeWithPrivateAggregates();
    REQUIRE (type != nullptr);
    type->scanForDevices();
    const auto names = type->getDeviceNames (false);
    REQUIRE (names.size() > 0);

    OutputRouteWatcher watcher ([] {});
    for (const auto& name : names)
    {
        watcher.setOutputName (name);
        const auto f = watcher.facts();
        CHECK (f.found);   // every name JUCE lists resolves to a HAL device
        const auto code = [] (std::uint32_t v)
        {
            char text[5] = { char (v >> 24), char (v >> 16), char (v >> 8), char (v), 0 };
            return v == 0 ? std::string ("-") : std::string (text);
        };
        std::cout << "[output-route-live] \"" << name << "\" transport=" << code (f.transportType)
                  << " dataSource=" << (f.hasDataSource ? code (f.dataSource) : std::string ("none"))
                  << " jack=" << (f.hasJack ? (f.jackConnected ? "connected" : "empty") : "none")
                  << " route=" << outputRouteName (classifyOutputRoute (f))
                  << (type->getDefaultDeviceIndex (false) == names.indexOf (name) ? "  (system default)" : "")
                  << std::endl;
    }
}
#endif

TEST_CASE ("output restore: a timed-out open bars only THAT output", "[output-route][output-restore]")
{
    TimedOutOutputs timedOut;
    CHECK_FALSE (timedOut.contains ("AirPods"));

    // Launch stalls on the saved Bluetooth output; the app runs without audio.
    timedOut.timedOut ("AirPods");
    timedOut.timedOut ("AirPods");
    CHECK (timedOut.contains ("AirPods"));

    // The user picks the headphones by hand, unplugs them and plugs them back in: they
    // never timed out, so they are put back. (This was a run-wide flag: nothing was.)
    CHECK_FALSE (timedOut.contains ("External Headphones"));
    auto f = fellBack();
    f.intendedOutput = "External Headphones";
    f.openTimedOut = timedOut.contains (f.intendedOutput);
    CHECK (planOutputRestore (f) == OutputRestore::apply);
    // The one that stalled is still never opened unasked.
    f.intendedOutput = "AirPods";
    f.openTimedOut = timedOut.contains (f.intendedOutput);
    CHECK (planOutputRestore (f) == OutputRestore::nothing);

    // A hand pick of another output clears nothing for the one that stalled...
    timedOut.opened ("External Headphones");
    CHECK (timedOut.contains ("AirPods"));
    // ...and a hand pick (or a Retry) that opens the stalled one clears it: it works now.
    timedOut.opened ("AirPods");
    CHECK_FALSE (timedOut.contains ("AirPods"));
    f.openTimedOut = timedOut.contains (f.intendedOutput);
    CHECK (planOutputRestore (f) == OutputRestore::apply);

    // A launch setup that named no output times out under the empty name: it bars no
    // named output (the restore's own probe is bounded and records the real name).
    timedOut.timedOut ({});
    CHECK_FALSE (timedOut.contains ("External Headphones"));
}

// ── The lost output becomes the intention (friends round 2, 2026-12-14) ────────────────
// The owner launched on the headphones without ever picking them in Settings, unplugged
// them, plugged them back in, and Mosh stayed on the speakers: nothing was on file to put
// back. These cases are the two notifications an Apple Silicon unplug produces, then the
// replug through planOutputRestore.
namespace
{
LostOutputFacts afterFallback()
{
    LostOutputFacts f;
    f.previousOutput = "External Headphones";   // what the last audio_route published
    f.currentOutput  = "MacBook Pro Speakers";  // JUCE's fallback to the system default
    f.previousListed = false;                   // the jack's device is gone
    return f;
}
}

TEST_CASE ("lost output: the fallback adopts the lost headphones as the intention", "[output-route][output-restore][lost-output]")
{
    SECTION ("(a) unplug, first notification: the headphones are still what is open")
    {
        auto f = afterFallback();
        f.currentOutput = "External Headphones";
        CHECK (lostOutputToAdopt (f).isEmpty());
    }
    SECTION ("(b) after JUCE fell back, with nothing on file: adopt the headphones")
    {
        CHECK (lostOutputToAdopt (afterFallback()) == "External Headphones");
    }
    SECTION ("(c) an intention already exists: a hand pick is never replaced")
    {
        auto f = afterFallback();
        f.intendedOutput = "MacBook Pro Speakers";
        CHECK (lostOutputToAdopt (f).isEmpty());
        f.intendedOutput = "External Headphones";
        CHECK (lostOutputToAdopt (f).isEmpty());
    }
    SECTION ("(d) the previous output is still listed: a switch, not a loss")
    {
        auto f = afterFallback();
        f.previousListed = true;
        CHECK (lostOutputToAdopt (f).isEmpty());
    }
    SECTION ("(e) under a command, during the restore, or pinned by the environment")
    {
        auto f = afterFallback();
        f.commandRunning = true;
        CHECK (lostOutputToAdopt (f).isEmpty());
        f = afterFallback();
        f.restoring = true;
        CHECK (lostOutputToAdopt (f).isEmpty());
        f = afterFallback();
        f.pinnedByEnvironment = true;
        CHECK (lostOutputToAdopt (f).isEmpty());
    }
    SECTION ("(f) launch: nothing was published yet")
    {
        auto f = afterFallback();
        f.previousOutput.clear();
        CHECK (lostOutputToAdopt (f).isEmpty());
    }
}

TEST_CASE ("lost output: the adopted intention puts the headphones back on replug, never mid-take", "[output-route][output-restore][lost-output]")
{
    // Unplug: the relay call after the fallback adopts the headphones.
    const auto adopted = lostOutputToAdopt (afterFallback());
    REQUIRE (adopted == "External Headphones");

    // Still unplugged: nothing to restore yet.
    OutputRestoreFacts f;
    f.intendedType = "CoreAudio";
    f.intendedOutput = adopted;
    f.currentType = "CoreAudio";
    f.currentOutput = "MacBook Pro Speakers";
    f.audioWanted = true;
    f.intendedListed = false;
    CHECK (planOutputRestore (f) == OutputRestore::nothing);

    // Replug: the headphones are listed again and the speakers are open -> re-open them.
    f.intendedListed = true;
    CHECK (planOutputRestore (f) == OutputRestore::apply);

    // ...but during a take it waits for the next idle tick.
    f.recording = true;
    CHECK (planOutputRestore (f) == OutputRestore::wait);

    // And the next unplug (headphones open again, then lost) adopts nothing new: the
    // intention is on file, and it already names them.
    auto again = afterFallback();
    again.intendedOutput = adopted;
    CHECK (lostOutputToAdopt (again).isEmpty());
}

TEST_CASE ("a HEAR click's restore request goes by the automatic restore's rules", "[output-route][output-restore][restore-request]")
{
    // The owner's case after the replug: the headphones are listed again, the speakers are
    // open, and the singer clicks HEAR. The click asks for the headphones back
    // (set_audio_device {restoreIntended:true}); native decides, not the click.
    OutputRestoreFacts f;
    f.intendedType = "CoreAudio";
    f.intendedOutput = "External Headphones";
    f.currentType = "CoreAudio";
    f.currentOutput = "MacBook Pro Speakers";
    f.audioWanted = true;
    f.intendedListed = true;
    f.commandRunning = true;              // the asking command is the one running
    CHECK (restoreOnRequestRefusal (f).isEmpty());

    SECTION ("never during a take: re-opening the device would end it")
    {
        f.recording = true;
        const auto why = restoreOnRequestRefusal (f);
        CHECK (why.startsWith ("A take is recording"));
        CHECK (why.contains ("External Headphones"));
    }
    SECTION ("never a device whose bounded open stalled (AUD-017) or failed since it reappeared")
    {
        f.openTimedOut = true;
        CHECK (restoreOnRequestRefusal (f).contains ("did not open last time"));
        f.openTimedOut = false;
        f.failedSinceListed = true;
        CHECK (restoreOnRequestRefusal (f).contains ("did not open last time"));
    }
    SECTION ("not plugged in, no intention, the environment's pin, another device type: refused")
    {
        auto unplugged = f;
        unplugged.intendedListed = false;
        CHECK (restoreOnRequestRefusal (unplugged) == "External Headphones is not plugged in");
        auto none = f;
        none.intendedOutput = {};
        CHECK (restoreOnRequestRefusal (none).isNotEmpty());
        auto pinned = f;
        pinned.pinnedByEnvironment = true;
        CHECK (restoreOnRequestRefusal (pinned).isNotEmpty());
        auto otherType = f;
        otherType.intendedType = "Aggregate";
        CHECK (restoreOnRequestRefusal (otherType).isNotEmpty());
    }
    SECTION ("already open: nothing to refuse")
    {
        f.currentOutput = f.intendedOutput;
        f.recording = true;
        CHECK (restoreOnRequestRefusal (f).isEmpty());
    }
}
