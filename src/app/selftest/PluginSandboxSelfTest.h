#pragma once

#include "VocalPresetSelfTest.h"

namespace mosh
{
/** Out-of-process hosting, slice S1 (docs/PLUGIN-SANDBOX-DESIGN-2026-12-13.md), against the
    live engine. The plug-in is the in-binary fixture (SandboxFixture.h), served by a real
    helper process (this binary, --mosh-plugin-host): no VST3 bundle is built.

      SANDBOX NULL     the same chain renders bit-identically in-process and in a helper;
                       the snapshot carries `sandbox` only on the helper-hosted instance.
      SANDBOX CRASH    SIGKILL the helper: Mosh keeps running, a new helper comes up with
                       the state chunk and every parameter value, and no undo step appears.
      SANDBOX HANG     SIGSTOP the helper: bypass_plugin returns at once, an export fails
                       instead of keeping a gap, and the supervisor replaces the helper.
      SANDBOX REOPEN   save and reload: the plug-in comes back in a helper, state intact.
      SANDBOX BUDGET   a fourth crash in a minute leaves it stopped (dry); restart_plugin
                       brings it back; remove_plugin ends the helper process.

    Opens its own project. Skipped where the platform has no sandbox (before macOS 14.4).
    Third-party plug-ins in a helper (God Particle, Serum effects) and how it sounds are
    owner rows (VERIFICATION.md SANDBOX-1, SANDBOX-2). */
void runPluginSandboxSelfTest (MoshEngine&, MoshOps&, const VocalPresetSelfTestCallbacks&);
}
