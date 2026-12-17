// "Mosh Tuned Lead v0" — the engine-linked proof that Mosh AutoTune works as a
// track-chain preset stage. VocalPresetSelfTest.cpp proves the preset mechanism itself
// (transactions, ownership, failure, persistence) on "Mosh Clean Lead v0"; this file
// only adds what a third processor and a second bundled preset need:
//
//   TABLE   the pinned moshAutoTune row in TrackPreset.h matches the linked plugin.
//   APPLY   the bundled preset lands as AutoTune -> high-pass -> compressor, reads back
//           in the file's own units, is one undo step, and does not duplicate.
//   KEY     applying a preset keeps an AutoTune's Key and Scale, updates that same plugin
//           in place, never adds a second tuner, and is one undo step (2026-12-14).
//   DETUNE  the same holds for its Detune (2026-12-15): kept on a tuner that is there, taken
//           from the file by a new one, 0 from a file written before presets had it.
//
// The AutoTune DSP itself is covered by tests/test_retune_*.cpp and by SelfTest.cpp's
// "Mosh AutoTune: pitch correction through the plugin" section. None of this is a
// listening test.
#include "TunedLeadPresetSelfTest.h"
#include "engine/MoshEngine.h"
#include "moshops/MoshOps.h"
#include "moshops/TrackPresetEngine.h"
#include "plugins/moshfx/MoshFxPlugins.h"
#include "state/Ids.h"

namespace mosh
{
namespace
{
using juce::String;
using juce::var;
using namespace trackpreset;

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
    if (! args.isVoid())
        value->setProperty ("args", args);
    return ops.execute (var (value));
}

bool ok (const var& result)        { return (bool) result.getProperty ("ok", false); }
var dataOf (const var& result)     { return result.getProperty ("data", var()); }
String errorOf (const var& result) { return result.getProperty ("error", var()).toString(); }

std::vector<te::Plugin*> ownedPlugins (MoshEngine& eng, const String& trackId, const String& presetId)
{
    std::vector<te::Plugin*> owned;
    if (auto* track = te::findAudioTrackForID (eng.edit(), te::EditItemID::fromString (trackId)))
        for (auto* p : track->pluginList.getPlugins())
            if (p != nullptr && isOwnedBy (*p, presetId))
                owned.push_back (p);
    return owned;
}

/** Empty when the live owned group on the track is exactly the preset, in order. */
String liveGroupMismatch (MoshEngine& eng, const String& trackId, const TrackPreset& preset)
{
    const auto owned = ownedPlugins (eng, trackId, preset.id);
    if (owned.size() != preset.stages.size())
        return "owned plugin count is " + String ((int) owned.size());
    for (size_t i = 0; i < owned.size(); ++i)
        if (auto why = stageMismatch (*owned[i], preset.stages[i]); why.isNotEmpty())
            return "stage " + String ((int) i) + ": " + why;
    return {};
}

// Every AutoTune parameter away from its default, so a value that silently stayed at the
// default cannot pass.
const char* const kAutoTuneProbeJson = R"json({
  "kind": "mosh.track-chain", "schema": 3,
  "id": "selftest.autotune-probe", "revision": 3, "name": "AutoTune Probe",
  "provenance": { "origin": "selftest" }, "validation": { "listening": "not-run" },
  "target": { "trackType": "audio" },
  "stages": [
    { "processor": "moshAutoTune", "state": {}, "bypassed": false,
      "params": {
        "root":      { "value": 9,   "unit": "semitones above C" },
        "scale":     { "value": 2,   "unit": "scale index" },
        "retune":    { "value": 12,  "unit": "ms" },
        "amount":    { "value": 75,  "unit": "%" },
        "range":     { "value": 200, "unit": "cents" },
        "mix":       { "value": 50,  "unit": "%" },
        "output":    { "value": -3,  "unit": "dB" },
        "glide":     { "value": 25,  "unit": "%" },
        "lookahead": { "value": 6,   "unit": "ms" },
        "detune":    { "value": -20, "unit": "cents" } } }
  ] })json";

/** The same preset as a build before 2026-12-15 wrote it: schema 2, no detune. */
String probeBeforeDetune()
{
    auto doc = juce::JSON::parse (String (kAutoTuneProbeJson));
    doc.getDynamicObject()->setProperty ("schema", 2);
    doc.getDynamicObject()->setProperty ("id", "selftest.autotune-old");
    doc["stages"][0]["params"].getDynamicObject()->removeProperty ("detune");
    return juce::JSON::toString (doc);
}
} // namespace

void runTunedLeadPresetSelfTest (MoshEngine& eng, MoshOps& ops, const VocalPresetSelfTestCallbacks& cb)
{
    auto section = [&cb] (const char* name)                  { cb.section (String (juce::CharPointer_UTF8 (name))); };
    auto check = [&cb] (bool condition, const String& message) { cb.check (condition, message); };

    // ── TABLE ────────────────────────────────────────────────────────────────────────
    section ("TUNED-PRESET TABLE: the pinned AutoTune row matches the linked plugin");
    {
        const auto probe = parseTrackPresetText (kAutoTuneProbeJson);
        check (probe.ok, "the all-non-default AutoTune probe parses" + (probe.ok ? String() : " -- " + probe.error));
        if (probe.ok)
        {
            const auto& stage = probe.preset.stages[0];
            const bool remap = eng.engine().getEngineBehaviour().arePluginsRemappedWhenTempoChanges();
            auto& um = eng.edit().getUndoManager();
            const int actionsBefore = um.getNumActionsInCurrentTransaction();
            auto plugin = eng.edit().getPluginCache().createNewPlugin (makeStageState (probe.preset, 0, remap));
            check (plugin != nullptr, "moshAutoTune instantiates from preset state");
            if (plugin != nullptr)
            {
                check (um.getNumActionsInCurrentTransaction() == actionsBefore,
                       "moshAutoTune is created without a single undoable action");
                check (dynamic_cast<MoshAutoTunePlugin*> (plugin.get()) != nullptr, "the stage is the real Mosh AutoTune plugin");
                check (plugin->getNumAutomatableParameters() == stage.processor->numParams,
                       "moshAutoTune has exactly the " + String (stage.processor->numParams) + " parameters the table pins (found "
                           + String (plugin->getNumAutomatableParameters()) + ")");
                for (int i = 0; i < juce::jmin (stage.processor->numParams, plugin->getNumAutomatableParameters()); ++i)
                {
                    const auto& spec = stage.processor->params[i];
                    auto param = plugin->getAutomatableParameter (i);
                    const auto range = param->getValueRange();
                    check (param->paramID == spec.id,
                           "moshAutoTune parameter " + String (i) + " id is '" + spec.id + "' (plugin: '" + param->paramID + "')");
                    check (range.getStart() == spec.nativeMin && range.getEnd() == spec.nativeMax,
                           String ("moshAutoTune '") + spec.id + "' range is " + String (spec.nativeMin) + ".." + String (spec.nativeMax)
                               + " (plugin: " + String (range.getStart()) + ".." + String (range.getEnd()) + ")");
                    check (plugin->state.hasProperty (juce::Identifier (spec.stateProp)),
                           String ("moshAutoTune '") + spec.id + "' is saved under '" + spec.stateProp + "'");
                }
                const auto why = stageMismatch (*plugin, stage);
                check (why.isEmpty(), "moshAutoTune created from preset state reads back every probe value"
                                          + (why.isEmpty() ? String() : " -- " + why));
            }
        }
    }

    // ── APPLY ────────────────────────────────────────────────────────────────────────
    section ("TUNED-PRESET APPLY: AutoTune, high-pass, compressor as one undoable chain");
    {
        String presetFile;
        {
            const auto listed = command (ops, "list_presets", object ({ { "plugin", kLibraryKey } }));
            const auto presets = dataOf (listed).getProperty ("presets", var()); // hold the var: its array must outlive the loop
            if (auto* arr = presets.getArray())
                for (auto& p : *arr)
                    if (p.getProperty ("name", var()).toString() == "mosh-tuned-lead-v0"
                        && p.getProperty ("source", var()).toString() == "bundled")
                        presetFile = p.getProperty ("file", var()).toString();
        }
        check (presetFile.isNotEmpty(), "the bundled track-chain library lists mosh-tuned-lead-v0");
        const auto parsed = parseTrackPresetText (juce::File (presetFile).loadFileAsString());
        check (parsed.ok, "the bundled tuned preset passes schema validation" + (parsed.ok ? String() : " -- " + parsed.error));
        if (presetFile.isEmpty() || ! parsed.ok)
            return;
        const auto& preset = parsed.preset;

        const auto created = command (ops, "create_track", object ({ { "name", "Tuned Vox" } }));
        const auto vox = dataOf (created).getProperty ("trackId", var()).toString();
        check (ok (created) && vox.isNotEmpty(), "audio track for the tuned preset created");

        auto apply = [&] { return command (ops, "apply_track_preset", object ({ { "trackId", vox }, { "file", presetFile } })); };
        const auto applied = apply();
        check (ok (applied), "apply_track_preset (tuned lead) ok" + (ok (applied) ? String() : " -- " + errorOf (applied)));
        check ((bool) dataOf (applied).getProperty ("changed", false), "first application reports changed:true");

        // Order, straight from the live plugin list.
        const auto owned = ownedPlugins (eng, vox, preset.id);
        check (owned.size() == 3, "the preset owns three plugins on the track (found " + String ((int) owned.size()) + ")");
        if (owned.size() == 3)
        {
            check (owned[0]->getPluginType() == "moshAutoTune", "stage 1 is Mosh AutoTune (it hears the voice first)");
            check (owned[1]->getPluginType() == "lowpass", "stage 2 is the high-pass filter");
            check (owned[2]->getPluginType() == "compressor", "stage 3 is the compressor");
        }
        const auto mismatch = liveGroupMismatch (eng, vox, preset);
        check (mismatch.isEmpty(), "every live parameter holds the preset's value" + (mismatch.isEmpty() ? String() : " -- " + mismatch));

        // Readback in the file's own units: a percentage comes back as a percentage.
        {
            const auto stages = dataOf (applied).getProperty ("stages", var());
            double amount = -1.0, lookahead = -1.0;
            String amountUnit;
            if (stages.size() == 3)
            {
                const auto params = stages[0].getProperty ("params", var());
                if (auto* arr = params.getArray())
                    for (auto& p : *arr)
                    {
                        const auto id = p.getProperty ("id", var()).toString();
                        if (id == "amount")
                        {
                            amount = (double) p.getProperty ("value", -1.0);
                            amountUnit = p.getProperty ("unit", var()).toString();
                        }
                        if (id == "lookahead")
                            lookahead = (double) p.getProperty ("value", -1.0);
                    }
            }
            check (std::abs (amount - 100.0) < 1.0e-3 && amountUnit == "%", "AutoTune amount reads back as 100 %");
            check (std::abs (lookahead) < 1.0e-6, "AutoTune look-ahead reads back as 0 ms (safe to sing through)");
        }

        const auto again = apply();
        check (ok (again) && ! (bool) dataOf (again).getProperty ("changed", true),
               "re-applying the untouched preset is a no-op");
        check (ownedPlugins (eng, vox, preset.id).size() == 3, "re-applying does not duplicate the chain");

        check (ok (command (ops, "undo")), "undo ok");
        check (ownedPlugins (eng, vox, preset.id).empty(), "ONE undo removes all three stages");
        check (ok (command (ops, "redo")), "redo ok");
        const auto afterRedo = liveGroupMismatch (eng, vox, preset);
        check (afterRedo.isEmpty(), "redo restores the chain with its values" + (afterRedo.isEmpty() ? String() : " -- " + afterRedo));
    }

    // ── KEY ──────────────────────────────────────────────────────────────────────────
    // The owner's rule (2026-12-14): applying a preset never changes an AutoTune's Key or
    // Scale. The tuner already on the track is kept (same plugin, same item id) and the
    // preset's other AutoTune settings land on it in place; a second tuner is never added.
    // A real edit (a rename) is made the newest undo step before each apply, so a phantom
    // step, or an apply that took the rename along, would show in the step count.
    section ("TUNED-PRESET KEY: applying a preset keeps the AutoTune key and scale, in place, one undo step");
    {
        auto bundled = [&] (const char* stem)
        {
            const auto listed = command (ops, "list_presets", object ({ { "plugin", kLibraryKey } }));
            const auto presets = dataOf (listed).getProperty ("presets", var());
            if (auto* arr = presets.getArray())
                for (auto& p : *arr)
                    if (p.getProperty ("name", var()).toString() == stem && p.getProperty ("source", var()).toString() == "bundled")
                        return p.getProperty ("file", var()).toString();
            return String();
        };
        const auto tunedFile = bundled ("mosh-tuned-lead-v0");
        const auto cleanFile = bundled ("mosh-clean-lead-v0");
        check (tunedFile.isNotEmpty() && cleanFile.isNotEmpty(), "KEY: both bundled vocal presets are listed");
        if (tunedFile.isEmpty() || cleanFile.isEmpty())
            return;

        auto& um = eng.edit().getUndoManager();
        auto steps = [&] { return um.getUndoDescriptions().size(); };
        auto trackOf = [&] (const String& id) { return te::findAudioTrackForID (eng.edit(), te::EditItemID::fromString (id)); };
        auto tuners = [&] (const String& id)
        {
            std::vector<te::Plugin*> out;
            if (auto* t = trackOf (id))
                for (auto* p : t->pluginList.getPlugins())
                    if (p != nullptr && p->getPluginType() == kTunerType)
                        out.push_back (p);
            return out;
        };
        auto value = [] (te::Plugin* p, const char* id)
        {
            auto q = p != nullptr ? p->getAutomatableParameterByID (id) : nullptr;
            return q != nullptr ? q->getCurrentValue() : -999.0f;
        };
        auto near = [] (float a, float b) { return std::abs (a - b) < 1.0e-3f; };
        auto indexOf = [&] (const String& id, te::Plugin* p) { auto* t = trackOf (id); return t != nullptr ? t->pluginList.indexOf (p) : -1; };
        // set_plugin_param takes a normalised value; these are the AutoTune ranges (TrackPreset.h).
        auto setParam = [&] (const String& id, te::Plugin* p, int paramIndex, float norm)
        {
            return ok (command (ops, "set_plugin_param", object ({ { "trackId", id }, { "index", indexOf (id, p) },
                                                                    { "paramIndex", paramIndex }, { "value", norm } })));
        };
        auto setKey = [&] (const String& id, te::Plugin* p, int root, int scale)
        {
            return setParam (id, p, 0, (float) root / 11.0f) && setParam (id, p, 1, (float) scale / 2.0f);
        };
        auto retuneNorm = [] (float ms) { return (ms - 5.0f) / 245.0f; };
        auto rename = [&] (const String& id, const String& name)
        {
            return ok (command (ops, "rename_track", object ({ { "trackId", id }, { "name", name } })));
        };
        auto apply = [&] (const String& id, const String& file)
        {
            return command (ops, "apply_track_preset", object ({ { "trackId", id }, { "file", file } }));
        };
        auto newTrack = [&] (const String& name)
        {
            return dataOf (command (ops, "create_track", object ({ { "name", name } }))).getProperty ("trackId", var()).toString();
        };
        auto loadTuner = [&] (const String& id) -> te::Plugin*
        {
            const auto loaded = command (ops, "load_builtin", object ({ { "trackId", id }, { "type", kTunerType }, { "index", 0 } }));
            if (! ok (loaded)) return nullptr;
            const auto list = tuners (id);
            return list.size() == 1 ? list[0] : nullptr;
        };
        auto tagOf = [] (te::Plugin* p) { return p != nullptr ? p->state.getProperty (ids::moshPresetId).toString() : String ("<none>"); };
        auto keyKept = [] (const var& result, int root, int scale)
        {
            const auto d = dataOf (result);
            const auto k = d.getProperty ("keyKept", var());
            return (bool) d.getProperty ("tunerKept", false) && (int) k.getProperty ("root", -1) == root
                && (int) k.getProperty ("scale", -1) == scale;
        };
        auto chainOf = [&] (const String& id)
        {
            juce::StringArray out;
            if (auto* t = trackOf (id))
                for (auto* p : t->pluginList.getPlugins())
                    if (p != nullptr && (p->getPluginType() == kTunerType || p->getPluginType() == "lowpass" || p->getPluginType() == "compressor"))
                        out.add (p->getPluginType() + "@" + p->state.getProperty (ids::moshPresetId).toString());
            return out.joinIntoString (",");
        };
        const String tunedChain = "moshAutoTune@mosh.tuned-lead,lowpass@mosh.tuned-lead,compressor@mosh.tuned-lead";

        // K1: a keyed Tuned Lead re-applied is a no-op.
        const auto k1 = newTrack ("Key K1");
        check (ok (apply (k1, tunedFile)) && tuners (k1).size() == 1, "K1: Tuned Lead applied, one AutoTune");
        auto* k1Tuner = tuners (k1).empty() ? nullptr : tuners (k1)[0];
        check (setKey (k1, k1Tuner, 5, 2) && near (value (k1Tuner, "root"), 5.0f) && near (value (k1Tuner, "scale"), 2.0f),
               "K1: the AutoTune is set to F minor");
        check (rename (k1, "Key K1 named"), "K1: a real edit is the newest step");
        {
            const auto before = steps();
            const auto again = apply (k1, tunedFile);
            check (ok (again) && ! (bool) dataOf (again).getProperty ("changed", true),
                   "K1: re-applying Tuned Lead over a keyed Tuned Lead is a no-op (changed:false)"
                       + (ok (again) ? String() : " -- " + errorOf (again)));
            check (steps() == before, "K1: ...with no new undo step");
            check (tuners (k1).size() == 1 && tuners (k1)[0] == k1Tuner, "K1: ...the same single AutoTune");
            check (near (value (k1Tuner, "root"), 5.0f) && near (value (k1Tuner, "scale"), 2.0f), "K1: ...still F minor");
            check (keyKept (again, 5, 2), "K1: the result reports tunerKept and keyKept {5, 2}");
        }

        // K2: the other settings move back, the key stays, one undo step.
        check (setParam (k1, k1Tuner, 2, retuneNorm (100.0f)) && near (value (k1Tuner, "retune"), 100.0f), "K2: retune moved to 100 ms");
        check (rename (k1, "Key K2 named"), "K2: a real edit is the newest step");
        {
            const auto before = steps();
            const auto itemId = k1Tuner->itemID;
            const auto applied = apply (k1, tunedFile);
            check (ok (applied) && (bool) dataOf (applied).getProperty ("changed", false),
                   "K2: re-applying over the edited Tuned Lead changes it" + (ok (applied) ? String() : " -- " + errorOf (applied)));
            const auto list = tuners (k1);
            check (list.size() == 1 && list[0]->itemID == itemId, "K2: the same AutoTune (same item id), and only one");
            auto* t = list.empty() ? nullptr : list[0];
            check (near (value (t, "root"), 5.0f) && near (value (t, "scale"), 2.0f), "K2: the key is still F minor");
            check (near (value (t, "retune"), 40.0f), "K2: retune is back to the preset's 40 ms");
            check (chainOf (k1) == tunedChain, "K2: three owned stages, AutoTune first (" + chainOf (k1) + ")");
            check (steps() == before + 1, "K2: exactly one new undo step");
            check (keyKept (applied, 5, 2), "K2: the result reports the kept key");
            check (ok (command (ops, "undo")), "K2: undo ok");
            t = tuners (k1).empty() ? nullptr : tuners (k1)[0];
            check (tuners (k1).size() == 1 && near (value (t, "retune"), 100.0f) && near (value (t, "root"), 5.0f)
                       && near (value (t, "scale"), 2.0f),
                   "K2: one undo brings back retune 100 with F minor");
            check (trackOf (k1) != nullptr && trackOf (k1)->getName() == "Key K2 named", "K2: ...and not the rename before it");
            check (ok (command (ops, "redo")), "K2: redo ok");
            t = tuners (k1).empty() ? nullptr : tuners (k1)[0];
            check (tuners (k1).size() == 1 && near (value (t, "retune"), 40.0f) && near (value (t, "root"), 5.0f),
                   "K2: redo brings back 40 ms, still F minor");
        }

        // K3: the user's own AutoTune is taken over, not doubled.
        const auto k3 = newTrack ("Key K3");
        auto* k3Tuner = loadTuner (k3);
        check (k3Tuner != nullptr && tagOf (k3Tuner).isEmpty(), "K3: the user's own (untagged) AutoTune is on the track");
        check (setKey (k3, k3Tuner, 2, 1) && setParam (k3, k3Tuner, 2, retuneNorm (12.0f)), "K3: set to D major, retune 12 ms");
        check (rename (k3, "Key K3 named"), "K3: a real edit is the newest step");
        {
            const auto before = steps();
            const auto itemId = k3Tuner != nullptr ? k3Tuner->itemID : te::EditItemID();
            const auto applied = apply (k3, tunedFile);
            check (ok (applied), "K3: Tuned Lead applies" + (ok (applied) ? String() : " -- " + errorOf (applied)));
            const auto list = tuners (k3);
            auto* t = list.empty() ? nullptr : list[0];
            check (list.size() == 1 && t->itemID == itemId, "K3: still ONE AutoTune, the user's (same item id)");
            check (tagOf (t) == "mosh.tuned-lead" && (int) t->state.getProperty (ids::moshPresetStage, -1) == 0,
                   "K3: it is now tagged as Tuned Lead's stage 0");
            check (near (value (t, "root"), 2.0f) && near (value (t, "scale"), 1.0f), "K3: still D major");
            check (near (value (t, "retune"), 40.0f) && near (value (t, "amount"), 1.0f) && near (value (t, "glide"), 1.0f)
                       && near (value (t, "lookahead"), 0.0f),
                   "K3: every other AutoTune value is the file's");
            check (chainOf (k3) == tunedChain, "K3: high-pass and compressor right after it (" + chainOf (k3) + ")");
            {
                auto* track = trackOf (k3);
                const int at = track != nullptr ? track->pluginList.indexOf (t) : -1;
                auto plugins = track != nullptr ? track->pluginList.getPlugins() : juce::ReferenceCountedArray<te::Plugin>();
                check (at >= 0 && at + 2 < plugins.size() && plugins[at + 1]->getPluginType() == "lowpass"
                           && plugins[at + 2]->getPluginType() == "compressor",
                       "K3: ...immediately after it in the plugin list");
            }
            check (steps() == before + 1, "K3: one undo step");
            check (keyKept (applied, 2, 1), "K3: the result reports the kept key");
            check (ok (command (ops, "undo")), "K3: undo ok");
            t = tuners (k3).empty() ? nullptr : tuners (k3)[0];
            check (tuners (k3).size() == 1 && tagOf (t).isEmpty() && near (value (t, "retune"), 12.0f)
                       && near (value (t, "root"), 2.0f) && chainOf (k3) == "moshAutoTune@",
                   "K3: one undo restores the untagged tuner at 12 ms with no high-pass or compressor (" + chainOf (k3) + ")");
            check (ok (command (ops, "redo")) && chainOf (k3) == tunedChain, "K3: redo takes it over again");
        }

        // K4: a preset WITH an AutoTune (every value off its default, its own key A minor)
        // over a keyed Tuned Lead: F minor stays, every other probe value lands.
        const auto probeFile = eng.sessionDir().getChildFile ("selftest-autotune-probe.json");
        check (probeFile.replaceWithText (kAutoTuneProbeJson), "K4: the AutoTune probe preset is written in the session dir");
        const auto k4 = newTrack ("Key K4");
        check (ok (apply (k4, tunedFile)), "K4: Tuned Lead applied");
        auto* k4Tuner = tuners (k4).empty() ? nullptr : tuners (k4)[0];
        check (setKey (k4, k4Tuner, 5, 2) && setParam (k4, k4Tuner, 9, 0.575f) && near (value (k4Tuner, "detune"), 15.0f),
               "K4: set to F minor, detuned +15 cents");
        check (rename (k4, "Key K4 named"), "K4: a real edit is the newest step");
        {
            const auto before = steps();
            const auto itemId = k4Tuner != nullptr ? k4Tuner->itemID : te::EditItemID();
            const auto applied = apply (k4, probeFile.getFullPathName());
            check (ok (applied), "K4: the probe preset applies" + (ok (applied) ? String() : " -- " + errorOf (applied)));
            const auto list = tuners (k4);
            auto* t = list.empty() ? nullptr : list[0];
            check (list.size() == 1 && t->itemID == itemId, "K4: one AutoTune, the same plugin");
            check (near (value (t, "root"), 5.0f) && near (value (t, "scale"), 2.0f), "K4: F minor is kept (the file says A minor)");
            check (near (value (t, "detune"), 15.0f), "K4: the +15 cents detune is kept (the file says -20)");
            check ((int) dataOf (applied).getProperty ("keyKept", var()).getProperty ("detune", -999) == 15, "K4: keyKept reports the kept detune");
            check (near (value (t, "retune"), 12.0f) && near (value (t, "amount"), 0.75f) && near (value (t, "range"), 200.0f)
                       && near (value (t, "mix"), 0.5f) && near (value (t, "output"), -3.0f) && near (value (t, "glide"), 0.25f)
                       && near (value (t, "lookahead"), 6.0f),
                   "K4: every other probe value lands on the kept tuner (look-ahead 6 ms included)");
            check (tagOf (t) == "selftest.autotune-probe", "K4: the kept tuner is the probe's now");
            check (chainOf (k4) == "moshAutoTune@selftest.autotune-probe", "K4: Tuned Lead's other stages are replaced (" + chainOf (k4) + ")");
            check (steps() == before + 1, "K4: one undo step");
            check (ok (command (ops, "undo")) && chainOf (k4) == tunedChain && near (value (tuners (k4)[0], "retune"), 40.0f)
                       && near (value (tuners (k4)[0], "root"), 5.0f),
                   "K4: one undo brings Tuned Lead back, still F minor");
        }

        // K5: a preset WITHOUT an AutoTune. The user's own tuner stays exactly as it was;
        // a Tuned Lead's (preset-tagged) tuner goes with the rest of the old preset.
        const auto k5 = newTrack ("Key K5");
        auto* k5Tuner = loadTuner (k5);
        check (k5Tuner != nullptr && setKey (k5, k5Tuner, 2, 1) && setParam (k5, k5Tuner, 2, retuneNorm (12.0f)),
               "K5: the user's own AutoTune, D major, retune 12 ms");
        {
            auto snapshotOf = [] (te::Plugin* p)
            {
                juce::StringArray out;
                for (int i = 0; p != nullptr && i < p->getNumAutomatableParameters(); ++i)
                    out.add (String (p->getAutomatableParameter (i)->getCurrentValue(), 5));
                out.add (p != nullptr && p->isEnabled() ? "on" : "off");
                out.add (p != nullptr ? p->state.getProperty (ids::moshPresetId).toString() : String ("-"));
                return out.joinIntoString ("|");
            };
            const auto was = snapshotOf (k5Tuner);
            const auto itemId = k5Tuner != nullptr ? k5Tuner->itemID : te::EditItemID();
            check (rename (k5, "Key K5 named"), "K5: a real edit is the newest step");
            const auto before = steps();
            const auto applied = apply (k5, cleanFile);
            const auto list = tuners (k5);
            check (ok (applied) && list.size() == 1 && list[0]->itemID == itemId && snapshotOf (list[0]) == was,
                   "K5: Clean Lead leaves the user's AutoTune untouched (every value, untagged)");
            check (! (bool) dataOf (applied).getProperty ("tunerKept", true), "K5: tunerKept is false (the preset has no AutoTune)");
            check (chainOf (k5) == "moshAutoTune@,lowpass@mosh.clean-lead,compressor@mosh.clean-lead", "K5: Clean goes after it (" + chainOf (k5) + ")");
            check (steps() == before + 1, "K5: one undo step");

            check (rename (k1, "Key K5 on K1"), "K5: a real edit on the Tuned Lead track");
            const auto before2 = steps();
            const auto clean = apply (k1, cleanFile);
            check (ok (clean) && tuners (k1).empty() && chainOf (k1) == "lowpass@mosh.clean-lead,compressor@mosh.clean-lead",
                   "K5: Clean Lead over a tagged Tuned Lead removes its AutoTune (" + chainOf (k1) + ")");
            check (steps() == before2 + 1, "K5: one undo step");
            check (ok (command (ops, "undo")) && chainOf (k1) == tunedChain && near (value (tuners (k1)[0], "root"), 5.0f),
                   "K5: undo brings the keyed Tuned Lead back");
        }

        // K6 (and part B): a NEWLY inserted tuner takes the file's key, unless the song has an
        // explicit key, which wins. The song key is a project preference; it is restored after.
        {
            auto node = eng.edit().state.getChildWithName (ids::MOSH_PROJECT);
            const bool hadTonic = node.hasProperty (ids::musicalTonic), hadMode = node.hasProperty (ids::musicalMode);
            const auto oldTonic = node.getProperty (ids::musicalTonic), oldMode = node.getProperty (ids::musicalMode);
            if (node.isValid()) { node.removeProperty (ids::musicalTonic, nullptr); node.removeProperty (ids::musicalMode, nullptr); }

            const auto k6 = newTrack ("Key K6");
            check (ok (apply (k6, tunedFile)) && tuners (k6).size() == 1 && near (value (tuners (k6)[0], "root"), 0.0f)
                       && near (value (tuners (k6)[0], "scale"), 0.0f),
                   "K6: with no song key a fresh Tuned Lead's tuner is the file's C Chromatic");
            check (ok (command (ops, "set_key", object ({ { "tonic", "F" }, { "mode", "minor" } }))), "K6: the song key is set to F minor");
            const auto k6b = newTrack ("Key K6b");
            const auto applied = apply (k6b, tunedFile);
            check (ok (applied) && tuners (k6b).size() == 1 && near (value (tuners (k6b)[0], "root"), 5.0f)
                       && near (value (tuners (k6b)[0], "scale"), 2.0f),
                   "K6: with an explicit song key a NEWLY inserted tuner takes it (F minor)");
            check (! (bool) dataOf (applied).getProperty ("tunerKept", true), "K6: ...and it is not a kept tuner");
            check (ok (command (ops, "set_key", object ({ { "tonic", "D" }, { "mode", "major" } }))), "K6: song key moves to D major");
            check (ok (apply (k6b, tunedFile)) && near (value (tuners (k6b)[0], "root"), 5.0f),
                   "K6: re-applying does not move a tuner's key to the new song key (the key is kept)");

            node = eng.edit().state.getChildWithName (ids::MOSH_PROJECT);
            if (hadTonic) node.setProperty (ids::musicalTonic, oldTonic, nullptr); else node.removeProperty (ids::musicalTonic, nullptr);
            if (hadMode) node.setProperty (ids::musicalMode, oldMode, nullptr); else node.removeProperty (ids::musicalMode, nullptr);
        }

        // K7: a bypassed tuner of the user's is enabled by a preset whose stage is not bypassed.
        const auto k7 = newTrack ("Key K7");
        auto* k7Tuner = loadTuner (k7);
        check (k7Tuner != nullptr && ok (command (ops, "bypass_plugin", object ({ { "trackId", k7 }, { "index", indexOf (k7, k7Tuner) },
                                                                                   { "bypassed", true } })))
                   && ! k7Tuner->isEnabled(),
               "K7: the user's AutoTune is bypassed");
        {
            const auto applied = apply (k7, tunedFile);
            const auto list = tuners (k7);
            check (ok (applied) && list.size() == 1 && list[0] == k7Tuner && k7Tuner->isEnabled(),
                   "K7: Tuned Lead enables the kept tuner (the preset's stage is not bypassed)");
            check (ok (command (ops, "undo")) && ! k7Tuner->isEnabled(), "K7: undo bypasses it again");
        }

        // K8: automation on the kept tuner's retune: that parameter is skipped and named.
        const auto k8 = newTrack ("Key K8");
        auto* k8Tuner = loadTuner (k8);
        check (k8Tuner != nullptr
                   && ok (command (ops, "add_automation_point", object ({ { "trackId", k8 }, { "pluginIndex", indexOf (k8, k8Tuner) },
                                                                           { "paramIndex", 2 }, { "time", 0.0 }, { "value", 0.5 } }))),
               "K8: the user's AutoTune has a retune automation point");
        {
            const auto before = steps();
            const auto applied = apply (k8, tunedFile);
            const auto skipped = dataOf (applied).getProperty ("skipped", var());
            check (ok (applied), "K8: the apply is not refused" + (ok (applied) ? String() : " -- " + errorOf (applied)));
            check (skipped.size() == 1 && skipped[0].toString() == "retune", "K8: the result names the skipped parameter (retune)");
            auto retune = k8Tuner != nullptr ? k8Tuner->getAutomatableParameterByID ("retune") : nullptr;
            check (retune != nullptr && retune->hasAutomationPoints(), "K8: the automation is still there");
            check (tuners (k8).size() == 1 && near (value (k8Tuner, "glide"), 1.0f) && chainOf (k8) == tunedChain,
                   "K8: the rest of the preset landed on the one tuner");
            check (steps() == before + 1, "K8: one undo step");
        }

        // K8b: a ramped Detune moves by itself while the song plays, between the preflight's
        // read and the readback. That is not the preset changing it. A headless run has no
        // device to play with, so hook 4 makes the transport's own call. An unautomated
        // Detune that moved (hook 5) is still refused, and what the apply did is rolled back.
        const auto k8b = newTrack ("Key K8b");
        auto* k8bTuner = loadTuner (k8b);
        check (k8bTuner != nullptr && rename (k8b, "Key K8b named"), "K8b: an AutoTune of the user's");
        {
            auto before = steps();
            ops.setTrackPresetHooksForSelfTest (5, false);
            const auto moved = apply (k8b, tunedFile);
            ops.setTrackPresetHooksForSelfTest (0, false);
            // (The hook's own move is not the command's write, so it is not the rollback's to undo.)
            check (! ok (moved) && errorOf (moved).contains ("detune changed") && steps() == before
                       && chainOf (k8b) == "moshAutoTune@",
                   "K8b: a Detune that really changed fails the apply, which leaves no step and no stage ("
                       + errorOf (moved) + ", " + String (steps() - before) + " steps, chain " + chainOf (k8b) + ")");

            auto point = [&] (double time, double norm)
            {
                return ok (command (ops, "add_automation_point", object ({ { "trackId", k8b }, { "pluginIndex", indexOf (k8b, k8bTuner) },
                                                                           { "paramIndex", 9 }, { "time", time }, { "value", norm } })));
            };
            check (point (0.0, 0.4) && point (1.0, 0.6), "K8b: its Detune ramps from -20 to +20 cents over a second");
            if (auto detune = k8bTuner != nullptr ? k8bTuner->getAutomatableParameterByID ("detune") : nullptr)
                detune->updateToFollowCurve (tracktion::TimePosition());
            check (near (value (k8bTuner, "detune"), -20.0f), "K8b: it stands at -20 cents when the apply starts");
            before = steps();
            ops.setTrackPresetHooksForSelfTest (4, false);
            const auto applied = apply (k8b, tunedFile);
            ops.setTrackPresetHooksForSelfTest (0, false);
            check (ok (applied), "K8b: a Detune moving along its automation does not fail the apply"
                                     + (ok (applied) ? String() : " -- " + errorOf (applied)));
            auto detune = k8bTuner != nullptr ? k8bTuner->getAutomatableParameterByID ("detune") : nullptr;
            check (near (value (k8bTuner, "detune"), 20.0f) && detune != nullptr && detune->hasAutomationPoints()
                       && chainOf (k8b) == tunedChain && steps() == before + 1,
                   "K8b: it had moved to +20 in between, its automation is kept, and the preset is on as one step");
        }

        // K9: fault point 3 (after the kept tuner is written) restores it exactly, outside
        // a batch and inside one.
        const auto k9 = newTrack ("Key K9");
        check (ok (apply (k9, tunedFile)), "K9: Tuned Lead applied");
        auto* k9Tuner = tuners (k9).empty() ? nullptr : tuners (k9)[0];
        check (setKey (k9, k9Tuner, 5, 2) && setParam (k9, k9Tuner, 2, retuneNorm (100.0f))
                   && ok (command (ops, "bypass_plugin", object ({ { "trackId", k9 }, { "index", indexOf (k9, k9Tuner) }, { "bypassed", true } }))),
               "K9: keyed F minor, retune 100 ms, bypassed");
        auto k9State = [&]
        {
            auto* t = tuners (k9).empty() ? nullptr : tuners (k9)[0];
            return chainOf (k9) + "|" + String (value (t, "root")) + "|" + String (value (t, "scale")) + "|"
                 + String (value (t, "retune"), 3) + "|" + (t != nullptr && t->isEnabled() ? "on" : "off") + "|"
                 + String ((int) (t != nullptr ? (int) t->state.getProperty (ids::moshPresetStage, -1) : -9));
        };
        for (const bool batched : { false, true })
        {
            const String at = batched ? "K9 (in a batch): " : "K9: ";
            check (rename (k9, batched ? "Key K9 b" : "Key K9 a"), at + "a real edit first");
            if (batched)
                check (ok (command (ops, "batch_begin", object ({ { "name", "key batch" } })))
                           && rename (k9, "Key K9 in batch"),
                       at + "batch_begin and an earlier command inside it");
            const auto was = k9State();
            const auto before = steps();
            ops.setTrackPresetHooksForSelfTest (3, false);
            const auto failed = apply (k9, tunedFile);
            ops.setTrackPresetHooksForSelfTest (0, false);
            check (! ok (failed) && errorOf (failed).contains ("injected"), at + "the apply fails at fault point 3");
            check (k9State() == was, at + "the tuner's values, bypass and tags and the chain are as they were (" + k9State() + " vs " + was + ")");
            if (! batched)
            {
                check (steps() == before, at + "no undo step");
                check (ok (command (ops, "undo")) && trackOf (k9) != nullptr && trackOf (k9)->getName() != "Key K9 a",
                       at + "the next undo reverts the real edit, not a phantom step");
                check (ok (command (ops, "redo")), at + "redo the real edit");
            }
            else
            {
                check (trackOf (k9) != nullptr && trackOf (k9)->getName() == "Key K9 in batch", at + "the batch's earlier edit is kept");
                check (ok (command (ops, "batch_end")), at + "batch_end");
                check (ok (command (ops, "undo")) && trackOf (k9) != nullptr && trackOf (k9)->getName() == "Key K9 b"
                           && k9State() == was,
                       at + "one undo takes the batch back, and the tuner is still as it was");
            }
        }
        // ── DETUNE ───────────────────────────────────────────────────────────────────
        section ("TUNED-PRESET DETUNE: kept on the tuner that is there, taken from the file by a new one");

        // D1: a detuned Tuned Lead re-applied is a no-op, like a keyed one.
        const auto d1 = newTrack ("Detune D1");
        check (ok (apply (d1, tunedFile)) && tuners (d1).size() == 1 && near (value (tuners (d1)[0], "detune"), 0.0f),
               "D1: a bundled (schema 1) Tuned Lead's new AutoTune is at 0 cents");
        check (setParam (d1, tuners (d1)[0], 9, 0.4f) && near (value (tuners (d1)[0], "detune"), -20.0f), "D1: detuned to -20 cents");
        check (rename (d1, "Detune D1 named"), "D1: a real edit is the newest step");
        {
            const auto before = steps();
            const auto again = apply (d1, tunedFile);
            check (ok (again) && ! (bool) dataOf (again).getProperty ("changed", true) && steps() == before
                       && near (value (tuners (d1)[0], "detune"), -20.0f),
                   "D1: re-applying Tuned Lead is a no-op, no undo step, still -20 cents");
            // The strict comparison (TunerKey::compare) still tells a detuned tuner from a
            // preset that says nothing about detune.
            const auto tuned = parseTrackPresetText (juce::File (tunedFile).loadFileAsString());
            const auto why = tuned.ok ? stageMismatch (*tuners (d1)[0], tuned.preset.stages[0]) : String();
            check (why.contains ("detune"), "D1: compared strictly, a detuned AutoTune is not the bundled stage (" + why + ")");
        }

        // D2: saving records it, under the format's own version, and a new tuner takes it.
        String savedFile;
        {
            const auto saved = command (ops, "save_track_preset", object ({ { "trackId", d1 }, { "name", "Detune D2 Chain" } }));
            savedFile = dataOf (saved).getProperty ("file", var()).toString();
            check (ok (saved) && savedFile.isNotEmpty(), "D2: the detuned chain is saved" + (ok (saved) ? String() : " -- " + errorOf (saved)));
            if (! ok (saved) || savedFile.isEmpty())
                return;
            const auto doc = juce::JSON::parse (juce::File (savedFile).loadFileAsString());
            const auto written = parseTrackPresetText (juce::File (savedFile).loadFileAsString());
            check (written.ok, "D2: the saved file parses");
            if (! written.ok)
                return;
            const auto detune = doc["stages"][0]["params"]["detune"];
            check ((int) doc["schema"] == 3 && (double) detune["value"] == -20.0 && detune["unit"].toString() == "cents",
                   "D2: the file is schema 3 and says detune -20 cents");
            const auto d2 = newTrack ("Detune D2");
            check (ok (apply (d2, savedFile)) && tuners (d2).size() == 1 && near (value (tuners (d2)[0], "detune"), -20.0f),
                   "D2: a NEW tuner takes the file's -20 cents");
            check (ok (command (ops, "undo")) && tuners (d2).empty() && ok (command (ops, "redo"))
                       && tuners (d2).size() == 1 && near (value (tuners (d2)[0], "detune"), -20.0f),
                   "D2: undo removes the chain and redo brings it back at -20 cents");
        }

        // D3: a file from before presets had a detune. It loads, its new tuner is at 0, and
        // every other value is the file's; a kept tuner keeps its own.
        const auto oldFile = eng.sessionDir().getChildFile ("selftest-autotune-old.json");
        check (oldFile.replaceWithText (probeBeforeDetune()), "D3: the probe as an older build saved it (schema 2, no detune)");
        {
            const auto old = parseTrackPresetText (oldFile.loadFileAsString());
            check (old.ok && old.preset.schema == 2 && old.preset.stages[0].findParam ("detune") == nullptr
                       && old.preset.stages[0].params.size() == 9,
                   "D3: it parses as schema 2 with the nine settings it has" + (old.ok ? String() : " -- " + old.error));
            const auto d3 = newTrack ("Detune D3");
            const auto applied = apply (d3, oldFile.getFullPathName());
            check (ok (applied) && tuners (d3).size() == 1, "D3: it applies" + (ok (applied) ? String() : " -- " + errorOf (applied)));
            auto* t = tuners (d3).empty() ? nullptr : tuners (d3)[0];
            check (near (value (t, "detune"), 0.0f) && t != nullptr && ! t->state.hasProperty ("moshAutoTuneDetune"),
                   "D3: its new AutoTune is at 0 cents, and the apply wrote no detune at all");
            check (old.ok && t != nullptr && stageMismatch (*t, old.preset.stages[0]).isEmpty(), "D3: every setting the file has is on it");
            check (setParam (d3, t, 9, 0.6f) && setParam (d3, t, 2, 0.9f), "D3: the user detunes it +20 and moves the retune speed");
            const auto again = apply (d3, oldFile.getFullPathName());
            check (ok (again) && (bool) dataOf (again).getProperty ("changed", false) && tuners (d3).size() == 1
                       && near (value (tuners (d3)[0], "detune"), 20.0f) && near (value (tuners (d3)[0], "retune"), 12.0f),
                   "D3: the old file applied again puts the retune speed back and leaves +20 cents alone");
        }

        // D4: nothing is guessed. A schema-2 file that names a detune, and a schema-3 file
        // that does not, are both refused with the key's name.
        {
            const auto early = String (kAutoTuneProbeJson).replace ("\"schema\": 3", "\"schema\": 2");
            const auto late = probeBeforeDetune().replace ("\"schema\": 2", "\"schema\": 3");
            const auto d4 = newTrack ("Detune D4");
            for (const auto& text : { early, late })
            {
                check (oldFile.replaceWithText (text), "D4: file written");
                const auto refused = apply (d4, oldFile.getFullPathName());
                check (! ok (refused) && errorOf (refused).contains ("detune") && tuners (d4).empty(),
                       "D4: refused, nothing added (" + errorOf (refused) + ")");
            }
        }
        if (savedFile.isNotEmpty())
            check (ok (command (ops, "delete_track_preset", object ({ { "file", savedFile } }))), "D2: the saved preset is deleted again");
        oldFile.deleteFile();
        probeFile.deleteFile();
    }
}
} // namespace mosh
