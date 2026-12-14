// The native macOS menu bar's model: which menus, which items in which order, what each
// item is called, which key-equivalent it has, and which intent it forwards to the
// WebView. Pure, juce_core only, so MoshTests can unit it (tests/test_menu_model.cpp)
// without juce_gui_basics; MenuController.cpp builds the real NSMenu bar from it.
//
// Every item forwards `{ action }` over the bridge's 'mosh_menu' event. The file and edit
// actions go to the UI's runAction (ui/src/menuActions.ts); the SHELL actions
// (kShellActions) are view intents the V3 shell handles itself (ui/src/v3/nativeMenu.ts):
// they open a dialog or change a view, and are never MoshOps commands.
#pragma once

#include <juce_core/juce_core.h>

namespace mosh::menumodel
{

/** Command ids. Existing values must never move (key mappings and tests name them), so new
    ones are APPENDED. Every id stays well below recentBaseID: JUCE calls menuItemSelected()
    with the item id after every command invoke (juce_MainMenu_mac.mm), and an id inside the
    recent range would open a project. */
enum CommandID : int
{
    fileNew = 0x6d01,   // 'm'osh menu base
    fileOpen,
    fileSave,
    fileSaveAs,
    fileExport,
    fileClose,
    editUndo,
    editRedo,
    editCut,
    editCopy,
    editPaste,
    editDelete,
    transportPlayPause,
    // 2026-12-14: the song title's old dropdown moved into the menu bar.
    fileNewVocal,
    fileTemplateStudio,
    helpGettingStarted,
    appSettings,
};

/** Templates ▸ Mix Focus: shown, disabled ("soon"), not a command. */
constexpr int templateMixFocusID = 0x6d40;
constexpr int recentBaseID = 0x6e00;   // Open Recent items: recentBaseID + index
constexpr int maxRecentItems = 12;
constexpr int recentNoneID = recentBaseID + 999;   // "No Recent Projects" (disabled)
// "Check for Updates…" lives in the APPLICATION menu and arrives at menuItemSelected()
// (never through perform()), hence its own id rather than a CommandID.
constexpr int appCheckForUpdatesID = 0x6f01;

/** One command item. `title` has no ellipsis: `ellipsis` adds U+2026, built from the code
    point by the caller (a raw UTF-8 literal mis-decoded in the NSMenu title, see
    tests/test_utf8_literals.cpp). `key` 0 = no key-equivalent. `action` is the intent sent
    to the WebView; nullptr for Close, which MenuController handles natively (quit). */
struct CommandSpec
{
    int id;
    const char* title;
    bool ellipsis;
    const char* description;
    const char* category;
    char key;
    bool shift;
    const char* action;
};

inline constexpr CommandSpec kCommands[] = {
    { fileNew,            "New Song",                  false, "Start a new song",                   "File",      'n', false, "new_project" },
    { fileNewVocal,       "New Vocal Song",            false, "Start a song set up for recording",  "File",      0,   false, "new_vocal_song" },
    { fileOpen,           "Open",                      true,  "Open a song",                        "File",      'o', false, "open_project" },
    { fileSave,           "Save",                      false, "Save the song",                      "File",      's', false, "save" },
    { fileSaveAs,         "Save As",                   true,  "Save a portable copy",               "File",      's', true,  "save_as" },
    { fileExport,         "Export Audio",              true,  "Export the mix",                     "File",      'r', true,  "export_audio" },   // ⇧⌘R, like Live; ⌘E is Split
    { fileTemplateStudio, "Full Studio",               false, "Show the full studio",               "File",      0,   false, "template_studio" },
    // Close: NO ⌘W. Closing the only main window quits Mosh, and ⌘W is the muscle-memory
    // "close this tab/panel" chord, so it quit the app mid-session. ⌘Q still quits.
    { fileClose,          "Close",                     false, "Close the window",                   "File",      0,   false, nullptr },
    { editUndo,           "Undo",                      false, "Undo the last change",               "Edit",      'z', false, "undo" },
    { editRedo,           "Redo",                      false, "Redo the last change",               "Edit",      'z', true,  "redo" },
    { editCut,            "Cut",                       false, "Cut the selected clip",              "Edit",      'x', false, "cut" },
    { editCopy,           "Copy",                      false, "Copy the selected clip",             "Edit",      'c', false, "copy" },
    { editPaste,          "Paste",                     false, "Paste the clip",                     "Edit",      'v', false, "paste" },
    // Delete: no key-equivalent on purpose (⌫ must keep working in text fields).
    { editDelete,         "Delete",                    false, "Remove the selected clip",           "Edit",      0,   false, "delete" },
    // Space: NO key-equivalent: the NSMenu would swallow it before any responder sees it.
    { transportPlayPause, "Play/Pause",                false, "Toggle playback",                    "Transport", 0,   false, "play_pause" },
    { helpGettingStarted, "Getting Started Checklist", false, "Show the getting started checklist", "Help",      0,   false, "open_checklist" },
    { appSettings,        "Settings",                  true,  "Open Mosh's settings",               "Mosh",      ',', false, "open_settings" },
};

inline const CommandSpec* findCommand (int id)
{
    for (const auto& c : kCommands)
        if (c.id == id)
            return &c;
    return nullptr;
}

/** The intent a command forwards, or empty (Close, or an unknown id). */
inline juce::String actionFor (int id)
{
    if (auto* c = findCommand (id); c != nullptr && c->action != nullptr)
        return c->action;
    return {};
}

/** Actions the V3 shell handles itself (ui/src/v3/nativeMenu.ts SHELL_MENU_ACTIONS). */
inline juce::StringArray shellActions()
{
    return { "new_vocal_song", "template_studio", "open_checklist", "open_settings" };
}

inline juce::StringArray menuBarNames() { return { "File", "Edit", "Transport", "Help" }; }

/** One row of a top-level menu, in order. */
struct Entry
{
    enum class Kind { command, separator, recentSubmenu, templatesSubmenu };
    Kind kind;
    int id = 0;   // command id for Kind::command
};

using K = Entry::Kind;

/** File: New Song ⌘N, New Vocal Song, Open… ⌘O, Open Recent ▸ | Save ⌘S, Save As… ⇧⌘S |
    Export Audio… ⇧⌘R | Templates ▸ | Close. */
inline constexpr Entry kFileMenu[] = {
    { K::command, fileNew }, { K::command, fileNewVocal }, { K::command, fileOpen }, { K::recentSubmenu },
    { K::separator },
    { K::command, fileSave }, { K::command, fileSaveAs },
    { K::separator },
    { K::command, fileExport },
    { K::separator },
    { K::templatesSubmenu },
    { K::separator },
    { K::command, fileClose },
};
inline constexpr Entry kEditMenu[] = {
    { K::command, editUndo }, { K::command, editRedo }, { K::separator },
    { K::command, editCut }, { K::command, editCopy }, { K::command, editPaste }, { K::separator },
    { K::command, editDelete },
};
/** Templates ▸ rows, in order: a command (`disabledTitle` nullptr), or a shown-but-disabled
    placeholder that is not a command (`id` is its menu item id, `disabledTitle` its title).
    No row routes into the Booth (owner rule, 2026-11-16; tests/test_menu_model.cpp). */
struct TemplateRow
{
    int id;
    const char* disabledTitle;
};
inline constexpr TemplateRow kTemplatesMenu[] = {
    { fileTemplateStudio, nullptr },
    { templateMixFocusID, "Mix Focus (soon)" },
};
inline constexpr Entry kTransportMenu[] = { { K::command, transportPlayPause } };
inline constexpr Entry kHelpMenu[] = { { K::command, helpGettingStarted } };

/** Every command id the controller registers (getAllCommands). */
inline juce::Array<int> allCommandIds()
{
    juce::Array<int> ids;
    for (const auto& c : kCommands)
        ids.add (c.id);
    return ids;
}

} // namespace mosh::menumodel
