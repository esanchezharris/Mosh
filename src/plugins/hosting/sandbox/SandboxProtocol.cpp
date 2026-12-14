#include "SandboxProtocol.h"

#if defined (__APPLE__)
 #include <os/os_sync_wait_on_address.h>
 #include <os/clock.h>
 #include <mach/mach_time.h>
 #include <fcntl.h>
 #include <sys/mman.h>
 #include <unistd.h>
 #include <cerrno>
 #include <ctime>
 #include <new>
#endif

namespace mosh::sandbox
{
#if defined (__APPLE__)
namespace
{
mach_timebase_info_data_t timebase() noexcept
{
    static const mach_timebase_info_data_t tb = [] { mach_timebase_info_data_t t {}; mach_timebase_info (&t); return t; }();
    return tb;
}
uint64_t nsToAbs (uint64_t ns) noexcept
{
    const auto tb = timebase();
    return (uint64_t) ((__uint128_t) ns * tb.denom / tb.numer);
}
} // namespace

uint64_t nowNs() noexcept { return clock_gettime_nsec_np (CLOCK_UPTIME_RAW); }

bool platformSupported() noexcept
{
    if (__builtin_available (macOS 14.4, *))
        return true;
    return false;
}

void wake (std::atomic<uint32_t>& a) noexcept
{
    if (__builtin_available (macOS 14.4, *))
        os_sync_wake_by_address_any (&a, sizeof (uint32_t), OS_SYNC_WAKE_BY_ADDRESS_SHARED);
}

bool waitChange (std::atomic<uint32_t>& a, uint32_t old, uint64_t deadlineNs) noexcept
{
    if (__builtin_available (macOS 14.4, *))
    {
        while (a.load (std::memory_order_acquire) == old)
        {
            int r;
            if (deadlineNs == 0)
                r = os_sync_wait_on_address (&a, old, sizeof (uint32_t), OS_SYNC_WAIT_ON_ADDRESS_SHARED);
            else
            {
                const auto now = nowNs();
                if (now >= deadlineNs)
                    return a.load (std::memory_order_acquire) != old;
                // CLOCK_UPTIME_RAW and mach_absolute_time count the same thing.
                r = os_sync_wait_on_address_with_deadline (&a, old, sizeof (uint32_t),
                                                           OS_SYNC_WAIT_ON_ADDRESS_SHARED,
                                                           OS_CLOCK_MACH_ABSOLUTE_TIME, nsToAbs (deadlineNs));
            }
            if (r < 0 && errno == ETIMEDOUT)
                return a.load (std::memory_order_acquire) != old;
        }
        return true;
    }
    return false;
}

Shared* mapShared (const char* name, bool create) noexcept
{
    const int fd = shm_open (name, create ? (O_CREAT | O_EXCL | O_RDWR) : O_RDWR, 0600);
    if (fd < 0)
        return nullptr;
    if (create && ftruncate (fd, (off_t) sizeof (Shared)) != 0)
    {
        close (fd);
        shm_unlink (name);
        return nullptr;
    }
    void* mem = mmap (nullptr, sizeof (Shared), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close (fd);
    if (mem == MAP_FAILED)
    {
        if (create) shm_unlink (name);
        return nullptr;
    }
    if (create)
        return new (mem) Shared();
    auto* sh = static_cast<Shared*> (mem);
    if (sh->magic != kMagic || sh->version != kVersion)
    {
        munmap (mem, sizeof (Shared));
        return nullptr;
    }
    return sh;
}

void unmapShared (Shared* sh) noexcept
{
    if (sh != nullptr)
        munmap (sh, sizeof (Shared));
}
#else
uint64_t nowNs() noexcept { return 0; }
bool platformSupported() noexcept { return false; }
void wake (std::atomic<uint32_t>&) noexcept {}
bool waitChange (std::atomic<uint32_t>&, uint32_t, uint64_t) noexcept { return false; }
Shared* mapShared (const char*, bool) noexcept { return nullptr; }
void unmapShared (Shared*) noexcept {}
#endif
} // namespace mosh::sandbox
