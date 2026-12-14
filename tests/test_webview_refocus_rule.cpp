// Space after Cmd+Tab (friends round 2, 2026-12-14): which first responders the window-
// became-key observer takes the keyboard back from (src/webview/WebViewRefocusRule.h). The
// AppKit half (the observer, the deferred dispatch, re-finding the WKWebView) runs only in
// the packaged app: VERIFICATION.md WS-space-refocus.
#include <catch2/catch_test_macros.hpp>
#include "webview/WebViewRefocusRule.h"

using namespace mosh::webviewrefocus;

TEST_CASE ("webview refocus: reclaims from what JUCE and AppKit leave behind", "[webview][refocus]")
{
    CHECK (shouldReclaim (true, Responder::peerView));
    CHECK (shouldReclaim (true, Responder::window));
    CHECK (shouldReclaim (true, Responder::none));
}

TEST_CASE ("webview refocus: leaves the WKWebView and anything that took the keyboard on purpose", "[webview][refocus]")
{
    CHECK_FALSE (shouldReclaim (true, Responder::webView));
    CHECK_FALSE (shouldReclaim (true, Responder::insideWebView));
    CHECK_FALSE (shouldReclaim (true, Responder::other));
}

TEST_CASE ("webview refocus: never while the window is not key", "[webview][refocus]")
{
    for (auto r : { Responder::webView, Responder::insideWebView, Responder::peerView,
                    Responder::window, Responder::none, Responder::other })
        CHECK_FALSE (shouldReclaim (false, r));
}
