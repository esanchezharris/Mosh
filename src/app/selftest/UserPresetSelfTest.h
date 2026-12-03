#pragma once

#include "VocalPresetSelfTest.h"

namespace mosh
{
/** The user's own preset library (list_presets, and the commands that will write it).

      PRESET-ISOLATION  a harness engine's user preset root is <session dir>/presets-user,
                        MOSH_PRESETS_USER_DIR moves it, and neither is the owner's
                        ~/Library/Mosh/presets. Nothing here writes outside the session
                        dir or a selftest temp dir.
      PRESET-LIST       a user file drops the bundled entry of the same plugin and stem
                        (bundled first, then user), and a track-chain entry carries id,
                        title, valid (error when false) and defaultFor.

    Reads and scratch files only: no project, no transaction, no ids. Leaves the user root
    as empty as it found it, so the template sections after it see the bundled chains. */
void runUserPresetSelfTest (MoshEngine&, MoshOps&, const VocalPresetSelfTestCallbacks&);
}
