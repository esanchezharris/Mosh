// The "rec_wave" rail: the waveform of a take WHILE it is being recorded.
//
// The owner, 2026-11: "we should be able to see/preview the waveform of our audio as we're
// recording, right now I see nothing at all to let me know I'm recording."
//
// WHERE THE DATA COMES FROM. Tracktion already builds a live thumbnail of every recording
// file: WaveInputDevice creates a RecordingThumbnailManager::Thumbnail when the take starts
// (UIBehaviour::shouldGenerateLiveWaveformsWhenRecording, true by default, and Mosh uses the
// stock UIBehaviour) and its own recording thread -- not the audio callback -- feeds it
// block by block. So there is NO new audio-thread code here: this file only READS that
// thumbnail, on the message thread, from the 30 Hz timer.
//
// WHAT IS SENT. Fixed 40 ms bins of (min, max), each exactly once and in order, per
// recording lane:
//
//   { takes: [{ trackId, key, file, startSec, punchInSec, secPerBin, from, bins: [[min,max],...] }],
//     ended?: true }
//
// `key` changes whenever a lane starts a new take, which is how the UI tells Keep / Again
// (finalize and restart inside ONE command, so the timer never sees the transport stopped
// and there is no `ended`) from one continuing take. `file` is the recording file's full
// path: the landed clip's `sourceFile` is that same path, so the UI hands the live picture
// to the clip by file, wherever the clip landed (Keep moves it to the Lead). `startSec` is
// the edit time of bin 0; Tracktion starts the file at the punch-in, so the count-in is
// not in it. `ended` is sent once when the transport leaves record.
//
// VOLATILE, like "levels" and "tuner": never in the snapshot, never in the JSONL log, and
// not a command. Silent while nothing records -- and in particular it never ASKS for a
// thumbnail then, because RecordingThumbnailManager::getThumbnailFor creates one on a miss.
#include "MoshOps.h"
#include "MoshOpsInternal.h"
#include "RecWave.h"

namespace mosh
{
using namespace juce;

juce::var MoshOps::recWaveFrame()
{
    auto& transport = eng.edit().getTransport();
    if (! transport.isRecording())
    {
        if (! recWaveRolling_)
            return {};                       // the common case: nothing records, say nothing
        recWaveRolling_ = false;
        recWaveCursors_.clear();
        auto* payload = new DynamicObject();
        payload->setProperty ("takes", Array<var>());
        payload->setProperty ("ended", true);
        return var (payload);
    }
    recWaveRolling_ = true;

    const double punchInSec = transport.getTimeWhenStarted().inSeconds();
    Array<var> takes;
    std::set<String> recordingNow;
    for (auto* instance : eng.edit().getAllInputDevices())
    {
        if (instance == nullptr
            || instance->getInputDevice().getDeviceType() != te::InputDevice::waveDevice)
            continue;
        for (auto target : instance->getTargets())
        {
            // Only a lane with a take in flight: the thumbnail is then the one the input
            // device made for it. Asking for any other file would CREATE a thumbnail.
            if (! instance->isRecording (target))
                continue;
            const auto file = instance->getRecordingFile (target);
            if (file == File())
                continue;
            auto thumbnail = eng.engine().getRecordingThumbnailManager().getThumbnailFor (file);
            if (thumbnail == nullptr || thumbnail->thumb == nullptr)
                continue;
            auto& thumb = *thumbnail->thumb;

            const auto trackId = target.toString();
            recordingNow.insert (trackId);
            auto& cursor = recWaveCursors_[trackId];
            const double recordedSec = thumb.getTotalLength();
            recording::followRecWaveTake (cursor, file.getFullPathName().toStdString(), recordedSec, recWaveNextKey_);
            const auto step = recording::stepRecWave (cursor, recordedSec);
            if (! step.send)
                continue;

            const int channels = jmax (1, thumb.getNumChannels());
            Array<var> bins;
            bins.ensureStorageAllocated (step.count);
            for (int i = 0; i < step.count; ++i)
            {
                const double t0 = (step.from + i) * recording::kRecWaveSecPerBin;
                float lo = 0.0f, hi = 0.0f;
                for (int ch = 0; ch < channels; ++ch)
                {
                    float mn = 0.0f, mx = 0.0f;
                    thumb.getApproximateMinMax (t0, t0 + recording::kRecWaveSecPerBin, ch, mn, mx);
                    lo = jmin (lo, mn);
                    hi = jmax (hi, mx);
                }
                Array<var> bin;
                bin.add ((double) lo);
                bin.add ((double) hi);
                bins.add (var (bin));
            }

            auto* take = new DynamicObject();
            take->setProperty ("trackId", trackId);
            take->setProperty ("key", String (cursor.key));
            take->setProperty ("file", file.getFullPathName());
            take->setProperty ("startSec", thumbnail->punchInTime.inSeconds());
            take->setProperty ("punchInSec", punchInSec);
            take->setProperty ("secPerBin", recording::kRecWaveSecPerBin);
            take->setProperty ("from", step.from);
            take->setProperty ("bins", bins);
            takes.add (var (take));
        }
    }

    // A lane that stopped recording while the transport rolls on (its input went away)
    // gives up its cursor, so a later take there starts from bin 0 under a new key.
    for (auto it = recWaveCursors_.begin(); it != recWaveCursors_.end();)
        it = recordingNow.count (it->first) == 0 ? recWaveCursors_.erase (it) : std::next (it);

    if (takes.isEmpty())
        return {};
    auto* payload = new DynamicObject();
    payload->setProperty ("takes", takes);
    return var (payload);
}
} // namespace mosh
