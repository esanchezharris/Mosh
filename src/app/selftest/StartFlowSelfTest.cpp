// The V3 Start page's recipe, engine-linked (docs/LAUNCH-PAGE-BRIEF-2026-10-30.md §6).
// Every step goes through MoshOps::execute with the JSON the UI sends, in the order the
// UI sends it, so a regression here is a regression a first-time singer would hit:
//
//   START-FLOW      template -> beat on Beat -> BPM -> tempo + loop -> loop_setup (the
//                   phone remote) -> Takes mirrors the Lead's Tuned Lead -> Clean Lead on
//                   both lanes -> Clean->Tuned as ONE undo step ->
//                   import_clip refuses a trackId that does not resolve.
//   START-RELAUNCH  Tuned Lead survives a save and a cold load exactly once per lane.
//   START-PHONE     the phone remote's commands work on the template's Lead vocal from the
//                   plain workspace: no Booth, never Ad-libs or the Beat.
//   BEAT-KEY        detect_clip_analysis hears a beat's tempo and key and changes nothing;
//                   taking the suggestion (tempo + the tuner's key in one batch, then
//                   set_key) is one undo step, the project key stays, and the beat is
//                   neither stretched nor moved by the new tempo.
//
// Arming is hardware-gated (TPL-001 in SelfTest.cpp): headless the arm is issued but
// never takes, so arming is asserted only under eng.hasAudio(). None of this is a
// listening test.
#include "StartFlowSelfTest.h"
#include "engine/MoshEngine.h"
#include "moshops/MoshOps.h"
#include "moshops/TrackPresetEngine.h"
#include "plugins/moshfx/MoshFxPlugins.h"

#include <chrono>
#include <iostream>
#include <thread>

namespace mosh
{
namespace
{
using juce::String;
using juce::var;

var object (std::initializer_list<std::pair<const char*, var>> fields)
{
    auto* value = new juce::DynamicObject();
    for (const auto& [name, field] : fields)
        value->setProperty (name, field);
    return var (value);
}

var command (MoshOps& ops, const String& name, var args = {})
{
    auto* value = new juce::DynamicObject();
    value->setProperty ("command", name);
    value->setProperty ("args", args.isVoid() ? var (new juce::DynamicObject()) : args);
    return ops.execute (var (value));
}

bool ok (const var& result)        { return (bool) result.getProperty ("ok", false); }
var dataOf (const var& result)     { return result.getProperty ("data", var()); }
String errorOf (const var& result) { return result.getProperty ("error", var()).toString(); }
String why (const var& result)     { return ok (result) ? String() : " -- " + errorOf (result); }

const String kCleanId ("mosh.clean-lead");
const String kTunedId ("mosh.tuned-lead");

// A minor, as the Start page's key picker writes it: AutoTune Key "A" is index 9 of 12,
// Scale "Minor" is index 2 of 3 (vocalSetup.ts AUTOTUNE_KEY_LABELS / AUTOTUNE_SCALE_LABELS),
// sent normalised exactly as vocalSetup.ts's norm() does.
constexpr int kKeyIndex = 9, kKeyCount = 12;
constexpr int kScaleIndex = 2, kScaleCount = 3;

var trackVar (MoshOps& ops, const String& id)
{
    const auto tracks = ops.snapshot().getProperty ("tracks", var());
    if (auto* arr = tracks.getArray())
        for (auto& t : *arr)
            if (t.getProperty ("id", var()).toString() == id)
                return t;
    return {};
}

String trackIdNamed (MoshOps& ops, const String& name)
{
    const auto tracks = ops.snapshot().getProperty ("tracks", var());
    if (auto* arr = tracks.getArray())
        for (auto& t : *arr)
            if (t.getProperty ("name", var()).toString() == name)
                return t.getProperty ("id", var()).toString();
    return {};
}

int clipCount (MoshOps& ops, const String& trackId)
{
    return trackVar (ops, trackId).getProperty ("clips", var()).size();
}

/** The rack plugins (snapshot `plugins`) on a lane tagged with `presetId`. */
int presetStages (MoshOps& ops, const String& trackId, const String& presetId)
{
    int n = 0;
    const auto plugins = trackVar (ops, trackId).getProperty ("plugins", var());
    if (auto* arr = plugins.getArray())
        for (auto& p : *arr)
            if (p.getProperty ("preset", var()).getProperty ("id", var()).toString() == presetId)
                ++n;
    return n;
}

int rackPlugins (MoshOps& ops, const String& trackId)
{
    return trackVar (ops, trackId).getProperty ("plugins", var()).size();
}

int pluginsOfType (MoshOps& ops, const String& trackId, const String& type)
{
    int n = 0;
    const auto plugins = trackVar (ops, trackId).getProperty ("plugins", var());
    if (auto* arr = plugins.getArray())
        for (auto& p : *arr)
            if (p.getProperty ("type", var()).toString() == type)
                ++n;
    return n;
}

/** vocalSetup.ts vocalPresetStageIndices: every bundled-vocal-preset stage, highest first. */
std::vector<int> vocalPresetStageIndices (MoshOps& ops, const String& trackId)
{
    std::vector<int> indices;
    const auto plugins = trackVar (ops, trackId).getProperty ("plugins", var());
    if (auto* arr = plugins.getArray())
        for (auto& p : *arr)
        {
            const auto id = p.getProperty ("preset", var()).getProperty ("id", var()).toString();
            if (id == kCleanId || id == kTunedId)
                indices.push_back ((int) p.getProperty ("index", -1));
        }
    std::sort (indices.begin(), indices.end(), std::greater<int>());
    return indices;
}

/** The live Mosh AutoTune objects on a lane (not the snapshot: the real plugin). */
std::vector<MoshAutoTunePlugin*> liveAutoTunes (te::Edit& edit, const String& trackId)
{
    std::vector<MoshAutoTunePlugin*> found;
    if (auto* track = te::findAudioTrackForID (edit, te::EditItemID::fromString (trackId)))
        for (auto* p : track->pluginList.getPlugins())
            if (auto* tuner = dynamic_cast<MoshAutoTunePlugin*> (p))
                found.push_back (tuner);
    return found;
}

/** <PLUGIN type="moshAutoTune"> children in a lane's state, whether or not Tracktion built
    a plugin for them: an unknown type is dropped with a log line and its node left behind,
    so "one node, zero plugins" is exactly the relaunch bug PR #794 fixed. */
int autoTuneNodes (te::Edit& edit, const String& trackId)
{
    int n = 0;
    if (auto* track = te::findAudioTrackForID (edit, te::EditItemID::fromString (trackId)))
        for (int i = 0; i < track->state.getNumChildren(); ++i)
        {
            auto child = track->state.getChild (i);
            if (child.hasType (te::IDs::PLUGIN)
                && child.getProperty (te::IDs::type).toString() == String (MoshAutoTunePlugin::xmlTypeName))
                ++n;
        }
    return n;
}

/** An accented 4/4 click: 8 bars at `bpm`, exactly 32 beats long, written under `dir`. */
juce::File writeClickBeat (const juce::File& dir, double bpm)
{
    constexpr double sr = 44100.0;
    const int beats = 32;
    const auto n = (int) std::llround (sr * beats * 60.0 / bpm);
    juce::AudioBuffer<float> buf (2, n);
    buf.clear();
    const int clickLen = (int) (sr * 0.012);
    for (int beat = 0; beat < beats; ++beat)
    {
        const auto s0 = (int) std::llround (beat * 60.0 / bpm * sr);
        const float gain = beat % 4 == 0 ? 0.9f : 0.5f;
        for (int i = 0; i < clickLen && s0 + i < n; ++i)
        {
            const float env = 1.0f - (float) i / (float) clickLen;
            const float v = gain * env * std::sin ((float) i * (beat % 4 == 0 ? 0.6f : 0.9f));
            buf.setSample (0, s0 + i, v);
            buf.setSample (1, s0 + i, v);
        }
    }
    dir.createDirectory();
    // No tempo in the name: insertWaveClip reads a BPM out of a file name and would warp it.
    auto file = dir.getChildFile ("start-flow-beat.wav");
    file.deleteFile();
    juce::WavAudioFormat format;
    auto stream = file.createOutputStream();
    if (stream == nullptr) return {};
    std::unique_ptr<juce::AudioFormatWriter> writer (format.createWriterFor (stream.get(), sr, 2u, 16, {}, 0));
    if (writer == nullptr) return {};
    stream.release();   // the writer owns it now
    const bool written = writer->writeFromAudioSampleBuffer (buf, 0, n);
    writer.reset();     // flush and close before anyone reads it
    return written ? file : juce::File();
}

/** A beat for BEAT-KEY: the 8-bar click of writeClickBeat at `bpm`, optionally over an
    F minor chord bed (i-iv-v-i, a chord every two beats, F in the bass). The file carries
    an ACID chunk that says it is `acidBeats` beats long, which is a different tempo from
    the one it is played at; a clip that believed it would be stretched on import. */
juce::File writeKeyBeat (const juce::File& dir, const String& fileName, double bpm, bool withBed, int acidBeats)
{
    constexpr double sr = 44100.0;
    const int beats = 32;
    const auto n = (int) std::llround (sr * beats * 60.0 / bpm);
    std::vector<float> y ((size_t) n, 0.0f);
    const int clickLen = (int) (sr * 0.012);
    for (int beat = 0; beat < beats; ++beat)
    {
        const auto s0 = (int) std::llround (beat * 60.0 / bpm * sr);
        const float gain = beat % 4 == 0 ? 0.6f : 0.35f;
        for (int i = 0; i < clickLen && s0 + i < n; ++i)
            y[(size_t) (s0 + i)] += gain * (1.0f - (float) i / (float) clickLen) * std::sin ((float) i * (beat % 4 == 0 ? 0.6f : 0.9f));
    }
    if (withBed)
    {
        auto tone = [&] (double midi, int from, int to, double gain)
        {
            const double hz = 440.0 * std::pow (2.0, (midi - 69.0) / 12.0);
            const double attack = 0.01 * sr, release = 0.04 * sr;
            for (int i = from; i < to && i < n; ++i)
            {
                const double t = (double) (i - from) / sr;
                double v = 0.0;
                for (int h = 1; h <= 6; ++h) v += std::sin (2.0 * juce::MathConstants<double>::pi * hz * h * t) / (double) h;
                const double env = std::min ({ 1.0, (double) (i - from) / attack, (double) (to - i) / release });
                y[(size_t) i] += (float) (gain * env * v);
            }
        };
        const int roots[4] = { 0, 5, 7, 0 };
        for (int chord = 0; chord * 2 < beats; ++chord)
        {
            const auto from = (int) std::llround (chord * 2 * 60.0 / bpm * sr);
            const auto to   = (int) std::llround ((chord + 1) * 2 * 60.0 / bpm * sr);
            const int root = 65 + roots[chord % 4];   // F4
            tone (root, from, to, 0.08);
            tone (root + 3, from, to, 0.08);
            tone (root + 7, from, to, 0.08);
            tone (41, from, to, 0.16);                // F2
        }
    }
    juce::AudioBuffer<float> buf (2, n);
    buf.copyFrom (0, 0, y.data(), n);
    buf.copyFrom (1, 0, y.data(), n);

    juce::StringPairArray acid;
    acid.set (juce::WavAudioFormat::acidOneShot, "0");
    acid.set (juce::WavAudioFormat::acidizerFlag, "1");
    acid.set (juce::WavAudioFormat::acidBeats, String (acidBeats));
    acid.set (juce::WavAudioFormat::acidNumerator, "4");
    acid.set (juce::WavAudioFormat::acidDenominator, "4");
    acid.set (juce::WavAudioFormat::acidTempo, String (acidBeats * 60.0 / ((double) n / sr), 3));

    dir.createDirectory();
    auto file = dir.getChildFile (fileName);   // no tempo and no key in the name
    file.deleteFile();
    juce::WavAudioFormat format;
    auto stream = file.createOutputStream();
    if (stream == nullptr) return {};
    std::unique_ptr<juce::AudioFormatWriter> writer (format.createWriterFor (stream.get(), sr, 2u, 16, acid, 0));
    if (writer == nullptr) return {};
    stream.release();
    const bool written = writer->writeFromAudioSampleBuffer (buf, 0, n);
    writer.reset();
    return written ? file : juce::File();
}

/** findPresetFile (vocalSetup.ts): list_presets names file stems. */
String presetFileNamed (MoshOps& ops, const String& stem)
{
    const auto listed = command (ops, "list_presets", object ({ { "plugin", trackpreset::kLibraryKey } }));
    const auto presets = dataOf (listed).getProperty ("presets", var());   // hold the var: its array outlives the loop
    if (auto* arr = presets.getArray())
        for (auto& p : *arr)
            if (p.getProperty ("name", var()).toString() == stem)
                return p.getProperty ("file", var()).toString();
    return {};
}

/** switchVocalPreset (vocalSetup.ts) to Tuned Lead in A minor, command for command:
    batch_begin {name}, remove every bundled-preset stage highest index first, apply the
    tuned preset, set the AutoTune Key and Scale, batch_end. Empty on success. */
String switchToTuned (MoshOps& ops, const String& leadId, const String& takesId, const String& tunedFile)
{
    const auto begun = command (ops, "batch_begin", object ({ { "name", "Tuned Lead" } }));
    if (! ok (begun)) return "batch_begin: " + errorOf (begun);
    auto fail = [&ops] (const String& error) { command (ops, "batch_end"); return error; };

    for (const auto& laneId : { leadId, takesId })
    {
        for (const int index : vocalPresetStageIndices (ops, laneId))
            if (const auto removed = command (ops, "remove_plugin", object ({ { "trackId", laneId }, { "index", index } })); ! ok (removed))
                return fail ("remove_plugin: " + errorOf (removed));
        if (const auto applied = command (ops, "apply_track_preset", object ({ { "trackId", laneId }, { "file", tunedFile } })); ! ok (applied))
            return fail ("apply_track_preset: " + errorOf (applied));

        int tunerIndex = -1;
        const auto plugins = trackVar (ops, laneId).getProperty ("plugins", var());
        if (auto* arr = plugins.getArray())
            for (auto& p : *arr)
                if (p.getProperty ("type", var()).toString() == "moshAutoTune")
                {
                    tunerIndex = (int) p.getProperty ("index", -1);
                    break;
                }
        if (tunerIndex < 0) return fail ("the tuner did not load");
        const double keyNorm   = (double) kKeyIndex / (double) (kKeyCount - 1);
        const double scaleNorm = (double) kScaleIndex / (double) (kScaleCount - 1);
        for (const auto& [paramIndex, value] : { std::pair<int, double> { 0, keyNorm }, std::pair<int, double> { 1, scaleNorm } })
            if (const auto set = command (ops, "set_plugin_param", object ({ { "trackId", laneId }, { "index", tunerIndex },
                                                                             { "paramIndex", paramIndex }, { "value", value } }));
                ! ok (set))
                return fail ("set_plugin_param: " + errorOf (set));
    }
    const auto ended = command (ops, "batch_end");
    return ok (ended) ? String() : "batch_end: " + errorOf (ended);
}

using Lane = std::pair<String, const char*>;
} // namespace

void runStartFlowSelfTest (MoshEngine& eng, MoshOps& ops, const VocalPresetSelfTestCallbacks& cb)
{
    auto section = [&cb] (const char* name)                  { cb.section (String (juce::CharPointer_UTF8 (name))); };
    auto check = [&cb] (bool condition, const String& message) { cb.check (condition, message); };

    String backing, vocal, takes, cleanFile, tunedFile;

    // ── START-FLOW ───────────────────────────────────────────────────────────────────
    section ("START-FLOW: template, beat on Beat, tempo, loop, Takes mirrors the Lead, Clean->Tuned in one undo");
    {
        // startVocalProject (menuActions.ts): exactly { template: "vocal" }.
        const auto made = command (ops, "new_project", object ({ { "template", "vocal" } }));
        check (ok (made), "new_project {template:'vocal'} ok" + why (made));
        backing = dataOf (made).getProperty ("backingTrackId", var()).toString();
        vocal   = dataOf (made).getProperty ("vocalTrackId", var()).toString();
        check (backing.isNotEmpty() && backing == trackIdNamed (ops, "Beat"),
               "the template made a Beat track and the result names it (backingTrackId)");
        check (vocal.isNotEmpty() && vocal == trackIdNamed (ops, "Lead vocal") && vocal != backing,
               "the template made a Lead vocal track and the result names it (vocalTrackId)");
        if (backing.isEmpty() || vocal.isEmpty())
            return;

        // importBeat (beatImport.ts): a path import onto Backing at bar 1.
        const auto beat = writeClickBeat (eng.sessionDir().getChildFile ("start-flow"), 88.0);
        check (beat.existsAsFile(), "an 88 BPM, 8-bar click WAV was written under the session dir");
        const auto imported = command (ops, "import_clip", object ({ { "file", beat.getFullPathName() },
                                                                     { "trackId", backing }, { "startSeconds", 0 } }));
        check (ok (imported), "import_clip onto Backing ok" + why (imported));
        const auto clipId = dataOf (imported).getProperty ("clipId", var()).toString();
        check (dataOf (imported).getProperty ("trackId", var()).toString() == backing,
               "import_clip's data.trackId is the Backing track's id");
        check (clipCount (ops, backing) == 1 && clipCount (ops, vocal) == 0,
               "the beat is on Backing and NOT on Vocal (" + String (clipCount (ops, backing)) + " on Backing, "
                   + String (clipCount (ops, vocal)) + " on Vocal)");
        {
            const auto clips = trackVar (ops, backing).getProperty ("clips", var());
            const auto clip = clips[0];
            check (clip.getProperty ("id", var()).toString() == clipId
                       && std::abs ((double) clip.getProperty ("start", -1.0)) < 1.0e-6,
                   "the beat starts at 0 s");
        }

        // detectBpm (beatImport.ts): read-only, and it may hear the double.
        const auto detected = command (ops, "detect_clip_bpm", object ({ { "clipId", clipId } }));
        const double bpm = (double) dataOf (detected).getProperty ("bpm", 0.0);
        check (ok (detected) && (bpm == 88.0 || bpm == 176.0),
               "detect_clip_bpm hears exactly 88 BPM or its octave (" + String (bpm, 2) + ")" + why (detected));

        // confirmTempo (beatImport.ts): the tempo, then the loop to the clip as the snapshot has it.
        const auto tempo = command (ops, "set_tempo", object ({ { "bpm", 88 } }));
        check (ok (tempo), "set_tempo 88 ok" + why (tempo));
        const double sessionTempo = (double) ops.snapshot().getProperty ("session", var()).getProperty ("tempo", 0.0);
        check (std::abs (sessionTempo - 88.0) < 1.0e-3, "the snapshot's session tempo is 88 (" + String (sessionTempo, 3) + ")");
        double clipStart = 0.0, clipLen = 0.0;
        {
            const auto clips = trackVar (ops, backing).getProperty ("clips", var());
            clipStart = (double) clips[0].getProperty ("start", 0.0);
            clipLen   = (double) clips[0].getProperty ("length", 0.0);
        }
        check (std::abs (clipLen - 32.0 * 60.0 / 88.0) < 0.01, "the beat is 8 bars of 88 BPM long (" + String (clipLen, 3) + " s)");
        const auto looped = command (ops, "set_transport", object ({ { "loop", true }, { "loopStart", clipStart },
                                                                     { "loopEnd", clipStart + clipLen } }));
        check (ok (looped), "set_transport loop to the beat ok" + why (looped));
        {
            const auto transport = ops.snapshot().getProperty ("transport", var());
            check ((bool) transport.getProperty ("looping", false)
                       && std::abs ((double) transport.getProperty ("loopStart", -1.0) - clipStart) < 1.0e-6
                       && std::abs ((double) transport.getProperty ("loopEnd", -1.0) - (clipStart + clipLen)) < 1.0e-3,
                   "the snapshot transport loops 0 .. the beat's end (" + transport.getProperty ("loopStart", var()).toString()
                       + " .. " + transport.getProperty ("loopEnd", var()).toString() + ")");
        }

        // setupVocalLoop (vocalSetup.ts): loop_setup on Vocal. The template already made
        // the pair, so the checklist's "Show the code" must find it, not add a lane.
        const auto templateTakes = dataOf (made).getProperty ("takesTrackId", var()).toString();
        const int tracksBeforeSetup = ops.snapshot().getProperty ("tracks", var()).size();
        const auto setup = command (ops, "loop_setup", object ({ { "trackId", vocal } }));
        check (ok (setup), "loop_setup on Vocal ok" + why (setup));
        takes = dataOf (setup).getProperty ("takesTrackId", var()).toString();
        check (takes.isNotEmpty() && takes != vocal && takes != backing && trackVar (ops, takes).isObject(),
               "the song has a distinct Takes lane");
        check (takes == templateTakes && ! (bool) dataOf (setup).getProperty ("created", true)
                   && ops.snapshot().getProperty ("tracks", var()).size() == tracksBeforeSetup,
               "loop_setup reuses the template's Takes lane: no second lane");
        {
            const auto loop = ops.snapshot().getProperty ("loop", var());
            check ((bool) loop.getProperty ("engaged", false)
                       && loop.getProperty ("leadTrackId", var()).toString() == vocal
                       && loop.getProperty ("takesTrackId", var()).toString() == takes,
                   "the snapshot loop is engaged with Lead = Vocal and the new Takes lane");
        }
        if (eng.hasAudio())
        {
            check ((bool) dataOf (setup).getProperty ("armed", false), "loop_setup armed the Takes lane (audio device present)");
            check ((bool) trackVar (ops, takes).getProperty ("armed", false), "the snapshot shows Takes armed");
        }
        if (takes.isEmpty())
            return;

        // addDefaultChain (vocalSetup.ts): only on lanes with no plugins, Lead then Takes.
        cleanFile = presetFileNamed (ops, "mosh-clean-lead-v0");
        tunedFile = presetFileNamed (ops, "mosh-tuned-lead-v0");
        check (cleanFile.isNotEmpty(), "list_presets {plugin:'track-chain'} lists mosh-clean-lead-v0");
        check (tunedFile.isNotEmpty(), "list_presets {plugin:'track-chain'} lists mosh-tuned-lead-v0");
        if (cleanFile.isEmpty() || tunedFile.isEmpty())
            return;
        // The template put Tuned Lead on the Lead AND on its Takes lane, so what the rapper
        // hears while recording is what a kept pass plays back with. mirrorLeadChain
        // (vocalSetup.ts) leaves a Takes lane that already has effects alone.
        check (presetStages (ops, vocal, kTunedId) == 3 && rackPlugins (ops, vocal) == 3
                   && presetStages (ops, takes, kTunedId) == 3 && rackPlugins (ops, takes) == 3
                   && pluginsOfType (ops, takes, "moshAutoTune") == 1,
               "the template's Lead and its Takes lane both carry Tuned Lead, one AutoTune each (lead "
                   + String (rackPlugins (ops, vocal)) + ", takes " + String (rackPlugins (ops, takes)) + ")");
        // The Voice step's "Clean Lead" choice, lane by lane (the switch under test below is
        // the way back to Tuned).
        for (const auto& lane : { vocal, takes })
        {
            for (int index : vocalPresetStageIndices (ops, lane))
                check (ok (command (ops, "remove_plugin", object ({ { "trackId", lane }, { "index", index } }))),
                       "remove_plugin of a tuned stage ok");
            const auto applied = command (ops, "apply_track_preset", object ({ { "trackId", lane }, { "file", cleanFile } }));
            check (ok (applied), "apply_track_preset Clean Lead ok" + why (applied));
        }
        const Lane lanes[] = { { vocal, "Lead" }, { takes, "Takes" } };
        for (const auto& [lane, label] : lanes)
            check (presetStages (ops, lane, kCleanId) == 2 && rackPlugins (ops, lane) == 2,
                   String (label) + " carries exactly 2 mosh.clean-lead stages and nothing else (found "
                       + String (presetStages (ops, lane, kCleanId)) + " of " + String (rackPlugins (ops, lane)) + ")");

        // The switch.
        const auto switched = switchToTuned (ops, vocal, takes, tunedFile);
        check (switched.isEmpty(), "the Clean->Tuned switch ran" + (switched.isEmpty() ? String() : " -- " + switched));
        for (const auto& [lane, label] : lanes)
        {
            check (presetStages (ops, lane, kTunedId) == 3 && presetStages (ops, lane, kCleanId) == 0 && rackPlugins (ops, lane) == 3,
                   String (label) + " carries exactly 3 mosh.tuned-lead stages and no clean stage (tuned "
                       + String (presetStages (ops, lane, kTunedId)) + ", clean " + String (presetStages (ops, lane, kCleanId))
                       + ", rack " + String (rackPlugins (ops, lane)) + ")");
            check (pluginsOfType (ops, lane, "moshAutoTune") == 1,
                   String (label) + " has exactly one Mosh AutoTune (found " + String (pluginsOfType (ops, lane, "moshAutoTune")) + ")");
            const auto tuners = liveAutoTunes (eng.edit(), lane);
            if (tuners.size() == 1)
            {
                const float key   = tuners[0]->getAutomatableParameter (0)->getCurrentValue();
                const float scale = tuners[0]->getAutomatableParameter (1)->getCurrentValue();
                check (std::abs (key - (float) kKeyIndex) < 1.0e-3 && std::abs (scale - (float) kScaleIndex) < 1.0e-3,
                       String (label) + "'s AutoTune reads back A minor: Key " + String (key, 3) + " (want 9), Scale "
                           + String (scale, 3) + " (want 2)");
            }
            else
                check (false, String (label) + " has one live MoshAutoTunePlugin to read Key/Scale from (found "
                                  + String ((int) tuners.size()) + ")");
        }

        const auto undone = command (ops, "undo");
        check (ok (undone), "undo after the switch ok" + why (undone));
        for (const auto& [lane, label] : lanes)
            check (presetStages (ops, lane, kCleanId) == 2 && presetStages (ops, lane, kTunedId) == 0
                       && pluginsOfType (ops, lane, "moshAutoTune") == 0 && rackPlugins (ops, lane) == 2,
                   "ONE undo puts " + String (label) + " back to exactly 2 clean stages and no AutoTune (clean "
                       + String (presetStages (ops, lane, kCleanId)) + ", tuned " + String (presetStages (ops, lane, kTunedId))
                       + ", AutoTune " + String (pluginsOfType (ops, lane, "moshAutoTune")) + ")");

        // A trackId that does not resolve is an error (strict since 2026-12-01): nothing lands,
        // so there is no stray clip for beatImport.ts to take back off. It maps the error to
        // its "Backing track went missing" sentence instead.
        String firstAudio;
        if (auto* track = te::getAudioTracks (eng.edit()).getFirst())
            firstAudio = track->itemID.toString();
        const int before = clipCount (ops, firstAudio);
        const int depthBefore = eng.edit().getUndoManager().getUndoDescriptions().size();
        const auto stray = command (ops, "import_clip", object ({ { "file", beat.getFullPathName() },
                                                                  { "trackId", "no-such-track" }, { "startSeconds", 0 } }));
        check (! ok (stray) && stray.getProperty ("error", var()).toString() == "no track: no-such-track",
               "import_clip with an unresolvable trackId is refused with 'no track: <id>'" + why (stray));
        check (firstAudio.isNotEmpty() && clipCount (ops, firstAudio) == before
                   && eng.edit().getUndoManager().getUndoDescriptions().size() == depthBefore,
               "...nothing lands on the first audio track and no undo step is recorded");
    }

    // ── START-RELAUNCH ───────────────────────────────────────────────────────────────
    section ("START-RELAUNCH: Tuned Lead survives a save and a cold load, one AutoTune per lane");
    {
        if (tunedFile.isEmpty() || takes.isEmpty())
        {
            check (false, "START-FLOW left a Lead, a Takes lane and the tuned preset to save");
            return;
        }
        const auto switched = switchToTuned (ops, vocal, takes, tunedFile);
        check (switched.isEmpty(), "the switch to Tuned Lead ran again" + (switched.isEmpty() ? String() : " -- " + switched));
        check (pluginsOfType (ops, vocal, "moshAutoTune") == 1 && pluginsOfType (ops, takes, "moshAutoTune") == 1,
               "before saving, each lane has one AutoTune");

        // Detune is one setting for the pair (2026-12-16): the mic is heard through Takes,
        // a kept pass plays back through the Lead. Both ways round, a whole drag is one undo
        // step, and nothing else on the tuner is carried over.
        {
            auto& um = eng.edit().getUndoManager();
            auto steps = [&um] { return um.getUndoDescriptions().size(); };
            auto trackOf = [&eng] (const String& id) { return te::findAudioTrackForID (eng.edit(), te::EditItemID::fromString (id)); };
            auto cents = [&eng] (const String& lane, int param = 9)
            {
                const auto found = liveAutoTunes (eng.edit(), lane);
                return found.size() == 1 ? found[0]->getAutomatableParameter (param)->getCurrentValue() : -999.0f;
            };
            auto near = [] (float a, float b) { return std::abs (a - b) < 1.0e-3f; };
            auto set = [&] (const String& lane, int param, double norm, const String& gesture = {})
            {
                const auto found = liveAutoTunes (eng.edit(), lane);
                auto* track = trackOf (lane);
                auto args = object ({ { "trackId", lane }, { "paramIndex", param }, { "value", norm },
                                      { "index", found.size() == 1 && track != nullptr ? track->pluginList.indexOf (found[0]) : -1 } });
                if (gesture.isNotEmpty())
                    args.getDynamicObject()->setProperty ("gesture", gesture);
                return command (ops, "set_plugin_param", args);
            };
            auto linkedTo = [] (const var& result) { return dataOf (result).getProperty ("linkedTrackId", var()).toString(); };

            check (near (cents (vocal), 0.0f) && near (cents (takes), 0.0f), "DETUNE LINK: both lanes start at 0 cents");
            auto before = steps();
            auto result = set (takes, 9, 0.4, "detune-drag");
            check (ok (result) && linkedTo (result) == vocal && near (cents (takes), -20.0f) && near (cents (vocal), -20.0f),
                   "DETUNE LINK: -20 cents set on Takes is on the Lead too" + why (result));
            result = set (takes, 9, 0.35, "detune-drag");
            check (ok (result) && near (cents (takes), -30.0f) && near (cents (vocal), -30.0f) && steps() == before + 1,
                   "DETUNE LINK: the rest of that drag moves both, still one undo step");
            check (ok (command (ops, "undo")) && near (cents (takes), 0.0f) && near (cents (vocal), 0.0f),
                   "DETUNE LINK: one undo takes both lanes back to 0");
            check (ok (command (ops, "redo")) && near (cents (takes), -30.0f) && near (cents (vocal), -30.0f),
                   "DETUNE LINK: redo puts both back at -30");
            result = set (vocal, 9, 0.6);
            check (ok (result) && linkedTo (result) == takes && near (cents (takes), 20.0f) && near (cents (vocal), 20.0f),
                   "DETUNE LINK: +20 cents set on the Lead is on Takes too");

            // Only Detune: Retune speed stays the track's own, and so does Key here.
            const auto retuneBefore = cents (takes, 2);
            result = set (vocal, 2, 0.9);
            check (ok (result) && linkedTo (result).isEmpty() && near (cents (takes, 2), retuneBefore) && ! near (cents (vocal, 2), retuneBefore),
                   "DETUNE LINK: Retune speed is not linked");
            check (ok (command (ops, "undo")), "DETUNE LINK: undo the Retune speed");

            // A frozen lane's sound is a rendered file: it is left alone, the edit still lands.
            if (auto* lead = trackOf (vocal))
            {
                lead->state.setProperty (ids::moshFrozen, true, nullptr);
                result = set (takes, 9, 0.45);
                check (ok (result) && linkedTo (result).isEmpty() && near (cents (takes), -10.0f) && near (cents (vocal), 20.0f),
                       "DETUNE LINK: a frozen Lead is not written");
                lead->state.removeProperty (ids::moshFrozen, nullptr);
            }
            // Nor is the partner written while the edited lane's own Detune follows a curve:
            // playback puts that lane back on it, so only the partner would have moved.
            if (auto* lane = trackOf (takes))
            {
                const auto found = liveAutoTunes (eng.edit(), takes);
                auto param = found.size() == 1 ? found[0]->getAutomatableParameterByID ("detune") : nullptr;
                check (param != nullptr, "DETUNE LINK: the Takes AutoTune has a Detune");
                if (param != nullptr)
                {
                    param->getCurve().addPoint (te::TimePosition::fromSeconds (1.0), 10.0f, 0.0f, nullptr);
                    param->getCurve().addPoint (te::TimePosition::fromSeconds (2.0), 10.0f, 0.0f, nullptr);
                    result = set (takes, 9, 0.65);
                    check (ok (result) && linkedTo (result).isEmpty() && near (cents (vocal), 20.0f),
                           "DETUNE LINK: an automated Detune on the edited lane is not carried over");
                    param->getCurve().clear (nullptr);
                }
                lane->automationMode = te::AutomationMode::read;
            }
            // Lanes left apart (an older song) meet again at the next change.
            before = steps();
            result = set (takes, 9, 0.5);
            check (ok (result) && near (cents (takes), 0.0f) && near (cents (vocal), 0.0f) && steps() == before + 1,
                   "DETUNE LINK: lanes that were apart are together after the next change");

            // A NEW AutoTune on one lane starts at the other lane's Detune: by hand, and by a
            // preset (the bundled Tuned Lead is at 0). Three undos put the lane back.
            result = set (takes, 9, 0.35);
            const auto tunerOn = [&] (const String& lane)
            {
                const auto found = liveAutoTunes (eng.edit(), lane);
                auto* track = trackOf (lane);
                return found.size() == 1 && track != nullptr ? track->pluginList.indexOf (found[0]) : -1;
            };
            const auto removed = command (ops, "remove_plugin", object ({ { "trackId", vocal }, { "index", tunerOn (vocal) } }));
            check (ok (removed) && pluginsOfType (ops, vocal, "moshAutoTune") == 0, "DETUNE LINK: AutoTune removed from the Lead" + why (removed));
            result = command (ops, "load_builtin", object ({ { "trackId", vocal }, { "type", "moshAutoTune" } }));
            check (ok (result) && near (cents (vocal), -30.0f) && near (cents (takes), -30.0f),
                   "DETUNE LINK: an AutoTune added to the Lead by hand starts at Takes' -30 cents" + why (result));
            check (ok (command (ops, "undo")), "DETUNE LINK: undo the added AutoTune");
            result = command (ops, "apply_track_preset", object ({ { "trackId", vocal }, { "file", tunedFile } }));
            check (ok (result) && near (cents (vocal), -30.0f) && near (cents (takes), -30.0f),
                   "DETUNE LINK: an AutoTune a preset adds to the Lead starts at Takes' -30 cents" + why (result));
            check (ok (command (ops, "undo")) && ok (command (ops, "undo")) && ok (command (ops, "undo"))
                       && near (cents (vocal), 0.0f) && near (cents (takes), 0.0f),
                   "DETUNE LINK: undone, both lanes are back at 0 with one AutoTune each");
        }
        const auto saved = command (ops, "save");
        check (ok (saved), "save ok" + why (saved));
        const auto savedFile = eng.editFile();
        {
            const auto text = savedFile.loadFileAsString();
            int nodes = 0;
            for (int at = 0; (at = text.indexOf (at, "type=\"moshAutoTune\"")) >= 0; ++at) ++nodes;
            check (nodes == 2, "the saved project holds exactly two moshAutoTune nodes (found " + String (nodes) + ")");
        }

        // How the cold engine opens it. A nested MoshEngine with NO MoshOps is the state the
        // launch ctor loads the last project in (SelfTest.cpp's "Mosh plugin types are known
        // before the first project load", PR #794). The ctor itself cannot be pointed at
        // this file: freshSession wipes the nested engine's session dir and its leaf is
        // unique per engine, so there is nowhere to seed a session.mosh first, and the ctor
        // takes no path. MoshEngine::openProject is the supported way to put a saved file
        // into a live engine, and it goes through the same bracketed loader and format gate
        // as the cold start (loadEditBracketed + migrateOrRefuse) with only the engine-level
        // plugin types registered -- which is the property under test. It opens a COPY in
        // the cold engine's own session dir: openProject save()s the Edit it adopts and must
        // not rewrite the outer engine's live project. The copy's audio does not resolve;
        // nothing here plays it.
        MoshEngine coldEng (false, true, "session-start-relaunch-cold", /*nestedEngine=*/true);
        const auto copy = coldEng.sessionDir().getChildFile ("projects").getChildFile (savedFile.getFileName());
        copy.getParentDirectory().createDirectory();
        check (savedFile.copyFileTo (copy), "the saved project copied for the cold engine");
        const auto openError = coldEng.openProject (copy);
        check (openError.isEmpty(), "a cold engine with no MoshOps opens the saved project"
                                        + (openError.isEmpty() ? String() : " -- " + openError));
        const Lane lanes[] = { { vocal, "Lead" }, { takes, "Takes" } };
        for (const auto& [lane, label] : lanes)
        {
            const auto real = (int) liveAutoTunes (coldEng.edit(), lane).size();
            const int nodes = autoTuneNodes (coldEng.edit(), lane);
            check (real == 1 && nodes == 1,
                   String (label) + " reopens with exactly ONE real Mosh AutoTune and no orphaned node ("
                       + String (real) + " plugin, " + String (nodes) + " node)");
            int tuned = 0;
            if (auto* track = te::findAudioTrackForID (coldEng.edit(), te::EditItemID::fromString (lane)))
                for (auto* p : track->pluginList.getPlugins())
                    if (p != nullptr && trackpreset::isOwnedBy (*p, kTunedId))
                        ++tuned;
            check (tuned == 3, String (label) + " reopens with all 3 tuned-lead stages (found " + String (tuned) + ")");
        }
    }

    // ── START-PHONE ──────────────────────────────────────────────────────────────────
    // The phone remote from the PLAIN workspace: no Booth on screen, only the template and
    // the commands the phone's endpoint sends (src/remote/PhoneLoopEndpoint.cpp turns a pad
    // button into loop_<action>). What must hold: the remote is set up on the template's
    // Lead vocal, never on Ad-libs or the Beat, and record / keep / again / hear answer
    // about THAT pair rather than refusing with "pick a track".
    section ("START-PHONE: the phone remote works on the template's Lead vocal with no Booth");
    {
        const auto made = command (ops, "new_project", object ({ { "template", "vocal" } }));
        const auto beat  = dataOf (made).getProperty ("beatTrackId", var()).toString();
        const auto lead  = dataOf (made).getProperty ("leadTrackId", var()).toString();
        const auto adlib = dataOf (made).getProperty ("adlibTrackId", var()).toString();
        check (ok (made) && lead.isNotEmpty() && adlib.isNotEmpty() && beat.isNotEmpty(), "a fresh recording template" + why (made));
        if (lead.isEmpty())
            return;

        auto loopState = [&] { return dataOf (command (ops, "loop_state", object ({ { "phonePoll", true } }))); };
        const auto templateTakes = dataOf (made).getProperty ("takesTrackId", var()).toString();
        check ((bool) loopState().getProperty ("engaged", false)
                   && loopState().getProperty ("leadTrackId", var()).toString() == lead
                   && loopState().getProperty ("takesTrackId", var()).toString() == templateTakes
                   && templateTakes.isNotEmpty()
                   && loopState().getProperty ("phase", var()).toString() != "setup_required",
               "the template alone sets the remote up: a phone that is already paired finds the Lead vocal and its Takes lane ("
                   + loopState().getProperty ("phase", var()).toString() + ")");
        const int tracksAtStart = ops.snapshot().getProperty ("tracks", var()).size();

        if (eng.hasAudio())
        {
            // With a microphone the phone's own Record works at once on the pair the
            // template made, without anyone touching the Mac.
            const auto first = command (ops, "loop_record");
            check (ok (first) && ops.snapshot().getProperty ("loop", var()).getProperty ("leadTrackId", var()).toString() == lead,
                   "with a mic, the phone's first Record lands on the Lead vocal's pair by itself" + why (first));
            command (ops, "loop_stop");
        }

        // What the checklist's "Show the code" sends (setupVocalLoop, vocalSetup.ts).
        const auto setup = command (ops, "loop_setup", object ({ { "trackId", lead } }));
        check (ok (setup), "loop_setup on the Lead vocal ok" + why (setup));
        const auto pairTakes = dataOf (setup).getProperty ("takesTrackId", var()).toString();
        {
            const auto state = loopState();
            check ((bool) state.getProperty ("engaged", false)
                       && state.getProperty ("leadTrackId", var()).toString() == lead
                       && state.getProperty ("takesTrackId", var()).toString() == pairTakes
                       && pairTakes != adlib && pairTakes != beat && pairTakes.isNotEmpty(),
                   "the remote's pair is the Lead vocal and its own Takes lane, not Ad-libs or the Beat");
            check (pairTakes == templateTakes && ! (bool) dataOf (setup).getProperty ("created", true)
                       && ops.snapshot().getProperty ("tracks", var()).size() == tracksAtStart,
                   "pairing the phone reuses the template's Takes lane instead of adding a second one");
            // Friends round 2: the template renames its takes lane "Recording" and moves it to
            // the top; the pair is still the one loop_state names, by id.
            check (trackVar (ops, pairTakes).getProperty ("name", var()).toString() == "Recording"
                       && pairTakes == loopState().getProperty ("takesTrackId", var()).toString(),
                   "the takes lane is the loop's takesTrackId and is named Recording ("
                       + trackVar (ops, pairTakes).getProperty ("name", var()).toString() + ")");
        }
        check (! (bool) trackVar (ops, adlib).getProperty ("armed", true), "Ad-libs stays un-armed after the remote is set up");

        // Record. Headless the transport cannot roll, and the answer must be about the
        // DEVICE, not about a missing track.
        const auto rec = command (ops, "loop_record");
        check (ok (rec), "loop_record from the plain workspace is accepted" + why (rec));
        if (eng.hasAudio())
            check ((bool) dataOf (rec).getProperty ("applied", false), "loop_record rolls (audio device present)");
        else
            check (! (bool) dataOf (rec).getProperty ("applied", true)
                       && dataOf (rec).getProperty ("reason", var()).toString().contains ("no audio device"),
                   "headless, loop_record says there is no audio device (" + dataOf (rec).getProperty ("reason", var()).toString() + ")");
        command (ops, "loop_stop");

        // Keep / Again / Hear on a pass that does not exist are refused for THAT reason:
        // the pair is engaged, so none of them answers "pick a track".
        for (const char* name : { "loop_keep", "loop_again", "loop_hear" })
        {
            const auto r = command (ops, name, object ({ { "targetId", "no-such-pass" } }));
            const auto said = errorOf (r) + dataOf (r).getProperty ("reason", var()).toString();
            check (! said.containsIgnoreCase ("Pick a track"),
                   String (name) + " answers about the pass, not about a missing track (" + said + ")");
        }
    }

    // ── BEAT-KEY ─────────────────────────────────────────────────────────────────────
    // The first beat dropped into a song: what the app hears in it (detect_clip_analysis,
    // a read), and what taking the suggestion does (acceptSuggestion in
    // ui/src/v3/beatSuggest.ts, command for command). The audio is a synthesised click
    // over an F minor chord bed: this proves the command and the undo shape, not that the
    // key estimate is right on real beats (VERIFICATION.md START-key is the owner's).
    section ("BEAT-KEY: detect_clip_analysis hears tempo and key and mutates nothing; accepting is one undo step");
    {
        // Fetch the Edit on every read. new_project below frees the current Edit and builds
        // a new one, so an UndoManager reference taken here would point into freed memory.
        // It only looked right when the allocator put the new Edit at the old address;
        // when it did not (1 run in 3 on CI), every depth read 0.
        auto depth = [&eng] { return eng.edit().getUndoManager().getUndoDescriptions().size(); };
        auto logTotal = [&ops] { return (int) dataOf (command (ops, "get_command_log", object ({ { "limit", 1 } }))).getProperty ("total", -1); };
        auto session = [&ops] { return ops.snapshot().getProperty ("session", var()); };
        auto sessionKey = [&] { return session().getProperty ("key", var()); };
        auto tempoNow = [&] { return (double) session().getProperty ("tempo", 0.0); };
        // Everything a read must leave alone, as text: the session block and every track.
        auto songText = [&ops]
        {
            const auto snap = ops.snapshot();
            return juce::JSON::toString (snap.getProperty ("session", var()), true)
                 + juce::JSON::toString (snap.getProperty ("tracks", var()), true);
        };

        const auto made = command (ops, "new_project", object ({ { "template", "vocal" } }));
        const auto beat  = dataOf (made).getProperty ("beatTrackId", var()).toString();
        const auto lead  = dataOf (made).getProperty ("leadTrackId", var()).toString();
        const auto takes = dataOf (made).getProperty ("takesTrackId", var()).toString();
        check (ok (made) && beat.isNotEmpty() && lead.isNotEmpty() && takes.isNotEmpty(), "a fresh recording template" + why (made));
        if (beat.isEmpty() || lead.isEmpty() || takes.isEmpty())
            return;

        // session.key.explicit: nobody has chosen a key in a new song, and the A minor the
        // snapshot shows is only the default.
        check (sessionKey().getProperty ("tonic", var()).toString() == "A"
                   && sessionKey().getProperty ("mode", var()).toString() == "minor"
                   && sessionKey().hasProperty ("explicit") && ! (bool) sessionKey().getProperty ("explicit", true),
               "a new song's key is the A minor default and session.key.explicit is false ("
                   + juce::JSON::toString (sessionKey(), true) + ")");

        const double tempoBefore = tempoNow();
        check (std::abs (tempoBefore - 88.0) > 5.0, "the song's tempo is not the beat's (" + String (tempoBefore, 2) + ")");

        // The beat: 32 beats at 88 BPM, 21.82 s. Its ACID chunk says 40 beats, i.e. 110 BPM,
        // which is neither the song's tempo nor the beat's.
        const auto dir = eng.sessionDir().getChildFile ("beat-key");
        const double beatSeconds = 32.0 * 60.0 / 88.0;
        const auto beatFile = writeKeyBeat (dir, "first-beat.wav", 88.0, true, 40);
        check (beatFile.existsAsFile(), "a click over an F minor bed was written, with an ACID chunk claiming 110 BPM");
        const int depthBeforeImport = depth();
        const auto imported = command (ops, "import_clip", object ({ { "file", beatFile.getFullPathName() },
                                                                     { "trackId", beat }, { "startSeconds", 0 } }));
        check (ok (imported), "import_clip onto Beat ok" + why (imported));
        const auto clipId = dataOf (imported).getProperty ("clipId", var()).toString();
        if (clipId.isEmpty())
            return;
        check (depth() == depthBeforeImport + 1, "the import is one undo step");

        auto beatClip = [&] { return trackVar (ops, beat).getProperty ("clips", var())[0]; };
        auto clipIsUntouched = [&] (const String& when)
        {
            const auto clip = beatClip();
            const double start = (double) clip.getProperty ("start", -1.0), length = (double) clip.getProperty ("length", 0.0);
            check (clip.getProperty ("id", var()).toString() == clipId && std::abs (start) < 1.0e-6
                       && std::abs (length - beatSeconds) < 0.01 && ! (bool) clip.getProperty ("autoTempo", true),
                   when + ", the beat starts at 0, is " + String (beatSeconds, 2) + " s long and does not follow the tempo (start "
                       + String (start, 3) + ", length " + String (length, 3) + ", autoTempo "
                       + String ((int) (bool) clip.getProperty ("autoTempo", true)) + ")");
        };
        clipIsUntouched ("as imported, whatever its ACID chunk says");

        // ── the read ──
        const int depthBeforeRead = depth();
        const int logBeforeRead = logTotal();
        const auto songBeforeRead = songText();
        const auto analysed = command (ops, "detect_clip_analysis", object ({ { "clipId", clipId } }));
        const auto analysis = dataOf (analysed);
        const double bpm = (double) analysis.getProperty ("bpm", 0.0);
        const auto key = analysis.getProperty ("key", var());
        const auto tonic = key.getProperty ("tonic", var()).toString();
        const auto mode = key.getProperty ("mode", var()).toString();
        check (ok (analysed) && analysis.getProperty ("clipId", var()).toString() == clipId,
               "detect_clip_analysis ok, and it names the clip" + why (analysed));
        check (bpm == 88.0 || bpm == 176.0,
               "it hears exactly 88 BPM or its octave, not the ACID chunk's 110 (" + String (bpm, 2) + ")");
        {
            const double confidence = (double) analysis.getProperty ("bpmConfidence", -1.0);
            check (confidence > 0.0 && confidence <= 1.0, "bpmConfidence is in 0..1 (" + String (confidence, 3) + ")");
        }
        check ((tonic == "F" && mode == "minor") || (tonic == "G#" && mode == "major"),
               "it hears F minor, or its relative A flat major spelt G# (" + tonic + " " + mode + ")");
        {
            const double confidence = (double) key.getProperty ("confidence", -1.0), margin = (double) key.getProperty ("margin", -9.0);
            check (key.hasProperty ("confidence") && key.hasProperty ("margin") && confidence > 0.0 && confidence <= 1.0
                       && margin >= -1.0 && margin <= 1.0,
                   "the key carries a confidence and a margin (" + String (confidence, 3) + ", " + String (margin, 3) + ")");
        }
        {
            juce::StringArray fields;
            if (auto* o = analysis.getDynamicObject())
                for (const auto& p : o->getProperties()) fields.add (p.name.toString());
            fields.sort (false);
            check (fields.joinIntoString (",") == "bpm,bpmConfidence,clipId,key",
                   "the result is exactly {clipId, bpm, bpmConfidence, key} (" + fields.joinIntoString (",") + ")");
        }
        check (depth() == depthBeforeRead, "the read adds no undo step (" + String (depth()) + " vs " + String (depthBeforeRead) + ")");
        check (logBeforeRead >= 0 && logTotal() == logBeforeRead,
               "the read adds no line to the command log (" + String (logTotal()) + " vs " + String (logBeforeRead) + ")");
        check (songText() == songBeforeRead, "the read leaves the session block and every track exactly as they were");

        // detect_clip_bpm keeps its shape, and the two commands agree on this file. They
        // share one windowed read and one estimate (src/audio/ClipAnalysis.h); the bit-for-
        // bit agreement on longer files is pinned in tests/test_clip_analysis.cpp
        // ("detect_clip_bpm's read and detect_clip_analysis agree bit for bit").
        {
            const auto plain = command (ops, "detect_clip_bpm", object ({ { "clipId", clipId } }));
            check (ok (plain) && (double) dataOf (plain).getProperty ("bpm", 0.0) == bpm
                       && (double) dataOf (plain).getProperty ("confidence", -1.0) == (double) analysis.getProperty ("bpmConfidence", -2.0)
                       && ! dataOf (plain).hasProperty ("key"),
                   "detect_clip_bpm keeps its {clipId, bpm, confidence} shape and agrees with detect_clip_analysis" + why (plain));
        }

        // The same answer twice.
        {
            const auto again = command (ops, "detect_clip_analysis", object ({ { "clipId", clipId } }));
            check (juce::JSON::toString (again, true) == juce::JSON::toString (analysed, true), "asking again gives the same answer");
        }

        // Refusals: a clip that is not there, and no clipId at all.
        {
            const auto missing = command (ops, "detect_clip_analysis", object ({ { "clipId", "no-such-clip" } }));
            check (! ok (missing) && errorOf (missing) == "no wave clip: no-such-clip",
                   "a clipId that is not a wave clip is refused (" + errorOf (missing) + ")");
            const auto none = command (ops, "detect_clip_analysis");
            check (! ok (none) && errorOf (none).startsWith ("no wave clip"), "no clipId is refused (" + errorOf (none) + ")");
            const auto track = command (ops, "detect_clip_analysis", object ({ { "clipId", beat } }));
            check (! ok (track), "a track id is refused");
            check (depth() == depthBeforeRead && logTotal() == logBeforeRead, "the refusals add no undo step and no log line");
        }

        // The two MoshOps halves the WebView bridge uses: the lookup alone on the message
        // thread, then the listening on a worker. Together they must be the command, to
        // the byte. (The bridge's own glue between them, webview/ClipAnalysisHop.h, is not
        // crossed here: tests/test_clip_analysis_hop.cpp drives it with fakes.)
        {
            const auto resolved = command (ops, "detect_clip_analysis", object ({ { "clipId", clipId }, { "__resolveOnly", true } }));
            const auto path = dataOf (resolved).getProperty ("file", var()).toString();
            check (ok (resolved) && dataOf (resolved).getProperty ("clipId", var()).toString() == clipId
                       && juce::File::isAbsolutePath (path) && juce::File (path).existsAsFile()
                       && ! dataOf (resolved).hasProperty ("bpm") && ! dataOf (resolved).hasProperty ("key"),
                   "the lookup half answers {clipId, file} and has not listened yet" + why (resolved));
            const auto refused = command (ops, "detect_clip_analysis", object ({ { "clipId", "no-such-clip" }, { "__resolveOnly", true } }));
            check (! ok (refused) && errorOf (refused) == "no wave clip: no-such-clip",
                   "the lookup half refuses a missing clip with the command's own error");
            var fromWorker;
            if (juce::File::isAbsolutePath (path))
            {
                std::thread worker ([&] { fromWorker = MoshOps::clipAnalysisResult (clipId, juce::File (path)); });
                worker.join();
            }
            check (juce::JSON::toString (fromWorker, true) == juce::JSON::toString (analysed, true),
                   "the listening half, run on a worker thread, gives the command's result exactly");
            const auto unreadable = MoshOps::clipAnalysisResult (clipId, dir.getChildFile ("not-there.wav"));
            check (! ok (unreadable) && errorOf (unreadable) == "cannot read the audio file"
                       && unreadable.getProperty ("command", var()).toString() == "detect_clip_analysis",
                   "a file that cannot be read is an error, not a guess (" + errorOf (unreadable) + ")");
            check (depth() == depthBeforeRead && logTotal() == logBeforeRead, "neither half adds an undo step or a log line");
        }

        // A click with no pitch in it: a tempo, and key null. Still ok.
        {
            const auto clickFile = writeKeyBeat (dir, "click-only.wav", 88.0, false, 40);
            const auto clickImport = command (ops, "import_clip", object ({ { "file", clickFile.getFullPathName() },
                                                                            { "trackId", lead }, { "startSeconds", 0 } }));
            const auto clickId = dataOf (clickImport).getProperty ("clipId", var()).toString();
            check (ok (clickImport) && clickId.isNotEmpty(), "a click-only file imported" + why (clickImport));
            const auto heard = command (ops, "detect_clip_analysis", object ({ { "clipId", clickId } }));
            const double clickBpm = (double) dataOf (heard).getProperty ("bpm", 0.0);
            check (ok (heard) && dataOf (heard).hasProperty ("key") && dataOf (heard).getProperty ("key", var (1)).isVoid(),
                   "a click alone is ok with key null" + why (heard) + " (" + juce::JSON::toString (dataOf (heard), true) + ")");
            check ((clickBpm >= 86.0 && clickBpm <= 90.0) || (clickBpm >= 172.0 && clickBpm <= 180.0),
                   "...and still a tempo (" + String (clickBpm, 2) + ")");
            check (juce::JSON::toString (heard, true).contains ("\"key\": null") || juce::JSON::toString (heard, true).contains ("\"key\":null"),
                   "...which reaches the UI as JSON null");
            const auto undone = command (ops, "undo");   // take the click back off the Lead
            check (ok (undone) && clipCount (ops, lead) == 0 && clipCount (ops, beat) == 1,
                   "undo takes the click-only clip back off; the beat stays" + why (undone));
        }

        // ── taking the suggestion ──
        // acceptSuggestion: effective writes only, in one batch, then set_key. Here: the
        // tempo, and the tuner's Key and Scale on the Lead and its Takes lane wherever
        // they differ from F minor (Key index 5 of 12, Scale index 2 of 3).
        constexpr int kF = 5, kMinor = 2;
        struct Tuner { String lane; const char* label; int index; float key, scale; };
        std::vector<Tuner> tuners;
        for (const auto& [lane, label] : { Lane { lead, "Lead" }, Lane { takes, "Takes" } })
        {
            const auto live = liveAutoTunes (eng.edit(), lane);
            int index = -1;
            const auto plugins = trackVar (ops, lane).getProperty ("plugins", var());
            if (auto* arr = plugins.getArray())
                for (auto& p : *arr)
                    if (p.getProperty ("type", var()).toString() == "moshAutoTune")
                        index = (int) p.getProperty ("index", -1);
            check (live.size() == 1 && index >= 0, String (label) + " carries one Mosh AutoTune from the template");
            if (live.size() == 1 && index >= 0)
                tuners.push_back ({ lane, label, index, live[0]->getAutomatableParameter (0)->getCurrentValue(),
                                    live[0]->getAutomatableParameter (1)->getCurrentValue() });
        }
        if (tuners.size() != 2)
            return;
        auto tunerReads = [&] (const Tuner& t, float wantKey, float wantScale)
        {
            const auto live = liveAutoTunes (eng.edit(), t.lane);
            return live.size() == 1 && std::abs (live[0]->getAutomatableParameter (0)->getCurrentValue() - wantKey) < 1.0e-3
                && std::abs (live[0]->getAutomatableParameter (1)->getCurrentValue() - wantScale) < 1.0e-3;
        };

        const int depthBeforeAccept = depth();
        const auto keyBeforeAccept = juce::JSON::toString (sessionKey(), true);
        int tunerWrites = 0;
        {
            const auto begun = command (ops, "batch_begin", object ({ { "name", "Beat tempo and key" } }));
            check (ok (begun), "batch_begin {name:'Beat tempo and key'} ok" + why (begun));
            const auto tempoSet = command (ops, "set_tempo", object ({ { "bpm", 88 } }));
            check (ok (tempoSet), "set_tempo 88 inside the batch ok" + why (tempoSet));
            for (const auto& t : tuners)
            {
                const std::pair<int, double> writes[] = { { 0, (double) kF / 11.0 }, { 1, (double) kMinor / 2.0 } };
                const float now[] = { t.key, t.scale };
                const float want[] = { (float) kF, (float) kMinor };
                for (const auto& [paramIndex, value] : writes)
                {
                    if (std::abs (now[paramIndex] - want[paramIndex]) < 1.0e-3)
                        continue;   // already there: acceptSuggestion writes nothing
                    const auto set = command (ops, "set_plugin_param", object ({ { "trackId", t.lane }, { "index", t.index },
                                                                                 { "paramIndex", paramIndex }, { "value", value } }));
                    check (ok (set), String (t.label) + ": set_plugin_param " + String (paramIndex) + " inside the batch ok" + why (set));
                    ++tunerWrites;
                }
            }
            const auto ended = command (ops, "batch_end");
            check (ok (ended), "batch_end ok" + why (ended));
        }
        check (tunerWrites >= 2, "the template's tuners were not already in F minor, so the batch wrote to both (" + String (tunerWrites) + " writes)");
        check (depth() == depthBeforeAccept + 1,
               "tempo and tuner key are ONE undo step (" + String (depth() - depthBeforeAccept) + " added)");
        check (std::abs (tempoNow() - 88.0) < 1.0e-3, "the song is at 88 BPM (" + String (tempoNow(), 3) + ")");
        for (const auto& t : tuners)
            check (tunerReads (t, (float) kF, (float) kMinor), String (t.label) + "'s AutoTune reads back F minor");
        clipIsUntouched ("after set_tempo 88");

        const auto keySet = command (ops, "set_key", object ({ { "tonic", "F" }, { "mode", "minor" } }));
        check (ok (keySet), "set_key F minor after the batch ok" + why (keySet));
        check (depth() == depthBeforeAccept + 1, "set_key adds no undo step: the project key is a preference");
        check (sessionKey().getProperty ("tonic", var()).toString() == "F" && sessionKey().getProperty ("mode", var()).toString() == "minor"
                   && (bool) sessionKey().getProperty ("explicit", false),
               "the snapshot's session.key is F minor and explicit (was " + keyBeforeAccept + ")");

        // One undo: tempo and tuner together. The project key stays.
        const auto undoAccept = command (ops, "undo");
        check (ok (undoAccept), "undo after accepting ok" + why (undoAccept));
        check (std::abs (tempoNow() - tempoBefore) < 1.0e-3, "ONE undo puts the tempo back (" + String (tempoNow(), 3) + ", was " + String (tempoBefore, 3) + ")");
        for (const auto& t : tuners)
            check (tunerReads (t, t.key, t.scale), "...and " + String (t.label) + "'s AutoTune Key and Scale back, in the same step");
        check (sessionKey().getProperty ("tonic", var()).toString() == "F" && sessionKey().getProperty ("mode", var()).toString() == "minor"
                   && (bool) sessionKey().getProperty ("explicit", false),
               "...and the project key stays F minor, explicit");
        check (clipCount (ops, beat) == 1, "...and the beat is still there");
        clipIsUntouched ("after undoing the tempo");

        // A second undo removes the imported beat.
        const auto undoImport = command (ops, "undo");
        check (ok (undoImport) && clipCount (ops, beat) == 0, "a second undo removes the imported beat" + why (undoImport));

        // Redo twice: the beat, then tempo and tuner together.
        const auto redoImport = command (ops, "redo");
        check (ok (redoImport) && clipCount (ops, beat) == 1 && std::abs (tempoNow() - tempoBefore) < 1.0e-3,
               "redo brings the beat back and nothing else" + why (redoImport));
        const auto redoAccept = command (ops, "redo");
        check (ok (redoAccept) && std::abs (tempoNow() - 88.0) < 1.0e-3 && tunerReads (tuners[0], (float) kF, (float) kMinor)
                   && tunerReads (tuners[1], (float) kF, (float) kMinor),
               "a second redo restores 88 BPM and F minor on both tuners" + why (redoAccept));
        clipIsUntouched ("after redo");

        // session.key.explicit survives a new project only as far as that project: a
        // fresh song is back to "nobody has said".
        {
            const auto fresh = command (ops, "new_project", object ({ { "template", "vocal" } }));
            check (ok (fresh) && ! (bool) sessionKey().getProperty ("explicit", true),
                   "a new song starts with session.key.explicit false again" + why (fresh));
        }

        // Optional, for whoever wants numbers: MOSH_BEAT_ANALYSIS_TIME_FILES is a
        // colon-separated list of audio files. Each is imported and the command timed
        // (best of five, wall clock, on this thread). It prints; it checks nothing.
        const auto timeFiles = juce::StringArray::fromTokens (
            juce::SystemStats::getEnvironmentVariable ("MOSH_BEAT_ANALYSIS_TIME_FILES", {}), ":", "");
        for (const auto& path : timeFiles)
        {
            if (path.trim().isEmpty()) continue;
            const auto made2 = command (ops, "new_project", object ({ { "template", "vocal" } }));
            const auto timedImport = command (ops, "import_clip", object ({ { "file", path.trim() },
                                                                            { "trackId", dataOf (made2).getProperty ("beatTrackId", var()) },
                                                                            { "startSeconds", 0 } }));
            const auto timedId = dataOf (timedImport).getProperty ("clipId", var()).toString();
            if (timedId.isEmpty()) { std::cout << "BEAT-KEY timing: could not import " << path << std::endl; continue; }
            double bestAnalysis = 1.0e9, bestBpm = 1.0e9;
            var last;
            for (int run = 0; run < 5; ++run)
            {
                auto t0 = std::chrono::steady_clock::now();
                last = command (ops, "detect_clip_analysis", object ({ { "clipId", timedId } }));
                auto t1 = std::chrono::steady_clock::now();
                command (ops, "detect_clip_bpm", object ({ { "clipId", timedId } }));
                auto t2 = std::chrono::steady_clock::now();
                bestAnalysis = std::min (bestAnalysis, std::chrono::duration<double, std::milli> (t1 - t0).count());
                bestBpm      = std::min (bestBpm, std::chrono::duration<double, std::milli> (t2 - t1).count());
            }
            std::cout << "BEAT-KEY timing: " << juce::File (path.trim()).getFileName() << "  detect_clip_analysis "
                      << bestAnalysis << " ms, detect_clip_bpm " << bestBpm << " ms  -> "
                      << juce::JSON::toString (dataOf (last), true) << std::endl;
        }
        if (! timeFiles.isEmpty())
            command (ops, "new_project", object ({ { "template", "vocal" } }));
    }
}
} // namespace mosh
