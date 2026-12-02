#include "MacOutputRouteWatcher.h"

#include <juce_events/juce_events.h>

#if JUCE_MAC

#include <CoreAudio/CoreAudio.h>
#include <CoreFoundation/CoreFoundation.h>
#include <Block.h>
#include <dispatch/dispatch.h>

#include <atomic>
#include <vector>

// See MacOutputRouteWatcher.h. Read-only against the HAL: property reads and listeners.

namespace mosh::audio
{
static_assert (transport::builtIn     == kAudioDeviceTransportTypeBuiltIn);
static_assert (transport::aggregate   == kAudioDeviceTransportTypeAggregate);
static_assert (transport::virtualDev  == kAudioDeviceTransportTypeVirtual);
static_assert (transport::usb         == kAudioDeviceTransportTypeUSB);
static_assert (transport::bluetooth   == kAudioDeviceTransportTypeBluetooth);
static_assert (transport::bluetoothLE == kAudioDeviceTransportTypeBluetoothLE);
static_assert (transport::hdmi        == kAudioDeviceTransportTypeHDMI);
static_assert (transport::displayPort == kAudioDeviceTransportTypeDisplayPort);
static_assert (transport::airPlay     == kAudioDeviceTransportTypeAirPlay);
static_assert (transport::thunderbolt == kAudioDeviceTransportTypeThunderbolt);

namespace
{
    constexpr AudioObjectPropertyElement kMainElement = kAudioObjectPropertyElementMain;

    juce::String deviceName (AudioDeviceID device)
    {
        AudioObjectPropertyAddress address { kAudioDevicePropertyDeviceNameCFString, kAudioObjectPropertyScopeGlobal, kMainElement };
        CFStringRef value = nullptr;
        UInt32 size = sizeof (value);
        if (AudioObjectGetPropertyData (device, &address, 0, nullptr, &size, &value) != noErr || value == nullptr)
            return {};
        const auto result = juce::String::fromCFString (value);
        CFRelease (value);
        return result;
    }

    bool hasOutputChannels (AudioDeviceID device)
    {
        AudioObjectPropertyAddress address { kAudioDevicePropertyStreamConfiguration, kAudioObjectPropertyScopeOutput, kMainElement };
        UInt32 size = 0;
        if (AudioObjectGetPropertyDataSize (device, &address, 0, nullptr, &size) != noErr || size == 0)
            return false;
        juce::HeapBlock<char> storage (size);
        auto* list = reinterpret_cast<AudioBufferList*> (storage.getData());
        if (AudioObjectGetPropertyData (device, &address, 0, nullptr, &size, list) != noErr)
            return false;
        for (UInt32 i = 0; i < list->mNumberBuffers; ++i)
            if (list->mBuffers[i].mNumberChannels > 0)
                return true;
        return false;
    }

    std::vector<AudioDeviceID> allDeviceIDs()
    {
        AudioObjectPropertyAddress address { kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal, kMainElement };
        UInt32 size = 0;
        if (AudioObjectGetPropertyDataSize (kAudioObjectSystemObject, &address, 0, nullptr, &size) != noErr || size == 0)
            return {};
        std::vector<AudioDeviceID> ids (size / sizeof (AudioDeviceID));
        if (AudioObjectGetPropertyData (kAudioObjectSystemObject, &address, 0, nullptr, &size, ids.data()) != noErr)
            return {};
        ids.resize (size / sizeof (AudioDeviceID));
        return ids;
    }

    // JUCE lists output names in the HAL's order and numbers duplicates; the same rule
    // turns the name JUCE showed back into one device (as MacCoreAudioAggregateType does).
    AudioDeviceID findOutputByListedName (const juce::String& listedName)
    {
        if (listedName.isEmpty())
            return 0;
        juce::StringArray names;
        std::vector<AudioDeviceID> owners;
        for (const auto id : allDeviceIDs())
        {
            const auto name = deviceName (id);
            if (name.isNotEmpty() && hasOutputChannels (id))
            {
                names.add (name);
                owners.push_back (id);
            }
        }
        names.appendNumbersToDuplicates (false, true);
        const int index = names.indexOf (listedName);
        return index >= 0 ? owners[(size_t) index] : 0;
    }

    bool readUInt32 (AudioDeviceID device, AudioObjectPropertySelector selector, AudioObjectPropertyScope scope, UInt32& out)
    {
        AudioObjectPropertyAddress address { selector, scope, kMainElement };
        if (! AudioObjectHasProperty (device, &address))
            return false;
        UInt32 value = 0, size = sizeof (value);
        if (AudioObjectGetPropertyData (device, &address, 0, nullptr, &size, &value) != noErr)
            return false;
        out = value;
        return true;
    }

    // Shared between the watcher and every listener block. `onChange` is only touched on
    // the message thread; the two flags are what the HAL's thread sees.
    struct Token
    {
        std::atomic<bool> alive { true };
        std::atomic<bool> queued { false };
        std::function<void()> onChange;
    };

    constexpr AudioObjectPropertyAddress kSystemAddresses[] = {
        { kAudioHardwarePropertyDevices,             kAudioObjectPropertyScopeGlobal, kMainElement },
        { kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, kMainElement },
    };
    constexpr AudioObjectPropertyAddress kDeviceAddresses[] = {
        { kAudioDevicePropertyDataSource,      kAudioObjectPropertyScopeOutput, kMainElement },
        { kAudioDevicePropertyJackIsConnected, kAudioObjectPropertyScopeOutput, kMainElement },
    };
}

struct OutputRouteWatcher::Impl
{
    explicit Impl (std::function<void()> onChange)
        : token (std::make_shared<Token>())
    {
        token->onChange = std::move (onChange);
        queue = dispatch_queue_create ("studio.mosh.output-route", DISPATCH_QUEUE_SERIAL);

        // The block owns a reference to the token, and the HAL owns the block for as long
        // as a call can still be made, so the token outlives every notification.
        const auto shared = token;
        block = Block_copy (^(UInt32, const AudioObjectPropertyAddress*) {
            if (! shared->alive.load())
                return;
            if (shared->queued.exchange (true))
                return;   // one is already on its way to the message thread
            juce::MessageManager::callAsync ([shared]
            {
                shared->queued.store (false);
                if (shared->alive.load() && shared->onChange)
                    shared->onChange();
            });
        });

        for (const auto& address : kSystemAddresses)
            AudioObjectAddPropertyListenerBlock (kAudioObjectSystemObject, &address, queue, block);
    }

    ~Impl()
    {
        token->alive.store (false);
        for (const auto& address : kSystemAddresses)
            AudioObjectRemovePropertyListenerBlock (kAudioObjectSystemObject, &address, queue, block);
        watchDevice (0);
        token->onChange = nullptr;
        Block_release (block);
        dispatch_release (queue);
    }

    void watchDevice (AudioDeviceID next)
    {
        if (next == device)
            return;
        // Removing from a device that has gone fails, harmlessly: its listeners went with it.
        if (device != 0)
            for (const auto& address : kDeviceAddresses)
                AudioObjectRemovePropertyListenerBlock (device, &address, queue, block);
        device = next;
        if (device != 0)
            for (const auto& address : kDeviceAddresses)
                if (AudioObjectHasProperty (device, &address))
                    AudioObjectAddPropertyListenerBlock (device, &address, queue, block);
    }

    std::shared_ptr<Token> token;
    dispatch_queue_t queue = nullptr;
    AudioObjectPropertyListenerBlock block = nullptr;
    AudioDeviceID device = 0;
    juce::String name;
};

OutputRouteWatcher::OutputRouteWatcher (std::function<void()> onChange)
    : impl (std::make_unique<Impl> (std::move (onChange)))
{
}

OutputRouteWatcher::~OutputRouteWatcher() = default;

void OutputRouteWatcher::setOutputName (const juce::String& listedOutputName)
{
    impl->name = listedOutputName;
    impl->watchDevice (findOutputByListedName (listedOutputName));
}

OutputRouteFacts OutputRouteWatcher::facts() const
{
    OutputRouteFacts facts;
    facts.name = impl->name;
    // Resolved again, not taken from the listener's id: a device that was pulled keeps
    // answering some property reads for a moment, and a re-plugged one has a new id.
    const auto device = findOutputByListedName (impl->name);
    if (device == 0)
        return facts;

    facts.found = true;
    UInt32 value = 0;
    if (readUInt32 (device, kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal, value))
        facts.transportType = value;
    if (readUInt32 (device, kAudioDevicePropertyDataSource, kAudioObjectPropertyScopeOutput, value))
    {
        facts.hasDataSource = true;
        facts.dataSource = value;
    }
    if (readUInt32 (device, kAudioDevicePropertyJackIsConnected, kAudioObjectPropertyScopeOutput, value))
    {
        facts.hasJack = true;
        facts.jackConnected = value != 0;
    }
    return facts;
}

bool OutputRouteWatcher::supported() noexcept { return true; }
} // namespace mosh::audio

#else // ! JUCE_MAC

namespace mosh::audio
{
struct OutputRouteWatcher::Impl
{
    juce::String name;
};

OutputRouteWatcher::OutputRouteWatcher (std::function<void()>)
    : impl (std::make_unique<Impl>())
{
}

OutputRouteWatcher::~OutputRouteWatcher() = default;

void OutputRouteWatcher::setOutputName (const juce::String& listedOutputName) { impl->name = listedOutputName; }

OutputRouteFacts OutputRouteWatcher::facts() const
{
    OutputRouteFacts facts;
    facts.name = impl->name;
    return facts;
}

bool OutputRouteWatcher::supported() noexcept { return false; }
} // namespace mosh::audio

#endif
