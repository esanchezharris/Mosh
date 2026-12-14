#pragma once

#include "OutputRoute.h"

#include <functional>
#include <memory>

/** Watches the CoreAudio hardware for the things that change where Mosh's sound comes
    out: a device plugged in or pulled (the Apple Silicon headphone jack is a device of
    its own), a new system default output, and -- on the watched output device -- its data
    source (older Macs: 'hdpn' / 'ispk' on one "Built-in Output") and its jack.

    Message-thread object. The HAL calls its listeners on a private dispatch queue; each
    listener block holds a shared token, coalesces a burst into one juce callAsync, and
    the token is switched off in the destructor before the listeners are removed -- so a
    notification in flight, or one already queued for the message thread, finds the token
    dead and does nothing. `onChange` therefore only ever runs on the message thread while
    the watcher is alive.

    It only reads properties and adds listeners; it never changes a device, a default, or
    a data source. Not constructed headless (MoshOps builds it once audio is up). Off
    macOS it is a stub: `facts()` says "not found", the route is `unknown`, and `onChange`
    never fires. */
namespace mosh::audio
{
class OutputRouteWatcher
{
public:
    explicit OutputRouteWatcher (std::function<void()> onChange);
    ~OutputRouteWatcher();

    /** The output device to describe, by the name JUCE lists it under (Mosh's open device
        may be a private aggregate, so the HAL device is found by name among the
        output-capable ones). Re-resolves every call: cheap, and the id behind a name
        changes when a device is re-plugged. */
    void setOutputName (const juce::String& listedOutputName);

    /** The HAL's description of that device, read now. */
    [[nodiscard]] OutputRouteFacts facts() const;
    [[nodiscard]] OutputRoute route() const { return classifyOutputRoute (facts()); }

    /** True on macOS, where there is something to watch. */
    [[nodiscard]] static bool supported() noexcept;

private:
    struct Impl;
    std::unique_ptr<Impl> impl;

    JUCE_DECLARE_NON_COPYABLE (OutputRouteWatcher)
};
} // namespace mosh::audio
