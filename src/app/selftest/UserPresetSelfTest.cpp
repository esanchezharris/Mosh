// The user's preset library, engine-linked. Every file this writes is inside the harness
// session dir or a selftest temp dir; the owner's ~/Library/Mosh/presets is only ever
// compared against as a path, never opened.
#include "UserPresetSelfTest.h"
#include "engine/MoshEngine.h"
#include "moshops/MoshOps.h"
#include "moshops/TrackPreset.h"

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
}
} // namespace mosh
