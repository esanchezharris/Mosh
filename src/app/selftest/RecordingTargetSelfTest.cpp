// Where a take is recorded (src/moshops/LoopRecordTarget.h, MoshOps.Loop.cpp).
//
// The owner's report, 2026-11: "hitting keep just stops the recording, it doesn't move the
// vocal and keep recording, same with again". The Lead had been armed by hand, which moved
// the only microphone off the Takes lane; the loop rolled on the Lead and Keep / Again found
// nothing on Takes. Every loop start now claims Takes as the sole wave record target and
// verifies that the start took.
//
// Headless there are no input instances, so this file can only prove what happens when a
// start does NOT roll. The claim itself is proven on a loopback device by
// `Mosh --v3-booth-smoke` (runV3BoothSmoke in SelfTest.cpp) and, as pure logic, by
// tests/test_recording_landing.cpp. ASCII-only literals: see tests/test_utf8_literals.cpp.
#include "RecordingTargetSelfTest.h"
#include "engine/MoshEngine.h"
#include "moshops/MoshOps.h"

namespace mosh
{
namespace
{
using juce::String;
using juce::var;

var object (std::initializer_list<std::pair<const char*, var>> fields)
{
    auto* value = new juce::DynamicObject();
    for (const auto& [name, field] : fields)
        value->setProperty (name, field);
    return var (value);
}

var command (MoshOps& ops, const String& name, var args = {})
{
    auto* value = new juce::DynamicObject();
    value->setProperty ("command", name);
    value->setProperty ("args", args.isVoid() ? var (new juce::DynamicObject()) : args);
    return ops.execute (var (value));
}

bool ok (const var& result)        { return (bool) result.getProperty ("ok", false); }
var dataOf (const var& result)     { return result.getProperty ("data", var()); }
String errorOf (const var& result) { return result.getProperty ("error", var()).toString(); }
String why (const var& result)     { return ok (result) ? String() : " -- " + errorOf (result); }

var trackVar (MoshOps& ops, const String& id)
{
    const auto tracks = ops.snapshot().getProperty ("tracks", var());
    if (auto* arr = tracks.getArray())
        for (auto& t : *arr)
            if (t.getProperty ("id", var()).toString() == id)
                return t;
    return {};
}

/** session.revision moves on every beginTxn / undo / redo: unchanged means the command
    opened no transaction, so it left no step (empty or otherwise) in the undo history. */
int revisionOf (MoshOps& ops)
{
    return (int) ops.snapshot().getProperty ("session", var()).getProperty ("revision", -1);
}

var loopOf (MoshOps& ops) { return ops.snapshot().getProperty ("loop", var()); }

var partNamed (MoshOps& ops, const String& passId)
{
    const auto parts = loopOf (ops).getProperty ("contributions", var());   // bound, never a temporary
    if (auto* arr = parts.getArray())
        for (auto& part : *arr)
            if (part.getProperty ("id", var()).toString() == passId)
                return part;
    return {};
}

void runKeepOwner (MoshEngine& eng, MoshOps& ops, const VocalPresetSelfTestCallbacks& callbacks)
{
    const auto& section = callbacks.section;
    const auto& check = callbacks.check;

    section ("REC-KEEP-OWNER: lead armed by hand, then loop_record / loop_keep / loop_again (headless)");
    {
        const auto made = command (ops, "new_project", object ({ { "template", "vocal" } }));
        const auto lead  = dataOf (made).getProperty ("leadTrackId", var()).toString();
        const auto takes = dataOf (made).getProperty ("takesTrackId", var()).toString();
        check (ok (made) && lead.isNotEmpty() && takes.isNotEmpty() && lead != takes,
               "a fresh recording template with a Lead vocal and its Takes lane" + why (made));
        if (lead.isEmpty() || takes.isEmpty())
            return;
        check ((bool) loopOf (ops).getProperty ("engaged", false), "the loop is engaged on the template's pair");

        // What the owner did: the Lead's R button, then its In menu.
        const auto armed = command (ops, "arm_track", object ({ { "trackId", lead }, { "armed", true } }));
        check (ok (armed), "arm_track on the Lead is accepted" + why (armed));
        const auto input = command (ops, "set_track_input", object ({ { "trackId", lead }, { "deviceID", "wavein_owner" } }));
        check (ok (input), "set_track_input on the Lead is accepted" + why (input));

        if (eng.hasAudio())
        {
            // A --selftest run WITH a device: the claim is live, so assert it instead.
            const auto rec = command (ops, "loop_record");
            const bool rolled = ok (rec) && (bool) dataOf (rec).getProperty ("applied", false);
            if (rolled)
            {
                check (dataOf (rec).getProperty ("recordTarget", var()).getProperty ("trackId", var()).toString() == takes,
                       "with a device, loop_record records on the Takes lane");
                check ((bool) trackVar (ops, takes).getProperty ("armed", false)
                           && ! (bool) trackVar (ops, lead).getProperty ("armed", true),
                       "with a device, Takes is armed and the hand-armed Lead is not");
            }
            else
            {
                check (dataOf (rec).getProperty ("reason", var()).toString().isNotEmpty()
                           && dataOf (rec).getProperty ("currentId", var()).toString().isEmpty(),
                       "with a device that cannot record, loop_record says why and names no pass");
            }
            command (ops, "loop_stop");
            return;
        }

        // -- loop_record: nothing can roll, and the answer never pretends otherwise --
        const int revisionBeforeRecord = revisionOf (ops);
        const auto rec = command (ops, "loop_record");
        const auto recData = dataOf (rec);
        check (ok (rec), "loop_record is accepted, never an error (ok:true, applied:false)" + why (rec));
        check (recData.hasProperty ("applied") && ! (bool) recData.getProperty ("applied", true),
               "loop_record did not roll: applied is false");
        check (recData.getProperty ("reason", var()).toString().isNotEmpty(),
               "loop_record names the reason (" + recData.getProperty ("reason", var()).toString() + ")");
        check (recData.getProperty ("detail", var()).toString().startsWith ("Not recording: "),
               "loop_record's receipt reads Not recording (" + recData.getProperty ("detail", var()).toString() + ")");
        check (recData.getProperty ("currentId", var()).toString().isEmpty(),
               "a start that did not roll mints no pass (currentId is null)");
        // (Headless the start returns before the claim, so recordTarget / disarmed being
        // absent here says nothing about the claim: Catch2 [loop-claim] and the live smoke do.)
        check (loopOf (ops).getProperty ("currentId", var()).toString().isEmpty()
                   && loopOf (ops).getProperty ("phase", var()).toString() == "idle",
               "the snapshot shows no pass in flight and phase idle ("
                   + loopOf (ops).getProperty ("phase", var()).toString() + ")");
        check (! (bool) ops.snapshot().getProperty ("transport", var()).getProperty ("recording", true),
               "the transport is not recording");
        check (revisionOf (ops) == revisionBeforeRecord, "loop_record opened no undo transaction");

        // -- Keep / Again with nothing to act on: refused, and no transaction for it --
        for (const char* name : { "loop_keep", "loop_again" })
        {
            const int before = revisionOf (ops);
            const auto refused = command (ops, name, object ({ { "targetId", "no-such-pass" } }));
            check (! ok (refused), String (name) + " on a pass that does not exist is refused");
            check (revisionOf (ops) == before, String (name) + "'s refusal opened no undo transaction");
        }

        // -- Keep / Again on real takes. A wave clip on Takes is a contribution once the
        //    loop has named it (loop_state adopts it), so the clip edit is provable headless;
        //    the restart is not, and the result has to say so rather than claim it rolled. --
        String passIds[2];
        for (int i = 0; i < 2; ++i)
        {
            const auto tone = command (ops, "add_test_tone_clip",
                                       object ({ { "trackId", takes }, { "seconds", 1.0 }, { "freq", 440.0 } }));
            check (ok (tone), "a take on the Takes lane (" + String (i + 1) + ")" + why (tone));
            const auto clipId = dataOf (tone).getProperty ("clipId", var()).toString();
            if (i == 1)
                check (ok (command (ops, "move_clip", object ({ { "clipId", clipId }, { "start", 4.0 } }))),
                       "the second take sits after the first");
            command (ops, "loop_state");   // names the clip as a pass
            const auto parts = loopOf (ops).getProperty ("contributions", var());
            if (auto* arr = parts.getArray())
                for (auto& part : *arr)
                    if (part.getProperty ("clipId", var()).toString() == clipId)
                        passIds[i] = part.getProperty ("id", var()).toString();
            check (passIds[i].isNotEmpty(), "the loop lists the take as a Part (" + String (i + 1) + ")");
        }
        if (passIds[0].isEmpty() || passIds[1].isEmpty())
            return;

        const int revisionBeforeKeep = revisionOf (ops);
        const auto keep = command (ops, "loop_keep", object ({ { "targetId", passIds[0] } }));
        const auto keepData = dataOf (keep);
        check (ok (keep) && (bool) keepData.getProperty ("applied", false),
               "loop_keep commits the keep (applied:true) with no device" + why (keep));
        check (keepData.hasProperty ("restarted") && ! (bool) keepData.getProperty ("restarted", true),
               "loop_keep says recording did not restart");
        check (keepData.getProperty ("reason", var()).toString().isNotEmpty(),
               "loop_keep carries the reason it did not restart (" + keepData.getProperty ("reason", var()).toString() + ")");
        check (keepData.getProperty ("detail", var()).toString().contains ("recording did not restart: "),
               "loop_keep's receipt says so too (" + keepData.getProperty ("detail", var()).toString() + ")");
        check (keepData.getProperty ("currentId", var()).toString().isEmpty() && ! keepData.hasProperty ("recordTarget"),
               "loop_keep names no pass and no record target when nothing rolled");
        check (partNamed (ops, passIds[0]).getProperty ("trackId", var()).toString() == lead
                   && (bool) partNamed (ops, passIds[0]).getProperty ("keeper", false),
               "the kept take moved up to the Lead vocal");
        check (revisionOf (ops) == revisionBeforeKeep + 1, "loop_keep is exactly one undo transaction");

        const int revisionBeforeAgain = revisionOf (ops);
        const auto again = command (ops, "loop_again", object ({ { "targetId", passIds[1] } }));
        const auto againData = dataOf (again);
        check (ok (again) && (bool) againData.getProperty ("applied", false),
               "loop_again commits the reject (applied:true) with no device" + why (again));
        check (againData.hasProperty ("restarted") && ! (bool) againData.getProperty ("restarted", true)
                   && againData.getProperty ("reason", var()).toString().isNotEmpty(),
               "loop_again says recording did not restart, and why ("
                   + againData.getProperty ("reason", var()).toString() + ")");
        check (againData.getProperty ("currentId", var()).toString().isEmpty() && ! againData.hasProperty ("recordTarget"),
               "loop_again names no pass and no record target when nothing rolled");
        // Friends round 2: Again deletes the pass from the song (its WAV stays on disk).
        check (partNamed (ops, passIds[1]).isVoid()
                   && againData.getProperty ("deletedId", var()).toString() == passIds[1]
                   && againData.getProperty ("rejectedId", var()).toString() == passIds[1],
               "the redone take is deleted from the song, and the result names it (deletedId, rejectedId)");
        check (partNamed (ops, passIds[0]).getProperty ("trackId", var()).toString() == lead,
               "the kept take is untouched on the Lead vocal");
        check (revisionOf (ops) == revisionBeforeAgain + 1, "loop_again is exactly one undo transaction");
        check (! (bool) ops.snapshot().getProperty ("transport", var()).getProperty ("recording", true),
               "nothing is recording at the end");
    }
}

/** The In menu on the vocal loop's pair. Headless there are no input instances, so the
    choice can only ever be stored: what is provable here is where it is stored, what the
    result and the snapshot say about it, and that none of it is an undo step. The live half
    (the input really moves to the lane that records, the monitor mode comes with it, and the
    command is refused while a take rolls) is `Mosh --v3-booth-smoke`; the lane choice and
    the refusal sentence are pure and covered by tests/test_recording_landing.cpp. */
void runInPair (MoshOps& ops, const VocalPresetSelfTestCallbacks& callbacks)
{
    const auto& section = callbacks.section;
    const auto& check = callbacks.check;

    section ("REC-IN-PAIR: set_track_input on Lead/Takes mirrors, clears, validates, answers to both lanes' locks");

    const auto made = command (ops, "new_project", object ({ { "template", "vocal" } }));
    const auto lead  = dataOf (made).getProperty ("leadTrackId", var()).toString();
    const auto takes = dataOf (made).getProperty ("takesTrackId", var()).toString();
    check (ok (made) && lead.isNotEmpty() && takes.isNotEmpty() && lead != takes,
           "a fresh recording template with a Lead vocal and its Takes lane" + why (made));
    if (lead.isEmpty() || takes.isEmpty())
        return;

    // A track outside the pair, to prove the mirroring stops at the pair.
    String other;
    {
        const auto tracks = ops.snapshot().getProperty ("tracks", var());   // bound, never a temporary
        if (auto* arr = tracks.getArray())
            for (auto& t : *arr)
            {
                const auto id = t.getProperty ("id", var()).toString();
                if (id != lead && id != takes && t.getProperty ("type", var()).toString() == "audio"
                    && ! (bool) t.getProperty ("isInstrument", false))
                    other = id;
            }
    }
    check (other.isNotEmpty(), "the template has an audio track outside the pair");

    auto inputOf = [&ops] (const String& id) { return trackVar (ops, id).getProperty ("input", var()); };
    auto storedOn = [&inputOf] (const String& id) { return inputOf (id).getProperty ("deviceID", var()).toString(); };
    auto setInput = [&ops] (const String& id, const String& device)
    {
        return command (ops, "set_track_input", object ({ { "trackId", id }, { "deviceID", device } }));
    };

    const int revisionAtStart = revisionOf (ops);

    // -- picked on the Lead: written on both lanes --
    {
        const auto picked = setInput (lead, "wavein_pair_a");
        const auto data = dataOf (picked);
        check (ok (picked), "set_track_input on the Lead is accepted" + why (picked));
        check (storedOn (lead) == "wavein_pair_a" && storedOn (takes) == "wavein_pair_a",
               "the Lead's choice is stored on the Lead AND on Takes (lead '" + storedOn (lead)
                   + "', takes '" + storedOn (takes) + "')");
        check (data.getProperty ("mirroredTo", var()).toString() == takes,
               "the result names Takes as the lane it was mirrored to");
        check (data.getProperty ("appliedTo", var()).toString() == takes,
               "with the Lead not armed the effective record lane is Takes (appliedTo "
                   + data.getProperty ("appliedTo", var()).toString() + ")");
        // No instance of that device exists (headless: none at all; with a device: not this
        // one), so the choice is saved, not live -- and both answers say so.
        check (data.hasProperty ("applied") && ! (bool) data.getProperty ("applied", true)
                   && data.getProperty ("reason", var()).toString().isNotEmpty(),
               "the result is applied:false with a reason (" + data.getProperty ("reason", var()).toString() + ")");
        check (inputOf (lead).hasProperty ("applied") && ! (bool) inputOf (lead).getProperty ("applied", true)
                   && inputOf (takes).hasProperty ("applied") && ! (bool) inputOf (takes).getProperty ("applied", true),
               "the snapshot carries input.applied:false on both lanes");
        check (other.isEmpty() || inputOf (other).isVoid(), "a track outside the pair got no input");
    }

    // -- picked on Takes: the same, the other way round --
    {
        const auto picked = setInput (takes, "wavein_pair_b");
        check (ok (picked) && storedOn (lead) == "wavein_pair_b" && storedOn (takes) == "wavein_pair_b",
               "a choice made on Takes is stored on both lanes too" + why (picked));
        check (dataOf (picked).getProperty ("mirroredTo", var()).toString() == lead
                   && dataOf (picked).getProperty ("appliedTo", var()).toString() == takes,
               "picked on Takes: mirrored to the Lead, applied to Takes");
    }

    // -- cleared on either lane: cleared on both --
    {
        const auto cleared = setInput (lead, "");
        check (ok (cleared) && inputOf (lead).isVoid() && inputOf (takes).isVoid(),
               "No Input on the Lead clears both lanes" + why (cleared));
        check ((bool) dataOf (cleared).getProperty ("cleared", false)
                   && dataOf (cleared).getProperty ("mirroredTo", var()).toString() == takes,
               "the clear says it was mirrored to Takes");

        setInput (lead, "wavein_pair_a");
        const auto clearedFromTakes = setInput (takes, "");
        check (ok (clearedFromTakes) && inputOf (lead).isVoid() && inputOf (takes).isVoid(),
               "No Input on Takes clears both lanes" + why (clearedFromTakes));
    }

    // -- a track outside the pair is literal --
    if (other.isNotEmpty())
    {
        setInput (lead, "wavein_pair_a");
        const auto picked = setInput (other, "wavein_other");
        check (ok (picked) && storedOn (other) == "wavein_other", "an unpaired track stores its own choice" + why (picked));
        check (! dataOf (picked).hasProperty ("mirroredTo")
                   && dataOf (picked).getProperty ("appliedTo", var()).toString() == other,
               "an unpaired track mirrors nowhere and applies to itself");
        check (storedOn (lead) == "wavein_pair_a" && storedOn (takes) == "wavein_pair_a",
               "the pair's choice is untouched by another track's");
        const auto cleared = setInput (other, "");
        check (ok (cleared) && inputOf (other).isVoid() && storedOn (lead) == "wavein_pair_a" && storedOn (takes) == "wavein_pair_a",
               "clearing an unpaired track leaves the pair alone");
    }

    // -- validation comes before any write --
    {
        const auto malformed = command (ops, "set_track_input", object ({ { "trackId", lead } }));
        check (! ok (malformed) && storedOn (lead) == "wavein_pair_a" && storedOn (takes) == "wavein_pair_a",
               "a call with no deviceID is refused and writes nothing");
    }

    // -- the partner lane's multiplayer lock refuses it too (decision 6) --
    // The choice is written on BOTH lanes, so a peer holding either one has to be asked.
    {
        auto logicalIdOf = [&ops] (const String& id) { return trackVar (ops, id).getProperty ("logicalId", var()).toString(); };
        auto syncLocks = [&ops] (const String& key, bool active)
        {
            auto* locks = new juce::DynamicObject();
            if (key.isNotEmpty()) locks->setProperty (juce::Identifier (key), "peer-b");
            return command (ops, "mp_sync_locks", object ({ { "active", active }, { "selfPeer", "peer-a" }, { "locks", var (locks) } }));
        };
        const auto leadKey = logicalIdOf (lead), takesKey = logicalIdOf (takes);
        check (leadKey.isNotEmpty() && takesKey.isNotEmpty() && leadKey != takesKey, "both lanes have a logicalId");
        check (storedOn (lead) == "wavein_pair_a" && storedOn (takes) == "wavein_pair_a", "the pair starts on wavein_pair_a");

        check (ok (syncLocks (takesKey, true)), "a peer locks the Takes lane");
        const auto fromLead = setInput (lead, "wavein_pair_b");
        check (! ok (fromLead) && errorOf (fromLead).startsWith ("blocked: locked by"),
               "set_track_input on the Lead is blocked by the peer's lock on Takes (" + errorOf (fromLead) + ")");
        check (storedOn (lead) == "wavein_pair_a" && storedOn (takes) == "wavein_pair_a",
               "...and neither lane's stored input changed (lead '" + storedOn (lead) + "', takes '" + storedOn (takes) + "')");
        const auto clearFromLead = setInput (lead, "");
        check (! ok (clearFromLead) && storedOn (takes) == "wavein_pair_a", "No Input from the Lead is blocked the same way");
        if (other.isNotEmpty())
        {
            const auto free = setInput (other, "wavein_other");
            check (ok (free) && storedOn (other) == "wavein_other",
                   "a track outside the pair is not caught by the Takes lock" + why (free));
            setInput (other, "");
        }

        check (ok (syncLocks (leadKey, true)), "the peer locks the Lead instead");
        const auto fromTakes = setInput (takes, "wavein_pair_b");
        check (! ok (fromTakes) && errorOf (fromTakes).startsWith ("blocked: locked by"),
               "set_track_input on Takes is blocked by the peer's lock on the Lead (" + errorOf (fromTakes) + ")");
        check (storedOn (lead) == "wavein_pair_a" && storedOn (takes) == "wavein_pair_a",
               "...and neither lane's stored input changed");

        check (ok (syncLocks ({}, false)), "the multiplayer session ends");
        const auto freed = setInput (lead, "wavein_pair_b");
        check (ok (freed) && storedOn (lead) == "wavein_pair_b" && storedOn (takes) == "wavein_pair_b",
               "with no lock the same call lands on both lanes" + why (freed));
    }

    check (revisionOf (ops) == revisionAtStart,
           "none of it opened an undo transaction (an input choice is a preference)");
    // The refusal while recording is not reachable headless (nothing can roll without an
    // input): it is proven by --v3-booth-smoke and Catch2 [input-pair].
}

/** REC-MONITOR-QUEUE: a monitor mode asked for while NO input feeds the track. The speaker
    guard's "off" used to be dropped here with "no input device", and the next arm or loop
    start opened a live microphone into the loudspeakers. It is kept, shown as the track's
    mode, shared by the Lead / Takes pair (one microphone), and replaced by a later request.
    That it lands on the device at the next arm / claim needs an input: --v3-booth-smoke. */
void runMonitorQueue (MoshOps& ops, const VocalPresetSelfTestCallbacks& callbacks)
{
    const auto& section = callbacks.section;
    const auto& check = callbacks.check;

    section ("REC-MONITOR-QUEUE: set_input_monitor with no input on the track is kept, not dropped");

    const auto made = command (ops, "new_project", object ({ { "template", "vocal" } }));
    const auto lead  = dataOf (made).getProperty ("leadTrackId", var()).toString();
    const auto takes = dataOf (made).getProperty ("takesTrackId", var()).toString();
    check (ok (made) && lead.isNotEmpty() && takes.isNotEmpty(), "a fresh recording template" + why (made));
    if (lead.isEmpty() || takes.isEmpty())
        return;
    String other;
    {
        const auto tracks = ops.snapshot().getProperty ("tracks", var());
        if (auto* arr = tracks.getArray())
            for (auto& t : *arr)
            {
                const auto id = t.getProperty ("id", var()).toString();
                if (id != lead && id != takes && t.getProperty ("type", var()).toString() == "audio")
                    other = id;
            }
    }
    auto monitorOf = [&ops] (const String& id) { return trackVar (ops, id).getProperty ("monitor", var()).toString(); };
    auto setMonitor = [&ops] (const String& id, const String& mode)
    {
        return command (ops, "set_input_monitor", object ({ { "trackId", id }, { "mode", mode } }));
    };

    check (monitorOf (takes) == "automatic" && monitorOf (lead) == "automatic"
               && ! (bool) trackVar (ops, takes).getProperty ("hasInput", true),
           "headless: no input on either lane, monitor reads the default");
    const int revision = revisionOf (ops);

    const auto off = setMonitor (takes, "off");
    check (ok (off) && ! (bool) dataOf (off).getProperty ("applied", true)
               && (bool) dataOf (off).getProperty ("queued", false),
           "off with no input: ok, applied:false, queued:true" + why (off));
    check (monitorOf (takes) == "off", "the snapshot shows the Takes lane off (got '" + monitorOf (takes) + "')");
    check (monitorOf (lead) == "off", "...and the Lead with it: one microphone on the pair (got '" + monitorOf (lead) + "')");
    check (other.isEmpty() || monitorOf (other) == "automatic", "a track outside the pair is untouched");

    // The latest request wins, whichever lane it names.
    const auto on = setMonitor (lead, "on");
    check (ok (on) && (bool) dataOf (on).getProperty ("queued", false) && monitorOf (lead) == "on" && monitorOf (takes) == "on",
           "a later request on the Lead replaces it for both lanes (lead '" + monitorOf (lead) + "', takes '" + monitorOf (takes) + "')");
    const auto back = setMonitor (takes, "automatic");
    check (ok (back) && monitorOf (lead) == "automatic" && monitorOf (takes) == "automatic", "and automatic puts both back");

    check (revisionOf (ops) == revision, "none of it opened an undo transaction");

    // A queued mode belongs to the project it was asked in.
    setMonitor (takes, "off");
    const auto next = command (ops, "new_project", object ({ { "template", "vocal" } }));
    const auto nextTakes = dataOf (next).getProperty ("takesTrackId", var()).toString();
    check (ok (next) && nextTakes.isNotEmpty() && monitorOf (nextTakes) == "automatic",
           "a new project starts with nothing queued (got '" + monitorOf (nextTakes) + "')");
}

/** The "rec_wave" rail (MoshOps.RecWave.cpp) while nothing records. recWaveFrame() is the
    function the 30 Hz timer calls and emits from, so a void answer here IS a silent rail.
    Headless nothing can roll, so the frames themselves -- real bins from a real input, a new
    key on Keep, one `ended` on stop, the file matching the landed clip -- are proven by
    `Mosh --v3-booth-smoke`, and the cursor arithmetic by Catch2 [rec-wave]. */
void runRecWaveSilent (MoshEngine& eng, MoshOps& ops, const VocalPresetSelfTestCallbacks& callbacks)
{
    const auto& section = callbacks.section;
    const auto& check = callbacks.check;

    section ("REC-WAVE: rec_wave is silent when not recording");

    const auto made = command (ops, "new_project", object ({ { "template", "vocal" } }));
    const auto takes = dataOf (made).getProperty ("takesTrackId", var()).toString();
    check (ok (made) && takes.isNotEmpty(), "a fresh recording template" + why (made));

    auto& transport = eng.edit().getTransport();
    check (! transport.isRecording(), "the transport is not recording");
    bool silent = true;
    for (int i = 0; i < 5; ++i)
        silent = silent && ops.recWaveFrame().isVoid();
    check (silent, "five ticks with nothing recording: no rec_wave frame, not even an empty one");

    // An armed lane is still not a recording lane.
    check (ok (command (ops, "arm_track", object ({ { "trackId", takes }, { "armed", true } }))), "arm the Takes lane");
    check (ops.recWaveFrame().isVoid(), "an armed lane that is not recording sends nothing");

    // A start that does not roll (headless: no input) must not start the rail either, and
    // must not leave it owing an `ended` frame for a take that never existed.
    const auto rec = command (ops, "loop_record");
    check (ok (rec) && ! (bool) dataOf (rec).getProperty ("applied", true),
           "headless loop_record does not roll" + why (rec));
    check (! transport.isRecording(), "still not recording after the refused start");
    check (ops.recWaveFrame().isVoid(), "a start that did not roll sends nothing");
    check (ops.recWaveFrame().isVoid(), "and owes no `ended` frame afterwards");

    // A plain stop owes nothing either. (Playback cannot be reached headless.)
    check (ok (command (ops, "set_transport", object ({ { "action", "stop" } }))), "transport stop");
    check (ops.recWaveFrame().isVoid(), "silent after a plain stop");
}

/** AUD-ROUTE: the output route in a session with no audio. The watcher (CoreAudio listeners,
    audio/MacOutputRouteWatcher.cpp) is for a session that asked for audio; headless it must
    not exist, the snapshot says "unknown", and a refused set_audio_device records no
    intended output. What a real unplug does is an owner row (VERIFICATION START-speakers). */
void runAudioRoute (MoshEngine& eng, MoshOps& ops, const VocalPresetSelfTestCallbacks& callbacks)
{
    const auto& section = callbacks.section;
    const auto& check = callbacks.check;

    section ("AUD-ROUTE: snapshot.audio.outputRoute present and unknown headless");

    check (! eng.audioRequested(), "this session did not ask for audio");
    const auto audio = ops.snapshot().getProperty ("audio", var());   // bound, never a temporary
    check (audio.hasProperty ("outputRoute"), "snapshot.audio carries outputRoute");
    check (audio.getProperty ("outputRoute", var()).toString() == "unknown",
           "outputRoute is \"unknown\" (got \"" + audio.getProperty ("outputRoute", var()).toString() + "\")");
    check (! audio.hasProperty ("intendedOutputDevice"), "no intended output has been chosen");
    check (audio.hasProperty ("outputDevice") && audio.hasProperty ("audioReady"),
           "the existing audio fields are still there (additive)");
    check (! ops.outputRouteWatcherActiveForTest(), "no CoreAudio watcher was built");

    // A device pick that is refused (no audio here) is not a choice to put back later.
    const auto intent = eng.sessionDir().getChildFile ("audio-output-intent.json");
    const bool intentBefore = intent.existsAsFile();
    const int revision = revisionOf (ops);
    const auto picked = command (ops, "set_audio_device", object ({ { "outputDevice", "External Headphones" } }));
    check (! ok (picked), "set_audio_device is refused headless");
    check (intent.existsAsFile() == intentBefore && ! intentBefore, "the refusal recorded no intended output");
    check (revisionOf (ops) == revision, "and opened no undo transaction");
    const auto after = ops.snapshot().getProperty ("audio", var());
    check (after.getProperty ("outputRoute", var()).toString() == "unknown" && ! after.hasProperty ("intendedOutputDevice"),
           "the snapshot is unchanged: still unknown, still no intended output");
    check (! ops.outputRouteWatcherActiveForTest(), "still no watcher after the refused pick");

    // Friends round 2 (START-speakers): the output JUCE LOSES becomes the intention when none
    // is on file, so a replug puts it back. Driven through the same decision the relay path
    // runs (MoshOps::adoptLostOutputIfDue), with the facts handed in: no CoreAudio here, and
    // the re-open itself is Catch2's (test_output_route.cpp) and the live smoke's.
    section ("AUD-ROUTE: the lost output becomes the intention (headless decision seam)");
    {
        const int rev = revisionOf (ops);
        const auto logBefore = eng.sessionDir().getChildFile ("mosh-log.jsonl").loadFileAsString();
        check (ops.adoptLostOutputForTest ("External Headphones", "External Headphones", {}).isEmpty(),
               "unplug, first notification (the headphones still open): nothing adopted");
        check (! intent.existsAsFile(), "...and nothing written");
        check (ops.adoptLostOutputForTest ("External Headphones", "MacBook Pro Speakers", { "MacBook Pro Speakers" }).isEmpty() == false,
               "after the fallback to the speakers, with the headphones gone and nothing on file: adopted");
        check (intent.existsAsFile(), "audio-output-intent.json was written in this session's own directory");
        const auto parsed = juce::JSON::parse (intent);
        check (parsed.getProperty ("outputDevice", var()).toString() == "External Headphones"
                   && (bool) parsed.getProperty ("implicit", false),
               "it names the headphones and says the choice was implicit (" + intent.loadFileAsString().trim() + ")");
        check (ops.snapshot().getProperty ("audio", var()).getProperty ("intendedOutputDevice", var()).toString() == "External Headphones",
               "snapshot.audio.intendedOutputDevice names the lost headphones");
        check (ops.adoptLostOutputForTest ("USB Interface", "MacBook Pro Speakers", { "MacBook Pro Speakers" }).isEmpty(),
               "a later loss adopts nothing new: the intention on file wins (as a hand pick would)");
        check (ops.adoptLostOutputForTest ("MacBook Pro Speakers", "External Headphones",
                                           { "MacBook Pro Speakers", "External Headphones" }).isEmpty(),
               "a switch between two listed outputs is not a loss");
        check (revisionOf (ops) == rev, "no undo transaction");
        const auto logAfter = eng.sessionDir().getChildFile ("mosh-log.jsonl").loadFileAsString();
        check (logAfter.substring (logBefore.length()).contains ("restoredIntended") == false,
               "headless, no restore was attempted (no watcher, no device)");
        ops.forgetIntendedOutputForTest();
        check (! intent.existsAsFile()
                   && ! ops.snapshot().getProperty ("audio", var()).hasProperty ("intendedOutputDevice"),
               "cleanup: the intention is forgotten again for the sections after this one");
    }
}
} // namespace

void runRecordingTargetSelfTest (MoshEngine& eng, MoshOps& ops, const VocalPresetSelfTestCallbacks& callbacks)
{
    runKeepOwner (eng, ops, callbacks);
    runInPair (ops, callbacks);
    runMonitorQueue (ops, callbacks);
    runRecWaveSilent (eng, ops, callbacks);
    runAudioRoute (eng, ops, callbacks);
}
} // namespace mosh
