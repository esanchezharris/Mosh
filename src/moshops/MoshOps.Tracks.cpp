// RFC 001 (A-PR2) — MoshOps partial-class split: the track-domain command
// bodies (create/rename/remove, MIX-008 group/ungroup submix tracks, RTG-001/
// RTG-002 per-track input choice + output routing, track volume/pan/mute/solo,
// arm/record-stop/input-monitor, and the take-lane commands), moved VERBATIM
// from MoshOps.cpp. Same class, same member functions — only the translation
// unit changed. The dispatch if-chain and all transaction/log/result/emit
// plumbing stay in MoshOps.cpp (one mutation path, by construction). Cross-TU
// helpers (SetFaderValueAction — also used by the master-fader commands that
// stay behind) live in MoshOpsInternal.h.

#include "MoshOps.h"
#include "MoshOpsInternal.h"
#include "LoopRecordTarget.h"
#include <optional>
#include "RecordingLanding.h"
#include "engine/AudioDeviceStartup.h"
#include "state/Ids.h"
#include "state/TakeIdentity.h"
#include "state/TrackIcons.h"
#include "multiplayer/LogicalId.h"
#include <cmath>

namespace mosh
{
using namespace juce;

namespace
{
juce::String captureStateForClip (te::Clip& clip)
{
    if (auto* midi = dynamic_cast<te::MidiClip*> (&clip))
        return "midi\n" + midi->getSequence().state.toXmlString();

    if (auto* wave = dynamic_cast<te::WaveAudioClip*> (&clip))
    {
        juce::StringArray state { "wave", juce::String (wave->getNumTakes (false)),
                                 juce::String (wave->getCurrentTake()) };
        state.addArray (wave->getTakeDescriptions());
        return state.joinIntoString ("\n");
    }

    return {};
}

juce::ValueTree takeChildAt (te::WaveAudioClip& clip, int targetIndex)
{
    int index = 0;
    for (auto child : clip.state.getChildWithName (te::IDs::TAKES))
    {
        if (! child.hasProperty (te::IDs::source))
            continue;
        if (index == targetIndex)
            return child;
        ++index;
    }
    return {};
}

// Tracktion's WaveAudioClip::setCurrentTake assumes each take source is a
// ProjectItemID. Loop-overdub recordings can instead carry a direct file path;
// passing one of those to Tracktion's fallback deletes the take. Keep that
// safety rule in one helper so whole-take audition and region promotion cannot
// drift apart.
juce::String switchTakePreservingDirectFile (
    te::WaveAudioClip& clip,
    int takeIndex,
    MoshEngine& engine,
    juce::UndoManager& undo)
{
    const auto takeChild = takeChildAt (clip, takeIndex);
    if (! takeChild.isValid())
        return "no take at index";
    const auto resolvesToProjectItem =
        engine.edit().engine.getProjectManager().getProjectItem (
            te::ProjectItemID::fromProperty (takeChild, te::IDs::source)) != nullptr;
    if (resolvesToProjectItem)
    {
        clip.setCurrentTake (takeIndex);
        return {};
    }

    const auto takeSource = takeChild[te::IDs::source];
    if (clip.state[te::IDs::source] != takeSource)
    {
        clip.state.setProperty (te::IDs::source, takeSource, &undo);
        engine.edit().restartPlayback();
    }
    return {};
}

// Skill Foundry Slice B, Task 1 — a Project-independent replacement for the deletion half
// of `WaveAudioClip::deleteAllUnusedTakes`. That Tracktion method only prunes when
// `engine.getProjectManager().getProject(edit)` is non-null (tracktion_WaveAudioClip.cpp:
// `if (auto proj = getProjectForEdit (edit))` gates its ENTIRE body) — Mosh never
// registers a `te::Project` for its Edit, so that call has always been a confirmed no-op
// in this app: `keep_take` accepted, logged, and emitted `snapshot_invalidated`, but never
// actually removed a single take. `cmdKeepTake` still calls `deleteAllUnusedTakes(false)`
// first (harmless, and the literal instruction this rewrite is built against), then this
// helper does the real work directly on the TAKES ValueTree — the same "operate on state,
// not Tracktion's ProjectItemID machinery" posture `switchTakePreservingDirectFile` above
// already established for take SWITCHING. Keeps exactly the take at `keepIndex`; removes
// every other source-bearing child, in the SAME transaction (same UndoManager), so one
// Undo restores the full ordered set.
void pruneOtherTakes (te::WaveAudioClip& clip, int keepIndex, juce::UndoManager& undo)
{
    auto takes = clip.state.getChildWithName (te::IDs::TAKES);
    if (! takes.isValid())
        return;

    juce::Array<juce::ValueTree> sourced;
    for (auto child : takes)
        if (child.hasProperty (te::IDs::source))
            sourced.add (child);

    for (int i = sourced.size(); --i >= 0;)
        if (i != keepIndex)
            takes.removeChild (sourced.getReference (i), &undo);
}

// What the engine's take landing (WaveInputDeviceInstance::applyLastRecording) worked from.
struct TakeLandingContext
{
    bool looping = false, punching = false;
    tracktion::TimePosition loopEnd;
};

// Undoes the engine's loop adoption on a take it has just landed.
//
// The engine lands a take with te::insertWaveClip, which reads a tempo out of a file's NAME
// (insertPlainWaveClip in MoshOpsInternal.h has the rule), and it names a take file
// "<track>_Take_<n>". So a take on a track called "Vox 120" can land auto-tempo'd, and so can
// takes 51 to 249 on ANY track, the take number being the name's last token: roughly one such
// take in twenty is a whole number of bars long at "its" tempo. That take came back stretched
// to that many beats of the session tempo and following every tempo change after it; with a
// note name in the track name as well, transposed to the session key.
//
// insertPlainWaveClip avoids the adoption by seeding the clip state, and Mosh does not build
// this one. So put back what an ordinary take has: none of the adopted properties, the
// stretcher off, and the recording's own length — held inside the loop when punching or
// looping, as applyLastRecording holds it. Start and offset are already right: adoption only
// rewrites the length, and the punch adjustments that run after it move start and offset by
// the same amount either way. The LOOPINFO child stays, as insertPlainWaveClip leaves it: it
// is the file's own.
//
// Every write goes through the clip's UndoManager, so it rides the undo step the landing is in.
void landTakeAsRecorded (te::WaveAudioClip& take, const TakeLandingContext& landing)
{
    if (! take.getAutoTempo() && ! take.getAutoPitch())
        return;

    // Removed rather than set false: an ordinary take's state carries none of the three.
    for (const auto& adopted : { te::IDs::autoTempo, te::IDs::autoPitch, te::IDs::stretchMode })
        take.state.removeProperty (adopted, &take.edit.getUndoManager());
    take.setTimeStretchMode (te::TimeStretcher::disabled);

    const auto pos = take.getPosition();
    const auto fileStart = pos.getStart() - pos.getOffset();   // where the file's first sample sits
    auto end = fileStart + take.getSourceLength();
    if (landing.punching || landing.looping)
        end = juce::jlimit (fileStart + tracktion::TimeDuration::fromSeconds (0.5), landing.loopEnd, end);
    take.setEnd (end, /*preserveSync=*/ true);
}
}

juce::var MoshOps::cmdCreateTrack (const juce::var& args)
{
    // DRM-001 — optional track type. "drum" stamps the type flag and auto-loads the
    // working sampler + bundled kit so drum clips sound immediately ("audio" default).
    const auto type = args.getProperty ("type", "audio").toString();
    if (type != "audio" && type != "drum")
        return errResult ("create_track", "type must be 'audio' or 'drum'");

    beginTxn ("create_track");
    auto* track = createAudioTrack (args.getProperty ("name", var()).toString());
    if (track == nullptr)
    {
        logLine ("create_track", args, false, "insert failed", true);
        return errResult ("create_track", "insert failed");
    }

    if (type == "drum")
    {
        track->state.setProperty (ids::trackType, "drum", &undoManager());
        ensureDefaultInstrument (*track, true);   // sampler + kit
    }

    // METER-001 — auto-meter every freshly created track (must run AFTER any
    // same-command instrument/plugin setup above, since ensureTrackMeter appends
    // at the CURRENT end of the chain — calling it any earlier would leave the
    // tap ahead of the instrument, silently mismeasuring the track's real output).
    // Previously only enable_all_meters (called once at UI init) covered this, so
    // any track created mid-session — here, or via import/paste/add_midi_clip/
    // add_drum_pattern/create_bus/accept_render's Neural Renders lane, all fixed
    // alongside this one — never appeared in the "levels" telemetry. Best-effort:
    // a meter-creation failure must not fail track creation itself.
    ensureTrackMeter (*track);

    auto* data = new DynamicObject();
    data->setProperty ("trackId", track->itemID.toString());
    data->setProperty ("type", type);
    data->setProperty ("isInstrument", trackHasInstrument (*track));
    // CAP-AUT-006 — the pluginIndex of this track's mute gate, so a caller can write a
    // mute curve without a snapshot round-trip (the gate is hidden from `plugins`; it
    // rides `mixerPlugins`). −1 if the gate could not be created, which is the same
    // best-effort contract as the metering tap above.
    {
        auto* gate = findTrackMuteGate (*track);
        data->setProperty ("muteGateIndex", gate != nullptr ? track->pluginList.indexOf (gate) : -1);
    }
    logLine ("create_track", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("create_track", var (data));
}

juce::var MoshOps::cmdRenameTrack (const juce::var& args)
{
    const auto id = args.getProperty ("trackId", var()).toString();
    te::Track* track = findTrack (id);
    if (track == nullptr) track = findGroupTrack (id);   // MIX-008: groups rename too
    if (track == nullptr) return errResult ("rename_track", "no track: " + id);

    beginTxn ("rename_track");
    track->setName (args.getProperty ("name", var()).toString());
    logLine ("rename_track", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("rename_track");
}

// TRK-COLOUR (#550) — recolour a track. Colour is pure organisation: it changes nothing
// audible, which is exactly why it earns its place in a beat-first session where a
// producer is looking at a dozen lanes and needs to find the drums instantly.
//
// VALIDATES rather than coerces. An unparseable colour that silently did nothing would be
// the failure mode this whole programme exists to remove, so a bad value is an error the
// caller sees. "" clears back to the type default — a real operation, not a rejection.
juce::var MoshOps::cmdSetTrackColor (const juce::var& args)
{
    const auto id = args.getProperty ("trackId", var()).toString();
    te::Track* track = findTrack (id);
    if (track == nullptr) track = findGroupTrack (id);   // groups recolour too, like rename
    if (track == nullptr) return errResult ("set_track_color", "no track: " + id);

    auto colour = args.getProperty ("color", var()).toString().trim().toLowerCase();
    if (colour.isNotEmpty())
    {
        const bool wellFormed = colour.length() == 7
                             && colour[0] == '#'
                             && colour.substring (1).containsOnly ("0123456789abcdef");
        if (! wellFormed)
            return errResult ("set_track_color",
                              "color must be \"#rrggbb\" or \"\" to clear, got: " + colour);
    }

    beginTxn ("set_track_color");
    if (colour.isEmpty()) track->state.removeProperty (ids::trackColour, &undoManager());
    else                  track->state.setProperty (ids::trackColour, colour, &undoManager());
    logLine ("set_track_color", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("set_track_color");
}

// TRK-REORDER (#550) — move a track to a new position in the arrangement.
//
// `toIndex` is a position in the SAME list the snapshot numbers: te::getAudioTracks minus
// hidden tracks (MoshOps.cpp's trackToVar loop). Using any other ordering would make the
// index the UI can see mean something different from the index the command takes, which is
// the sort of near-miss that reads as a bug the first time a producer drags row 3 to row 1.
//
// REFUSES to move a track that lives inside a folder/group. Tracktion's moveTrack takes a
// TrackInsertPoint that also carries the PARENT, so a naive top-level move would silently
// pull a track out of its submix — changing routing, which is audible, in a command whose
// whole promise is that it only changes order. An honest refusal beats a surprise.
juce::var MoshOps::cmdMoveTrack (const juce::var& args)
{
    const auto id = args.getProperty ("trackId", var()).toString();
    auto* track = findTrack (id);
    if (track == nullptr) return errResult ("move_track", "no track: " + id);

    if (! args.hasProperty ("toIndex")) return errResult ("move_track", "missing 'toIndex'");

    // The visible ordering — identical filter to the snapshot's.
    juce::Array<te::AudioTrack*> visible;
    for (auto* t : te::getAudioTracks (eng.edit()))
        if (t != nullptr && ! (bool) t->state.getProperty (ids::moshHidden, false))
            visible.add (t);

    const int from = visible.indexOf (track);
    if (from < 0) return errResult ("move_track", "track is not an orderable arrangement track: " + id);
    if (track->getParentFolderTrack() != nullptr)
        return errResult ("move_track", "track is inside a group; ungroup it before reordering: " + id);

    const int n  = visible.size();
    const int to = juce::jlimit (0, n - 1, (int) args.getProperty ("toIndex", 0));
    if (to == from)
    {
        // A no-op is SUCCESS, not an error: a drag that lands where it started is a
        // perfectly ordinary gesture, and failing it would make the UI show an error for
        // doing nothing. No transaction is opened, so it also cannot pollute undo.
        return okResult ("move_track");
    }

    beginTxn ("move_track");
    // Moving DOWN lands after the track currently occupying the target slot; moving UP
    // lands before it. Expressed with Tracktion's own insert-point idiom rather than
    // arithmetic on indices, so the two directions cannot drift apart by one.
    te::TrackInsertPoint point (*visible[to], /*insertBefore=*/ to < from);
    eng.edit().moveTrack (track, point);
    logLine ("move_track", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("move_track");
}

// CAP-TRK-002 (#613) — give a track an icon. Pure organisation: it changes nothing
// audible, which is exactly why it earns its place. A producer six tracks into a beat
// finds the drums by SHAPE, well before they read a name, and that is the whole job.
//
// Stores the icon NAME (see ids::trackIcon), so the palette the UI draws can be reordered
// or grown later without touching a single project file.
//
// VALIDATES MEMBERSHIP, not just form — the one place this deliberately diverges from
// set_track_color. Colour can check form alone because every well-formed "#rrggbb" is a
// colour something can draw; icon names are not total that way. A name outside the
// registry has no glyph, so accepting it would persist a value that renders as the type
// default forever: a command reporting ok while visibly doing nothing, which is the exact
// failure class this programme exists to remove. "" clears back to the type default — a
// real operation, not a rejection.
juce::var MoshOps::cmdSetTrackIcon (const juce::var& args)
{
    const auto id = args.getProperty ("trackId", var()).toString();
    auto* track = findTrack (id);
    // NOT findGroupTrack, unlike rename_track. A group (submix) track is serialized by
    // its own branch of snapshot(), which emits no "icon", and the v2 lane list filters
    // groups out entirely — so an icon set on one would be stored, undoable, persisted,
    // and invisible. Refusing is the honest answer until a group has somewhere to show it.
    if (track == nullptr)
        return errResult ("set_track_icon", "no track: " + id);

    const auto icon = args.getProperty ("icon", var()).toString().trim().toLowerCase();
    if (icon.isNotEmpty() && ! trackIcons::isKnown (icon))
    {
        juce::StringArray known;
        for (const auto& n : trackIcons::registry()) known.add (n);
        return errResult ("set_track_icon",
                          "unknown icon \"" + icon + juce::String (juce::CharPointer_UTF8 ("\" \xe2\x80\x94 expected one of: "))
                              + known.joinIntoString (", ") + ", or \"\" to clear");
    }

    beginTxn ("set_track_icon");
    if (icon.isEmpty()) track->state.removeProperty (ids::trackIcon, &undoManager());
    else                track->state.setProperty (ids::trackIcon, icon, &undoManager());
    logLine ("set_track_icon", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("set_track_icon");
}

bool MoshOps::isRecordingOnto (te::AudioTrack& track)
{
    if (removeTrackPretendRecordingOnto_.isNotEmpty())
        return removeTrackPretendRecordingOnto_ == track.itemID.toString();
    if (! eng.edit().getTransport().isRecording())
        return false;
    for (auto* inst : eng.edit().getAllInputDevices())
        if (inst != nullptr)
            for (auto target : inst->getTargets())
                if (target == track.itemID && (inst->isRecording (target) || inst->isRecordingActive (target)))
                    return true;
    return false;
}

juce::var MoshOps::cmdRemoveTrack (const juce::var& args)
{
    // A2 — pre-risky-op save, matching cmdRemovePlugin/cmdLoadPlugin. deleteTrack() below
    // destroys every plugin hosted on this track in-place, and a third-party VST3/AU can
    // SIGSEGV the process on teardown — the same in-process-crash class remove_plugin already
    // guards. Persisting first means such a crash recovers to the pre-removal state instead of
    // also losing unrelated unsaved work made before this command.
    //
    // Refused, before anything else, while the transport records onto this track
    // (2026-12-14, the V3 track menu's Delete track): deleting the lane a take is landing on
    // is not something this repo has proven safe. The menu greys the item while recording;
    // this covers Moshi and the phone too. Nothing cascades to a paired vocal lane: the loop
    // disengages, and the undo that brings the track back re-engages it.
    const auto id = args.getProperty ("trackId", var()).toString();
    if (auto* t = findTrack (id); t != nullptr && isRecordingOnto (*t))
        return errResult ("remove_track", "cannot delete a track while recording onto it -- stop recording first");

    eng.saveIfDirty();

    auto* track = findTrack (id);
    if (track == nullptr) return errResult ("remove_track", "no track: " + id);

    beginTxn ("remove_track");
    eng.edit().deleteTrack (track);
    closeEditorsAfterTrackRemoval();   // its plugins' editors must not outlive their place
    logLine ("remove_track", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("remove_track");
}

// ─────────────────────────────────────────────────────────────────────────────
// Live 12's Bounce (Edit › Bounce Track in Place / Bounce to New Track ⌘B).
// Offline-render the track's full output — every clip through the track's
// instrument+FX chain, no master bus — from session start to the last clip end,
// to a 24-bit WAV (bounceTrackToWav: the same RenderTask + watchdog path
// export_audio and the generative auto-bounce already trust).
//
//   inPlace  — replace the track's clips with the rendered audio; the device
//              chain stays in place (Live's behaviour).
//   newTrack — create a new audio track directly below the source holding the
//              render; the source track is untouched.
//
// The render happens BEFORE the transaction: the WAV is a file side effect, not
// undo state; every undoable mutation (clip removal/insertion, the new track)
// joins the single beginTxn so ONE undo restores the pre-bounce state exactly
// (clip ids, notes, devices). The bounced clip is plain audio — deliberately no
// reactiveTouch: the generative re-bounce hooks must never treat it as generative.
juce::var MoshOps::cmdBounceTrack (const juce::var& args)
{
    const auto id = args.getProperty ("trackId", var()).toString();
    auto* track = dynamic_cast<te::AudioTrack*> (findTrack (id));
    if (track == nullptr)
        return errResult ("bounce_track", "no bounceable track: " + id
            + " (group folders, returns and the master bus can't be bounced)");
    if (firstAuxReturnOn (*track) != nullptr)
        return errResult ("bounce_track", "return tracks can't be bounced");
    const auto mode = args.getProperty ("mode", var()).toString();
    if (mode != "inPlace" && mode != "newTrack")
        return errResult ("bounce_track", "mode must be inPlace|newTrack");

    double lastEnd = 0.0;
    for (auto* c : track->getClips())
        if (c != nullptr) lastEnd = juce::jmax (lastEnd, c->getPosition().getEnd().inSeconds());
    if (lastEnd <= 1.0e-4) return errResult ("bounce_track", "track has no clips to bounce");

    static int bounceSeq = 0;
    const auto destWav = eng.sessionDir().getChildFile ("bounces")
        .getChildFile (track->getName() + "-" + track->itemID.toString()
                       + "-" + juce::String (++bounceSeq) + ".wav");
    if (! bounceTrackToWav (*track, 0.0, lastEnd, destWav))
        return errResult ("bounce_track", "offline render failed ("
            + (lastBounceError_.isNotEmpty() ? lastBounceError_ : juce::String ("stalled or not possible here")) + ")");

    te::AudioFile af (eng.edit().engine, destWav);
    const double len = af.isValid() ? af.getLength() : lastEnd;

    beginTxn ("bounce_track");
    auto* data = new DynamicObject();
    data->setProperty ("mode", mode);
    data->setProperty ("file", destWav.getFullPathName());
    data->setProperty ("length", len);

    if (mode == "inPlace")
    {
        // Replace every clip with the single rendered one. The removal mirrors
        // cmdRemoveClip: a clip with a hidden beneath-render takes that audio with
        // it, or the hidden clip is orphaned on the track.
        for (auto* c : track->getClips())
        {
            if (c == nullptr) continue;
            if (auto node = c->state.getChildWithName (ids::MOSH_RENDERLAYER);
                node.isValid() && (bool) node[kSourceMutedByLayer])
                if (auto hiddenId = node[kLandedClipId].toString(); hiddenId.isNotEmpty())
                    if (auto* hidden = findClip (hiddenId); hidden != nullptr && hidden != c)
                        hidden->removeFromParent();
            c->removeFromParent();
        }
        // Plain: the render is named after the track, and a name can read as a tempo
        // (insertPlainWaveClip, MoshOpsInternal.h).
        auto nc = insertPlainWaveClip (*track, track->getName(), destWav,
            { { tracktion::TimePosition::fromSeconds (0.0), tracktion::TimeDuration::fromSeconds (len) }, {} });
        if (nc == nullptr) return errResult ("bounce_track", "insertWaveClip failed");
        data->setProperty ("trackId", track->itemID.toString());
        data->setProperty ("clipId", nc->itemID.toString());
    }
    else
    {
        auto* nt = createAudioTrack (track->getName() + " (bounce)");
        if (nt == nullptr) return errResult ("bounce_track", "could not create the bounce track");
        // Land DIRECTLY below the source (visible ordering, same idiom as move_track).
        eng.edit().moveTrack (nt, te::TrackInsertPoint (*track, /*insertBefore=*/ false));
        auto nc = insertPlainWaveClip (*nt, track->getName(), destWav,
            { { tracktion::TimePosition::fromSeconds (0.0), tracktion::TimeDuration::fromSeconds (len) }, {} });
        if (nc == nullptr) return errResult ("bounce_track", "insertWaveClip failed");
        data->setProperty ("trackId", nt->itemID.toString());
        data->setProperty ("clipId", nc->itemID.toString());
        data->setProperty ("sourceTrackId", track->itemID.toString());
    }

    logLine ("bounce_track", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("bounce_track", var (data));
}

// ─────────────────────────────────────────────────────────────────────────────
// Live 12's Freeze Track (⌥⇧⌘F, Edit menu). Freeze renders the track's output
// [0, lastClipEnd] through its chain (bounceTrackToWav — the bounce wave's
// offline path), then ONE transaction: remove the source clips (undo keeps them
// restorable exactly), insert the rendered audio as the track's clips, DISABLE
// every device (te::Plugin::setEnabled — undoable, serialized, zero-CPU while
// off), save every device's prior enabled state in its own ValueTree, and stamp
// the additive moshFrozen marker on the track's own state tree (save/reload
// keeps the track frozen). Unfreeze is one forward transaction: restore each
// saved state (or enabled for legacy frozen sessions), remove the saved state
// and marker — the rendered clips STAY (they are the track's current audio;
// undoing the freeze itself is how the originals come back, and undoing the
// unfreeze re-freezes — both directions one step).
juce::var MoshOps::cmdFreezeTrack (const juce::var& args)
{
    const auto id = args.getProperty ("trackId", var()).toString();
    auto* track = dynamic_cast<te::AudioTrack*> (findTrack (id));
    if (track == nullptr)
        return errResult ("freeze_track", "no freezable track: " + id
            + " (group folders, returns and the master bus can't be frozen)");
    if (firstAuxReturnOn (*track) != nullptr)
        return errResult ("freeze_track", "return tracks can't be frozen");
    if (track->state.hasProperty (ids::moshFrozen))
        return errResult ("freeze_track", "track is already frozen");

    double lastEnd = 0.0;
    for (auto* c : track->getClips())
        if (c != nullptr) lastEnd = juce::jmax (lastEnd, c->getPosition().getEnd().inSeconds());
    if (lastEnd <= 1.0e-4) return errResult ("freeze_track", "track has no clips to freeze");

    static int freezeSeq = 0;
    const auto destWav = eng.sessionDir().getChildFile ("frozen")
        .getChildFile (track->getName() + "-" + track->itemID.toString()
                       + "-" + juce::String (++freezeSeq) + ".wav");
    if (! bounceTrackToWav (*track, 0.0, lastEnd, destWav))
        return errResult ("freeze_track", "offline render failed ("
            + (lastBounceError_.isNotEmpty() ? lastBounceError_ : juce::String ("stalled or not possible here")) + ")");
    te::AudioFile af (eng.edit().engine, destWav);
    const double len = af.isValid() ? af.getLength() : lastEnd;

    beginTxn ("freeze_track");
    for (auto* c : track->getClips())
    {
        if (c == nullptr) continue;
        // Mirror the bounce removal: a clip with a hidden beneath-render takes it.
        if (auto node = c->state.getChildWithName (ids::MOSH_RENDERLAYER);
            node.isValid() && (bool) node[kSourceMutedByLayer])
            if (auto hiddenId = node[kLandedClipId].toString(); hiddenId.isNotEmpty())
                if (auto* hidden = findClip (hiddenId); hidden != nullptr && hidden != c)
                    hidden->removeFromParent();
        c->removeFromParent();
    }
    // Plain, as in bounce_track: the render is named after the track.
    auto nc = insertPlainWaveClip (*track, track->getName(), destWav,
        { { tracktion::TimePosition::fromSeconds (0.0), tracktion::TimeDuration::fromSeconds (len) }, {} });
    if (nc == nullptr) return errResult ("freeze_track", "insertWaveClip failed");
    for (auto* p : track->pluginList.getPlugins())
        if (p != nullptr)
        {
            p->state.setProperty (ids::moshPreFreezeEnabled, p->isEnabled(), &undoManager());
            p->setEnabled (false);   // serialized + undoable; zero-CPU while off
        }
    track->state.setProperty (ids::moshFrozen, true, &undoManager());

    logLine ("freeze_track", args, true, {}, true);
    emitSnapshotInvalidated();
    auto* data = new DynamicObject();
    data->setProperty ("file", destWav.getFullPathName());
    data->setProperty ("clipId", nc->itemID.toString());
    return okResult ("freeze_track", var (data));
}

juce::var MoshOps::cmdUnfreezeTrack (const juce::var& args)
{
    const auto id = args.getProperty ("trackId", var()).toString();
    auto* track = dynamic_cast<te::AudioTrack*> (findTrack (id));
    if (track == nullptr) return errResult ("unfreeze_track", "no track: " + id);
    if (! track->state.hasProperty (ids::moshFrozen))
        return errResult ("unfreeze_track", "track is not frozen");

    beginTxn ("unfreeze_track");
    for (auto* p : track->pluginList.getPlugins())
        if (p != nullptr)
        {
            p->setEnabled ((bool) p->state.getProperty (ids::moshPreFreezeEnabled, true));
            p->state.removeProperty (ids::moshPreFreezeEnabled, &undoManager());
        }
    track->state.removeProperty (ids::moshFrozen, &undoManager());
    logLine ("unfreeze_track", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("unfreeze_track");
}

// ─────────────────────────────────────────────────────────────────────────────
// MIX-008 — group (submix) tracks
//
// A te::FolderTrack created with asSubmix=true GENUINELY sums its children: the
// graph builder routes every child through a SummingNode wrapped by the folder's
// own plugin chain (createNodeForSubmixTrack; proven by the engine's nested-submix
// test). insertNewFolderTrack(asSubmix=true) adds the default VolumeAndPan +
// LevelMeter plugins, which is exactly what keeps isSubmixFolder() true — so the
// group has a real fader and the summing is engine-owned, not a Mosh claim.
// ─────────────────────────────────────────────────────────────────────────────
te::FolderTrack* MoshOps::findGroupTrack (const juce::String& id)
{
    const auto itemId = te::EditItemID::fromString (id);
    for (auto* t : te::getAllTracks (eng.edit()))
        if (auto* ft = dynamic_cast<te::FolderTrack*> (t))
            if (ft->itemID == itemId)
                return ft;
    return nullptr;
}

juce::var MoshOps::cmdCreateGroupTrack (const juce::var& args)
{
    auto& edit = eng.edit();

    // Resolve the member tracks FIRST (cheap precondition, zero side effects on
    // a malformed request). Unknown ids are skipped + reported, not fatal — an
    // empty trackIds (or none) creates an empty group, which is valid.
    juce::Array<te::AudioTrack*> members;
    int unknown = 0;
    const auto idsVar = args.getProperty ("trackIds", var());   // bind before getArray
    if (auto* ids = idsVar.getArray())
        for (auto& idv : *ids)
        {
            if (auto* t = findTrack (idv.toString()))
            {
                if (! members.contains (t))
                    members.add (t);
            }
            else
                ++unknown;
        }

    beginTxn ("create_group_track");

    auto folder = edit.insertNewFolderTrack (te::TrackInsertPoint::getEndOfTracks (edit),
                                             nullptr, /*asSubmix*/ true);
    if (folder == nullptr)
        return errResult ("create_group_track", "insertNewFolderTrack failed");

    logicalid::ensureTrack (folder->state);   // MP-001 — stable cross-peer id for the submix

    const auto name = args.getProperty ("name", var()).toString();
    folder->setName (name.isNotEmpty() ? name : juce::String ("Group"));

    // Move each member under the folder, preserving their relative order: the
    // first child goes to the start of the folder, each next one after the last.
    te::Track* preceding = nullptr;
    for (auto* m : members)
    {
        edit.moveTrack (m, te::TrackInsertPoint (folder.get(), preceding));
        preceding = m;
    }

    // Deliberately NO message-loop pump here: EditItemID assignment is synchronous
    // (edit.createNewItemID() runs inline), and a mid-command pump re-enters queued
    // async engine work — the AUD-001 use-after-free class (see patches/0005).

    auto* data = new DynamicObject();
    data->setProperty ("groupId", folder->itemID.toString());
    data->setProperty ("moved", members.size());
    if (unknown > 0) data->setProperty ("unknownTrackIds", unknown);
    logLine ("create_group_track", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("create_group_track", var (data));
}

juce::var MoshOps::cmdUngroupTrack (const juce::var& args)
{
    auto& edit = eng.edit();
    const auto id = args.getProperty ("trackId", var()).toString();
    auto* folder = findGroupTrack (id);
    if (folder == nullptr) return errResult ("ungroup_track", "no group track: " + id);

    // Collect the folder's direct children before mutating.
    juce::Array<te::Track*> children;
    for (auto* t : te::getAllTracks (edit))
        if (t != nullptr && t->getParentTrack() == folder)
            children.add (t);

    beginTxn ("ungroup_track");

    // Hoist each child to the top level right after the folder (order preserved),
    // then delete the now-empty folder. One transaction = one undo step.
    te::Track* preceding = folder;
    for (auto* c : children)
    {
        edit.moveTrack (c, te::TrackInsertPoint (nullptr, preceding));
        preceding = c;
    }
    edit.deleteTrack (folder);
    closeEditorsAfterTrackRemoval();   // a folder's own plugins went with it

    // Deliberately NO message-loop pump here: EditItemID assignment is synchronous
    // (edit.createNewItemID() runs inline), and a mid-command pump re-enters queued
    // async engine work — the AUD-001 use-after-free class (see patches/0005).

    auto* data = new DynamicObject();
    data->setProperty ("hoisted", children.size());
    logLine ("ungroup_track", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("ungroup_track", var (data));
}

// ─────────────────────────────────────────────────────────────────────────────
// RTG-001 / RTG-002 — per-track input choice + output routing
//
// Both ride engine machinery that already exists: the DeviceManager builds one
// WaveInputDevice per stereo pair / mono channel (so "input 3-4" is a device),
// and every AudioTrack owns a te::TrackOutput that can route to any hardware
// out OR into another track (the graph sums feeders via a SummingNode — an
// implicit bus, with cycle detection). Mosh adds only the choice surface.
// ─────────────────────────────────────────────────────────────────────────────
juce::var MoshOps::cmdListWaveInputs (const juce::var&)
{
    // Read-only audio-input enumeration (RTG-001) — modelled on cmdListMidiInputs:
    // no transaction, no log line, no event. Headless the wave-input list is empty
    // (devices exist only once CoreAudio is up) -> a well-formed empty array.
    auto& dm = eng.engine().getDeviceManager();

    Array<var> inputs;
    for (int i = 0; i < dm.getNumWaveInDevices(); ++i)
        if (auto* wi = dm.getWaveInDevice (i))
        {
            auto* o = new DynamicObject();
            o->setProperty ("deviceID", wi->getDeviceID());
            o->setProperty ("name", wi->getName());
            o->setProperty ("enabled", wi->isEnabled());
            o->setProperty ("isStereoPair", wi->isStereoPair());
            inputs.add (var (o));
        }

    auto* data = new DynamicObject();
    data->setProperty ("inputs", inputs);
    data->setProperty ("audioEnabled", eng.hasAudio());
    return okResult ("list_wave_inputs", var (data));
}

juce::var MoshOps::cmdSetTrackInput (const juce::var& args)
{
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("set_track_input", "no track");
    const auto deviceID = args.getProperty ("deviceID", var()).toString();

    // An EXPLICIT clear (Live's "No Input") is a PRESENT-but-empty deviceID; an absent one
    // is a malformed call.
    const bool clearing = args.hasProperty ("deviceID") && deviceID.isEmpty();
    if (! clearing && deviceID.isEmpty()) return errResult ("set_track_input", "missing 'deviceID'");

    // Refused while a take is rolling, BEFORE anything is written. Tracktion cannot move an
    // input that is recording (setTarget / removeTarget fail), and this command used to
    // store the preference first and discover that second: the picker then showed an input
    // the take was not being recorded from.
    if (const auto refusal = recording::trackInputRecordingRefusal (eng.edit().getTransport().isRecording());
        refusal.isNotEmpty())
        return errResult ("set_track_input", refusal);

    auto& dm = eng.engine().getDeviceManager();
    auto* selectedDevice = clearing ? nullptr : dm.findInputDeviceForID (deviceID);
    const bool wantMidi = selectedDevice != nullptr && selectedDevice->isMidi();

    // A live choice needs live instances, and a fresh Edit has no playback context until
    // something plays or arms. Open it here (idempotent; headless stays without one), or the
    // In menu changes nothing until the next arm -- the owner's "doesn't actually change
    // anything".
    if (eng.hasAudio())
        eng.ensurePlaybackContext();

    auto isWaveInput = [] (te::InputDeviceInstance& instance)
    {
        return instance.getInputDevice().getDeviceType() == te::InputDevice::waveDevice;
    };
    auto waveArmed = [this, &isWaveInput] (te::AudioTrack* lane)
    {
        if (lane != nullptr)
            for (auto* instance : eng.edit().getAllInputDevices())
                if (instance != nullptr && isWaveInput (*instance) && instance->isRecordingEnabled (lane->itemID))
                    return true;
        return false;
    };

    // The Lead / Takes pair is one voice on one microphone: the choice is written on both
    // lanes and applied to the one that records (LoopRecordTarget.h). The partner's
    // multiplayer lock is checked with the named track's, in lockKeysFor.
    auto* lead  = loopLeadTrack();
    auto* takes = loopTakesTrack();
    recording::TrackInputPairRequest pairRequest;
    pairRequest.trackId = track->itemID.toString();
    pairRequest.leadId  = lead  != nullptr ? lead->itemID.toString()  : juce::String();
    pairRequest.takesId = takes != nullptr ? takes->itemID.toString() : juce::String();
    pairRequest.leadArmed  = waveArmed (lead);
    pairRequest.takesArmed = waveArmed (takes);
    pairRequest.isMidiDevice = wantMidi;
    const auto pair = recording::planTrackInputPair (pairRequest);
    auto* effective = pair.paired ? findTrack (pair.effectiveId) : track;
    auto* partner   = pair.paired ? findTrack (pair.partnerId)   : nullptr;
    if (effective == nullptr) effective = track;

    // Both branches are the monitoring/routing PREFERENCE path (like arm_track /
    // set_input_monitor): the engine binds input destinations without the undo manager, so
    // there is no transaction and the log line is undoable:false.
    if (clearing)
    {
        // "No Input" means neither family on the named track (a track can hold a wave and a
        // MIDI assignment at once). On a pair the other lane loses its microphone too; its
        // own keyboard assignment, if it has one, is not part of the pair.
        for (auto* lane : { track, partner })
        {
            if (lane == nullptr) continue;
            lane->state.removeProperty (ids::moshInputDevice, nullptr);
            lane->state.removeProperty (ids::moshInputDeviceKind, nullptr);
            for (auto* inst : eng.edit().getAllInputDevices())
                if (inst != nullptr && te::isOnTargetTrack (*inst, *lane, 0)
                    && (lane == track || isWaveInput (*inst)))
                    [[maybe_unused]] auto r = inst->removeTarget (lane->itemID, nullptr);
        }
        auto* data = new DynamicObject();
        data->setProperty ("trackId", track->itemID.toString());
        data->setProperty ("deviceID", "");
        data->setProperty ("cleared", true);
        if (partner != nullptr) data->setProperty ("mirroredTo", partner->itemID.toString());
        logLine ("set_track_input", args, true, {}, false);   // preference — not undoable
        emitSnapshotInvalidated();
        return okResult ("set_track_input", var (data));
    }

    // Live application: retarget the chosen instance to the effective lane. Headless
    // (no playback context) there are no instances -> graceful applied:false.
    //
    // The requested device's FAMILY is resolved first, and only instances of that family
    // are considered. A track can legitimately carry a wave input AND a MIDI input at
    // once, so "clear the old assignment" has to mean the old assignment of the SAME
    // family — choosing a controller must not unassign the audio input, or vice versa.
    const auto selectedKind = audiostartup::explicitInputKind (
        selectedDevice != nullptr, wantMidi);

    // Read everything before anything moves: the arm the effective lane holds, and the
    // monitor mode the singer is being heard through (the effective lane's device first,
    // then the partner's). Monitor mode is per DEVICE, so without carrying it "Hear myself"
    // would silently die on an input switch.
    bool wasArmed = false;
    std::optional<te::InputDevice::MonitorMode> carriedMonitor;
    te::InputDeviceInstance* chosen = nullptr;
    for (auto* inst : eng.edit().getAllInputDevices())
        if (inst != nullptr && inst->getInputDevice().isMidi() == wantMidi
            && inst->getInputDevice().getDeviceID() == deviceID)
            chosen = inst;
    for (auto* lane : { effective, partner })
    {
        if (lane == nullptr) continue;
        for (auto* inst : eng.edit().getAllInputDevices())
        {
            if (inst == nullptr || inst->getInputDevice().isMidi() != wantMidi) continue;
            if (! te::isOnTargetTrack (*inst, *lane, 0)) continue;
            if (lane == effective && inst->isRecordingEnabled (lane->itemID))
                wasArmed = true;
            if (! wantMidi && ! carriedMonitor.has_value())
                carriedMonitor = inst->getInputDevice().getMonitorMode();
        }
    }

    bool applied = false;
    if (chosen != nullptr)
    {
        // setTarget returns tl::expected — check, never blind-deref. It is the one step that
        // can fail, so it goes first: on failure nothing has been written.
        // move = true, as everywhere else in Mosh: one input feeds one track.
        if (auto r = chosen->setTarget (effective->itemID, true, nullptr, 0); ! r)
        {
            logLine ("set_track_input", args, false, r.error(), false);
            return errResult ("set_track_input", r.error());
        }
        applied = true;
    }

    // The old assignment of the same family comes off the effective lane (a missing target
    // is already the state we want, so the Result is ignored). On a pair the other lane's
    // stale input goes too, unless that lane is armed on it: two microphones, and the
    // producer armed both.
    for (auto* lane : { effective, partner })
    {
        if (lane == nullptr) continue;
        for (auto* inst : eng.edit().getAllInputDevices())
        {
            if (inst == nullptr || inst == chosen || inst->getInputDevice().isMidi() != wantMidi) continue;
            if (! te::isOnTargetTrack (*inst, *lane, 0)) continue;
            if (lane != effective && inst->isRecordingEnabled (lane->itemID)) continue;
            [[maybe_unused]] auto r = inst->removeTarget (lane->itemID, nullptr);
        }
    }

    juce::String monitorName;
    if (chosen != nullptr)
    {
        if (wasArmed)
            chosen->setRecordingEnabled (effective->itemID, true);   // keep the arm across the swap

        // Nothing is recording (refused above), so setMonitorMode's transport restart cannot
        // end a take.
        auto& device = chosen->getInputDevice();
        if (carriedMonitor.has_value())
        {
            pendingMonitorModes_.remove (device.getDeviceID());
            if (device.getMonitorMode() != *carriedMonitor)
                device.setMonitorMode (*carriedMonitor);
        }
        // ...and a mode asked for while no input fed the lane wins over the carried one.
        if (auto* lane = dynamic_cast<te::AudioTrack*> (effective); lane != nullptr && ! wantMidi)
            applyQueuedMonitorMode (*lane, *chosen);
        if (! wantMidi)
            switch (device.getMonitorMode())
            {
                case te::InputDevice::MonitorMode::off: monitorName = "off"; break;
                case te::InputDevice::MonitorMode::on:  monitorName = "on";  break;
                default:                                monitorName = "automatic"; break;
            }
    }

    // The CHOICE is stored on the track's own state tree (saves/reloads with the edit) and
    // arm_track / the loop's claim prefer it over first-match.
    for (auto* lane : { track, partner })
    {
        if (lane == nullptr) continue;
        lane->state.setProperty (ids::moshInputDevice, deviceID, nullptr);
        lane->state.setProperty (ids::moshInputDeviceKind, selectedKind, nullptr);
    }

    auto* data = new DynamicObject();
    data->setProperty ("trackId", track->itemID.toString());
    data->setProperty ("deviceID", deviceID);
    if (selectedKind != "unknown") data->setProperty ("kind", selectedKind);
    data->setProperty ("applied", applied);
    data->setProperty ("appliedTo", effective->itemID.toString());
    if (partner != nullptr) data->setProperty ("mirroredTo", partner->itemID.toString());
    if (monitorName.isNotEmpty()) data->setProperty ("monitor", monitorName);
    if (! applied)
        data->setProperty ("reason", recording::trackInputNotAppliedReason (
            eng.hasAudio(), selectedDevice != nullptr, selectedDevice != nullptr && selectedDevice->isEnabled()));
    logLine ("set_track_input", args, true, {}, false);   // preference — not undoable
    emitSnapshotInvalidated();
    return okResult ("set_track_input", var (data));
}

juce::var MoshOps::cmdListTrackOutputs (const juce::var&)
{
    // Read-only output enumeration (RTG-002): the hardware wave outs + every audio
    // track as a candidate route-to-track destination (an implicit submix). No
    // transaction, no log line. Headless: empty device list, tracks still listed.
    auto& dm = eng.engine().getDeviceManager();

    Array<var> outputs;
    for (int i = 0; i < dm.getNumWaveOutDevices(); ++i)
        if (auto* wo = dm.getWaveOutDevice (i))
        {
            auto* o = new DynamicObject();
            o->setProperty ("deviceID", wo->getDeviceID());
            o->setProperty ("name", wo->getName());
            o->setProperty ("enabled", wo->isEnabled());
            outputs.add (var (o));
        }

    Array<var> trackDests;
    for (auto* t : te::getAudioTracks (eng.edit()))
        if (t != nullptr)
        {
            auto* o = new DynamicObject();
            o->setProperty ("id", t->itemID.toString());
            o->setProperty ("name", t->getName());
            trackDests.add (var (o));
        }

    auto* data = new DynamicObject();
    data->setProperty ("outputs", outputs);
    data->setProperty ("tracks", trackDests);
    data->setProperty ("audioEnabled", eng.hasAudio());
    return okResult ("list_track_outputs", var (data));
}

juce::var MoshOps::cmdSetTrackOutput (const juce::var& args)
{
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("set_track_output", "no track");
    auto& out = track->getOutput();

    // Three destination forms: { destTrackId } routes into another track (implicit
    // bus), { deviceID } routes to a hardware out, { output: "default" } resets.
    // TrackOutput state is CachedValue-bound to the Edit's UndoManager -> undoable.
    if (args.hasProperty ("destTrackId"))
    {
        const auto destId = args.getProperty ("destTrackId", var()).toString();
        auto* dest = findTrack (destId);
        if (dest == nullptr) return errResult ("set_track_output", "no destination track: " + destId);
        if (dest == track)   return errResult ("set_track_output", "a track cannot output to itself");
        // Cycle guard BEFORE applying: if the destination already feeds into this
        // track (directly or transitively), routing track->dest would loop.
        if (dest->getOutput().feedsInto (track))
            return errResult ("set_track_output", "routing would create a cycle");

        beginTxn ("set_track_output");
        out.setOutputToTrack (dest);
        logLine ("set_track_output", args, true, {}, true);
        emitSnapshotInvalidated();
        auto* data = new DynamicObject();
        data->setProperty ("trackId", track->itemID.toString());
        data->setProperty ("destTrackId", dest->itemID.toString());
        return okResult ("set_track_output", var (data));
    }

    if (args.hasProperty ("deviceID"))
    {
        const auto deviceID = args.getProperty ("deviceID", var()).toString();
        if (deviceID.isEmpty()) return errResult ("set_track_output", "empty 'deviceID'");
        // With a live device manager, validate the id; headless the list is empty,
        // so accept it as persisted intent (the graph resolves it when audio is up;
        // a missing device falls back to silence + the UI shows the stored name).
        if (eng.hasAudio())
        {
            auto& dm = eng.engine().getDeviceManager();
            bool known = false;
            for (int i = 0; i < dm.getNumWaveOutDevices(); ++i)
                if (auto* wo = dm.getWaveOutDevice (i))
                    if (wo->getDeviceID() == deviceID) { known = true; break; }
            if (! known) return errResult ("set_track_output", "unknown output device: " + deviceID);
        }
        beginTxn ("set_track_output");
        out.setOutputToDeviceID (deviceID);
        logLine ("set_track_output", args, true, {}, true);
        emitSnapshotInvalidated();
        auto* data = new DynamicObject();
        data->setProperty ("trackId", track->itemID.toString());
        data->setProperty ("deviceID", deviceID);
        return okResult ("set_track_output", var (data));
    }

    if (args.getProperty ("output", var()).toString() == "default")
    {
        beginTxn ("set_track_output");
        out.setOutputToDefaultDevice (false /*isMidi*/);
        logLine ("set_track_output", args, true, {}, true);
        emitSnapshotInvalidated();
        auto* data = new DynamicObject();
        data->setProperty ("trackId", track->itemID.toString());
        data->setProperty ("output", "default");
        return okResult ("set_track_output", var (data));
    }

    return errResult ("set_track_output", "expected 'destTrackId', 'deviceID', or output:'default'");
}

juce::var MoshOps::cmdSetTrackVolume (const juce::var& args)
{
    const auto id = args.getProperty ("trackId", var()).toString();
    te::AudioTrack* audioTrack = findTrack (id);
    auto* group = audioTrack != nullptr ? nullptr : findGroupTrack (id);   // MIX-008: group fader (submix VolumeAndPan)
    if (audioTrack == nullptr && group == nullptr) return errResult ("set_track_volume", "no track");
    if (group != nullptr && group->getVolumePlugin() == nullptr) return errResult ("set_track_volume", "no track");

    // ensureVolumePlugin MATERIALISES the fader on first touch, so it must run INSIDE
    // this command's transaction: outside it, the insert lands in whatever transaction
    // was open before and one undo restores the fader's VALUE while leaving the plugin
    // itself behind. That was invisible while the fader was filtered out of the snapshot
    // entirely; surfacing it in `mixerPlugins` (CAP-AUT-006) made the undo matrix red on
    // "set_track_volume ONE undo restores the canonical snapshot", which is the matrix
    // doing its job. Validation above still runs before any mutation, so a bad trackId
    // opens no transaction.
    beginTxn ("set_track_volume");
    if (group != nullptr)
    {
        auto* vp = group->getVolumePlugin();
        if (vp == nullptr) return errResult ("set_track_volume", "no volume plugin");
        undoManager().perform (new SetFaderValueAction (
            *vp, false, (float) (double) args.getProperty ("db", 0.0)));
    }
    else
    {
        auto* vp = ensureVolumePlugin (*audioTrack);
        if (vp == nullptr) return errResult ("set_track_volume", "no volume plugin");
        undoManager().perform (new SetFaderValueAction (
            *vp, false, (float) (double) args.getProperty ("db", 0.0)));
    }
    logLine ("set_track_volume", args, true, {}, true);
    if (audioTrack != nullptr) emitTrackPatch (*audioTrack);
    else emitSnapshotInvalidated();
    return okResult ("set_track_volume");
}

juce::var MoshOps::cmdSetTrackPan (const juce::var& args)
{
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("set_track_pan", "no track");

    // Same transaction-boundary fix as cmdSetTrackVolume above: the fader's first-touch
    // materialisation belongs INSIDE this command's transaction, or one undo leaves the
    // plugin behind.
    beginTxn ("set_track_pan");
    auto* vp = ensureVolumePlugin (*track);
    if (vp == nullptr) return errResult ("set_track_pan", "no volume plugin");
    undoManager().perform (new SetFaderValueAction (
        *vp, true, juce::jlimit (-1.0f, 1.0f, (float) (double) args.getProperty ("pan", 0.0))));
    logLine ("set_track_pan", args, true, {}, true);
    emitTrackPatch (*track);
    return okResult ("set_track_pan");
}

juce::var MoshOps::cmdSetTrackMute (const juce::var& args)
{
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("set_track_mute", "no track");
    beginTxn ("set_track_mute");
    // G14 class (found by the P6 undo matrix): te::Track::setMute writes its CachedValue
    // with a NULL UndoManager, leaving this transaction EMPTY — undo then popped the
    // PREVIOUS command's transaction (destroying the user's prior edit) while the mute
    // stuck. A plain ValueTree write through the edit's UndoManager records correctly,
    // and mute is a plain CachedValue<bool> (not an AutomatableParameter), so undo's
    // CachedValue refresh is the complete story — no SetFaderValueAction-style replay
    // needed here.
    track->state.setProperty (te::IDs::mute,
                              (bool) args.getProperty ("mute", false), &undoManager());
    logLine ("set_track_mute", args, true, {}, true);
    emitTrackPatch (*track);
    return okResult ("set_track_mute");
}

juce::var MoshOps::cmdSetTrackSolo (const juce::var& args)
{
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("set_track_solo", "no track");
    beginTxn ("set_track_solo");
    // Same G14-class fix as set_track_mute above (P6 undo matrix find).
    track->state.setProperty (te::IDs::solo,
                              (bool) args.getProperty ("solo", false), &undoManager());
    logLine ("set_track_solo", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("set_track_solo");
}

juce::var MoshOps::cmdSetTrackActive (const juce::var& args)
{
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("set_track_active", "no track");
    const bool active = (bool) args.getProperty ("active", true);
    if (track->isProcessing (false) == active)
        return okResult ("set_track_active");

    beginTxn ("set_track_active");
    // Track::processing is a CachedValue bound to the Edit UndoManager. Unlike mute,
    // this public setter therefore records a real undo action and also propagates the
    // processing state to every plug-in owned by this track.
    track->setProcessing (active);
    logLine ("set_track_active", args, true, {}, true);
    emitTrackPatch (*track);
    return okResult ("set_track_active");
}

juce::var MoshOps::cmdArmTrack (const juce::var& args)
{
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("arm_track", "no track");
    const bool armed = (bool) args.getProperty ("armed", false);

    // Record-arm is a monitoring preference, NOT an undoable session edit: the engine
    // binds the destination's `armed` flag with a nullptr UndoManager
    // (tracktion_InputDevice.h: recordEnabled.referTo (state, IDs::armed, nullptr, false)),
    // so a transaction here would be empty. Treat it like set_metronome / set_transport.

    // A fresh Edit has no playback context yet, so getAllInputDevices() would be empty
    // until the user pressed Play once. Record-arm is itself a live-audio action: make
    // the context available before looking up device instances rather than exposing a
    // hidden Play-first precondition. Headless remains a graceful applied:false no-op.
    //
    // ensurePlaybackContext() must run for BOTH directions, not just armed:true. The
    // `armed` flag Tracktion tracks lives on a per-device INPUTDEVICEDESTINATION
    // ValueTree child (tracktion_InputDevice.h: recordEnabled.referTo(state, IDs::armed,
    // nullptr, false)) owned by the Edit's EditInputDevices -- that node is Edit-level
    // state, not context-level, so a destination created while arming SURVIVES a freed
    // playback context (e.g. export_audio's freePlaybackContext(), MoshOps.ProjectIo.cpp)
    // untouched. Previously this block only ran `if (armed && eng.hasAudio())`, so
    // disarming right after an export found `getAllInputDevices()` empty (no context ->
    // no live InputDeviceInstance), fell through to "no input device" (applied:false),
    // and never touched the persisted `armed:true` destination. The disarm reported ok,
    // but the NEXT context rebuild (the following transport start) reconnected to that
    // same persisted destination and read `armed:true` straight back -- a disarm that
    // silently did nothing (found in PR #730 round-3 review, "Found in passing"). Always
    // reallocating the context first -- cheap and idempotent once allocated, see
    // MoshEngine::ensurePlaybackContext() -- gives disarm a live instance to actually
    // flip the SAME persisted flag to false.
    if (eng.hasAudio())
    {
        if (armed)
        {
            const auto chosenID = track->state.getProperty (ids::moshInputDevice, var()).toString();
            const auto storedKind = track->state.getProperty (
                ids::moshInputDeviceKind, var()).toString();
            auto* selectedDevice = eng.engine().getDeviceManager().findInputDeviceForID (chosenID);
            const bool currentlyMidi = selectedDevice != nullptr && selectedDevice->isMidi();
            const auto chosenKind = audiostartup::effectiveExplicitInputKind (
                chosenID, storedKind, selectedDevice != nullptr, currentlyMidi);
            if (storedKind.isEmpty() && selectedDevice != nullptr)
                track->state.setProperty (ids::moshInputDeviceKind, chosenKind, nullptr);
            const bool explicitInputBlocksAudio = audiostartup::explicitInputBlocksAudioActivation (
                chosenID,
                chosenKind,
                currentlyMidi);
            if (audiostartup::shouldActivateAudioInputForArm (
                    armed, trackHasInstrument (*track), explicitInputBlocksAudio))
                if (const auto error = eng.activateAudioInput(); error.isNotEmpty())
                {
                    logLine ("arm_track", args, false, error, false);
                    return errResult ("arm_track", error);
                }
        }
        eng.ensurePlaybackContext();
    }

    // getAllInputDevices() is still empty headless / without an open audio device, so
    // there are no instances to operate on. Degrade gracefully: ok result,
    // applied:false, never an error (mirrors cmdSetTransport skipping play/record when
    // !hasAudio()).
    bool applied = false;
    auto inputs = eng.edit().getAllInputDevices();

    // Find an instance already targeting this track at slot 0.
    te::InputDeviceInstance* target = nullptr;
    for (auto* inst : inputs)
        if (inst != nullptr && te::isOnTargetTrack (*inst, *track, 0))
        {
            target = inst;
            break;
        }

    // Arming a virgin track: assign an available input first, then enable
    // (RecordingDemo does setTarget + setRecordingEnabled together). Disarming a track
    // with no instance is a harmless no-op.
    //
    // CTL-001 — route MIDI to instrument tracks: an instrument track (one hosting a
    // synth) should receive live MIDI from a controller, not a wave input, so a played
    // note turns into audio. We therefore prefer a MIDI input instance when the track
    // has an instrument, and a wave input otherwise. setTarget + setRecordingEnabled
    // are identical calls for either device family. There is NO Tracktion "all MIDI
    // inputs auto-route to the armed track" behaviour — each input must be explicitly
    // targeted; we pick the FIRST matching input (multi-controller disambiguation is a
    // later enhancement). Wave-only tracks are unchanged from the recording wave.
    if (target == nullptr && armed)
    {
        const bool wantMidi = trackHasInstrument (*track);

        // RTG-001 — honor an explicitly-chosen input first (set_track_input stores
        // the WaveInputDevice deviceID on the track's state). Falls through to the
        // family-preference passes below when no choice is stored / not present.
        const auto chosenID = track->state.getProperty (ids::moshInputDevice, var()).toString();
        if (chosenID.isNotEmpty())
            for (auto* inst : inputs)
                if (inst != nullptr && inst->getInputDevice().getDeviceID() == chosenID)
                {
                    if (auto r = inst->setTarget (track->itemID, true, nullptr, 0))
                        target = inst;
                    // A failed setTarget on the chosen device falls through to the
                    // normal auto-assign rather than failing the arm outright.
                    break;
                }

        auto matchesPreferred = [wantMidi] (te::InputDeviceInstance* inst)
        {
            const auto type = inst->getInputDevice().getDeviceType();
            return wantMidi ? (type == te::InputDevice::physicalMidiDevice
                                   || type == te::InputDevice::virtualMidiDevice)
                            : (type == te::InputDevice::waveDevice);
        };

        // First pass: the preferred device family (MIDI for instrument tracks, wave
        // otherwise). Fallback pass: the other family, so arming still does something
        // sensible if e.g. only a wave input is present (or only MIDI, no synth yet).
        for (int pass = 0; pass < 2 && target == nullptr; ++pass)
            for (auto* inst : inputs)
            {
                if (inst == nullptr) continue;
                const bool preferred = matchesPreferred (inst);
                if (pass == 0 ? ! preferred : preferred)
                    continue;     // pass 0: preferred only; pass 1: the other family only
                if (! (inst->getInputDevice().getDeviceType() == te::InputDevice::waveDevice
                       || inst->getInputDevice().isMidi()))
                    continue;     // ignore track-wave/track-midi internal device types

                // setTarget returns tl::expected — check the error, never blind-deref.
                // Pass nullptr (no UndoManager): arming is a non-undoable preference, so
                // the target assignment stays off the Edit undo stack too (it still
                // persists in the input-device ValueTree and saves with the Edit).
                if (auto r = inst->setTarget (track->itemID, true, nullptr, 0))
                {
                    target = inst;
                    break;
                }
                else
                {
                    // Genuine assignment failure (a live device rejected the target):
                    // log exactly once and surface as an error — never a misleading ok.
                    logLine ("arm_track", args, false, r.error(), false);
                    return errResult ("arm_track", r.error());
                }
            }
    }

    if (target != nullptr)
    {
        // A monitor mode asked for while no input fed this track goes on first, so an arm
        // never opens a microphone the speaker guard had already asked to be silent.
        if (auto* audioTrack = dynamic_cast<te::AudioTrack*> (track))
            applyQueuedMonitorMode (*audioTrack, *target);
        target->setRecordingEnabled (track->itemID, armed);
        applied = true;
    }

    logLine ("arm_track", args, true, {}, false);
    emitSnapshotInvalidated();

    auto* data = new DynamicObject();
    data->setProperty ("trackId", track->itemID.toString());
    data->setProperty ("armed", armed);
    data->setProperty ("applied", applied);
    if (! applied)
        data->setProperty ("reason", "no input device");
    return okResult ("arm_track", var (data));
}

juce::var MoshOps::cmdStopRecording (const juce::var& args)
{
    // A Booth pass is a Booth pass however it ends. loop_record starts a capture the loop
    // owns (loopCurrent_), but the producer can end it from anywhere: the TopBar stop, Space,
    // Shift+Space, Transport > Play/Pause, an agent's set_transport stop/toggle/continue/
    // record/to_start, the phone. Every one of those reaches this function (cmdSetTransport's
    // finalize-before-transport-action branch calls it), and
    // before 2026-09-23 they all landed the take WITHOUT the loop's finalize: the clip sat on
    // Takes unstamped, loopCurrent_ stayed "in flight", lastId never moved and the older pass
    // stayed audible -- so the desktop Booth, which renders snapshot.loop (a pure read that
    // never adopts), listed "Nothing recorded yet" under an audible take. Only the Booth's own
    // Stop pad (loop_stop) went through loopFinalizeCapture. Now the choke point does.
    //
    // discardRecordings=true throws the capture away (see stopRecordingAndLand). A discarded
    // Booth pass goes through the loop's finalize too: nothing lands, and the pass it named
    // must not stay "in flight" after the capture is gone. A pass some OTHER stop already
    // ended (export, a loop toggle) is forgotten first: there is nothing left to finalize.
    const bool discard = (bool) args.getProperty ("discardRecordings", false);
    loopForgetStaleCapture();
    if (loopCurrent_.active)
    {
        const auto finalized = loopFinalizeCapture (args);
        emit ("loop", loopStateVar());   // the phone pad and the Booth both follow this
        emitSnapshotInvalidated();       // the stamp landed after the stop's own invalidation
        return finalized.stopResult;
    }
    return stopRecordingAndLand (args, discard);
}

// 2026-09-24 findings a/b — every place that must land an in-flight recording as a REAL
// stop before letting some OTHER transport change through: a loop toggle (cmdSetTransport,
// before `transport.looping = ...`) and every offline-render detach (export_audio,
// export_stems, export_clip_consolidated, the bounce/freeze's shared
// bounceRenderToWavImpl). Both used to call
// Tracktion's transport.stop() directly -- bypassing cmdStopRecording -- so the take landed
// unstamped, never a Part, same class of bug the review of PR #730 already fixed for the
// action-based stops. `true` means either a take actually landed, or there was nothing in
// flight to land (both are fine to proceed on); `false` fills outReason and the caller
// refuses its own command with it rather than silently landing the take unstamped.
bool MoshOps::finalizeInFlightRecordingOrFail (juce::String& outReason)
{
    const auto stopResult = cmdStopRecording (var (new DynamicObject()));
    const auto stopData = stopResult.getProperty ("data", var());
    const bool stopped = stopResult.isObject()
        && (bool) stopResult.getProperty ("ok", false)
        && stopData.isObject()
        && (bool) stopData.getProperty ("applied", false);
    if (stopped)
        return true;
    outReason = stopResult.getProperty ("error", var()).toString();
    if (outReason.isEmpty())
        outReason = stopData.getProperty ("reason", "could not land recording take").toString();
    return false;
}

juce::var MoshOps::stopRecordingAndLand (const juce::var& args, bool discard)
{
    // Wave B — record-to-take landing (TRA-002 wave, MID-001 MIDI, ARE-003 latency).
    //
    // Stopping a recording is a RECORDING-LIFECYCLE action, NOT an undoable session
    // edit: Tracktion lands the take's clip(s) on the armed track(s) via its own async
    // clip-add path (the recording context's stopRecording produces a Clip::Array), and
    // the user undoes the *take* via remove_clip if they reject it. So this is a
    // non-undoable transport op (no beginNewTransaction; logged undoable:false) — the
    // same posture as set_transport / arm_track.
    //
    // discardRecordings=false KEEPS the takes (the canonical RecordingDemo stop overload
    // transport.stop(discardRecordings, clearDevices)); discardRecordings=true throws the
    // captured audio/MIDI away and lands nothing. clearDevices stays false so the
    // playback graph survives for the next take.

    auto& transport = eng.edit().getTransport();

    // Graceful degradation (mirrors cmdArmTrack / the cmdSetTransport record guard):
    // headless / no audio device → no playback context → no armed inputs → nothing can
    // have been captured. NEVER an error: ok result, applied:false, clips:[], reason.
    auto reportNoOp = [&] (const char* reason) -> juce::var
    {
        logLine ("stop_recording", args, true, {}, false);   // recording op is NOT undoable
        emit ("transport", transportToVar());
        emitSnapshotInvalidated();
        auto* data = new DynamicObject();
        data->setProperty ("applied", false);
        data->setProperty ("discarded", discard);
        data->setProperty ("clips", Array<var>());
        data->setProperty ("reason", reason);
        return okResult ("stop_recording", var (data));
    };

    if (! eng.hasAudio())
        return reportNoOp ("no audio device");

    auto* context = transport.getCurrentPlaybackContext();
    if (context == nullptr)
        return reportNoOp ("no playback context");

    if (! transport.isRecording())
        return reportNoOp ("not recording");

    // Bind the input array to a local before iterating (no dangling temporary).
    juce::Array<te::AudioTrack*> armedTracks;
    {
        auto inputs = eng.edit().getAllInputDevices();
        auto allTracks = te::getAudioTracks (eng.edit());
        for (auto* inst : inputs)
            if (inst != nullptr)
                for (auto* t : allTracks)
                    if (t != nullptr
                        && te::isOnTargetTrack (*inst, *t, 0)
                        && inst->isRecordingEnabled (t->itemID)
                        && ! armedTracks.contains (t))
                        armedTracks.add (t);
    }

    juce::HashMap<juce::String, int> beforeIds;
    juce::HashMap<juce::String, juce::String> beforeCaptureStates;
    for (auto* t : armedTracks)
        for (auto* c : t->getClips())
            if (c != nullptr)
            {
                const auto id = c->itemID.toString();
                beforeIds.set (id, 1);
                beforeCaptureStates.set (id, captureStateForClip (*c));
            }

    // The punch-in (where the producer pressed Record, AFTER any count-in) and whether a
    // count-in was in force — read BEFORE stop, which is what recording::shouldTrimLanded
    // ClipToPunchIn needs below. getTimeWhenStarted() is TransportControl's startTime,
    // i.e. the punch-in, not the pre-roll start it actually rolled from.
    const auto punchIn = transport.getTimeWhenStarted();
    const bool countInActive = eng.edit().getNumCountInBeats() > 0;

    // What the landing will work from, for landTakeAsRecorded below. Read BEFORE stop too.
    TakeLandingContext takeLanding;
    takeLanding.looping  = transport.looping;
    takeLanding.punching = eng.edit().recordingPunchInOut;
    takeLanding.loopEnd  = transport.getLoopRange().getEnd();

    // Stop, KEEPING takes (unless asked to discard). clearDevices=false preserves the
    // graph. Take landing is SYNCHRONOUS inside transport.stop() (performStop() ->
    // playbackContext->stopRecording() -> applyRecording()), so the take clips exist in
    // track.getClips() right after this returns.
    transport.stop (discard, false);

    // 2026-09-24 finding c — any set_input_monitor DEFERRED while this recording was in
    // flight applies now that nothing is rolling. setMonitorMode still costs its own
    // restartAllTransports()/graph rebuild here, but stopIfRecording() inside it is now a
    // no-op (nothing is recording), so it can never land a take a second time. This is the
    // one place that knows a recording just actually ended, so every path that ends one --
    // the Stop pad, TopBar, Space, loop_stop, a loop toggle and export/stems/bounce's own
    // finalize (finalizeInFlightRecordingOrFail, all of which funnel through here) -- picks
    // it up, whichever one is holding the pending change.
    if (pendingMonitorModes_.size() > 0)
    {
        for (auto* inst : eng.edit().getAllInputDevices())
            if (inst != nullptr)
            {
                auto& device = inst->getInputDevice();
                if (pendingMonitorModes_.contains (device.getDeviceID()))
                    device.setMonitorMode ((te::InputDevice::MonitorMode) (int) pendingMonitorModes_[device.getDeviceID()]);
            }
        pendingMonitorModes_.clear();
    }

    // Skill Foundry Slice B, Task 1 — stable take identity (state/TakeIdentity.h). A
    // landed take is a BRAND NEW TAKES child with no id yet; stamp it here, before the
    // clip is ever reported back (clipToVar below), so `landed`/list_takes/controllerToVar
    // agree on a stable id from the very first snapshot that shows the take. Non-undoable
    // (null UndoManager) — matches this whole command's own non-undoable posture.
    mosh::takeidentity::backfill (eng.edit().state);

    // ARE-003: the landed clip's start is auto-adjusted by record latency inside
    // Tracktion; we just read it back via clipToVar (no app-side alignment).
    Array<var> landed;
    int landedTrackCount = 0;
    if (! discard)
        for (auto* t : armedTracks)
        {
            bool trackLanded = false;
            for (auto* c : t->getClips())
                if (c != nullptr)
                {
                    const auto id = c->itemID.toString();
                    if (recording::didLandClip (beforeIds.contains (id),
                                                beforeCaptureStates[id],
                                                captureStateForClip (*c)))
                    {
                        // A new take is the recording, whatever its file is called. First, so
                        // the punch-in trim below works on a plain clip.
                        if (auto* take = dynamic_cast<te::WaveAudioClip*> (c);
                            take != nullptr && ! beforeIds.contains (id))
                            landTakeAsRecorded (*take, takeLanding);
                        // CAP-001 — measure the landed take ONCE (peak of its source file) so
                        // the UI can flag a take that captured nothing (a muted interface, the
                        // wrong input) before the producer sings four more over it. Message
                        // thread, bounded read; stored non-undoably like the take id above.
                        // Absent on anything not landed here (imports stay honestly unmeasured).
                        measureLandedClipPeak (*c);
                        // V3-vocal: the count-in pre-roll is not part of the take (see
                        // RecordingLanding.h). Front-trim through the clip's own state so the
                        // trim rides the same undo step Tracktion's landing used.
                        if (recording::shouldTrimLandedClipToPunchIn (countInActive,
                                                                       c->getPosition().getStart().inSeconds(),
                                                                       punchIn.inSeconds()))
                            c->setStart (punchIn, /*preserveSync=*/ true, /*keepLength=*/ false);
                        landed.add (clipToVar (*c));
                        trackLanded = true;
                    }
                }
            if (trackLanded)
                ++landedTrackCount;
        }

    const bool applied = recording::captureApplied (armedTracks.size(),
                                                    landedTrackCount, discard);

    logLine ("stop_recording", args, true, {}, false);   // recording op is NOT undoable
    emit ("transport", transportToVar());
    emitSnapshotInvalidated();

    auto* data = new DynamicObject();
    data->setProperty ("applied", applied);
    data->setProperty ("discarded", discard);
    data->setProperty ("clips", landed);
    if (! applied)
        data->setProperty ("reason", landed.isEmpty()
            ? "no take captured (no live input)"
            : "one or more armed tracks did not capture a take");
    return okResult ("stop_recording", var (data));
}

// CAP-001 — see cmdStopRecording. Reads at most 10 minutes of the take in 64k-frame
// blocks; a longer take reports the peak of its first 10 minutes (a silent take is silent
// from the start). Never throws, never fails the landing: an unreadable file simply stays
// unmeasured.
void MoshOps::measureLandedClipPeak (te::Clip& c)
{
    auto* w = dynamic_cast<te::WaveAudioClip*> (&c);
    if (w == nullptr) return;
    const auto file = w->getOriginalFile();
    if (! file.existsAsFile()) return;
    juce::AudioFormatManager afm; afm.registerBasicFormats();
    std::unique_ptr<juce::AudioFormatReader> reader (afm.createReaderFor (file));
    if (reader == nullptr || reader->lengthInSamples <= 0 || reader->numChannels == 0) return;
    const juce::int64 maxFrames = (juce::int64) (reader->sampleRate * 600.0);
    const juce::int64 total = juce::jmin (reader->lengthInSamples, maxFrames);
    constexpr int block = 65536;
    juce::AudioBuffer<float> buf ((int) reader->numChannels, block);
    float peak = 0.0f;
    for (juce::int64 pos = 0; pos < total; pos += block)
    {
        const int n = (int) juce::jmin ((juce::int64) block, total - pos);
        if (! reader->read (&buf, 0, n, pos, true, true)) break;
        for (int ch = 0; ch < buf.getNumChannels(); ++ch)
            peak = juce::jmax (peak, buf.getMagnitude (ch, 0, n));
    }
    c.state.setProperty (ids::moshPeakLevel, (double) peak, nullptr);   // non-undoable metadata
}

te::AudioTrack* MoshOps::loopPairPartner (te::AudioTrack& track)
{
    auto* lead = loopLeadTrack();
    auto* takes = loopTakesTrack();
    if (lead == nullptr || takes == nullptr || lead == takes)
        return nullptr;
    return &track == lead ? takes : &track == takes ? lead : nullptr;
}

std::optional<int> MoshOps::queuedMonitorModeFor (te::AudioTrack& track)
{
    if (queuedMonitorModes_.size() == 0)
        return {};
    const auto id = track.itemID.toString();
    if (queuedMonitorModes_.contains (id))
        return queuedMonitorModes_[id];
    if (auto* partner = loopPairPartner (track))
        if (const auto partnerId = partner->itemID.toString(); queuedMonitorModes_.contains (partnerId))
            return queuedMonitorModes_[partnerId];
    return {};
}

void MoshOps::applyQueuedMonitorMode (te::AudioTrack& track, te::InputDeviceInstance& instance)
{
    const auto queued = queuedMonitorModeFor (track);
    if (! queued.has_value())
        return;
    queuedMonitorModes_.remove (track.itemID.toString());
    if (auto* partner = loopPairPartner (track))
        queuedMonitorModes_.remove (partner->itemID.toString());

    auto& device = instance.getInputDevice();
    if (device.isMidi())
        return;
    const auto mode = (te::InputDevice::MonitorMode) *queued;
    if (recording::shouldDeferMonitorChange (eng.edit().getTransport().isRecording(),
                                             device.getMonitorMode() != mode))
    {
        pendingMonitorModes_.set (device.getDeviceID(), (int) mode);
        return;
    }
    pendingMonitorModes_.remove (device.getDeviceID());
    if (device.getMonitorMode() != mode)
        device.setMonitorMode (mode);
}

bool MoshOps::flushQueuedMonitorModes()
{
    if (queuedMonitorModes_.size() == 0)
        return false;
    juce::StringArray trackIds;
    for (juce::HashMap<juce::String, int>::Iterator it (queuedMonitorModes_); it.next();)
        trackIds.add (it.getKey());

    bool any = false;
    for (auto& trackId : trackIds)
    {
        auto* track = dynamic_cast<te::AudioTrack*> (findTrack (trackId));
        if (track == nullptr)
        {
            queuedMonitorModes_.remove (trackId);   // the track is gone
            continue;
        }
        te::InputDeviceInstance* fedBy = nullptr;
        for (auto* lane : { track, loopPairPartner (*track) })
            if (lane != nullptr && fedBy == nullptr)
                for (auto* inst : eng.edit().getAllInputDevices())
                    if (inst != nullptr && ! inst->getInputDevice().isMidi() && te::isOnTargetTrack (*inst, *lane, 0))
                    {
                        fedBy = inst;
                        break;
                    }
        if (fedBy != nullptr)
        {
            applyQueuedMonitorMode (*track, *fedBy);
            any = true;
        }
    }
    return any;
}

juce::String MoshOps::peerLockRefusal (te::Track* track)
{
    if (track == nullptr || ! lockManager_.isActive() || applyingRemote_)
        return {};
    const auto key = logicalid::track (track->state);
    if (key.isEmpty())
        return {};
    const auto decision = lockManager_.decide (LockManager::Scope::Track, key);
    return decision.allow ? juce::String() : "blocked: " + decision.reason;
}

juce::var MoshOps::cmdSetInputMonitor (const juce::var& args)
{
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("set_input_monitor", "no track");

    // Accept either { mode: "off"|"automatic"|"on" } or legacy { monitor: bool }.
    juce::String modeStr;
    if (args.hasProperty ("mode"))
        modeStr = args.getProperty ("mode", var()).toString();
    else if (args.hasProperty ("monitor"))
        modeStr = ((bool) args.getProperty ("monitor", false)) ? "on" : "off";
    else
        modeStr = "automatic";

    te::InputDevice::MonitorMode mode;
    if (modeStr == "off")            mode = te::InputDevice::MonitorMode::off;
    else if (modeStr == "automatic") mode = te::InputDevice::MonitorMode::automatic;
    else if (modeStr == "on")        mode = te::InputDevice::MonitorMode::on;
    else return errResult ("set_input_monitor", "bad mode: " + modeStr);

    // Input monitoring is a device preference, NOT an undoable Edit change: setMonitorMode
    // writes the field + saveProps() (global engine props, not the Edit value tree), so a
    // transaction would be empty. Treat it like set_metronome.

    // Monitor mode is a property of the shared InputDevice (the *device*, not the
    // instance) — two tracks fed by the same physical input share one monitor mode.
    // Headless getAllInputDevices() is empty → no-op, applied:false (never an error).
    //
    // On the vocal loop's Lead / Takes pair the microphone sits on whichever lane records
    // (the loop's claim moves it), so a request aimed at the lane that has just lost it is
    // a request for the same microphone: it is applied through the partner.
    bool applied = false;
    bool deferred = false;
    bool queued = false;
    auto instanceOn = [this] (te::AudioTrack* lane) -> te::InputDeviceInstance*
    {
        if (lane != nullptr)
            for (auto* inst : eng.edit().getAllInputDevices())
                if (inst != nullptr && te::isOnTargetTrack (*inst, *lane, 0))
                    return inst;
        return nullptr;
    };
    auto* audioTrack = dynamic_cast<te::AudioTrack*> (track);
    auto* carrier = instanceOn (audioTrack);
    if (carrier == nullptr && audioTrack != nullptr)
        if (auto* partner = loopPairPartner (*audioTrack))
            if (auto* onPartner = instanceOn (partner); onPartner != nullptr && ! onPartner->getInputDevice().isMidi())
                carrier = onPartner;
    if (audioTrack != nullptr)
    {
        // The latest request wins over anything queued for this track (or its pair).
        queuedMonitorModes_.remove (audioTrack->itemID.toString());
        if (auto* partner = loopPairPartner (*audioTrack))
            queuedMonitorModes_.remove (partner->itemID.toString());
        // No input feeds the track at all: keep the request for when one does.
        if (carrier == nullptr)
        {
            queuedMonitorModes_.set (audioTrack->itemID.toString(), (int) mode);
            queued = true;
        }
    }
    for (auto* inst : { carrier })
        if (inst != nullptr)
        {
            auto& device = inst->getInputDevice();
            // setMonitorMode calls Tracktion's restartAllTransports() the instant the mode
            // actually changes, and THAT calls stopIfRecording() -- landing whatever is
            // recording through its own raw transport.stop(), not cmdStopRecording, cutting
            // a Booth pass short the moment a producer flips "Hear myself" mid-take
            // (2026-09-24 finding c: BoothView.toggleHearMyself). Unlike a loop toggle or an
            // offline-render detach, this is not itself an action meant to end the take, so
            // DEFER instead of finalizing: remember it, apply it once the take actually ends
            // (stopRecordingAndLand), so recording survives the toggle.
            if (recording::shouldDeferMonitorChange (eng.edit().getTransport().isRecording(),
                                                     device.getMonitorMode() != mode))
            {
                pendingMonitorModes_.set (device.getDeviceID(), (int) mode);
                deferred = true;
            }
            else
            {
                // The latest request wins: drop any change deferred earlier for this device
                // (review of PR #739). Without this, a Booth "Hear myself" click deferred
                // mid-take (pending On) followed by an Inspector/agent request for the mode the
                // device already has (Off: applied at once, applied:true) still turned
                // monitoring On when the take ended -- the stale deferred mode overrode the
                // newer, applied one. Also covers a pending entry left behind by a stop that
                // bypassed stopRecordingAndLand, when the next request arrives idle.
                pendingMonitorModes_.remove (device.getDeviceID());
                device.setMonitorMode (mode);
                applied = true;
            }
            break;
        }

    logLine ("set_input_monitor", args, true, {}, false);
    emitSnapshotInvalidated();

    auto* data = new DynamicObject();
    data->setProperty ("trackId", track->itemID.toString());
    data->setProperty ("mode", modeStr);
    data->setProperty ("applied", applied);
    // `applied` is the honest answer to "did the change land": deferred is not applied, so
    // BoothView's toggleHearMyself reads applied:false here exactly as it already does for
    // "no input device" -- it must not read as a change that took effect but silently did
    // nothing. `deferred` lets a caller (and the vitest/smoke below) tell the two apart.
    if (deferred) data->setProperty ("deferred", true);
    // Not applied, not lost: it is what the track's input gets when one lands on it, and
    // what the snapshot shows as the track's monitor mode until then.
    if (queued) data->setProperty ("queued", true);
    if (! applied)
        data->setProperty ("reason", deferred
            ? "recording in progress - will apply when the take ends"
            : "no input device");
    return okResult ("set_input_monitor", var (data));
}

// ── take lanes (audio) — expose Tracktion's native take tree ──────────────────
juce::var MoshOps::cmdListTakes (const juce::var& args)
{
    auto* w = dynamic_cast<te::WaveAudioClip*> (findClip (args.getProperty ("clipId", var()).toString()));
    if (w == nullptr) return errResult ("list_takes", "no wave clip");
    auto descs = w->getTakeDescriptions();
    const int current = effectiveCurrentTakeIndex (*w);
    // Per-take waveform peaks (take-lanes wave) — ADDITIVE. TE's own recording lands
    // BOTH take kinds (WaveInputDevice.cpp:929 project-item ids, :934 direct file
    // refs), so resolution must cover both: each take child's source goes through
    // SourceFileReference (the same class the clip's own source uses — it resolves
    // direct paths AND project items), then buckets through the SAME bucketedPeaks
    // the main-lane renderer consumes, so a take's ink matches the main waveform's
    // math. `peaks` is absent when the take's file is missing or unreadable — the
    // UI falls back to the labeled bar, honestly. The child walk mirrors getTakes()/
    // getTakeDescriptions() (only children carrying IDs::source count), so entry i
    // describes take i exactly as before. (getTakesTree() is private on
    // WaveAudioClip; its one-line body is exactly this getChildWithName on the
    // clip's public state.)
    const int takeBuckets = juce::jlimit (16, 800, (int) args.getProperty ("takeBuckets", 200));
    juce::Array<juce::var> takes;
    int i = 0;
    for (auto takeChild : w->state.getChildWithName (te::IDs::TAKES))
    {
        if (! takeChild.hasProperty (te::IDs::source)) continue;
        auto* t = new juce::DynamicObject();
        t->setProperty ("index", i);
        // Skill Foundry Slice B, Task 1 — stable id (state/TakeIdentity.h). Empty only for
        // a take that predates the identity backfill and has not yet been re-adopted.
        t->setProperty ("id", mosh::takeidentity::idFor (takeChild));
        t->setProperty ("description", descs[i]);
        t->setProperty ("isCurrent", i == current);
        te::SourceFileReference sfr (eng.edit(), takeChild, te::IDs::source);
        const auto f = sfr.getFile();
        if (f.existsAsFile())
        {
            juce::AudioFormatManager fm;
            fm.registerBasicFormats();
            std::unique_ptr<juce::AudioFormatReader> reader (fm.createReaderFor (f));
            if (reader != nullptr)
                t->setProperty ("peaks", var (bucketedPeaks (*reader, takeBuckets)));
        }
        takes.add (juce::var (t));
        ++i;
    }
    auto* o = new juce::DynamicObject();
    o->setProperty ("clipId", w->itemID.toString());
    o->setProperty ("numTakes", w->getNumTakes (false));
    o->setProperty ("currentTakeIndex", current);
    o->setProperty ("takes", takes);
    return okResult ("list_takes", juce::var (o));   // read-only: no transaction / log
}

juce::var MoshOps::cmdSetCurrentTake (const juce::var& args)
{
    auto* w = dynamic_cast<te::WaveAudioClip*> (findClip (args.getProperty ("clipId", var()).toString()));
    if (w == nullptr) return errResult ("set_current_take", "no wave clip");
    const int n = w->getNumTakes (false);
    if (n <= 0) return errResult ("set_current_take", "no takes");
    const int idx = juce::jlimit (0, n - 1, (int) args.getProperty ("takeIndex", 0));

    // DATA-LOSS GUARD — direct-file takes. TE's setCurrentTake resolves the take's
    // source as a PROJECT ITEM; a take whose source is a direct file ref (TE's own
    // loop-overdub lands exactly those, tracktion_WaveInputDevice.cpp:934) resolves
    // to nothing, and TE's fallback is takesTree.removeChild() — the "switch"
    // silently DELETES the take (a real session went 2 takes → 0 across a save).
    // The same happens for project-item takes whenever the edit has no Project at
    // all. So the switch happens at THIS seam for any take whose source does not
    // resolve to a live project item: copy the take child's source string onto the
    // clip's own source property. The clip's SourceFileReference reads that same
    // property, so the take PLAYS — and the take tree is never touched, so no take
    // can be destroyed. (TE's getCurrentTake() can't identify a direct-file
    // current — a path never parses to a project-item id — so every public take
    // projection uses effectiveCurrentTakeIndex's raw source-string fallback.)
    // Takes that DO resolve keep TE's own path.
    const auto takeChild = takeChildAt (*w, idx);
    if (! takeChild.isValid()) return errResult ("set_current_take", "no take at index");

    beginTxn ("set_current_take");
    if (const auto error = switchTakePreservingDirectFile (*w, idx, eng, undoManager()); error.isNotEmpty())
    {
        undoManager().undoCurrentTransactionOnly();
        return errResult ("set_current_take", error);
    }
    logLine ("set_current_take", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("set_current_take");
}

juce::var MoshOps::cmdPromoteTakeRegion (const juce::var& args)
{
    auto* source = dynamic_cast<te::WaveAudioClip*> (
        findClip (args.getProperty ("clipId", var()).toString()));
    if (source == nullptr) return errResult ("promote_take_region", "no wave clip");
    auto* clipTrack = dynamic_cast<te::ClipTrack*> (source->getTrack());
    if (clipTrack == nullptr) return errResult ("promote_take_region", "clip has no editable track");
    const int takeCount = source->getNumTakes (false);
    if (takeCount <= 0) return errResult ("promote_take_region", "clip has no takes");

    if (! args.hasProperty ("takeIndex") || ! args.hasProperty ("start") || ! args.hasProperty ("end"))
        return errResult ("promote_take_region", "takeIndex, start, and end are required");
    const auto isNumeric = [] (const var& value)
    {
        return value.isInt() || value.isInt64() || value.isDouble();
    };
    const auto takeVar = args.getProperty ("takeIndex", var());
    if (! isNumeric (takeVar))
        return errResult ("promote_take_region", "take index out of range");
    const double takeNumber = (double) takeVar;
    if (! std::isfinite (takeNumber) || std::floor (takeNumber) != takeNumber
        || takeNumber < 0.0 || takeNumber >= (double) takeCount)
        return errResult ("promote_take_region", "take index out of range");
    const int takeIndex = (int) takeNumber;
    const auto startVar = args.getProperty ("start", var());
    const auto endVar = args.getProperty ("end", var());
    if (! isNumeric (startVar) || ! isNumeric (endVar))
        return errResult ("promote_take_region", "start and end must be finite timeline seconds");
    const double requestedStart = (double) startVar;
    const double requestedEnd = (double) endVar;
    if (! std::isfinite (requestedStart) || ! std::isfinite (requestedEnd))
        return errResult ("promote_take_region", "start and end must be finite timeline seconds");

    const double clipStart = source->getPosition().getStart().inSeconds();
    const double clipEnd = source->getPosition().getEnd().inSeconds();
    constexpr double kRangeEps = 1.0e-6;
    constexpr double kSplitMargin = 1.001e-3; // Tracktion splitClip reduces each edge by 1 ms.
    if (requestedStart < clipStart - kRangeEps || requestedEnd > clipEnd + kRangeEps
        || requestedEnd <= requestedStart + kRangeEps)
        return errResult ("promote_take_region",
            "range must be inside the visible clip with start before end");
    const double rangeStart = requestedStart <= clipStart + kSplitMargin ? clipStart : requestedStart;
    const double rangeEnd = requestedEnd >= clipEnd - kSplitMargin ? clipEnd : requestedEnd;
    if (rangeEnd <= rangeStart + kSplitMargin)
        return errResult ("promote_take_region", "range must be longer than 1 ms");
    if (! takeChildAt (*source, takeIndex).isValid())
        return errResult ("promote_take_region", "no take at index");

    beginTxn ("promote_take_region");
    te::WaveAudioClip* middle = source;
    te::WaveAudioClip* tail = nullptr;
    if (rangeStart > clipStart + kRangeEps)
    {
        middle = dynamic_cast<te::WaveAudioClip*> (
            clipTrack->splitClip (*middle, tracktion::TimePosition::fromSeconds (rangeStart)));
        if (middle == nullptr)
        {
            undoManager().undoCurrentTransactionOnly();
            return errResult ("promote_take_region", "could not split at range start");
        }
    }
    if (rangeEnd < clipEnd - kRangeEps)
    {
        tail = dynamic_cast<te::WaveAudioClip*> (
            clipTrack->splitClip (*middle, tracktion::TimePosition::fromSeconds (rangeEnd)));
        if (tail == nullptr)
        {
            undoManager().undoCurrentTransactionOnly();
            return errResult ("promote_take_region", "could not split at range end");
        }
    }
    if (const auto error = switchTakePreservingDirectFile (*middle, takeIndex, eng, undoManager());
        error.isNotEmpty())
    {
        undoManager().undoCurrentTransactionOnly();
        return errResult ("promote_take_region", error);
    }

    auto* data = new DynamicObject();
    data->setProperty ("clipId", middle->itemID.toString());
    if (tail != nullptr) data->setProperty ("newClipId", tail->itemID.toString());
    data->setProperty ("takeIndex", takeIndex);
    data->setProperty ("start", rangeStart);
    data->setProperty ("end", rangeEnd);
    data->setProperty ("applied", true);
    logLine ("promote_take_region", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("promote_take_region", var (data));
}

juce::var MoshOps::cmdKeepTake (const juce::var& args)
{
    auto* w = dynamic_cast<te::WaveAudioClip*> (findClip (args.getProperty ("clipId", var()).toString()));
    if (w == nullptr) return errResult ("keep_take", "no wave clip");
    if (! w->hasAnyTakes()) return errResult ("keep_take", "no takes to keep");

    // Skill Foundry Slice B, Task 1 — an OPTIONAL, stable-id target for Keep, additive to
    // the legacy `{clipId}`-only call (which keeps whichever take is already current —
    // unchanged below). Resolve the id to a take INDEX before opening any transaction, so
    // a malformed or unknown id is refused with ZERO mutation (the same "validate every
    // guard before beginTxn" discipline every other MoshOps command follows) — never a
    // half-open, never-committed transaction, and never an empty undo entry.
    int targetIndex = -1;
    if (args.hasProperty ("takeId"))
    {
        const auto takeId = args.getProperty ("takeId", var()).toString();
        if (! mosh::takeidentity::isValid (takeId))
            return errResult ("keep_take", "malformed takeId");

        int matches = 0;
        int i = 0;
        for (auto takeChild : w->state.getChildWithName (te::IDs::TAKES))
        {
            if (! takeChild.hasProperty (te::IDs::source)) continue;
            if (mosh::takeidentity::idFor (takeChild) == takeId)
            {
                targetIndex = i;
                ++matches;
            }
            ++i;
        }
        if (matches == 0) return errResult ("keep_take", "no take with that id");
        // Two take children sharing one id should never happen (ids are unique on write —
        // TakeIdentity.h) but a corrupted/hand-edited project could still carry one; refuse
        // rather than guess which take the caller meant.
        if (matches > 1) return errResult ("keep_take", "duplicate takeId in take set");
    }

    beginTxn ("keep_take");
    if (targetIndex >= 0)
    {
        // Same data-loss-safe switch cmdSetCurrentTake/cmdPromoteTakeRegion use: a
        // direct-file take (loop-overdub recordings) does not resolve as a project item,
        // so plain WaveAudioClip::setCurrentTake would silently DELETE it.
        if (const auto error = switchTakePreservingDirectFile (*w, targetIndex, eng, undoManager()); error.isNotEmpty())
        {
            undoManager().undoCurrentTransactionOnly();
            return errResult ("keep_take", error);
        }
    }
    // With no target id, this keeps whichever take is ALREADY current — the exact legacy
    // `{clipId}`-only behavior, unchanged.
    w->deleteAllUnusedTakes (false);   // keep the current take; preserve source files → undo-safe
    // deleteAllUnusedTakes above only prunes through Tracktion's own ProjectItemID/Project
    // machinery, which Mosh never registers (see pruneOtherTakes' own comment) — so it is
    // a confirmed no-op here, not a redundant safety net. pruneOtherTakes is the REAL
    // deletion, keeping exactly whichever take is now current (the just-switched target,
    // or — with no target id — whichever was already current) in the SAME transaction.
    const int keepIndex = targetIndex >= 0 ? targetIndex : effectiveCurrentTakeIndex (*w);
    if (keepIndex >= 0)
        pruneOtherTakes (*w, keepIndex, undoManager());
    logLine ("keep_take", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("keep_take");
}

juce::var MoshOps::cmdMarkTake (const juce::var& args)
{
    logLine ("mark_take", args, true, {}, false);
    emit ("controller_event", args);
    return okResult ("mark_take");
}

} // namespace mosh
