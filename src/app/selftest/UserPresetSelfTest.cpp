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

        overrideRoot.deleteRecursively();
        probe.deleteFile();
        check (countFromSource (listed (ops), "user") == 0, "the probes are gone again");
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
    section ("PRESET-SAVE: a saved chain re-applies exactly (schema 2, every native processor)");
    {
        // Two chains cover the table's eleven rows (a preset holds eight stages).
        const std::vector<std::vector<const char*>> chains {
            { "highpass", "compressor", "moshAutoTune", "4bandEq", "reverb", "delay", "chorus", "phaser" },
            { "lowpass", "pitchShifter", "softclip", "moshXFeedback" },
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
            check (preset.schema == 2 && preset.id == wantedId && preset.name == title && preset.revision == 0
                       && preset.provenance["source"].toString() == "user"
                       && preset.provenance["fromTrack"].toString() == (chainNumber == 1 ? "FF4 Source A" : "FF4 Source B")
                       && preset.provenance["savedAt"].toString().isNotEmpty()
                       && preset.validation["listening"].toString() == "not reviewed",
                   tag + ": schema 2, the id and title, and provenance that says a user saved it");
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
        const auto ott = newTrack ("FF4 Ott");
        load (ott, "compressor");
        auto* ottPlugin = load (ott, "moshOTT");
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
        check (goodComp != nullptr && goodDelay != nullptr && ottPlugin != nullptr && limiterComp != nullptr
                   && autoDelay != nullptr && empty.isNotEmpty() && keys.isNotEmpty() && drums.isNotEmpty()
                   && returnTrack.isNotEmpty() && visiblePlugins (eng, full).size() == trackpreset::kMaxStages + 1,
               "refusal fixture tracks built");
        check (thirdBuilt, "a third-party (te::ExternalPlugin) fixture is on a track");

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
        refused (save (ott, "x"), "Can't save: Mosh OTT can't be saved in a preset yet.", false, "a chain with Mosh OTT");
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
    section ("PRESET-SAVE UNDO: save and delete open no transaction");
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

    // Leave the library empty for the template sections that follow.
    sessionRoot.deleteRecursively();
    check (countFromSource (listed (ops), "user") == 0 && ! sessionRoot.exists(),
           "the session's user library is empty again");
}
} // namespace mosh
