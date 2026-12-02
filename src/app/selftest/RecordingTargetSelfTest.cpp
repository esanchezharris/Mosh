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
} // namespace

void runRecordingTargetSelfTest (MoshEngine& eng, MoshOps& ops, const VocalPresetSelfTestCallbacks& callbacks)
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
        check (! recData.hasProperty ("recordTarget"), "a start that did not roll names no record target");
        check (! recData.hasProperty ("disarmed"), "a start that did not roll disarmed nothing");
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
        check (partNamed (ops, passIds[1]).getProperty ("trackId", var()).toString() == takes
                   && (bool) partNamed (ops, passIds[1]).getProperty ("rejected", false),
               "the redone take stays on Takes, rejected");
        check (revisionOf (ops) == revisionBeforeAgain + 1, "loop_again is exactly one undo transaction");
        check (! (bool) ops.snapshot().getProperty ("transport", var()).getProperty ("recording", true),
               "nothing is recording at the end");
    }
}
} // namespace mosh
