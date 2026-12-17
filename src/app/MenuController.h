#pragma once

#include "MenuModel.h"

#include <juce_gui_extra/juce_gui_extra.h>
#include <functional>

namespace mosh
{
/** The native macOS menu bar (File, Edit, Transport, Help, plus Settings… ⌘, in the
    application menu); what is in it is MenuModel.h. It does NOT mutate Tracktion or call
    MoshOps directly: every item forwards a `{ action, file? }` intent to the WebView
    over the bridge's event channel, and the UI's single runAction dispatcher turns
    it into the corresponding MoshOps command (reusing the existing native file
    pickers for Open/Save As/Export). That keeps ONE definition of each command and
    matches the swappable-seam rule — the menu is just another client of the seam. The
    shell intents (New Vocal Song, Templates › Full Studio, Help › Getting Started
    Checklist, Settings…) are handled by the V3 shell itself (ui/src/v3/nativeMenu.ts).

    Accelerators (⌘N/⌘O/⌘S/⇧⌘S/⇧⌘R, ⌘Z/⇧⌘Z/⌘X/⌘C/⌘V, ⌘,) are real NSMenu key-equivalents;
    the WebView keyboard layer YIELDS those chords when a native menu is present, so a
    keystroke fires exactly once (via the menu → forwarded here → runAction). Delete AND
    Space are intentionally NOT given key-equivalents (a modifier-less equivalent hijacks
    the key from the DOM before any responder sees it) — the web layer owns both. */
class MenuController : public juce::MenuBarModel,
                      public juce::ApplicationCommandTarget
{
public:
    /** Forwards a menu intent to the WebView: a JSON object { action, file? }. */
    using ActionSink = std::function<void (const juce::var&)>;
    /** Returns the session's recentProjects array ([{ path, name }], newest-first). */
    using RecentProvider = std::function<juce::var()>;
    /** Invoked by the application menu's "Check for Updates…" item (FS-K2). Pass an
        empty function when no updater is configured — the item is then not added at
        all, rather than added and inert. */
    using UpdateAction = std::function<void()>;

    MenuController (ActionSink sink, RecentProvider recents, UpdateAction checkForUpdates = {});
    ~MenuController() override;

    /** Rebuild the menus (e.g. after the Recent list changed). Message thread only. */
    void refresh() { menuItemsChanged(); }

    // MenuBarModel ----------------------------------------------------------------
    juce::StringArray getMenuBarNames() override;
    juce::PopupMenu getMenuForIndex (int topLevelMenuIndex, const juce::String& menuName) override;
    void menuItemSelected (int menuItemID, int topLevelMenuIndex) override;

    // ApplicationCommandTarget ----------------------------------------------------
    juce::ApplicationCommandTarget* getNextCommandTarget() override { return nullptr; }
    void getAllCommands (juce::Array<juce::CommandID>& commands) override;
    void getCommandInfo (juce::CommandID commandID, juce::ApplicationCommandInfo& result) override;
    bool perform (const juce::ApplicationCommandTarget::InvocationInfo& info) override;

private:
    void fire (const juce::String& action, const juce::String& file = {});

    // MenuController is the command target, but it is not a Component, so the default
    // focus-based getFirstCommandTarget() can never reach it — leaving every menu item
    // disabled and un-invokable. This manager pins the target explicitly so menu clicks
    // and accelerators route to perform().
    struct TargetedCommandManager : juce::ApplicationCommandManager
    {
        juce::ApplicationCommandTarget* target = nullptr;
        juce::ApplicationCommandTarget* getFirstCommandTarget (juce::CommandID) override { return target; }
    };

    TargetedCommandManager commands;
    ActionSink sink;
    RecentProvider recents;
    UpdateAction checkForUpdates;

    JUCE_DECLARE_NON_COPYABLE_WITH_LEAK_DETECTOR (MenuController)
};

} // namespace mosh
