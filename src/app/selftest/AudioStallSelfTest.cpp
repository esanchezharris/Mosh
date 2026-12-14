// The audio-stall watchdog's command surface, headless. See AudioStallSelfTest.h.
#include "AudioStallSelfTest.h"
#include "audio/AudioStallDetector.h"
#include "audio/AudioStallWatchdog.h"
#include "engine/MoshEngine.h"
#include "moshops/MoshOps.h"

namespace mosh
{
namespace
{
using juce::File;
using juce::String;
using juce::var;

var command (MoshOps& ops, const String& name, var args = {})
{
    auto* value = new juce::DynamicObject();
    value->setProperty ("command", name);
    value->setProperty ("args", args.isVoid() ? var (new juce::DynamicObject()) : args);
    return ops.execute (var (value));
}

bool ok (const var& result) { return (bool) result.getProperty ("ok", false); }

var lastAudioStall (MoshOps& ops)
{
    return ops.snapshot().getProperty ("session", var()).getProperty ("lastAudioStall", var());
}
}

void runAudioStallSelfTest (MoshEngine& eng, MoshOps& ops, const VocalPresetSelfTestCallbacks& cb)
{
    auto& check = cb.check;
    cb.section ("AUDIO-STALL: the stall notice's snapshot field and dismiss_audio_stall");

    const auto logs = eng.logsDir();
    check (! eng.isOwnerSession() && ! logs.isAChildOf (File::getSpecialLocation (File::userHomeDirectory)
                                                             .getChildFile ("Library/Mosh/logs"))
               && logs != File::getSpecialLocation (File::userHomeDirectory).getChildFile ("Library/Mosh/logs"),
           "AUDIO-STALL: a harness never writes the owner's ~/Library/Mosh/logs (" + logs.getFullPathName() + ")");
    logs.createDirectory();
    const auto jsonl = AudioStallWatchdog::jsonlFile (logs);
    jsonl.deleteFile();

    check (lastAudioStall (ops).isVoid(), "AUDIO-STALL: no file, nothing published");

    jsonl.replaceWithText ("");
    check (lastAudioStall (ops).isVoid(), "AUDIO-STALL: an empty file publishes nothing");

    jsonl.replaceWithText ("{not json\n[1,2,3]\n{\"type\":\"stall\"}\n");
    check (lastAudioStall (ops).isVoid(), "AUDIO-STALL: corrupt lines and an entry without an id publish nothing");

    const auto report = logs.getChildFile ("audio-stall-20261214-120000000Z-callback_stuck.txt");
    report.replaceWithText ("Mosh audio stall report\nkind: callback_stuck\n");
    const auto older = audiostall::entryToVar ("20261213-090000000Z-playhead_stuck", "2026-12-13T09:00:00.000Z",
                                               audiostall::Kind::playheadStuck, "/elsewhere.txt", 1500.0, {});
    const auto newest = audiostall::entryToVar ("20261214-120000000Z-callback_stuck", "2026-12-14T12:00:00.000Z",
                                                audiostall::Kind::callbackStuck, report.getFullPathName(), 1840.0,
                                                juce::StringArray { "The God Particle" });
    jsonl.replaceWithText ("garbage line\n" + audiostall::entryLine (older) + audiostall::ackLine (older.getProperty ("id", var()).toString())
                           + audiostall::entryLine (newest));
    const auto stall = lastAudioStall (ops);
    check (stall.getProperty ("kind", var()).toString() == "callback_stuck"
               && stall.getProperty ("id", var()).toString() == "20261214-120000000Z-callback_stuck"
               && stall.getProperty ("reportPath", var()).toString() == report.getFullPathName()
               && (int) stall.getProperty ("sinceMs", 0) == 1840
               && stall.getProperty ("suspects", var())[0].toString() == "The God Particle"
               && stall.getProperty ("at", var()).toString() == "2026-12-14T12:00:00.000Z",
           "AUDIO-STALL: the newest unacknowledged entry is session.lastAudioStall {id, at, kind, reportPath, sinceMs, suspects}");

    auto& um = eng.edit().getUndoManager();
    const int depthBefore = um.getUndoDescriptions().size();
    const auto dismissed = command (ops, "dismiss_audio_stall");
    check (ok (dismissed) && (bool) dismissed.getProperty ("data", var()).getProperty ("dismissed", false),
           "AUDIO-STALL: dismiss_audio_stall ok");
    check (lastAudioStall (ops).isVoid(), "AUDIO-STALL: dismissed, session.lastAudioStall is gone");
    check (um.getUndoDescriptions().size() == depthBefore,
           "AUDIO-STALL: dismiss_audio_stall adds no undo step");
    check (jsonl.loadFileAsString().contains ("\"type\": \"ack\""),
           "AUDIO-STALL: the acknowledgement is a line in audio-stalls.jsonl");

    bool logged = false;
    for (const auto& line : juce::StringArray::fromLines (eng.sessionDir().getChildFile ("mosh-log.jsonl").loadFileAsString()))
        if (line.contains ("\"command\": \"dismiss_audio_stall\"") && line.contains ("\"undoable\": false"))
            logged = true;
    check (logged, "AUDIO-STALL: dismiss_audio_stall is logged undoable:false");

    const auto again = command (ops, "dismiss_audio_stall");
    check (ok (again) && ! (bool) again.getProperty ("data", var()).getProperty ("dismissed", true),
           "AUDIO-STALL: dismissing with nothing pending is ok and changes nothing");

    // A new stall after the dismissal is published again.
    const auto next = audiostall::entryToVar ("20261214-130000000Z-playhead_stuck", "2026-12-14T13:00:00.000Z",
                                              audiostall::Kind::playheadStuck, report.getFullPathName(), 1500.0, {});
    jsonl.appendText (audiostall::entryLine (next));
    check (lastAudioStall (ops).getProperty ("kind", var()).toString() == "playhead_stuck",
           "AUDIO-STALL: a newer stall after a dismissal is published");
    command (ops, "dismiss_audio_stall");
    check (lastAudioStall (ops).isVoid(), "AUDIO-STALL: and dismissed again");

    check (eng.stallWatchdog() == nullptr, "AUDIO-STALL: no watchdog in a headless run (no device was asked for)");
    jsonl.deleteFile();
    report.deleteFile();
}
}
