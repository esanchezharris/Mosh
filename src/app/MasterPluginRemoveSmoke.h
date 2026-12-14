#pragma once

namespace mosh
{
class MoshEngine;
class MoshOps;

/** Developer-only reproduction harness for the master-chain removal stall (friends round 2,
    2026-12-14): removing The God Particle from the master chain while playing, with its
    native editor open, froze the playhead and left the speakers buzzing.

    `Mosh --master-plugin-remove-smoke` opens the real device (run it on BlackHole 2ch,
    never the owner's speakers: scripts/master-plugin-remove-gate.sh), plays a test tone,
    loads the plugin on the master, optionally opens its editor, moves three parameters,
    toggles stop/play twice and then runs one case:

      remove-playing            remove_master_plugin while playing
      remove-stopped-then-play  stop, remove, play
      close-editor-only         close the editor while playing; no removal
      undo-load                 undo the load while playing (the plugin leaves by undo)
      reorder                   add a built-in EQ, reorder, then remove the plugin
      builtin-control           the same with a built-in compressor instead of the plugin
      watchdog-block            no plugin: the test hook blocks the audio callback for 2 s,
                                and the audio-stall watchdog must write a report and emit
                                audio_stall (the detector's proof on a real device)

    After the action it samples every 50 ms for 5 s. A background thread watches the
    callback count and the message thread; if either freezes it captures every thread's
    stack, writes the evidence JSON and exits 3 at once (normal teardown would hang).

    Environment: MOSH_MASTER_SMOKE_PLUGIN (default the installed God Particle VST3),
    MOSH_MASTER_SMOKE_EDITOR (1), MOSH_MASTER_SMOKE_ITER (3), MOSH_MASTER_SMOKE_CASE
    (remove-playing), MOSH_MASTER_SMOKE_EVIDENCE (a file for the evidence JSON). */
int runMasterPluginRemoveSmoke (MoshEngine&, MoshOps&);
}
