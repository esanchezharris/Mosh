#include <catch2/catch_test_macros.hpp>

#include "moshops/LoopRecordTarget.h"
#include "moshops/RecordingLanding.h"
#include "moshops/RecWave.h"

TEST_CASE ("recording landing reports new clips", "[recording]")
{
    REQUIRE (mosh::recording::didLandClip (false, {}, {}));
    REQUIRE (mosh::recording::didLandClip (false, {}, "new take"));
}

TEST_CASE ("recording landing reports changed capture state", "[recording]")
{
    REQUIRE (mosh::recording::didLandClip (true, "<SEQUENCE/>", "<SEQUENCE><NOTE/></SEQUENCE>"));
    REQUIRE (mosh::recording::didLandClip (true, "<SEQUENCE/>", "<SEQUENCE><CONTROL/></SEQUENCE>"));
    REQUIRE (mosh::recording::didLandClip (true, "wave:0", "wave:1|Take 1"));
}

TEST_CASE ("recording landing ignores unrelated existing clip changes", "[recording]")
{
    REQUIRE_FALSE (mosh::recording::didLandClip (true, {}, {}));
    REQUIRE_FALSE (mosh::recording::didLandClip (true, "<SEQUENCE><NOTE/></SEQUENCE>",
                                                       "<SEQUENCE><NOTE/></SEQUENCE>"));
}

TEST_CASE ("recording landing reports complete and partial multi-track capture", "[recording]")
{
    REQUIRE (mosh::recording::captureApplied (2, 2, false));
    REQUIRE_FALSE (mosh::recording::captureApplied (2, 1, false));
    REQUIRE_FALSE (mosh::recording::captureApplied (1, 0, false));
    REQUIRE (mosh::recording::captureApplied (2, 0, true));
}

TEST_CASE ("recording-ending transport actions finalize the take first", "[recording]")
{
    // "continue" is Shift+Space (Live's Continue Playback). While recording the transport is
    // playing, so cmdSetTransport's wantsStop takes it as a stop -- and a stop that skips the
    // finalize lands a Booth pass unstamped (review of PR #730, 2026-09-23).
    for (const auto* action : { "stop", "toggle", "record", "to_start", "continue" })
        REQUIRE (mosh::recording::shouldFinalizeBeforeTransportAction (true, action));

    for (const auto* action : { "play", "to_end", "" })
        REQUIRE_FALSE (mosh::recording::shouldFinalizeBeforeTransportAction (true, action));

    REQUIRE_FALSE (mosh::recording::shouldFinalizeBeforeTransportAction (false, "stop"));
    REQUIRE_FALSE (mosh::recording::shouldFinalizeBeforeTransportAction (false, "continue"));   // a continue-START
}

TEST_CASE ("loop_stop ends whatever is recording", "[recording]")
{
    using mosh::recording::LoopStopRoute;
    using mosh::recording::loopStopRoute;

    // A pass the loop started is finalized as a pass: stamped, a Part, lastId moved.
    REQUIRE (loopStopRoute (true, true, true) == LoopStopRoute::finalizePass);

    // A recording the loop did NOT start (TopBar Record, then the Booth's or the phone's Stop
    // pad) is landed as an ordinary take. It used to go to the pass finalize, which returns at
    // once with no pass in flight, so the transport kept recording under a "Stopped before
    // recording began" receipt (review of PR #730, round 3, 2026-09-23).
    REQUIRE (loopStopRoute (true, false, true) == LoopStopRoute::landTake);

    REQUIRE (loopStopRoute (false, false, true) == LoopStopRoute::stopPlayback);
    REQUIRE (loopStopRoute (false, false, false) == LoopStopRoute::nothing);
}

TEST_CASE ("loop_stop's receipt says what the stop did", "[recording]")
{
    using mosh::recording::loopStopDetail;

    REQUIRE (loopStopDetail (/*wasRecording*/ true, /*stillRecording*/ false, /*landed*/ true) == "Stopped");
    REQUIRE (loopStopDetail (true, false, false) == "Stopped before recording began");   // the count-in
    REQUIRE (loopStopDetail (false, false, false) == "Stopped");                         // playback, or idle

    // Never "Stopped" while the transport is still recording: that is the receipt the old
    // route gave a take it left rolling.
    const auto stuck = loopStopDetail (true, true, false);
    REQUIRE (stuck.startsWith ("Still recording"));
    REQUIRE_FALSE (stuck.startsWith ("Stopped"));
}

TEST_CASE ("a loop toggle mid-take finalizes before .looping changes", "[recording]")
{
    using mosh::recording::shouldFinalizeBeforeLoopToggle;

    // Recording, and the requested value actually differs from the current one: this is
    // set_transport {loop} landing on a live take (2026-09-24 finding a).
    REQUIRE (shouldFinalizeBeforeLoopToggle (true, false, true));
    REQUIRE (shouldFinalizeBeforeLoopToggle (true, true, false));

    // Recording, but the requested value is what it already is: JUCE's CachedValue only
    // fires stopIfRecording on a real change, so there is nothing to finalize.
    REQUIRE_FALSE (shouldFinalizeBeforeLoopToggle (true, true, true));
    REQUIRE_FALSE (shouldFinalizeBeforeLoopToggle (true, false, false));

    // Not recording: nothing for a loop toggle to interrupt.
    REQUIRE_FALSE (shouldFinalizeBeforeLoopToggle (false, false, true));
    REQUIRE_FALSE (shouldFinalizeBeforeLoopToggle (false, true, false));
}

TEST_CASE ("an input-monitor change mid-take is deferred, not finalized", "[recording]")
{
    using mosh::recording::shouldDeferMonitorChange;

    // Recording, and the requested mode actually differs: applying it now would run
    // Tracktion's restartAllTransports -> stopIfRecording and cut the take short
    // (2026-09-24 finding c) -- so defer instead of finalizing.
    REQUIRE (shouldDeferMonitorChange (true, true));

    // Recording, but the mode is unchanged: setMonitorMode itself no-ops, so there is
    // nothing to defer.
    REQUIRE_FALSE (shouldDeferMonitorChange (true, false));

    // Not recording: apply immediately, same as always.
    REQUIRE_FALSE (shouldDeferMonitorChange (false, true));
    REQUIRE_FALSE (shouldDeferMonitorChange (false, false));
}

// -- MOSHI-LOOP: the Takes lane is the sole wave record target (LoopRecordTarget.h) --------
namespace
{
using mosh::recording::InputTarget;
using mosh::recording::LoopClaimRequest;
using mosh::recording::planLoopClaim;

const juce::String kLead ("1010"), kTakes ("1013"), kAdlibs ("1020"), kKeys ("1030");
const juce::String kMic ("wavein_31"), kUsb ("wavein_40"), kKeyboard ("midi_kbd");

LoopClaimRequest pairWith (std::vector<InputTarget> targets)
{
    LoopClaimRequest request;
    request.targets = std::move (targets);
    request.takesId = kTakes;
    request.leadId = kLead;
    request.waveDevices = { kMic, kUsb };
    return request;
}
}

TEST_CASE ("loop claim: the owner case -- Lead armed by hand, Takes untargeted", "[recording][loop-claim]")
{
    // arm_track on the Lead moved the only microphone off Takes (setTarget move=true), then
    // set_track_input stored the choice on the Lead. loop_record used to roll on the Lead.
    auto request = pairWith ({ { kLead, kMic, true, true } });
    request.leadPref = kMic;

    const auto plan = planLoopClaim (request);
    REQUIRE (plan.usable());
    REQUIRE (plan.takesDevice == kMic);
    REQUIRE (plan.disarm == std::vector<juce::String> { kLead });
    REQUIRE (plan.needsRetarget);
    REQUIRE (plan.needsArm);
    REQUIRE (plan.dropTakesFrom.empty());
    REQUIRE (plan.carryMonitorFrom.isEmpty());   // same microphone: its monitor mode is already right
    REQUIRE_FALSE (plan.isNoOp());
}

TEST_CASE ("loop claim: Takes already the sole wave target is a strict no-op", "[recording][loop-claim]")
{
    // What every Keep / Again restart sees. Nothing to write, nothing to log.
    auto request = pairWith ({ { kTakes, kMic, true, true } });
    request.takesPref = kMic;
    request.leadPref = kMic;

    const auto plan = planLoopClaim (request);
    REQUIRE (plan.isNoOp());
    REQUIRE (plan.takesDevice == kMic);
    REQUIRE (plan.disarm.empty());
    REQUIRE_FALSE (plan.needsRetarget);
    REQUIRE_FALSE (plan.needsArm);

    // Still a no-op with no stored choice anywhere: the input Takes is wired to stands.
    REQUIRE (planLoopClaim (pairWith ({ { kTakes, kUsb, true, true } })).isNoOp());
    REQUIRE (planLoopClaim (pairWith ({ { kTakes, kUsb, true, true } })).takesDevice == kUsb);
}

TEST_CASE ("loop claim: nothing armed (a reopened project, a changed input device)", "[recording][loop-claim]")
{
    // No destinations at all: Takes takes the first wave input and is armed on it.
    const auto bare = planLoopClaim (pairWith ({}));
    REQUIRE (bare.usable());
    REQUIRE (bare.takesDevice == kMic);
    REQUIRE (bare.needsRetarget);
    REQUIRE (bare.needsArm);
    REQUIRE (bare.disarm.empty());

    // Targeted but the arm is gone: arm only, no retarget.
    const auto unarmed = planLoopClaim (pairWith ({ { kTakes, kMic, true, false } }));
    REQUIRE (unarmed.takesDevice == kMic);
    REQUIRE_FALSE (unarmed.needsRetarget);
    REQUIRE (unarmed.needsArm);
    REQUIRE_FALSE (unarmed.isNoOp());
}

TEST_CASE ("loop claim: device precedence", "[recording][loop-claim]")
{
    // Takes' own choice beats the Lead's, which beats whatever is wired.
    auto request = pairWith ({ { kLead, kMic, true, true } });
    request.takesPref = kUsb;
    request.leadPref = kMic;
    REQUIRE (planLoopClaim (request).takesDevice == kUsb);

    request.takesPref.clear();
    REQUIRE (planLoopClaim (request).takesDevice == kMic);

    // No stored choice: the input live on Takes, then the one live on the Lead.
    REQUIRE (planLoopClaim (pairWith ({ { kTakes, kUsb, true, false }, { kLead, kMic, true, true } })).takesDevice == kUsb);
    REQUIRE (planLoopClaim (pairWith ({ { kLead, kUsb, true, true } })).takesDevice == kUsb);

    // Nothing wired, nothing chosen: the first wave input.
    REQUIRE (planLoopClaim (pairWith ({})).takesDevice == kMic);
}

TEST_CASE ("loop claim: a stored choice whose device is absent is no choice", "[recording][loop-claim]")
{
    // The interface the project was saved with is unplugged. Honouring the stale id would
    // make every restart plan a retarget that can never complete (and log each time).
    auto request = pairWith ({ { kTakes, kMic, true, true } });
    request.takesPref = "wavein_gone";
    request.leadPref = "wavein_gone";

    const auto plan = planLoopClaim (request);
    REQUIRE (plan.takesDevice == kMic);
    REQUIRE (plan.isNoOp());

    // A MIDI device id stored as the choice is not a wave input either.
    request.takesPref = kKeyboard;
    REQUIRE (planLoopClaim (request).takesDevice == kMic);

    // And an input that is still listed on a destination but is no longer live is skipped.
    auto stale = pairWith ({ { kTakes, "wavein_gone", true, true } });
    const auto replanned = planLoopClaim (stale);
    REQUIRE (replanned.takesDevice == kMic);
    REQUIRE (replanned.needsRetarget);
    REQUIRE (replanned.dropTakesFrom == std::vector<juce::String> { "wavein_gone" });
}

TEST_CASE ("loop claim: no wave input means nothing rolls", "[recording][loop-claim]")
{
    auto request = pairWith ({ { kKeys, kKeyboard, false, true } });
    request.waveDevices.clear();
    request.takesPref = kMic;

    const auto plan = planLoopClaim (request);
    REQUIRE_FALSE (plan.usable());
    REQUIRE_FALSE (plan.isNoOp());
    REQUIRE (plan.disarm.empty());   // refusing mutates nothing

    // No Takes lane, no plan.
    LoopClaimRequest unpaired;
    unpaired.waveDevices = { kMic };
    REQUIRE_FALSE (planLoopClaim (unpaired).usable());
}

TEST_CASE ("loop claim: every other wave arm comes off, MIDI arms stay", "[recording][loop-claim]")
{
    // Two armed tracks capture the same voice twice, and the copy off Takes is never a Part.
    // An armed instrument track is a keyboard the producer is playing: left alone.
    auto request = pairWith ({ { kTakes, kMic, true, true },
                               { kAdlibs, kUsb, true, true },
                               { kLead, kUsb, true, false },      // wired, not armed: nothing to take off
                               { kKeys, kKeyboard, false, true },
                               { kTakes, kKeyboard, false, true } });   // a MIDI input on Takes is not ours either
    request.takesPref = kMic;

    const auto plan = planLoopClaim (request);
    REQUIRE (plan.takesDevice == kMic);
    REQUIRE (plan.disarm == std::vector<juce::String> { kAdlibs });
    REQUIRE (plan.dropTakesFrom.empty());
    REQUIRE_FALSE (plan.needsRetarget);
    REQUIRE_FALSE (plan.needsArm);
    REQUIRE_FALSE (plan.isNoOp());

    // A track armed on two inputs is disarmed once.
    auto twice = pairWith ({ { kLead, kMic, true, true }, { kLead, kUsb, true, true } });
    REQUIRE (planLoopClaim (twice).disarm == std::vector<juce::String> { kLead });
}

TEST_CASE ("loop: the end of the count-in is an edge, said once", "[recording][loop-claim]")
{
    using namespace mosh::recording;
    // Counting in on the last tick and not on this one: the downbeat (or a stop inside it).
    CHECK (loopCountInJustEnded (true, false));
    CHECK_FALSE (loopCountInJustEnded (true, true));     // still counting
    CHECK_FALSE (loopCountInJustEnded (false, false));   // every ordinary tick of a take
    CHECK_FALSE (loopCountInJustEnded (false, true));    // the count-in starting is not its end
    // ...and the two readings it is fed with, across one bar of pre-roll into bar 3 at 120 bpm.
    const double entrySec = 4.0;
    bool was = false; int said = 0;
    for (double pos : { 2.0, 2.9, 3.99, 4.0, 4.5, 6.0 })
    {
        const bool now = loopInCountIn (true, pos, entrySec);
        if (loopCountInJustEnded (was, now)) ++said;
        was = now;
    }
    CHECK (said == 1);
}

TEST_CASE ("loop claim: the tracks whose peer locks it must ask about", "[recording][loop-claim]")
{
    using namespace mosh::recording;
    LoopClaimPlan plan;
    // Cannot roll: nothing is written, so nothing is asked.
    CHECK (loopClaimTouchedTracks (plan, "takes").empty());

    // Already the sole target (every Keep / Again restart): a no-op touches nothing, so a
    // peer's lock on Takes cannot stop a restart mid-song.
    plan.takesDevice = "mic";
    REQUIRE (plan.isNoOp());
    CHECK (loopClaimTouchedTracks (plan, "takes").empty());

    // Arming Takes writes to Takes.
    plan.needsArm = true;
    CHECK (loopClaimTouchedTracks (plan, "takes") == std::vector<juce::String> { "takes" });

    // Every track it disarms, then Takes.
    plan.disarm = { "guitar", "lead" };
    CHECK (loopClaimTouchedTracks (plan, "takes") == std::vector<juce::String> { "guitar", "lead", "takes" });
}

TEST_CASE ("loop claim: a retarget to another input drops the old one and carries the monitor mode", "[recording][loop-claim]")
{
    // Takes is wired to the built-in mic; the producer then chose the interface.
    auto request = pairWith ({ { kTakes, kMic, true, true } });
    request.takesPref = kUsb;

    const auto plan = planLoopClaim (request);
    REQUIRE (plan.takesDevice == kUsb);
    REQUIRE (plan.needsRetarget);
    REQUIRE (plan.needsArm);
    REQUIRE (plan.dropTakesFrom == std::vector<juce::String> { kMic });
    REQUIRE (plan.carryMonitorFrom == kMic);

    // The singer was heard through the hand-armed Lead on another input: carry that one.
    auto viaLead = pairWith ({ { kLead, kMic, true, true } });
    viaLead.takesPref = kUsb;
    REQUIRE (planLoopClaim (viaLead).carryMonitorFrom == kMic);
}

TEST_CASE ("loop: count-in, and the sentences Keep / Again answer with", "[recording][loop-claim]")
{
    using namespace mosh::recording;

    REQUIRE (loopInCountIn (true, 1.5, 2.0));          // pre-roll before the entry
    REQUIRE_FALSE (loopInCountIn (true, 2.0, 2.0));    // the downbeat itself is the take
    REQUIRE_FALSE (loopInCountIn (true, 3.0, 2.0));
    REQUIRE_FALSE (loopInCountIn (false, 1.5, 2.0));   // not recording: never a count-in

    REQUIRE (loopLandingError ({}) == "Nothing was captured");
    REQUIRE (loopLandingError ("Lead vocal") == "The take landed on \"Lead vocal\", not the recording lane");
    // Named by the lane's own track name: a friends-build song has no "Takes lane" (round 2
    // renamed it "Recording"), and an older song's is "<Lead> · Takes".
    REQUIRE (loopLandingError ("Lead vocal", "Recording") == "The take landed on \"Lead vocal\", not \"Recording\"");

    REQUIRE (loopCountInRefusal().startsWith ("Still counting in"));
    REQUIRE (loopCountInRefusal().endsWith ("wait for the downbeat"));
    REQUIRE (loopNoInputReason ("Recording").startsWith ("\"Recording\" has no usable input"));
    REQUIRE (loopNoInputReason ({}).startsWith ("The recording lane has no usable input"));
    REQUIRE_FALSE (loopNoInputReason ("Recording").contains ("Takes lane"));
    REQUIRE (loopStartFailedReason ("Recording") == "Recording did not start on \"Recording\"");
    REQUIRE (loopStartFailedReason ({}) == "Recording did not start on the recording lane");
}

TEST_CASE ("track input: an unpaired track takes its input literally", "[recording][input-pair]")
{
    using namespace mosh::recording;
    TrackInputPairRequest request;
    request.trackId = "beat"; request.leadId = "lead"; request.takesId = "takes";
    auto plan = planTrackInputPair (request);
    REQUIRE_FALSE (plan.paired);
    REQUIRE (plan.effectiveId == "beat");
    REQUIRE (plan.partnerId.isEmpty());

    // A song with no loop pair at all.
    request = {}; request.trackId = "lead";
    plan = planTrackInputPair (request);
    REQUIRE_FALSE (plan.paired);
    REQUIRE (plan.effectiveId == "lead");

    // Half a pair (the Takes lane was deleted) is not a pair.
    request = {}; request.trackId = "lead"; request.leadId = "lead";
    REQUIRE_FALSE (planTrackInputPair (request).paired);
}

TEST_CASE ("track input: either lane of a pair lands on the lane that records", "[recording][input-pair]")
{
    using namespace mosh::recording;
    for (const char* named : { "lead", "takes" })
    {
        TrackInputPairRequest request;
        request.trackId = named; request.leadId = "lead"; request.takesId = "takes";
        const juce::String partner = juce::String (named) == "lead" ? "takes" : "lead";

        // Nothing armed (a reopened project): Takes, where the next loop pass records.
        auto plan = planTrackInputPair (request);
        REQUIRE (plan.paired);
        REQUIRE (plan.effectiveId == "takes");
        REQUIRE (plan.partnerId == partner);

        // Takes armed (the template's resting state).
        request.takesArmed = true;
        REQUIRE (planTrackInputPair (request).effectiveId == "takes");

        // The owner's state: the Lead armed by hand, which took the arm off Takes.
        request.takesArmed = false; request.leadArmed = true;
        plan = planTrackInputPair (request);
        REQUIRE (plan.effectiveId == "lead");
        REQUIRE (plan.partnerId == partner);

        // Both armed (two microphones): Takes still wins.
        request.takesArmed = true;
        REQUIRE (planTrackInputPair (request).effectiveId == "takes");
    }
}

TEST_CASE ("track input: a MIDI controller is never mirrored across a pair", "[recording][input-pair]")
{
    using namespace mosh::recording;
    TrackInputPairRequest request;
    request.trackId = "lead"; request.leadId = "lead"; request.takesId = "takes";
    request.isMidiDevice = true;
    const auto plan = planTrackInputPair (request);
    REQUIRE_FALSE (plan.paired);
    REQUIRE (plan.effectiveId == "lead");
    // ...so it does not answer to the other lane's multiplayer lock either (lockKeysFor
    // adds the partner's key only for a paired plan).
    REQUIRE (plan.partnerId.isEmpty());
}

TEST_CASE ("track input: refused while recording, and the not-applied reasons", "[recording][input-pair]")
{
    using namespace mosh::recording;
    REQUIRE (trackInputRecordingRefusal (false).isEmpty());
    REQUIRE (trackInputRecordingRefusal (true) == "Stop recording before changing the input");
    REQUIRE (trackInputNotAppliedReason (false, true, true)  == "audio is not running");
    REQUIRE (trackInputNotAppliedReason (true, false, false) == "that input is not connected");
    REQUIRE (trackInputNotAppliedReason (true, true, false)  == "that input is switched off");
    REQUIRE (trackInputNotAppliedReason (true, true, true)   == "that input is not open yet");
}

// ── The "rec_wave" rail's cursor (src/moshops/RecWave.h) ──

TEST_CASE ("rec_wave announces a take before its first bin exists, then stays quiet until one does", "[rec-wave]")
{
    using namespace mosh::recording;
    RecWaveCursor cursor;
    int nextKey = 0;
    followRecWaveTake (cursor, "/takes/a.wav", 0.0, nextKey);
    REQUIRE (cursor.key == 1);

    auto first = stepRecWave (cursor, 0.0);
    REQUIRE (first.send);                 // the UI learns the key and the start
    REQUIRE (first.count == 0);
    REQUIRE (first.from == 0);

    auto idle = stepRecWave (cursor, 0.039);   // not one whole bin yet
    REQUIRE_FALSE (idle.send);
    REQUIRE (idle.count == 0);
}

TEST_CASE ("rec_wave sends every complete bin exactly once and in order", "[rec-wave]")
{
    using namespace mosh::recording;
    RecWaveCursor cursor;
    int nextKey = 0;
    followRecWaveTake (cursor, "/takes/a.wav", 0.0, nextKey);

    auto a = stepRecWave (cursor, 0.10);       // 2 whole bins (0.00-0.08), 20 ms left over
    REQUIRE (a.send);
    REQUIRE (a.from == 0);
    REQUIRE (a.count == 2);

    followRecWaveTake (cursor, "/takes/a.wav", 0.10, nextKey);
    REQUIRE (cursor.key == 1);                 // the same take: no new key
    auto none = stepRecWave (cursor, 0.10);
    REQUIRE_FALSE (none.send);

    auto b = stepRecWave (cursor, 0.25);       // 6 whole bins so far
    REQUIRE (b.send);
    REQUIRE (b.from == 2);                     // continues where the last frame stopped
    REQUIRE (b.count == 4);
    REQUIRE (cursor.nextBin == 6);

    auto exact = stepRecWave (cursor, 0.28);   // exactly 7 bins: the boundary counts
    REQUIRE (exact.count == 1);
}

TEST_CASE ("rec_wave caps one frame and catches up on the next", "[rec-wave]")
{
    using namespace mosh::recording;
    RecWaveCursor cursor;
    int nextKey = 0;
    followRecWaveTake (cursor, "/takes/a.wav", 0.0, nextKey);

    auto big = stepRecWave (cursor, 30.0);     // 750 bins behind
    REQUIRE (big.count == kRecWaveMaxBinsPerTick);
    REQUIRE (big.from == 0);
    auto next = stepRecWave (cursor, 30.0);
    REQUIRE (next.from == kRecWaveMaxBinsPerTick);
    REQUIRE (next.count == kRecWaveMaxBinsPerTick);
    auto last = stepRecWave (cursor, 30.0);
    REQUIRE (last.from + last.count == 750);
    REQUIRE_FALSE (stepRecWave (cursor, 30.0).send);
}

TEST_CASE ("rec_wave gives a new take a new key and starts it at bin 0", "[rec-wave]")
{
    using namespace mosh::recording;
    RecWaveCursor cursor;
    int nextKey = 0;
    followRecWaveTake (cursor, "/takes/a.wav", 0.0, nextKey);
    stepRecWave (cursor, 1.0);
    REQUIRE (cursor.nextBin == 25);

    // Keep / Again: the lane rolls again on a new file inside one command.
    followRecWaveTake (cursor, "/takes/b.wav", 0.0, nextKey);
    REQUIRE (cursor.key == 2);
    REQUIRE (cursor.nextBin == 0);
    auto first = stepRecWave (cursor, 0.05);
    REQUIRE (first.send);
    REQUIRE (first.from == 0);
    REQUIRE (first.count == 1);

    // A discarded take whose file name is reused: less audio than was already sent.
    stepRecWave (cursor, 2.0);
    followRecWaveTake (cursor, "/takes/b.wav", 0.1, nextKey);
    REQUIRE (cursor.key == 3);
    REQUIRE (cursor.nextBin == 0);

    // Keys are never shared between lanes: both draw from the one counter.
    RecWaveCursor other;
    followRecWaveTake (other, "/takes/c.wav", 0.0, nextKey);
    REQUIRE (other.key == 4);
}

TEST_CASE ("loop claim: says whether Takes was armed before, for the arm_track log line", "[recording][loop-claim]")
{
    // Takes armed on the right input, another track armed too: the claim only disarms the
    // other one. It armed nothing, so its JSONL must not say "arm_track true".
    const auto onlyDisarms = planLoopClaim (pairWith ({ { kTakes, kMic, true, true }, { kLead, kMic, true, true } }));
    REQUIRE_FALSE (onlyDisarms.isNoOp());
    REQUIRE (onlyDisarms.disarm == std::vector<juce::String> { kLead });
    REQUIRE (onlyDisarms.takesWasArmed);

    // Armed on one input, moved to the chosen one: still not a new arm.
    auto moved = pairWith ({ { kTakes, kMic, true, true } });
    moved.takesPref = kUsb;
    REQUIRE (planLoopClaim (moved).needsArm);          // not armed on the chosen input yet
    REQUIRE (planLoopClaim (moved).takesWasArmed);

    // The cases that DO arm it: the owner's (the Lead armed by hand), targeted but unarmed,
    // nothing at all, and an armed MIDI keyboard on Takes (not a wave arm).
    REQUIRE_FALSE (planLoopClaim (pairWith ({ { kLead, kMic, true, true } })).takesWasArmed);
    REQUIRE_FALSE (planLoopClaim (pairWith ({ { kTakes, kMic, true, false } })).takesWasArmed);
    REQUIRE_FALSE (planLoopClaim (pairWith ({})).takesWasArmed);
    REQUIRE_FALSE (planLoopClaim (pairWith ({ { kTakes, "midi-keys", false, true } })).takesWasArmed);
}

TEST_CASE ("the monitor mode a track reports: its input, else what is queued, else its pair's microphone", "[recording]")
{
    using mosh::recording::reportedMonitorMode;
    enum class Mode { off, automatic, on };
    const std::optional<Mode> none;

    // Nothing feeds it and it has no partner with a microphone: the default.
    REQUIRE (reportedMonitorMode (none, none, none, Mode::automatic) == Mode::automatic);

    // The bug: the microphone is on the Lead with Hear OFF; the Takes lane has no input and
    // nothing queued. It used to report "automatic" -- a live microphone that is not there.
    REQUIRE (reportedMonitorMode<Mode> (none, none, Mode::off, Mode::automatic) == Mode::off);
    REQUIRE (reportedMonitorMode<Mode> (none, none, Mode::on, Mode::automatic) == Mode::on);

    // A mode queued for the input-less lane is what it will have.
    REQUIRE (reportedMonitorMode<Mode> (none, Mode::off, none, Mode::automatic) == Mode::off);
    REQUIRE (reportedMonitorMode<Mode> (none, Mode::off, Mode::on, Mode::automatic) == Mode::off);

    // Its own input always wins: that is the device it is heard through.
    REQUIRE (reportedMonitorMode<Mode> (Mode::on, Mode::off, Mode::off, Mode::automatic) == Mode::on);
    REQUIRE (reportedMonitorMode<Mode> (Mode::automatic, none, Mode::off, Mode::off) == Mode::automatic);
}

// ── Friends round 2: Again deletes the pass; Record starts where the producer seeked ──
TEST_CASE ("again: an id naming a pass that is not in the song reads as no target", "[recording][loop-again]")
{
    using mosh::recording::LoopPassRef;
    using mosh::recording::loopLiveId;
    const std::vector<LoopPassRef> passes { { "p1", 1 }, { "p3", 3 }, { "p2", 2 } };

    SECTION ("a pass in the song is reported as it is")
    {
        CHECK (loopLiveId ("p3", passes) == "p3");
        CHECK (loopLiveId ("p1", passes) == "p1");
    }
    SECTION ("a deleted pass is reported as none, never as another pass (a keeper must not become the target)")
    {
        CHECK (loopLiveId ("p4", passes).isEmpty());
    }
    SECTION ("nothing in the song: none")
    {
        CHECK (loopLiveId ("p1", {}).isEmpty());
    }
    SECTION ("an unset id stays unset")
    {
        CHECK (loopLiveId ({}, passes).isEmpty());
    }
    SECTION ("the Undo case: the same id reads live again once its pass is back")
    {
        auto restored = passes;
        restored.push_back ({ "p4", 4 });
        CHECK (loopLiveId ("p4", restored) == "p4");
    }
}

TEST_CASE ("record from the playhead: a marker-moving seek moves the loop cursor, only when it may", "[recording][loop-seek]")
{
    using mosh::recording::loopCursorFollowsSeek;
    CHECK (loopCursorFollowsSeek (/*recording=*/ false, /*engaged=*/ true,  /*markerMoved=*/ true));
    CHECK_FALSE (loopCursorFollowsSeek (true,  true,  true));    // a pass in flight owns the cursor
    CHECK_FALSE (loopCursorFollowsSeek (false, false, true));    // no loop pair, no cursor
    CHECK_FALSE (loopCursorFollowsSeek (false, true,  false));   // keepMarker playhead drag
}
