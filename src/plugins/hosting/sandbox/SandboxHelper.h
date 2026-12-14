#pragma once

// The plug-in helper process (design §3): Mosh relaunched as
//   Mosh --mosh-plugin-host <shm-name>
// hosts exactly one plug-in instance and serves it to the Mosh that spawned it over the
// shared segment of SandboxProtocol.h. Main.cpp dispatches here BEFORE the crash handler
// and telemetry are installed, and before any engine, MoshOps or window exists.

#include <juce_core/juce_core.h>

namespace mosh::sandbox
{
inline constexpr const char* kHelperFlag = "--mosh-plugin-host";

inline bool isPluginHostCommand (const juce::StringArray& args)
{
    return args.size() >= 2 && args[0] == kHelperFlag;
}

/** Starts the helper from MoshApplication::initialise. Returns 0 when it is running (the
    JUCE message loop that follows initialise then serves the plug-in's own timers and
    the control calls), or an exit code when it could not start. The process ends by
    _exit: on the host's quit, when the host process disappears, or when it is killed. */
int startPluginHost (const juce::StringArray& args);
} // namespace mosh::sandbox
