#include <catch2/catch_test_macros.hpp>

#include "remote/RemoteCompanionProtocol.h"
#include "remote/RemoteCompanionServer.h"

using namespace mosh;

namespace
{
/** A port the OS has just told us is free.

    Binding a listener on port 0 makes the kernel pick an unused ephemeral port;
    getBoundPort() reports which one. We close it immediately and hand that number
    to startPairing. A listening socket that never accepted a connection leaves no
    TIME_WAIT entry, so the rebind that follows succeeds. Returns 0 if even the
    probe cannot bind. */
int probeFreePort()
{
    juce::StreamingSocket probe;
    if (! probe.createListener (0, {}))
        return 0;

    const int bound = probe.getBoundPort();
    probe.close();
    return bound;
}

/** startPairing() on a port that is free RIGHT NOW, retrying if we lose the race.

    These cases used to hardcode 47874-47879. Whenever one of those was already
    held — a concurrent CI job, another checkout running the same suite, a
    lingering socket — startPairing failed and the test reported it as a bare
    `REQUIRE((bool) ...getProperty ("ok", false))` against `false`, which reads
    exactly like a product regression. That took the linux-x64 job down on
    2026-07-28 and then passed on a plain re-run with no code change.

    We deliberately do NOT pass port 0 through to startPairing: isRestrictedPort()
    refuses everything below 1024, including 0, and that guard is production
    behaviour worth keeping honest. Resolving a concrete free port first keeps the
    server under test on exactly the path it takes in production.

    A port can still be taken in the window between probing and binding it, so on
    failure we just probe again — the kernel hands out a different ephemeral port
    each time, so a repeated collision is vanishingly unlikely. `boundPort` reports
    which port won, for the one case that needs a second server to collide with it
    on purpose. */
juce::var startPairingOnFreePort (RemoteCompanionServer& server, int* boundPort = nullptr)
{
    juce::var result;

    for (int attempt = 0; attempt < 16; ++attempt)
    {
        const int candidate = probeFreePort();
        if (candidate <= 0 || RemoteCompanionProtocol::isRestrictedPort (candidate))
            continue;

        auto* args = new juce::DynamicObject();
        args->setProperty ("port", candidate);
        result = server.startPairing (juce::var (args));

        if ((bool) result.getProperty ("ok", false))
        {
            if (boundPort != nullptr)
                *boundPort = candidate;

            return result;
        }
    }

    return result; // the caller's REQUIRE reports the last failure
}
} // namespace

TEST_CASE ("remote companion pairing requires an unexpired token", "[remote][pairing]")
{
    RemoteCompanionProtocol protocol;

    const auto issued = protocol.beginPairing ("MacBook-Pro.local", 47873, 1000, "pair-token");

    REQUIRE (RemoteCompanionProtocol::defaultPort() == 47873);
    REQUIRE (! RemoteCompanionProtocol::isRestrictedPort (47873));
    REQUIRE (issued.token == "pair-token");
    REQUIRE (issued.pairingUrl.contains ("mosh://pair"));
    REQUIRE (protocol.authorize ("pair-token", 1000).ok);
    REQUIRE_FALSE (protocol.authorize ("wrong-token", 1000).ok);
    REQUIRE_FALSE (protocol.authorize ("pair-token", 1000 + RemoteCompanionProtocol::pairingTtlMs() + 1).ok);
}

TEST_CASE ("a phone in use keeps its pairing alive past the scan window", "[remote][pairing]")
{
    const auto scanTtl = RemoteCompanionProtocol::pairingTtlMs();
    const auto idleTtl = RemoteCompanionProtocol::sessionIdleTtlMs();
    REQUIRE (idleTtl > scanTtl);

    RemoteCompanionProtocol protocol;
    protocol.beginPairing ("10.0.0.2", 47873, 0, "pair-token");

    // A recording session: the pad polls well past the 5-minute scan window.
    for (juce::int64 t = 0; t <= 3 * scanTtl; t += 1000)
        REQUIRE (protocol.authorizeAndRenew ("pair-token", t).ok);

    const auto lastUse = 3 * scanTtl;
    REQUIRE (protocol.authorize ("pair-token", lastUse + idleTtl).ok);
    REQUIRE_FALSE (protocol.authorize ("pair-token", lastUse + idleTtl + 1).ok);
}

TEST_CASE ("pairing renewal never revives, extends for a stranger, or shortens", "[remote][pairing]")
{
    const auto scanTtl = RemoteCompanionProtocol::pairingTtlMs();

    SECTION ("an unscanned QR still expires after the scan window")
    {
        RemoteCompanionProtocol protocol;
        protocol.beginPairing ("10.0.0.2", 47873, 0, "pair-token");
        REQUIRE_FALSE (protocol.authorizeAndRenew ("pair-token", scanTtl + 1).ok);
        REQUIRE_FALSE (protocol.authorize ("pair-token", scanTtl + 2).ok);
    }

    SECTION ("a wrong token does not renew the real one")
    {
        RemoteCompanionProtocol protocol;
        protocol.beginPairing ("10.0.0.2", 47873, 0, "pair-token");
        REQUIRE_FALSE (protocol.authorizeAndRenew ("wrong-token", scanTtl - 1).ok);
        REQUIRE_FALSE (protocol.authorize ("pair-token", scanTtl + 1).ok);
    }

    SECTION ("a longer lab-feed expiry is kept")
    {
        const juce::int64 dayMs = 24LL * 60 * 60 * 1000;
        RemoteCompanionProtocol protocol;
        protocol.beginPairing ("10.0.0.2", 47873, 0, "lab-token", dayMs);
        REQUIRE (protocol.authorizeAndRenew ("lab-token", 1000).ok);
        REQUIRE (protocol.currentPairing().expiresAtMs == dayMs);
    }

    SECTION ("a new QR invalidates the previous phone")
    {
        RemoteCompanionProtocol protocol;
        protocol.beginPairing ("10.0.0.2", 47873, 0, "old-token");
        REQUIRE (protocol.authorizeAndRenew ("old-token", 1000).ok);
        protocol.beginPairing ("10.0.0.2", 47873, 2000, "new-token");
        REQUIRE_FALSE (protocol.authorizeAndRenew ("old-token", 3000).ok);
        REQUIRE (protocol.authorizeAndRenew ("new-token", 3000).ok);
    }
}

TEST_CASE ("phone take store writes sequenced PCM chunks to a WAV on finish", "[remote][takes]")
{
    auto root = juce::File::getSpecialLocation (juce::File::tempDirectory)
                    .getChildFile ("mosh-remote-take-test");
    root.deleteRecursively();

    RemotePhoneTakeStore store (root);
    auto started = store.startTake ({ "track-1", "Phone Sketch", 44100.0, 1 });
    REQUIRE (started.ok);
    REQUIRE (started.takeId.isNotEmpty());

    REQUIRE (store.appendPcm16Chunk (started.takeId, 0, juce::MemoryBlock ("\x00\x00\x00\x40", 4)).ok);
    REQUIRE_FALSE (store.appendPcm16Chunk (started.takeId, 2, juce::MemoryBlock ("\x00\x00", 2)).ok);
    REQUIRE (store.appendPcm16Chunk (started.takeId, 1, juce::MemoryBlock ("\x00\x80\xff\x7f", 4)).ok);

    auto finished = store.finishTake (started.takeId);
    REQUIRE (finished.ok);
    REQUIRE (finished.file.existsAsFile());
    REQUIRE (finished.trackId == "track-1");
    REQUIRE (finished.name == "Phone Sketch");
    REQUIRE (finished.file.getSize() > 44);
}

TEST_CASE ("remote companion server rejects unauthenticated commands and routes authenticated commands", "[remote][server]")
{
    juce::ScopedJuceInitialiser_GUI juce;

    auto root = juce::File::getSpecialLocation (juce::File::tempDirectory)
                    .getChildFile ("mosh-remote-server-test");
    root.deleteRecursively();

    RemoteCompanionServer server (root);
    int calls = 0;
    juce::String routedCommand;
    juce::String routedAction;
    juce::String routedSource;
    bool routedArgsObject = false;
    server.setCommandHandler ([&] (const juce::var& command) {
        ++calls;
        routedCommand = command.getProperty ("command", {}).toString();
        const auto routedArgs = command.getProperty ("args", {});
        routedArgsObject = routedArgs.isObject();
        routedAction = routedArgs.getProperty ("action", {}).toString();
        routedSource = routedArgs.getProperty ("source", {}).toString();
        auto* result = new juce::DynamicObject();
        result->setProperty ("ok", true);
        result->setProperty ("command", routedCommand);
        return juce::var (result);
    });

    auto pairingResult = startPairingOnFreePort (server);
    REQUIRE ((bool) pairingResult.getProperty ("ok", false));
    auto pairing = pairingResult.getProperty ("data", {}).getProperty ("pairing", {});
    const auto token = pairing.getProperty ("token", {}).toString();
    REQUIRE (token.isNotEmpty());

    auto* commandObject = new juce::DynamicObject();
    juce::var command (commandObject);
    commandObject->setProperty ("command", "set_transport");
    auto* args = new juce::DynamicObject();
    args->setProperty ("action", "record");
    args->setProperty ("source", "phone_controller");
    commandObject->setProperty ("args", juce::var (args));

    auto* unauthBody = new juce::DynamicObject();
    unauthBody->setProperty ("command", command);
    auto unauth = server.handleTestRequest ("POST", "/command", juce::var (unauthBody));
    REQUIRE_FALSE ((bool) unauth.getProperty ("ok", true));
    REQUIRE (calls == 0);

    auto* authedBody = new juce::DynamicObject();
    authedBody->setProperty ("token", token);
    authedBody->setProperty ("command", command);
    auto authed = server.handleTestRequest ("POST", "/command", juce::var (authedBody));
    REQUIRE ((bool) authed.getProperty ("ok", false));
    REQUIRE (calls == 1);
    REQUIRE (routedCommand == "set_transport");
    REQUIRE (routedArgsObject);
    REQUIRE (routedAction == "record");
    REQUIRE (routedSource == "phone_controller");
    server.stopServer();
}

TEST_CASE ("remote companion server still routes /command and /snapshot when the request carries a timeoutMs field", "[remote][server][timeout]")
{
    juce::ScopedJuceInitialiser_GUI juce;

    auto root = juce::File::getSpecialLocation (juce::File::tempDirectory)
                    .getChildFile ("mosh-remote-server-timeout-field-test");
    root.deleteRecursively();

    RemoteCompanionServer server (root);
    int calls = 0;
    server.setCommandHandler ([&] (const juce::var& command) {
        ++calls;
        auto* result = new juce::DynamicObject();
        result->setProperty ("ok", true);
        result->setProperty ("command", command.getProperty ("command", {}).toString());
        return juce::var (result);
    });
    server.setSnapshotProvider ([&] {
        auto* data = new juce::DynamicObject();
        data->setProperty ("fake", true);
        return juce::var (data);
    });

    auto pairingResult = startPairingOnFreePort (server);
    REQUIRE ((bool) pairingResult.getProperty ("ok", false));
    const auto token = pairingResult.getProperty ("data", {}).getProperty ("pairing", {}).getProperty ("token", {}).toString();
    REQUIRE (token.isNotEmpty());

    auto* command = new juce::DynamicObject();
    command->setProperty ("command", "export_audio");

    auto* commandBody = new juce::DynamicObject();
    commandBody->setProperty ("token", token);
    commandBody->setProperty ("command", juce::var (command));
    commandBody->setProperty ("timeoutMs", 45000);   // an export_audio-sized budget, well above the 5s default
    auto commandResult = server.handleTestRequest ("POST", "/command", juce::var (commandBody));
    REQUIRE ((bool) commandResult.getProperty ("ok", false));
    REQUIRE (calls == 1);

    auto* snapshotBody = new juce::DynamicObject();
    snapshotBody->setProperty ("token", token);
    snapshotBody->setProperty ("timeoutMs", 20000);
    auto snapshotResult = server.handleTestRequest ("POST", "/snapshot", juce::var (snapshotBody));
    REQUIRE ((bool) snapshotResult.getProperty ("ok", false));
    REQUIRE ((bool) snapshotResult.getProperty ("data", {}).getProperty ("fake", false));

    server.stopServer();
}

// W3.1 — /snapshot and /command honour a caller-supplied `timeoutMs`, clamped to
// [1000, 600000] (absent -> the pre-existing 5000ms default). callOnMessageThread's
// actual async/cross-thread wait can't be exercised end-to-end here: MoshTests
// doesn't define JUCE_MODAL_LOOPS_PERMITTED (no runDispatchLoopUntil), and
// runDispatchLoop()'s only exit — stopDispatchLoop() — permanently stops the shared
// MessageManager from posting ANY message for the rest of the test process (every
// later handleTestRequest call from a different thread would silently "time out").
// So this pins the EXACT clamp function both routes call via a MOSH_TESTING-only
// static forward (testCompanionTimeoutMsFromBody), which is the part most likely to
// carry an off-by-one; the one-line `callOnMessageThread(..., timeoutMsFromBody(body))`
// wiring at the two call sites is a direct code read, not exercised by a running test.
TEST_CASE ("remote companion clamps a caller-supplied timeoutMs to [1000,600000], defaulting to 5000", "[remote][server][timeout]")
{
    auto bodyWithTimeout = [] (juce::var value) {
        auto* o = new juce::DynamicObject();
        o->setProperty ("timeoutMs", value);
        return juce::var (o);
    };

    CHECK (RemoteCompanionServer::testCompanionTimeoutMsFromBody (bodyWithTimeout (1)) == 1000);          // below the floor -> clamped up
    CHECK (RemoteCompanionServer::testCompanionTimeoutMsFromBody (bodyWithTimeout (1000)) == 1000);       // exactly the floor
    CHECK (RemoteCompanionServer::testCompanionTimeoutMsFromBody (bodyWithTimeout (45000)) == 45000);     // an honoured mid-range value (export_audio-sized)
    CHECK (RemoteCompanionServer::testCompanionTimeoutMsFromBody (bodyWithTimeout (600000)) == 600000);   // exactly the ceiling
    CHECK (RemoteCompanionServer::testCompanionTimeoutMsFromBody (bodyWithTimeout (5000000)) == 600000);  // above the ceiling -> clamped down
    CHECK (RemoteCompanionServer::testCompanionTimeoutMsFromBody (juce::var (new juce::DynamicObject())) == 5000);   // absent -> unchanged default
}

TEST_CASE ("remote companion server accepts standard Base64 phone take chunks", "[remote][takes]")
{
    juce::ScopedJuceInitialiser_GUI juce;

    auto root = juce::File::getSpecialLocation (juce::File::tempDirectory)
                    .getChildFile ("mosh-remote-server-take-test");
    root.deleteRecursively();

    RemoteCompanionServer server (root);
    int importCalls = 0;
    juce::String importedFile;
    server.setCommandHandler ([&] (const juce::var& command) {
        ++importCalls;
        REQUIRE (command.getProperty ("command", {}).toString() == "import_clip");
        const auto args = command.getProperty ("args", {});
        importedFile = args.getProperty ("file", {}).toString();
        REQUIRE (juce::File (importedFile).existsAsFile());
        REQUIRE (args.getProperty ("name", {}).toString() == "Phone Gate");
        auto* result = new juce::DynamicObject();
        result->setProperty ("ok", true);
        result->setProperty ("command", "import_clip");
        return juce::var (result);
    });

    auto pairingResult = startPairingOnFreePort (server);
    REQUIRE ((bool) pairingResult.getProperty ("ok", false));
    const auto token = pairingResult.getProperty ("data", {})
                           .getProperty ("pairing", {})
                           .getProperty ("token", {})
                           .toString();
    REQUIRE (token.isNotEmpty());

    auto* takeStart = new juce::DynamicObject();
    takeStart->setProperty ("token", token);
    takeStart->setProperty ("trackId", "track-1");
    takeStart->setProperty ("name", "Phone Gate");
    takeStart->setProperty ("sampleRate", 44100.0);
    takeStart->setProperty ("channels", 1);
    auto started = server.handleTestRequest ("POST", "/take/start", juce::var (takeStart));
    REQUIRE ((bool) started.getProperty ("ok", false));
    const auto takeId = started.getProperty ("data", {}).getProperty ("takeId", {}).toString();
    REQUIRE (takeId.isNotEmpty());

    auto* chunk0 = new juce::DynamicObject();
    chunk0->setProperty ("token", token);
    chunk0->setProperty ("takeId", takeId);
    chunk0->setProperty ("sequence", 0);
    chunk0->setProperty ("pcm16Base64", "6APoA+gD6APoA+gD6APoAw==");
    auto chunked = server.handleTestRequest ("POST", "/take/chunk", juce::var (chunk0));
    REQUIRE ((bool) chunked.getProperty ("ok", false));

    auto* finish = new juce::DynamicObject();
    finish->setProperty ("token", token);
    finish->setProperty ("takeId", takeId);
    finish->setProperty ("startSeconds", 0.0);
    auto finished = server.handleTestRequest ("POST", "/take/finish", juce::var (finish));
    REQUIRE ((bool) finished.getProperty ("ok", false));
    REQUIRE (importCalls == 1);
    REQUIRE (juce::File (importedFile).existsAsFile());
    REQUIRE (juce::File (importedFile).getSize() > 44);
    server.stopServer();
}

TEST_CASE ("a phone take whose track is gone lands on a new track instead of being lost", "[remote][takes]")
{
    juce::ScopedJuceInitialiser_GUI juce;

    auto root = juce::File::getSpecialLocation (juce::File::tempDirectory)
                    .getChildFile ("mosh-remote-server-take-retry-test");
    root.deleteRecursively();

    // import_clip is strict about trackId: a stale id is "no track: <id>". The finish
    // endpoint retries exactly that error once, with newTrack and no trackId. Any other
    // failure is reported as it is and not retried.
    RemoteCompanionServer server (root);
    juce::Array<juce::var> seenArgs;
    juce::String firstError = "no track: track-gone";
    server.setCommandHandler ([&] (const juce::var& command) {
        REQUIRE (command.getProperty ("command", {}).toString() == "import_clip");
        const auto args = command.getProperty ("args", {});
        seenArgs.add (args);
        auto* result = new juce::DynamicObject();
        result->setProperty ("command", "import_clip");
        if (seenArgs.size() == 1)
        {
            result->setProperty ("ok", false);
            result->setProperty ("error", firstError);
        }
        else
        {
            result->setProperty ("ok", true);
        }
        return juce::var (result);
    });

    auto pairingResult = startPairingOnFreePort (server);
    REQUIRE ((bool) pairingResult.getProperty ("ok", false));
    const auto token = pairingResult.getProperty ("data", {})
                           .getProperty ("pairing", {})
                           .getProperty ("token", {})
                           .toString();

    auto recordAndFinish = [&] {
        auto* takeStart = new juce::DynamicObject();
        takeStart->setProperty ("token", token);
        takeStart->setProperty ("trackId", "track-gone");
        takeStart->setProperty ("name", "Phone Retry");
        takeStart->setProperty ("sampleRate", 44100.0);
        takeStart->setProperty ("channels", 1);
        auto started = server.handleTestRequest ("POST", "/take/start", juce::var (takeStart));
        REQUIRE ((bool) started.getProperty ("ok", false));
        const auto takeId = started.getProperty ("data", {}).getProperty ("takeId", {}).toString();

        auto* chunk0 = new juce::DynamicObject();
        chunk0->setProperty ("token", token);
        chunk0->setProperty ("takeId", takeId);
        chunk0->setProperty ("sequence", 0);
        chunk0->setProperty ("pcm16Base64", "6APoA+gD6APoA+gD6APoAw==");
        REQUIRE ((bool) server.handleTestRequest ("POST", "/take/chunk", juce::var (chunk0)).getProperty ("ok", false));

        auto* finish = new juce::DynamicObject();
        finish->setProperty ("token", token);
        finish->setProperty ("takeId", takeId);
        finish->setProperty ("startSeconds", 3.5);
        return server.handleTestRequest ("POST", "/take/finish", juce::var (finish));
    };

    auto finished = recordAndFinish();
    REQUIRE ((bool) finished.getProperty ("ok", false));
    REQUIRE (seenArgs.size() == 2);
    CHECK (seenArgs[0].getProperty ("trackId", {}).toString() == "track-gone");
    CHECK_FALSE ((bool) seenArgs[0].getProperty ("newTrack", false));
    CHECK ((bool) seenArgs[1].getProperty ("newTrack", false));
    CHECK_FALSE (seenArgs[1].hasProperty ("trackId"));
    CHECK (seenArgs[1].getProperty ("file", {}).toString() == seenArgs[0].getProperty ("file", {}).toString());
    CHECK (seenArgs[1].getProperty ("name", {}).toString() == "Phone Retry");
    CHECK ((double) seenArgs[1].getProperty ("startSeconds", 0.0) == 3.5);
    CHECK ((bool) finished.getProperty ("data", {}).getProperty ("import", {}).getProperty ("ok", false));

    // A different failure is not retried.
    seenArgs.clear();
    firstError = "invalid audio file";
    finished = recordAndFinish();
    REQUIRE (seenArgs.size() == 1);
    CHECK_FALSE ((bool) finished.getProperty ("data", {}).getProperty ("import", {}).getProperty ("ok", true));
    server.stopServer();
}

TEST_CASE ("remote health status does not expose pairing secrets", "[remote][server]")
{
    juce::ScopedJuceInitialiser_GUI juce;

    auto root = juce::File::getSpecialLocation (juce::File::tempDirectory)
                    .getChildFile ("mosh-remote-health-test");
    root.deleteRecursively();

    RemoteCompanionServer server (root);
    auto pairingResult = startPairingOnFreePort (server);
    REQUIRE ((bool) pairingResult.getProperty ("ok", false));

    auto health = server.handleTestRequest ("GET", "/health", juce::var());
    REQUIRE ((bool) health.getProperty ("ok", false));
    auto data = health.getProperty ("data", {});
    REQUIRE ((bool) data.getProperty ("running", false));
    REQUIRE (data.getProperty ("pairing", juce::var()).isVoid());
    REQUIRE (juce::JSON::toString (health).contains ("pairingUrl") == false);
    REQUIRE (juce::JSON::toString (health).contains ("token") == false);
    server.stopServer();
}

TEST_CASE ("remote pairing exposes a Safari web companion URL through trusted status only", "[remote][web]")
{
    juce::ScopedJuceInitialiser_GUI juce;

    auto root = juce::File::getSpecialLocation (juce::File::tempDirectory)
                    .getChildFile ("mosh-remote-web-test");
    root.deleteRecursively();

    RemoteCompanionServer server (root);
    auto pairingResult = startPairingOnFreePort (server);
    REQUIRE ((bool) pairingResult.getProperty ("ok", false));

    auto pairing = pairingResult.getProperty ("data", {}).getProperty ("pairing", {});
    const auto token = pairing.getProperty ("token", {}).toString();
    const auto webUrl = pairing.getProperty ("webUrl", {}).toString();
    REQUIRE (token.isNotEmpty());
    REQUIRE (webUrl.startsWith ("http://"));
    REQUIRE (webUrl.contains ("/web?payload="));

    auto health = server.handleTestRequest ("GET", "/health", juce::var());
    REQUIRE ((bool) health.getProperty ("ok", false));
    REQUIRE (juce::JSON::toString (health).contains ("webUrl") == false);
    REQUIRE (juce::JSON::toString (health).contains (token) == false);
    server.stopServer();
}

TEST_CASE ("web companion page is served without exposing a server-side token", "[remote][web]")
{
    juce::ScopedJuceInitialiser_GUI juce;

    auto root = juce::File::getSpecialLocation (juce::File::tempDirectory)
                    .getChildFile ("mosh-remote-web-page-test");
    root.deleteRecursively();

    RemoteCompanionServer server (root);
    auto page = server.handleTestRequest ("GET", "/web", juce::var());
    REQUIRE ((bool) page.getProperty ("ok", false));
    const auto html = page.getProperty ("data", {}).getProperty ("html", {}).toString();
    REQUIRE (html.contains ("MOSH Web Companion"));
    REQUIRE (html.contains ("/snapshot"));
    REQUIRE (html.contains ("/command"));
    REQUIRE (html.contains ("/take/start"));
    REQUIRE (html.contains ("navigator.mediaDevices"));
    REQUIRE_FALSE (html.contains ("pair-token"));
}

TEST_CASE ("companion bind failure surfaces a diagnostic port + errno detail", "[remote][server][bind]")
{
    juce::ScopedJuceInitialiser_GUI juce;

    auto root = juce::File::getSpecialLocation (juce::File::tempDirectory)
                    .getChildFile ("mosh-remote-bind-test");
    root.deleteRecursively();

    // First server binds the port; a second server on the SAME port must fail with a
    // message that names the port (and, on a real errno, the "Address already in use"
    // cause) rather than a bare "could not start" — the observability fix for the
    // PR #267 misdiagnosis, where a silent generic failure looked like a code bug.
    // This case needs a COLLISION, so the shared port is the point — but it still must
    // not be a fixed number, or the first server is the one that fails to bind and the
    // test proves nothing. Let the first server take a free port, then aim the second at
    // whatever it got.
    RemoteCompanionServer first (root);
    int sharedPort = 0;
    auto firstResult = startPairingOnFreePort (first, &sharedPort);
    REQUIRE ((bool) firstResult.getProperty ("ok", false));
    REQUIRE (sharedPort > 0);

    RemoteCompanionServer second (root.getSiblingFile ("mosh-remote-bind-test-2"));
    auto* secondArgs = new juce::DynamicObject();
    secondArgs->setProperty ("port", sharedPort);
    auto secondResult = second.startPairing (juce::var (secondArgs));
    REQUIRE_FALSE ((bool) secondResult.getProperty ("ok", true));
    const auto error = secondResult.getProperty ("error", {}).toString();
    INFO ("bind error: " << error);
    REQUIRE (error.contains (juce::String (sharedPort)));
    // The self-probe re-binds the same port and surfaces the ACCURATE cause (JUCE's
    // createListener has already clobbered errno by this point). "in use" is EADDRINUSE's
    // strerror text on macOS/Linux ("Address already in use").
    REQUIRE (error.containsIgnoreCase ("in use"));

    first.stopServer();
    second.stopServer();
}

TEST_CASE ("monitoring endpoints require auth and persist reports", "[remote][monitor]")
{
    juce::ScopedJuceInitialiser_GUI juce;

    auto root = juce::File::getSpecialLocation (juce::File::tempDirectory)
                    .getChildFile ("mosh-remote-monitor-test");
    root.deleteRecursively();

    RemoteCompanionServer server (root);
    auto pairingResult = startPairingOnFreePort (server);
    REQUIRE ((bool) pairingResult.getProperty ("ok", false));
    auto pairing = pairingResult.getProperty ("data", {}).getProperty ("pairing", {});
    const auto token = pairing.getProperty ("token", {}).toString();
    REQUIRE (token.isNotEmpty());

    auto* unauthBody = new juce::DynamicObject();
    auto unauth = server.handleTestRequest ("POST", "/monitor/start", juce::var (unauthBody));
    REQUIRE_FALSE ((bool) unauth.getProperty ("ok", true));

    auto* authedStart = new juce::DynamicObject();
    authedStart->setProperty ("token", token);
    authedStart->setProperty ("mode", "both");
    auto started = server.handleTestRequest ("POST", "/monitor/start", juce::var (authedStart));
    REQUIRE ((bool) started.getProperty ("ok", false));
    auto startData = started.getProperty ("data", {});
    const auto sessionId = startData.getProperty ("sessionId", {}).toString();
    REQUIRE (sessionId.isNotEmpty());
    REQUIRE ((int) startData.getProperty ("sampleRate", 0) == 48000);

    auto* chunk0 = new juce::DynamicObject();
    chunk0->setProperty ("token", token);
    chunk0->setProperty ("sessionId", sessionId);
    chunk0->setProperty ("sequence", 0);
    auto chunked = server.handleTestRequest ("POST", "/monitor/chunk", juce::var (chunk0));
    REQUIRE ((bool) chunked.getProperty ("ok", false));
    auto chunkData = chunked.getProperty ("data", {});
    REQUIRE ((int) chunkData.getProperty ("sequence", -1) == 0);
    REQUIRE (chunkData.getProperty ("pcm16Base64", {}).toString().isNotEmpty());

    auto* chunk2 = new juce::DynamicObject();
    chunk2->setProperty ("token", token);
    chunk2->setProperty ("sessionId", sessionId);
    chunk2->setProperty ("sequence", 2);
    auto outOfOrder = server.handleTestRequest ("POST", "/monitor/chunk", juce::var (chunk2));
    REQUIRE_FALSE ((bool) outOfOrder.getProperty ("ok", true));

    auto* report = new juce::DynamicObject();
    report->setProperty ("token", token);
    report->setProperty ("sessionId", sessionId);
    report->setProperty ("networkMedianMs", 42.0);
    report->setProperty ("networkP95Ms", 55.0);
    report->setProperty ("networkJitterMs", 4.0);
    report->setProperty ("acousticMedianMs", 118.0);
    report->setProperty ("acousticP95Ms", 140.0);
    report->setProperty ("acousticJitterMs", 11.0);
    auto reported = server.handleTestRequest ("POST", "/monitor/report", juce::var (report));
    REQUIRE ((bool) reported.getProperty ("ok", false));
    const auto reportFile = reported.getProperty ("data", {}).getProperty ("reportFile", {}).toString();
    REQUIRE (juce::File (reportFile).existsAsFile());
    REQUIRE (juce::File (reportFile).loadFileAsString().contains ("networkMedianMs"));
    server.stopServer();
}

// The pairing URLs are only useful if the PHONE can reach the host they name. The
// original host was ComputerName with non-alphanumerics stripped ("Emilio's MacBook
// Pro" -> "EmiliosMacBookPro.local"), which is NOT the machine's mDNS name and
// resolved nowhere — every QR was a dead end. Guard the two ways that can regress:
// a loopback address (phone cannot route to it) and an empty host.
TEST_CASE ("pairing url host is routable from another device", "[remote][pairing][host]")
{
    const auto host = mosh::RemoteCompanionServer::pairingUrlHost();

    REQUIRE (host.isNotEmpty());
    REQUIRE_FALSE (host.startsWith ("127."));
    REQUIRE (host != "localhost");
    REQUIRE_FALSE (host.startsWith ("0."));

    // Either a dotted IPv4 or the .local fallback — never a bare munged name, which
    // is what the old ComputerName derivation produced.
    const bool looksIpv4 = juce::StringArray::fromTokens (host, ".", {}).size() == 4
                             && host.containsOnly ("0123456789.");
    REQUIRE ((looksIpv4 || host.endsWith (".local")));
}

// ---------------------------------------------------------------------------
// Moshi phone pad (GET /pad, GET /api/state, POST /api/action)
// ---------------------------------------------------------------------------

// The pad page refuses any token that does not match /^[a-fA-F0-9]{32,128}$/ before
// it will even try a request, and the old makeToken() concatenated two UNPADDED
// String::toHexString(int64) values — 2 to 32 characters depending on how many
// leading zero nibbles the two random numbers happened to have. Roughly one pairing
// in eight produced a token the phone silently discarded, which presents as "the QR
// code does not work" with nothing in any log. Pin the exact shape.
TEST_CASE ("pairing token is 64 lowercase hex characters the phone pad will accept", "[remote][pairing][pad]")
{
    RemoteCompanionProtocol protocol;
    const auto issued = protocol.beginPairing ("192.168.1.24", 47873, 1000);

    REQUIRE (issued.token.length() == 64);
    REQUIRE (issued.token.length() >= 32);   // the pad's regex floor
    REQUIRE (issued.token.length() <= 128);  // and its ceiling
    REQUIRE (issued.token.containsOnly ("0123456789abcdef"));

    RemoteCompanionProtocol second;
    REQUIRE (second.beginPairing ("192.168.1.24", 47873, 1000).token != issued.token);
}

// The token is the only thing between a stranger on the same Wi-Fi and the producer's
// transport, so it is drawn from the platform CSPRNG (SecRandomCopyBytes on Apple). This
// cannot prove randomness, but it CAN fail on the two ways a secure source goes wrong in
// practice: a buffer nobody wrote (all zeroes, which the hex shape test above would pass
// happily) and a source that returns the same block twice.
TEST_CASE ("consecutive pairing tokens differ and are never an unwritten buffer", "[remote][pairing][pad]")
{
    RemoteCompanionProtocol protocol;
    juce::StringArray seen;
    for (int i = 0; i < 8; ++i)
    {
        const auto token = protocol.beginPairing ("192.168.1.24", 47873, 1000 + i).token;
        REQUIRE (token.length() == 64);
        REQUIRE (token.containsOnly ("0123456789abcdef"));
        // An untouched `juce::uint8 bytes[32] = {}` renders as 64 zeroes. The same goes
        // for an all-ff block from a driver returning a constant.
        REQUIRE (token != juce::String::repeatedString ("0", 64));
        REQUIRE (token != juce::String::repeatedString ("f", 64));
        REQUIRE_FALSE (seen.contains (token));   // consecutive draws differ
        seen.add (token);
    }
    REQUIRE (seen.size() == 8);
}

TEST_CASE ("pairing carries the pad url the QR code encodes", "[remote][pairing][pad]")
{
    RemoteCompanionProtocol protocol;
    const auto issued = protocol.beginPairing ("192.168.1.24", 47873, 1000, "abc123");

    REQUIRE (issued.padUrl == "http://192.168.1.24:47873/pad#token=abc123");
    // The fragment is the point: a token after '#' is never sent to the server in a
    // request line and never lands in a proxy or server log.
    REQUIRE (issued.padUrl.contains ("#token="));
    REQUIRE (issued.webUrl.contains ("/web?payload=")); // unchanged
    REQUIRE (issued.pairingUrl.startsWith ("mosh://pair"));
}

TEST_CASE ("phone pad url and token stay out of the untrusted health response", "[remote][pairing][pad]")
{
    juce::ScopedJuceInitialiser_GUI juce;

    auto root = juce::File::getSpecialLocation (juce::File::tempDirectory)
                    .getChildFile ("mosh-remote-pad-secrets-test");
    root.deleteRecursively();

    RemoteCompanionServer server (root);
    auto pairingResult = startPairingOnFreePort (server);
    REQUIRE ((bool) pairingResult.getProperty ("ok", false));

    auto pairing = pairingResult.getProperty ("data", {}).getProperty ("pairing", {});
    const auto token = pairing.getProperty ("token", {}).toString();
    const auto padUrl = pairing.getProperty ("padUrl", {}).toString();
    REQUIRE (token.isNotEmpty());
    REQUIRE (padUrl.endsWith ("/pad#token=" + token));

    const auto health = juce::JSON::toString (server.handleTestRequest ("GET", "/health", juce::var()));
    REQUIRE (health.contains ("padUrl") == false);
    REQUIRE (health.contains (token) == false);
    server.stopServer();
}

TEST_CASE ("phone pad page is served publicly and carries no token", "[remote][pad]")
{
    juce::ScopedJuceInitialiser_GUI juce;

    auto root = juce::File::getSpecialLocation (juce::File::tempDirectory)
                    .getChildFile ("mosh-remote-pad-page-test");
    root.deleteRecursively();

    RemoteCompanionServer server (root);
    auto pairingResult = startPairingOnFreePort (server);
    REQUIRE ((bool) pairingResult.getProperty ("ok", false));
    const auto token = pairingResult.getProperty ("data", {})
                           .getProperty ("pairing", {})
                           .getProperty ("token", {})
                           .toString();

    // No bearer: the page itself is public, exactly like /web. The token arrives in
    // the URL fragment and only ever goes back out in an Authorization header.
    const auto page = server.handleTestRequest ("GET", "/pad", juce::var(), "");
    REQUIRE ((bool) page.getProperty ("ok", false));
    const auto html = page.getProperty ("data", {}).getProperty ("html", {}).toString();
    REQUIRE (html.isNotEmpty());
    REQUIRE (html.containsIgnoreCase ("<html"));
    REQUIRE_FALSE (html.contains (token));
    server.stopServer();
}

TEST_CASE ("phone pad api demands the bearer token and maps actions onto loop commands", "[remote][pad][server]")
{
    juce::ScopedJuceInitialiser_GUI juce;

    auto root = juce::File::getSpecialLocation (juce::File::tempDirectory)
                    .getChildFile ("mosh-remote-pad-api-test");
    root.deleteRecursively();

    RemoteCompanionServer server (root);
    juce::Array<juce::var> commands;
    server.setCommandHandler ([&] (const juce::var& command) {
        commands.add (command);
        auto* data = new juce::DynamicObject();
        data->setProperty ("projectId", "proj-1");
        data->setProperty ("engaged", true);
        data->setProperty ("phase", "idle");
        auto* result = new juce::DynamicObject();
        result->setProperty ("ok", true);
        result->setProperty ("data", juce::var (data));
        return juce::var (result);
    });

    auto countOf = [&commands] (const juce::String& name) {
        int found = 0;
        for (const auto& command : commands)
            if (command.getProperty ("command", {}).toString() == name)
                ++found;
        return found;
    };

    auto pairingResult = startPairingOnFreePort (server);
    REQUIRE ((bool) pairingResult.getProperty ("ok", false));
    const auto token = pairingResult.getProperty ("data", {})
                           .getProperty ("pairing", {})
                           .getProperty ("token", {})
                           .toString();
    REQUIRE (token.isNotEmpty());

    int status = 0;
    const auto missing = server.handleTestRequest ("GET", "/api/state", juce::var(), "", &status);
    REQUIRE (status == 401);
    REQUIRE (commands.isEmpty());
    REQUIRE (missing.getProperty ("error", {}).toString() == "Pair this phone again");
    // Plain phone JSON, not the desktop companion's {ok,data} envelope.
    REQUIRE (missing.getProperty ("ok", "sentinel").toString() == "sentinel");

    const auto wrong = server.handleTestRequest ("GET", "/api/state", juce::var(), "deadbeef", &status);
    REQUIRE (status == 401);
    REQUIRE (commands.isEmpty());

    const auto state = server.handleTestRequest ("GET", "/api/state", juce::var(), token, &status);
    REQUIRE (status == 200);
    REQUIRE (countOf ("loop_state") == 1);
    REQUIRE ((bool) commands[0].getProperty ("args", {}).getProperty ("phonePoll", false));
    REQUIRE ((int) state.getProperty ("version", 0) == 1);
    const auto sessionId = state.getProperty ("sessionId", {}).toString();
    REQUIRE (sessionId.isNotEmpty());

    auto* body = new juce::DynamicObject();
    body->setProperty ("version", 1);
    body->setProperty ("requestId", "req-1");
    body->setProperty ("sessionId", sessionId);
    body->setProperty ("projectId", "proj-1");
    body->setProperty ("authority", state.getProperty ("authority", {}).toString());
    body->setProperty ("action", "record");
    const juce::var recordBody (body);

    const auto accepted = server.handleTestRequest ("POST", "/api/action", recordBody, token, &status);
    REQUIRE (status == 200);
    REQUIRE (countOf ("loop_record") == 1);
    REQUIRE (accepted.getProperty ("receipt", {}).getProperty ("requestId", {}).toString() == "req-1");

    juce::var recorded;
    for (const auto& command : commands)
        if (command.getProperty ("command", {}).toString() == "loop_record")
            recorded = command;
    REQUIRE (recorded.getProperty ("args", {}).getProperty ("requestId", {}).toString() == "req-1");
    REQUIRE (recorded.getProperty ("args", {}).getProperty ("projectId", {}).toString() == "proj-1");

    // A retried POST (dropped response, phone re-sends) must not record a second take.
    server.handleTestRequest ("POST", "/api/action", recordBody, token, &status);
    REQUIRE (status == 200);
    REQUIRE (countOf ("loop_record") == 1);

    const auto unauthorisedAction = server.handleTestRequest ("POST", "/api/action", recordBody, "", &status);
    REQUIRE (status == 401);
    REQUIRE (unauthorisedAction.getProperty ("error", {}).toString() == "Pair this phone again");

    const auto unknown = server.handleTestRequest ("GET", "/api/nope", juce::var(), token, &status);
    REQUIRE (status == 404);
    REQUIRE (unknown.getProperty ("error", {}).toString() == "Unknown endpoint");

    const auto malformed = server.handleTestRequest ("POST", "/api/action", juce::var(), token, &status);
    REQUIRE (status == 200); // a body the phone can read, not a transport failure
    REQUIRE (malformed.getProperty ("error", {}).toString() == "Invalid JSON");

    server.stopServer();
}
