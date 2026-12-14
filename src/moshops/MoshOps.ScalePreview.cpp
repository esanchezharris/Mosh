// "Hear the scale" — preview_scale {action:"start"|"stop", tonic, mode, clipId?, bpm?,
// beatsPerNote?}. The Beat step's "Hear the scale" button plays the chosen key's scale once,
// tonic up to its octave, one note per beat, over the beat and in time with it, so a singer
// can check the key by ear before (or after) accepting it.
//
// WHY THIS IS NOT A MUTATION. Like audition_file and audition_note it calls none of beginTxn,
// logLine or emitSnapshotInvalidated: it is sound, not an edit, and nothing in the Edit
// changes. It is registered in txnsafe::readOnlyDuringTransaction() and is Unguarded for
// multiplayer for the same reason.
//
// HOW IT STAYS IN TIME. The notes are not put into the Edit. A small device callback beside
// the Edit's (added after Tracktion's, so JUCE calls it second in every device cycle) renders
// them. When it runs, Tracktion has just rendered the same output block and advanced its
// global stream time to the block's end; edit time = stream time + an offset that holds while
// the transport plays without jumping. Each note is then delayed by the playback context's
// latency (plugin delay compensation), the delay the Edit's own output has, so the scale lands
// on the beat as it is HEARD. The notes, the bar grid and the synth are engine-free in
// src/audio/ScalePreview.h (tests/test_scale_preview.cpp).
//
// THE GRID. A beat that is not warped (autoTempo off, the import default) keeps its own time:
// its bars run from the clip's start at `bpm` (the tempo the form shows, default the Edit's
// tempo there). Anything else follows the Edit's tempo sequence. The scale starts on the first
// bar line at least 120 ms ahead, so the first note is never clipped.
//
// FROM STOPPED. The UI presses play (set_transport: play, then seek to the clip start) and then
// sends this. Tracktion applies a posted play and seek at the next audio block, so until then
// the context still has the old position and an offset that is about to move. The grid is laid
// from the posted seek, and the offset is latched by the 30 Hz timer once neither is pending
// (sp::canLatch); latching early read as a jump a block later and silently stopped the scale.
//
// HOW IT ENDS. The 30 Hz timer clears it when the transport stops, jumps (the offset moved),
// the project is replaced, or the last note has finished. A new start replaces the schedule.
// Headless (--selftest, no device) or with the transport stopped it plays nothing and says
// so (audible:false + reason) but still answers with the schedule it would have played.

#include "MoshOps.h"
#include "MoshOpsInternal.h"
#include "audio/ScalePreview.h"

#include <atomic>
#include <optional>
#include <cmath>

namespace mosh
{
using namespace juce;
namespace sp = scalepreview;

struct MoshOps::ScalePreviewPlayer final : public juce::AudioIODeviceCallback
{
    explicit ScalePreviewPlayer (te::DeviceManager& d) : dm (d) {}

    // ── message thread ──
    void set (std::vector<sp::Note> unlooped, double offset, int latency)
    {
        const juce::SpinLock::ScopedLockType sl (lock);
        notes = std::move (unlooped);
        offsetSeconds = offset;
        latencySamples = latency;
    }
    void setLatency (int latency)
    {
        const juce::SpinLock::ScopedLockType sl (lock);
        latencySamples = latency;
    }
    void clear()
    {
        std::vector<sp::Note> gone;
        {
            const juce::SpinLock::ScopedLockType sl (lock);
            gone.swap (notes);   // freed outside the lock
        }
    }

    // ── audio thread ──
    void audioDeviceIOCallbackWithContext (const float* const*, int, float* const* out, int numOut, int numFrames,
                                           const juce::AudioIODeviceCallbackContext&) override
    {
        for (int c = 0; c < numOut; ++c)
            if (out[c] != nullptr) juce::FloatVectorOperations::clear (out[c], numFrames);
        const double sr = sampleRate.load (std::memory_order_relaxed);
        if (! (sr > 0.0)) return;
        const juce::SpinLock::ScopedTryLockType tl (lock);
        if (! tl.isLocked() || notes.empty()) return;
        // Tracktion's callback ran first in this cycle and left the stream time at the END of
        // the block it just rendered, which is the block we are filling.
        const double blockStart = dm.getCurrentStreamTime() - (double) numFrames / sr + offsetSeconds;
        sp::render (out, numOut, numFrames, blockStart, sr, latencySamples, notes);
    }
    void audioDeviceAboutToStart (juce::AudioIODevice* device) override
    {
        sampleRate.store (device != nullptr ? device->getCurrentSampleRate() : 0.0, std::memory_order_relaxed);
    }
    void audioDeviceStopped() override { sampleRate.store (0.0, std::memory_order_relaxed); }

    te::DeviceManager& dm;
    juce::SpinLock lock;
    std::vector<sp::Note> waiting;    // message thread only: edit time (looped), not yet latched
    std::vector<sp::Note> notes;      // edit time, unlooped
    double offsetSeconds = 0.0;
    int latencySamples = 0;
    std::atomic<double> sampleRate { 0.0 };
};

void MoshOps::ScalePreviewPlayerDeleter::operator() (ScalePreviewPlayer* p) const { delete p; }

namespace
{
    var notesVar (const std::vector<sp::Note>& notes)
    {
        Array<var> out;
        for (const auto& n : notes)
        {
            auto* o = new DynamicObject();
            o->setProperty ("pitch", n.pitch);
            o->setProperty ("time", n.time);
            o->setProperty ("length", n.length);
            out.add (var (o));
        }
        return var (out);
    }
}

juce::var MoshOps::cmdPreviewScale (const juce::var& args)
{
    static const String kCmd = "preview_scale";
    const auto action = args.getProperty ("action", var()).toString();
    if (action == "stop")
    {
        const bool was = scalePreviewActive_;
        stopScalePreview();
        auto* data = new DynamicObject();
        data->setProperty ("stopped", was);
        return okResult (kCmd, var (data));
    }
    if (action != "start") return errResult (kCmd, "action must be \"start\" or \"stop\"");

    const auto tonic = args.getProperty ("tonic", var()).toString();
    const int pc = sp::pitchClassOf (tonic.toStdString());
    if (pc < 0) return errResult (kCmd, "tonic must be one of C, C#, Db, D, D#, Eb, E, F, F#, Gb, G, G#, Ab, A, A#, Bb, B");
    const auto mode = args.getProperty ("mode", var()).toString();
    if (mode != "major" && mode != "minor") return errResult (kCmd, "mode must be \"major\" or \"minor\"");
    const bool minor = mode == "minor";

    double bpmArg = 0.0;
    if (args.hasProperty ("bpm"))
    {
        bpmArg = (double) args.getProperty ("bpm", 0.0);
        if (! std::isfinite (bpmArg) || bpmArg < 20.0 || bpmArg > 999.0)
            return errResult (kCmd, "bpm must be a number from 20 to 999");
    }
    int beatsPerNote = 1;
    if (args.hasProperty ("beatsPerNote"))
    {
        beatsPerNote = (int) args.getProperty ("beatsPerNote", 1);
        if (beatsPerNote < 1 || beatsPerNote > 8) return errResult (kCmd, "beatsPerNote must be 1 to 8");
    }
    te::Clip* clip = nullptr;
    if (args.hasProperty ("clipId"))
    {
        const auto clipId = args.getProperty ("clipId", var()).toString();
        clip = findClip (clipId);
        if (clip == nullptr) return errResult (kCmd, "no clip: " + clipId);
    }

    auto& edit = eng.edit();
    auto& transport = edit.getTransport();
    auto* ctx = transport.getCurrentPlaybackContext();
    const bool playing = transport.isPlaying();
    const auto pendingSeek = ctx != nullptr ? ctx->getPendingPositionChange() : std::optional<tracktion::TimePosition> {};
    const double position = sp::basisPosition (pendingSeek.has_value(), pendingSeek ? pendingSeek->inSeconds() : 0.0, playing,
                                               ctx != nullptr, ctx != nullptr ? ctx->getPosition().inSeconds() : 0.0,
                                               transport.getPosition().inSeconds());

    // The grid: an unwarped clip keeps its own bars; anything else is the Edit's.
    std::vector<sp::Note> notes;
    String grid;
    auto* wave = dynamic_cast<te::WaveAudioClip*> (clip);
    if (wave != nullptr && ! wave->getAutoTempo())
    {
        const auto anchor = wave->getPosition().getStart();
        const double bpm = bpmArg > 0.0 ? bpmArg : edit.tempoSequence.getTempoAt (anchor).getBpm();
        const int beatsPerBar = std::max (1, edit.tempoSequence.getTimeSigAt (anchor).numerator.get());
        const double beat = 60.0 / bpm;
        const double start = sp::nextBarStart (position, anchor.inSeconds(), beat * beatsPerBar, sp::kLookaheadSeconds);
        notes = sp::schedule (pc, minor, start, beat, beatsPerNote);
        grid = "clip";
    }
    else
    {
        auto& ts = edit.tempoSequence;
        const auto bb = ts.toBarsAndBeats (tracktion::TimePosition::fromSeconds (position + sp::kLookaheadSeconds));
        tracktion::tempo::BarsAndBeats bar;
        bar.bars = bb.beats.inBeats() > 1.0e-6 ? bb.bars + 1 : bb.bars;
        const double startBeat = ts.toBeats (ts.toTime (bar)).inBeats();
        const auto pitches = sp::scaleNotes (pc, minor);
        for (int i = 0; i < sp::kNotes; ++i)
        {
            const double t0 = ts.toTime (tracktion::BeatPosition::fromBeats (startBeat + (double) (i * beatsPerNote))).inSeconds();
            const double t1 = ts.toTime (tracktion::BeatPosition::fromBeats (startBeat + (double) ((i + 1) * beatsPerNote))).inSeconds();
            notes.push_back ({ pitches[(size_t) i], t0, (t1 - t0) * sp::kNoteFill });
        }
        grid = "edit";
    }

    auto* data = new DynamicObject();
    data->setProperty ("tonic", tonic);
    data->setProperty ("mode", mode);
    data->setProperty ("grid", grid);
    data->setProperty ("startsAt", notes.empty() ? 0.0 : notes.front().time);
    data->setProperty ("endsAt", sp::endOf (notes));
    data->setProperty ("notes", notesVar (notes));
    auto inaudible = [&] (const String& reason)
    {
        stopScalePreview();
        data->setProperty ("audible", false);
        data->setProperty ("reason", reason);
        return okResult (kCmd, var (data));
    };
    if (adm().getCurrentAudioDevice() == nullptr) return inaudible ("no audio device");
    if (! playing || ctx == nullptr) return inaudible ("the transport is stopped; start playback first");

    if (scalePreview_ == nullptr)
        scalePreview_.reset (new ScalePreviewPlayer (eng.engine().getDeviceManager()));
    if (auto* device = adm().getCurrentAudioDevice())
        scalePreview_->sampleRate.store (device->getCurrentSampleRate(), std::memory_order_relaxed);
    if (! scalePreviewWired_) { adm().addAudioCallback (scalePreview_.get()); scalePreviewWired_ = true; }
    scalePreview_->clear();               // a new start replaces whatever was playing
    scalePreview_->waiting = std::move (notes);
    scalePreviewActive_ = true;
    scalePreviewArmed_ = false;
    // Already rolling with nothing posted: latch now. Else the timer latches once the posted
    // play/seek has landed (see FROM STOPPED above).
    if (sp::canLatch (ctx->isPlayPending(), pendingSeek.has_value())) armScalePreview();

    data->setProperty ("audible", true);
    return okResult (kCmd, var (data));
}

void MoshOps::armScalePreview()
{
    auto* ctx = eng.edit().getTransport().getCurrentPlaybackContext();
    if (scalePreview_ == nullptr || ctx == nullptr) return;
    // Edit time (unlooped) = stream time + offset while the transport plays without jumping.
    const double streamNow = eng.engine().getDeviceManager().getCurrentStreamTime();
    const double offset = ctx->globalStreamTimeToEditTimeUnlooped (streamNow).inSeconds() - streamNow;
    const double unloopedShift = ctx->getUnloopedPosition().inSeconds() - ctx->getPosition().inSeconds();
    std::vector<sp::Note> unlooped;
    unlooped.swap (scalePreview_->waiting);
    for (auto& n : unlooped) n.time += unloopedShift;
    scalePreviewEndUnlooped_ = sp::endOf (unlooped);
    scalePreview_->set (std::move (unlooped), offset, ctx->getLatencySamples());
    scalePreviewOffset_ = offset;
    scalePreviewArmed_ = true;
}

void MoshOps::stopScalePreview()
{
    if (scalePreview_ != nullptr) { scalePreview_->clear(); scalePreview_->waiting.clear(); }
    scalePreviewActive_ = false;
    scalePreviewArmed_ = false;
}

void MoshOps::tickScalePreview()
{
    if (! scalePreviewActive_) return;
    auto& transport = eng.edit().getTransport();
    auto* ctx = transport.getCurrentPlaybackContext();
    if (! transport.isPlaying() || ctx == nullptr) { stopScalePreview(); return; }
    if (! scalePreviewArmed_)
    {
        if (sp::canLatch (ctx->isPlayPending(), ctx->getPendingPositionChange().has_value())) armScalePreview();
        return;
    }
    const double streamNow = eng.engine().getDeviceManager().getCurrentStreamTime();
    const double offset = ctx->globalStreamTimeToEditTimeUnlooped (streamNow).inSeconds() - streamNow;
    // A locate moves the offset; ordinary playback holds it to within a sample or two.
    if (std::abs (offset - scalePreviewOffset_) > 0.002) { stopScalePreview(); return; }
    if (ctx->getUnloopedPosition().inSeconds() > scalePreviewEndUnlooped_ + 0.25) { stopScalePreview(); return; }
    scalePreview_->setLatency (ctx->getLatencySamples());
}

void MoshOps::unwireScalePreview()
{
    if (scalePreviewWired_ && scalePreview_ != nullptr) adm().removeAudioCallback (scalePreview_.get());
    scalePreviewWired_ = false;
    stopScalePreview();
}

} // namespace mosh
