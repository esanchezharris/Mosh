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

    Runs in the deterministic core (no project of its own). */
void runAudioStallSelfTest (MoshEngine&, MoshOps&, const VocalPresetSelfTestCallbacks&);
}
