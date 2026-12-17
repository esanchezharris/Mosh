#include "WebViewKeyboardFocus.h"
#include "WebViewRefocusRule.h"

#include <juce_gui_extra/juce_gui_extra.h>

#include <atomic>
#include <memory>

#import <WebKit/WebKit.h>

namespace
{
// Recursively find the first WKWebView under an NSView tree (JUCE embeds the
// WKWebView as a descendant of the component peer's NSView). Same tiny helper as
// WebViewCameraPermission.mm — kept per-file so either .mm can change without
// touching the other.
WKWebView* findWKWebView (NSView* v)
{
    if ([v isKindOfClass:[WKWebView class]])
        return (WKWebView*) v;
    for (NSView* sub in v.subviews)
        if (WKWebView* found = findWKWebView (sub))
            return found;
    return nil;
}

NSView* peerViewOf (juce::WebBrowserComponent& web)
{
    auto* peer = web.getPeer();
    return peer != nullptr ? (__bridge NSView*) peer->getNativeHandle() : nil;
}
}

namespace mosh
{
bool installWebViewKeyboardFocus (juce::WebBrowserComponent& web)
{
    auto* peer = web.getPeer();
    if (peer == nullptr)
        return false;

    NSView* root = (__bridge NSView*) peer->getNativeHandle();
    WKWebView* wk = (root != nil) ? findWKWebView (root) : nil;
    if (wk == nil || wk.window == nil)
        return false;

    if (wk.window.firstResponder == wk)
        return true; // already first responder — done (and idempotent)

    // While the window is not key or the app is not active AppKit's makeFirstResponder
    // silently no-ops, so the caller's retry timer covers the FIRST install. It does not
    // cover a LATER loss: when the window becomes key again JUCE's peer grabs focus for
    // itself, and that is installWebViewRefocusOnKey's observer below (2026-12-14).
    if (! [wk.window makeFirstResponder: wk])
        return false;

    if (wk.window.firstResponder != wk)
        return false;

    juce::Logger::writeToLog ("[webview] WKWebView made first responder (keyboard input enabled)");
    return true;
}

// ── Space after Cmd+Tab (friends round 2, 2026-12-14) ─────────────────────────
struct WebViewRefocusToken   // mosh::, declared in the header
{
    juce::Component::SafePointer<juce::WebBrowserComponent> web;
    std::shared_ptr<std::atomic<bool>> alive = std::make_shared<std::atomic<bool>> (true);
    id observer = nil;
};
} // namespace mosh

namespace
{
using mosh::webviewrefocus::Responder;

Responder classify (NSResponder* fr, WKWebView* wk, NSView* peerView, NSWindow* window)
{
    if (fr == nil) return Responder::none;
    if (fr == wk) return Responder::webView;
    if (fr == window) return Responder::window;
    if (peerView != nil && fr == peerView) return Responder::peerView;
    if ([fr isKindOfClass:[NSView class]] && [(NSView*) fr isDescendantOf: wk]) return Responder::insideWebView;
    return Responder::other;
}

// Runs on the main queue AFTER the become-key notification's own handlers (JUCE's peer
// grabs focus there), so whatever JUCE did is already done.
void reclaim (const std::shared_ptr<std::atomic<bool>>& alive,
              juce::Component::SafePointer<juce::WebBrowserComponent> web)
{
    if (! alive->load() || web == nullptr)
        return;
    NSView* peerView = peerViewOf (*web);
    WKWebView* wk = peerView != nil ? findWKWebView (peerView) : nil;   // re-found: WebKit may rebuild it
    NSWindow* window = wk != nil ? wk.window : nil;
    if (window == nil)
        return;
    NSResponder* fr = window.firstResponder;
    const auto kind = classify (fr, wk, peerView, window);
    if (kind == Responder::webView)
        return;
    const auto frClass = fr != nil ? juce::String::fromUTF8 (NSStringFromClass ([fr class]).UTF8String) : juce::String ("nil");
    juce::Logger::writeToLog ("[webview] first responder after the window became key: " + frClass);
    if (! mosh::webviewrefocus::shouldReclaim (window.isKeyWindow, kind))
        return;
    if ([window makeFirstResponder: wk] && window.firstResponder == wk)
        juce::Logger::writeToLog ("[webview] WKWebView re-made first responder after window became key");
}
}

namespace mosh
{
WebViewRefocusToken* installWebViewRefocusOnKey (juce::WebBrowserComponent& web)
{
    NSView* peerView = peerViewOf (web);
    WKWebView* wk = peerView != nil ? findWKWebView (peerView) : nil;
    if (wk == nil || wk.window == nil)
        return nullptr;

    auto* token = new WebViewRefocusToken();
    token->web = &web;
    auto alive = token->alive;
    auto safe = token->web;
    token->observer = [[NSNotificationCenter defaultCenter]
        addObserverForName: NSWindowDidBecomeKeyNotification
                    object: wk.window
                     queue: [NSOperationQueue mainQueue]
                usingBlock: ^(NSNotification*) {
                    // Deferred one turn: JUCE's own become-key handling (grabFocus on its
                    // peer) runs in the same notification and must be over first.
                    dispatch_async (dispatch_get_main_queue(), ^{ reclaim (alive, safe); });
                }];
    return token;
}

void removeWebViewRefocusOnKey (WebViewRefocusToken* token)
{
    if (token == nullptr)
        return;
    token->alive->store (false);   // a reclaim already queued sees this and does nothing
    if (token->observer != nil)
        [[NSNotificationCenter defaultCenter] removeObserver: token->observer];
    token->observer = nil;
    delete token;
}
}

