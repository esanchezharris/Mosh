#pragma once

#include "VocalPresetSelfTest.h"

namespace mosh
{
/** Where a take is recorded, driven through MoshOps::execute with the JSON the UI and the
    phone send:

      REC-KEEP-OWNER  the owner's sequence -- the Lead armed by hand, an input picked on it,
                      then loop_record / loop_keep / loop_again. Headless nothing can roll
                      (there are no input instances), so this proves the honest half: a
                      start that did not roll names no pass and no record target, Keep and
                      Again still commit their clip edit and say why recording did not
                      restart, and a refusal opens no undo transaction.

      REC-IN-PAIR     set_track_input on the vocal loop's Lead / Takes pair: the choice is
                      written on both lanes, cleared on both, named in the result
                      (appliedTo / mirroredTo) and in the snapshot (input.applied), and is
                      never an undo step. The refusal while a take rolls needs a take, so it
                      is in the live smoke.

      REC-WAVE        the "rec_wave" rail while nothing records: MoshOps::recWaveFrame (what
                      the 30 Hz timer emits from) answers void -- armed or not, and after a
                      start that did not roll. The frames of a real take are in the live
                      smoke.

      AUD-ROUTE       snapshot.audio.outputRoute in a session with no audio: present,
                      "unknown", no CoreAudio watcher built, and a refused set_audio_device
                      records no intended output. A real unplug is an owner row.

    The half that needs a microphone -- Takes really becomes the sole record target and the
    restart really rolls -- is `Mosh --v3-booth-smoke` on a loopback device, which the gate
    does not run. Starts with new_project, so it runs after the preset and start-flow
    sections, equally unable to shift ids earlier sections assert on. */
void runRecordingTargetSelfTest (MoshEngine&, MoshOps&, const VocalPresetSelfTestCallbacks&);
}
