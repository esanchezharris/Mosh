// The user's preset library, engine-linked. Every file this writes is inside the harness
// session dir or a selftest temp dir; the owner's ~/Library/Mosh/presets is only ever
// compared against as a path, never opened.
#include "UserPresetSelfTest.h"
#include "engine/MoshEngine.h"
#include "moshops/MoshOps.h"
#include "moshops/TrackPresetEngine.h"

#include <cstdlib>

namespace mosh
{
namespace
{
using juce::File;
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

bool ok (const var& result) { return (bool) result.getProperty ("ok", false); }

/** list_presets, optionally filtered to one plugin key. */
juce::Array<var> listed (MoshOps& ops, const String& plugin = {})
{
    const auto result = command (ops, "list_presets",
                                 plugin.isEmpty() ? var() : object ({ { "plugin", plugin } }));
    if (! ok (result)) return {};
    if (auto* presets = result.getProperty ("data", var()).getProperty ("presets", var()).getArray())
        return *presets;
    return {};
}

juce::Array<var> named (const juce::Array<var>& presets, const String& plugin, const String& name)
{
    juce::Array<var> out;
    for (const auto& p : presets)
        if (p.getProperty ("plugin", var()).toString() == plugin
            && p.getProperty ("name", var()).toString() == name)
            out.add (p);
    return out;
}

String str (const var& entry, const char* key) { return entry.getProperty (key, var()).toString(); }

bool under (const var& entry, const File& root)
{
    return File (str (entry, "file")).isAChildOf (root);
}

int countFromSource (const juce::Array<var>& presets, const char* source)
{
    int n = 0;
    for (const auto& p : presets)
        if (str (p, "source") == source) ++n;
    return n;
}

struct ScopedPresetsUserDir
{
    explicit ScopedPresetsUserDir (const File& dir)
    {
        if (const char* was = std::getenv ("MOSH_PRESETS_USER_DIR")) { had = true; previous = was; }
        ::setenv ("MOSH_PRESETS_USER_DIR", dir.getFullPathName().toRawUTF8(), 1);
    }
    ~ScopedPresetsUserDir()
    {
        if (had) ::setenv ("MOSH_PRESETS_USER_DIR", previous.c_str(), 1);
        else     ::unsetenv ("MOSH_PRESETS_USER_DIR");
    }
    bool had = false;
    std::string previous;
};

var dataOf (const var& result) { return result.getProperty ("data", var()); }
String errorOf (const var& result) { return result.getProperty ("error", var()).toString(); }

te::AudioTrack* trackFor (MoshEngine& eng, const String& trackId)
{
    for (auto* t : te::getAudioTracks (eng.edit()))
        if (t->itemID.toString() == trackId)
            return t;
    return nullptr;
}

/** The plugins a producer sees in the rack: no meter, mute gate, fader, send or return. */
juce::Array<te::Plugin*> visiblePlugins (MoshEngine& eng, const String& trackId)
{
    juce::Array<te::Plugin*> out;
    if (auto* track = trackFor (eng, trackId))
        for (auto* p : track->pluginList.getPlugins())
            if (p != nullptr
                && dynamic_cast<te::VolumeAndPanPlugin*> (p) == nullptr
                && dynamic_cast<te::LevelMeterPlugin*> (p) == nullptr
                && dynamic_cast<TrackMutePlugin*> (p) == nullptr
                && dynamic_cast<te::AuxSendPlugin*> (p) == nullptr
                && dynamic_cast<te::AuxReturnPlugin*> (p) == nullptr)
                out.add (p);
    return out;
}

int listIndexOf (MoshEngine& eng, const String& trackId, te::Plugin* plugin)
{
    auto* track = trackFor (eng, trackId);
    return track != nullptr ? track->pluginList.indexOf (plugin) : -1;
}

/** Every parameter and every setting of the two chains, compared plugin to plugin with
    no preset in between: parameters as the float the DSP reads, settings as held.
    Empty == the same chain. Independent of stageMismatch on purpose. */
String chainDifference (const juce::Array<te::Plugin*>& a, const juce::Array<te::Plugin*>& b)
{
    using namespace trackpreset;
    if (a.size() != b.size())
        return "chain lengths differ (" + String (a.size()) + " vs " + String (b.size()) + ")";
    for (int i = 0; i < a.size(); ++i)
    {
        const String where = "stage " + String (i + 1) + " (" + a[i]->getPluginType() + ")";
        if (a[i]->getPluginType() != b[i]->getPluginType())
            return where + " is a " + b[i]->getPluginType();
        if (a[i]->isEnabled() != b[i]->isEnabled())
            return where + " enabled differs";
        const auto* row = findProcessor (a[i]->getPluginType());
        if (row == nullptr)
            return where + " has no table row";
        for (int k = 0; k < row->numParams; ++k)
        {
            auto pa = a[i]->getAutomatableParameterByID (row->params[k].id);
            auto pb = b[i]->getAutomatableParameterByID (row->params[k].id);
            if (pa == nullptr || pb == nullptr)
                return where + " lacks " + row->params[k].id;
            if (! nativeMatches (pb->getCurrentValue(), pa->getCurrentValue()))
                return where + " " + row->params[k].id + " " + String (pa->getCurrentValue(), 7)
                     + " vs " + String (pb->getCurrentValue(), 7);
        }
        for (int k = 0; k < row->numState; ++k)
        {
            const auto& spec = row->state[k];
            const auto va = liveStateValue (*a[i], *row, spec);
            const auto vb = liveStateValue (*b[i], *row, spec);
            const bool same = spec.kind == StateSpec::Kind::number
                                  ? nativeMatches ((float) (double) vb, (float) (double) va)
                            : spec.kind == StateSpec::Kind::boolean ? (bool) va == (bool) vb
                                                                    : va.toString() == vb.toString();
            if (! same)
                return where + " " + spec.key + " '" + va.toString() + "' vs '" + vb.toString() + "'";
        }
    }
    return {};
}

/** Numbers rounded to six places, so string equality of two snapshots means state
    equality (the form VocalPresetSelfTest.cpp's undo checks compare). */
void roundNumbers (var& v)
{
    if (v.isDouble())
    {
        double d = std::round ((double) v * 1e6) / 1e6;
        if (d == 0.0) d = 0.0;
        v = d;
    }
    else if (v.isArray())
    {
        for (auto& e : *v.getArray()) roundNumbers (e);
    }
    else if (auto* o = v.getDynamicObject())
    {
        for (auto& p : o->getProperties())
        {
            var e = p.value;
            roundNumbers (e);
            o->setProperty (p.name, e);
        }
    }
}

juce::StringArray filesUnder (const File& root)
{
    juce::StringArray names;
    if (root.isDirectory())
        for (const auto& f : root.findChildFiles (File::findFilesAndDirectories, true))
            names.add (f.getRelativePathFrom (root));
    names.sort (false);
    return names;
}
} // namespace

void runUserPresetSelfTest (MoshEngine& eng, MoshOps& ops, const VocalPresetSelfTestCallbacks& cb)
{
    auto section = [&cb] (const char* name)                  { cb.section (String (juce::CharPointer_UTF8 (name))); };
    auto check = [&cb] (bool condition, const String& message) { cb.check (condition, message); };

    const String chainKey (trackpreset::kLibraryKey);
    // What the owner's GUI session uses. A path to compare against; never opened here.
    const auto ownerRoot = File::getSpecialLocation (File::userHomeDirectory).getChildFile ("Library/Mosh/presets");
    const auto sessionRoot = eng.sessionDir().getChildFile ("presets-user");

    // ── PRESET-ISOLATION ─────────────────────────────────────────────────────────────
    section ("PRESET-ISOLATION: the harness's user preset root is inside its session dir");
    const bool isolated = ! eng.isOwnerSession()
                       && sessionRoot != ownerRoot
                       && ! sessionRoot.isAChildOf (ownerRoot)
                       && ! ownerRoot.isAChildOf (sessionRoot);
    check (! eng.isOwnerSession(), "a selftest engine is not the owner's session");
    check (isolated, "<session dir>/presets-user is not the owner's ~/Library/Mosh/presets");
    if (! isolated)
        return;   // never write anywhere near the owner's library

    {
        // Restores whatever the launcher set once this block ends; the cases below run
        // from "unset" so the session rule is what is under test.
        const ScopedPresetsUserDir restoreLauncherValue (sessionRoot);
        ::unsetenv ("MOSH_PRESETS_USER_DIR");

        const auto before = listed (ops);
        check (countFromSource (before, "user") == 0,
               "a fresh harness session lists no user presets, whatever the owner's library holds ("
                   + String (countFromSource (before, "user")) + " listed)");
        bool anyOwner = false;
        for (const auto& p : before)
            anyOwner = anyOwner || under (p, ownerRoot);
        check (! anyOwner, "nothing listed lives under the owner's ~/Library/Mosh/presets");

        // A file dropped in <session dir>/presets-user is what list_presets calls "user".
        const auto probe = sessionRoot.getChildFile ("4osc/ff4-isolation-probe.json");
        check (probe.getParentDirectory().createDirectory().wasOk()
                   && probe.replaceWithText ("{\"state\":{},\"params\":{}}"),
               "wrote a probe patch into <session dir>/presets-user/4osc");
        const auto seen = named (listed (ops), "4osc", "ff4-isolation-probe");
        check (seen.size() == 1 && str (seen[0], "source") == "user"
                   && File (str (seen[0], "file")) == probe,
               "list_presets reads the user library from <session dir>/presets-user");

        // MOSH_PRESETS_USER_DIR moves it: the override's file is listed, the session's is not.
        const auto overrideRoot = cb.tempPath ("ff4-presets-user-override");
        const auto overrideProbe = overrideRoot.getChildFile ("4osc/ff4-override-probe.json");
        check (! overrideRoot.isAChildOf (ownerRoot) && overrideRoot != ownerRoot,
               "the override dir is a selftest temp path");
        overrideProbe.getParentDirectory().createDirectory();
        overrideProbe.replaceWithText ("{\"state\":{},\"params\":{}}");
        {
            const ScopedPresetsUserDir moved (overrideRoot);
            const auto all = listed (ops);
            const auto viaEnv = named (all, "4osc", "ff4-override-probe");
            check (viaEnv.size() == 1 && str (viaEnv[0], "source") == "user"
                       && File (str (viaEnv[0], "file")) == overrideProbe,
                   "MOSH_PRESETS_USER_DIR moves the user library");
            check (named (all, "4osc", "ff4-isolation-probe").isEmpty(),
                   "...and the session's own library is no longer read while it is set");
        }
        ::unsetenv ("MOSH_PRESETS_USER_DIR");
        check (named (listed (ops), "4osc", "ff4-override-probe").isEmpty()
                   && named (listed (ops), "4osc", "ff4-isolation-probe").size() == 1,
               "with the variable gone the session library is back");

        // The override cannot point a harness at the owner's library: the session rule
        // answers instead. (Only a path is set here; with the rule in place nothing
        // under it is opened.)
        {
            const ScopedPresetsUserDir atOwner (ownerRoot);
            const auto all = listed (ops);
            bool anyUnderOwner = false;
            for (const auto& p : all)
                anyUnderOwner = anyUnderOwner || under (p, ownerRoot);
            check (! anyUnderOwner && named (all, "4osc", "ff4-isolation-probe").size() == 1,
                   "MOSH_PRESETS_USER_DIR naming the owner's library is ignored by a harness: the session library is still the one read");
        }
        ::unsetenv ("MOSH_PRESETS_USER_DIR");

        overrideRoot.deleteRecursively();
        probe.deleteFile();
        check (countFromSource (listed (ops), "user") == 0, "the probes are gone again");
    }

    // From here to the end of this function the variable is pinned to the session's own
    // library, whatever the launching shell exported, and put back on the way out. The
    // sections below save, delete and write defaults.json; before the first of them,
    // prove that the root the ENGINE resolves is that directory (a file dropped there is
    // the one list_presets reports) and stop if it is not.
    const ScopedPresetsUserDir pinnedToSession (sessionRoot);
    {
        const auto probe = sessionRoot.getChildFile ("4osc/ff4-root-probe.json");
        probe.getParentDirectory().createDirectory();
        probe.replaceWithText ("{\"state\":{},\"params\":{}}");
        const auto seen = named (listed (ops), "4osc", "ff4-root-probe");
        const bool resolved = seen.size() == 1 && File (str (seen[0], "file")) == probe;
        probe.deleteFile();
        check (resolved, "before any preset is written: the engine's user preset root is <session dir>/presets-user");
        if (! resolved)
            return;
    }

    // ── PRESET-LIST ──────────────────────────────────────────────────────────────────
    section ("PRESET-LIST: a user file shadows a bundled one of the same name");
    {
        const String stem ("mosh-clean-lead-v0");
        const auto bundledAll = listed (ops, chainKey);
        const auto bundledClean = named (bundledAll, chainKey, stem);
        check (bundledClean.size() == 1 && str (bundledClean[0], "source") == "bundled",
               "the bundled Clean Lead is listed once");
        if (bundledClean.size() != 1)
            return;
        const auto& clean = bundledClean.getReference (0);
        check (str (clean, "id") == "mosh.clean-lead" && str (clean, "title") == "Mosh Clean Lead v0",
               "a track-chain entry carries the preset's id and title (got '" + str (clean, "id")
                   + "', '" + str (clean, "title") + "')");
        check (clean.getProperty ("valid", var()).isBool() && (bool) clean.getProperty ("valid", false)
                   && ! clean.hasProperty ("error"),
               "...valid:true and no error");
        check (clean.getProperty ("defaultFor", var()).isArray()
                   && clean.getProperty ("defaultFor", var()).size() == 0,
               "...and an empty defaultFor while this Mac has no default set");
        bool every = bundledAll.size() >= 2;
        for (const auto& p : bundledAll)
            every = every && p.hasProperty ("valid") && p.getProperty ("defaultFor", var()).isArray()
                 && str (p, "id").isNotEmpty() && str (p, "title").isNotEmpty();
        check (every, "every bundled track-chain entry carries id, title, valid and defaultFor");

        bool instrumentPatchesPlain = false, sawPatch = false;
        for (const auto& p : listed (ops, "4osc"))
        {
            sawPatch = true;
            instrumentPatchesPlain = ! p.hasProperty ("valid") && ! p.hasProperty ("id")
                                  && ! p.hasProperty ("title") && ! p.hasProperty ("defaultFor");
            if (! instrumentPatchesPlain) break;
        }
        check (sawPatch && instrumentPatchesPlain,
               "an instrument patch entry is unchanged: plugin, name, file, source only");

        // The user's copy of the same stem, under another title, plus a broken file.
        const auto userDir = sessionRoot.getChildFile (chainKey);
        const auto shadow = userDir.getChildFile (stem + ".json");
        const auto broken = userDir.getChildFile ("ff4-broken.json");
        const auto bundledText = File (str (clean, "file")).loadFileAsString();
        const auto shadowText = bundledText.replace ("\"name\": \"Mosh Clean Lead v0\"", "\"name\": \"My Clean Lead\"");
        check (shadowText != bundledText, "the shadow copy carries its own title");
        check (userDir.createDirectory().wasOk() && shadow.replaceWithText (shadowText)
                   && broken.replaceWithText ("{ \"kind\": \"mosh.track-chain\", \"schema\": 1 }"),
               "wrote a same-stem user preset and a broken one into the session's user library");

        const auto all = listed (ops, chainKey);
        const auto cleanNow = named (all, chainKey, stem);
        check (cleanNow.size() == 1, "one entry for the shadowed stem, not two ("
                                         + String (cleanNow.size()) + ")");
        if (cleanNow.size() == 1)
        {
            check (str (cleanNow[0], "source") == "user" && File (str (cleanNow[0], "file")) == shadow,
                   "...and it is the user's file");
            check (str (cleanNow[0], "title") == "My Clean Lead" && str (cleanNow[0], "id") == "mosh.clean-lead",
                   "...with the user file's title");
        }
        check (all.size() == bundledAll.size() + 1,
               "the list grew by the broken file only (" + String (bundledAll.size()) + " -> "
                   + String (all.size()) + ")");
        bool userSeen = false, ordered = true;
        for (const auto& p : all)
        {
            if (str (p, "source") == "user") userSeen = true;
            else if (userSeen)               ordered = false;
        }
        check (ordered && userSeen, "bundled entries come first, then the user's");
        check (named (all, chainKey, "mosh-tuned-lead-v0").size() == 1
                   && str (named (all, chainKey, "mosh-tuned-lead-v0")[0], "source") == "bundled",
               "a bundled preset with no user namesake is untouched");

        const auto brokenNow = named (all, chainKey, "ff4-broken");
        check (brokenNow.size() == 1, "a broken user file stays listed so it can be removed");
        if (brokenNow.size() == 1)
        {
            const auto& b = brokenNow.getReference (0);
            check (b.getProperty ("valid", var()).isBool() && ! (bool) b.getProperty ("valid", true)
                       && str (b, "error").isNotEmpty(),
                   "...valid:false with the parser's reason ('" + str (b, "error") + "')");
            check (! b.hasProperty ("id") && ! b.hasProperty ("title")
                       && b.getProperty ("defaultFor", var()).isArray(),
                   "...and no id or title it cannot vouch for");
        }

        // The dedupe is per plugin: the same stem under another key shadows nothing.
        const auto other = sessionRoot.getChildFile ("4osc/" + stem + ".json");
        other.getParentDirectory().createDirectory();
        other.replaceWithText ("{\"state\":{},\"params\":{}}");
        shadow.deleteFile();
        const auto afterOther = named (listed (ops), chainKey, stem);
        check (afterOther.size() == 1 && str (afterOther[0], "source") == "bundled",
               "the same stem under another plugin key does not shadow the track-chain preset");

        // Leave the library as it was found: the template sections after this use the
        // bundled chains by stem.
        sessionRoot.deleteRecursively();
        const auto restored = listed (ops, chainKey);
        const auto cleanBack = named (restored, chainKey, stem);
        check (restored.size() == bundledAll.size() && cleanBack.size() == 1
                   && str (cleanBack[0], "source") == "bundled"
                   && str (cleanBack[0], "title") == "Mosh Clean Lead v0"
                   && countFromSource (listed (ops), "user") == 0,
               "with the user files gone the bundled Clean Lead is back and no user preset remains");
    }

    // ─────────────────────────────────────────────────────────────────────────────────
    // save_track_preset / delete_track_preset. Everything below writes inside
    // <session dir>/presets-user (asserted above) or a selftest temp dir.
    const auto userChainDir = sessionRoot.getChildFile (chainKey);
    auto newTrack = [&] (const char* name)
    {
        return str (dataOf (command (ops, "create_track", object ({ { "name", name } }))), "trackId");
    };
    auto load = [&] (const String& trackId, const char* type) -> te::Plugin*
    {
        const auto r = command (ops, "load_builtin", object ({ { "trackId", trackId }, { "type", type } }));
        if (! ok (r)) return nullptr;
        auto* track = trackFor (eng, trackId);
        const int index = (int) dataOf (r).getProperty ("index", -1);
        if (track == nullptr || index < 0) return nullptr;
        return track->pluginList.getPlugins()[index].get();
    };
    auto save = [&] (const String& trackId, const var& name, bool overwrite = false)
    {
        auto* a = new juce::DynamicObject();
        a->setProperty ("trackId", trackId);
        if (! name.isVoid()) a->setProperty ("name", name);
        if (overwrite) a->setProperty ("overwrite", true);
        return command (ops, "save_track_preset", var (a));
    };
    auto remove = [&] (const String& file)
    {
        return command (ops, "delete_track_preset", object ({ { "file", file } }));
    };
    auto apply = [&] (const String& trackId, const String& file)
    {
        return command (ops, "apply_track_preset", object ({ { "trackId", trackId }, { "file", file } }));
    };
    // Move every table parameter and every numeric setting of `plugin` off its default,
    // through the same commands the panels send. `salt` varies the values per plugin.
    auto moveOffDefaults = [&] (const String& trackId, te::Plugin* plugin, int salt)
    {
        using namespace trackpreset;
        bool allOk = plugin != nullptr;
        if (plugin == nullptr) return false;
        const auto* row = findProcessor (plugin->getPluginType());
        if (row == nullptr) return false;
        for (int k = 0; k < row->numParams; ++k)
        {
            int paramIndex = -1;
            const auto all = plugin->getAutomatableParameters();
            for (int i = 0; i < all.size(); ++i)
                if (all[i]->paramID == row->params[k].id)
                    paramIndex = i;
            // 0.23 .. 0.83: never an endpoint (a compressor slope of 0 cannot be saved).
            const double value = 0.23 + 0.1 * ((k * 3 + salt) % 7);
            allOk = ok (command (ops, "set_plugin_param",
                                 object ({ { "trackId", trackId }, { "index", listIndexOf (eng, trackId, plugin) },
                                           { "paramIndex", paramIndex }, { "value", value } }))) && allOk;
        }
        for (int k = 0; k < row->numState; ++k)
        {
            const auto& spec = row->state[k];
            var value;
            if (spec.kind == StateSpec::Kind::number)
                value = spec.min + (spec.max - spec.min) * (0.31 + 0.07 * ((k + salt) % 5));
            else if (spec.kind == StateSpec::Kind::integer)
                value = (int) spec.min + (spec.step > 1 ? spec.step : 1) * (3 + (salt % 3));
            else
                continue;   // a mode or a switch: set by the caller where it matters
            allOk = ok (command (ops, "set_plugin_state",
                                 object ({ { "trackId", trackId }, { "index", listIndexOf (eng, trackId, plugin) },
                                           { "key", spec.key }, { "value", value } }))) && allOk;
        }
        return allOk;
    };
    auto userEntry = [&] (const String& stem)
    {
        const auto found = named (listed (ops, chainKey), chainKey, stem);
        return found.size() == 1 ? found[0] : var();
    };

    // ── PRESET-SAVE ──────────────────────────────────────────────────────────────────
    section ("PRESET-SAVE: a saved chain re-applies exactly (schema 3, every native processor)");
    {
        // Two chains cover every row of the table (a preset holds eight stages).
        const std::vector<std::vector<const char*>> chains {
            { "highpass", "compressor", "moshAutoTune", "4bandEq", "reverb", "delay", "chorus", "phaser" },
            { "lowpass", "pitchShifter", "softclip", "moshXFeedback", "moshGate", "moshOTT" },
        };
        juce::StringArray covered;
        int chainNumber = 0;
        for (const auto& types : chains)
        {
            ++chainNumber;
            const String tag = "chain " + String (chainNumber);
            const auto source = newTrack (chainNumber == 1 ? "FF4 Source A" : "FF4 Source B");
            const auto target = newTrack (chainNumber == 1 ? "FF4 Target A" : "FF4 Target B");
            bool built = source.isNotEmpty() && target.isNotEmpty();
            int salt = chainNumber;
            for (auto* type : types)
            {
                auto* plugin = load (source, type);
                built = built && plugin != nullptr;
                // Chain 2's low-pass is left exactly as loaded: no "mode" property, slope
                // at its default. That is the filter a producer most often saves.
                if (plugin != nullptr && String (type) != "lowpass")
                    built = moveOffDefaults (source, plugin, ++salt) && built;
                if (plugin != nullptr)
                    covered.addIfNotAlreadyThere (plugin->getPluginType());
            }
            check (built, tag + ": every effect loaded and every value moved off its default");
            auto sourcePlugins = visiblePlugins (eng, source);
            check (sourcePlugins.size() == (int) types.size(), tag + ": the source rack holds " + String ((int) types.size()) + " effects");
            if (sourcePlugins.size() != (int) types.size())
                continue;
            // One stage bypassed, and the EQ's phase switch on: neither is a parameter.
            check (ok (command (ops, "bypass_plugin", object ({ { "trackId", source },
                                                                { "index", listIndexOf (eng, source, sourcePlugins.getLast()) },
                                                                { "bypassed", true } }))),
                   tag + ": last stage bypassed");
            for (auto* p : sourcePlugins)
                if (p->getPluginType() == "4bandEq")
                    p->state.setProperty ("phaseInvert", true, nullptr);
            if (chainNumber == 2)
                check (! sourcePlugins[0]->state.hasProperty ("mode"),
                       tag + ": the untouched low-pass has no 'mode' property (the case under test)");

            const auto before = juce::JSON::toString (ops.snapshot().getProperty ("tracks", var()));
            const String title = chainNumber == 1 ? "FF4 Big Chain" : "FF4 Small Chain";
            const String wantedId = chainNumber == 1 ? "user.ff4-big-chain" : "user.ff4-small-chain";
            const auto saved = save (source, title);
            check (ok (saved), tag + ": save_track_preset ok" + (ok (saved) ? String() : " -- " + errorOf (saved)));
            if (! ok (saved))
                continue;
            const auto data = dataOf (saved);
            const File file (str (data, "file"));
            check (str (data, "id") == wantedId && str (data, "name") == title
                       && (int) data.getProperty ("revision", -1) == 0
                       && data.getProperty ("overwritten", var()).isBool() && ! (bool) data.getProperty ("overwritten", true)
                       && data.getProperty ("stages", var()).size() == (int) types.size(),
                   tag + ": the result names the preset (" + str (data, "id") + ", revision "
                       + data.getProperty ("revision", var()).toString() + ")");
            check (file == userChainDir.getChildFile (wantedId + ".json") && file.existsAsFile()
                       && file.isAChildOf (sessionRoot) && ! file.isAChildOf (ownerRoot),
                   tag + ": the file is <session dir>/presets-user/track-chain/" + wantedId + ".json");
            check (juce::JSON::toString (ops.snapshot().getProperty ("tracks", var())) == before,
                   tag + ": saving changed nothing in the song (no tag, no value)");

            const auto parsed = trackpreset::parseTrackPresetText (file.loadFileAsString());
            check (parsed.ok, tag + ": the file parses" + (parsed.ok ? String() : " -- " + parsed.error));
            if (! parsed.ok)
                continue;
            const auto& preset = parsed.preset;
            check (preset.schema == 3 && preset.id == wantedId && preset.name == title && preset.revision == 0
                       && preset.provenance["source"].toString() == "user"
                       && preset.provenance["fromTrack"].toString() == (chainNumber == 1 ? "FF4 Source A" : "FF4 Source B")
                       && preset.provenance["savedAt"].toString().isNotEmpty()
                       && preset.validation["listening"].toString() == "not reviewed",
                   tag + ": schema 3, the id and title, and provenance that says a user saved it");
            check (preset.stages.back().bypassed && ! preset.stages.front().bypassed,
                   tag + ": the bypassed stage is saved bypassed");
            String fileMismatch;
            for (int i = 0; i < sourcePlugins.size() && fileMismatch.isEmpty(); ++i)
                fileMismatch = trackpreset::stageMismatch (*sourcePlugins[i], preset.stages[(size_t) i]);
            check (fileMismatch.isEmpty(), tag + ": every stage in the file equals its live plugin" + (fileMismatch.isEmpty() ? String() : " -- " + fileMismatch));

            const auto entry = userEntry (wantedId);
            check (str (entry, "source") == "user" && str (entry, "id") == wantedId && str (entry, "title") == title
                       && (bool) entry.getProperty ("valid", false) && File (str (entry, "file")) == file,
                   tag + ": list_presets shows it as the user's, valid, under its title");

            // Re-apply on an empty track: the same chain, value for value.
            check (visiblePlugins (eng, target).isEmpty(), tag + ": the target track starts empty");
            const auto applied = apply (target, file.getFullPathName());
            check (ok (applied) && (bool) dataOf (applied).getProperty ("changed", false)
                       && str (dataOf (applied), "presetId") == wantedId,
                   tag + ": apply_track_preset takes the saved file" + (ok (applied) ? String() : " -- " + errorOf (applied)));
            auto targetPlugins = visiblePlugins (eng, target);
            const auto difference = chainDifference (sourcePlugins, targetPlugins);
            check (difference.isEmpty(), tag + ": the re-applied chain equals the saved one, parameter for parameter"
                                             + (difference.isEmpty() ? String() : " -- " + difference));
            bool tagged = targetPlugins.size() == sourcePlugins.size();
            for (auto* p : targetPlugins)
                tagged = tagged && trackpreset::isOwnedBy (*p, wantedId);
            bool sourceUntagged = true;
            for (auto* p : sourcePlugins)
                sourceUntagged = sourceUntagged && ! p->state.hasProperty (ids::moshPresetId);
            check (tagged && sourceUntagged, tag + ": the applied stages carry the preset's tag; the saved-from track's do not");
            if (chainNumber == 2 && targetPlugins.size() == sourcePlugins.size())
            {
                auto* filter = dynamic_cast<te::LowPassPlugin*> (targetPlugins[0]);
                check (filter != nullptr && filter->mode.get() == "lowpass",
                       tag + ": the untouched low-pass came back as a low-pass");
            }

            // The comparison can fail: move one value on the target and it must say so.
            if (targetPlugins.size() == sourcePlugins.size() && ! targetPlugins.isEmpty())
            {
                te::Plugin* withParam = nullptr;
                for (auto* p : targetPlugins)
                    if (withParam == nullptr && p->getNumAutomatableParameters() > 0 && p->getPluginType() != "moshAutoTune")
                        withParam = p;
                if (withParam != nullptr)
                {
                    const float was = withParam->getAutomatableParameter (0)->getCurrentNormalisedValue();
                    check (ok (command (ops, "set_plugin_param",
                                        object ({ { "trackId", target }, { "index", listIndexOf (eng, target, withParam) },
                                                  { "paramIndex", 0 }, { "value", was > 0.5f ? 0.1 : 0.9 } })))
                               && chainDifference (sourcePlugins, visiblePlugins (eng, target)).isNotEmpty(),
                           tag + ": one moved parameter on the target is reported as a difference");
                    check (ok (command (ops, "undo")) && chainDifference (sourcePlugins, visiblePlugins (eng, target)).isEmpty(),
                           tag + ": ...and undoing it makes the chains equal again");
                }
            }

            const auto again = apply (target, file.getFullPathName());
            check (ok (again) && ! (bool) dataOf (again).getProperty ("changed", true),
                   tag + ": applying it again is a no-op");
            check (ok (command (ops, "undo")) && visiblePlugins (eng, target).isEmpty(),
                   tag + ": one undo removes the whole applied chain");
        }
        covered.sort (false);
        juce::StringArray table;
        for (const auto& row : trackpreset::kProcessors)
            table.add (row.type);
        table.sort (false);
        check (covered == table, "the two chains covered every processor in the table ("
                                     + covered.joinIntoString (",") + ")");
    }

    // ── PRESET-SAVE REFUSALS ─────────────────────────────────────────────────────────
    section ("PRESET-SAVE REFUSALS: nothing is written");
    {
        const auto good = newTrack ("FF4 Good");
        auto* goodComp = load (good, "compressor");
        auto* goodDelay = load (good, "delay");
        const auto empty = newTrack ("FF4 Empty");
        const auto keys = newTrack ("FF4 Keys");
        command (ops, "add_midi_clip", object ({ { "trackId", keys } }));     // default-instrument policy loads 4OSC
        const auto drums = newTrack ("FF4 Drums");
        command (ops, "set_track_type", object ({ { "trackId", drums }, { "type", "drum" } }));
        const auto returnTrack = str (dataOf (command (ops, "create_bus", object ({ { "name", "FF4 Return" } }))), "trackId");
        // An engine effect the preset table has no row for (Mosh's own menu offers none, but
        // a project file can carry one): built the way a reloaded project builds it.
        const auto offTable = newTrack ("FF4 Off Table");
        load (offTable, "compressor");
        bool offTableBuilt = false;
        if (auto* track = trackFor (eng, offTable))
        {
            juce::ValueTree bay (te::IDs::PLUGIN);
            bay.setProperty (te::IDs::type, te::PatchBayPlugin::xmlTypeName, nullptr);
            if (auto plugin = eng.edit().getPluginCache().createNewPlugin (bay))
            {
                track->pluginList.insertPlugin (plugin, 0, nullptr);
                offTableBuilt = dynamic_cast<te::ExternalPlugin*> (plugin.get()) == nullptr
                             && trackpreset::findProcessor (plugin->getPluginType()) == nullptr
                             && track->pluginList.indexOf (plugin.get()) >= 0;
            }
        }
        const auto full = newTrack ("FF4 Full");
        for (int i = 0; i < trackpreset::kMaxStages + 1; ++i)
            load (full, "phaser");
        const auto limiter = newTrack ("FF4 Limiter");
        auto* limiterComp = load (limiter, "compressor");
        const auto automated = newTrack ("FF4 Automated");
        auto* autoDelay = load (automated, "delay");
        // A third-party plugin whose file is missing: still a te::ExternalPlugin, which is
        // all the refusal looks at. Built the way a reloaded project builds one.
        const auto third = newTrack ("FF4 Third");
        load (third, "compressor");
        bool thirdBuilt = false;
        if (auto* track = trackFor (eng, third))
        {
            juce::ValueTree ext (te::IDs::PLUGIN);
            ext.setProperty (te::IDs::type, te::ExternalPlugin::xmlTypeName, nullptr);
            ext.setProperty (te::IDs::name, "HarnessVerb", nullptr);
            ext.setProperty (te::IDs::filename, "/nonexistent/HarnessVerb.vst3", nullptr);
            if (auto plugin = eng.edit().getPluginCache().createNewPlugin (ext))
            {
                track->pluginList.insertPlugin (plugin, 0, nullptr);
                thirdBuilt = dynamic_cast<te::ExternalPlugin*> (plugin.get()) != nullptr
                          && track->pluginList.indexOf (plugin.get()) >= 0;
            }
        }
        check (goodComp != nullptr && goodDelay != nullptr && limiterComp != nullptr
                   && autoDelay != nullptr && empty.isNotEmpty() && keys.isNotEmpty() && drums.isNotEmpty()
                   && returnTrack.isNotEmpty() && visiblePlugins (eng, full).size() == trackpreset::kMaxStages + 1,
               "refusal fixture tracks built");
        check (thirdBuilt, "a third-party (te::ExternalPlugin) fixture is on a track");
        check (offTableBuilt, "an engine effect with no row in the preset table is on a track");

        int ratioIndex = -1, feedbackIndex = -1;
        if (limiterComp != nullptr)
            for (int i = 0; i < limiterComp->getNumAutomatableParameters(); ++i)
                if (limiterComp->getAutomatableParameter (i)->paramID == "ratio") ratioIndex = i;
        if (autoDelay != nullptr)
            for (int i = 0; i < autoDelay->getNumAutomatableParameters(); ++i)
                if (autoDelay->getAutomatableParameter (i)->paramID == "feedback") feedbackIndex = i;
        check (ok (command (ops, "set_plugin_param", object ({ { "trackId", limiter }, { "index", listIndexOf (eng, limiter, limiterComp) },
                                                                { "paramIndex", ratioIndex }, { "value", 0.0 } })))
                   && limiterComp != nullptr && limiterComp->getAutomatableParameterByID ("ratio")->getCurrentValue() == 0.0f,
               "the limiter fixture's compressor is at its maximum ratio (slope 0)");
        check (ok (command (ops, "add_automation_point", object ({ { "trackId", automated }, { "pluginIndex", listIndexOf (eng, automated, autoDelay) },
                                                                    { "paramIndex", feedbackIndex }, { "time", 1.0 }, { "value", 0.5 } }))),
               "an automation point is on the automated fixture's delay feedback");

        const auto filesBefore = filesUnder (sessionRoot);
        const auto songBefore = juce::JSON::toString (ops.snapshot().getProperty ("tracks", var()));
        auto& um = eng.edit().getUndoManager();
        const int stepsBefore = um.getUndoDescriptions().size();
        const int actionsBefore = um.getNumActionsInCurrentTransaction();
        auto refused = [&] (const var& result, const String& expect, bool exact, const String& label)
        {
            const auto error = errorOf (result);
            const bool said = exact ? error == expect : error.contains (expect);
            check (! ok (result) && said, label + " is refused: '" + error + "'");
            check (filesUnder (sessionRoot) == filesBefore, label + ": nothing was written");
        };
        refused (save ({}, "x"), "trackId is required", false, "no trackId");
        refused (save ("no-such-track", "x"), "no track: no-such-track", true, "an unknown track");
        refused (save (keys, "x"), "instrument", false, "an instrument track");
        refused (save (drums, "x"), "this is a drum track", false, "a drum track");
        refused (save (returnTrack, "x"), "this is a return track", false, "a return track");
        refused (save (good, var()), "give the preset a name", true, "no name");
        refused (save (good, "   "), "give the preset a name", true, "a blank name");
        refused (save (good, 7), "give the preset a name", true, "a name that is not text");
        refused (save (good, String::repeatedString ("n", 65)), "a preset name is at most 64 characters", true, "a 65-character name");
        refused (save (empty, "x"), "Can't save: this track has no effects yet.", true, "an empty chain");
        refused (save (full, "x"), "Can't save: this track has 9 effects and a preset holds at most 8.", true, "nine effects");
        refused (save (third, "x"), "Can't save: HarnessVerb is a third-party plugin. Presets hold Mosh's built-in effects only.",
                 true, "a chain with a third-party plugin");
        {
            const auto r = save (offTable, "x");
            refused (r, " can't be saved in a preset. Presets hold Mosh's built-in effects only.", false,
                     "a chain with an effect the table has no row for");
            check (errorOf (r).startsWith ("Can't save: ") && ! errorOf (r).contains ("third-party"),
                   "...and it names the effect without calling it third-party");
        }
        refused (save (limiter, "x"), "ratio is at its maximum (infinity to 1)", false, "a compressor at its maximum ratio");
        {
            const auto r = save (automated, "x");
            refused (r, " is automated", false, "an automated parameter");
            check (errorOf (r).startsWith ("Can't save: ") && errorOf (r).endsWith (" on Delay is automated"),
                   "...and it names the parameter and the plugin");
        }
        check (um.getUndoDescriptions().size() == stepsBefore && um.getNumActionsInCurrentTransaction() == actionsBefore
                   && juce::JSON::toString (ops.snapshot().getProperty ("tracks", var())) == songBefore,
               "no refusal opened a transaction or changed the song");

        // The refusals are about the chain, not the command: clear the automation and it saves.
        check (ok (command (ops, "clear_automation", object ({ { "trackId", automated }, { "pluginIndex", listIndexOf (eng, automated, autoDelay) },
                                                                { "paramIndex", feedbackIndex } }))),
               "automation cleared on the fixture");
        const auto nowSaves = save (automated, "FF4 Once Automated");
        check (ok (nowSaves) && File (str (dataOf (nowSaves), "file")).existsAsFile(),
               "with the automation gone the same chain saves" + (ok (nowSaves) ? String() : " -- " + errorOf (nowSaves)));

        // A taken name: refused with what the menu needs to offer Replace, the file untouched.
        const auto first = save (good, "FF4 Dup");
        const File dupFile (str (dataOf (first), "file"));
        check (ok (first) && dupFile.existsAsFile() && str (dataOf (first), "id") == "user.ff4-dup", "first save of 'FF4 Dup'");
        const auto dupText = dupFile.loadFileAsString();
        check (ok (command (ops, "bypass_plugin", object ({ { "trackId", good }, { "index", listIndexOf (eng, good, goodDelay) }, { "bypassed", true } }))),
               "the chain changes after the first save");
        const auto clash = save (good, "ff4 dup!");   // another spelling, the same slug
        const auto clashData = dataOf (clash);
        check (! ok (clash) && errorOf (clash) == "preset exists: FF4 Dup", "the same slug is refused: '" + errorOf (clash) + "'");
        check (clashData.getProperty ("exists", var()).isBool() && (bool) clashData.getProperty ("exists", false)
                   && str (clashData, "existingTitle") == "FF4 Dup" && File (str (clashData, "file")) == dupFile
                   && str (clashData, "id") == "user.ff4-dup",
               "...with data {exists:true, existingTitle, id, file}");
        check (dupFile.loadFileAsString() == dupText, "...and the existing file is byte-for-byte what it was");
        const auto replaced = save (good, "ff4 dup!", true);
        const auto replacedParsed = trackpreset::parseTrackPresetText (dupFile.loadFileAsString());
        check (ok (replaced) && (bool) dataOf (replaced).getProperty ("overwritten", false)
                   && (int) dataOf (replaced).getProperty ("revision", -1) == 1 && File (str (dataOf (replaced), "file")) == dupFile,
               "overwrite:true replaces it and raises the revision to 1" + (ok (replaced) ? String() : " -- " + errorOf (replaced)));
        check (replacedParsed.ok && replacedParsed.preset.name == "ff4 dup!" && replacedParsed.preset.revision == 1
                   && replacedParsed.preset.stages.size() == 2 && replacedParsed.preset.stages[1].bypassed,
               "...and the file now holds the new title and the chain as it is now");
        check (named (listed (ops, chainKey), chainKey, "user.ff4-dup").size() == 1, "...as one library entry, not two");
        const auto freeOverwrite = save (good, "FF4 Free", true);
        check (ok (freeOverwrite) && ! (bool) dataOf (freeOverwrite).getProperty ("overwritten", true)
                   && (int) dataOf (freeOverwrite).getProperty ("revision", -1) == 0,
               "overwrite:true on a free name is an ordinary first save");

        // A name with nothing to keep still saves, under its hash slug.
        const auto bangs = save (good, "!!!");
        check (ok (bangs) && str (dataOf (bangs), "id") == "user.preset-2d53a722"
                   && File (str (dataOf (bangs), "file")).existsAsFile(),
               "a name with no letter or digit saves as " + str (dataOf (bangs), "id"));

        // A link sitting where the file would go is never written through.
        const auto linkTarget = cb.tempPath ("ff4-save-link-target.json");
        linkTarget.replaceWithText ("target");
        const auto link = userChainDir.getChildFile ("user.ff4-link.json");
        if (linkTarget.createSymbolicLink (link, true))
        {
            const auto viaLink = save (good, "FF4 Link", true);
            check (! ok (viaLink) && errorOf (viaLink).contains ("not a plain file")
                       && linkTarget.loadFileAsString() == "target" && link.isSymbolicLink(),
                   "saving over a symbolic link is refused and the link's target is untouched ('" + errorOf (viaLink) + "')");
            link.deleteFile();
        }
        else
            check (false, "could not create the symbolic-link fixture");
        linkTarget.deleteFile();
    }

    // ── PRESET-SAVE UNDO ─────────────────────────────────────────────────────────────
    section ("PRESET-SAVE UNDO: save and delete open no transaction");   // set_default_track_preset: see PRESET-DEFAULT
    {
        auto lastLog = [&]
        {
            const auto entries = dataOf (command (ops, "get_command_log", object ({ { "limit", 1 } }))).getProperty ("entries", var());
            return entries.size() > 0 ? entries[0] : var();
        };
        const auto track = newTrack ("FF4 Undo");
        check (load (track, "softclip") != nullptr, "a one-effect chain to save");
        check (ok (command (ops, "rename_track", object ({ { "trackId", track }, { "name", "FF4 Undo Renamed" } }))),
               "a real edit (rename) is the newest undo step");
        auto& um = eng.edit().getUndoManager();
        const auto renameTxn = lastLog().getProperty ("txn", var()).toString();
        const int steps = um.getUndoDescriptions().size();
        const int actions = um.getNumActionsInCurrentTransaction();
        const auto song = juce::JSON::toString (ops.snapshot().getProperty ("tracks", var()));

        const auto saved = save (track, "FF4 Undo Probe");
        const File file (str (dataOf (saved), "file"));
        check (ok (saved) && file.existsAsFile(), "save_track_preset ok");
        const auto saveLine = lastLog();
        check (str (saveLine, "command") == "save_track_preset" && saveLine.getProperty ("undoable", var()).isBool()
                   && ! (bool) saveLine.getProperty ("undoable", true),
               "the save is logged undoable:false");
        check (saveLine.getProperty ("txn", var()).toString() == renameTxn,
               "...at the same history point as the rename before it");
        check (um.getUndoDescriptions().size() == steps && um.getNumActionsInCurrentTransaction() == actions,
               "save added no undo step and no action (" + String (um.getUndoDescriptions().size() - steps) + " steps, "
                   + String (um.getNumActionsInCurrentTransaction() - actions) + " actions)");
        check (juce::JSON::toString (ops.snapshot().getProperty ("tracks", var())) == song, "...and left the song as it was");

        const auto removed = remove (file.getFullPathName());
        check (ok (removed) && ! file.exists(), "delete_track_preset ok");
        const auto deleteLine = lastLog();
        check (str (deleteLine, "command") == "delete_track_preset" && ! (bool) deleteLine.getProperty ("undoable", true)
                   && deleteLine.getProperty ("txn", var()).toString() == renameTxn,
               "the delete is logged undoable:false at the same history point");
        check (um.getUndoDescriptions().size() == steps && um.getNumActionsInCurrentTransaction() == actions,
               "delete added no undo step and no action");

        auto nameNow = [&]
        {
            auto* t = trackFor (eng, track);
            return t != nullptr ? t->getName() : String();
        };
        check (nameNow() == "FF4 Undo Renamed" && ok (command (ops, "undo")) && nameNow() == "FF4 Undo",
               "the next undo reverts the rename: neither command left a step in front of it");
        check (! file.exists(), "...and undo does not bring a deleted preset file back");
    }

    // ── PRESET-DELETE ────────────────────────────────────────────────────────────────
    section ("PRESET-DELETE: only user files, and the default is cleared");
    {
        const auto track = newTrack ("FF4 Delete");
        check (load (track, "softclip") != nullptr, "a one-effect chain to save");
        const File a (str (dataOf (save (track, "FF4 Del A")), "file"));
        const File b (str (dataOf (save (track, "FF4 Del B")), "file"));
        const File c (str (dataOf (save (track, "FF4 Del C")), "file"));
        check (a.existsAsFile() && b.existsAsFile() && c.existsAsFile(), "three presets saved");

        auto refused = [&] (const String& path, const String& expect, const String& label)
        {
            const auto before = filesUnder (sessionRoot);
            const auto r = remove (path);
            check (! ok (r) && errorOf (r).contains (expect), label + " is refused: '" + errorOf (r) + "'");
            check (filesUnder (sessionRoot) == before, label + ": the library is unchanged");
        };

        // Bundled.
        const auto bundled = named (listed (ops, chainKey), chainKey, "mosh-clean-lead-v0");
        const File bundledFile (bundled.size() == 1 ? str (bundled[0], "file") : String());
        check (bundledFile.existsAsFile() && str (bundled[0], "source") == "bundled", "the bundled Clean Lead is on disk");
        if (bundledFile.existsAsFile())
        {
            const auto bundledText = bundledFile.loadFileAsString();
            const auto r = remove (bundledFile.getFullPathName());
            check (! ok (r) && errorOf (r) == "Built-in presets can't be deleted.", "a bundled preset is refused: '" + errorOf (r) + "'");
            check (bundledFile.existsAsFile() && bundledFile.loadFileAsString() == bundledText, "...and is still there, unchanged");
        }

        // Not exactly <user root>/track-chain/<name>.json.
        refused ({}, "file is required", "no file");
        refused ("user.ff4-del-a.json", "file is required", "a relative path");
        const auto outside = cb.tempPath ("ff4-delete-outside.json");
        outside.replaceWithText (a.loadFileAsString());
        refused (outside.getFullPathName(), "not a preset in your library", "a file outside the library");
        check (outside.existsAsFile(), "...and it still exists");
        const auto otherKey = sessionRoot.getChildFile ("4osc/ff4-delete-patch.json");
        otherKey.getParentDirectory().createDirectory();
        otherKey.replaceWithText ("{\"state\":{},\"params\":{}}");
        refused (otherKey.getFullPathName(), "not a preset in your library", "a file under another plugin key");
        const auto deeper = userChainDir.getChildFile ("deeper/ff4-delete-deeper.json");
        deeper.getParentDirectory().createDirectory();
        deeper.replaceWithText (a.loadFileAsString());
        refused (deeper.getFullPathName(), "not a preset in your library", "a file one folder deeper");
        const auto notJson = userChainDir.getChildFile ("ff4-delete-notes.txt");
        notJson.replaceWithText ("notes");
        refused (notJson.getFullPathName(), "not a preset in your library", "a file that is not .json");
        refused (userChainDir.getFullPathName(), "not a preset in your library", "the library folder itself");
        refused (userChainDir.getChildFile ("user.ff4-never-saved.json").getFullPathName(), "preset file not found", "a preset that does not exist");
        // The owner's real library: named, never touched. This file does not exist; the
        // refusal has to come from the path alone.
        refused (ownerRoot.getChildFile (chainKey).getChildFile ("ff4-selftest-never-exists.json").getFullPathName(),
                 "not a preset in your library", "a path in the owner's ~/Library/Mosh/presets");

        // A symbolic link in the library is refused, not followed.
        const auto linkTarget = cb.tempPath ("ff4-delete-link-target.json");
        linkTarget.replaceWithText (a.loadFileAsString());
        const auto link = userChainDir.getChildFile ("ff4-delete-link.json");
        if (linkTarget.createSymbolicLink (link, true))
        {
            const auto r = remove (link.getFullPathName());
            check (! ok (r) && errorOf (r).contains ("is a link"), "a symbolic link is refused: '" + errorOf (r) + "'");
            check (link.isSymbolicLink() && linkTarget.existsAsFile(), "...and both the link and its target are still there");
            link.deleteFile();
        }
        else
            check (false, "could not create the symbolic-link fixture");
        linkTarget.deleteFile();
        outside.deleteFile();
        otherKey.deleteFile();
        deeper.getParentDirectory().deleteRecursively();
        notJson.deleteFile();

        // Defaults: a role that names the deleted file is cleared; the others stay.
        const auto defaults = sessionRoot.getChildFile ("defaults.json");
        defaults.replaceWithText ("{\"schema\":1,\"trackChain\":{\"lead\":\"" + a.getFileNameWithoutExtension()
                                  + "\",\"adlibs\":\"" + b.getFileNameWithoutExtension() + "\"}}");
        const auto goneC = remove (c.getFullPathName());
        check (ok (goneC) && ! c.exists() && str (dataOf (goneC), "name") == "FF4 Del C"
                   && File (str (dataOf (goneC), "file")) == c && dataOf (goneC).getProperty ("clearedDefaults", var()).isArray()
                   && dataOf (goneC).getProperty ("clearedDefaults", var()).size() == 0,
               "deleting a preset no role uses: ok, the file is gone, clearedDefaults is empty");
        auto defaultsNow = [&] { return juce::JSON::parse (defaults.loadFileAsString()); };
        check (defaultsNow()["trackChain"]["lead"].toString() == a.getFileNameWithoutExtension()
                   && defaultsNow()["trackChain"]["adlibs"].toString() == b.getFileNameWithoutExtension(),
               "...and defaults.json still names both roles' presets");
        const auto goneA = remove (a.getFullPathName());
        const auto clearedA = dataOf (goneA).getProperty ("clearedDefaults", var());
        check (ok (goneA) && ! a.exists() && clearedA.size() == 1 && clearedA[0].toString() == "lead",
               "deleting the Lead default reports clearedDefaults ['lead']");
        check (! defaultsNow()["trackChain"].hasProperty ("lead")
                   && defaultsNow()["trackChain"]["adlibs"].toString() == b.getFileNameWithoutExtension()
                   && (int) defaultsNow()["schema"] == 1,
               "...defaults.json no longer names it, and the Ad-libs default is untouched");
        check (userEntry (a.getFileNameWithoutExtension()).isVoid() && ! userEntry (b.getFileNameWithoutExtension()).isVoid(),
               "list_presets no longer shows the deleted preset; the other is still listed");
        const auto twice = remove (a.getFullPathName());
        check (! ok (twice) && errorOf (twice).contains ("preset file not found"), "deleting it a second time is refused");
        const auto afterGone = apply (track, a.getFullPathName());
        check (! ok (afterGone) && errorOf (afterGone).contains ("preset file not found"), "...and it can no longer be applied");

        // A file that does not parse can still be removed; it goes by its file name.
        const auto broken = userChainDir.getChildFile ("ff4-delete-broken.json");
        broken.replaceWithText ("{ not json");
        const auto goneBroken = remove (broken.getFullPathName());
        check (ok (goneBroken) && ! broken.exists() && str (dataOf (goneBroken), "name") == "ff4-delete-broken",
               "a broken preset file is deletable");
    }

    // ─────────────────────────────────────────────────────────────────────────────────
    // apply_track_preset: one preset per track (replace), and adopting a chain that is
    // already the preset. Shared by the sections below. They start from an empty user
    // library (PRESET-DELETE leaves presets and a defaults.json behind).
    sessionRoot.deleteRecursively();
    auto tagsOf = [&] (const String& trackId)
    {
        juce::StringArray out;
        for (auto* p : visiblePlugins (eng, trackId))
            out.add (p->getPluginType() + "@" + p->state.getProperty (ids::moshPresetId).toString());
        return out.joinIntoString (",");
    };
    auto trackJson = [&] (const String& trackId)
    {
        const auto tracks = ops.snapshot().getProperty ("tracks", var());
        if (auto* arr = tracks.getArray())
            for (const auto& t : *arr)
                if (t.getProperty ("id", var()).toString() == trackId)
                {
                    auto copy = t.clone();
                    roundNumbers (copy);
                    return juce::JSON::toString (copy);
                }
        return String();
    };
    auto undoSteps = [&] { return eng.edit().getUndoManager().getUndoDescriptions().size(); };
    auto lastLogLine = [&]
    {
        const auto entries = dataOf (command (ops, "get_command_log", object ({ { "limit", 1 } }))).getProperty ("entries", var());
        return entries.size() > 0 ? entries[0] : var();
    };
    auto bundledFile = [&] (const char* stem)
    {
        const auto found = named (listed (ops, chainKey), chainKey, stem);
        return found.size() == 1 && str (found[0], "source") == "bundled" ? str (found[0], "file") : String();
    };
    auto flag = [] (const var& result, const char* key, bool fallback)
    {
        const auto v = result.getProperty ("data", var()).getProperty (key, var());
        return v.isBool() ? (bool) v : fallback;
    };
    auto nameOf = [&] (const String& trackId)
    {
        auto* t = trackFor (eng, trackId);
        return t != nullptr ? t->getName() : String();
    };

    // ── PRESET-APPLY REPLACE ─────────────────────────────────────────────────────────
    section ("PRESET-APPLY REPLACE: another preset replaces the one on the track, one undo step");
    {
        const auto cleanFile = bundledFile ("mosh-clean-lead-v0");
        const auto tunedFile = bundledFile ("mosh-tuned-lead-v0");
        check (cleanFile.isNotEmpty() && tunedFile.isNotEmpty(), "the two bundled chains are listed");

        // This section counts undo steps, and the preset sections before it fill one project's
        // history: at the undo manager's cap a new step pushes the oldest one out and the
        // count stays the same (seen 2026-12-15). So it starts from an empty history.
        auto& history = eng.edit().getUndoManager();
        const int unitsHeld = history.getNumberOfUnitsTakenUpByStoredCommands(), stepsHeld = undoSteps();
        history.clearUndoHistory();
        check (undoSteps() == 0, "the undo history starts empty here (it held " + String (stepsHeld) + " steps, "
                                     + String (unitsHeld) + " units)");

        // The user's preset: a soft clipper into a phaser, values off their defaults.
        const auto source = newTrack ("FF4 Swap Source");
        const bool built = moveOffDefaults (source, load (source, "softclip"), 11)
                        && moveOffDefaults (source, load (source, "phaser"), 12);
        const auto savedSwap = save (source, "FF4 Swap");
        const auto swapFile = str (dataOf (savedSwap), "file");
        check (built && ok (savedSwap) && File (swapFile).existsAsFile(), "a two-stage user preset is saved");

        // The track under test: the producer's own EQ, then Clean Lead.
        const auto track = newTrack ("FF4 Swap");
        check (load (track, "4bandEq") != nullptr && ok (apply (track, cleanFile)), "the producer's EQ, then Clean Lead");
        check (tagsOf (track) == "4bandEq@,lowpass@mosh.clean-lead,compressor@mosh.clean-lead",
               "the rack is the EQ and the two Clean Lead stages (" + tagsOf (track) + ")");
        check (ok (command (ops, "rename_track", object ({ { "trackId", track }, { "name", "FF4 Swap Renamed" } }))),
               "a real edit (rename) is the newest undo step");

        const auto withClean = trackJson (track);
        const int steps = undoSteps();
        const auto swapped = apply (track, swapFile);
        check (ok (swapped) && flag (swapped, "changed", false) && flag (swapped, "replaced", false) && ! flag (swapped, "adopted", true)
                   && str (dataOf (swapped), "presetId") == "user.ff4-swap",
               "applying the user preset over Clean Lead: changed:true, replaced:true, adopted:false"
                   + (ok (swapped) ? String() : " -- " + errorOf (swapped)));
        check (tagsOf (track) == "4bandEq@,softclip@user.ff4-swap,phaser@user.ff4-swap",
               "...Clean Lead's stages are gone, the user preset is where they were, and the EQ stayed ("
                   + tagsOf (track) + ")");
        check (dataOf (swapped).getProperty ("stages", var()).size() == 2, "...the result reads back the two new stages");
        check (undoSteps() == steps + 1, "...as exactly one undo step (" + String (undoSteps() - steps) + ")");
        const auto withSwap = trackJson (track);
        check (ok (command (ops, "undo")) && trackJson (track) == withClean,
               "ONE undo brings the EQ and Clean Lead back exactly");
        check (ok (command (ops, "redo")) && trackJson (track) == withSwap, "redo puts the user preset back");

        // A third preset, and a leftover of it: every tagged stage goes, whatever its id.
        const auto tuned = apply (track, tunedFile);
        check (ok (tuned) && flag (tuned, "replaced", false)
                   && tagsOf (track) == "4bandEq@,moshAutoTune@mosh.tuned-lead,lowpass@mosh.tuned-lead,compressor@mosh.tuned-lead",
               "Tuned Lead over the user preset replaces it too (" + tagsOf (track) + ")");
        const auto tunedPlugins = visiblePlugins (eng, track);
        check (tunedPlugins.size() == 4
                   && ok (command (ops, "remove_plugin", object ({ { "trackId", track }, { "index", listIndexOf (eng, track, tunedPlugins[2]) } }))),
               "the producer removes Tuned Lead's high-pass");
        const int stepsBeforeClean = undoSteps();
        const auto cleaned = apply (track, cleanFile);
        check (ok (cleaned) && flag (cleaned, "replaced", false)
                   && tagsOf (track) == "4bandEq@,lowpass@mosh.clean-lead,compressor@mosh.clean-lead"
                   && undoSteps() == stepsBeforeClean + 1,
               "Clean Lead over a partial Tuned Lead leaves no tuned stage behind, in one step (" + tagsOf (track) + ")");

        // No empty transaction: a no-op re-apply leaves the step count alone, and the
        // next undo is the Clean Lead apply itself.
        const int stepsBeforeNoop = undoSteps();
        const auto noop = apply (track, cleanFile);
        check (ok (noop) && ! flag (noop, "changed", true) && ! flag (noop, "adopted", true) && undoSteps() == stepsBeforeNoop,
               "re-applying the preset that is there is a no-op with no undo step");
        check (ok (command (ops, "undo"))
                   && tagsOf (track) == "4bandEq@,moshAutoTune@mosh.tuned-lead,compressor@mosh.tuned-lead",
               "...and the next undo reverts the Clean Lead apply (" + tagsOf (track) + ")");
    }

    // ── PRESET-APPLY ADOPT ───────────────────────────────────────────────────────────
    section ("PRESET-APPLY ADOPT: a chain that already is the preset is tagged in place, not doubled");
    {
        const auto track = newTrack ("FF4 Adopt");
        const bool built = moveOffDefaults (track, load (track, "softclip"), 21)
                        && moveOffDefaults (track, load (track, "phaser"), 22);
        const auto saved = save (track, "FF4 Adopt");
        const auto file = str (dataOf (saved), "file");
        check (built && ok (saved) && File (file).existsAsFile(), "a two-stage chain is saved from the track");
        check (ok (command (ops, "rename_track", object ({ { "trackId", track }, { "name", "FF4 Adopt Renamed" } }))),
               "a real edit (rename) is the newest undo step");
        check (tagsOf (track) == "softclip@,phaser@", "saving tagged nothing (" + tagsOf (track) + ")");

        const auto before = visiblePlugins (eng, track);
        const auto songBefore = trackJson (track);
        const int steps = undoSteps();
        const auto adopted = apply (track, file);
        const auto after = visiblePlugins (eng, track);
        check (ok (adopted) && flag (adopted, "adopted", false) && flag (adopted, "changed", false) && ! flag (adopted, "replaced", true)
                   && str (dataOf (adopted), "presetId") == "user.ff4-adopt",
               "clicking the preset just saved from this track: adopted:true, changed:true, replaced:false"
                   + (ok (adopted) ? String() : " -- " + errorOf (adopted)));
        check (after.size() == 2 && after == before,
               "...the rack still holds the same two plugins: nothing inserted, removed or rebuilt ("
                   + String (after.size()) + " effects)");
        check (tagsOf (track) == "softclip@user.ff4-adopt,phaser@user.ff4-adopt",
               "...and they now carry the preset's tag (" + tagsOf (track) + ")");
        bool stagesTagged = after.size() == 2;
        for (int i = 0; i < after.size(); ++i)
            stagesTagged = stagesTagged && (int) after[i]->state.getProperty (ids::moshPresetStage, -1) == i
                        && (int) after[i]->state.getProperty (ids::moshPresetRevision, -1) == 0
                        && after[i]->state.getProperty (ids::moshPresetName).toString() == "FF4 Adopt";
        check (stagesTagged, "...with stage, revision and name, as an applied stage has");
        check (dataOf (adopted).getProperty ("stages", var()).size() == 2, "...the result reads back both stages");
        // Re-specified: the edit keeps 30 000 units of undo history (Tracktion's default),
        // and by this point in the run it can be full, when a new step pushes the oldest
        // one out and the count stands still. So the count may be steps or steps + 1; that
        // adopting added EXACTLY one step is proved by the two undos below (the first takes
        // only the tags off, the second reverts the rename).
        // Re-specified again 2026-12-14: JUCE trims by units, so one new step can push out
        // SEVERAL small old ones and the count drops (seen: 159 -> 153 once the run grew
        // the DELETE-TRACK, RENAME-PROJECT and TUNED-PRESET KEY sections). With a full
        // history any count up to steps + 1 is honest; the two undos below still prove it.
        const int grew = undoSteps() - steps;
        check ((grew == 1 || (grew <= 0 && steps >= 30)) && eng.edit().getUndoManager().getNumActionsInCurrentTransaction() > 0,
               "...as one undo step, and not an empty one (history " + String (steps) + " -> " + String (undoSteps()) + " steps)");
        const auto logged = lastLogLine();
        check (str (logged, "command") == "apply_track_preset" && (bool) logged.getProperty ("undoable", false),
               "...logged as an undoable apply_track_preset");

        const int stepsAfter = undoSteps();
        const auto again = apply (track, file);
        check (ok (again) && ! flag (again, "changed", true) && ! flag (again, "adopted", true) && undoSteps() == stepsAfter
                   && visiblePlugins (eng, track).size() == 2,
               "applying it again is a no-op: still two effects, no new undo step");

        check (ok (command (ops, "undo")) && tagsOf (track) == "softclip@,phaser@" && trackJson (track) == songBefore
                   && visiblePlugins (eng, track) == before,
               "ONE undo takes the tags off again and leaves the chain as it was (" + tagsOf (track) + ")");
        check (nameOf (track) == "FF4 Adopt Renamed" && ok (command (ops, "undo")) && nameOf (track) == "FF4 Adopt",
               "the undo after that reverts the rename: adopting left exactly one step");
        check (ok (command (ops, "redo")) && ok (command (ops, "redo")) && tagsOf (track) == "softclip@user.ff4-adopt,phaser@user.ff4-adopt",
               "redo tags them again");

        // Controls: the same two effect types with OTHER values are the producer's own,
        // and so is the same chain with one more effect in front. Neither is adopted;
        // the preset goes after them, as it always has.
        const auto other = newTrack ("FF4 Not Adopted");
        check (load (other, "softclip") != nullptr && load (other, "phaser") != nullptr, "the same effect types at their default values");
        const auto stacked = apply (other, file);
        check (ok (stacked) && ! flag (stacked, "adopted", true) && flag (stacked, "changed", false)
                   && tagsOf (other) == "softclip@,phaser@,softclip@user.ff4-adopt,phaser@user.ff4-adopt",
               "a chain of the same types with other values is not adopted: the preset goes after it (" + tagsOf (other) + ")");
        check (ok (command (ops, "undo")) && tagsOf (other) == "softclip@,phaser@", "...and one undo removes just the preset");

        const auto longer = newTrack ("FF4 Longer");
        const bool longerBuilt = load (longer, "chorus") != nullptr
                              && moveOffDefaults (longer, load (longer, "softclip"), 21)
                              && moveOffDefaults (longer, load (longer, "phaser"), 22);
        const auto longerPlugins = visiblePlugins (eng, longer);
        const auto parsed = trackpreset::parseTrackPresetText (File (file).loadFileAsString());
        check (longerBuilt && parsed.ok && longerPlugins.size() == 3
                   && trackpreset::stageMismatch (*longerPlugins[1], parsed.preset.stages[0]).isEmpty()
                   && trackpreset::stageMismatch (*longerPlugins[2], parsed.preset.stages[1]).isEmpty(),
               "a chorus, then the very same two stages value for value");
        const auto afterLonger = apply (longer, file);
        check (ok (afterLonger) && ! flag (afterLonger, "adopted", true)
                   && tagsOf (longer) == "chorus@,softclip@,phaser@,softclip@user.ff4-adopt,phaser@user.ff4-adopt",
               "a rack that holds more than the preset is not adopted (" + tagsOf (longer) + ")");

        // A bundled chain plus one effect of the producer's own, saved under a new name,
        // then clicked: the rack already IS that preset, so it is adopted whatever tags
        // it carries. (Before 2026-12-03 only the tagged stages were replaced and the
        // untagged effect stayed, so the rack ended with two of it.)
        const auto mixed = newTrack ("FF4 Mixed");
        const auto cleanForMixed = bundledFile ("mosh-clean-lead-v0");
        auto* mixedClip = (ok (apply (mixed, cleanForMixed)) ? load (mixed, "softclip") : nullptr);
        const bool mixedBuilt = mixedClip != nullptr && moveOffDefaults (mixed, mixedClip, 31);
        const auto savedMixed = save (mixed, "FF4 Mixed");
        const auto mixedFile = str (dataOf (savedMixed), "file");
        check (mixedBuilt && ok (savedMixed) && tagsOf (mixed) == "lowpass@mosh.clean-lead,compressor@mosh.clean-lead,softclip@",
               "Clean Lead plus the producer's own clipper, saved as a preset (" + tagsOf (mixed) + ")");
        const auto mixedBefore = visiblePlugins (eng, mixed);
        const auto mixedSong = trackJson (mixed);
        const auto mixedAdopted = apply (mixed, mixedFile);
        check (ok (mixedAdopted) && flag (mixedAdopted, "adopted", false) && ! flag (mixedAdopted, "replaced", true)
                   && visiblePlugins (eng, mixed) == mixedBefore
                   && tagsOf (mixed) == "lowpass@user.ff4-mixed,compressor@user.ff4-mixed,softclip@user.ff4-mixed",
               "clicking it adopts the chain: the same three plugins, no second clipper (" + tagsOf (mixed) + ")"
                   + (ok (mixedAdopted) ? String() : " -- " + errorOf (mixedAdopted)));
        const int mixedSteps = undoSteps();
        const auto mixedAgain = apply (mixed, mixedFile);
        check (ok (mixedAgain) && ! flag (mixedAgain, "changed", true) && undoSteps() == mixedSteps
                   && visiblePlugins (eng, mixed) == mixedBefore,
               "...and a second click is a no-op with no undo step");
        check (ok (command (ops, "undo")) && trackJson (mixed) == mixedSong
                   && tagsOf (mixed) == "lowpass@mosh.clean-lead,compressor@mosh.clean-lead,softclip@",
               "ONE undo puts the Clean Lead tags back (" + tagsOf (mixed) + ")");
        const auto backToClean = apply (mixed, cleanForMixed);
        check (ok (backToClean) && ! flag (backToClean, "adopted", true)
                   && tagsOf (mixed) == "lowpass@mosh.clean-lead,compressor@mosh.clean-lead,softclip@",
               "Clean Lead itself is still a no-op there: the rack holds more than it (" + tagsOf (mixed) + ")");

        // "This preset, edited": the same rack, one clipper knob moved, then the saved
        // preset clicked to get the saved sound back. The rack is the preset's effects in
        // the preset's order and two of them are tagged, so the WHOLE visible chain is
        // replaced. (Replacing only the tagged stages left the untagged clipper behind and
        // inserted a second one.)
        const bool clipMoved = moveOffDefaults (mixed, mixedClip, 32);
        const auto editedSong = trackJson (mixed);
        const int editedSteps = undoSteps();
        const auto mixedBack = apply (mixed, mixedFile);
        const auto mixedAfterBack = visiblePlugins (eng, mixed);
        check (clipMoved && editedSong != mixedSong && ok (mixedBack)
                   && flag (mixedBack, "replaced", false) && ! flag (mixedBack, "adopted", true)
                   && mixedAfterBack.size() == 3
                   && tagsOf (mixed) == "lowpass@user.ff4-mixed,compressor@user.ff4-mixed,softclip@user.ff4-mixed",
               "the saved preset clicked over its own edited chain replaces the whole rack: three effects, one clipper ("
                   + tagsOf (mixed) + ")" + (ok (mixedBack) ? String() : " -- " + errorOf (mixedBack)));
        check (undoSteps() == editedSteps + 1, "...in ONE undo step");
        const int backSteps = undoSteps();
        const auto mixedBackAgain = apply (mixed, mixedFile);
        check (ok (mixedBackAgain) && ! flag (mixedBackAgain, "changed", true) && undoSteps() == backSteps,
               "...and a second click is a no-op with no undo step");
        check (ok (command (ops, "undo")) && trackJson (mixed) == editedSong
                   && tagsOf (mixed) == "lowpass@mosh.clean-lead,compressor@mosh.clean-lead,softclip@",
               "ONE undo brings the edited rack back, the moved clipper included (" + tagsOf (mixed) + ")");

        // A rack of the same effects with NO preset tag is the producer's own: it is left
        // alone and the preset goes after it, as before.
        const auto ownRack = newTrack ("FF4 Own Rack");
        const bool ownBuilt = moveOffDefaults (ownRack, load (ownRack, "lowpass"), 33)
                           && moveOffDefaults (ownRack, load (ownRack, "compressor"), 34)
                           && moveOffDefaults (ownRack, load (ownRack, "softclip"), 35);
        const auto ownApplied = apply (ownRack, mixedFile);
        check (ownBuilt && ok (ownApplied) && ! flag (ownApplied, "replaced", true) && ! flag (ownApplied, "adopted", true)
                   && tagsOf (ownRack) == "lowpass@,compressor@,softclip@,lowpass@user.ff4-mixed,compressor@user.ff4-mixed,softclip@user.ff4-mixed",
               "an untagged rack of the same effects is not taken: the preset goes after it (" + tagsOf (ownRack) + ")");

        // A send between two effects. save_track_preset leaves sends out, so the chain it
        // wrote is the two effects; adopting judges the same chain, and so does the
        // no-op test afterwards.
        const auto split = newTrack ("FF4 Split");
        const int splitBus = (int) dataOf (command (ops, "create_bus", object ({ { "name", "FF4 Split Bus" } }))).getProperty ("busNumber", -1);
        auto* splitClip = load (split, "softclip");
        const bool splitBuilt = moveOffDefaults (split, splitClip, 41)
                             && ok (command (ops, "add_send", object ({ { "trackId", split }, { "bus", splitBus } })));
        auto* splitPhaser = load (split, "phaser");
        const bool splitMoved = moveOffDefaults (split, splitPhaser, 42);
        check (splitBuilt && splitMoved && splitClip != nullptr && splitPhaser != nullptr
                   && listIndexOf (eng, split, splitPhaser) > listIndexOf (eng, split, splitClip) + 1,
               "a clipper, a send, then a phaser: the two effects are not neighbours in the plugin list");
        const auto savedSplit = save (split, "FF4 Split");
        const auto splitFile = str (dataOf (savedSplit), "file");
        const auto splitBefore = visiblePlugins (eng, split);
        const auto splitAdopted = apply (split, splitFile);
        check (ok (savedSplit) && ok (splitAdopted) && flag (splitAdopted, "adopted", false)
                   && visiblePlugins (eng, split) == splitBefore
                   && tagsOf (split) == "softclip@user.ff4-split,phaser@user.ff4-split",
               "the chain saved around a send is adopted, not inserted a second time (" + tagsOf (split) + ")"
                   + (ok (splitAdopted) ? String() : " -- " + errorOf (splitAdopted)));
        const int splitSteps = undoSteps();
        const auto splitAgain = apply (split, splitFile);
        check (ok (splitAgain) && ! flag (splitAgain, "changed", true) && undoSteps() == splitSteps
                   && visiblePlugins (eng, split) == splitBefore,
               "...and clicking it again is a no-op: the send between the stages is not a gap");
    }

    // ── PRESET-DEFAULT ───────────────────────────────────────────────────────────────
    // The chains a new recording song starts with. Everything is saved from tracks of the
    // project the sections above left open; new_project then replaces it.
    const auto defaultsFile = sessionRoot.getChildFile ("defaults.json");
    auto setDefault = [&] (const var& role, const var& file)
    {
        auto* a = new juce::DynamicObject();
        if (! role.isVoid()) a->setProperty ("role", role);
        a->setProperty ("file", file);
        return command (ops, "set_default_track_preset", var (a));
    };
    auto defaultsDoc = [&] { return juce::JSON::parse (defaultsFile.loadFileAsString()); };
    auto defaultForOf = [&] (const String& stem)
    {
        juce::StringArray roles;
        const auto entry = userEntry (stem);
        if (auto* arr = entry.getProperty ("defaultFor", var()).getArray())
            for (const auto& r : *arr) roles.add (r.toString());
        return roles.joinIntoString (",");
    };
    auto newSong = [&] { return command (ops, "new_project", object ({ { "template", "vocal" } })); };
    /** Does every visible plugin on `trackId` equal the preset in `file`, stage for stage? */
    auto holdsPreset = [&] (const String& trackId, const File& file) -> String
    {
        const auto parsed = trackpreset::parseTrackPresetText (file.loadFileAsString());
        if (! parsed.ok) return "the preset file does not parse: " + parsed.error;
        const auto plugins = visiblePlugins (eng, trackId);
        if (plugins.size() != (int) parsed.preset.stages.size())
            return String (plugins.size()) + " effects, wanted " + String ((int) parsed.preset.stages.size());
        for (int i = 0; i < plugins.size(); ++i)
        {
            if (! trackpreset::isOwnedBy (*plugins[i], parsed.preset.id))
                return "stage " + String (i + 1) + " is not tagged " + parsed.preset.id;
            if (auto why = trackpreset::stageMismatch (*plugins[i], parsed.preset.stages[(size_t) i]); why.isNotEmpty())
                return why;
        }
        return {};
    };

    sessionRoot.deleteRecursively();   // only the two presets saved below, and no defaults.json
    File leadFile, adlibFile;
    section ("PRESET-DEFAULT: new_project template:vocal puts the saved default on Lead and Takes");
    {
        const auto leadSource = newTrack ("FF4 Lead Default Source");
        const bool leadBuilt = moveOffDefaults (leadSource, load (leadSource, "highpass"), 31)
                            && moveOffDefaults (leadSource, load (leadSource, "softclip"), 32);
        const auto adlibSource = newTrack ("FF4 Adlib Default Source");
        const bool adlibBuilt = moveOffDefaults (adlibSource, load (adlibSource, "phaser"), 33);
        leadFile = File (str (dataOf (save (leadSource, "FF4 Lead Default")), "file"));
        adlibFile = File (str (dataOf (save (adlibSource, "FF4 Adlib Default")), "file"));
        check (leadBuilt && adlibBuilt && leadFile.existsAsFile() && adlibFile.existsAsFile(), "two user presets are saved");
        const String leadStem = leadFile.getFileNameWithoutExtension(), adlibStem = adlibFile.getFileNameWithoutExtension();
        check (leadStem == "user.ff4-lead-default" && adlibStem == "user.ff4-adlib-default", "...under their slugs");
        const auto cleanFile = bundledFile ("mosh-clean-lead-v0");

        // Refusals write nothing.
        const auto broken = userChainDir.getChildFile ("ff4-default-broken.json");
        broken.replaceWithText ("{ \"kind\": \"mosh.track-chain\", \"schema\": 2 }");
        const auto outside = cb.tempPath ("ff4-default-outside.json");
        outside.replaceWithText (leadFile.loadFileAsString());
        const auto filesBefore = filesUnder (sessionRoot);
        auto refused = [&] (const var& result, const String& expect, const String& label)
        {
            check (! ok (result) && errorOf (result).contains (expect), label + " is refused: '" + errorOf (result) + "'");
            check (filesUnder (sessionRoot) == filesBefore && ! defaultsFile.exists(), label + ": nothing was written");
        };
        refused (setDefault (var(), leadFile.getFullPathName()), "role must be", "no role");
        refused (setDefault ("takes", leadFile.getFullPathName()), "role must be", "a role that is not lead or adlibs");
        refused (setDefault ("lead", 7), "file must be", "a file that is not text");
        refused (setDefault ("lead", "user.ff4-lead-default.json"), "file must be", "a relative path");
        refused (setDefault ("lead", outside.getFullPathName()), "not a track preset in the library", "a preset outside the library");
        refused (setDefault ("lead", userChainDir.getChildFile ("user.ff4-never-saved.json").getFullPathName()), "preset file not found", "a preset that does not exist");
        refused (setDefault ("lead", broken.getFullPathName()), "can't be a default", "a preset file that does not parse");
        refused (setDefault ("lead", ownerRoot.getChildFile (chainKey).getChildFile ("ff4-selftest-never-exists.json").getFullPathName()),
                 "not a track preset in the library", "a path in the owner's ~/Library/Mosh/presets");
        {
            const auto cleared = setDefault ("lead", var());
            check (ok (cleared) && ! flag (cleared, "changed", true) && ! defaultsFile.exists()
                       && dataOf (cleared).getProperty ("defaults", var()).getProperty ("lead", 1).isVoid(),
                   "clearing a role that has no default is ok and writes no file");
        }
        outside.deleteFile();
        broken.deleteFile();

        // Setting it: a machine preference, never an undo step.
        check (ok (command (ops, "rename_track", object ({ { "trackId", leadSource }, { "name", "FF4 Lead Default Renamed" } }))),
               "a real edit (rename) is the newest undo step");
        const auto renameTxn = lastLogLine().getProperty ("txn", var()).toString();
        const int steps = undoSteps();
        const int actions = eng.edit().getUndoManager().getNumActionsInCurrentTransaction();
        const auto song = juce::JSON::toString (ops.snapshot().getProperty ("tracks", var()));

        const auto setLead = setDefault ("lead", leadFile.getFullPathName());
        const auto leadEntry = dataOf (setLead).getProperty ("defaults", var()).getProperty ("lead", var());
        check (ok (setLead) && str (dataOf (setLead), "role") == "lead" && flag (setLead, "changed", false),
               "set_default_track_preset {role:'lead'} ok" + (ok (setLead) ? String() : " -- " + errorOf (setLead)));
        check (str (leadEntry, "name") == leadStem && str (leadEntry, "title") == "FF4 Lead Default"
                   && File (str (leadEntry, "file")) == leadFile && str (leadEntry, "source") == "user"
                   && dataOf (setLead).getProperty ("defaults", var()).hasProperty ("adlibs")
                   && dataOf (setLead).getProperty ("defaults", var()).getProperty ("adlibs", 1).isVoid(),
               "...the result names the Lead default {name, title, file, source:'user'} and adlibs:null");
        check (defaultsFile.existsAsFile() && (int) defaultsDoc()["schema"] == 1
                   && defaultsDoc()["trackChain"]["lead"].toString() == leadStem
                   && ! defaultsDoc()["trackChain"].hasProperty ("adlibs"),
               "...<session dir>/presets-user/defaults.json names the file stem for 'lead' only");
        check (defaultsFile.isAChildOf (sessionRoot) && ! defaultsFile.isAChildOf (ownerRoot), "...and it is inside the session dir");
        const auto setLine = lastLogLine();
        check (str (setLine, "command") == "set_default_track_preset" && setLine.getProperty ("undoable", var()).isBool()
                   && ! (bool) setLine.getProperty ("undoable", true) && setLine.getProperty ("txn", var()).toString() == renameTxn,
               "...logged undoable:false at the same history point as the rename");
        check (undoSteps() == steps && eng.edit().getUndoManager().getNumActionsInCurrentTransaction() == actions
                   && juce::JSON::toString (ops.snapshot().getProperty ("tracks", var())) == song,
               "...no undo step, no action, and the song is as it was");
        check (defaultForOf (leadStem) == "lead" && defaultForOf (adlibStem).isEmpty(),
               "list_presets: defaultFor is ['lead'] on that preset and empty on the other ('" + defaultForOf (leadStem) + "', '" + defaultForOf (adlibStem) + "')");
        bool noOtherDefault = true;
        for (const auto& p : listed (ops, chainKey))
            if (str (p, "name") != leadStem)
                noOtherDefault = noOtherDefault && p.getProperty ("defaultFor", var()).size() == 0;
        check (noOtherDefault, "...and on no other entry, bundled ones included");
        bool defaultsListed = false;
        for (const auto& p : listed (ops))
            defaultsListed = defaultsListed || str (p, "name") == "defaults" || File (str (p, "file")) == defaultsFile;
        check (! defaultsListed && countFromSource (listed (ops, chainKey), "user") == 2,
               "defaults.json is not itself listed as a preset");

        // A bundled preset can be a default too; then the user's replaces it.
        const auto setAdlibBundled = setDefault ("adlibs", cleanFile);
        const auto bundledEntry = dataOf (setAdlibBundled).getProperty ("defaults", var()).getProperty ("adlibs", var());
        check (ok (setAdlibBundled) && str (bundledEntry, "source") == "bundled" && str (bundledEntry, "name") == "mosh-clean-lead-v0"
                   && defaultsDoc()["trackChain"]["adlibs"].toString() == "mosh-clean-lead-v0"
                   && defaultsDoc()["trackChain"]["lead"].toString() == leadStem,
               "a bundled preset can be the Ad-libs default, and the Lead default is untouched");
        const auto setAdlib = setDefault ("adlibs", adlibFile.getFullPathName());
        check (ok (setAdlib) && defaultsDoc()["trackChain"]["adlibs"].toString() == adlibStem && defaultForOf (adlibStem) == "adlibs",
               "the user's preset replaces it as the Ad-libs default");
        const auto textBefore = defaultsFile.loadFileAsString();
        const auto same = setDefault ("adlibs", adlibFile.getFullPathName());
        check (ok (same) && ! flag (same, "changed", true) && defaultsFile.loadFileAsString() == textBefore,
               "setting the same default again changes nothing");
        check (nameOf (leadSource) == "FF4 Lead Default Renamed" && ok (command (ops, "undo")) && nameOf (leadSource) == "FF4 Lead Default Source"
                   && defaultsDoc()["trackChain"]["lead"].toString() == leadStem,
               "the next undo reverts the rename, and does not touch the defaults");

        // The template uses them.
        const auto made = newSong();
        const auto d = dataOf (made);
        const auto lead = str (d, "leadTrackId"), takes = str (d, "takesTrackId"), adlib = str (d, "adlibTrackId"), beat = str (d, "beatTrackId");
        check (ok (made) && lead.isNotEmpty() && takes.isNotEmpty() && adlib.isNotEmpty(), "new_project {template:'vocal'} ok");
        check (str (d, "leadPreset") == "user.ff4-lead-default" && str (d, "takesPreset") == "user.ff4-lead-default"
                   && str (d, "adlibPreset") == "user.ff4-adlib-default",
               "the result names the user's presets on Lead, Takes and Ad-libs (" + str (d, "leadPreset") + ", "
                   + str (d, "takesPreset") + ", " + str (d, "adlibPreset") + ")");
        check (str (d, "leadPresetSource") == "user-default" && str (d, "adlibPresetSource") == "user-default",
               "...as user-default (" + str (d, "leadPresetSource") + ", " + str (d, "adlibPresetSource") + ")");
        check (! d.hasProperty ("presetFallback"), "...and there is no presetFallback key");
        check (tagsOf (lead) == "lowpass@user.ff4-lead-default,softclip@user.ff4-lead-default" && tagsOf (takes) == tagsOf (lead),
               "Lead vocal and its Takes lane carry the saved Lead default, and nothing else (" + tagsOf (lead) + " / " + tagsOf (takes) + ")");
        check (holdsPreset (lead, leadFile).isEmpty() && holdsPreset (takes, leadFile).isEmpty(),
               "...value for value" + (holdsPreset (lead, leadFile).isEmpty() ? String() : " -- " + holdsPreset (lead, leadFile)));
        check (tagsOf (adlib) == "phaser@user.ff4-adlib-default" && holdsPreset (adlib, adlibFile).isEmpty(),
               "Ad-libs carries the saved Ad-libs default (" + tagsOf (adlib) + ")");
        check (visiblePlugins (eng, beat).isEmpty(), "the Beat track has no effects");
        check (defaultsDoc()["trackChain"]["lead"].toString() == leadStem, "a new song does not change the defaults");

        // Clearing one role puts just that role back on the Mosh chain.
        const auto clearedLead = setDefault ("lead", var());
        check (ok (clearedLead) && flag (clearedLead, "changed", false)
                   && dataOf (clearedLead).getProperty ("defaults", var()).getProperty ("lead", 1).isVoid()
                   && str (dataOf (clearedLead).getProperty ("defaults", var()).getProperty ("adlibs", var()), "name") == adlibStem
                   && ! defaultsDoc()["trackChain"].hasProperty ("lead") && defaultsDoc()["trackChain"]["adlibs"].toString() == adlibStem
                   && defaultForOf (leadStem).isEmpty(),
               "file:null clears the Lead default and leaves the Ad-libs one");
        const auto back = dataOf (newSong());
        check (str (back, "leadPreset") == "mosh.tuned-lead" && str (back, "takesPreset") == "mosh.tuned-lead"
                   && str (back, "leadPresetSource") == "bundled"
                   && str (back, "adlibPreset") == "user.ff4-adlib-default" && str (back, "adlibPresetSource") == "user-default",
               "the next new song: Tuned Lead on the Lead as 'bundled', the user's chain still on Ad-libs ("
                   + str (back, "leadPreset") + "/" + str (back, "leadPresetSource") + ", " + str (back, "adlibPreset") + "/" + str (back, "adlibPresetSource") + ")");
        check (tagsOf (str (back, "leadTrackId")) == "moshAutoTune@mosh.tuned-lead,lowpass@mosh.tuned-lead,compressor@mosh.tuned-lead"
                   && tagsOf (str (back, "takesTrackId")) == tagsOf (str (back, "leadTrackId")),
               "...and the Lead and Takes racks are the three Tuned Lead stages");
    }

    // ── PRESET-DEFAULT FALLBACK ──────────────────────────────────────────────────────
    section ("PRESET-DEFAULT FALLBACK: a missing or invalid default gives the bundled chain and says so");
    {
        const String tunedTags ("moshAutoTune@mosh.tuned-lead,lowpass@mosh.tuned-lead,compressor@mosh.tuned-lead");
        const String cleanTags ("lowpass@mosh.clean-lead,compressor@mosh.clean-lead");
        const String leadStem = leadFile.getFileNameWithoutExtension();
        const auto leadText = leadFile.loadFileAsString();
        check (ok (setDefault ("lead", leadFile.getFullPathName())) && ok (setDefault ("adlibs", adlibFile.getFullPathName())),
               "both roles have a user default");
        auto songIs = [&] (const var& d, const String& leadId, const String& leadSource, const String& leadTags,
                           const String& adlibId, const String& adlibSource, const String& adlibTags)
        {
            return str (d, "leadPreset") == leadId && str (d, "takesPreset") == leadId && str (d, "leadPresetSource") == leadSource
                && str (d, "adlibPreset") == adlibId && str (d, "adlibPresetSource") == adlibSource
                && tagsOf (str (d, "leadTrackId")) == leadTags && tagsOf (str (d, "takesTrackId")) == leadTags
                && tagsOf (str (d, "adlibTrackId")) == adlibTags;
        };
        auto said = [&] (const var& d)
        {
            return str (d, "leadPreset") + "/" + str (d, "leadPresetSource") + " [" + tagsOf (str (d, "leadTrackId")) + "], "
                 + str (d, "adlibPreset") + "/" + str (d, "adlibPresetSource") + " [" + tagsOf (str (d, "adlibTrackId")) + "]";
        };

        // Control: with both files in place the user's chains are what a song gets.
        const auto healthy = dataOf (newSong());
        check (songIs (healthy, "user.ff4-lead-default", "user-default", "lowpass@user.ff4-lead-default,softclip@user.ff4-lead-default",
                       "user.ff4-adlib-default", "user-default", "phaser@user.ff4-adlib-default"),
               "control: both defaults present -> both user chains (" + said (healthy) + ")");

        // The Lead default's file is removed behind Mosh's back (not delete_track_preset,
        // which would clear the default): defaults.json still names it.
        check (leadFile.deleteFile() && defaultsDoc()["trackChain"]["lead"].toString() == leadStem,
               "the Lead default's file is gone from disk; defaults.json still names it");
        const auto missing = dataOf (newSong());
        check (songIs (missing, "mosh.tuned-lead", "bundled-fallback", tunedTags,
                       "user.ff4-adlib-default", "user-default", "phaser@user.ff4-adlib-default"),
               "a missing Lead default -> Tuned Lead on Lead and Takes as 'bundled-fallback'; Ad-libs keeps its own ("
                   + said (missing) + ")");
        const auto afterMissing = setDefault ("adlibs", adlibFile.getFullPathName());
        check (ok (afterMissing) && dataOf (afterMissing).getProperty ("defaults", var()).getProperty ("lead", 1).isVoid(),
               "set_default_track_preset reports the missing Lead default as null");

        // The file is back but does not parse.
        check (leadFile.replaceWithText ("{ \"kind\": \"mosh.track-chain\", \"schema\": 2, \"id\": \"user.ff4-lead-default\" }"),
               "the Lead default's file is now one that does not parse");
        const auto listedBroken = userEntry (leadStem);
        check (! (bool) listedBroken.getProperty ("valid", true) && defaultForOf (leadStem) == "lead",
               "list_presets shows it valid:false and still defaultFor ['lead']");
        const auto invalid = dataOf (newSong());
        check (songIs (invalid, "mosh.tuned-lead", "bundled-fallback", tunedTags,
                       "user.ff4-adlib-default", "user-default", "phaser@user.ff4-adlib-default"),
               "an invalid Lead default -> the same bundled fallback (" + said (invalid) + ")");

        // The Ad-libs default breaks too.
        check (adlibFile.deleteFile(), "the Ad-libs default's file is gone as well");
        const auto bothGone = dataOf (newSong());
        check (songIs (bothGone, "mosh.tuned-lead", "bundled-fallback", tunedTags, "mosh.clean-lead", "bundled-fallback", cleanTags),
               "both defaults unusable -> both bundled chains, both 'bundled-fallback' (" + said (bothGone) + ")");

        // Repaired, the default is used again: the fallback did not rewrite defaults.json.
        check (leadFile.replaceWithText (leadText) && defaultsDoc()["trackChain"]["lead"].toString() == leadStem,
               "the Lead default's file is restored; defaults.json was never rewritten by a fallback");
        const auto repaired = dataOf (newSong());
        check (str (repaired, "leadPreset") == "user.ff4-lead-default" && str (repaired, "leadPresetSource") == "user-default"
                   && holdsPreset (str (repaired, "leadTrackId"), leadFile).isEmpty(),
               "with the file back the user's Lead default applies again (" + said (repaired) + ")");

        // No default at all, and a broken user file that shares the bundled chain's stem:
        // the bundled chain is read from the bundled root, so it still goes on, as 'bundled'.
        check (ok (setDefault ("lead", var())) && ok (setDefault ("adlibs", var())), "both defaults cleared");
        const auto shadow = userChainDir.getChildFile ("mosh-tuned-lead-v0.json");
        check (shadow.replaceWithText ("{ not json"), "a broken user file named like the bundled Tuned Lead");
        const auto shadowed = named (listed (ops, chainKey), chainKey, "mosh-tuned-lead-v0");
        check (shadowed.size() == 1 && str (shadowed[0], "source") == "user" && ! (bool) shadowed[0].getProperty ("valid", true),
               "...which list_presets shows in place of the bundled one");
        const auto plain = dataOf (newSong());
        check (songIs (plain, "mosh.tuned-lead", "bundled", tunedTags, "mosh.clean-lead", "bundled", cleanTags),
               "no default set -> the bundled chains as 'bundled', unshadowed (" + said (plain) + ")");
        shadow.deleteFile();

        // A defaults.json nobody can read is no default; setting one replaces it.
        check (defaultsFile.replaceWithText ("{ not json"), "defaults.json is unreadable");
        const auto unreadable = dataOf (newSong());
        check (songIs (unreadable, "mosh.tuned-lead", "bundled", tunedTags, "mosh.clean-lead", "bundled", cleanTags),
               "an unreadable defaults.json -> the bundled chains as 'bundled' (" + said (unreadable) + ")");
        check (ok (setDefault ("lead", leadFile.getFullPathName())) && (int) defaultsDoc()["schema"] == 1
                   && defaultsDoc()["trackChain"]["lead"].toString() == leadStem,
               "...and setting a default replaces it with a readable one");

        // delete_track_preset on the default clears it (the reader this was written for).
        const auto gone = remove (leadFile.getFullPathName());
        const auto cleared = dataOf (gone).getProperty ("clearedDefaults", var());
        check (ok (gone) && cleared.size() == 1 && cleared[0].toString() == "lead" && ! defaultsDoc()["trackChain"].hasProperty ("lead"),
               "deleting the default preset through the command clears the role");
        const auto afterDelete = dataOf (newSong());
        check (str (afterDelete, "leadPreset") == "mosh.tuned-lead" && str (afterDelete, "leadPresetSource") == "bundled",
               "...so the next song is plain 'bundled', not a fallback (" + said (afterDelete) + ")");
    }

    // Leave the library empty for the template sections that follow.
    sessionRoot.deleteRecursively();
    check (countFromSource (listed (ops), "user") == 0 && ! sessionRoot.exists(),
           "the session's user library is empty again");
}
} // namespace mosh
