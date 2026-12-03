#pragma once

#include "VocalPresetSelfTest.h"

namespace mosh
{
/** The user's own preset library: list_presets, save_track_preset, delete_track_preset.

      PRESET-ISOLATION     a harness engine's user preset root is <session dir>/presets-user,
                           MOSH_PRESETS_USER_DIR moves it, and neither is the owner's
                           ~/Library/Mosh/presets. Nothing here writes outside the session
                           dir or a selftest temp dir.
      PRESET-LIST          a user file drops the bundled entry of the same plugin and stem
                           (bundled first, then user), and a track-chain entry carries id,
                           title, valid (error when false) and defaultFor.
      PRESET-SAVE          two chains covering every processor in the table are saved and
                           re-applied on an empty track; the result is compared plugin to
                           plugin, parameter for parameter.
      PRESET-SAVE REFUSALS every chain a preset cannot hold, a taken name and its Replace
                           path; nothing is written by a refusal.
      PRESET-SAVE UNDO     save and delete open no transaction and add no undo step.
      PRESET-DELETE        only a plain .json directly in the user library goes; a role in
                           defaults.json that named it is cleared.

    Adds tracks to whatever project is open (the sections after it open their own).
    Leaves the user root as empty as it found it, so the template sections after it see
    the bundled chains. */
void runUserPresetSelfTest (MoshEngine&, MoshOps&, const VocalPresetSelfTestCallbacks&);
}
