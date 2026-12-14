// The audio-stall watchdog's command surface, headless. See AudioStallSelfTest.h.
#include "AudioStallSelfTest.h"
#include "audio/AudioStallDetector.h"
#include "audio/AudioStallWatchdog.h"
#include "engine/MoshEngine.h"
#include "moshops/MoshOps.h"
#include "plugins/hosting/PluginHost.h"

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

int countCommandLines (MoshEngine& eng, const String& command)
{
    int n = 0;
    for (const auto& line : juce::StringArray::fromLines (eng.sessionDir().getChildFile ("mosh-log.jsonl").loadFileAsString()))
        if (line.contains ("\"command\": \"" + command + "\""))
            ++n;
    return n;
}

int masterPluginCount (MoshOps& ops)
{
    const auto plugins = ops.snapshot().getProperty ("master", var()).getProperty ("plugins", var());
    return plugins.isArray() ? plugins.getArray()->size() : -1;
}

/** MASTER-REMOVE: removing a master plugin whose editor has a gesture in flight is ONE
    undo step and writes no set_master_plugin_param; an undo that takes a plugin out of
    the Edit closes its editor (here, the editor's parameter mirror). */
void runMasterRemoveSection (MoshEngine& eng, MoshOps& ops, const VocalPresetSelfTestCallbacks& cb)
{
    auto& check = cb.check;
    cb.section ("MASTER-REMOVE: removal is one undo step; a pending editor gesture is discarded");
    auto& um = eng.edit().getUndoManager();
    auto& host = ops.pluginHostForScan();

    const int countBefore = masterPluginCount (ops);
    const auto load = command (ops, "load_master_builtin", [] { auto* o = new juce::DynamicObject(); o->setProperty ("type", "compressor"); return var (o); }());
    const int index = (int) load.getProperty ("data", var()).getProperty ("index", -1);
    check (ok (load) && index >= 0 && masterPluginCount (ops) == countBefore + 1, "MASTER-REMOVE: a compressor on the master");
    auto* plugin = index >= 0 ? eng.edit().getMasterPluginList().getPlugins()[index].get() : nullptr;
    check (plugin != nullptr && ops.attachMasterEditorMirrorForSelfTest (index) && host.numTestMirrors() == 1,
           "MASTER-REMOVE: the editor's parameter mirror is attached");
    if (plugin == nullptr || plugin->getNumAutomatableParameters() == 0)
        return;

    // A hand on the editor: the gesture began and the value moved; nobody let go.
    auto param = plugin->getAutomatableParameter (0);
    const auto& range = param->getValueRange();
    param->parameterChangeGestureBegin();
    param->setParameter (range.getStart() + 0.37f * range.getLength(), juce::sendNotification);

    const int depthBefore = um.getUndoDescriptions().size();
    const int paramLinesBefore = countCommandLines (eng, "set_master_plugin_param");
    const auto removed = command (ops, "remove_master_plugin", [index] { auto* o = new juce::DynamicObject(); o->setProperty ("index", index); return var (o); }());
    check (ok (removed) && masterPluginCount (ops) == countBefore, "MASTER-REMOVE: remove_master_plugin ok");
    const int added = um.getUndoDescriptions().size() - depthBefore;
    check (added == 1, "MASTER-REMOVE: the removal is exactly one undo step (added " + String (added) + ")");
    const int strays = countCommandLines (eng, "set_master_plugin_param") - paramLinesBefore;
    check (strays == 0, "MASTER-REMOVE: no set_master_plugin_param written on the way out (" + String (strays) + ")");
    check (host.numTestMirrors() == 0, "MASTER-REMOVE: the editor (mirror) is closed");
    check (ops.lastRemovalCallbacksForSelfTest() == -1, "MASTER-REMOVE: headless, no wait for audio callbacks");

    // Undo brings it back (one step); the undo of the load takes it out again, and the
    // editor opened on it in between is closed by that undo.
    check (ok (command (ops, "undo")) && masterPluginCount (ops) == countBefore + 1, "MASTER-REMOVE: undo restores the plugin");
    check (ops.attachMasterEditorMirrorForSelfTest (index) && host.numTestMirrors() == 1, "MASTER-REMOVE: an editor on the restored plugin");
    check (ok (command (ops, "undo")) && masterPluginCount (ops) == countBefore, "MASTER-REMOVE: undoing the load takes it out");
    check (host.numTestMirrors() == 0, "MASTER-REMOVE: the undo that took the plugin out closed its editor");
    check (ok (command (ops, "redo")) && masterPluginCount (ops) == countBefore + 1 && host.numTestMirrors() == 0,
           "MASTER-REMOVE: redo puts it back without an editor");
    check (ok (command (ops, "undo")) && masterPluginCount (ops) == countBefore, "MASTER-REMOVE: and the master is as it was");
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

    runMasterRemoveSection (eng, ops, cb);
}
}
