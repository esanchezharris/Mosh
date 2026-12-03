#pragma once

#include "VocalPresetSelfTest.h"

namespace mosh
{
/** Mosh OTT (MoshOTTPlugin, moshfx::OTTCore), against the live engine.

      MOSH-OTT         thirteen ranged parameters, the first seven the ones stored projects
                       and automation already use; load_builtin is one undo step and puts a
                       NEW insert at Depth 100 % (the measured plugin's default), on a track
                       and on the master; a project saved before the measured DSP reloads
                       with its seven values untouched and the new six at their defaults; it
                       reports no latency; every parameter survives save and reload; the
                       level rise at the old defaults is bounded.
      MOSH-OTT RENDER  tones in each band through the plugin in an offline render land on
                       the reference's all-band static curves (tests/fixtures/ott), at
                       levels whose output stays under the +12 dBFS fault guard.

    Opens its own project (new_project), so it runs with the other project-opening
    sections. The law, the crossover, the timing and the stereo link against every
    committed measurement are MoshTests' ([moshfx][ott][reference]); nothing here says how
    it sounds. */
void runMoshOttSelfTest (MoshEngine&, MoshOps&, const VocalPresetSelfTestCallbacks&);
}
