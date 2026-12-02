#include <catch2/catch_test_macros.hpp>
#include "multiplayer/LockManager.h"
#include <map>
#include <set>

using namespace mosh;
using Scope = LockManager::Scope;

// Engine-free: command classification + the allow/deny decision against a lock
// table. The engine-coupled key resolution (trackId/clipId -> logicalId) lives in
// MoshOps and is covered by the app selftest.

TEST_CASE ("classify: reads / transport / mp commands are unguarded", "[multiplayer][lock]")
{
    REQUIRE (LockManager::classify ("list_plugins")      == Scope::Unguarded);
    REQUIRE (LockManager::classify ("get_clip_peaks")    == Scope::Unguarded);
    REQUIRE (LockManager::classify ("set_transport")     == Scope::Unguarded);
    REQUIRE (LockManager::classify ("undo")              == Scope::Unguarded);
    REQUIRE (LockManager::classify ("enable_all_meters") == Scope::Unguarded);
    REQUIRE (LockManager::classify ("apply_remote_track")== Scope::Unguarded);
    REQUIRE (LockManager::classify ("mp_serialize_track")== Scope::Unguarded);
    REQUIRE (LockManager::classify ("mp_sync_locks")     == Scope::Unguarded);
    // P4 self-heal (PR-1): backend-only, no clip/track target in its args, never
    // contends for a track -- same posture as the other mp_* internals above.
    REQUIRE (LockManager::classify ("mp_fetch_missing_stems") == Scope::Unguarded);
    // G7: a render/read like export_audio -- contends for no single track (it
    // iterates ALL of them, one render at a time), so it is unguarded, not
    // session-global.
    REQUIRE (LockManager::classify ("export_stems") == Scope::Unguarded);
    // Master-bus plugins: popping a native editor window is viewer-local, same
    // posture as open_plugin_editor.
    REQUIRE (LockManager::classify ("open_master_plugin_editor") == Scope::Unguarded);
    // AGT-MEM (Phase-B memory lane, M1): pure file I/O, no track/clip target — same
    // posture as get_rhymes/get_lyric_corpus_stats above.
    REQUIRE (LockManager::classify ("agent_memory_read")  == Scope::Unguarded);
    REQUIRE (LockManager::classify ("agent_memory_write") == Scope::Unguarded);
    REQUIRE (LockManager::classify ("agent_memory_delete") == Scope::Unguarded);
    REQUIRE (LockManager::classify ("agent_memory_clear")  == Scope::Unguarded);
    // FS-B2a: batch_status is a pure read of transaction state; batch_rollback undoes
    // exactly the caller's own agent transaction (gated on undo-head ownership + a
    // pre-state fingerprint), so neither contends for a track — same posture as
    // undo/redo and batch_begin/batch_end above.
    REQUIRE (LockManager::classify ("batch_status")   == Scope::Unguarded);
    REQUIRE (LockManager::classify ("batch_rollback") == Scope::Unguarded);
}

TEST_CASE ("classify: single-track mutations are track-scoped", "[multiplayer][lock]")
{
    REQUIRE (LockManager::classify ("rename_track")     == Scope::Track);
    REQUIRE (LockManager::classify ("set_track_volume") == Scope::Track);
    REQUIRE (LockManager::classify ("set_track_active") == Scope::Track);
    REQUIRE (LockManager::classify ("load_plugin")      == Scope::Track);
    REQUIRE (LockManager::classify ("set_plugin_param") == Scope::Track);
    REQUIRE (LockManager::classify ("set_plugin_state") == Scope::Track);
    REQUIRE (LockManager::classify ("reorder_plugin")   == Scope::Track);
    REQUIRE (LockManager::classify ("add_midi_clip")    == Scope::Track);
    REQUIRE (LockManager::classify ("paste_clip")       == Scope::Track);
    // DRM-002: composite — can create clips AND mutate track instrument/type.
    REQUIRE (LockManager::classify ("add_drum_pattern") == Scope::Track);
}

TEST_CASE ("classify: clip mutations are clip-scoped", "[multiplayer][lock]")
{
    REQUIRE (LockManager::classify ("move_clip")      == Scope::Clip);
    REQUIRE (LockManager::classify ("trim_clip")      == Scope::Clip);
    REQUIRE (LockManager::classify ("split_clip")     == Scope::Clip);
    REQUIRE (LockManager::classify ("promote_take_region") == Scope::Clip);
    REQUIRE (LockManager::classify ("add_note")       == Scope::Clip);
    REQUIRE (LockManager::classify ("set_clip_gain")  == Scope::Clip);
    REQUIRE (LockManager::classify ("write_clip_gain_curve") == Scope::Clip);
    // G4A — the clip Inspector's gain/mute/rename commands were agent-only until now
    // (no UI surface); set_clip_gain was already covered above, these two were not.
    REQUIRE (LockManager::classify ("rename_clip")    == Scope::Clip);
    REQUIRE (LockManager::classify ("set_clip_mute")  == Scope::Clip);
    // G4b — clip fades carry a clipId like gain/mute; same clip-scoped key resolution.
    REQUIRE (LockManager::classify ("set_clip_fade")  == Scope::Clip);
    // clip-ops wave — reverse / auto-crossfade / normalize also carry a clipId.
    REQUIRE (LockManager::classify ("set_clip_reverse")   == Scope::Clip);
    REQUIRE (LockManager::classify ("set_clip_crossfade") == Scope::Clip);
    REQUIRE (LockManager::classify ("normalize_clip")     == Scope::Clip);
}

TEST_CASE ("classify: render-layer mutations are clip-scoped", "[multiplayer][lock]")
{
    REQUIRE (LockManager::classify ("add_render_layer")      == Scope::Clip);
    REQUIRE (LockManager::classify ("create_render_layer")   == Scope::Clip);
    REQUIRE (LockManager::classify ("set_render_param")      == Scope::Clip);
    REQUIRE (LockManager::classify ("compile_render")        == Scope::Clip);
    REQUIRE (LockManager::classify ("render_layer")          == Scope::Clip);
    REQUIRE (LockManager::classify ("cancel_render")         == Scope::Clip);
    REQUIRE (LockManager::classify ("accept_render")         == Scope::Clip);
    REQUIRE (LockManager::classify ("reject_render")         == Scope::Clip);
    REQUIRE (LockManager::classify ("reset_render_layer")    == Scope::Clip);
    REQUIRE (LockManager::classify ("bypass_layer")          == Scope::Clip);
    REQUIRE (LockManager::classify ("freeze_layer")          == Scope::Clip);
    REQUIRE (LockManager::classify ("bounce_layer_to_clip")  == Scope::Clip);
    REQUIRE (LockManager::classify ("remove_render_layer")   == Scope::Clip);
}

TEST_CASE ("classify: structural ops + unknown commands fail closed to session-global", "[multiplayer][lock]")
{
    REQUIRE (LockManager::classify ("create_track")       == Scope::SessionGlobal);
    REQUIRE (LockManager::classify ("create_bus")         == Scope::SessionGlobal);
    REQUIRE (LockManager::classify ("set_tempo")          == Scope::SessionGlobal);
    REQUIRE (LockManager::classify ("set_master_volume")  == Scope::SessionGlobal);
    // Master-bus plugins: same posture as set_master_volume/pan above.
    REQUIRE (LockManager::classify ("load_master_plugin")      == Scope::SessionGlobal);
    REQUIRE (LockManager::classify ("load_master_builtin")     == Scope::SessionGlobal);
    REQUIRE (LockManager::classify ("remove_master_plugin")    == Scope::SessionGlobal);
    REQUIRE (LockManager::classify ("reorder_master_plugin")   == Scope::SessionGlobal);
    REQUIRE (LockManager::classify ("bypass_master_plugin")    == Scope::SessionGlobal);
    REQUIRE (LockManager::classify ("set_master_plugin_param") == Scope::SessionGlobal);
    // CAP-CLP-017: the whole-timeline pair. Each rewrites every track, the tempo map and
    // the beat-anchored song structure in one transaction, so no single track key could
    // describe what they contend for -- session-global is the right answer, not just the
    // fail-closed one.
    REQUIRE (LockManager::classify ("insert_time")        == Scope::SessionGlobal);
    REQUIRE (LockManager::classify ("delete_time_range")  == Scope::SessionGlobal);
    // fail-closed: a command nobody classified is guarded, not waved through.
    REQUIRE (LockManager::classify ("some_future_command")== Scope::SessionGlobal);
}

TEST_CASE ("decide: inactive session allows everything", "[multiplayer][lock]")
{
    LockManager m;  // not activated
    m.setLocks ({ { "track-1", "other" } });
    REQUIRE (m.decide (Scope::Track, "track-1").allow);          // would be denied if active
    REQUIRE (m.decide (Scope::SessionGlobal, LockManager::sessionKey()).allow);
}

TEST_CASE ("decide: a key held by the OTHER peer is denied", "[multiplayer][lock]")
{
    LockManager m;
    m.activate ("me");
    m.setLocks ({ { "track-1", "other" }, { LockManager::sessionKey(), "other" } });

    REQUIRE_FALSE (m.decide (Scope::Track, "track-1").allow);
    REQUIRE (m.decide (Scope::Track, "track-1").reason.isNotEmpty());
    REQUIRE_FALSE (m.decide (Scope::SessionGlobal, LockManager::sessionKey()).allow);
}

TEST_CASE ("decide: free or self-owned keys are allowed; reads always allowed", "[multiplayer][lock]")
{
    LockManager m;
    m.activate ("me");
    m.setLocks ({ { "track-1", "me" }, { "track-2", "other" } });

    REQUIRE (m.decide (Scope::Track, "track-1").allow);     // ours
    REQUIRE (m.decide (Scope::Track, "track-3").allow);     // free
    REQUIRE (m.decide (Scope::Unguarded, "track-2").allow); // a read on a peer-locked track is fine
    REQUIRE (m.ownerOf ("track-2") == "other");
    REQUIRE (m.ownerOf ("track-9").isEmpty());
}

// import_clip / import_clip_data are Track-scoped by name (lock_scopes.tsv), but with
// {newTrack:true} they create a track and have no trackId: the guard must decide them
// against the session lock, as it decides create_track. A drop on empty arrangement space
// used to slip past a peer's session lock this way.
TEST_CASE ("createsTrack: an import with newTrack is decided against the session lock", "[multiplayer][lock]")
{
    auto args = [] (bool newTrack, const char* trackId = nullptr)
    {
        auto* o = new juce::DynamicObject();
        if (newTrack) o->setProperty ("newTrack", true);
        if (trackId != nullptr) o->setProperty ("trackId", juce::String (trackId));
        return juce::var (o);
    };

    // The by-name verdict is unchanged, so the golden ledger stays as it is.
    REQUIRE (LockManager::classify ("import_clip")      == Scope::Track);
    REQUIRE (LockManager::classify ("import_clip_data") == Scope::Track);
    REQUIRE (LockManager::classify ("create_track")     == Scope::SessionGlobal);

    REQUIRE (LockManager::createsTrack ("import_clip", args (true)));
    REQUIRE (LockManager::createsTrack ("import_clip_data", args (true)));
    REQUIRE_FALSE (LockManager::createsTrack ("import_clip", args (false, "t1")));
    REQUIRE_FALSE (LockManager::createsTrack ("import_clip_data", args (false)));
    REQUIRE_FALSE (LockManager::createsTrack ("import_clip", juce::var()));
    // Only the two import commands read `newTrack`.
    REQUIRE_FALSE (LockManager::createsTrack ("move_clip", args (true)));
    REQUIRE_FALSE (LockManager::createsTrack ("set_track_volume", args (true)));

    // With the peer holding the session lock, the escalated key is denied while a
    // free track key (what a plain import onto a track resolves to) is allowed.
    LockManager m;
    m.activate ("me");
    m.setLocks ({ { LockManager::sessionKey(), "other" } });
    REQUIRE_FALSE (m.decide (LockManager::classify ("import_clip"), LockManager::sessionKey()).allow);
    REQUIRE (m.decide (LockManager::classify ("import_clip"), "track-1").allow);
}

// ── AL-011: lock-classifier drift coverage ──────────────────────────────────────
//
// LockManager::classify() is an independent, hand-maintained mirror of what
// MoshOps actually dispatches (src/moshops/MoshOps.cpp's `if (name == "...")`
// table) -- nothing enforces that the two stay in sync as new commands are
// added. sketch_beatbox is a real example: it dispatches in MoshOps but was
// never added to any of LockManager's Unguarded/Track/Clip sets, so it falls
// through to the fail-closed SessionGlobal default. That default happens to be
// CORRECT for sketch_beatbox (it internally lands both create_track and
// set_tempo, both of which are themselves session-global), but nothing was
// checking that this was a deliberate call rather than an oversight.
//
// The two tests below close that gap without requiring an invasive shared
// command->scope registry (LockManager's sets are file-local statics; MoshOps
// is a ~9000-line file well outside this fix's scope): (1) pin the specific,
// deliberate sketch_beatbox decision, and (2) parse MoshOps.cpp's real dispatch
// table at test time and assert every command it dispatches is EITHER
// classified into a non-default scope OR named on an explicit, commented
// allow-list of "deliberately session-global" commands below. A future command
// that is dispatched but neither classified nor allow-listed fails this test
// with the offending name(s) -- forcing an explicit scoping decision instead of
// silently inheriting SessionGlobal by omission.

TEST_CASE ("classify: sketch_beatbox fails closed to session-global by design", "[multiplayer][lock]")
{
    // MoshOps::cmdSketchBeatbox lands its transduced hits via set_tempo +
    // create_track (drum) + add_midi_clip -- the first two are themselves
    // session-global, so sketch_beatbox is correctly left UNCLASSIFIED here
    // (falling through to the fail-closed default) rather than narrowly
    // track/clip-scoped.
    REQUIRE (LockManager::classify ("sketch_beatbox") == Scope::SessionGlobal);
}

namespace
{
    // Extracts every command name from the MoshOps dispatch table: lines of
    // the exact, consistently-used shape `if (name == "xxx")  return ...;`
    // (the only other `name ==` occurrences in the seam are an unrelated
    // recipe-command allow-list and a plugin-name comparison, neither of which
    // has "return" on the same line, so they are correctly excluded by the
    // filter below).
    //
    // Glob-aware (wave0 guards-first): the seam may split into multiple
    // MoshOps*.cpp translation units — enumerate src/moshops/ for all of them,
    // sort by filename for determinism, and extract from the concatenation.
    // Today the glob matches exactly one file (MoshOps.cpp), so this is a no-op.
    juce::StringArray extractDispatchedCommands (const juce::File& moshOpsDir)
    {
        juce::Array<juce::File> found;
        moshOpsDir.findChildFiles (found, juce::File::findFiles, false, "MoshOps*.cpp");

        juce::StringArray fileNames;
        for (auto& f : found)
            fileNames.add (f.getFileName());
        fileNames.sort (false);

        juce::String concatenated;
        for (auto& fn : fileNames)
            concatenated << moshOpsDir.getChildFile (fn).loadFileAsString() << "\n";

        juce::StringArray out;
        juce::StringArray lines;
        lines.addLines (concatenated);
        for (auto& line : lines)
        {
            auto trimmed = line.trim();
            if (! trimmed.startsWith ("if (name == \""))
                continue;
            if (! trimmed.contains ("return"))
                continue;
            auto rest = trimmed.fromFirstOccurrenceOf ("if (name == \"", false, false);
            auto name = rest.upToFirstOccurrenceOf ("\"", false, false);
            if (name.isNotEmpty())
                out.addIfNotAlreadyThere (name);
        }
        return out;
    }

    juce::String scopeName (LockManager::Scope s)
    {
        switch (s)
        {
            case LockManager::Scope::Unguarded:     return "Unguarded";
            case LockManager::Scope::Track:         return "Track";
            case LockManager::Scope::Clip:          return "Clip";
            case LockManager::Scope::SessionGlobal: return "SessionGlobal";
        }
        return "<unknown-scope>";
    }

    // Commands dispatched by MoshOps that are DELIBERATELY left unclassified
    // (session-global by the fail-closed default), each with the one-line
    // reason it is safe to be global rather than track/clip-scoped. Keep this
    // list in sync by design, not by accident: a command belongs here only if
    // classifying it narrowly would be wrong (it structurally affects more than
    // one track, or -- like sketch_beatbox -- performs a session-global
    // mutation as part of its own effect).
    const std::set<juce::String>& intentionallySessionGlobal()
    {
        static const std::set<juce::String> allow {
            // Structural: create/rename/remove a track, bus, or group track -- these
            // change the session's track list itself, not one existing track.
            "create_track", "create_bus", "create_group_track", "ungroup_track",
            "rename_bus", "remove_bus",
            // Song-structure sections/annotations span the whole timeline.
            "create_section", "rename_section", "move_section", "remove_section",
            "create_annotation", "edit_annotation", "move_annotation", "remove_annotation",
            // Tempo/key/time-signature/metronome are session-wide, not per-track.
            "set_tempo", "set_tempo_curve", "insert_tempo_change", "remove_tempo_change",
            "set_key",
            "set_time_signature", "insert_time_sig_change", "remove_time_sig_change",
            "set_metronome", "delete_time_range",
            // CAP-CLP-017 -- insert_time is delete_time_range's inverse and has the same
            // (wider) reach: one transaction rewrites every track's clips, their rack
            // automation, the master bus, the tempo map, the beat-anchored sections and
            // annotations, and the transport loop. No single track key describes what that
            // contends for, so session-global is the RIGHT answer here, not merely the
            // fail-closed default. (This guard is the seventh registration a new command
            // needs and the one the CAP-CLP-017 ticket's list of six missed -- it caught
            // insert_time falling through unclassified, exactly as designed.)
            "insert_time",
            // G2b — count-in / pre-roll bars is a project-wide recording preference,
            // same fail-closed SessionGlobal default as set_metronome/set_tempo above
            // (unlike set_key, which is classified Unguarded in LockManager.cpp), not
            // per-track.
            "set_count_in",
            // REC-001 — record options sit exactly where set_count_in does: a project-wide
            // recording preference, not a per-track edit. capture_midi is session-global
            // for a different reason — with armedOnly:false it can create clips on EVERY
            // track that has buffered input, so no single track lock could cover it.
            "set_record_options", "capture_midi",
            // The master bus is not "a track" -- it is the session's one mix bus.
            "set_master_volume", "set_master_pan",
            // Master-bus plugins (limiter, bus EQ, ...) -- same posture as the master
            // volume/pan above: one shared resource, not a track, so mutations sync to
            // peers via the LWW broadcastStructural replay rather than a track lock.
            // open_master_plugin_editor is separately classified Unguarded in
            // LockManager.cpp (a viewer-local pop-out), so it is NOT listed here.
            "load_master_plugin", "load_master_builtin", "remove_master_plugin",
            "reorder_master_plugin", "bypass_master_plugin", "set_master_plugin_param",
            // Project/session lifecycle.
            "open_recent", "recover_session", "discard_recovery",
            // Authors a multi-command recipe (tempo/key/tracks) -- see
            // isGeneratedRecipeCommandAllowed in MoshOps.cpp.
            "generate_beat_recipe",
            // Lands create_track + set_tempo internally (see the dedicated test
            // above) -- both already session-global on their own.
            "sketch_beatbox",
            // Multiplayer session-to-session signalling, not a track/clip edit.
            "mp_send_signal",
        };
        return allow;
    }
}

TEST_CASE ("classify: every MoshOps-dispatched command is classified or explicitly allow-listed as global (AL-011 drift guard)", "[multiplayer][lock]")
{
    // WORKING_DIRECTORY is pinned to the repo root for the MoshTests ctest entry
    // (tests/CMakeLists.txt) -- test_training.cpp already relies on the same
    // repo-root-relative resolution to shell out to service/training.
    auto repoRoot = juce::File::getCurrentWorkingDirectory();
    auto moshOpsDir = repoRoot.getChildFile ("src/moshops");
    REQUIRE (moshOpsDir.isDirectory());

    auto dispatched = extractDispatchedCommands (moshOpsDir);
    // Sanity floor on the extraction itself, so a regex/parse regression (e.g. the
    // dispatch table changing shape) fails loudly here instead of silently
    // passing with zero commands checked.
    REQUIRE (dispatched.size() > 150);

    juce::StringArray drifted;
    for (auto& name : dispatched)
        if (LockManager::classify (name) == Scope::SessionGlobal
            && intentionallySessionGlobal().count (name) == 0)
            drifted.add (name);

    juce::String driftMsg = "New MoshOps command(s) fall through to SessionGlobal without an "
        "explicit LockManager scope decision or an intentionallySessionGlobal() allow-list "
        "entry -- classify them (Track/Clip/Unguarded) or add them to the allow-list with a "
        "reason: " + drifted.joinIntoString (", ");
    INFO (driftMsg.toStdString());
    REQUIRE (drifted.isEmpty());
}

// ── Wave0 guards-first: golden lock-scope ledger ────────────────────────────────
//
// tests/golden/lock_scopes.tsv pins LockManager::classify()'s verdict for EVERY
// dispatched command ("command<TAB>scope", sorted by command). It is both a
// drift guard (a command whose scope silently changes fails here, naming the
// command and both scopes) and the human-reviewable lock-scope AUDIT: the TSV
// is the one place to read what every command's concurrency posture is today.
// When a scope legitimately changes, the failure output prints
// "command: expected X, actual Y" for every mismatch so the ledger can be
// corrected in one pass.

TEST_CASE ("golden lock-scope ledger: lock_scopes.tsv matches classify() for every dispatched command", "[multiplayer][lock]")
{
    // Same repo-root resolution as the AL-011 drift guard above: WORKING_DIRECTORY
    // is pinned to the repo root for the MoshTests ctest entry (tests/CMakeLists.txt).
    auto repoRoot = juce::File::getCurrentWorkingDirectory();
    auto tsvFile  = repoRoot.getChildFile ("tests/golden/lock_scopes.tsv");
    REQUIRE (tsvFile.existsAsFile());

    auto moshOpsDir = repoRoot.getChildFile ("src/moshops");
    auto dispatched = extractDispatchedCommands (moshOpsDir);
    REQUIRE (dispatched.size() > 150);   // same extraction sanity floor as AL-011

    // Parse the ledger: one "command<TAB>scope" row per line ('#' = comment).
    std::map<juce::String, juce::String> ledger;
    juce::StringArray dupes;
    juce::StringArray lines;
    lines.addLines (tsvFile.loadFileAsString());
    for (auto& line : lines)
    {
        auto trimmed = line.trim();
        if (trimmed.isEmpty() || trimmed.startsWith ("#"))
            continue;
        auto cmd   = trimmed.upToFirstOccurrenceOf ("\t", false, false).trim();
        auto scope = trimmed.fromFirstOccurrenceOf ("\t", false, false).trim();
        if (ledger.count (cmd) > 0)
            dupes.add (cmd);
        ledger[cmd] = scope;
    }

    juce::String dupeMsg = "duplicate lock_scopes.tsv row(s): " + dupes.joinIntoString (", ");
    INFO (dupeMsg.toStdString());
    REQUIRE (dupes.isEmpty());

    // (a) every dispatched command has exactly one ledger row.
    juce::StringArray missing;
    for (auto& name : dispatched)
        if (ledger.count (name) == 0)
            missing.add (name);
    juce::String missingMsg = "dispatched command(s) missing from tests/golden/lock_scopes.tsv "
        "-- add a \"command<TAB>scope\" row for each: " + missing.joinIntoString (", ");
    INFO (missingMsg.toStdString());
    REQUIRE (missing.isEmpty());

    // (b) every ledger row's command is actually dispatched (no stale rows).
    juce::StringArray stale;
    for (auto& [cmd, scope] : ledger)
        if (! dispatched.contains (cmd))
            stale.add (cmd);
    juce::String staleMsg = "lock_scopes.tsv row(s) whose command is no longer dispatched "
        "by MoshOps -- remove them: " + stale.joinIntoString (", ");
    INFO (staleMsg.toStdString());
    REQUIRE (stale.isEmpty());

    // (c) classify() agrees with every row. ALL mismatches are printed at once
    // ("command: expected X, actual Y") so the ledger can be fixed in one pass.
    juce::StringArray mismatches;
    for (auto& [cmd, scope] : ledger)
    {
        auto actual = scopeName (LockManager::classify (cmd));
        if (actual != scope)
            mismatches.add (cmd + ": expected " + scope + ", actual " + actual);
    }
    juce::String mismatchMsg = "lock-scope ledger mismatch(es):\n"
        + mismatches.joinIntoString ("\n");
    INFO (mismatchMsg.toStdString());
    REQUIRE (mismatches.isEmpty());
}
