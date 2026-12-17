#pragma once

#include "VocalPresetSelfTest.h"

namespace mosh
{
/** Mosh Gate (MoshGatePlugin, moshfx::GateCore), against the live engine.

      MOSH-GATE         it is in the catalog and among the types a saved project may hold;
                        load_builtin is one undo step; the snapshot carries five ranged
                        parameters at their defaults and a "gate" read-out; it reports no
                        latency; a parameter write undoes; the plugin and its values survive
                        save and reload; its live meter says level, gain and open; both
                        channels share one gain; a bypassed gate passes audio untouched.
      MOSH-GATE RENDER  a clip (quiet, loud, quiet) through the gate in an offline render:
                        the quiet parts sit at the Range, the loud part is the ungated
                        render sample for sample (open, and not delayed), and a different
                        Range is a different floor.

    Opens its own project (new_project), so it runs with the other project-opening
    sections. The DSP's times and its hysteresis are MoshTests' ([moshfx][gate]); nothing
    here says how it sounds on a voice. */
void runMoshGateSelfTest (MoshEngine&, MoshOps&, const VocalPresetSelfTestCallbacks&);
}
