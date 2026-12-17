#pragma once

namespace juce { class WebBrowserComponent; }

namespace mosh
{
/** Make the WebBrowserComponent's underlying WKWebView the NSWindow's first
    responder, so key events actually reach the DOM in the packaged app. The only
    handoff JUCE 8 offers (focusGainedWithDirection → makeFirstResponder) requires
    JUCE keyboard focus on the component, which nothing grants — this installs it
    directly, once the WKWebView is realized inside a window.

    Returns true once the WKWebView is first responder (or already was); false when
    it is not yet realized / not yet in a window — the caller should retry (same
    retry discipline as installWebViewCameraPermission). Idempotent.
    macOS only — defined in WebViewKeyboardFocus.mm, compiled under APPLE. */
bool installWebViewKeyboardFocus (juce::WebBrowserComponent& webView);

/** Opaque: the window-became-key observer installWebViewRefocusOnKey makes. */
struct WebViewRefocusToken;

/** Space after Cmd+Tab (2026-12-14). When the window becomes key again JUCE's peer takes
    the first responder, so the DOM's next key (Space) beeps instead of playing. This
    observes NSWindowDidBecomeKeyNotification on the WKWebView's window and, one main-queue
    turn later (after JUCE's grabFocus), re-finds the WKWebView and makes it first responder
    again, but only when the window is key and the responder is JUCE's peer view, the
    window or nil (WebViewRefocusRule.h): a native control that took the keyboard keeps it.
    Logs the responder it found and each reclaim. Returns nullptr while the WKWebView is not
    in a window (call again). Remove with removeWebViewRefocusOnKey before the web view goes.
    macOS only — defined in WebViewKeyboardFocus.mm. */
WebViewRefocusToken* installWebViewRefocusOnKey (juce::WebBrowserComponent& webView);
void removeWebViewRefocusOnKey (WebViewRefocusToken* token);
}
