#pragma once

#include "VocalPresetSelfTest.h"

namespace mosh
{
/** The audio-stall watchdog's command surface and the master-chain removal order, headless.

      AUDIO-STALL     an audio-stalls.jsonl entry in the harness logs dir (MOSH_LOGS_DIR, else
                      the session's logs folder) is published as session.lastAudioStall;
                      dismiss_audio_stall clears it, leaves the undo depth unchanged and logs
                      undoable:false; a missing, empty or corrupt file publishes nothing.
                      The detectors themselves need a live device: MoshTests covers the
                      state machines, and --master-plugin-remove-smoke's watchdog-block case
                      blocks a real callback.
      MASTER-REMOVE   remove_master_plugin with an editor gesture in flight is one undo step
                      and writes no set_master_plugin_param (the gesture is discarded); an
                      undo that takes a plugin out of the Edit closes its editor. Headless,
                      on the editor's parameter mirror (no window, a built-in compressor).

    Runs in the deterministic core (no project of its own); leaves the master as it was. */
void runAudioStallSelfTest (MoshEngine&, MoshOps&, const VocalPresetSelfTestCallbacks&);

/** EDITOR-LIFETIME: an editor holds its plugin, so it must close before the plugin's place
    goes. remove_track closes the editors of the track's plugins (one undo step), and
    new_project, open_project and reload close every editor before the Edit is replaced.
    Headless, on the editors' parameter mirrors. Opens its own projects. */
void runEditorLifetimeSelfTest (MoshEngine&, MoshOps&, const VocalPresetSelfTestCallbacks&);
}
