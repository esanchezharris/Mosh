#pragma once

// The shared-memory protocol between Mosh and one plug-in helper process
// (docs/PLUGIN-SANDBOX-DESIGN-2026-12-13.md §4-§5). One segment per helper, created by
// Mosh with shm_open, mapped by both. Every field the two sides race on is a 32-bit (or
// 64-bit) lock-free std::atomic, which is address-free and so works across processes; the
// waits use os_sync_wait_on_address(..., SHARED), the futex of macOS 14.4 and later.
//
// Who writes what:
//   host   hostSeq, the block header and audio, hostParam*, the posted-op mailbox, the
//          control request (ctrlOp + args, then ctrlSeq), wakeSeq
//   helper helperSeq, status/info, helperParam*, latency, the control reply, ctrlDone
//
// Nothing here allocates, locks, or calls the message thread, so the audio-thread half
// (SandboxLink::processBlock) is real-time safe.

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstring>

#if defined (__APPLE__)
 #include <Availability.h>
 #include <AvailabilityMacros.h>
#endif

namespace mosh::sandbox
{
constexpr uint32_t kMagic   = 0x4D534258u;   // "MSBX"
constexpr uint32_t kVersion = 1;

constexpr int    kMaxChannels = 16;
constexpr int    kMaxBlock    = 4096;            // the host splits a longer block
constexpr int    kMaxParams   = 8192;
constexpr size_t kBlobMax     = 16u << 20;       // state chunks, the info document
constexpr int    kTextMax     = 1024;            // one control-call string

enum Status : uint32_t
{
    statusStarting = 0,
    statusReady    = 1,
    statusFailed   = 2,   // could not load; `error` says why
};

// Control calls: one at a time per helper (the host serialises them). The host fills the
// arguments, bumps ctrlSeq, and waits (bounded) for ctrlDone == ctrlSeq.
enum Op : uint32_t
{
    opNone = 0,
    opGetState,          // -> blob
    opSetState,          // blob -> ; then every parameter value is republished
    opApplyParams,       // apply the host parameter table now (no block needed)
    opGetText,           // ctrlIndex, ctrlValue -> ctrlText
    opGetValueForText,   // ctrlIndex, ctrlText  -> ctrlValue
    opCheckLayout,       // blob = layout document -> ctrlResult 1 if supported
    opApplyLayout,       // blob = layout document -> ctrlResult 1 if applied
    opSetProgram,        // ctrlIndex -> ; then parameters republished
    opRepublish,         // republish every parameter value (and latency)
};

// The playhead, copied into each block (design §10 item 5): plug-ins with tempo-synced
// delays or meters read it.
struct PlayHeadData
{
    uint32_t flags;           // PlayHeadFlag bits
    int32_t  timeSigNum, timeSigDen;
    int64_t  timeInSamples;
    double   timeInSeconds, bpm, ppqPosition, ppqLastBar, loopStartPpq, loopEndPpq;
};
enum PlayHeadFlag : uint32_t
{
    phValid      = 1u << 0,
    phPlaying    = 1u << 1,
    phRecording  = 1u << 2,
    phLooping    = 1u << 3,
    phHasSamples = 1u << 4,
    phHasSeconds = 1u << 5,
    phHasBpm     = 1u << 6,
    phHasTimeSig = 1u << 7,
    phHasPpq     = 1u << 8,
    phHasLastBar = 1u << 9,
    phHasLoop    = 1u << 10,
};

enum BlockFlag : uint32_t
{
    blockBypassed = 1u << 0,   // processBlockBypassed (the plug-in's own bypass)
};

struct Shared
{
    // ── identity and start-up ────────────────────────────────────────────────
    uint32_t magic = kMagic;
    uint32_t version = kVersion;
    alignas (64) std::atomic<uint32_t> status { statusStarting };
    int32_t  hostPid = 0;
    double   sampleRate = 44100.0;
    int32_t  maxBlock = 512;
    char     descriptionXml[8192] {};   // the PluginDescription to load (createXml)
    char     error[1024] {};

    // ── audio (host -> helper -> host, in place) ─────────────────────────────
    alignas (64) std::atomic<uint32_t> hostSeq { 0 };     // host bumps: "process this block"
    alignas (64) std::atomic<uint32_t> helperSeq { 0 };   // helper stores hostSeq when done
    alignas (64) int32_t numSamples = 0;
    int32_t  numChannels = 0;
    uint32_t blockFlags = 0;
    int32_t  blockProcessed = 0;   // helper: 1 if the plug-in ran on this block (0: handed back as it came)
    PlayHeadData playHead {};
    float audio[kMaxChannels * kMaxBlock] {};

    // ── posted operations (never waited for; the helper applies them in order) ──
    alignas (64) std::atomic<uint32_t> wakeSeq { 0 };      // bumped after any post or control request
    std::atomic<uint32_t> prepareSeq { 0 };
    std::atomic<uint32_t> preparedAck { 0 };   // helper: the prepareSeq it has applied
    double   prepareRate = 0;
    int32_t  prepareBlock = 0;
    std::atomic<uint32_t> resetSeq { 0 };
    std::atomic<uint32_t> releaseSeq { 0 };
    std::atomic<uint32_t> nonRealtimeSeq { 0 };
    std::atomic<uint32_t> nonRealtime { 0 };
    std::atomic<uint32_t> quitSeq { 0 };
    std::atomic<uint32_t> testReadGapMs { 0 };   // TEST-ONLY: pause between reading the two posts below

    // ── parameters ───────────────────────────────────────────────────────────
    // Host -> helper: the latest value wins (set_plugin_param, automation, undo). The
    // host writes the bits, then the dirty flag, then bumps hostParamSeq; the helper
    // applies at the top of each block, and on its control thread when no blocks flow.
    alignas (64) std::atomic<uint32_t> hostParamSeq { 0 };
    std::atomic<uint32_t> hostParamBits[kMaxParams] {};
    std::atomic<uint8_t>  hostParamDirty[kMaxParams] {};
    // Helper -> host: a change the plug-in made itself (a program, a state load, its own
    // logic). The host drains these on its message thread and never echoes them back.
    alignas (64) std::atomic<uint32_t> helperParamSeq { 0 };
    std::atomic<uint32_t> helperParamBits[kMaxParams] {};
    std::atomic<uint8_t>  helperParamDirty[kMaxParams] {};
    std::atomic<int32_t>  latencySamples { 0 };
    std::atomic<uint32_t> processorChangedSeq { 0 };     // the plug-in's audioProcessorChanged

    // ── control calls ────────────────────────────────────────────────────────
    alignas (64) std::atomic<uint32_t> ctrlSeq { 0 };
    alignas (64) std::atomic<uint32_t> ctrlDone { 0 };
    uint32_t ctrlOp = opNone;
    int32_t  ctrlIndex = 0;
    float    ctrlValue = 0;
    int32_t  ctrlResult = 0;
    char     ctrlText[kTextMax] {};
    uint32_t blobSize = 0;
    uint8_t  blob[kBlobMax];   // state, or the info document after start-up
};

// ── float <-> bits for the parameter tables ─────────────────────────────────
inline uint32_t floatBits (float f) noexcept { uint32_t u; std::memcpy (&u, &f, sizeof u); return u; }
inline float bitsFloat (uint32_t u) noexcept { float f; std::memcpy (&f, &u, sizeof f); return f; }

// ── time ─────────────────────────────────────────────────────────────────────
uint64_t nowNs() noexcept;   // CLOCK_UPTIME_RAW

/** True when this macOS has the shared futex the protocol needs (14.4 and later).
    Always false off Apple platforms, where the sandbox is not built. */
bool platformSupported() noexcept;

/** Wakes one waiter on `a` (in any process). */
void wake (std::atomic<uint32_t>& a) noexcept;

/** Waits until `a` no longer holds `old`. deadlineNs (CLOCK_UPTIME_RAW) of 0 waits for
    ever. Returns whether it changed. Real-time safe: two syscalls at most per wake-up. */
bool waitChange (std::atomic<uint32_t>& a, uint32_t old, uint64_t deadlineNs) noexcept;

/** Creates (host) or opens (helper) a segment. nullptr on failure. */
Shared* mapShared (const char* name, bool create) noexcept;
void unmapShared (Shared*) noexcept;
} // namespace mosh::sandbox
