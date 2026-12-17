#pragma once

// Out-of-process plug-in hosting, slice S1 (docs/PLUGIN-SANDBOX-DESIGN-2026-12-13.md).
//
// Mosh installs a factory on te::PluginManager::createPluginInstance. For a description
// the policy sandboxes (VST3 effects, when the `pluginHosting` setting is
// "sandboxEffects" and macOS is 14.4 or later), it returns a SandboxedPluginInstance: a
// juce::AudioPluginInstance whose audio, parameters and state are forwarded to a helper
// process (SandboxHelper.h). te::ExternalPlugin, the saved Edit, MoshOps commands and
// Tracktion's UndoManager see an ordinary instance. Every other description goes to the
// stock factory, exactly as before.
//
// When the helper crashes or hangs, the instance passes its input through dry (delayed
// by the plug-in's latency, with short fades), a supervisor kills and restarts the
// helper, restores the last state chunk and then replays the cached parameter values,
// none of which touches the Edit or its UndoManager. After three restarts in a minute it
// stays "stopped" until restart_plugin.

#include <tracktion_engine/tracktion_engine.h>
#include <functional>

namespace mosh::sandbox
{
namespace te = tracktion::engine;

enum class HostingMode { inProcess, sandboxEffects };

juce::String toString (HostingMode);
bool parseHostingMode (const juce::String&, HostingMode& out);

/** The machine-wide policy. MOSH_PLUGIN_HOSTING (inProcess|sandboxEffects) overrides
    the stored setting for a process, so harness runs never depend on the owner's. */
HostingMode hostingMode();
void setHostingMode (HostingMode);

/** Whether this machine can sandbox at all (macOS 14.4+). */
bool available();

/** Whether a new instance of `desc` would be sandboxed under the current policy. */
bool wouldSandbox (const juce::PluginDescription& desc);

/** Chains Mosh's factory in front of `pm`'s current one. Call once, before any Edit
    loads. Also lets the stock path build the in-binary self-test fixture in-process. */
void installFactory (te::PluginManager& pm);

/** Per-instance hosting state for the snapshot, or a void var for an in-process
    instance (the field is additive: absent means in-process, as before). */
juce::var describe (juce::AudioPluginInstance*);

/** True if `inst` is a sandboxed instance. */
bool isSandboxed (juce::AudioPluginInstance*);

/** Restarts a sandboxed instance's helper now and clears its restart budget (the
    restart_plugin command). Message thread. Returns an error, or empty on success. */
juce::String restart (juce::AudioPluginInstance*);

/** Every block any sandboxed instance has passed dry since launch. A render reads it
    before and after, and fails if it grew (design §4: no silent gaps in an export). */
uint64_t totalDryBlocks();

/** Taken before a render and asked after it (runBoundedRender): if any sandboxed
    instance passed a block dry in between, the file has a gap, and failure() names the
    plug-ins. Covers real-time renders too, which tell no plug-in they are rendering. */
class RenderCheck
{
public:
    RenderCheck();
    ~RenderCheck();
    juce::String failure() const;   // empty when no block went dry
private:
    struct Impl;
    std::unique_ptr<Impl> impl;
};

/** Called on the message thread whenever a sandboxed instance changes state
    (running / late / restarting / stopped). One listener: MoshOps. */
void setStateListener (std::function<void (juce::AudioPluginInstance&)>);

/** TEST-ONLY hooks for --selftest. */
int  helperPidFor (juce::AudioPluginInstance*);
void setStallLimitMsForTesting (int ms);   // 0 restores the default (1000 ms)
/** Widens the helper's window between reading the posted release and prepare, which is
    otherwise a few nanoseconds: without it no test could show the two in the wrong order. */
void setPostReadGapMsForTesting (juce::AudioPluginInstance*, int ms);
} // namespace mosh::sandbox
