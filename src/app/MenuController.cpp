#include "MenuController.h"

namespace mosh
{
using namespace menumodel;

namespace
{
    // U+2026 HORIZONTAL ELLIPSIS built from the code point: a raw "\xe2\x80\xa6" UTF-8
    // string literal mis-decoded to "â¦" in the NSMenu title on this toolchain.
    juce::String ellipsis() { return juce::String::charToString (static_cast<juce::juce_wchar> (0x2026)); }
}

MenuController::MenuController (ActionSink s, RecentProvider r, UpdateAction u)
    : sink (std::move (s)), recents (std::move (r)), checkForUpdates (std::move (u))
{
    commands.target = this;                       // route invocations to perform()
    commands.registerAllCommandsForTarget (this); // register command info + key-equivalents
    setApplicationCommandManagerToWatch (&commands);

   #if JUCE_MAC
    // The single top-level menu bar across the whole app (macOS). JUCE supplies the
    // standard application menu (incl. Quit) from the app name automatically; Settings…
    // ⌘, always goes in it (2026-12-14). JUCE adds these extra items through its command
    // manager, so ⌘, is a real key-equivalent that invokes perform().
    //
    // The updates item is added ONLY when an updater actually exists (Sparkle compiled
    // in AND a feed URL configured). A permanently-dead "Check for Updates…" would be a
    // worse answer than no item: it reads as "this app checks for updates" to a user
    // who would then never get one.
    juce::PopupMenu appMenuItems;
    appMenuItems.addCommandItem (&commands, appSettings);
    if (checkForUpdates)
        appMenuItems.addItem (appCheckForUpdatesID, "Check for Updates" + ellipsis());
    juce::MenuBarModel::setMacMainMenu (this, &appMenuItems);
   #endif
}

MenuController::~MenuController()
{
   #if JUCE_MAC
    juce::MenuBarModel::setMacMainMenu (nullptr);
   #endif
}

juce::StringArray MenuController::getMenuBarNames()
{
    return menuBarNames();
}

juce::PopupMenu MenuController::getMenuForIndex (int topLevelMenuIndex, const juce::String&)
{
    juce::PopupMenu menu;
    auto build = [&] (const auto& entries)
    {
        for (const auto& e : entries)
        {
            switch (e.kind)
            {
                case Entry::Kind::command:   menu.addCommandItem (&commands, e.id); break;
                case Entry::Kind::separator: menu.addSeparator(); break;
                case Entry::Kind::recentSubmenu:
                {
                    // Open Recent ▸ — rebuilt from the session snapshot each time the menu shows.
                    juce::PopupMenu recentMenu;
                    const auto rp = recents ? recents() : juce::var();
                    const int n = (rp.isArray() ? rp.size() : 0);
                    if (n > 0)
                    {
                        for (int i = 0; i < n && i < maxRecentItems; ++i)
                        {
                            auto name = rp[i].getProperty ("name", {}).toString();
                            if (name.isEmpty())
                                name = juce::File (rp[i].getProperty ("path", {}).toString()).getFileName();
                            recentMenu.addItem (recentBaseID + i, name);
                        }
                    }
                    else
                    {
                        recentMenu.addItem (recentNoneID, "No Recent Projects", false, false);
                    }
                    menu.addSubMenu ("Open Recent", recentMenu);
                    break;
                }
                case Entry::Kind::templatesSubmenu:
                {
                    // Templates ▸ Full Studio (a view, not a command) and Mix Focus (soon).
                    // No checkmark: it would need a menu refresh per posture change, and
                    // refreshing the NSMenu bar often crashed it (2026-09-23).
                    juce::PopupMenu templates;
                    for (const auto& row : kTemplatesMenu)
                    {
                        if (row.disabledTitle == nullptr) templates.addCommandItem (&commands, row.id);
                        else                              templates.addItem (row.id, row.disabledTitle, false, false);
                    }
                    menu.addSubMenu ("Templates", templates);
                    break;
                }
            }
        }
    };

    if (topLevelMenuIndex == 0)      build (kFileMenu);
    else if (topLevelMenuIndex == 1) build (kEditMenu);
    else if (topLevelMenuIndex == 2) build (kTransportMenu);
    else if (topLevelMenuIndex == 3) build (kHelpMenu);
    return menu;
}

void MenuController::menuItemSelected (int menuItemID, int /*topLevelMenuIndex*/)
{
    // Only the dynamic Open-Recent items and the application-menu extras arrive here;
    // command items go via perform().
    if (menuItemID == appCheckForUpdatesID)
    {
        if (checkForUpdates)
            checkForUpdates();
        return;
    }

    if (menuItemID >= recentBaseID && menuItemID < recentBaseID + maxRecentItems)
    {
        const int i = menuItemID - recentBaseID;
        const auto rp = recents ? recents() : juce::var();
        if (rp.isArray() && i < rp.size())
        {
            const auto path = rp[i].getProperty ("path", {}).toString();
            if (path.isNotEmpty())
                fire ("open_project", path);
        }
    }
}

void MenuController::getAllCommands (juce::Array<juce::CommandID>& c)
{
    for (const int id : allCommandIds())
        c.add (id);
}

void MenuController::getCommandInfo (juce::CommandID commandID, juce::ApplicationCommandInfo& result)
{
    using namespace juce;
    const auto* spec = findCommand (commandID);
    if (spec == nullptr)
        return;
    result.setInfo (String (spec->title) + (spec->ellipsis ? ellipsis() : String()), spec->description, spec->category, 0);
    if (spec->key != 0)
        result.addDefaultKeypress (spec->key, spec->shift ? (ModifierKeys::commandModifier | ModifierKeys::shiftModifier)
                                                          : ModifierKeys::commandModifier);
}

bool MenuController::perform (const juce::ApplicationCommandTarget::InvocationInfo& info)
{
    if (info.commandID == fileClose)
    {
        if (auto* app = juce::JUCEApplication::getInstance())
            app->systemRequestedQuit();
        return true;
    }
    const auto action = actionFor (info.commandID);
    if (action.isEmpty())
        return false;
    fire (action);
    return true;
}

void MenuController::fire (const juce::String& action, const juce::String& file)
{
    if (! sink)
        return;
    auto* o = new juce::DynamicObject();
    o->setProperty ("action", action);
    if (file.isNotEmpty())
        o->setProperty ("file", file);
    sink (juce::var (o));
}

} // namespace mosh
