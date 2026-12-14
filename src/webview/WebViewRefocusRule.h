// When the Mosh window becomes key again (Cmd+Tab back, a click on the Dock icon, a native
// plugin editor or a dialog closing), JUCE's peer grabs focus for itself and the NSWindow's
// first responder is no longer the WKWebView: the next Space reaches no DOM, AppKit beeps
// (friends round 2, 2026-12-14). WebViewKeyboardFocus.mm's observer then gives the
// WKWebView the keyboard back, but ONLY from the responders JUCE or AppKit leave behind: a
// native text field, a plugin editor's control or anything else that took the keyboard on
// purpose keeps it. Pure so MoshTests can pin it (tests/test_webview_refocus_rule.cpp).
#pragma once

namespace mosh::webviewrefocus
{
/** What the window's first responder is, as the observer classifies it. */
enum class Responder
{
    webView,       // the WKWebView itself
    insideWebView, // a view inside it (WebKit's own content views)
    peerView,      // JUCE's component peer NSView (what grabFocus leaves)
    window,        // the NSWindow itself (AppKit's default)
    none,          // nil
    other,         // anything else: a native control that took the keyboard on purpose
};

/** True when the WKWebView should be made first responder again. */
constexpr bool shouldReclaim (bool windowIsKey, Responder r)
{
    if (! windowIsKey)
        return false;   // makeFirstResponder would no-op; the next become-key retries
    switch (r)
    {
        case Responder::peerView:
        case Responder::window:
        case Responder::none:
            return true;
        case Responder::webView:
        case Responder::insideWebView:
        case Responder::other:
            return false;
    }
    return false;
}
} // namespace mosh::webviewrefocus
