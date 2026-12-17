// The native macOS menu bar's model (src/app/MenuModel.h): menus, order, titles, key
// equivalents and the intent each item forwards. Friends round 2 (2026-12-14) moved the song
// title's dropdown into the menu bar (File › New Vocal Song, Templates ›, Help › Getting
// Started Checklist, Settings… ⌘,). MenuController builds the NSMenu bar from this; MoshTests
// cannot link juce_gui_basics, so the model is what is tested here. Engine-free.
#include <catch2/catch_test_macros.hpp>
#include "app/MenuModel.h"

#include <set>

using namespace mosh::menumodel;

namespace
{
juce::StringArray titlesOf (const auto& entries)
{
    juce::StringArray out;
    for (const auto& e : entries)
    {
        switch (e.kind)
        {
            case Entry::Kind::command:
            {
                const auto* c = findCommand (e.id);
                out.add (c == nullptr ? juce::String ("?") : juce::String (c->title) + (c->ellipsis ? "..." : ""));
                break;
            }
            case Entry::Kind::separator:        out.add ("-"); break;
            case Entry::Kind::recentSubmenu:    out.add ("Open Recent >"); break;
            case Entry::Kind::templatesSubmenu: out.add ("Templates >"); break;
        }
    }
    return out;
}
}

TEST_CASE ("menu bar: File, Edit, Transport, Help", "[menu]")
{
    CHECK (menuBarNames() == juce::StringArray { "File", "Edit", "Transport", "Help" });
}

TEST_CASE ("menu bar: the File menu's order", "[menu]")
{
    CHECK (titlesOf (kFileMenu).joinIntoString (" | ")
           == "New Song | New Vocal Song | Open... | Open Recent > | - | Save | Save As... | - | Export Audio... | - | Templates > | - | Close");
    CHECK (titlesOf (kHelpMenu) == juce::StringArray { "Getting Started Checklist" });
    CHECK (titlesOf (kTransportMenu) == juce::StringArray { "Play/Pause" });
}

TEST_CASE ("menu bar: Templates has Full Studio and Mix Focus (soon), and nothing in the menu bar routes into the Booth", "[menu]")
{
    juce::StringArray rows;
    for (const auto& r : kTemplatesMenu)
    {
        const auto* c = r.disabledTitle == nullptr ? findCommand (r.id) : nullptr;
        rows.add (r.disabledTitle != nullptr ? juce::String (r.disabledTitle) : c != nullptr ? juce::String (c->title) : juce::String ("?"));
    }
    CHECK (rows == juce::StringArray { "Full Studio", "Mix Focus (soon)" });
    // Owner rule (2026-11-16): nothing routes into the Booth, and it has no menu entry.
    auto booth = [] (const char* s) { return s != nullptr && juce::String (s).containsIgnoreCase ("booth"); };
    for (const auto& c : kCommands)
    {
        CHECK_FALSE (booth (c.title));
        CHECK_FALSE (booth (c.description));
        CHECK_FALSE (booth (c.action));
    }
    for (const auto& r : kTemplatesMenu)
        CHECK_FALSE (booth (r.disabledTitle));
    for (const auto& name : menuBarNames())
        CHECK_FALSE (name.containsIgnoreCase ("booth"));
}

TEST_CASE ("menu bar: each item forwards its intent", "[menu]")
{
    CHECK (actionFor (fileNew) == "new_project");
    CHECK (actionFor (fileNewVocal) == "new_vocal_song");
    CHECK (actionFor (fileTemplateStudio) == "template_studio");
    CHECK (actionFor (helpGettingStarted) == "open_checklist");
    CHECK (actionFor (appSettings) == "open_settings");
    CHECK (actionFor (fileOpen) == "open_project");
    CHECK (actionFor (fileExport) == "export_audio");
    CHECK (actionFor (fileClose).isEmpty());                 // handled natively: quit
    CHECK (actionFor (templateMixFocusID).isEmpty());        // disabled, not a command
    for (const auto& a : shellActions())
    {
        bool found = false;
        for (const auto& c : kCommands)
            found = found || (c.action != nullptr && a == c.action);
        CHECK (found);
    }
}

TEST_CASE ("menu bar: key equivalents", "[menu]")
{
    auto keyOf = [] (int id) { const auto* c = findCommand (id); REQUIRE (c != nullptr); return std::pair { c->key, c->shift }; };
    CHECK (keyOf (fileNew) == std::pair { 'n', false });
    CHECK (keyOf (fileOpen) == std::pair { 'o', false });
    CHECK (keyOf (fileSave) == std::pair { 's', false });
    CHECK (keyOf (fileSaveAs) == std::pair { 's', true });
    CHECK (keyOf (fileExport) == std::pair { 'r', true });
    CHECK (keyOf (appSettings) == std::pair { ',', false });
    // No key-equivalent: Close (⌘W quit the app), Delete and Play/Pause (a modifier-less
    // equivalent steals the key from text fields), and the new shell items.
    for (const int id : { (int) fileClose, (int) editDelete, (int) transportPlayPause, (int) fileNewVocal,
                          (int) fileTemplateStudio, (int) helpGettingStarted })
        CHECK (keyOf (id).first == 0);
    // No chord is bound twice.
    std::set<std::pair<char, bool>> seen;
    for (const auto& c : kCommands)
        if (c.key != 0)
            CHECK (seen.insert ({ c.key, c.shift }).second);
}

TEST_CASE ("menu bar: command ids are unique, appended, and clear of the other id ranges", "[menu]")
{
    std::set<int> ids;
    for (const auto& c : kCommands)
    {
        CHECK (ids.insert (c.id).second);
        CHECK (c.id >= fileNew);
        CHECK (c.id < recentBaseID);                         // never an Open Recent item
        CHECK (c.id != templateMixFocusID);
        CHECK (c.id != appCheckForUpdatesID);
    }
    // The ids that existed before 2026-12-14 keep their values.
    CHECK ((int) fileNew == 0x6d01);
    CHECK ((int) transportPlayPause == 0x6d0d);
    CHECK ((int) fileNewVocal == 0x6d0e);
    CHECK ((int) appSettings == 0x6d11);
    CHECK (templateMixFocusID < recentBaseID);
    // Every id a menu names is a registered command.
    for (const auto& e : kFileMenu)
        if (e.kind == Entry::Kind::command) CHECK (findCommand (e.id) != nullptr);
    CHECK (allCommandIds().size() == (int) std::size (kCommands));
}
