#pragma once

#include <juce_core/juce_core.h>

#include <algorithm>
#include <vector>

// MOSHI-LOOP -- which input a pass records from, and onto which track.
//
// THE BUG THIS EXISTS FOR (owner's session, 2026-11): "hitting keep just stops the recording,
// it doesn't move the vocal and keep recording, same with again". The Lead had been armed by
// hand. Mosh arms with InputDeviceInstance::setTarget (move = true), which removes every other
// destination of that input -- so with one microphone, arming the Lead silently took the
// input (and the arm) away from the Takes lane. loop_record then rolled on the Lead, the take
// landed on the Lead, and Keep / Again, which only recognise a take on Takes, answered
// "Nothing was captured" and left the transport stopped.
//
// THE RULE: when the loop starts a capture (loop_record, and the restart inside loop_keep /
// loop_again) the Takes lane is made the ONLY wave record target. planLoopClaim decides what
// that takes; MoshOps::loopClaimRecordTarget carries it out. Pure, so the decision is tested
// without an audio device (tests/test_recording_landing.cpp).

namespace mosh::recording
{

/** One destination of a live input instance: `deviceId` feeds `trackId`. */
struct InputTarget
{
    juce::String trackId;
    juce::String deviceId;
    bool isWave = true;    // false: a MIDI input. The claim never touches those.
    bool armed  = false;   // record-enabled
};

struct LoopClaimRequest
{
    std::vector<InputTarget> targets;        // every destination of every live input instance
    juce::String takesId, leadId;
    juce::String takesPref, leadPref;        // the tracks' stored input choice ("" = none)
    std::vector<juce::String> waveDevices;   // live wave inputs, in the engine's order
};

struct LoopClaimPlan
{
    /** The wave input Takes records from. Empty: there is no usable input, nothing rolls. */
    juce::String takesDevice;
    /** Tracks whose WAVE arm comes off, in the order found. Never Takes, never a MIDI arm. */
    std::vector<juce::String> disarm;
    /** Other wave inputs still pointed at Takes: their Takes destination is removed. */
    std::vector<juce::String> dropTakesFrom;
    /** takesDevice does not target Takes yet. */
    bool needsRetarget = false;
    /** Takes is not record-enabled on takesDevice yet. */
    bool needsArm = false;
    /** Takes was already record-enabled on some wave input before the claim. The claim's
        JSONL says "arm_track true" only when this is false: a claim that merely disarms
        another track, or moves an armed Takes to another input, armed nothing. */
    bool takesWasArmed = false;
    /** The input the singer was monitored through before the claim, when the claim moves
        them to a different one: its monitor mode is carried to takesDevice (monitor mode is
        per DEVICE, so without this "Hear myself" dies on the retarget). Empty: nothing to carry. */
    juce::String carryMonitorFrom;

    bool usable() const   { return takesDevice.isNotEmpty(); }

    /** Takes is already the sole wave record target on the right input. The Keep / Again
        restart hits this every time, so it must cost nothing: no writes, no log lines. */
    bool isNoOp() const
    {
        return usable() && disarm.empty() && dropTakesFrom.empty() && ! needsRetarget && ! needsArm;
    }
};

inline LoopClaimPlan planLoopClaim (const LoopClaimRequest& request)
{
    LoopClaimPlan plan;
    if (request.takesId.isEmpty())
        return plan;

    auto present = [&request] (const juce::String& deviceId)
    {
        return deviceId.isNotEmpty()
            && std::find (request.waveDevices.begin(), request.waveDevices.end(), deviceId)
                   != request.waveDevices.end();
    };

    // The wave input currently pointed at a track: an armed one first (it is the one a take
    // would actually come from), then any.
    auto liveOn = [&request, &present] (const juce::String& trackId) -> juce::String
    {
        if (trackId.isEmpty())
            return {};
        for (const bool wantArmed : { true, false })
            for (auto& target : request.targets)
                if (target.isWave && target.trackId == trackId && target.armed == wantArmed
                    && present (target.deviceId))
                    return target.deviceId;
        return {};
    };

    const auto takesLive = liveOn (request.takesId);
    const auto leadLive  = liveOn (request.leadId);

    // Precedence: what the producer chose for Takes, what they chose for the Lead, what
    // Takes is wired to, what the Lead is wired to, the first input there is. A stored
    // choice whose device is unplugged (or is a MIDI device) counts as no choice: honouring
    // it would leave every restart re-planning a claim that can never complete.
    for (auto& candidate : { request.takesPref, request.leadPref, takesLive, leadLive })
        if (plan.takesDevice.isEmpty() && present (candidate))
            plan.takesDevice = candidate;
    if (plan.takesDevice.isEmpty() && ! request.waveDevices.empty())
        plan.takesDevice = request.waveDevices.front();
    if (plan.takesDevice.isEmpty())
        return plan;   // no wave input at all

    bool targeted = false, armed = false;
    for (auto& target : request.targets)
    {
        if (! target.isWave)
            continue;   // an armed instrument track keeps its keyboard

        if (target.trackId == request.takesId)
        {
            plan.takesWasArmed = plan.takesWasArmed || target.armed;
            if (target.deviceId == plan.takesDevice)
            {
                targeted = true;
                armed = armed || target.armed;
            }
            else if (std::find (plan.dropTakesFrom.begin(), plan.dropTakesFrom.end(), target.deviceId)
                         == plan.dropTakesFrom.end())
            {
                plan.dropTakesFrom.push_back (target.deviceId);
            }
        }
        else if (target.armed
                 && std::find (plan.disarm.begin(), plan.disarm.end(), target.trackId) == plan.disarm.end())
        {
            plan.disarm.push_back (target.trackId);
        }
    }

    plan.needsRetarget = ! targeted;
    plan.needsArm      = ! armed;

    const auto heardThrough = takesLive.isNotEmpty() ? takesLive : leadLive;
    if (heardThrough.isNotEmpty() && heardThrough != plan.takesDevice)
        plan.carryMonitorFrom = heardThrough;

    return plan;
}

/** The recording lane, as the singer sees it: its own track name ("Recording" in a
    friends-build song, "<Lead> · Takes" in an older one), never a "Takes lane" they cannot
    find (friends round 2 renamed the template's lane). */
inline juce::String loopLaneLabel (const juce::String& takesName)
{
    return takesName.isNotEmpty() ? "\"" + takesName + "\"" : juce::String ("The recording lane");
}

/** The claim found no wave input for Takes. */
inline juce::String loopNoInputReason (const juce::String& takesName)
{
    return loopLaneLabel (takesName) + juce::String (juce::CharPointer_UTF8 (
        " has no usable input \xe2\x80\x94 pick one in the track's In menu"));
}

/** The tracks a claim writes to, in the order it writes: every track it disarms, then the
    Takes lane. Empty for a no-op (the Keep / Again restart) and for a plan that cannot roll.
    loop_record is Unguarded for multiplayer (the loop is a transport), so these are the
    tracks whose peer locks the claim has to ask about itself, before the first write. */
inline std::vector<juce::String> loopClaimTouchedTracks (const LoopClaimPlan& plan,
                                                         const juce::String& takesId)
{
    if (! plan.usable() || plan.isNoOp())
        return {};
    auto touched = plan.disarm;
    touched.push_back (takesId);
    return touched;
}

/** startRecord() returned but the transport, or the Takes input, is not recording. */
inline juce::String loopStartFailedReason (const juce::String& takesName)
{
    return takesName.isNotEmpty() ? "Recording did not start on \"" + takesName + "\""
                                  : juce::String ("Recording did not start on the recording lane");
}

/** Keep / Again pressed inside the count-in: there is no take yet to keep or redo. */
inline juce::String loopCountInRefusal()
{
    return juce::String (juce::CharPointer_UTF8 (
        "Still counting in \xe2\x80\x94 wait for the downbeat"));
}

/** A pass is in its count-in while the playhead is still before the pass's entry. The one
    definition behind loop_state's "count_in" phase and the Keep / Again refusal. */
inline bool loopInCountIn (bool recording, double positionSec, double entrySec)
{
    return recording && positionSec < entrySec;
}

/** The downbeat. loop_state's phase is computed when it is read, and the desktop reads it
    only on a snapshot -- so the moment a pass stops counting in has to be SAID (a "loop"
    event and a snapshot refresh), or the desktop's Keep / Again, which are dark during the
    count-in, stay dark for the whole take. (The phone polls loop_state and needs nothing.) */
inline bool loopCountInJustEnded (bool wasCountingIn, bool countingInNow)
{
    return wasCountingIn && ! countingInNow;
}

/** Why Keep / Again found no pass after the stop. With the claim in place a take cannot
    land off Takes; if it ever does, say where it went instead of "Nothing was captured". */
inline juce::String loopLandingError (const juce::String& landedOnTrackName, const juce::String& takesName = {})
{
    if (landedOnTrackName.isEmpty())
        return "Nothing was captured";
    return "The take landed on \"" + landedOnTrackName + "\", not "
         + (takesName.isNotEmpty() ? "\"" + takesName + "\"" : juce::String ("the recording lane"));
}

// ── set_track_input on a Lead / Takes pair ──────────────────────────────────────────────
// The two lanes of a vocal loop are one voice with one microphone: the Lead is what you
// hear, Takes is what records. An input picked on either therefore belongs to both, and it
// is applied live to whichever lane records next.

struct TrackInputPairRequest
{
    juce::String trackId;            // the track the command named
    juce::String leadId, takesId;    // the loop's pair ("" when the song has none)
    bool leadArmed = false, takesArmed = false;   // wave record arms
    bool isMidiDevice = false;       // a controller is never a pair's microphone
};

struct TrackInputPairPlan
{
    bool paired = false;
    juce::String effectiveId;   // the lane the input is retargeted to
    juce::String partnerId;     // the other lane of the pair ("" when unpaired)
};

/** Which lane an In choice lands on. Unpaired, or a MIDI device: the named track, literally.
    On a pair: the Lead only when the Lead is the one armed (the producer is recording
    straight onto it), otherwise Takes, where every loop pass is recorded. */
inline TrackInputPairPlan planTrackInputPair (const TrackInputPairRequest& request)
{
    TrackInputPairPlan plan;
    plan.effectiveId = request.trackId;
    const bool onLead  = request.trackId == request.leadId;
    const bool onTakes = request.trackId == request.takesId;
    if (request.isMidiDevice || request.leadId.isEmpty() || request.takesId.isEmpty()
        || request.leadId == request.takesId || ! (onLead || onTakes))
        return plan;

    plan.paired = true;
    plan.partnerId = onLead ? request.takesId : request.leadId;
    plan.effectiveId = (request.leadArmed && ! request.takesArmed) ? request.leadId : request.takesId;
    return plan;
}

/** set_track_input while a take is rolling: Tracktion cannot move an input that is
    recording, so the whole command is refused before the preference is written. */
inline juce::String trackInputRecordingRefusal (bool transportRecording)
{
    return transportRecording ? juce::String ("Stop recording before changing the input") : juce::String();
}

/** Why an In choice was stored but is not live. */
inline juce::String trackInputNotAppliedReason (bool audioRunning, bool devicePresent, bool deviceEnabled)
{
    if (! audioRunning)  return "audio is not running";
    if (! devicePresent) return "that input is not connected";
    if (! deviceEnabled) return "that input is switched off";
    return "that input is not open yet";
}

}
