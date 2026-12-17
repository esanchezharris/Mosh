// RFC 001 (A-PR3) — MoshOps partial-class split: the plugin-domain command
// bodies (list/load/remove/reorder/param/bypass + the master-bus plugin lane,
// built-in palette + Mosh FX, DRM-001 drum-kit loading/sample assignment +
// set_track_type, plugin scan + blocklist, Wave-7 parameter automation, and
// the native editor pop-outs), moved VERBATIM from MoshOps.cpp. Same class,
// same member functions — only the translation unit changed. The dispatch
// if-chain and all transaction/log/result/emit plumbing stay in MoshOps.cpp
// (one mutation path, by construction). Cross-TU helpers (BuiltinSpec/
// kBuiltins/findBuiltin, addExternalPluginMetadata — also used by the
// snapshot serializers that stay behind) live in MoshOpsInternal.h; the two
// helpers whose ONLY consumers moved here (SetPluginParamValueAction,
// DrumPad/kDefaultKit) moved into this TU's anonymous namespace, verbatim.

#include "MoshOps.h"
#include "MoshOpsInternal.h"
#include "AutomationMode.h"
#include "AutomationCurveWrite.h"
#include "PluginScanPlan.h"
#include "TrackPresetEngine.h"
#include "PluginState.h"
#include "plugins/hosting/SidechainBuses.h"
#include "plugins/moshfx/MoshDelayLinePlugins.h"
#include "plugins/moshfx/MoshFxPlugins.h"
#include "ScanProgress.h"
#include "state/Ids.h"
#include "files/ImportCopy.h"
#include "audio/ScalePreview.h"
#include "audio/AudioStallWatchdog.h"
#include <cmath>
#include <limits>

// The delay/chorus lines are sized for set_plugin_state's ceilings (see
// MoshDelayLinePlugins.h); raising a ceiling in PluginState.h without them would put the
// reallocation back on the audio thread.
static_assert ((int) mosh::pluginstate::maxOf ("delay", "lengthMs") == mosh::MoshDelayPlugin::kMaxLengthMs,
               "MoshDelayPlugin pre-sizes for the lengthMs ceiling");
static_assert ((int) (mosh::pluginstate::maxOf ("chorus", "depthMs") * 1000.0)
                   == (int) (mosh::MoshChorusPlugin::kMaxDepthMs * 1000.0f),
               "MoshChorusPlugin pre-sizes for the depthMs ceiling");
// The low/high-pass slope grid IS the filter's: MoshLowPassPlugin's cascade has
// kMaxSections sections, enough for the steepest slope the command can set, and its
// order is slope / 6, so the grid must start at 6 and step by 6.
static_assert ((int) mosh::pluginstate::maxOf ("lowpass", "slope") == mosh::MoshLowPassPlugin::kMaxSlopeDbPerOct
                   && (int) mosh::pluginstate::maxOf ("highpass", "slope") == mosh::MoshLowPassPlugin::kMaxSlopeDbPerOct,
               "set_plugin_state's slope ceiling is the cascade's");
static_assert (mosh::moshfx::filterdesign::numSections ((int) mosh::pluginstate::maxOf ("lowpass", "slope")
                                                         / mosh::moshfx::filterdesign::kSlopeStep)
                   <= mosh::moshfx::filterdesign::kMaxSections,
               "the steepest slope fits MoshLowPassPlugin's sections");
static_assert ((int) mosh::pluginstate::minOf ("lowpass", "slope") == mosh::moshfx::filterdesign::kMinSlope
                   && mosh::pluginstate::stepOf ("lowpass", "slope") == mosh::moshfx::filterdesign::kSlopeStep
                   && (int) mosh::pluginstate::minOf ("highpass", "slope") == mosh::moshfx::filterdesign::kMinSlope
                   && mosh::pluginstate::stepOf ("highpass", "slope") == mosh::moshfx::filterdesign::kSlopeStep,
               "set_plugin_state snaps the slope onto the filter's own 6 dB/oct grid");

namespace mosh
{
using namespace juce;

namespace
{
    // Native editor mirrors listen to the same Tracktion parameters that the ordinary
    // set_plugin_param undo action replays. Suppress the listener only while that action
    // applies/undoes/redoes, otherwise Undo would be mistaken for a fresh editor gesture.
    thread_local int pluginParamReplayDepth = 0;
    struct ScopedPluginParamReplay
    {
        ScopedPluginParamReplay()  { ++pluginParamReplayDepth; }
        ~ScopedPluginParamReplay() { --pluginParamReplayDepth; }
    };

    // G10 — generalizes SetFaderValueAction (above) to ANY te::AutomatableParameter,
    // not just a VolumeAndPanPlugin's vol/pan pair. cmdSetPluginParam previously called
    // param->setParameter() directly, which is the SAME undo-broken path SetFaderValueAction
    // was built to fix: setParameter() -> setParameterValue(value, false, useUndoManager=true)
    // sets the ATOMIC currentValue member unconditionally, then separately writes the backing
    // ValueTree property through a real UndoManager (attachedValue->setValue). On undo, that
    // ValueTree-backed write correctly reverts the persisted property, but
    // AutomatableParameter::valueTreePropertyChanged deliberately does NOT resync currentValue
    // from it (the engine's own comment: "we shouldn't call attachedValue->updateParameterFromValue
    // here as this will set the base value of the parameter") — so getCurrentValue() /
    // getCurrentNormalisedValue() (what the snapshot's params[].value reads) stays STALE at the
    // pre-undo value. Replaying via setParameterWithoutUndo on both perform() and undo() (same as
    // SetFaderValueAction) keeps the atomic mirror and the persisted property in lockstep both
    // ways, with THIS action — not JUCE's built-in property-undo — owning the transaction.
    //
    // ADVERSARIAL-REVIEW FIX (use-after-free, blocking) — an earlier version of this action
    // held a raw `te::AutomatableParameter&` captured at construction, mirroring
    // SetFaderValueAction above. Unlike SetFaderValueAction's target (the track's own
    // VolumeAndPanPlugin, which nothing can ever remove), THIS action's target is any plugin
    // in track->pluginList — remove_plugin-reachable. Repro: set_plugin_param (pushes this
    // action, holding a live param reference) -> remove_plugin (plugin->deleteFromParent()
    // detaches it from the track; te::PluginCache's 1s timer purges the underlying C++
    // Plugin/AutomatableParameter once the cache is its last owner, refcount==1) -> undo
    // (Tracktion's built-in undo restores the removed ValueTree node, which carries the SAME
    // te::EditItemID; PluginList::valueTreeChildAdded -> getOrCreatePluginFor(v) instantiates
    // a NEW Plugin object at a NEW address for it) -> undo again: JUCE invokes THIS action's
    // now-stale undo(), dereferencing the freed original AutomatableParameter&. An ordinary
    // "tweak a knob, delete the plugin, undo twice" workflow.
    //
    // Fixed by never holding the reference across a perform()/undo() boundary. Instead this
    // stores STABLE identifiers — the owning plugin's te::EditItemID (via
    // AutomatableParameter::getOwnerID(), which survives remove+undo re-creation exactly
    // because the restored ValueTree node keeps its id) plus the parameter's index within
    // that plugin (the same (trackId,pluginIndex,paramIndex) addressing findParam() already
    // uses for the automation-curve commands below) — and RE-RESOLVES the live
    // AutomatableParameter* via the Edit's PluginCache on every perform()/undo() call. If the
    // plugin can't be resolved (genuinely removed, cache-purged, no undo pending), apply() is
    // a safe no-op rather than a dereference.
    struct SetPluginParamValueAction final : public juce::UndoableAction
    {
        SetPluginParamValueAction (te::AutomatableParameter& p, int paramIdx, float newValue)
            : edit (p.getEdit()), pluginItemId (p.getOwnerID()), paramIndex (paramIdx),
              valueAfter (newValue), valueBefore (p.getCurrentValue()) {}

        bool perform() override        { apply (valueAfter);  return true; }
        bool undo() override           { apply (valueBefore); return true; }
        int  getSizeInUnits() override { return (int) sizeof (*this); }

        // Looks up the live parameter fresh every call — never caches a pointer/reference
        // across calls, so a remove_plugin (+ eventual PluginCache purge) in between just
        // makes this resolve to nullptr instead of dereferencing freed memory. Mirrors
        // MoshOps::findParam's (trackId,pluginIndex,paramIndex) addressing, but keyed by the
        // plugin's stable EditItemID rather than its (reorder_plugin-mutable) list position.
        te::AutomatableParameter* resolve() const
        {
            auto plugin = edit.getPluginCache().getPluginFor (pluginItemId);
            if (plugin == nullptr) return nullptr;
            if (paramIndex < 0 || paramIndex >= plugin->getNumAutomatableParameters()) return nullptr;
            return plugin->getAutomatableParameter (paramIndex).get();
        }

        void apply (float v)
        {
            if (auto* param = resolve())
            {
                ScopedPluginParamReplay replay;
                param->setParameterWithoutUndo (param->getValueRange().clipValue (v), juce::sendNotification);
            }
            // else: plugin unresolvable right now (removed, cache-purged, no matching undo
            // pending) — safe no-op instead of a use-after-free.
        }

        te::Edit& edit;
        const te::EditItemID pluginItemId;
        const int paramIndex;
        const float valueAfter;
        const float valueBefore;
    };

    // Tracktion's FourOscPlugin reallocates its voices in its (private) ValueTree listener
    // when voiceMode changes, reading voiceModeValue — a CachedValue that refreshes in its
    // OWN listener. JUCE calls a tree's listeners ordered by object address and the plugin's
    // comes first, so a voiceMode change that is not CachedValue::setValue (a property
    // removal, and every undo or redo of the change) reallocates for the OLD mode: mono
    // stays one voice while the snapshot says poly. This action re-sends the property's
    // change message, so the listener runs again once every CachedValue is fresh. A change
    // is wrapped as [resync, change, resync]: perform and redo end with the second, undo
    // with the first. Resolved by item id on every call, like SetPluginParamValueAction.
    struct ResyncFourOscVoicesAction final : public juce::UndoableAction
    {
        explicit ResyncFourOscVoicesAction (te::FourOscPlugin& fo) : edit (fo.edit), pluginItemId (fo.itemID) {}

        bool perform() override        { resync(); return true; }
        bool undo() override           { resync(); return true; }
        int  getSizeInUnits() override { return (int) sizeof (*this); }

        void resync()
        {
            if (auto plugin = edit.getPluginCache().getPluginFor (pluginItemId))
                if (auto* fo = dynamic_cast<te::FourOscPlugin*> (plugin.get()))
                    fo->state.sendPropertyChangeMessage (te::IDs::voiceMode);
        }

        te::Edit& edit;
        const te::EditItemID pluginItemId;
    };

    int indexOfParameter (te::Plugin& plugin, te::AutomatableParameter& parameter)
    {
        for (int i = 0; i < plugin.getNumAutomatableParameters(); ++i)
            if (plugin.getAutomatableParameter (i).get() == &parameter)
                return i;
        return -1;
    }

    // DRM-001 — the bundled default drum kit. Each pad is a synthesised one-shot
    // (resources/drumkits/mosh-kit, generated by generate_kit.py) mapped to the GM
    // percussion pitch the UI drum sequencer uses (ui/src/ui/drumGrid.ts →
    // DRUM_LANES). The pitches here MUST mirror DRUM_LANES exactly.
    struct DrumPad { const char* file; const char* name; int pitch; };
    // Row order mirrors DRUM_LANES exactly (so the indices line up 1:1, not just the
    // pitch set); the sampler still maps each pad by pitch, so order is cosmetic here.
    // The folder name of the bundled kit — also the id list_drum_kits reports.
    static constexpr const char* kDefaultKitId = "mosh-kit";

    static const DrumPad kDefaultKit[] = {
        { "kick.wav",       "Kick",       36 },
        { "snare.wav",      "Snare",      38 },
        { "clap.wav",       "Clap",       39 },
        { "hat_closed.wav", "Closed Hat", 42 },
        { "hat_open.wav",   "Open Hat",   46 },
        { "tom_low.wav",    "Low Tom",    45 },
        { "tom_mid.wav",    "Mid Tom",    47 },
        { "crash.wav",      "Crash",      49 },
    };

    // A sampler loads its sound files on an AsyncUpdate that rebuilds the list
    // getSoundMedia() reads from the SOUND children of its state. True once that loaded
    // list matches the saved one pad for pad, with no stale extra entries.
    bool samplerSoundsLoaded (te::SamplerPlugin& sampler)
    {
        int i = 0;
        for (auto v : sampler.state)
            if (v.hasType (te::IDs::SOUND))
                if (sampler.getSoundMedia (i++) != v[te::IDs::source].toString())
                    return false;
        return sampler.getSoundMedia (i).isEmpty();
    }

    // Headless there is no GUI dispatch between commands, so a sampler's AsyncUpdate must be
    // drained before a later command renders it. Pump once, as before, then until the load
    // has landed: a fixed 5 ms pump is outlasted on a loaded machine and DRM-001's beat then
    // exports silent. Bounded so a sampler that never loads cannot hang the command.
    void drainSamplerLoad (te::SamplerPlugin& sampler)
    {
        auto* mm = juce::MessageManager::getInstanceWithoutCreating();
        if (mm == nullptr)
            return;

        const auto startMs = juce::Time::getMillisecondCounter();
        do
            mm->runDispatchLoopUntil (5);
        while (! samplerSoundsLoaded (sampler) && juce::Time::getMillisecondCounter() - startMs < 30000);
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Stage 3 — VST3 hosting + MIDI
// ─────────────────────────────────────────────────────────────────────────────
juce::var MoshOps::cmdListPlugins (const juce::var&)
{
    juce::Array<var> plugins;
    int nVst3 = 0, nAu = 0;
    for (auto& d : pluginHost.available())
    {
        auto* o = new DynamicObject();
        o->setProperty ("id", PluginHost::idFor (d));
        o->setProperty ("name", d.name);
        o->setProperty ("format", d.pluginFormatName);   // "VST3" / "AudioUnit"
        o->setProperty ("manufacturer", d.manufacturerName);
        o->setProperty ("isInstrument", d.isInstrument);
        plugins.add (var (o));

        if (d.pluginFormatName == "AudioUnit") ++nAu;
        else if (d.pluginFormatName == "VST3") ++nVst3;
    }
    // Per-format counts for the manager UI (INS-005). Plain numbers, not Tracktion
    // concepts — VST3/AudioUnit are standard plugin formats.
    auto* counts = new DynamicObject();
    counts->setProperty ("vst3", nVst3);
    counts->setProperty ("au", nAu);
    counts->setProperty ("total", plugins.size());

    auto* data = new DynamicObject();
    data->setProperty ("plugins", plugins);
    data->setProperty ("counts", var (counts));
    return okResult ("list_plugins", var (data));
}

juce::var MoshOps::cmdListBuiltins (const juce::var&)
{
    // The engine's compiled-in plugin palette (instruments + effects). Static —
    // no scan needed; the UI groups these by category alongside scanned VST3/AUs.
    juce::Array<var> plugins;
    for (auto& b : kBuiltins)
    {
        auto* o = new DynamicObject();
        o->setProperty ("type", b.type);
        o->setProperty ("name", b.name);
        o->setProperty ("category", b.category);
        o->setProperty ("isInstrument", b.isInstrument);
        o->setProperty ("builtin", true);
        plugins.add (var (o));
    }
    auto* data = new DynamicObject();
    data->setProperty ("plugins", plugins);
    return okResult ("list_builtins", var (data));
}

// A NEWLY inserted Mosh OTT starts at the Depth the plugin it is measured from starts at
// (100 %), where the plugin's own state-less default is the old, mild 0.12 that stored
// projects were saved against. Called between beginTxn and insertPlugin, so the write is
// part of the insert's one undo step; setParameter writes the parameter AND its attached
// CachedValue (see the highpass note in cmdLoadBuiltin).
static void applyNewInsertDefaults (te::Plugin& plugin, const juce::String& type)
{
    if (type == MoshOTTPlugin::xmlTypeName)
        if (auto depth = plugin.getAutomatableParameterByID ("amount"))
            depth->setParameter (moshfx::kOttNewInsertDepth, juce::sendNotification);
}

juce::var MoshOps::cmdLoadBuiltin (const juce::var& args)
{
    eng.saveIfDirty();   // A2 — pre-risky-op save (recovery point if instantiation crashes)
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("load_builtin", "no track");

    const auto type = args.getProperty ("type", var()).toString();
    const auto* spec = findBuiltin (type);
    if (spec == nullptr) return errResult ("load_builtin", "unknown builtin: " + type);

    beginTxn ("load_builtin");
    // Same cache path as load_plugin — the inserted plugin IS the one we hold.
    // "highpass" isn't its own Tracktion xmlTypeName — createNewPlugin dispatches on
    // "lowpass", and the mode flip below turns the freshly-created LowPassPlugin into
    // the high-pass built-in (see builtinCreationXmlType's comment).
    auto plugin = eng.edit().getPluginCache().createNewPlugin (builtinCreationXmlType (type), {});
    if (plugin == nullptr) return errResult ("load_builtin", "create failed: " + type);
    if (type == "highpass")
    {
        if (auto* lp = dynamic_cast<te::LowPassPlugin*> (plugin.get()))
        {
            // Assigning through the CachedValue writes via the edit's UndoManager
            // (referTo'd in LowPassPlugin's ctor), so this lands inside the same
            // transaction beginTxn opened above — one undo removes the whole insert.
            lp->mode = "highpass";
            lp->frequencyValue = 180.0f;
            // The filter reads the AutomatableParameter (updateFilters() →
            // frequency->getCurrentValue()), NOT the CachedValue, and the attached
            // parameter did not follow the CachedValue write: round 3 (2026-09-02)
            // shipped every "180 Hz" highpass at Tracktion's 4000 Hz default (probed:
            // normalised 0.1814 = 4 kHz). setParameter writes the parameter AND its
            // attached CachedValue (same undo transaction).
            lp->frequency->setParameter (180.0f, juce::sendNotification);
        }
    }
    applyNewInsertDefaults (*plugin, type);
    if (type == MoshAutoTunePlugin::xmlTypeName)
        if (const auto cents = pairDetune (*track))
            if (auto detune = plugin->getAutomatableParameterByID ("detune"))
                detune->setParameter (*cents, juce::sendNotification);

    int index = (int) args.getProperty ("index", -1);
    if (index < 0) index = track->pluginList.getPlugins().size();   // append
    track->pluginList.insertPlugin (plugin, index, nullptr);
    synchronisePlaybackGraph();

    auto* data = new DynamicObject();
    data->setProperty ("index", track->pluginList.indexOf (plugin.get()));
    data->setProperty ("name", effectiveBuiltinName (*plugin));
    data->setProperty ("type", type);
    data->setProperty ("isInstrument", spec->isInstrument);
    logLine ("load_builtin", args, true, {}, true);
    emitSnapshotInvalidated();
    reactiveTouchTrack (args.getProperty ("trackId", var()).toString());   // Phase 3 — instrument/FX change → re-bounce
    return okResult ("load_builtin", var (data));
}

// DRM-001 — flip a track between "audio" and "drum". The type is a plain property
// on the track's own state tree (serialised in the snapshot, saved with the edit).
// A drum track auto-loads the working sampler + bundled kit so its MIDI notes are
// audible immediately. Written WITH the undo manager inside the transaction, so a
// single undo restores the prior type AND removes the auto-loaded instrument.
juce::var MoshOps::cmdSetTrackType (const juce::var& args)
{
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("set_track_type", "no track");

    const auto type = args.getProperty ("type", "audio").toString();
    if (type != "audio" && type != "drum")
        return errResult ("set_track_type", "type must be 'audio' or 'drum'");

    beginTxn ("set_track_type");
    track->state.setProperty (ids::trackType, type, &undoManager());
    if (type == "drum")
        ensureDefaultInstrument (*track, true);

    auto* data = new DynamicObject();
    data->setProperty ("trackId", track->itemID.toString());
    data->setProperty ("type", type);
    data->setProperty ("isInstrument", trackHasInstrument (*track));
    logLine ("set_track_type", args, true, {}, true);
    emitSnapshotInvalidated();
    // A drum track's sampler and kit are the instrument a MIDI layer's render bounces through.
    if (type == "drum")
        reactiveTouchTrack (track->itemID.toString());
    return okResult ("set_track_type", var (data));
}

// DRM-001 — (re)load the bundled default drum kit onto a track's sampler (creating
// the sampler if absent). The command form lets the UI offer "load a kit" and lets
// a re-load reset edited pads.
juce::var MoshOps::cmdLoadDrumKit (const juce::var& args)
{
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("load_drum_kit", "no track");

    // Which kit — omit for the bundled default. Validate BEFORE opening a transaction or
    // inserting a sampler, so an unknown kit is a clean error with no partial mutation.
    const auto kitId = args.getProperty ("kit", var()).toString();
    if (kitId.isNotEmpty() && ! drumKitDir (kitId).isDirectory())
        return errResult ("load_drum_kit", "no kit: " + kitId);
    if (! drumKitAvailable (kitId))
        return errResult ("load_drum_kit", "no kit samples found (is the kit bundled?)");

    beginTxn ("load_drum_kit");
    auto* sampler = ensureSampler (*track);
    if (sampler == nullptr) return errResult ("load_drum_kit", "could not create sampler");
    const int pads = loadDrumKitInto (*sampler, kitId);
    // Record which kit is on the track so the picker can show it.
    track->state.setProperty (ids::drumKitId, kitId.isNotEmpty() ? kitId : juce::String (kDefaultKitId), &undoManager());
    if (pads == 0) return errResult ("load_drum_kit", "no kit samples found (is the kit bundled?)");
    applyDrumLaneGains (*track);  // re-loaded pads land at 0 dB — re-silence muted lanes

    auto* data = new DynamicObject();
    data->setProperty ("trackId", track->itemID.toString());
    data->setProperty ("index", track->pluginList.indexOf (sampler));
    data->setProperty ("pads", pads);
    data->setProperty ("kit", kitId.isNotEmpty() ? kitId : juce::String (kDefaultKitId));
    logLine ("load_drum_kit", args, true, {}, true);
    emitSnapshotInvalidated();
    // Every pad changed: an applied drum layer re-renders, as after set_drum_pad.
    reactiveTouchTrack (track->itemID.toString());
    return okResult ("load_drum_kit", var (data));
}

// Defined further down, beside applyDrumLaneGains which is its other consumer.
static juce::ValueTree soundTreeAt (te::SamplerPlugin& sampler, int index);

// "The pad at this note" — the NARROWEST sound covering it, or -1.
//
// Narrowest, not first, because a sample assigned in melodic mode spans the whole
// keyboard (min 0, max 127) and would otherwise shadow every pad on the track: a pad
// command aimed at the snare would silently retune the 808 instead. A melodic sound is a
// pitched instrument played across the keys, not a pad, so it only ever wins when nothing
// more specific covers the note.
//
// The rule itself, over each sound's [minNote, maxNote] in sound-index order (the first of
// equally narrow sounds wins). Shared with samplerToVar's addressNote, so the note the
// snapshot says reaches a sound is the note these commands resolve to it.
static int narrowestSoundCovering (const std::vector<std::pair<int, int>>& ranges, int note)
{
    int best = -1, bestSpan = std::numeric_limits<int>::max();
    for (int i = 0; i < (int) ranges.size(); ++i)
    {
        const int lo = ranges[(size_t) i].first, hi = ranges[(size_t) i].second;
        if (lo > note || hi < note) continue;
        const int span = hi - lo;
        if (span < bestSpan) { bestSpan = span; best = i; }
    }
    return best;
}

static int padIndexForNote (te::SamplerPlugin& sampler, int note)
{
    std::vector<std::pair<int, int>> ranges;
    for (int i = 0; i < sampler.getNumSounds(); ++i)
        ranges.emplace_back (sampler.getMinKey (i), sampler.getMaxKey (i));
    return narrowestSoundCovering (ranges, note);
}

// ── Drum pads ────────────────────────────────────────────────────────────────────────
// Per-pad mixer + identity, so the pad grid can behave like an instrument rather than a
// row of file paths. Everything here addresses a pad by the NOTE that triggers it, which
// is the only handle stable across a kit reload — the sampler's own sound index is not.
juce::var MoshOps::cmdSetDrumPad (const juce::var& args)
{
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("set_drum_pad", "no track");
    auto* sampler = findSampler (*track);
    if (sampler == nullptr) return errResult ("set_drum_pad", "track has no sampler");

    const int note = juce::jlimit (0, 127, (int) args.getProperty ("note", -1));
    const int idx = padIndexForNote (*sampler, note);
    if (idx < 0) return errResult ("set_drum_pad", "no pad at note " + juce::String (note));

    beginTxn ("set_drum_pad");
    auto sound = soundTreeAt (*sampler, idx);

    if (args.hasProperty ("gainDb") || args.hasProperty ("pan"))
    {
        // While a pad is SILENCED (its lane muted, or another lane soloed) its live gain is
        // the mute floor and the producer's real gain is parked (see applyDrumLaneGains).
        // Writing the live gain here would be overwritten by the next unmute, so the parked
        // copy is the one to update, and the one an edit that sends no gainDb (a pan-only
        // edit) keeps: defaulting to the LIVE gain there wrote the -48 dB floor over the
        // parked level, and unmuting then restored -48 (the pad stayed silent).
        const bool parked = sound.isValid() && sound.hasProperty (ids::moshPadGainDb);
        const float userGain = parked ? (float) (double) sound.getProperty (ids::moshPadGainDb)
                                      : sampler->getSoundGainDb (idx);
        const float gain = (float) (double) args.getProperty ("gainDb", userGain);
        const float pan  = (float) (double) args.getProperty ("pan",    sampler->getSoundPan (idx));
        if (parked)
        {
            // The engine's own gain clamp (setSoundGains), so the parked level is one the
            // pad can be restored to. An unchanged value writes nothing (no undo action).
            sound.setProperty (ids::moshPadGainDb, juce::jlimit (-48.0f, 48.0f, gain), &undoManager());
            sampler->setSoundGains (idx, sampler->getSoundGainDb (idx), pan);
        }
        else
        {
            sampler->setSoundGains (idx, gain, pan);
        }
    }
    if (args.hasProperty ("name"))
        sampler->setSoundName (idx, args.getProperty ("name", var()).toString());
    if (args.hasProperty ("chokeGroup") && sound.isValid())
    {
        const int group = juce::jlimit (0, 16, (int) args.getProperty ("chokeGroup", 0));
        if (group > 0) sound.setProperty (ids::moshChokeGroup, group, &undoManager());
        else           sound.removeProperty (ids::moshChokeGroup, &undoManager());
        // A choked pad must be note-GATED, or nothing can ever cut it off: an open-ended
        // voice ignores note-off by design.
        sampler->setSoundOpenEnded (idx, group == 0);
    }

    auto* data = new DynamicObject();
    data->setProperty ("trackId", track->itemID.toString());
    data->setProperty ("note", note);
    data->setProperty ("padIndex", idx);
    logLine ("set_drum_pad", args, true, {}, true);
    emitSnapshotInvalidated();
    reactiveTouchTrack (args.getProperty ("trackId", var()).toString());
    return okResult ("set_drum_pad", var (data));
}

// The inverse of assign_sample, which can only ever REPLACE a pad. Without this there is
// no way to empty a slot.
juce::var MoshOps::cmdClearDrumPad (const juce::var& args)
{
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("clear_drum_pad", "no track");
    auto* sampler = findSampler (*track);
    if (sampler == nullptr) return errResult ("clear_drum_pad", "track has no sampler");

    const int note = juce::jlimit (0, 127, (int) args.getProperty ("note", -1));
    // Exactly ONE pad — the narrowest match. Removing every sound covering the note would
    // also delete a melodic instrument that merely spans it, which is not what "empty this
    // pad" means.
    const int idx = padIndexForNote (*sampler, note);
    if (idx < 0) return errResult ("clear_drum_pad", "no pad at note " + juce::String (note));

    beginTxn ("clear_drum_pad");
    sampler->removeSound (idx);
    const int removed = 1;

    auto* data = new DynamicObject();
    data->setProperty ("trackId", track->itemID.toString());
    data->setProperty ("note", note);
    data->setProperty ("removed", removed);
    logLine ("clear_drum_pad", args, true, {}, true);
    emitSnapshotInvalidated();
    reactiveTouchTrack (args.getProperty ("trackId", var()).toString());
    return okResult ("clear_drum_pad", var (data));
}

// The kit LIBRARY. One folder per kit under drumkits/; a kit is "available" when at least
// one of its pads actually resolves on disk, so a half-staged bundle shows as unavailable
// rather than erroring at load time.
juce::var MoshOps::cmdListDrumKits (const juce::var&)
{
    Array<var> kits;
    juce::StringArray seen;
    auto scanRoot = [&] (const juce::File& root, const char* source)
    {
        if (! root.isDirectory()) return;
        for (auto& d : juce::RangedDirectoryIterator (root, false, "*", juce::File::findDirectories))
        {
            const auto id = d.getFile().getFileName();
            if (seen.contains (id)) continue;   // user kit shadows a same-id bundled kit
            seen.add (id);
            int pads = 0;
            for (auto& pad : kDefaultKit)
                if (d.getFile().getChildFile (pad.file).existsAsFile()) ++pads;
            // A kit folder with none of the expected pad files is not a kit — most likely
            // a stray directory — so it is listed as unavailable rather than hidden, which
            // would leave a puzzled producer with no explanation.
            auto* o = new DynamicObject();
            o->setProperty ("id", id);
            o->setProperty ("name", id.replaceCharacter ('-', ' '));
            o->setProperty ("pads", pads);
            o->setProperty ("path", d.getFile().getFullPathName());
            o->setProperty ("available", pads > 0);
            o->setProperty ("source", source);
            kits.add (var (o));
        }
    };
    // User first so a same-id user kit wins the listing, matching drumKitDir's
    // resolution order — the picker must never show a kit load_drum_kit would
    // then resolve differently.
    scanRoot (drumKitsUserRoot(), "user");
    scanRoot (drumKitsRoot(), "bundled");
    auto* data = new DynamicObject();
    data->setProperty ("kits", kits);
    data->setProperty ("defaultKit", kDefaultKitId);
    return okResult ("list_drum_kits", var (data));   // read-only: no txn, no log, no event
}

// W2.2 (produce lane, quality-pivot 2026-09) — a read-only scan of the palette-v2
// manifest: the measured sample library (docs/palette-generation-method.md) the drum/808
// picker (ui/src/agent/loop/drumPalette.ts) draws from. Resolution mirrors drumKitsUserRoot:
// an explicit {manifest} arg wins, then MOSH_PALETTE_MANIFEST (harness override — JUCE
// ignores $HOME, so a test must never depend on the real user library), then the real
// default. The manifest's own item shape (path/role_guess/root_note/root_source/
// content_hash/kind) is a generation artifact, not a command contract — this projects only
// {path, role, rootNote?}. An item whose file no longer exists on disk is DROPPED rather
// than erroring, so a half-synced palette directory degrades to "fewer choices" for the
// picker instead of a hard failure; a missing or malformed manifest itself IS an error
// (there is nothing to degrade to).
juce::var MoshOps::cmdListPalette (const juce::var& args)
{
    using juce::File;

    File manifestFile;
    const auto argManifest = args.getProperty ("manifest", var()).toString();
    if (argManifest.isNotEmpty())
    {
        manifestFile = File (argManifest);
    }
    else
    {
        const auto env = juce::SystemStats::getEnvironmentVariable ("MOSH_PALETTE_MANIFEST", {});
        manifestFile = env.isNotEmpty()
            ? File (env)
            : File::getSpecialLocation (File::userHomeDirectory)
                  .getChildFile ("Library/Mosh/palette-v2/manifest.json");
    }

    if (! manifestFile.existsAsFile())
        return errResult ("list_palette", "manifest not found: " + manifestFile.getFullPathName());

    juce::var parsed;
    if (juce::JSON::parse (manifestFile.loadFileAsString(), parsed).failed() || ! parsed.isObject())
        return errResult ("list_palette", "manifest is not valid JSON: " + manifestFile.getFullPathName());

    Array<var> out;
    if (auto* items = parsed.getProperty ("items", var()).getArray())
    {
        for (auto& it : *items)
        {
            const auto path = it.getProperty ("path", var()).toString();
            if (path.isEmpty() || ! File (path).existsAsFile()) continue;   // dropped, not fatal
            auto* o = new DynamicObject();
            o->setProperty ("path", path);
            o->setProperty ("role", it.getProperty ("role_guess", var()).toString());
            if (it.hasProperty ("root_note"))
                o->setProperty ("rootNote", it.getProperty ("root_note", var()));
            out.add (var (o));
        }
    }

    auto* data = new DynamicObject();
    data->setProperty ("items", var (out));
    return okResult ("list_palette", var (data));   // read-only: no txn, no log, no event
}

// Bake choke groups into a clip's NOTE LENGTHS, so playback and export obey them.
//
// This exists because nothing chokes LIVE. During playback the MIDI comes from the
// engine's own MidiNode; MoshOps is not in that path and cannot inject a note-off between
// two clip notes at render time, and audition_note does not choke either. A sampler
// subclass could (it sees the block's MIDI before the voices do), and one now exists
// without changing the on-disk format (MoshSamplerPlugin shadows the same "sampler" type),
// but it only meters: live choke is NOT implemented.
//
// Baking is the honest alternative rather than a hack: the notes really do get shorter,
// which means you can SEE it in the piano roll, it survives export because the render path
// reads the same MIDI, undo puts it back, and it is provable offline. The cost — it is a
// destructive edit rather than a live setting — is why it is an explicit command with its
// own undo step, never a silent side effect of adding a note.
juce::var MoshOps::cmdApplyChoke (const juce::var& args)
{
    auto* clip = dynamic_cast<te::MidiClip*> (findClip (args.getProperty ("clipId", var()).toString()));
    if (clip == nullptr) return errResult ("apply_choke", "no midi clip");
    auto* track = dynamic_cast<te::AudioTrack*> (clip->getTrack());
    if (track == nullptr) return errResult ("apply_choke", "clip has no track");
    auto* sampler = findSampler (*track);
    if (sampler == nullptr) return errResult ("apply_choke", "track has no sampler");

    // pitch → choke group, for every pad that has one.
    std::map<int, int> groupOfPitch;
    for (int i = 0; i < sampler->getNumSounds(); ++i)
    {
        auto sound = soundTreeAt (*sampler, i);
        const int g = sound.isValid() ? (int) sound.getProperty (ids::moshChokeGroup, 0) : 0;
        if (g > 0)
            for (int n = sampler->getMinKey (i); n <= sampler->getMaxKey (i); ++n)
                groupOfPitch[n] = g;
    }
    if (groupOfPitch.empty())
        return okResult ("apply_choke", [&] { auto* o = new DynamicObject();
            o->setProperty ("clipId", clip->itemID.toString());
            o->setProperty ("truncated", 0); o->setProperty ("groups", 0); return var (o); }());

    auto& seq = clip->getSequence();
    // Snapshot the pointers BEFORE mutating: setStartAndLength triggers tracktion's
    // synchronous re-sort of the live MidiList, so walking it live would skip notes that
    // moved past an already-visited index (the same hazard cmdQuantizeNotes documents).
    std::vector<te::MidiNote*> notes;
    for (int i = 0; i < seq.getNumNotes(); ++i)
        if (auto* n = seq.getNote (i)) notes.push_back (n);

    beginTxn ("apply_choke");
    int truncated = 0;
    std::set<int> groupsSeen;
    for (auto* n : notes)
    {
        auto it = groupOfPitch.find (n->getNoteNumber());
        if (it == groupOfPitch.end()) continue;
        const int group = it->second;
        groupsSeen.insert (group);

        // The next note IN THE SAME GROUP that starts after this one — a closed hat cuts
        // an open hat, but a kick never cuts a snare.
        const double start = n->getStartBeat().inBeats();
        double nextStart = std::numeric_limits<double>::max();
        for (auto* other : notes)
        {
            if (other == n) continue;
            auto o = groupOfPitch.find (other->getNoteNumber());
            if (o == groupOfPitch.end() || o->second != group) continue;
            const double os = other->getStartBeat().inBeats();
            if (os > start && os < nextStart) nextStart = os;
        }
        if (nextStart == std::numeric_limits<double>::max()) continue;

        const double length = n->getLengthBeats().inBeats();
        const double capped = nextStart - start;
        if (capped >= length || capped <= 0.0) continue;
        n->setStartAndLength (tracktion::BeatPosition::fromBeats (start),
                              tracktion::BeatDuration::fromBeats (capped), &undoManager());
        ++truncated;
    }

    auto* data = new DynamicObject();
    data->setProperty ("clipId", clip->itemID.toString());
    data->setProperty ("truncated", truncated);
    data->setProperty ("groups", (int) groupsSeen.size());
    logLine ("apply_choke", args, true, {}, true);
    emitSnapshotInvalidated();
    reactiveTouch (args.getProperty ("clipId", var()).toString());
    return okResult ("apply_choke", var (data));
}

// DRM-001 — assign a sample file to a single pad/note on a track's sampler. Maps
// the sound to exactly that note (keyNote==minNote==maxNote, unity pitch) and
// REPLACES any pad already covering the note, so it doubles as "swap this pad".
juce::var MoshOps::cmdAssignSample (const juce::var& args)
{
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("assign_sample", "no track");

    const int note = juce::jlimit (0, 127, (int) args.getProperty ("note", 60));
    const auto mode = args.getProperty ("mode", "drum").toString();   // "drum" (default, one-shot pad) | "melodic" (pitched 808/bass)
    const auto path = args.getProperty ("file", var()).toString();
    const juce::File source (path);
    if (path.isEmpty() || ! source.existsAsFile())
        return errResult ("assign_sample", "file not found: " + path);

    const auto copied = copyIntoImports (
        source, eng.sessionDir().getChildFile ("imports"));
    if (copied.error.isNotEmpty())
        return errResult ("assign_sample", copied.error);
    const auto f = copied.file;

    const auto name  = args.getProperty ("name", f.getFileNameWithoutExtension()).toString();
    const float gain = (float) (double) args.getProperty ("gainDb", 0.0);

    // One undo step: the sampler insert and every SOUND edit below go through the Edit's
    // UndoManager inside this transaction (Tracktion's addSound, removeSound,
    // setSoundParams and setSoundOpenEnded all write with getUndoManager()); --selftest
    // ("Plugin panels: the Sampler") proves the one step on an existing sampler.
    beginTxn ("assign_sample");
    auto* sampler = ensureSampler (*track);
    if (sampler == nullptr) return errResult ("assign_sample", "could not create sampler");

    // Replace any existing pad covering this note (descending so indices stay valid).
    // getMinKey/getMaxKey index the SOUND children while removeSound uses the raw child
    // index; these coincide because a Mosh sampler's state holds ONLY addSound-created
    // SOUND children (we never add macros/modifiers as children to it).
    for (int i = sampler->getNumSounds(); --i >= 0;)
        if (sampler->getMinKey (i) <= note && sampler->getMaxKey (i) >= note)
            sampler->removeSound (i);

    const int idx = sampler->getNumSounds();
    const auto err = sampler->addSound (f.getFullPathName(), name, 0.0, 0.0 /*whole file*/, gain);
    if (err.isNotEmpty())
    {
        if (copied.copied)
            f.deleteFile();
        return errResult ("assign_sample", err);
    }
    if (mode == "melodic")
    {
        // "Regular 808 functionality": ONE one-shot played across the WHOLE keyboard,
        // repitched per MIDI note off `note` as the root (playback-rate resample — no
        // time-stretch), and NOTE-GATED (openEnded=false) so the MIDI note length cuts
        // the sample off (short note = short hit, long note = sustained 808). Monophonic
        // self-non-overlap is the caller's job (author the bass MIDI non-overlapping).
        sampler->setSoundParams (idx, note, 0, 127);
        sampler->setSoundOpenEnded (idx, false);
    }
    else
    {
        sampler->setSoundParams (idx, note, note, note);
        sampler->setSoundOpenEnded (idx, true);   // one-shot drum pad: a short note rings the whole sample
    }
    applyDrumLaneGains (*track);               // keep a muted lane silent after a pad swap
    // The sampler loads its sample file on an AsyncUpdate (valueTreeChanged). Headless
    // there is no GUI dispatch between commands, so drain it now — the sound's audio
    // data must be resident before an export/render reads it (mirrors createAudioTrack).
    if (! eng.hasAudio())
        drainSamplerLoad (*sampler);

    auto* data = new DynamicObject();
    data->setProperty ("trackId", track->itemID.toString());
    data->setProperty ("index", track->pluginList.indexOf (sampler));
    data->setProperty ("note", note);
    data->setProperty ("name", name);
    data->setProperty ("mode", mode);
    data->setProperty ("file", f.getFullPathName());
    data->setProperty ("sounds", sampler->getNumSounds());
    logLine ("assign_sample", args, true, {}, true);
    emitSnapshotInvalidated();
    // The pad's sound changed: an applied drum layer re-renders, as after set_drum_pad.
    reactiveTouchTrack (track->itemID.toString());
    return okResult ("assign_sample", var (data));
}

juce::var MoshOps::cmdLoadPlugin (const juce::var& args)
{
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("load_plugin", "no track");

    const auto pluginId = args.getProperty ("pluginId", var()).toString();
    juce::PluginDescription desc;
    if (! pluginHost.findDescription (pluginId, desc))
        return errResult ("load_plugin", "unknown plugin: " + pluginId);

    // An instrument on a track that HOLDS AUDIO CLIPS is silent-by-construction:
    // a front-of-chain instrument clears the track buffer, so the wave clips stop
    // sounding and the stack reads as a broken load (the owner's Serum×4-on-the-
    // audio-track bug). Empty or MIDI-only "audio" tracks stay loadable — that IS
    // how an instrument track starts (⇧⌘T creates one; there is no separate midi
    // track type). Drum/group tracks are unaffected. load_builtin is deliberately
    // NOT guarded here (the default-instrument paths drive it on purpose).
    if (desc.isInstrument
        && track->state.getProperty (ids::trackType, "audio").toString() == "audio")
    {
        bool hasWaveClips = false;
        for (auto* c : track->getClips())
            if (dynamic_cast<te::WaveAudioClip*> (c)) { hasWaveClips = true; break; }
        if (hasWaveClips)
            return errResult ("load_plugin",
                desc.name
                + juce::String (juce::CharPointer_UTF8 (" is an instrument \xe2\x80\x94 instruments go on instrument tracks (\xe2\x87\xa7\xe2\x8c\x98T), not audio tracks")));
    }

    // A2 — persist any unsaved work BEFORE an op that can crash the process in-place
    // (hosting a third-party VST3/AU is the #1 in-process-teardown crash). The on-disk save
    // becomes the recovery point, making the crash near-lossless without the full replay.
    eng.saveIfDirty();

    // Live's hot-swap: replaceInstrument:true + an INCOMING instrument + an instrument
    // already in the chain ⇒ the new one takes the old one's slot, in THIS transaction
    // (one undo restores the previous instrument). Effects never swap — a chain of
    // effects is legal. Default (flag absent) keeps the agent/chain append semantics.
    int swapIndex = -1;
    te::Plugin* swapOut = nullptr;
    if ((bool) args.getProperty ("replaceInstrument", false) && desc.isInstrument)
    {
        auto plugins = track->pluginList.getPlugins();
        for (int i = 0; i < plugins.size(); ++i)
        {
            auto* p = plugins[i].get();
            if (p == nullptr) continue;
            bool isInst = false;
            if (auto* ext = dynamic_cast<te::ExternalPlugin*> (p)) isInst = ext->isSynth();
            else if (const auto* bspec = findBuiltin (p->getPluginType())) isInst = bspec->isInstrument;
            if (isInst) { swapIndex = i; swapOut = p; break; }
        }
    }

    beginTxn ("load_plugin");
    // MUST use the Edit's PluginCache so the inserted plugin IS the one we hold
    // (PluginManager::createNewPlugin yields a different instance → insertPlugin
    // re-creates from state, indexOf fails, and it asserts — engine's own note).
    auto plugin = eng.edit().getPluginCache().createNewPlugin (te::ExternalPlugin::xmlTypeName, desc);
    if (plugin == nullptr) return errResult ("load_plugin", "create failed");

    // The swap removes AFTER the new instance exists — a create failure leaves the
    // old instrument untouched.
    juce::String replacedName;
    if (swapOut != nullptr)
    {
        replacedName = swapOut->getName();
        // Removed (and the graph rebuilt without it) before its editor closes, as in
        // remove_plugin; the new instrument is inserted after.
        const te::Plugin::Ptr heldSwap = swapOut;
        removeThenCloseEditor (*heldSwap);
    }

    int index = (int) args.getProperty ("index", -1);
    if (swapOut != nullptr) index = swapIndex;   // the swap fills the slot the old one left
    if (index < 0) index = track->pluginList.getPlugins().size();   // append (−1 does not append)
    track->pluginList.insertPlugin (plugin, index, nullptr);
    if (auto* ext = dynamic_cast<te::ExternalPlugin*> (plugin.get()))
        sidechain::disableUnroutedInputs (*ext);   // no silent key input (SidechainBuses.h)
    synchronisePlaybackGraph();

    auto* data = new DynamicObject();
    data->setProperty ("index", track->pluginList.indexOf (plugin.get()));
    data->setProperty ("name", plugin->getName());
    if (swapOut != nullptr)
    {
        data->setProperty ("replaced", true);
        data->setProperty ("replacedName", replacedName);
    }
    if (auto* ext = dynamic_cast<te::ExternalPlugin*> (plugin.get()))
        addExternalPluginMetadata (*data, *ext);
    logLine ("load_plugin", args, true, {}, true);
    emitSnapshotInvalidated();
    reactiveTouchTrack (args.getProperty ("trackId", var()).toString());   // Phase 3 — FX change → re-bounce
    return okResult ("load_plugin", var (data));
}

juce::var MoshOps::cmdRemovePlugin (const juce::var& args)
{
    eng.saveIfDirty();   // A2 — pre-risky-op save (plugin teardown can crash in-process)
    auto* plugin = findPlugin (args.getProperty ("trackId", var()).toString(),
                               (int) args.getProperty ("index", -1));
    if (plugin == nullptr) return errResult ("remove_plugin", "no plugin");
    // CAP-AUT-006 — the mute gate is not a rack plugin: it is hidden from `plugins`, so
    // no mouse can reach this, but an agent addressing raw pluginList indices could
    // delete it — and with it the track's mute CURVE, which lives on its state. The next
    // ensureTrackMuteGate would then quietly add a fresh, empty one. Refuse instead.
    // (Deliberately narrow: the metering tap and the fader have always been removable
    // this way and neither carries user data that cannot be rebuilt.)
    if (dynamic_cast<TrackMutePlugin*> (plugin) != nullptr)
        return errResult ("remove_plugin", "the track's mute gate is a fixed mixer element and cannot be removed");
    // Friends round 2: out of the Edit and out of the playback graph FIRST, then the editor
    // (see removeThenCloseEditor). Held so the editor can still be closed after the list
    // let go of it.
    const te::Plugin::Ptr held = plugin;
    beginTxn ("remove_plugin");
    removeThenCloseEditor (*held);
    logLine ("remove_plugin", args, true, {}, true);
    emitSnapshotInvalidated();
    reactiveTouchTrack (args.getProperty ("trackId", var()).toString());   // Phase 3
    return okResult ("remove_plugin");
}

// reorder_plugin {trackId, index, toIndex}: `index` is the plugin's raw chain index (the one
// the snapshot publishes); `toIndex` is the raw index it ends up at once it has been taken
// out of its old slot. Everything is decided before a transaction opens (2026-12-01):
//  - `toIndex` is required. Tracktion's insertPlugin appends on a missing (-1) or
//    out-of-range index, which put the plugin AFTER the hidden fader that
//    ensureVolumePlugin adds lazily: a "move to the end" silently became post-fader.
//  - The fader, the metering tap and the mute gate are fixed mixer elements, hidden from
//    `plugins`; they are not rack plugins and cannot be moved.
//  - `toIndex` is clamped to [first visible, last visible + 1] of the chain WITHOUT the
//    moved plugin, widened to take in the plugin's own slot, so no request can land a
//    plugin outside the span of the rack plugins (its own position included).
//  - A move that changes nothing answers ok {moved:false} and opens no transaction (an
//    empty one is a dead undo step), logged undoable:false.
juce::var MoshOps::cmdReorderPlugin (const juce::var& args)
{
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("reorder_plugin", "no track");
    const int from = (int) args.getProperty ("index", -1);
    auto plugins = track->pluginList.getPlugins();
    if (from < 0 || from >= plugins.size() || plugins[from] == nullptr)
        return errResult ("reorder_plugin", "bad index");

    auto isFixedMixerElement = [] (te::Plugin* pl)
    {
        return dynamic_cast<te::VolumeAndPanPlugin*> (pl) != nullptr
            || dynamic_cast<te::LevelMeterPlugin*> (pl) != nullptr
            || dynamic_cast<TrackMutePlugin*> (pl) != nullptr;
    };
    te::Plugin::Ptr p = plugins[from];
    if (isFixedMixerElement (p.get()))
        return errResult ("reorder_plugin", "that slot is a fixed mixer element");
    const auto toArg = args.getProperty ("toIndex", var());
    if (! (toArg.isInt() || toArg.isInt64() || toArg.isDouble()))
        return errResult ("reorder_plugin", "missing 'toIndex'");

    // The visible span in post-removal indices (what insertPlugin's index means once the
    // plugin is out of the list).
    int firstVisible = -1, lastVisible = -1, rankFrom = 0;
    juce::Array<int> others;   // post-removal indices of the other rack plugins
    for (int i = 0, j = 0; i < plugins.size(); ++i)
    {
        if (i == from) continue;
        if (plugins[i] != nullptr && ! isFixedMixerElement (plugins[i].get()))
        {
            if (firstVisible < 0) firstVisible = j;
            lastVisible = j;
            others.add (j);
            if (i < from) ++rankFrom;
        }
        ++j;
    }
    // Alone in the rack: there is nothing to be ordered against, so it stays put.
    // The range also takes in the plugin's own slot: with a hidden element between it and
    // the other rack plugins ([gate, meter, A, fader, C]) the span of the OTHERS excludes
    // where it already is, and "send the first to the front" would hop it over the fader.
    const double toRaw = (double) toArg;
    const int lo = juce::jmin (firstVisible, from), hi = juce::jmax (lastVisible + 1, from);
    int dest = firstVisible < 0 ? from
             : toRaw <= (double) lo ? lo
             : toRaw >= (double) hi ? hi
             : (int) toRaw;
    // What the rack shows is the ORDER of the visible plugins. A destination that leaves
    // this plugin at the same place in that order only hops it over a hidden element
    // (comp dropped on the top half of delay in [gate, meter, comp, fader, delay] asks for
    // the fader's slot): nothing the user can see moves, so it is a no-op, not a silent
    // pre/post-fader change with a dead undo step.
    int rankDest = 0;
    for (int j : others) if (j < dest) ++rankDest;
    if (rankDest == rankFrom) dest = from;

    auto* data = new DynamicObject();
    data->setProperty ("toIndex", dest);
    if (dest == from)
    {
        data->setProperty ("moved", false);
        logLine ("reorder_plugin", args, true, {}, false);
        return okResult ("reorder_plugin", var (data));
    }

    beginTxn ("reorder_plugin");
    p->removeFromParent();
    track->pluginList.insertPlugin (p, dest, nullptr);
    synchronisePlaybackGraph();
    data->setProperty ("moved", true);
    logLine ("reorder_plugin", args, true, {}, true);
    emitSnapshotInvalidated();
    reactiveTouchTrack (args.getProperty ("trackId", var()).toString());   // Phase 3
    return okResult ("reorder_plugin", var (data));
}

// ── Gesture coalescing ────────────────────────────────────────────────────────
// See MoshOps.h (joinGestureTxn). A join performs WITHOUT beginNewTransaction, and JUCE
// adds such a perform to whatever action set is current, so the join must be sure that
// set is still the gesture's own. The hazard is a set some OTHER command opened and
// performed into after the gesture's last call (set_track_volume mid-drag, say):
// joining would append the drag to that command's step. The serial (no other
// beginUndoTransaction) and the depth/name checks rule that out. Undo and redo are a
// lesser hazard (JUCE's undo()/redo() already end with beginNewTransaction(), so a
// perform after them starts a fresh set either way), but they still end the window
// here, through editRevision_, so the step a gesture opens after an undo is a normal
// named "set_plugin_param" step and not JUCE's unnamed one.
juce::String MoshOps::gestureArgError (const juce::var& args)
{
    if (! args.hasProperty ("gesture"))
        return {};
    const auto g = args.getProperty ("gesture", var());
    const auto text = g.toString();
    bool okChars = g.isString() && text.length() >= 1 && text.length() <= 64;
    for (int i = 0; okChars && i < text.length(); ++i)
    {
        const auto c = text[i];
        okChars = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
                  || c == '_' || c == '.' || c == ':' || c == '-';
    }
    return okChars ? juce::String()
                   : juce::String ("bad gesture: must be a string of 1-64 characters from [A-Za-z0-9_.:-]");
}

bool MoshOps::joinGestureTxn (const juce::String& gesture)
{
    auto& um = undoManager();
    const bool join = gesture.isNotEmpty() && ! inBatch
                      && gesture == gestureId_
                      && gestureTxnSerial_ == undoTxnSerial_          // no other transaction opened
                      && gestureRevision_ == editRevision_            // no other mutation, undo, redo or jump
                      && gestureUndoDepth_ == um.getUndoDescriptions().size()
                      && ! um.canRedo()
                      && um.getNumActionsInCurrentTransaction() > 0   // the set exists and is current
                      && um.getCurrentTransactionName() == gestureTxnName_;
    if (! join)
    {
        // Not this gesture's window any more (or never was): close it, so a stale
        // inhibitor never outlives the gesture that took it.
        if (gesture != gestureId_ || inBatch)
            endGestureWindow();
        return false;
    }
    // Joining: the same bookkeeping beginTxn does, minus opening a transaction.
    eng.markDirty();
    ++editRevision_;
    return true;
}

void MoshOps::noteGestureTxn (const juce::String& gesture)
{
    if (gesture.isEmpty() || inBatch)
    {
        endGestureWindow();
        return;
    }
    auto& um = undoManager();
    gestureId_ = gesture;
    gestureTxnSerial_ = undoTxnSerial_;
    gestureRevision_ = editRevision_;
    gestureUndoDepth_ = um.getUndoDescriptions().size();
    gestureTxnName_ = um.getCurrentTransactionName();
    gestureLastCallMs_ = juce::Time::getMillisecondCounter();
    auto& edit = eng.edit();
    if (gestureInhibitor_ == nullptr || gestureInhibitedEdit_ != &edit)
    {
        gestureInhibitor_.reset();
        gestureInhibitor_ = std::make_unique<te::Edit::UndoTransactionInhibitor> (edit);
        gestureInhibitedEdit_ = &edit;
    }
}

void MoshOps::endGestureWindow (bool closeStep)
{
    const bool held = gestureInhibitor_ != nullptr && gestureInhibitedEdit_ == &eng.edit();
    gestureId_.clear();
    gestureInhibitor_.reset();
    gestureInhibitedEdit_ = nullptr;
    if (closeStep && held)
    {
        // An unnamed new set, as Edit::UndoTransactionTimer would start. JUCE creates the
        // set lazily, so this leaves no empty step behind if nothing follows.
        undoManager().beginNewTransaction();
        ++undoTxnSerial_;
    }
}

void MoshOps::expireGestureWindow()
{
    if (gestureInhibitor_ == nullptr)
        return;
    const bool idle = juce::Time::getMillisecondCounter() - gestureLastCallMs_ > kGestureIdleMs;
    const bool invalidated = gestureRevision_ != editRevision_ || gestureTxnSerial_ != undoTxnSerial_
                             || gestureInhibitedEdit_ != &eng.edit();
    if (idle || invalidated)
        endGestureWindow (idle);
}

// The first AutoTune on `track`, or nullptr when it has none or its Detune is automated.
static te::Plugin* steadyDetuneTuner (te::AudioTrack& track)
{
    for (auto* candidate : track.pluginList.getPlugins())
        if (auto* tuner = dynamic_cast<MoshAutoTunePlugin*> (candidate))
        {
            auto detune = tuner->getAutomatableParameterByID ("detune");
            return detune != nullptr && ! detune->hasAutomationPoints() ? tuner : nullptr;
        }
    return nullptr;
}

// Detune is one setting for the vocal loop's Lead / Takes pair (owner, 2026-12-16): the mic
// is heard through Takes and a kept pass plays back through the Lead, so a Detune set on
// one lane only would change the voice the moment a take is kept. Key and Scale have their
// own writer for both lanes (the Beat step), and every other control stays per track.
// Answers the partner lane's AutoTune, or nullptr when there is nothing to carry: not
// paired, no AutoTune there, a frozen lane (its sound is a rendered file), a Detune that
// follows an automation curve on either lane (or is about to: a track in write mode), or a
// multiplayer session (a person holds one track at a time, so the other lane's change would
// never reach the other Mac).
te::Plugin* MoshOps::linkedDetuneTuner (te::AudioTrack& track, te::Plugin& plugin,
                                        const te::AutomatableParameter& param)
{
    if (param.paramID != "detune" || dynamic_cast<MoshAutoTunePlugin*> (&plugin) == nullptr
        || lockManager_.isActive() || param.hasAutomationPoints()
        || track.automationMode.get() == te::AutomationMode::write)
        return nullptr;
    auto* partner = loopPairPartner (track);
    return partner == nullptr || partner->state.hasProperty (ids::moshFrozen) ? nullptr : steadyDetuneTuner (*partner);
}

// A new AutoTune on one lane of the pair (a preset applied, or AutoTune added by hand)
// starts where the other lane's is. Reading the other lane needs no lock and is right for a
// frozen one too: that is the Detune its file was rendered at.
std::optional<float> MoshOps::pairDetune (te::AudioTrack& track)
{
    auto* partner = loopPairPartner (track);
    auto* tuner = partner != nullptr ? steadyDetuneTuner (*partner) : nullptr;
    if (tuner == nullptr)
        return {};
    return tuner->getAutomatableParameterByID ("detune")->getCurrentValue();
}

juce::var MoshOps::cmdSetPluginParam (const juce::var& args)
{
    if (const auto gestureError = gestureArgError (args); gestureError.isNotEmpty())
        return errResult ("set_plugin_param", gestureError);
    const auto gesture = args.getProperty ("gesture", var()).toString();
    const auto trackId = args.getProperty ("trackId", var()).toString();
    auto* plugin = findPlugin (trackId, (int) args.getProperty ("index", -1));
    if (plugin == nullptr) return errResult ("set_plugin_param", "no plugin");
    const int pi = (int) args.getProperty ("paramIndex", -1);
    if (pi < 0 || pi >= plugin->getNumAutomatableParameters())
        return errResult ("set_plugin_param", "bad paramIndex");

    auto param = plugin->getAutomatableParameter (pi);
    const float norm = juce::jlimit (0.0f, 1.0f, (float) (double) args.getProperty ("value", 0.0));
    const float raw  = param->valueRange.convertFrom0to1 (norm);
    auto* track = findTrack (trackId);   // resolved once — also gates G10 write-mode capture below

    // A drag that carries one `gesture` id joins the transaction its first call opened
    // (one undo step for the whole drag); without a gesture this is beginTxn.
    if (! joinGestureTxn (gesture))
        beginTxn ("set_plugin_param");
    // G14-class fix — see SetPluginParamValueAction's comment. param->setParameter() directly
    // left AutomatableParameter::currentValue (and thus the snapshot's params[].value) stale
    // after undo; replaying through a custom UndoableAction keeps it correct both ways.
    // The action re-resolves the parameter by (pluginItemId,paramIndex) at apply time rather
    // than holding this reference — see its comment for the remove_plugin UAF this avoids.
    undoManager().perform (new SetPluginParamValueAction (*param, pi, raw));
    // The vocal pair's other lane, in the same transaction: one undo takes both back.
    te::AudioTrack* linkedTrack = nullptr;
    if (track != nullptr)
        if (auto* tuner = linkedDetuneTuner (*track, *plugin, *param))
        {
            linkedTrack = loopPairPartner (*track);
            // The value this lane settled on (whole cents), and only when it differs. Both
            // are the same plugin type, so the parameter index is the same.
            auto other = tuner->getAutomatableParameter (pi);
            if (const auto settled = param->getCurrentValue(); other->getCurrentValue() != settled)
                undoManager().perform (new SetPluginParamValueAction (*other, pi, settled));
        }
    // G10 — parameter automation RECORDING (v0): when the owning track is armed `write`,
    // capture a point at the current transport position in the SAME transaction, so one
    // undo reverts the value AND the point together. Deliberately gated on automationMode
    // alone, NOT transport.isPlaying() — see docs/superpowers/specs/2026-07-17-
    // g10-automation-record.md §1 for why (headless --selftest never opens an audio device,
    // so a playing-transport gate would be untestable there). touch/latch are accepted by
    // set_track_automation_mode but inert here in v0 (Phase 2).
    if (track != nullptr && track->automationMode.get() == te::AutomationMode::write)
    {
        const auto posSec = eng.edit().getTransport().getPosition().inSeconds();
        param->getCurve().addPoint (tracktion::TimePosition::fromSeconds (posSec), raw, 0.0f, &undoManager());
    }
    noteGestureTxn (gesture);
    logLine ("set_plugin_param", args, true, {}, true);
    // Scoped — param tweaks are the other rapid-fire case. A param that changes plugin
    // LATENCY leaves the session PDC readout briefly stale (self-corrects on the next
    // structural edit); the arrangement is unaffected. Group-track plugins → full.
    if (track != nullptr) emitTrackPatch (*track);
    else emitSnapshotInvalidated();
    reactiveTouchTrack (trackId);   // Phase 3 — param change → re-bounce
    if (linkedTrack == nullptr)
        return okResult ("set_plugin_param");
    const auto linkedId = linkedTrack->itemID.toString();
    emitTrackPatch (*linkedTrack);
    reactiveTouchTrack (linkedId);
    auto* data = new DynamicObject();
    data->setProperty ("linkedTrackId", linkedId);
    return okResult ("set_plugin_param", var (data));
}

juce::var MoshOps::cmdSetPluginState (const juce::var& args)
{
    static const juce::String name ("set_plugin_state");
    if (const auto gestureError = gestureArgError (args); gestureError.isNotEmpty())
        return errResult (name, gestureError);
    const auto gesture = args.getProperty ("gesture", var()).toString();
    const auto trackId = args.getProperty ("trackId", var()).toString();
    auto* plugin = findPlugin (trackId, (int) args.getProperty ("index", -1));
    if (plugin == nullptr) return errResult (name, "no plugin");

    const auto type = effectiveBuiltinType (*plugin);
    const auto key = args.getProperty ("key", var()).toString();
    const auto* spec = pluginstate::find (type, key);
    if (spec == nullptr)
    {
        const auto keys = pluginstate::keysFor (type);
        return errResult (name, "key '" + key + "' is not a state key of " + type
                                    + (keys.isEmpty() ? juce::String (" (it has none)")
                                                      : " (allowed: " + keys.joinIntoString (", ") + ")"));
    }
    // A key of the type that THIS plugin object cannot hold: the low/high-pass slope on a
    // plain te::LowPassPlugin (Mosh's subclass was not registered first). The snapshot
    // omits it there too (describe skips a void read).
    if (pluginstate::read (*plugin, *spec).isVoid())
        return errResult (name, "this " + type + " cannot set '" + key + "'");
    if (! args.hasProperty ("value"))
        return errResult (name, "missing value");
    var applied;
    juce::String error;
    if (! pluginstate::coerce (*spec, args.getProperty ("value", var()), applied, error))
        return errResult (name, error);

    // Same value as now: nothing to change, so this is not an edit. No transaction is
    // opened, so an open gesture window (another call's drag) is NOT ended by it; the
    // JSONL line says undoable:false; nothing is re-bounced. (An empty transaction would
    // be harmless to undo itself: JUCE's beginNewTransaction is lazy and CachedValue
    // performs nothing for an equal value.)
    const bool same = pluginstate::isNoChange (*plugin, *spec, applied);
    auto* track = findTrack (trackId);
    // A no-change call of the open drag (the UI keeps sending a value clamped at the end of
    // the range) still counts as activity: it keeps the window from going idle.
    if (same && gesture.isNotEmpty() && gesture == gestureId_ && gestureInhibitor_ != nullptr)
        gestureLastCallMs_ = juce::Time::getMillisecondCounter();
    if (! same)
    {
        if (! joinGestureTxn (gesture))
            beginTxn ("set_plugin_state");
        // Through the Edit's UndoManager: a ValueTree property action, which undo/redo
        // replays and the CachedValue follows (these keys drive no parameter). A 4OSC voice
        // mode is wrapped in resyncs so its undo/redo reallocate for the right mode
        // (ResyncFourOscVoicesAction).
        auto* fourOsc = juce::String (spec->key) == "voiceMode" ? dynamic_cast<te::FourOscPlugin*> (plugin) : nullptr;
        if (fourOsc != nullptr) undoManager().perform (new ResyncFourOscVoicesAction (*fourOsc));
        pluginstate::write (*plugin, *spec, applied, &undoManager());
        if (fourOsc != nullptr) undoManager().perform (new ResyncFourOscVoicesAction (*fourOsc));
        noteGestureTxn (gesture);
    }
    logLine (name, args, true, {}, ! same);
    if (track != nullptr) emitTrackPatch (*track);
    else emitSnapshotInvalidated();
    if (! same)
        reactiveTouchTrack (trackId);   // a state change alters the bounce like a param does

    auto* data = new DynamicObject();
    data->setProperty ("key", key);
    data->setProperty ("value", pluginstate::read (*plugin, *spec));
    return okResult (name, var (data));
}

juce::var MoshOps::cmdBypassPlugin (const juce::var& args)
{
    auto* plugin = findPlugin (args.getProperty ("trackId", var()).toString(),
                               (int) args.getProperty ("index", -1));
    if (plugin == nullptr) return errResult ("bypass_plugin", "no plugin");
    const bool bypassed = (bool) args.getProperty ("bypassed", false);
    beginTxn ("bypass_plugin");
    plugin->setEnabled (! bypassed);          // enabled == not bypassed
    logLine ("bypass_plugin", args, true, {}, true);
    emitSnapshotInvalidated();
    reactiveTouchTrack (args.getProperty ("trackId", var()).toString());   // Phase 3 — bypass changes the bounce
    return okResult ("bypass_plugin");
}

// ─────────────────────────────────────────────────────────────────────────────
// Master-bus plugins — hosts plugins (limiter, bus EQ, …) on the master output via
// getMasterPluginList(), mirroring the per-track commands above one level up (no
// trackId; findMasterPlugin()/masterVisibleBoundary() stand in for findPlugin() +
// the track's pluginList). See docs/02_MOSHOPS_CONTRACT.md for the full contract.

// The master bus holds maxNumMasterPlugins - 1 VISIBLE plugins: MoshEngineBehaviour's
// getEditLimits adds one slot for the internal spectral tap, and that slot stays the tap's
// whether or not it exists yet (a fifth visible plugin loaded before the first Play would
// leave ensureMasterSpectralTap no room). Asked BEFORE beginTxn, so a full bus opens no
// transaction (G14): the Master row makes this reachable by mouse.
bool MoshOps::masterBusFull()
{
    const int limit = eng.engine().getEngineBehaviour().getEditLimits().maxNumMasterPlugins;
    return masterVisibleBoundary() >= limit - 1
        || eng.edit().getMasterPluginList().size() >= limit;
}

juce::var MoshOps::cmdLoadMasterPlugin (const juce::var& args)
{
    // A2 — persist any unsaved work BEFORE an op that can crash the process in-place
    // (hosting a third-party VST3/AU is the #1 in-process-teardown crash), same as
    // cmdLoadPlugin.
    eng.saveIfDirty();
    const auto pluginId = args.getProperty ("pluginId", var()).toString();
    juce::PluginDescription desc;
    if (! pluginHost.findDescription (pluginId, desc))
        return errResult ("load_master_plugin", "unknown plugin: " + pluginId);
    if (masterBusFull())
        return errResult ("load_master_plugin", "master bus is full");

    beginTxn ("load_master_plugin");
    // Same PluginCache path as cmdLoadPlugin — the inserted plugin IS the one we hold.
    // The create cannot move above beginTxn: a new plugin writes its defaults (`enabled`,
    // `remapOnTempoChange`) through the Edit's UndoManager, so creating first would fold
    // them into the PREVIOUS command's undo step. A null here has performed nothing, and
    // JUCE opens the action set lazily, so the refusal still leaves no undo step.
    auto plugin = eng.edit().getPluginCache().createNewPlugin (te::ExternalPlugin::xmlTypeName, desc);
    if (plugin == nullptr) return errResult ("load_master_plugin", "create failed");

    auto& list = eng.edit().getMasterPluginList();
    const int boundary = masterVisibleBoundary();
    int index = (int) args.getProperty ("index", -1);
    if (index < 0 || index > boundary) index = boundary;   // append before any internal tap
    list.insertPlugin (plugin, index, nullptr);
    if (auto* ext = dynamic_cast<te::ExternalPlugin*> (plugin.get()))
        sidechain::disableUnroutedInputs (*ext);   // no silent key input (SidechainBuses.h)

    // PluginList::insertPlugin SILENTLY no-ops (returns without inserting, no
    // exception) once te::EditLimits::maxNumMasterPlugins is hit — the internal
    // spectral tap (see MoshEngineBehaviour::getEditLimits()'s comment) counts
    // against that same cap, so this can legitimately trip even though it never
    // could before the tap existed. Report it as a clean error instead of an "ok"
    // result describing a plugin that was never actually added (indexOf would be -1).
    if (list.indexOf (plugin.get()) < 0)
        return errResult ("load_master_plugin", "master bus is full");
    synchronisePlaybackGraph();

    auto* data = new DynamicObject();
    data->setProperty ("index", list.indexOf (plugin.get()));
    data->setProperty ("name", plugin->getName());
    if (auto* ext = dynamic_cast<te::ExternalPlugin*> (plugin.get()))
        addExternalPluginMetadata (*data, *ext);
    logLine ("load_master_plugin", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("load_master_plugin", var (data));
}

juce::var MoshOps::cmdLoadMasterBuiltin (const juce::var& args)
{
    eng.saveIfDirty();   // A2 — pre-risky-op save (recovery point if instantiation crashes)
    const auto type = args.getProperty ("type", var()).toString();
    const auto* spec = findBuiltin (type);
    if (spec == nullptr) return errResult ("load_master_builtin", "unknown builtin: " + type);
    if (masterBusFull())
        return errResult ("load_master_builtin", "master bus is full");

    beginTxn ("load_master_builtin");
    // Same cache path as cmdLoadMasterPlugin/cmdLoadBuiltin. See cmdLoadBuiltin's
    // comment — "highpass" creates as "lowpass" and is then flipped into high-pass mode.
    // (The create stays below beginTxn for the reason given in cmdLoadMasterPlugin.)
    auto plugin = eng.edit().getPluginCache().createNewPlugin (builtinCreationXmlType (type), {});
    if (plugin == nullptr) return errResult ("load_master_builtin", "create failed: " + type);
    if (type == "highpass")
    {
        if (auto* lp = dynamic_cast<te::LowPassPlugin*> (plugin.get()))
        {
            // Same in-transaction CachedValue assignment as cmdLoadBuiltin — and the
            // same parameter write, for the same reason (the filter reads the parameter).
            lp->mode = "highpass";
            lp->frequencyValue = 180.0f;
            lp->frequency->setParameter (180.0f, juce::sendNotification);
        }
    }
    applyNewInsertDefaults (*plugin, type);

    auto& list = eng.edit().getMasterPluginList();
    const int boundary = masterVisibleBoundary();
    int index = (int) args.getProperty ("index", -1);
    if (index < 0 || index > boundary) index = boundary;   // append before any internal tap
    list.insertPlugin (plugin, index, nullptr);

    // See the identical guard + comment in cmdLoadMasterPlugin — insertPlugin can
    // silently no-op once maxNumMasterPlugins is hit (the internal tap counts against
    // it too); turn that into a clean error rather than a bogus "ok".
    if (list.indexOf (plugin.get()) < 0)
        return errResult ("load_master_builtin", "master bus is full");
    synchronisePlaybackGraph();

    auto* data = new DynamicObject();
    data->setProperty ("index", list.indexOf (plugin.get()));
    data->setProperty ("name", effectiveBuiltinName (*plugin));
    data->setProperty ("type", type);
    data->setProperty ("isInstrument", spec->isInstrument);
    logLine ("load_master_builtin", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("load_master_builtin", var (data));
}

juce::var MoshOps::cmdRemoveMasterPlugin (const juce::var& args)
{
    eng.saveIfDirty();   // A2 — pre-risky-op save (plugin teardown can crash in-process)
    auto* plugin = findMasterPlugin ((int) args.getProperty ("index", -1));
    if (plugin == nullptr) return errResult ("remove_master_plugin", "no plugin");
    const te::Plugin::Ptr held = plugin;
    beginTxn ("remove_master_plugin");
    removeThenCloseEditor (*held);
    logLine ("remove_master_plugin", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("remove_master_plugin");
}

juce::var MoshOps::cmdReorderMasterPlugin (const juce::var& args)
{
    const int from = (int) args.getProperty ("index", -1);
    const int to   = (int) args.getProperty ("toIndex", -1);
    auto& list = eng.edit().getMasterPluginList();
    auto plugins = list.getPlugins();
    if (from < 0 || from >= masterVisibleBoundary()) return errResult ("reorder_master_plugin", "bad index");

    te::Plugin::Ptr p = plugins[from];
    // Decided BEFORE the transaction, in post-removal indices (one fewer visible plugin):
    // clamp INSIDE the visible prefix so an out-of-range toIndex lands before any internal
    // tap, never after it (insertPlugin's raw out-of-range clamp would append past the tap
    // and break its "sees the final output" invariant). Negative clamps to the FRONT (0),
    // too-large to the END — e.g. a "move earlier" on the first plugin sends toIndex -1 and
    // stays at 0, it does not wrap to the end.
    const int last = masterVisibleBoundary() - 1;
    const int dest = juce::jlimit (0, last, to);
    auto* data = new DynamicObject();
    data->setProperty ("toIndex", dest);
    // The position it already has: nothing to move, so no transaction (as reorder_plugin).
    if (dest == from)
    {
        data->setProperty ("moved", false);
        logLine ("reorder_master_plugin", args, true, {}, false);
        return okResult ("reorder_master_plugin", var (data));
    }
    beginTxn ("reorder_master_plugin");
    p->removeFromParent();
    list.insertPlugin (p, dest, nullptr);
    synchronisePlaybackGraph();
    data->setProperty ("moved", true);
    logLine ("reorder_master_plugin", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("reorder_master_plugin", var (data));
}

juce::var MoshOps::cmdSetMasterPluginParam (const juce::var& args)
{
    if (const auto gestureError = gestureArgError (args); gestureError.isNotEmpty())
        return errResult ("set_master_plugin_param", gestureError);
    const auto gesture = args.getProperty ("gesture", var()).toString();
    auto* plugin = findMasterPlugin ((int) args.getProperty ("index", -1));
    if (plugin == nullptr) return errResult ("set_master_plugin_param", "no plugin");
    const int pi = (int) args.getProperty ("paramIndex", -1);
    if (pi < 0 || pi >= plugin->getNumAutomatableParameters())
        return errResult ("set_master_plugin_param", "bad paramIndex");

    auto param = plugin->getAutomatableParameter (pi);
    const float norm = juce::jlimit (0.0f, 1.0f, (float) (double) args.getProperty ("value", 0.0));
    const float raw  = param->valueRange.convertFrom0to1 (norm);

    // A drag that carries one `gesture` id joins the transaction its first call opened, as
    // set_plugin_param does: the Master row's dials and sliders are one undo step per drag.
    if (! joinGestureTxn (gesture))
        beginTxn ("set_master_plugin_param");
    // Same undo-correct replay action cmdSetPluginParam uses — resolve() keys off the
    // plugin's stable EditItemID via the Edit's PluginCache, not a track, so it works
    // unchanged for a master-bus plugin (see the action's comment above for why).
    undoManager().perform (new SetPluginParamValueAction (*param, pi, raw));
    noteGestureTxn (gesture);
    logLine ("set_master_plugin_param", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("set_master_plugin_param");
}

juce::var MoshOps::cmdBypassMasterPlugin (const juce::var& args)
{
    auto* plugin = findMasterPlugin ((int) args.getProperty ("index", -1));
    if (plugin == nullptr) return errResult ("bypass_master_plugin", "no plugin");
    const bool bypassed = (bool) args.getProperty ("bypassed", false);
    beginTxn ("bypass_master_plugin");
    plugin->setEnabled (! bypassed);          // enabled == not bypassed
    logLine ("bypass_master_plugin", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("bypass_master_plugin");
}

juce::var MoshOps::cmdOpenMasterPluginEditor (const juce::var& args)
{
    auto* plugin = findMasterPlugin ((int) args.getProperty ("index", -1));
    if (plugin == nullptr) return errResult ("open_master_plugin_editor", "no plugin");
    const bool contextActiveBefore = eng.edit().getTransport().getCurrentPlaybackContext() != nullptr;
    if (eng.hasAudio())
        eng.ensurePlaybackContext();
    const bool contextActiveAfter = eng.edit().getTransport().getCurrentPlaybackContext() != nullptr;
    pluginHost.openEditor (*plugin,
        [this] (te::AutomatableParameter& parameter, float before, float after)
        {
            return mirrorMasterEditorParameter (parameter, before, after);
        }); // opening is not undoable; parameter changes traverse set_master_plugin_param
    logLine ("open_master_plugin_editor", args, true, {}, false);
    auto* data = new DynamicObject();
    data->setProperty ("audioEnabled", eng.hasAudio());
    data->setProperty ("playbackContextActiveBefore", contextActiveBefore);
    data->setProperty ("playbackContextActive", contextActiveAfter);
    data->setProperty ("plugin", plugin->getName());
    return okResult ("open_master_plugin_editor", var (data));
}

// ─────────────────────────────────────────────────────────────────────────────
// INS-005 — plugin scan & management. These mutate the plugin CATALOG, not the
// Edit, so they are NON-undoable (no Tracktion transaction); get_plugin_blocklist
// is read-only (no log). The catalog is a query (list_plugins) outside snapshot()
// — scan progress rides on transient 'plugin_scan_progress' events, never the
// snapshot (swappable-seam discipline).
// ─────────────────────────────────────────────────────────────────────────────
juce::var MoshOps::cmdRescanPlugins (const juce::var& args)
{
    // SCAN GUARD (tier wall): plugin scanning must NEVER reach the generative service.
    // This handler drives ONLY pluginHost.rescan (VST3/AU cataloging via the JUCE
    // PluginManager) — it never calls jobManager.ensureServiceRunning, so a rescan can
    // never spawn or warm the SA3 service (the service is lazy: only cmdRenderLayer /
    // cmdListColors start it). If a deep-scan CLI entry is ever added, it must early-
    // return before MoshOps is constructed and force MOSH_ENABLE_SA3=0 for that process.
    const auto format = args.getProperty ("format", "all").toString();   // "vst3" | "au" | "all"
    const bool clearFirst = (bool) args.getProperty ("clearFirst", false);
    const bool includeVST3 = (format == "vst3" || format == "all");
    // AU is the slow/risky path: only when requested AND opted in (so --selftest,
    // which never sets MOSH_SCAN_AU, performs no AU sweep). VST3-only rescans are
    // always allowed.
    //
    // AUD-SCAN — `allowAU` is the per-call opt-in the UI passes when the user ticks
    // "Include Audio Units". Before it existed, MOSH_SCAN_AU was the ONLY way in and it
    // is set in exactly one place in the tree (Main.cpp, for --scan-plugins-deep), so a
    // user running the shipped app could never catalog an AudioUnit: no button, setting,
    // or command reached this branch. On a Mac — where a large share of instruments are
    // AU-only — that reads as "Mosh can't see my plugins".
    // Hermeticity is preserved by construction: --selftest passes format:"vst3"
    // explicitly and never passes allowAU, so it still performs no AU sweep.
    // Cold-start (PluginHost::initialise) stays env-only on purpose — first launch must
    // remain fast and safe; the user opts in afterwards from the plugin browser.
    const bool auOptedIn = (bool) args.getProperty ("allowAU", false)
                        || SystemStats::getEnvironmentVariable ("MOSH_SCAN_AU", {}) == "1";
    const bool includeAU = (format == "au" || format == "all") && auOptedIn;

    // Never answer an explicit AU request with a silent success. The old code fell into
    // the VST3-only branch below and returned status:"done" with a count, so a caller
    // that asked for AU was told it had scanned — the failure mode that hid this gap.
    if (format == "au" && ! includeAU)
        return errResult ("rescan_plugins",
                          juce::String (juce::CharPointer_UTF8 ("Audio Unit scanning is off \xe2\x80\x94 pass allowAU:true (or set MOSH_SCAN_AU=1)")));

    // wait:true keeps the legacy cheap VST3 pre-pass for an AU sweep. deepVst3:true
    // instead keeps module loading in the isolated worker, even when AU stays off.
    // AU cataloging ALWAYS runs on a background thread because
    // JUCE's AudioPluginFormat::createInstanceFromDescription marshals component
    // instantiation back to the message thread — a hanging AU stalls the UI with no
    // per-component timeout.  Only CRASHes are recovered via the dead-mans-pedal;
    // a HANG requires a forced app restart.  Never call the AU sweep synchronously
    // on the message thread.
    const bool wait = (bool) args.getProperty ("wait", false);
    const bool deepVST3 = (bool) args.getProperty ("deepVst3", false);
    const auto scanPlan = planPluginScan (clearFirst, includeVST3, includeAU, wait, deepVST3);
    if (scanPlan.runSynchronously)
    {
        // VST3-only (or no formats): fast + safe, run synchronously.
        const int total = pluginHost.rescan (clearFirst, includeVST3, false);
        logLine ("rescan_plugins", args, true, {}, false);   // non-undoable catalog op
        emitSnapshotInvalidated();
        auto* d = new DynamicObject();
        d->setProperty ("status", "done");
        d->setProperty ("count", total);
        return okResult ("rescan_plugins", var (d));
    }
    if (scanPlan.preScanVST3)
    {
        // wait:true with AU requested: do the VST3 part inline, THEN kick off the
        // AU sweep on a background thread and return "scanning" to the caller.
        // (Keeping the message-thread VST3 result gives the caller a useful count
        // while the AU sweep is in progress.)
        pluginHost.rescan (clearFirst, true, false);
    }

    // Async deep VST3 and/or AU rescan — mirror cmdRenderLayer: do the slow work on
    // a background std::thread, marshal the result back to the message thread.
    //
    // FIT-003 — arm the live progress sampler BEFORE spawning the scan thread (message
    // thread only; see timerCallback()) so the UI gets periodic running-count events
    // for the whole sweep, not just this start/done pair.
    scanSampling_  = true;
    scanFormat_    = format;
    scanStartMs_   = Time::getMillisecondCounterHiRes();
    lastScanCount_ = -1;
    emit ("plugin_scan_progress", makeScanProgressPayload (format, /*count=*/0, /*done=*/false, 0));
    // The pure plan keeps an optional legacy VST3 pre-pass and the async format flags
    // mutually consistent. In particular, Pro Tools' deep VST3 request reaches this
    // worker with asyncIncludeAU=false.
    std::thread ([this, scanPlan, format]
    {
        // slowVST3=true: this is the deep, module-loading sweep on a BACKGROUND thread
        // (never the message thread) — engage Tracktion's out-of-process scanner + the
        // hang watchdog so a plugin that hangs the child (e.g. a WaveShell on the user's
        // conflicting Waves install) gets killed → blocklisted → skipped, and the catalog
        // is checkpointed mid-sweep so a kill keeps the progress so far.
        const auto blocklistBefore = pluginHost.blocklist();
        const int total = pluginHost.rescan (scanPlan.asyncClearFirst,
                                             scanPlan.asyncIncludeVST3,
                                             scanPlan.asyncIncludeAU,
                                             scanPlan.asyncSlowVST3);
        const auto quarantined = newlyQuarantinedPluginNames (blocklistBefore,
                                                               pluginHost.blocklist());
        juce::MessageManager::callAsync ([this, total, format, quarantined]
        {
            const int elapsed = (int) (Time::getMillisecondCounterHiRes() - scanStartMs_);
            scanSampling_ = false;   // stop the timerCallback() sampler before the terminal emit
            emit ("plugin_scan_progress", makeScanProgressPayload (
                format, total, /*done=*/true, elapsed, quarantined));
            emitSnapshotInvalidated();
        });
    }).detach();

    logLine ("rescan_plugins", args, true, {}, false);
    auto* d = new DynamicObject();
    d->setProperty ("status", "scanning");
    return okResult ("rescan_plugins", var (d));
}

juce::var MoshOps::cmdGetPluginBlocklist (const juce::var&)
{
    // READ-ONLY (no log/transaction) — modelled on cmdListAudioDevices.
    // The blacklist stores fileOrIdentifier strings (file paths for VST3,
    // "AudioUnit:..." for AU).  For each entry we try to present the UI-facing
    // idFor() form if the entry is still resolvable via the catalog; otherwise we
    // fall back to the raw fileOrIdentifier so the caller can see what was blocked.
    juce::Array<var> entries;
    auto rawIds = pluginHost.blocklist();
    // Use the unfiltered type list for the reverse-mapping: available() now filters
    // blocked entries, so blocked plugins would be invisible to the lookup.
    const auto allTypes = eng.engine().getPluginManager().knownPluginList.getTypes();

    for (auto& rawId : rawIds)
    {
        // Try to find a matching description in the full type catalog (including
        // blocked entries) to map rawId -> UI-facing idFor() form.
        String uiId = rawId;   // default: show the raw key
        for (auto& d : allTypes)
        {
            if (d.fileOrIdentifier == rawId)
            {
                uiId = PluginHost::idFor (d);
                break;
            }
        }
        auto* o = new DynamicObject();
        o->setProperty ("id",    uiId);
        o->setProperty ("rawId", rawId);   // the actual blacklist key, for debugging
        // FIT-003 — PluginHost now records WHY each entry was blocked: "crash_or_hang"
        // for a dead-mans-pedal auto-quarantine (the scan crashed or hung loading it),
        // "manual" for an explicit block_plugin call. Entries blocked before this
        // tracking existed (or a fresh manual block missing the tag) default to
        // "manual" — the safe assumption absent contrary evidence.
        const auto reason = pluginHost.blockReasonFor (rawId);
        o->setProperty ("reason", reason.isNotEmpty() ? reason : juce::String ("manual"));
        entries.add (var (o));
    }
    auto* data = new DynamicObject();
    data->setProperty ("blocklist", entries);
    return okResult ("get_plugin_blocklist", var (data));
}

juce::var MoshOps::cmdClearPluginBlocklist (const juce::var& args)
{
    pluginHost.clearBlocklist();
    logLine ("clear_plugin_blocklist", args, true, {}, false);   // catalog op, not undoable
    emitSnapshotInvalidated();
    return okResult ("clear_plugin_blocklist");
}

juce::var MoshOps::cmdUnblockPlugin (const juce::var& args)
{
    const auto id = args.getProperty ("pluginId", var()).toString();
    if (id.isEmpty())
        return errResult ("unblock_plugin", "missing pluginId");
    if (! pluginHost.unblockPlugin (id))
        return errResult ("unblock_plugin", "plugin is not quarantined");

    logLine ("unblock_plugin", args, true, {}, false);   // catalog op, not undoable
    emitSnapshotInvalidated();
    return okResult ("unblock_plugin");
}

juce::var MoshOps::cmdBlockPlugin (const juce::var& args)
{
    const auto id = args.getProperty ("pluginId", var()).toString();
    if (id.isEmpty()) return errResult ("block_plugin", "missing pluginId");

    // The incoming pluginId is the UI-facing identifier (e.g. "VST3-Serum") produced
    // by idFor()/te::createIdentifierString.  The JUCE blacklist is keyed on
    // PluginDescription.fileOrIdentifier (a file path for VST3, an "AudioUnit:..."
    // string for AU).  We must resolve the UI id -> fileOrIdentifier before blocking,
    // otherwise the key is wrong and the block has no effect on future scans.
    juce::PluginDescription desc;
    if (pluginHost.findDescription (id, desc))
    {
        // Found in the live catalog: block by the format-native key (fileOrIdentifier).
        // available() filters blocked entries, so this plugin disappears from
        // list_plugins immediately without needing to remove it from the type list
        // (the type list is the persistent catalog; the blacklist is the gate).
        pluginHost.blockPlugin (desc.fileOrIdentifier);
    }
    else
    {
        // Not in the catalog. The caller may be passing a raw fileOrIdentifier or
        // an "AudioUnit:..." id directly.  Accept it as-is so AU crash-recovery and
        // pre-emptive blocks still work, but a bogus id is harmless (empty blacklist
        // entries do nothing).
        if (id.contains ("/") || id.startsWith ("AudioUnit:") || id.startsWith ("VST3:"))
            pluginHost.blockPlugin (id);
        else
            return errResult ("block_plugin", "pluginId not found in catalog and does not look like a raw identifier");
    }

    logLine ("block_plugin", args, true, {}, false);             // catalog op, not undoable
    emitSnapshotInvalidated();
    return okResult ("block_plugin");
}

juce::var MoshOps::cmdAddAutomationPoint (const juce::var& args)
{
    auto* param = findParam (args.getProperty ("trackId", var()).toString(),
                             (int) args.getProperty ("pluginIndex", -1),
                             (int) args.getProperty ("paramIndex", -1));
    if (param == nullptr) return errResult ("add_automation_point", "no such parameter");
    const double t = juce::jmax (0.0, (double) args.getProperty ("time", 0.0));
    const float norm = juce::jlimit (0.0f, 1.0f, (float) (double) args.getProperty ("value", 0.0));
    beginTxn ("add_automation_point");
    const int idx = param->getCurve().addPoint (tracktion::TimePosition::fromSeconds (t),
                                                 param->valueRange.convertFrom0to1 (norm), 0.0f, &undoManager());
    logLine ("add_automation_point", args, true, {}, true);
    emitSnapshotInvalidated();
    auto* data = new DynamicObject(); data->setProperty ("pointIndex", idx);
    return okResult ("add_automation_point", var (data));
}

juce::var MoshOps::cmdRemoveAutomationPoint (const juce::var& args)
{
    auto* param = findParam (args.getProperty ("trackId", var()).toString(),
                             (int) args.getProperty ("pluginIndex", -1),
                             (int) args.getProperty ("paramIndex", -1));
    if (param == nullptr) return errResult ("remove_automation_point", "no such parameter");
    auto& curve = param->getCurve();
    const int idx = (int) args.getProperty ("pointIndex", -1);
    if (idx < 0 || idx >= curve.getNumPoints()) return errResult ("remove_automation_point", "bad pointIndex");
    beginTxn ("remove_automation_point");
    curve.removePoint (idx, &undoManager());
    logLine ("remove_automation_point", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("remove_automation_point");
}

juce::var MoshOps::cmdSetAutomationPoint (const juce::var& args)
{
    // Move a point: remove + re-add at the new (time, value).
    auto* param = findParam (args.getProperty ("trackId", var()).toString(),
                             (int) args.getProperty ("pluginIndex", -1),
                             (int) args.getProperty ("paramIndex", -1));
    if (param == nullptr) return errResult ("set_automation_point", "no such parameter");
    auto& curve = param->getCurve();
    const int idx = (int) args.getProperty ("pointIndex", -1);
    if (idx < 0 || idx >= curve.getNumPoints()) return errResult ("set_automation_point", "bad pointIndex");

    const double t = juce::jmax (0.0, (double) args.getProperty ("time", curve.getPointTime (idx).inSeconds()));
    const float norm = juce::jlimit (0.0f, 1.0f,
        (float) (double) args.getProperty ("value", param->valueRange.convertTo0to1 (curve.getPointValue (idx))));
    beginTxn ("set_automation_point");
    curve.removePoint (idx, &undoManager());
    const int newIdx = curve.addPoint (tracktion::TimePosition::fromSeconds (t),
                                       param->valueRange.convertFrom0to1 (norm), 0.0f, &undoManager());
    logLine ("set_automation_point", args, true, {}, true);
    emitSnapshotInvalidated();
    auto* data = new DynamicObject(); data->setProperty ("pointIndex", newIdx);
    return okResult ("set_automation_point", var (data));
}

juce::var MoshOps::cmdClearAutomation (const juce::var& args)
{
    auto* param = findParam (args.getProperty ("trackId", var()).toString(),
                             (int) args.getProperty ("pluginIndex", -1),
                             (int) args.getProperty ("paramIndex", -1));
    if (param == nullptr) return errResult ("clear_automation", "no such parameter");
    beginTxn ("clear_automation");
    param->getCurve().clear (&undoManager());
    logLine ("clear_automation", args, true, {}, true);
    emitSnapshotInvalidated();
    return okResult ("clear_automation");
}

// ─────────────────────────────────────────────────────────────────────────────
// G10 — parameter automation RECORDING (v0). set_track_automation_mode arms/disarms
// the record mode on a TRACK (not a single parameter — every automatable param on the
// track is captured while write-armed); write_automation_curve bulk-authors a curve in
// one undoable step. See docs/superpowers/specs/2026-07-17-g10-automation-record.md.
// ─────────────────────────────────────────────────────────────────────────────
juce::var MoshOps::cmdSetTrackAutomationMode (const juce::var& args)
{
    const auto trackId = args.getProperty ("trackId", var()).toString();
    auto* track = findTrack (trackId);
    if (track == nullptr) return errResult ("set_track_automation_mode", "no track");

    const auto parsed = parseAutomationRecordMode (args.getProperty ("mode", var()).toString());
    if (! parsed.ok) return errResult ("set_track_automation_mode", parsed.error);

    te::AutomationMode engineMode = te::AutomationMode::read;
    switch (parsed.mode)
    {
        case AutomationRecordMode::read:  engineMode = te::AutomationMode::read;  break;
        case AutomationRecordMode::touch: engineMode = te::AutomationMode::touch; break;
        case AutomationRecordMode::latch: engineMode = te::AutomationMode::latch; break;
        case AutomationRecordMode::write: engineMode = te::AutomationMode::write; break;
    }

    beginTxn ("set_track_automation_mode");
    // Track::automationMode is a CachedValue<AutomationMode> already referTo()'d against
    // the real Edit UndoManager (tracktion_Track.cpp) — a plain assignment is undo-correct
    // on its own; no custom UndoableAction needed (unlike the value-write bug fixed above).
    track->automationMode = engineMode;
    logLine ("set_track_automation_mode", args, true, {}, true);
    emitTrackPatch (*track);
    return okResult ("set_track_automation_mode");
}

juce::var MoshOps::cmdWriteAutomationCurve (const juce::var& args)
{
    const auto trackId     = args.getProperty ("trackId", var()).toString();
    const int  pluginIndex = (int) args.getProperty ("pluginIndex", -1);
    const int  paramIndex  = (int) args.getProperty ("paramIndex", -1);
    auto* param = findParam (trackId, pluginIndex, paramIndex);
    if (param == nullptr) return errResult ("write_automation_curve", "no such parameter");

    const auto apply = args.getProperty ("apply", "replace").toString();
    if (apply != "replace" && apply != "merge")
        return errResult ("write_automation_curve", "apply must be \"replace\" or \"merge\"");

    // Validate the WHOLE point array BEFORE any mutation (DRM-002 discipline — a rejected
    // call leaves no empty/partial undo step).
    const auto parsed = parseAutomationCurvePoints (args.getProperty ("points", var()));
    if (! parsed.ok) return errResult ("write_automation_curve", parsed.error);

    AutomationCurveReplaceRangeResult replaceRange;
    if (apply == "replace")
    {
        replaceRange = parseAutomationCurveReplaceRange (args, parsed.points);
        if (! replaceRange.ok) return errResult ("write_automation_curve", replaceRange.error);
    }

    beginTxn ("write_automation_curve");
    auto& curve = param->getCurve();
    if (apply == "replace")
    {
        // The validated replacement window defaults to the new points' span, or includes
        // explicit old bounds when an editor moves an edge point. Pad its end because
        // removePointsInRegion is HALF-OPEN [start,end); without the sub-millisecond epsilon,
        // a point exactly at the final timestamp would survive and be duplicated.
        const auto rangeStart = tracktion::TimePosition::fromSeconds (replaceRange.start);
        const auto rangeEnd   = tracktion::TimePosition::fromSeconds (replaceRange.end + 0.0005);
        curve.removePointsInRegion (tracktion::TimeRange (rangeStart, rangeEnd), &undoManager());
    }
    for (const auto& p : parsed.points)
        curve.addPoint (tracktion::TimePosition::fromSeconds (p.t),
                        param->valueRange.convertFrom0to1 (p.v), p.curve, &undoManager());

    logLine ("write_automation_curve", args, true, {}, true);
    emitSnapshotInvalidated();
    auto* data = new DynamicObject();
    data->setProperty ("pointCount", (int) parsed.points.size());
    data->setProperty ("numPoints", curve.getNumPoints());
    return okResult ("write_automation_curve", var (data));
}

juce::var MoshOps::cmdOpenPluginEditor (const juce::var& args)
{
    const auto trackId = args.getProperty ("trackId", var()).toString();
    auto* plugin = findPlugin (trackId,
                               (int) args.getProperty ("index", -1));
    if (plugin == nullptr) return errResult ("open_plugin_editor", "no plugin");
    const bool contextActiveBefore = eng.edit().getTransport().getCurrentPlaybackContext() != nullptr;
    if (eng.hasAudio())
        eng.ensurePlaybackContext();
    const bool contextActiveAfter = eng.edit().getTransport().getCurrentPlaybackContext() != nullptr;
    pluginHost.openEditor (*plugin,
        [this, trackId] (te::AutomatableParameter& parameter, float before, float after)
        {
            return mirrorTrackEditorParameter (trackId, parameter, before, after);
        }); // opening is not undoable; parameter changes traverse set_plugin_param
    logLine ("open_plugin_editor", args, true, {}, false);
    auto* data = new DynamicObject();
    data->setProperty ("audioEnabled", eng.hasAudio());
    data->setProperty ("playbackContextActiveBefore", contextActiveBefore);
    data->setProperty ("playbackContextActive", contextActiveAfter);
    data->setProperty ("plugin", plugin->getName());
    return okResult ("open_plugin_editor", var (data));
}

// Native-editor callbacks deliberately author an ordinary parameter command. Keep these
// adapters next to the non-transactional open-editor handler rather than between two
// transaction-safe command handlers: the transaction-safety source audit derives each
// command span up to the next juce::var handler and must not attribute this adapter's
// nested execute() to set_plugin_param/set_master_plugin_param themselves.
bool MoshOps::mirrorTrackEditorParameter (const juce::String& trackId,
                                          te::AutomatableParameter& parameter,
                                          float before, float after)
{
    // perform()/undo()/redo() from the ordinary command path deliberately notify
    // parameter listeners so plugin UIs repaint. They are not fresh editor mutations.
    if (pluginParamReplayDepth > 0 || std::abs (before - after) <= 1.0e-7f)
        return true;

    auto restoreBefore = [&]
    {
        ScopedPluginParamReplay replay;
        parameter.setParameterWithoutUndo (
            parameter.getValueRange().clipValue (before), juce::dontSendNotification);
    };

    auto* track = findTrack (trackId);
    if (track == nullptr)
    {
        restoreBefore();
        return false;
    }

    auto plugins = track->pluginList.getPlugins();
    int pluginIndex = -1;
    int paramIndex = -1;
    te::Plugin* owner = nullptr;
    for (int i = 0; i < plugins.size(); ++i)
    {
        if ((paramIndex = indexOfParameter (*plugins[i], parameter)) >= 0)
        {
            pluginIndex = i;
            owner = plugins[i].get();
            break;
        }
    }
    if (owner == nullptr)
    {
        restoreBefore();
        return false;
    }

    const auto& range = parameter.getValueRange();
    auto* args = new DynamicObject();
    args->setProperty ("trackId", trackId);
    args->setProperty ("index", pluginIndex);
    args->setProperty ("pluginItemId", owner->itemID.toString());
    args->setProperty ("paramIndex", paramIndex);
    args->setProperty ("paramName", parameter.getParameterName());
    args->setProperty ("value", parameter.valueRange.convertTo0to1 (range.clipValue (after)));
    args->setProperty ("previousValue", parameter.valueRange.convertTo0to1 (range.clipValue (before)));
    args->setProperty ("source", "plugin_editor");

    // The editor already applied `after`. Rewind without notification, then feed the
    // desired value through the ordinary command so validation, lock ownership, undo,
    // automation-write capture, JSONL, events, multiplayer, and reactive re-rendering
    // are identical to every other plugin-parameter mutation.
    restoreBefore();
    auto* command = new DynamicObject();
    command->setProperty ("command", "set_plugin_param");
    command->setProperty ("args", var (args));
    const auto result = execute (var (command));
    return (bool) result.getProperty ("ok", false);
}

// Friends round 2 (the master-chain removal stall): the plugin leaves the Edit, the
// playback graph is rebuilt without it, and only once the audio thread has run at least
// two callbacks since that rebuild — so it is processing the new graph, not still inside
// the old one's processBlock for this plugin — is the editor closed. Before, the editor
// was deleted first, on the message thread, while the IO thread could still be in the
// plugin's processBlock. The wait is bounded (250 ms), pumps no messages, and is skipped
// headless. The editor's in-flight gesture is DISCARDED: the plugin is gone, and
// delivering it re-entered set_master_plugin_param and added a stray undo step.
void MoshOps::removeThenCloseEditor (te::Plugin& plugin)
{
    plugin.deleteFromParent();
    synchronisePlaybackGraph();
    lastRemovalCallbacks_ = waitForAudioCallbacks (2, 250.0);
    pluginHost.closeEditor (plugin, true);
}

int MoshOps::waitForAudioCallbacks (int count, double timeoutMs)
{
    auto* watchdog = eng.audioReady() ? eng.stallWatchdog() : nullptr;
    if (watchdog == nullptr)
        return -1;
    const auto start = watchdog->callbackCount();
    const double t0 = juce::Time::getMillisecondCounterHiRes();
    while (watchdog->callbackCount() < start + (std::uint64_t) count
           && juce::Time::getMillisecondCounterHiRes() - t0 < timeoutMs)
        juce::Thread::sleep (1);
    return (int) (watchdog->callbackCount() - start);
}

void MoshOps::closeEditorsWhosePluginLeft()
{
    juce::Array<te::Plugin*> live;
    for (auto* plugin : te::getAllPlugins (eng.edit(), true))
        live.add (plugin);
    // As in removeThenCloseEditor: the graph without the plugin is in (undo/redo resynced
    // it), so let the audio thread leave the old one before the editor goes.
    pluginHost.closeEditorsNotIn (live, [this] { lastRemovalCallbacks_ = waitForAudioCallbacks (2, 250.0); });
}

bool MoshOps::mirrorMasterEditorParameter (te::AutomatableParameter& parameter,
                                           float before, float after)
{
    if (pluginParamReplayDepth > 0 || std::abs (before - after) <= 1.0e-7f)
        return true;

    auto restoreBefore = [&]
    {
        ScopedPluginParamReplay replay;
        parameter.setParameterWithoutUndo (
            parameter.getValueRange().clipValue (before), juce::dontSendNotification);
    };

    auto plugins = eng.edit().getMasterPluginList().getPlugins();
    int pluginIndex = -1;
    int paramIndex = -1;
    te::Plugin* owner = nullptr;
    for (int i = 0; i < masterVisibleBoundary(); ++i)
    {
        if ((paramIndex = indexOfParameter (*plugins[i], parameter)) >= 0)
        {
            pluginIndex = i;
            owner = plugins[i].get();
            break;
        }
    }
    if (owner == nullptr)
    {
        restoreBefore();
        return false;
    }

    const auto& range = parameter.getValueRange();
    auto* args = new DynamicObject();
    args->setProperty ("index", pluginIndex);
    args->setProperty ("pluginItemId", owner->itemID.toString());
    args->setProperty ("paramIndex", paramIndex);
    args->setProperty ("paramName", parameter.getParameterName());
    args->setProperty ("value", parameter.valueRange.convertTo0to1 (range.clipValue (after)));
    args->setProperty ("previousValue", parameter.valueRange.convertTo0to1 (range.clipValue (before)));
    args->setProperty ("source", "plugin_editor");

    restoreBefore();
    auto* command = new DynamicObject();
    command->setProperty ("command", "set_master_plugin_param");
    command->setProperty ("args", var (args));
    const auto result = execute (var (command));
    return (bool) result.getProperty ("ok", false);
}

// DRM-001 — locate the bundled default drum kit. Resolution mirrors WebBridge's UI
// lookup: an env override first (tests / dev), then the app-bundle Resources, then
// next to the executable. Falls back to the bundle path so callers get a sensible
// (if absent) File to test with existsAsFile().
// The kit LIBRARY root — the directory that holds one folder per kit. CMake already
// stages the whole `drumkits` tree into the bundle, so adding a kit is dropping a folder
// in; no build change is needed.
juce::File MoshOps::drumKitsRoot() const
{
    using juce::File;

    // MOSH_DRUMKITS_DIR (plural) points at the library. The older MOSH_DRUMKIT_DIR
    // (singular) means "this directory IS the kit" and is handled by drumKitDir below —
    // both are honoured, because the singular one has live consumers including the
    // selftest's own resolver.
    const auto env = juce::SystemStats::getEnvironmentVariable ("MOSH_DRUMKITS_DIR", {});
    if (env.isNotEmpty())
    {
        File d (env);
        if (d.isDirectory()) return d;
    }

    auto appFile = File::getSpecialLocation (File::currentApplicationFile);
    auto bundled = appFile.getChildFile ("Contents/Resources/drumkits");
    if (bundled.isDirectory()) return bundled;

    auto exeDir = File::getSpecialLocation (File::currentExecutableFile)
                      .getParentDirectory().getChildFile ("drumkits");
    if (exeDir.isDirectory()) return exeDir;

    return bundled;   // best-effort; callers guard on existsAsFile()
}

// See MoshOps.h: the user's own kit library; env override keeps harness runs
// off the real ~/Library (JUCE ignores $HOME).
juce::File MoshOps::drumKitsUserRoot() const
{
    const auto env = juce::SystemStats::getEnvironmentVariable ("MOSH_KITS_USER_DIR", {});
    if (env.isNotEmpty()) return juce::File (env);
    return juce::File::getSpecialLocation (juce::File::userHomeDirectory)
        .getChildFile ("Library/Mosh/kits");
}

juce::File MoshOps::drumKitDir (const juce::String& kitId) const
{
    using juce::File;

    // BACKWARD COMPATIBILITY: MOSH_DRUMKIT_DIR (singular) has always meant "this directory
    // is the kit", and both MoshOps and the selftest's resolver rely on that. Honour it for
    // the default kit; a caller asking for a NAMED kit means the library.
    const auto env = juce::SystemStats::getEnvironmentVariable ("MOSH_DRUMKIT_DIR", {});
    if (env.isNotEmpty() && (kitId.isEmpty() || kitId == kDefaultKitId))
    {
        File d (env);
        if (d.isDirectory()) return d;
    }
    // A named user kit shadows a same-id bundled kit (the user's curation wins).
    if (kitId.isNotEmpty())
    {
        auto user = drumKitsUserRoot().getChildFile (kitId);
        if (user.isDirectory()) return user;
    }
    return drumKitsRoot().getChildFile (kitId.isEmpty() ? kDefaultKitId : kitId);
}

juce::File MoshOps::drumKitDir() const { return drumKitDir (kDefaultKitId); }

// ─────────────────────────────────────────────────────────────────────────────
// P1 preset seam — list_presets / load_preset (flywheel pillar 1: real sounds).
//
// Library layout: <root>/<pluginKey>/<preset file>, pluginKey ∈ {"vital","4osc",…}.
// Two roots: the bundled bank (resolution mirrors drumKitsRoot) and the user's
// ~/Library/Mosh/presets. `.vital` files target a hosted Vital VST3; `.json`
// files are 4OSC patches: {"state": {<set_plugin_state key>: value}, "params":
// {"<display name>": normalized 0..1}}. A patch is whole: what it does not name returns to
// Tracktion's default.
// ─────────────────────────────────────────────────────────────────────────────

juce::File MoshOps::presetsBundledRoot() const
{
    using juce::File;
    const auto env = juce::SystemStats::getEnvironmentVariable ("MOSH_PRESETS_DIR", {});
    if (env.isNotEmpty())
    {
        File d (env);
        if (d.isDirectory()) return d;
    }
    auto appFile = File::getSpecialLocation (File::currentApplicationFile);
    auto bundled = appFile.getChildFile ("Contents/Resources/presets");
    if (bundled.isDirectory()) return bundled;
    auto exeDir = File::getSpecialLocation (File::currentExecutableFile)
                      .getParentDirectory().getChildFile ("presets");
    if (exeDir.isDirectory()) return exeDir;
    return bundled;   // best-effort; callers guard on isDirectory()
}

// See MoshOps.h. Only the owner's GUI session reaches the real ~/Library
// (trackpreset::resolveUserPresetRoot holds the rule, so Catch2 can pin it).
juce::File MoshOps::presetsUserRoot() const
{
    return trackpreset::resolveUserPresetRoot (
        juce::SystemStats::getEnvironmentVariable ("MOSH_PRESETS_USER_DIR", {}),
        eng.isOwnerSession(),
        eng.sessionDir(),
        juce::File::getSpecialLocation (juce::File::userHomeDirectory));
}

namespace
{
    // Wrap a raw `.vital` (plain JSON) into the blob a JUCE VST3 HOST accepts via
    // AudioPluginInstance::setStateInformation. The host wrapper first runs
    // AudioProcessor::getXmlFromBinary, which demands the copyXmlToBinary framing:
    // juce::magicXmlNumber ("VC2!", LE) + LE uint32 xml length + single-line
    // <VST3PluginState><IComponent>MemoryBlock-base64</IComponent></VST3PluginState>
    // + trailing NUL — anything else makes setStateInformation a silent no-op (the
    // 2026-05-11 MonsterDAWW diagnosis; its Python port, vital_state_wrap.py, is the
    // byte-verified reference for this framing). Here MemoryBlock::toBase64Encoding
    // is the real JUCE call, so only the framing is reproduced (copyXmlToBinary
    // itself is protected inside AudioProcessor).
    juce::MemoryBlock wrapVitalStateForJuceVst3Host (const juce::MemoryBlock& rawVitalJson)
    {
        juce::XmlElement root ("VST3PluginState");
        root.createNewChildElement ("IComponent")->addTextElement (rawVitalJson.toBase64Encoding());
        const auto xmlText = root.toString (juce::XmlElement::TextFormat().singleLine());
        juce::MemoryBlock out;
        juce::MemoryOutputStream mo (out, false);
        mo.writeInt (0x21324356);                       // juce::magicXmlNumber, "VC2!" LE
        const auto utf8 = xmlText.toRawUTF8();
        const auto len = (int) strlen (utf8);
        mo.writeInt (len);
        mo.write (utf8, (size_t) len);
        mo.writeByte (0);
        mo.flush();
        return out;
    }

    bool looksLikeWrappedState (const juce::MemoryBlock& b)
    {
        return b.getSize() >= 8 && juce::ByteOrder::littleEndianInt (b.getData()) == 0x21324356u;
    }

    // Apply/undo a whole external-plugin state blob. Same UAF-safe shape as
    // SetPluginParamValueAction above: never holds the plugin across perform/undo —
    // re-resolves by stable EditItemID every call, no-ops if unresolvable.
    struct LoadPresetStateAction final : public juce::UndoableAction
    {
        LoadPresetStateAction (te::Edit& e, te::EditItemID id,
                               juce::MemoryBlock before, juce::MemoryBlock after)
            : edit (e), pluginItemId (id),
              stateBefore (std::move (before)), stateAfter (std::move (after)) {}

        bool perform() override        { apply (stateAfter);  return true; }
        bool undo() override           { apply (stateBefore); return true; }
        int  getSizeInUnits() override { return (int) (sizeof (*this) + stateBefore.getSize() + stateAfter.getSize()); }

        void apply (const juce::MemoryBlock& blob)
        {
            if (blob.getSize() == 0) return;
            auto plugin = edit.getPluginCache().getPluginFor (pluginItemId);
            if (auto* ext = dynamic_cast<te::ExternalPlugin*> (plugin.get()))
                if (auto* inst = ext->getAudioPluginInstance())
                {
                    inst->setStateInformation (blob.getData(), (int) blob.getSize());
                    // Persist into the Edit's ValueTree so save/reload carries the patch.
                    ext->flushPluginStateToValueTree();
                }
        }

        te::Edit& edit;
        const te::EditItemID pluginItemId;
        const juce::MemoryBlock stateBefore, stateAfter;
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// This Mac's default track chains: <presetsUserRoot>/defaults.json,
//   {"schema":1, "trackChain":{"lead":"<file stem>", "adlibs":"<file stem>"}}
// A machine preference, not Edit state. It sits at the ROOT of the user library, where
// list_presets (which only descends one folder per plugin key) never lists it. A role
// names a FILE STEM, resolved in the user's track-chain folder first and the bundled one
// second, the same "user wins" rule list_presets shows.
// ─────────────────────────────────────────────────────────────────────────────
namespace
{
    constexpr const char* kTrackChainDefaultRoles[] = { "lead", "adlibs" };

    bool isTrackChainDefaultRole (const juce::String& role)
    {
        for (auto* r : kTrackChainDefaultRoles)
            if (role == r) return true;
        return false;
    }

    /** defaults.json as a document, or void when it is missing, too large, not JSON or
        not an object. Read-only. */
    juce::var readDefaultsDocument (const juce::File& userRoot)
    {
        const auto file = userRoot.getChildFile ("defaults.json");
        if (! file.existsAsFile() || file.getSize() > 1024 * 1024)
            return {};
        juce::var doc;
        if (juce::JSON::parse (file.loadFileAsString(), doc).failed() || doc.getDynamicObject() == nullptr)
            return {};
        return doc;
    }

    /** The file stem defaults.json names for `role`, or empty. Only a non-empty string
        that is a plain file name counts: nothing with a path separator in it. */
    juce::String trackChainDefaultStem (const juce::var& defaultsDoc, const juce::String& role)
    {
        const auto value = defaultsDoc.getProperty ("trackChain", juce::var()).getProperty (juce::Identifier (role), juce::var());
        if (! value.isString())
            return {};
        const auto stem = value.toString();
        if (stem.isEmpty() || stem.containsAnyOf ("/\\") || stem == "." || stem == "..")
            return {};
        return stem;
    }

    /** The plugins a producer sees in the track's rack, in order: everything except the
        mixer elements the snapshot hides (meter, mute gate, fader) and the sends. */
    juce::Array<te::Plugin*> visibleChain (te::AudioTrack& track)
    {
        juce::Array<te::Plugin*> chain;
        for (auto* p : track.pluginList.getPlugins())
        {
            if (p == nullptr
                || dynamic_cast<te::VolumeAndPanPlugin*> (p) != nullptr
                || dynamic_cast<te::LevelMeterPlugin*> (p) != nullptr
                || dynamic_cast<TrackMutePlugin*> (p) != nullptr
                || dynamic_cast<te::AuxSendPlugin*> (p) != nullptr
                || dynamic_cast<te::AuxReturnPlugin*> (p) != nullptr)
                continue;
            chain.add (p);
        }
        return chain;
    }

    /** Replace `target` with `text` in one rename, so a reader never sees half a file. */
    bool writeTextAtomically (const juce::File& target, const juce::String& text)
    {
        if (! target.getParentDirectory().createDirectory().wasOk())
            return false;
        juce::TemporaryFile temp (target);
        return temp.getFile().replaceWithText (text) && temp.overwriteTargetFileWithTemporary();
    }

}

juce::var MoshOps::cmdListPresets (const juce::var& args)
{
    const auto filter = args.getProperty ("plugin", var()).toString().toLowerCase();

    struct Found { juce::String key, name; juce::File file; };
    auto scanRoot = [&] (const juce::File& root)
    {
        std::vector<Found> found;
        if (! root.isDirectory()) return found;
        for (const auto& pluginDir : root.findChildFiles (juce::File::findDirectories, false))
        {
            const auto key = pluginDir.getFileName().toLowerCase();
            if (filter.isNotEmpty() && key != filter) continue;
            for (const auto& f : pluginDir.findChildFiles (juce::File::findFiles, false))
            {
                const auto ext = f.getFileExtension().toLowerCase();
                if (ext != ".vital" && ext != ".json") continue;
                found.push_back ({ key, f.getFileNameWithoutExtension(), f });
            }
        }
        return found;
    };

    // The user's file wins: a bundled entry of the same plugin and file stem is dropped.
    // Order stays bundled, then user.
    const auto user = scanRoot (presetsUserRoot());
    juce::StringArray userKeys;
    for (const auto& f : user)
        userKeys.add (f.key + "/" + f.name);

    const auto defaultsDoc = readDefaultsDocument (presetsUserRoot());
    juce::Array<var> out;
    auto emit = [&] (const Found& f, const char* source)
    {
        auto* o = new DynamicObject();
        o->setProperty ("plugin", f.key);
        o->setProperty ("name", f.name);
        o->setProperty ("file", f.file.getFullPathName());
        o->setProperty ("source", source);
        // A track-chain entry also says what it is and whether apply_track_preset would
        // take it. A broken file stays listed (valid:false, error) so it can be removed.
        if (f.key == trackpreset::kLibraryKey)
        {
            trackpreset::ParseResult parsed;
            if (f.file.getSize() > 1024 * 1024)
                parsed.error = "preset file too large";
            else
                parsed = trackpreset::parseTrackPresetText (f.file.loadFileAsString());
            o->setProperty ("valid", parsed.ok);
            if (parsed.ok)
            {
                o->setProperty ("id", parsed.preset.id);
                o->setProperty ("title", parsed.preset.name);
            }
            else
            {
                o->setProperty ("error", parsed.error);
            }
            // The roles this Mac's defaults.json names this file for: "lead" and/or
            // "adlibs". What the file says, whether or not the preset still parses.
            juce::Array<var> roles;
            for (auto* role : kTrackChainDefaultRoles)
                if (trackChainDefaultStem (defaultsDoc, role) == f.name)
                    roles.add (juce::String (role));
            o->setProperty ("defaultFor", var (roles));
        }
        out.add (var (o));
    };
    for (const auto& f : scanRoot (presetsBundledRoot()))
        if (! userKeys.contains (f.key + "/" + f.name))
            emit (f, "bundled");
    for (const auto& f : user)
        emit (f, "user");

    auto* data = new DynamicObject();
    data->setProperty ("presets", var (out));
    return okResult ("list_presets", var (data));
}

juce::var MoshOps::cmdLoadPreset (const juce::var& args)
{
    const auto trackId = args.getProperty ("trackId", var()).toString();
    const auto fileArg = args.getProperty ("file", var()).toString();
    const int  index   = (int) args.getProperty ("index", -1);

    auto* track = findTrack (trackId);
    if (track == nullptr) return errResult ("load_preset", "no track");
    juce::File file (fileArg);
    if (! file.existsAsFile()) return errResult ("load_preset", "preset file not found: " + fileArg);
    if (file.getSize() > 16 * 1024 * 1024) return errResult ("load_preset", "preset file too large");
    const auto ext = file.getFileExtension().toLowerCase();
    const auto presetName = file.getFileNameWithoutExtension();

    // ── .vital → a hosted Vital VST3 on this track ───────────────────────────
    if (ext == ".vital")
    {
        // Resolve the target BEFORE any transaction (G14: never open a txn that
        // might stay empty). An explicit index wins; otherwise the first external
        // synth whose name says Vital — deliberately NEVER any other synth, so a
        // .vital can't blast Serum's state.
        te::ExternalPlugin* target = nullptr;
        if (index >= 0)
            target = dynamic_cast<te::ExternalPlugin*> (findPlugin (trackId, index));
        else
            for (auto p : track->pluginList)
                if (auto* e = dynamic_cast<te::ExternalPlugin*> (p))
                    if (e->isSynth() && e->getName().containsIgnoreCase ("vital")) { target = e; break; }
        if (target == nullptr || ! target->getName().containsIgnoreCase ("vital"))
            return errResult ("load_preset", "no Vital instrument on this track (a .vital preset only targets Vital)");
        auto* inst = target->getAudioPluginInstance();
        if (inst == nullptr) return errResult ("load_preset", "Vital instance not available (plugin still loading?)");

        juce::MemoryBlock raw;
        if (! file.loadFileAsData (raw) || raw.getSize() == 0)
            return errResult ("load_preset", "could not read preset file");
        const auto blob = looksLikeWrappedState (raw) ? raw : wrapVitalStateForJuceVst3Host (raw);

        juce::MemoryBlock before;
        inst->getStateInformation (before);

        beginTxn ("load_preset");
        undoManager().perform (new LoadPresetStateAction (eng.edit(), target->itemID, std::move (before), blob));
        logLine ("load_preset", args, true, {}, true);
        emitTrackPatch (*track);
        reactiveTouchTrack (trackId);
        auto* data = new DynamicObject();
        data->setProperty ("plugin", target->getName());
        data->setProperty ("preset", presetName);
        // HONESTY: the state blob reached the plugin, but Vital applies patches on
        // its message-loop machinery — whether the PATCH audibly landed is proven
        // by ear / a state round-trip in the running app, not by this return.
        data->setProperty ("note", "state sent; verify audibly (Vital applies patches asynchronously)");
        return okResult ("load_preset", var (data));
    }

    // ── .json → the built-in 4OSC on this track ──────────────────────────────
    if (ext == ".json")
    {
        // A track-chain preset is a different thing from an instrument patch, and this
        // command is agent-reachable while apply_track_preset deliberately is not. Refuse
        // it by NAME. Checked twice: by its library folder FIRST, before the 4OSC lookup,
        // so a file picked from list_presets gets "wrong command" on any track rather
        // than "no 4OSC instrument" on the vocal track it was meant for; and by the
        // file's own `kind` once it is parsed, for one that was copied somewhere else.
        static const juce::String wrongSeam ("this is a track preset, not an instrument patch -- "
                                             "apply it from the track's Preset menu");
        if (file.getParentDirectory().getFileName() == trackpreset::kLibraryKey)
            return errResult ("load_preset", wrongSeam);

        te::Plugin* target = index >= 0 ? findPlugin (trackId, index) : nullptr;
        if (target == nullptr)
            for (auto p : track->pluginList)
                if (dynamic_cast<te::FourOscPlugin*> (p) != nullptr) { target = p; break; }
        auto* fourOsc = dynamic_cast<te::FourOscPlugin*> (target);
        if (fourOsc == nullptr)
            return errResult ("load_preset", "no 4OSC instrument on this track (a .json preset targets the built-in 4OSC)");

        const auto parsed = juce::JSON::parse (file.loadFileAsString());
        if (parsed.getProperty ("kind", var()).toString() == trackpreset::kKind)
            return errResult ("load_preset", wrongSeam);
        // The first bank (2026-09-01) numbered its waves in Tracktion's LFO enum
        // (SimpleLFO::WaveShape), not the oscillator's (te::Oscillator::Waves), and wrote them
        // where the synth never reads them, so they never sounded. Settings are now named, in
        // "state"; a numbered list is refused rather than guessed at.
        if (parsed.getDynamicObject() != nullptr && parsed.getDynamicObject()->hasProperty ("waveShapes"))
            return errResult ("load_preset", "this preset uses the old numbered \"waveShapes\"; name the waves in "
                                             "\"state\" instead (waveShape1..4: off|sine|square|saw|triangle|noise)");
        const auto params = parsed.getProperty ("params", var());
        auto* paramsObj = params.getDynamicObject();
        const auto stateArg = parsed.getProperty ("state", var());
        auto* stateObj = stateArg.getDynamicObject();
        if (! stateArg.isVoid() && stateObj == nullptr)
            return errResult ("load_preset", "\"state\" must be an object of 4OSC settings");
        if (! params.isVoid() && paramsObj == nullptr)
            return errResult ("load_preset", "\"params\" must be an object of 4OSC parameter ids or names");

        // PREFLIGHT, touching nothing (G14 again): resolve every named param, and validate
        // every setting exactly as set_plugin_state would. A bad setting refuses the whole
        // preset; an unknown param name is reported and skipped, as before.
        const int numParams = fourOsc->getNumAutomatableParameters();
        struct Pending { te::AutomatableParameter* p; int index; float raw; };
        juce::Array<Pending> pending;
        std::vector<bool> named ((size_t) juce::jmax (0, numParams), false);
        juce::StringArray unknown;
        if (paramsObj != nullptr)
            for (const auto& prop : paramsObj->getProperties())
            {
                // The paramID first (exact: "chorusMix"), then the first display name that
                // matches case-insensitively. Names collide ("Mix" x3, "Width" x2: a name
                // reaches the reverb's), so only an id reaches the delay's or chorus's.
                te::AutomatableParameter* found = nullptr; int fi = -1;
                for (int pass = 0; pass < 2 && found == nullptr; ++pass)
                    for (int i = 0; i < numParams; ++i)
                    {
                        auto ap = fourOsc->getAutomatableParameter (i);
                        if (ap != nullptr && (pass == 0 ? ap->paramID == prop.name.toString()
                                                        : ap->paramName.equalsIgnoreCase (prop.name.toString())))
                            { found = ap.get(); fi = i; break; }
                    }
                if (found == nullptr) { unknown.add (prop.name.toString()); continue; }
                const float norm = juce::jlimit (0.0f, 1.0f, (float) (double) prop.value);
                pending.add ({ found, fi, found->valueRange.convertFrom0to1 (norm) });
                named[(size_t) fi] = true;
            }

        struct PendingSetting { const pluginstate::Spec* spec; juce::var applied; };
        juce::Array<PendingSetting> settings;
        juce::StringArray namedSettings;
        if (stateObj != nullptr)
            for (const auto& prop : stateObj->getProperties())
            {
                const auto key = prop.name.toString();
                const auto* spec = pluginstate::find ("4osc", key);
                if (spec == nullptr)
                    return errResult ("load_preset", "unknown 4OSC setting in \"state\": " + key
                                                     + " (settings: " + pluginstate::keysFor ("4osc").joinIntoString (", ") + ")");
                juce::var applied; juce::String why;
                if (! pluginstate::coerce (*spec, prop.value, applied, why) || pluginstate::fourosc::toStored (*spec, applied).isVoid())
                    return errResult ("load_preset", "4OSC setting " + key + ": " + (why.isNotEmpty() ? why : juce::String ("not a value it can hold")));
                settings.add ({ spec, applied });
                namedSettings.add (key);
            }
        if (pending.isEmpty() && settings.isEmpty())
            return errResult ("load_preset", "preset matched no 4OSC parameters or settings"
                              + juce::String (unknown.isEmpty() ? "" : " (unknown: " + unknown.joinIntoString (", ") + ")"));

        // A preset is a whole patch: every param and setting it does not name goes back to
        // Tracktion's default, so the sound never depends on what was loaded before.
        juce::Array<Pending> resets;
        for (int i = 0; i < numParams; ++i)
            if (! named[(size_t) i])
                if (auto ap = fourOsc->getAutomatableParameter (i))
                    if (const auto def = ap->getDefaultValue(); def.has_value() && ! juce::exactlyEqual (*def, ap->getCurrentValue()))
                        resets.add ({ ap.get(), i, *def });
        juce::Array<const pluginstate::Spec*> settingResets;
        for (const auto& key : pluginstate::keysFor ("4osc"))
            if (! namedSettings.contains (key))
                // On value, as for params: a property set back to its default by hand stays
                // (harmless), so reloading the loaded patch really opens no step.
                if (const auto* spec = pluginstate::find ("4osc", key); spec != nullptr && pluginstate::fourosc::differsFromDefault (*fourOsc, *spec))
                    settingResets.add (spec);

        juce::Array<Pending> paramWrites;
        for (const auto& pe : pending)
            if (! juce::exactlyEqual (pe.raw, pe.p->getCurrentValue()))
                paramWrites.add (pe);
        juce::Array<PendingSetting> settingWrites;
        for (const auto& st : settings)
            if (! pluginstate::isNoChange (*fourOsc, *st.spec, st.applied))
                settingWrites.add (st);

        auto* data = new DynamicObject();
        data->setProperty ("plugin", "4osc");
        data->setProperty ("preset", presetName);
        data->setProperty ("paramsApplied", pending.size());
        data->setProperty ("settingsApplied", settings.size());
        if (! unknown.isEmpty()) data->setProperty ("unknownParams", unknown.joinIntoString (", "));

        // The patch is already loaded: no edit, and no empty transaction for undo to trip on.
        if (paramWrites.isEmpty() && settingWrites.isEmpty() && resets.isEmpty() && settingResets.isEmpty())
        {
            logLine ("load_preset", args, true, {}, false);
            data->setProperty ("changed", false);
            data->setProperty ("reset", 0);
            return okResult ("load_preset", var (data));
        }

        bool touchesVoiceMode = false;
        for (const auto& st : settingWrites)   touchesVoiceMode = touchesVoiceMode || juce::String (st.spec->key) == "voiceMode";
        for (const auto* spec : settingResets) touchesVoiceMode = touchesVoiceMode || juce::String (spec->key) == "voiceMode";

        beginTxn ("load_preset");
        for (const auto& pe : paramWrites)
            undoManager().perform (new SetPluginParamValueAction (*pe.p, pe.index, pe.raw));
        for (const auto& pe : resets)
            undoManager().perform (new SetPluginParamValueAction (*pe.p, pe.index, pe.raw));
        if (touchesVoiceMode)
            undoManager().perform (new ResyncFourOscVoicesAction (*fourOsc));
        for (const auto& st : settingWrites)
            pluginstate::write (*fourOsc, *st.spec, st.applied, &undoManager());
        for (const auto* spec : settingResets)
            pluginstate::fourosc::resetToDefault (*fourOsc, *spec, &undoManager());
        if (touchesVoiceMode)
            undoManager().perform (new ResyncFourOscVoicesAction (*fourOsc));
        logLine ("load_preset", args, true, {}, true);
        emitTrackPatch (*track);
        reactiveTouchTrack (trackId);
        data->setProperty ("changed", true);
        data->setProperty ("reset", resets.size() + settingResets.size());
        return okResult ("load_preset", var (data));
    }

    return errResult ("load_preset", "unsupported preset type: " + ext);
}

// ─────────────────────────────────────────────────────────────────────────────
// Track-chain presets — apply_track_preset {trackId, file}.
//
// Applies an ordered group of BUILT-IN effects ("Mosh Clean Lead v0": high-pass →
// compressor) to ONE explicitly named audio track as ONE undo step. Discovery reuses the
// preset library seam above: list_presets {plugin:"track-chain"}.
//
// A separate command from load_preset on purpose. load_preset swaps the state of an
// instrument the track already has and is in the agent's catalog; this INSERTS plugins,
// owns them as a group, and is UI-only — a producer applies a vocal chain, Moshi does not
// (agentic mixing is postponed, docs/vocal-presets/AUDIT-2026-10-01.md).
//
// The shape is preflight → one transaction → readback:
//
//   PREFLIGHT touches nothing: no engine object is created, the UndoManager is not
//   contacted, nothing is saved. Every reason the apply could fail is checked here —
//   the target, the file, each processor, each value against the pinned parameter table
//   (TrackPreset.h), the track's plugin capacity — so a refusal leaves no trace and no
//   empty transaction for the next undo to trip over (the G14 class).
//
//   APPLY is state-first (TrackPresetEngine.h::makeStageState): each stage is built as a
//   finished PLUGIN tree and the only undoable action is adding it to the track. No
//   parameter is written through the undo manager, so one undo removes the chain and one
//   redo restores it with its values, including after the plugin objects were purged.
//
//   READBACK reports what the live plugins hold, converted to the preset's units. A
//   value that did not land is a failure, never a success carrying the requested number.
//
// OWNERSHIP. Each inserted plugin is tagged (ids::moshPresetId …). A track carries at
// most ONE preset: applying never stacks (2026-12-02).
//   • The track's tagged stages are exactly this preset, untouched → a no-op that opens
//     no transaction.
//   • Any other tagged stages (this preset edited, partial or reordered, or ANOTHER
//     preset's, whole or in part) → every tagged stage is removed and this preset goes
//     in where the first of them was, in the one transaction. Replacing takes any
//     automation the user drew on those stages along (one undo brings it back).
//   • The track's visible chain already IS this preset, stage for stage, whatever tags
//     it carries (none, another preset's, or a mix: a bundled chain plus an effect the
//     producer added, saved under a new name) → ADOPTED: the plugins that are there are
//     tagged in place (one transaction, result adopted:true) and nothing is inserted.
//     This is what keeps "save this chain, then click it in the menu" from doubling the
//     chain. "The visible chain" is the one save_track_preset writes (visibleChain), so
//     a send sitting between two effects does not stop it (2026-12-03).
//   • Any other tagged stages (this preset edited, partial or reordered, or ANOTHER
//     preset's, whole or in part) → replaced, as above.
//   • The visible chain is this preset's effects in this preset's order and nothing
//     else (same count, same types), at least one of them preset-tagged, but the values
//     differ → "this preset, edited": the WHOLE visible chain is replaced, untagged
//     stages included, so an effect the producer added before saving is not doubled
//     (2026-12-03).
//   • Otherwise the user's own untagged plugins are left where they are, even ones of
//     the same type, and the preset goes after them.
//
// THE AUTOTUNE KEEPS ITS TUNING (2026-12-14, friends round 2). When this preset has a Mosh
// AutoTune stage (its first) and the track already has an AutoTune — the first preset-
// tagged one, else the first untagged one — that plugin is KEPT, in place, with its key,
// scale and (2026-12-15) detune: the other stages go in around it (the ones before the tuner stage ahead of
// it, the rest straight after it), and its other settings (retune, amount, range, mix,
// output, glide, look-ahead, bypass) are written from the preset inside the same one
// undo step. A setting the user automated is not overwritten; it is reported in the
// result as skipped (skippedReason "automated"). The comparisons above (no-op, adopted,
// edited) ignore those three, so a keyed or detuned Tuned Lead re-applied is a no-op.
// A NEW tuner (none on the track) takes the song's key if one was set explicitly
// (set_key / the key pop-up): major or minor at the tonic; otherwise the preset's file
// values. Its detune is the file's (0 for a file older than schema 3), unless the track is
// one lane of the vocal pair and the other lane has an AutoTune: then it is that one's
// (pairDetune, 2026-12-16). A preset with no AutoTune keeps the rule above: a tagged tuner is replaced
// with the rest, an untagged one is left alone. Result (additive): tunerKept,
// keyKept {root, scale, detune}, skipped[].
//
// POSITION. A chain that replaces nothing goes after the user's existing inserts and
// ahead of the first send and the fader, so the fader sets level rather than how hard the
// compressor is driven, and a send carries the processed voice. On a fresh track (mute
// gate + meter only) that is the end of the list, and the lazily created fader lands
// after it.
//
// NOT DONE HERE, deliberately: the transport is not stopped, nothing is rendered into
// the source audio, and no track gain, send, or other track is changed. Applying while
// RECORDING is refused — replacing the graph under a rolling record is not something this
// repo has proven safe, and a refusal the producer can read beats a take that glitched.
juce::var MoshOps::cmdApplyTrackPreset (const juce::var& args)
{
    using namespace trackpreset;
    static const juce::String cmd ("apply_track_preset");

    // ── preflight: the target ────────────────────────────────────────────────────────
    // The track is named by the caller, every time. There is no "selected track" here to
    // fall back to; an id that no longer resolves is an error, not a retarget.
    const auto trackId = args.getProperty ("trackId", var()).toString();
    if (trackId.isEmpty())
        return errResult (cmd, "trackId is required -- a preset is applied to one named track");
    auto* track = findTrack (trackId);
    if (track == nullptr)
        return errResult (cmd, "no track: " + trackId);

    const auto trackType = track->state.getProperty (ids::trackType, "audio").toString();
    if (trackType != "audio")
        return errResult (cmd, "a vocal preset applies to an audio track; this is a " + trackType + " track");
    if (trackHasInstrument (*track))
        return errResult (cmd, "this track hosts an instrument; a vocal preset applies to an audio track");
    if (firstAuxReturnOn (*track) != nullptr)
        return errResult (cmd, "this is a return track; apply the preset to the vocal track that feeds it");
    if (eng.edit().getTransport().isRecording() || trackPresetPretendRecording_)
        return errResult (cmd, "cannot apply a preset while recording -- stop recording first");

    // ── preflight: the preset ────────────────────────────────────────────────────────
    const auto fileArg = args.getProperty ("file", var()).toString();
    const juce::File file = juce::File::isAbsolutePath (fileArg) ? juce::File (fileArg) : juce::File();
    if (! file.existsAsFile())
        return errResult (cmd, "preset file not found: " + fileArg);
    if (file.getSize() > 1024 * 1024)
        return errResult (cmd, "preset file too large");
    const auto parsed = parseTrackPresetText (file.loadFileAsString());
    if (! parsed.ok)
        return errResult (cmd, "invalid track preset: " + parsed.error);
    const auto& preset = parsed.preset;
    const int numStages = (int) preset.stages.size();

    // The table only admits processors it pins; this confirms each is also in the
    // palette this build exposes (so the rack can name and show the row).
    for (const auto& stage : preset.stages)
        if (findBuiltin (stage.processor->type) == nullptr)
            return errResult (cmd, "this build has no '" + juce::String (stage.processor->type) + "' effect");

    // ── preflight: what is already there ─────────────────────────────────────────────
    // `tagged`: every stage any preset put here. `owned`: the ones that are this preset's.
    auto& list = track->pluginList;
    juce::Array<te::Plugin*> tagged, owned;
    for (auto* p : list.getPlugins())
    {
        if (p == nullptr || p->state.getProperty (ids::moshPresetId).toString().isEmpty())
            continue;
        tagged.add (p);
        if (isOwnedBy (*p, preset.id))
            owned.add (p);
    }

    // "Next to each other" is judged in the rack the producer sees (visibleChain, the
    // chain save_track_preset writes): a send between two stages is not a gap.
    const auto chain = visibleChain (*track);

    // ── preflight: an AutoTune keeps its key (2026-12-14) ────────────────────────────
    // When the preset has an AutoTune and the rack already has one, that tuner is KEPT:
    // its Key, Scale and Detune are never written, the preset's other AutoTune settings land on it
    // in place, and no second tuner is inserted. Which one: the first preset-tagged tuner
    // in the rack, else the first of the user's own (TrackPreset.h tunerToKeep).
    const int tunerStage = firstTunerStage (preset);
    te::Plugin* kept = nullptr;
    {
        std::vector<RackEntry> rack;
        for (auto* p : chain)
            rack.push_back ({ p->getPluginType(), p->state.getProperty (ids::moshPresetId).toString() });
        if (const int k = tunerToKeep (rack, preset); k >= 0)
            kept = chain[k];
    }
    auto mismatchMode = [&] (int stageIndex) { return stageIndex == tunerStage ? TunerKey::ignore : TunerKey::compare; };

    auto ownedGroupIsThePreset = [&]
    {
        if (owned.size() != numStages) return false;
        for (int i = 0; i < numStages; ++i)
        {
            auto& p = *owned[i];
            if ((int) p.state.getProperty (ids::moshPresetStage, -1) != i
                || (int) p.state.getProperty (ids::moshPresetRevision, -1) != preset.revision
                || (i > 0 && chain.indexOf (&p) != chain.indexOf (owned[i - 1]) + 1)
                || stageMismatch (p, preset.stages[(size_t) i], mismatchMode (i)).isNotEmpty())
                return false;
        }
        return true;
    };

    // What a kept tuner needs, worked out before anything is touched: the non-tuning values
    // that differ (as set_plugin_param's parameter index + the native value), whether its
    // bypass flips, whether its tags differ, the automated parameters that are skipped (a
    // parameter with automation has no single value to set; it is left alone and named in
    // the result), and the Key/Scale/Detune it holds now (the readback must still hold those
    // that are not automated).
    struct KeptWrite { int paramIndex; float native; };
    std::vector<KeptWrite> keptWrites;
    juce::StringArray keptSkipped;
    bool keptFlipsBypass = false, keptRetags = false;
    static constexpr const char* kTuningIds[] = { "root", "scale", "detune" };
    float keptTuning[std::size (kTuningIds)] = {};
    auto paramIndexOf = [] (te::Plugin& plugin, te::AutomatableParameter* param)
    {
        for (int k = 0; k < plugin.getNumAutomatableParameters(); ++k)
            if (plugin.getAutomatableParameter (k).get() == param)
                return k;
        return -1;
    };
    if (kept != nullptr)
    {
        const auto& stage = preset.stages[(size_t) tunerStage];
        // Read by id, not off the stage: a file older than schema 3 has no detune to walk.
        for (size_t i = 0; i < std::size (kTuningIds); ++i)
        {
            auto param = kept->getAutomatableParameterByID (kTuningIds[i]);
            if (param == nullptr)
                return errResult (cmd, "the AutoTune on this track has no '" + juce::String (kTuningIds[i]) + "' parameter");
            keptTuning[i] = param->getCurrentValue();
        }
        for (const auto& p : stage.params)
        {
            if (isTunerTuningParam (*stage.processor, *p.spec))
                continue;
            auto param = kept->getAutomatableParameterByID (p.spec->id);
            if (param == nullptr)
                return errResult (cmd, "the AutoTune on this track has no '" + juce::String (p.spec->id) + "' parameter");
            if (param->hasAutomationPoints())
            {
                keptSkipped.add (p.spec->id);
                continue;
            }
            if (! nativeMatches (param->getCurrentValue(), p.native))
            {
                const int idx = paramIndexOf (*kept, param.get());
                if (idx < 0)
                    return errResult (cmd, "could not address the AutoTune's '" + juce::String (p.spec->id) + "' parameter");
                keptWrites.push_back ({ idx, p.native });
            }
        }
        keptFlipsBypass = kept->isEnabled() == stage.bypassed;
        const auto& st = kept->state;
        keptRetags = st.getProperty (ids::moshPresetId).toString() != preset.id
                  || (int) st.getProperty (ids::moshPresetRevision, -1) != preset.revision
                  || (int) st.getProperty (ids::moshPresetStage, -1) != tunerStage
                  || st.getProperty (ids::moshPresetName).toString() != preset.name;
    }

    auto resultFor = [&] (bool changed, bool replaced, bool adopted, te::Plugin* tuner)
    {
        juce::Array<var> stages;
        int i = 0;
        for (auto* p : list.getPlugins())
            if (p != nullptr && isOwnedBy (*p, preset.id) && i < numStages)
            {
                stages.add (stageReadback (*p, preset.stages[(size_t) i], list.indexOf (p)));
                ++i;
            }
        auto* data = new DynamicObject();
        data->setProperty ("trackId", track->itemID.toString());
        data->setProperty ("presetId", preset.id);
        data->setProperty ("revision", preset.revision);
        data->setProperty ("name", preset.name);
        data->setProperty ("changed", changed);
        data->setProperty ("replaced", replaced);
        data->setProperty ("adopted", adopted);
        data->setProperty ("stages", stages);
        // Additive (2026-12-14): the AutoTune that was already there stayed, with its key.
        data->setProperty ("tunerKept", tuner != nullptr);
        if (tuner != nullptr)
        {
            auto* key = new DynamicObject();
            auto read = [&] (const char* id) { auto q = tuner->getAutomatableParameterByID (id); return q != nullptr ? juce::roundToInt (q->getCurrentValue()) : -1; };
            for (auto* id : kTuningIds)
                key->setProperty (id, read (id));
            data->setProperty ("keyKept", var (key));
            if (! keptSkipped.isEmpty())
            {
                juce::Array<var> skipped;
                for (auto& id : keptSkipped) skipped.add (id);
                data->setProperty ("skipped", skipped);
                data->setProperty ("skippedReason", "automated on the AutoTune that was kept, so left as it is");
            }
        }
        return var (data);
    };
    // The tuner a no-op or an adopt leaves where it is (the stage at tunerStage).
    auto tunerAt = [&] (const juce::Array<te::Plugin*>& stagesInOrder) -> te::Plugin*
    {
        return tunerStage >= 0 && tunerStage < stagesInOrder.size() ? stagesInOrder[tunerStage] : nullptr;
    };

    // Already applied and untouched: nothing to do, so do nothing — in particular do NOT
    // open a transaction. An empty one would be logged as an undo step that undoes the
    // producer's PREVIOUS edit instead. An AutoTune's Key, Scale and Detune do not count: a keyed
    // Tuned Lead re-applied is this no-op.
    if (tagged.size() == owned.size() && ownedGroupIsThePreset())
        return okResult (cmd, resultFor (false, false, false, tunerAt (owned)));

    // ADOPT. What the producer sees in the rack is already this preset: the same effects
    // in the same order and nothing else, each holding the preset's values (stageMismatch,
    // the same test a re-apply uses; an AutoTune's key is not a value it compares). Tag
    // them where they stand, whatever tags they carry now. Nothing is created, removed or
    // moved, so the sound does not change; the one undo step puts the old tags back. Never
    // an empty transaction: the write happens only when at least one tag differs (the
    // exact-tags case returned above, and is checked again here so a difference the no-op
    // test does not look at cannot slip by).
    {
        bool matches = chain.size() == numStages;
        for (int i = 0; matches && i < numStages; ++i)
            matches = stageMismatch (*chain[i], preset.stages[(size_t) i], mismatchMode (i)).isEmpty();
        if (matches)
        {
            auto tagsDiffer = [&] (int i)
            {
                const auto& state = chain[i]->state;
                return state.getProperty (ids::moshPresetId).toString() != preset.id
                    || (int) state.getProperty (ids::moshPresetRevision, -1) != preset.revision
                    || (int) state.getProperty (ids::moshPresetStage, -1) != i
                    || state.getProperty (ids::moshPresetName).toString() != preset.name;
            };
            bool anyDiffers = false;
            for (int i = 0; i < numStages; ++i)
                anyDiffers = anyDiffers || tagsDiffer (i);
            if (! anyDiffers)
                return okResult (cmd, resultFor (false, false, false, tunerAt (chain)));

            beginTxn (cmd);
            auto& um = undoManager();
            for (int i = 0; i < numStages; ++i)
            {
                auto& state = chain[i]->state;
                state.setProperty (ids::moshPresetId, preset.id, &um);
                state.setProperty (ids::moshPresetRevision, preset.revision, &um);
                state.setProperty (ids::moshPresetStage, i, &um);
                state.setProperty (ids::moshPresetName, preset.name, &um);
            }
            logLine (cmd, args, true, {}, true);
            emitSnapshotInvalidated();
            return okResult (cmd, resultFor (true, false, true, tunerAt (chain)));
        }
    }

    // THIS PRESET, EDITED. The rack holds the preset's effects in the preset's order and
    // nothing else (same count, same types), it is not the preset's values any more (adopt
    // returned above), and at least one of them came from a preset. That is the producer
    // asking for the saved sound back, so the WHOLE visible chain is replaced, untagged
    // stages included: leaving an untagged effect of the same type behind would double it
    // (Clean Lead plus a clipper saved as "My Lead", a clipper knob moved, "My Lead"
    // clicked). A rack with no tagged stage is the producer's own and is never taken.
    if (! tagged.isEmpty() && chain.size() == numStages)
    {
        bool sameProcessors = true;
        for (int i = 0; sameProcessors && i < numStages; ++i)
            sameProcessors = chain[i]->getPluginType() == preset.stages[(size_t) i].processor->type;
        if (sameProcessors)
            tagged = chain;   // list order; every tagged stage is in the visible chain already
    }
    // The kept tuner is never one of the stages taken away.
    if (kept != nullptr)
        tagged.removeFirstMatchingValue (kept);
    const int numFresh = numStages - (kept != nullptr ? 1 : 0);

    // Nothing to remove, nothing to insert, and the kept tuner already holds every value
    // and tag: the no-op, without a transaction.
    if (tagged.isEmpty() && numFresh == 0 && keptWrites.empty() && ! keptFlipsBypass && ! keptRetags)
        return okResult (cmd, resultFor (false, false, false, kept));

    // Capacity, counted as it will be once every tagged stage is gone. The engine's
    // insertPlugin drops a plugin silently at the limit, hidden mixer elements included.
    const int limit = eng.engine().getEngineBehaviour().getEditLimits().maxPluginsOnTrack;
    if (list.size() - tagged.size() + numFresh > limit)
        return errResult (cmd, "no room on this track for the preset's " + juce::String (numStages)
                               + " effects (a track holds at most " + juce::String (limit) + ")");

    // Where the chain goes: around the kept tuner, else where the first of the stages being
    // replaced was, else ahead of the first send and the fader, else at the end.
    auto insertIndexNow = [&]
    {
        auto plugins = list.getPlugins();
        for (int i = 0; i < plugins.size(); ++i)
            if (dynamic_cast<te::VolumeAndPanPlugin*> (plugins[i].get()) != nullptr
                || dynamic_cast<te::AuxSendPlugin*> (plugins[i].get()) != nullptr)
                return i;
        return plugins.size();
    };
    const bool replacing = ! tagged.isEmpty();
    const int replaceAt = replacing ? list.indexOf (tagged.getFirst()) : -1;

    // A NEWLY inserted AutoTune takes the song's key when the song has an explicit one
    // (major or minor); otherwise the file's root/scale stand. A kept tuner's key is never
    // written at all. The song has no detune, so a new tuner's is the file's, or that of
    // the vocal pair's other lane (a file older than schema 3 has no detune to replace).
    TrackPreset built = preset;
    if (kept == nullptr && tunerStage >= 0)
        if (const auto cents = pairDetune (*track))
        {
            auto& stage = built.stages[(size_t) tunerStage];
            const ParamSpec* spec = nullptr;
            for (int i = 0; i < stage.processor->numParams; ++i)
                if (juce::String (stage.processor->params[i].id) == "detune")
                    spec = &stage.processor->params[i];
            if (spec != nullptr && stage.findParam ("detune") == nullptr)
            {
                ParamValue added;
                added.spec = spec;
                stage.params.push_back (added);
            }
            for (auto& p : stage.params)
                if (p.spec == spec)
                {
                    p.canonical = (double) *cents;
                    p.native = *cents;
                }
        }
    {
        const auto node = eng.edit().state.getChildWithName (ids::MOSH_PROJECT);
        const auto tonic = node.getProperty (ids::musicalTonic).toString();
        const auto seed = tunerSeedFromSongKey (node.hasProperty (ids::musicalTonic),
                                                mosh::scalepreview::pitchClassOf (tonic.toStdString()),
                                                node.getProperty (ids::musicalMode, kDefaultKeyMode).toString());
        if (seed.root >= 0)
            for (int i = 0; i < numStages; ++i)
            {
                auto& stage = built.stages[(size_t) i];
                if (juce::String (stage.processor->type) != kTunerType || (kept != nullptr && i == tunerStage))
                    continue;
                for (auto& p : stage.params)
                    if (isTunerKeyParam (*stage.processor, *p.spec))
                    {
                        const int v = juce::String (p.spec->id) == "root" ? seed.root : seed.scale;
                        p.canonical = (double) v;
                        p.native = (float) v;
                    }
            }
    }

    // Finished PLUGIN trees, built with a null undo manager — still no engine contact.
    const bool remap = eng.engine().getEngineBehaviour().arePluginsRemappedWhenTempoChanges();
    juce::Array<juce::ValueTree> stageStates;
    for (int i = 0; i < numStages; ++i)
        stageStates.add (kept != nullptr && i == tunerStage ? juce::ValueTree() : makeStageState (built, i, remap));

    // ── apply: one transaction ───────────────────────────────────────────────────────
    beginTxn (cmd);
    auto& um = undoManager();

    // Rollback. Unreachable in real use — everything that can fail was checked above —
    // and exercised only through the selftest fault points. Outside a batch this
    // transaction is ours alone, so undoing it is exact and JUCE discards the undone set
    // (nothing is left redoable). Inside a batch "the current transaction" is the WHOLE
    // batch, so undoing it would take the batch's earlier commands too; there the pieces
    // are put back by hand, the kept tuner's values, bypass and tags included.
    struct Removed { juce::ValueTree state; int index; };
    juce::Array<Removed> removed;
    juce::Array<te::Plugin::Ptr> inserted;
    struct KeptBefore { int paramIndex; float value; };
    std::vector<KeptBefore> keptBefore;
    bool keptTouched = false, keptEnabledBefore = true;
    juce::NamedValueSet keptTagsBefore;
    static const juce::Identifier* const kTagIds[] = { &ids::moshPresetId, &ids::moshPresetRevision,
                                                       &ids::moshPresetStage, &ids::moshPresetName };
    if (kept != nullptr)
    {
        keptEnabledBefore = kept->isEnabled();
        for (auto* id : kTagIds)
            if (kept->state.hasProperty (*id))
                keptTagsBefore.set (*id, kept->state.getProperty (*id));
    }
    auto rollback = [&]
    {
        if (! inBatch)
        {
            if (um.getNumActionsInCurrentTransaction() > 0)
                um.undoCurrentTransactionOnly();
        }
        else
        {
            for (int i = inserted.size(); --i >= 0;)
                inserted[i]->deleteFromParent();
            for (const auto& r : removed)             // ascending, so each index is valid as it lands
                list.insertPlugin (r.state, r.index);
            if (kept != nullptr && keptTouched)
            {
                for (auto it = keptBefore.rbegin(); it != keptBefore.rend(); ++it)
                    if (auto param = kept->getAutomatableParameter (it->paramIndex))
                        if (! nativeMatches (param->getCurrentValue(), it->value))
                            um.perform (new SetPluginParamValueAction (*param, it->paramIndex, it->value));
                if (kept->isEnabled() != keptEnabledBefore)
                    kept->setEnabled (keptEnabledBefore);
                for (auto* id : kTagIds)
                {
                    if (keptTagsBefore.contains (*id))
                    {
                        if (kept->state.getProperty (*id) != *keptTagsBefore.getVarPointer (*id))
                            kept->state.setProperty (*id, *keptTagsBefore.getVarPointer (*id), &um);
                    }
                    else if (kept->state.hasProperty (*id))
                        kept->state.removeProperty (*id, &um);
                }
            }
        }
        synchronisePlaybackGraph();
    };
    auto fail = [&] (const juce::String& why)
    {
        rollback();
        return errResult (cmd, why);
    };

    // Create every new stage and prove it holds the preset BEFORE the track is touched.
    juce::Array<te::Plugin::Ptr> created;
    for (int i = 0; i < numStages; ++i)
    {
        if (kept != nullptr && i == tunerStage)
        {
            created.add (nullptr);
            continue;
        }
        auto plugin = eng.edit().getPluginCache().createNewPlugin (stageStates[i]);
        if (plugin == nullptr)
            return fail ("could not create the preset's " + juce::String (preset.stages[(size_t) i].processor->type));
        if (auto why = stageMismatch (*plugin, built.stages[(size_t) i]); why.isNotEmpty())
            return fail ("the preset did not load as written: " + why);
        created.add (plugin);
    }
    if (trackPresetFaultPoint_ == 1)
        return fail ("injected fault after creating the preset stages (selftest)");

    if (replacing)
    {
        for (auto* p : tagged)
        {
            removed.add ({ p->state, list.indexOf (p) });
            pluginHost.closeEditor (*p);
        }
        for (int i = tagged.size(); --i >= 0;)
            tagged[i]->deleteFromParent();
    }

    // Removing tagged stages cannot move anything ahead of the first of them, so that
    // position is still where the new group belongs. With a kept tuner the stages before
    // it in the preset go immediately before it and the rest immediately after it.
    const int base = kept != nullptr ? -1 : (replacing ? replaceAt : insertIndexNow());
    int afterKept = 0;
    for (int i = 0; i < numStages; ++i)
    {
        if (kept != nullptr && i == tunerStage)
            continue;
        const int at = kept == nullptr ? base + i
                     : i < tunerStage  ? list.indexOf (kept)
                                       : list.indexOf (kept) + 1 + afterKept++;
        list.insertPlugin (created[i], at, nullptr);
        inserted.add (created[i]);   // before the check: a misplaced insert must still be rolled back
        if (list.indexOf (created[i].get()) != at)
            return fail ("could not insert the preset's " + juce::String (preset.stages[(size_t) i].processor->type));
        if (trackPresetFaultPoint_ == 2 && inserted.size() == 1)
            return fail ("injected fault after inserting the first preset stage (selftest)");
    }

    // The kept tuner, in place: each non-key value that differs through the same undoable
    // action set_plugin_param uses (resolved by item id, safe across remove/undo), then its
    // bypass, then its tags. Key and Scale are never written.
    if (kept != nullptr)
    {
        const auto& stage = preset.stages[(size_t) tunerStage];
        keptTouched = true;
        for (const auto& w : keptWrites)
            if (auto param = kept->getAutomatableParameter (w.paramIndex))
            {
                keptBefore.push_back ({ w.paramIndex, param->getCurrentValue() });
                um.perform (new SetPluginParamValueAction (*param, w.paramIndex, w.native));
            }
        if (keptFlipsBypass)
            kept->setEnabled (! stage.bypassed);
        if (keptRetags)
        {
            auto& state = kept->state;
            auto setIfDiffers = [&] (const juce::Identifier& id, const juce::var& v)
            {
                if (! state.hasProperty (id) || state.getProperty (id) != v)
                    state.setProperty (id, v, &um);
            };
            setIfDiffers (ids::moshPresetId, preset.id);
            setIfDiffers (ids::moshPresetRevision, preset.revision);
            setIfDiffers (ids::moshPresetStage, tunerStage);
            setIfDiffers (ids::moshPresetName, preset.name);
        }
        if (trackPresetFaultPoint_ == 3)
            return fail ("injected fault after writing the kept AutoTune (selftest)");
    }
    synchronisePlaybackGraph();   // look-ahead is latency: the graph must hear the new value

    // Selftest only: the two ways a kept tuner's Detune can differ from the preflight's read.
    if (kept != nullptr && (trackPresetFaultPoint_ == 4 || trackPresetFaultPoint_ == 5))
        if (auto param = kept->getAutomatableParameterByID ("detune"))
        {
            if (trackPresetFaultPoint_ == 4)
                param->updateToFollowCurve (tracktion::TimePosition::fromSeconds (1.0));   // the rolling transport's own call
            else
                param->setParameter (param->getCurrentValue() + 7.0f, juce::sendNotificationSync);
        }

    // Readback from the live plugins. Reported as actual values; if they are not the
    // preset's, that is a failure. The kept tuner must still hold its own Key, Scale and
    // Detune, except one that has automation: while the song plays its value is the curve's
    // at that moment, so two reads of an untouched parameter differ. Nothing here wrote it.
    for (int i = 0; i < numStages; ++i)
    {
        if (kept != nullptr && i == tunerStage)
        {
            if (auto why = stageMismatch (*kept, preset.stages[(size_t) i], TunerKey::ignore); why.isNotEmpty())
                return fail ("the preset did not read back as written on the AutoTune: " + why);
            for (size_t k = 0; k < std::size (kTuningIds); ++k)
            {
                auto param = kept->getAutomatableParameterByID (kTuningIds[k]);
                if (param != nullptr && param->hasAutomationPoints())
                    continue;
                if (param == nullptr || ! nativeMatches (param->getCurrentValue(), keptTuning[k]))
                    return fail ("the AutoTune's " + juce::String (kTuningIds[k]) + " changed while the preset was applied");
            }
            continue;
        }
        if (auto why = stageMismatch (*created[i], built.stages[(size_t) i]); why.isNotEmpty())
            return fail ("the preset did not read back as written: " + why);
    }

    logLine (cmd, args, true, {}, true);
    emitSnapshotInvalidated();
    reactiveTouchTrack (trackId);   // the track's sound changed → re-bounce anything layered on it
    return okResult (cmd, resultFor (true, replacing, false, kept));
}

// ─────────────────────────────────────────────────────────────────────────────
// The user's own track-chain presets — save_track_preset {trackId, name, overwrite?}
// and delete_track_preset {file}.
//
// SAVE writes the track's visible effect chain as a schema-3 preset file in the user
// library (<presetsUserRoot>/track-chain/user.<slug>.json). It is file I/O only: nothing
// in the Edit is read through the UndoManager or written at all, no plugin is re-tagged,
// no transaction is opened, and the log line is undoable:false. It is allowed while
// recording for the same reason.
//
// What is saved is what the DSP reads right now (TrackPresetEngine.h::captureStage), and
// a file is written only after it has been PROVED: the text is put back through
// parseTrackPreset, and every parsed stage through stageMismatch against the live plugin
// it came from. A chain that cannot be held exactly is refused with a sentence the
// producer can act on, and nothing is written:
//   • no effects, or more than a preset holds;
//   • a third-party plugin, a RAVE insert, or a Mosh effect the table does not have;
//   • a parameter with automation (there is no single value to save);
//   • a compressor at its maximum ratio (infinity to 1 is not a number a file holds).
// A name whose slug is already taken is refused with data {exists:true, existingTitle,
// file} so the UI can offer Replace; `overwrite:true` replaces it and raises `revision`.
//
// DELETE removes one file from the user library and nothing else: the path must be a
// plain .json directly inside <presetsUserRoot>/track-chain, a bundled preset is refused
// by name, and a symbolic link is refused rather than followed. Permanent. Any role in
// <presetsUserRoot>/defaults.json that names the deleted file is cleared.
//
// UI-only, like apply_track_preset: not in the agent catalog and not transaction-safe.
namespace
{
    constexpr const char* kCantSave = "Can't save: ";

    /** Drop every role in <userRoot>/defaults.json whose track-chain default is `stem`.
        Returns the roles cleared. A missing or unreadable defaults file is left alone. */
    juce::StringArray clearTrackChainDefaultsNaming (const juce::File& userRoot, const juce::String& stem)
    {
        juce::StringArray cleared;
        const auto file = userRoot.getChildFile ("defaults.json");
        if (! file.existsAsFile() || file.getSize() > 1024 * 1024)
            return cleared;
        juce::var doc;
        if (juce::JSON::parse (file.loadFileAsString(), doc).failed())
            return cleared;
        auto* roles = doc.getProperty ("trackChain", var()).getDynamicObject();
        if (roles == nullptr)
            return cleared;
        for (const auto& role : roles->getProperties())
            if (role.value.isString() && role.value.toString() == stem)
                cleared.add (role.name.toString());
        if (cleared.isEmpty())
            return cleared;
        for (const auto& role : cleared)
            roles->removeProperty (juce::Identifier (role));
        if (! writeTextAtomically (file, juce::JSON::toString (doc)))
            cleared.clear();
        return cleared;
    }
}

juce::var MoshOps::cmdSaveTrackPreset (const juce::var& args)
{
    using namespace trackpreset;
    static const juce::String cmd ("save_track_preset");

    // ── preflight: the track ─────────────────────────────────────────────────────────
    const auto trackId = args.getProperty ("trackId", var()).toString();
    if (trackId.isEmpty())
        return errResult (cmd, "trackId is required -- a preset is saved from one named track");
    auto* track = findTrack (trackId);
    if (track == nullptr)
        return errResult (cmd, "no track: " + trackId);
    const auto trackType = track->state.getProperty (ids::trackType, "audio").toString();
    if (trackType != "audio")
        return errResult (cmd, "a preset is saved from an audio track; this is a " + trackType + " track");
    if (trackHasInstrument (*track))
        return errResult (cmd, "this track hosts an instrument; a preset is saved from an audio track");
    if (firstAuxReturnOn (*track) != nullptr)
        return errResult (cmd, "this is a return track; save the preset from the vocal track that feeds it");

    // ── preflight: the name ──────────────────────────────────────────────────────────
    const auto nameArg = args.getProperty ("name", var());
    const auto name = nameArg.isString() ? nameArg.toString().trim() : juce::String();
    if (name.isEmpty())
        return errResult (cmd, "give the preset a name");
    if (name.length() > 64)
        return errResult (cmd, "a preset name is at most 64 characters");
    const auto slug = slugForName (name);
    if (slug.isEmpty())
        return errResult (cmd, "give the preset a name");
    const juce::String id = "user." + slug;
    const bool overwrite = (bool) args.getProperty ("overwrite", false);

    // ── preflight: the chain ─────────────────────────────────────────────────────────
    const auto chain = visibleChain (*track);
    if (chain.isEmpty())
        return errResult (cmd, juce::String (kCantSave) + "this track has no effects yet.");
    if (chain.size() > kMaxStages)
        return errResult (cmd, juce::String (kCantSave) + "this track has " + juce::String (chain.size())
                               + " effects and a preset holds at most " + juce::String (kMaxStages) + ".");

    TrackPreset preset;
    preset.schema = kSchema;
    preset.id = id;
    preset.name = name;
    preset.targetTrackType = "audio";

    for (auto* p : chain)
    {
        const auto shown = effectiveBuiltinName (*p);
        if (dynamic_cast<te::ExternalPlugin*> (p) != nullptr)
            return errResult (cmd, juce::String (kCantSave) + shown + " is a third-party plugin. "
                                   "Presets hold Mosh's built-in effects only.");
        const auto* processor = findProcessor (p->getPluginType(), kSchema);
        if (processor == nullptr)
            return errResult (cmd, juce::String (kCantSave) + shown + " can't be saved in a preset. "
                                   "Presets hold Mosh's built-in effects only.");

        auto captured = captureStage (*p, *processor);
        switch (captured.refusal)
        {
            case Capture::Refusal::none:
                break;
            case Capture::Refusal::automated:
                return errResult (cmd, juce::String (kCantSave) + captured.what + " on " + shown + " is automated");
            case Capture::Refusal::notFinite:
                if (captured.param != nullptr && captured.param->encoding == Encoding::ratioToSlope)
                    return errResult (cmd, juce::String (kCantSave) + "the " + shown + "'s ratio is at its maximum "
                                           "(infinity to 1), which a preset can't hold. Turn the ratio down a little and save again.");
                return errResult (cmd, juce::String (kCantSave) + captured.what + " on " + shown + " has no value a preset can hold");
            case Capture::Refusal::missingParameter:
            case Capture::Refusal::unreadableState:
                return errResult (cmd, juce::String (kCantSave) + shown + " did not report its '" + captured.what + "' setting");
        }
        preset.stages.push_back (std::move (captured.stage));
    }

    // ── preflight: the file ──────────────────────────────────────────────────────────
    const auto dir = presetsUserRoot().getChildFile (kLibraryKey);
    const auto file = dir.getChildFile (id + ".json");
    const bool existed = file.exists() || file.isSymbolicLink();
    int revision = 0;
    if (existed)
    {
        if (file.isSymbolicLink() || ! file.existsAsFile())
            return errResult (cmd, juce::String (kCantSave) + file.getFileName() + " in your preset folder is not a plain file");
        ParseResult old;
        if (file.getSize() <= 1024 * 1024)
            old = parseTrackPresetText (file.loadFileAsString());
        if (! overwrite)
        {
            const auto existingTitle = old.ok ? old.preset.name : file.getFileNameWithoutExtension();
            auto refused = errResult (cmd, "preset exists: " + existingTitle);
            auto* data = new DynamicObject();
            data->setProperty ("exists", true);
            data->setProperty ("existingTitle", existingTitle);
            data->setProperty ("id", id);
            data->setProperty ("file", file.getFullPathName());
            refused.getDynamicObject()->setProperty ("data", var (data));
            return refused;
        }
        if (old.ok)
            revision = juce::jmin (old.preset.revision + 1, 1000000);
    }
    preset.revision = revision;

    {
        auto* provenance = new DynamicObject();
        provenance->setProperty ("source", "user");
        provenance->setProperty ("savedAt", juce::Time::getCurrentTime().toISO8601 (true));
       #if defined (MOSH_VERSION_STRING)
        provenance->setProperty ("appVersion", juce::String (MOSH_VERSION_STRING));
       #else
        provenance->setProperty ("appVersion", "unknown");
       #endif
        provenance->setProperty ("fromTrack", track->getName());
        preset.provenance = var (provenance);
        auto* validation = new DynamicObject();
        validation->setProperty ("listening", "not reviewed");
        preset.validation = var (validation);
    }

    // ── proof: the text reads back as this chain ─────────────────────────────────────
    const auto text = trackPresetToText (preset);
    const auto proved = parseTrackPresetText (text);
    if (! proved.ok)
        return errResult (cmd, juce::String (kCantSave) + proved.error);
    if ((int) proved.preset.stages.size() != chain.size())
        return errResult (cmd, juce::String (kCantSave) + "the preset did not read back as written");
    for (int i = 0; i < chain.size(); ++i)
        if (auto why = stageMismatch (*chain[i], proved.preset.stages[(size_t) i]); why.isNotEmpty())
            return errResult (cmd, juce::String (kCantSave) + effectiveBuiltinName (*chain[i])
                                   + " did not read back as written: " + why);

    // ── write ────────────────────────────────────────────────────────────────────────
    if (! writeTextAtomically (file, text))
        return errResult (cmd, "could not write the preset file: " + file.getFullPathName());

    juce::Array<var> stages;
    for (const auto& stage : proved.preset.stages)
    {
        auto* so = new DynamicObject();
        so->setProperty ("processor", juce::String (stage.processor->type));
        so->setProperty ("bypassed", stage.bypassed);
        stages.add (var (so));
    }
    auto* data = new DynamicObject();
    data->setProperty ("id", id);
    data->setProperty ("name", name);
    data->setProperty ("file", file.getFullPathName());
    data->setProperty ("revision", revision);
    data->setProperty ("overwritten", existed);
    data->setProperty ("stages", stages);
    logLine (cmd, args, true, {}, false);
    return okResult (cmd, var (data));
}

juce::var MoshOps::cmdDeleteTrackPreset (const juce::var& args)
{
    using namespace trackpreset;
    static const juce::String cmd ("delete_track_preset");

    const auto fileArg = args.getProperty ("file", var()).toString();
    if (fileArg.isEmpty() || ! juce::File::isAbsolutePath (fileArg))
        return errResult (cmd, "file is required -- the preset's path from list_presets");
    const juce::File file (fileArg);

    // Bundled first, so the refusal says why rather than "not in your library".
    const auto bundledRoot = presetsBundledRoot();
    if (file == bundledRoot || file.isAChildOf (bundledRoot))
        return errResult (cmd, "Built-in presets can't be deleted.");

    // Exactly <user root>/track-chain/<name>.json: compared as paths, never resolved, so
    // nothing reached through a link or a deeper folder qualifies.
    const auto userRoot = presetsUserRoot();
    if (file.getParentDirectory() != userRoot.getChildFile (kLibraryKey)
        || file.getFileExtension().toLowerCase() != ".json")
        return errResult (cmd, "not a preset in your library: " + fileArg);
    if (file.isSymbolicLink() || file.getParentDirectory().isSymbolicLink())
        return errResult (cmd, "this preset is a link to a file somewhere else; remove it in Finder instead");
    if (! file.existsAsFile())
        return errResult (cmd, "preset file not found: " + fileArg);

    // The title, for the result. A broken file is still deletable; it goes by its file name.
    juce::String title = file.getFileNameWithoutExtension();
    if (file.getSize() <= 1024 * 1024)
        if (const auto parsed = parseTrackPresetText (file.loadFileAsString()); parsed.ok)
            title = parsed.preset.name;

    if (! file.deleteFile())
        return errResult (cmd, "could not delete the preset file: " + fileArg);

    juce::Array<var> cleared;
    for (const auto& role : clearTrackChainDefaultsNaming (userRoot, file.getFileNameWithoutExtension()))
        cleared.add (role);

    auto* data = new DynamicObject();
    data->setProperty ("file", file.getFullPathName());
    data->setProperty ("name", title);
    data->setProperty ("clearedDefaults", cleared);
    logLine (cmd, args, true, {}, false);
    return okResult (cmd, var (data));
}

// ─────────────────────────────────────────────────────────────────────────────
// set_default_track_preset {role: "lead"|"adlibs", file: string|null}
//
// Names the track chain a new recording song puts on the Lead vocal (and its Takes lane)
// or on Ad-libs, on this Mac. `file` is a track-chain preset from list_presets, the
// user's or a bundled one, and must parse; null puts the role back on the Mosh default.
// It writes <presetsUserRoot>/defaults.json and nothing else: no Edit state, no
// transaction, undoable:false. new_project {template:"vocal"} reads it
// (MoshOps.ProjectIo.cpp); list_presets reports it as `defaultFor`.
//
// UI-only, like the other preset commands.
// ─────────────────────────────────────────────────────────────────────────────
MoshOps::DefaultTrackChain MoshOps::defaultTrackChain (const juce::String& role) const
{
    DefaultTrackChain out;
    const auto userRoot = presetsUserRoot();
    out.stem = trackChainDefaultStem (readDefaultsDocument (userRoot), role);
    if (out.stem.isEmpty())
        return out;
    const auto leaf = out.stem + ".json";
    const auto userFile = userRoot.getChildFile (trackpreset::kLibraryKey).getChildFile (leaf);
    const auto bundledFile = presetsBundledRoot().getChildFile (trackpreset::kLibraryKey).getChildFile (leaf);
    if (userFile.existsAsFile())         { out.file = userFile;    out.source = "user"; }
    else if (bundledFile.existsAsFile()) { out.file = bundledFile; out.source = "bundled"; }
    else return out;
    if (out.file.getSize() <= 1024 * 1024)
        if (const auto parsed = trackpreset::parseTrackPresetText (out.file.loadFileAsString()); parsed.ok)
        {
            out.valid = true;
            out.title = parsed.preset.name;
        }
    return out;
}

juce::var MoshOps::cmdSetDefaultTrackPreset (const juce::var& args)
{
    using namespace trackpreset;
    static const juce::String cmd ("set_default_track_preset");

    const auto roleArg = args.getProperty ("role", var());
    const auto role = roleArg.isString() ? roleArg.toString() : juce::String();
    if (! isTrackChainDefaultRole (role))
        return errResult (cmd, "role must be \"lead\" or \"adlibs\"");

    // null (or no `file` at all) clears the role; anything else must be a path.
    const auto fileArg = args.getProperty ("file", var());
    const bool clearing = fileArg.isVoid() || fileArg.isUndefined();
    if (! clearing && ! fileArg.isString())
        return errResult (cmd, "file must be a preset's path from list_presets, or null to go back to the Mosh default");

    const auto userRoot = presetsUserRoot();
    juce::String stem;
    if (! clearing)
    {
        const auto path = fileArg.toString();
        if (path.isEmpty() || ! juce::File::isAbsolutePath (path))
            return errResult (cmd, "file must be a preset's path from list_presets, or null to go back to the Mosh default");
        const juce::File file (path);
        const auto parent = file.getParentDirectory();
        if ((parent != userRoot.getChildFile (kLibraryKey) && parent != presetsBundledRoot().getChildFile (kLibraryKey))
            || file.getFileExtension().toLowerCase() != ".json")
            return errResult (cmd, "not a track preset in the library: " + path);
        if (! file.existsAsFile())
            return errResult (cmd, "preset file not found: " + path);
        if (file.getSize() > 1024 * 1024)
            return errResult (cmd, "preset file too large");
        if (const auto parsed = parseTrackPresetText (file.loadFileAsString()); ! parsed.ok)
            return errResult (cmd, "this preset can't be a default: " + parsed.error);
        stem = file.getFileNameWithoutExtension();
    }

    // Keep whatever else a readable defaults.json holds; replace one that is not readable.
    const auto defaultsFile = userRoot.getChildFile ("defaults.json");
    auto doc = readDefaultsDocument (userRoot);
    const bool hadDocument = doc.getDynamicObject() != nullptr;
    const bool unreadable = ! hadDocument && defaultsFile.exists();
    if (! hadDocument)
        doc = var (new DynamicObject());
    auto* root = doc.getDynamicObject();
    if (root->getProperty ("trackChain").getDynamicObject() == nullptr)
        root->setProperty ("trackChain", var (new DynamicObject()));
    auto* roles = root->getProperty ("trackChain").getDynamicObject();
    const auto before = roles->getProperty (juce::Identifier (role));

    bool write = unreadable;
    if (clearing)
    {
        if (roles->hasProperty (juce::Identifier (role)))
        {
            roles->removeProperty (juce::Identifier (role));
            write = true;
        }
    }
    else if (! before.isString() || before.toString() != stem)
    {
        // removeProperty first: setProperty is a no-op on a loosely equal value.
        roles->removeProperty (juce::Identifier (role));
        roles->setProperty (juce::Identifier (role), stem);
        write = true;
    }
    if (write)
    {
        root->removeProperty ("schema");
        root->setProperty ("schema", 1);
        if (! writeTextAtomically (defaultsFile, juce::JSON::toString (doc)))
            return errResult (cmd, "could not write " + defaultsFile.getFullPathName());
    }

    auto* defaults = new DynamicObject();
    for (auto* r : kTrackChainDefaultRoles)
    {
        const auto chain = defaultTrackChain (r);
        if (chain.file == juce::File())
        {
            defaults->setProperty (r, var());   // not set, or the file it names is gone
            continue;
        }
        auto* entry = new DynamicObject();
        entry->setProperty ("name", chain.stem);
        entry->setProperty ("title", chain.valid ? chain.title : chain.stem);
        entry->setProperty ("file", chain.file.getFullPathName());
        entry->setProperty ("source", chain.source);
        entry->setProperty ("valid", chain.valid);
        defaults->setProperty (r, var (entry));
    }
    auto* data = new DynamicObject();
    data->setProperty ("role", role);
    data->setProperty ("changed", write);
    data->setProperty ("defaults", var (defaults));
    logLine (cmd, args, true, {}, false);
    return okResult (cmd, var (data));
}

bool MoshOps::drumKitAvailable (const juce::String& kitId) const
{
    const auto dir = drumKitDir();
    for (auto& pad : kDefaultKit)
        if (dir.getChildFile (pad.file).existsAsFile())
            return true;
    return false;
}

// DRM-001 — the track's existing te::SamplerPlugin, or a fresh one created via the
// Edit's PluginCache (so the inserted plugin IS the one we hold — see cmdLoadPlugin)
// and inserted at the FRONT of the chain (instrument-first: it sources audio that
// the volume/fx downstream then process).
te::SamplerPlugin* MoshOps::ensureSampler (te::AudioTrack& track)
{
    for (auto* p : track.pluginList.getPlugins())
        if (auto* s = dynamic_cast<te::SamplerPlugin*> (p))
            return s;

    auto plugin = eng.edit().getPluginCache().createNewPlugin (te::SamplerPlugin::xmlTypeName, {});
    if (plugin == nullptr) return nullptr;
    track.pluginList.insertPlugin (plugin, 0, nullptr);   // front of chain
    return dynamic_cast<te::SamplerPlugin*> (plugin.get());
}

te::SamplerPlugin* MoshOps::findSampler (te::AudioTrack& track) const
{
    for (auto* p : track.pluginList.getPlugins())
        if (auto* s = dynamic_cast<te::SamplerPlugin*> (p))
            return s;
    return nullptr;
}

void MoshOps::settleSamplers()
{
    // The rebuild is SamplerPlugin::handleAsyncUpdate, and juce::AsyncUpdater already has the
    // exact flush for it: handleUpdateNowIfNeeded runs it now if (and only if) it is pending.
    // SamplerPlugin inherits AsyncUpdater privately, though, and a C-style cast is the one
    // conversion the language lets reach an inaccessible base. The static_assert keeps that
    // cast honest: should the base ever go, it fails the build instead of silently becoming
    // a reinterpret_cast. A bounded poll on the public getters would not do: they expose only
    // each sound's source, so a pad gain, pan or key edit (a lane mute) never shows as stale.
    static_assert (std::is_base_of_v<juce::AsyncUpdater, te::SamplerPlugin>,
                   "te::SamplerPlugin no longer derives from juce::AsyncUpdater; revisit settleSamplers()");
    JUCE_ASSERT_MESSAGE_THREAD
    for (auto* p : te::getAllPlugins (eng.edit(), false))
        if (auto* s = dynamic_cast<te::SamplerPlugin*> (p))
            ((juce::AsyncUpdater*) s)->handleUpdateNowIfNeeded();
}

// Parse / pack a comma-separated pitch set (the drumMute/drumSolo track props).
static juce::SortedSet<int> parseLanePitches (const juce::String& s)
{
    juce::SortedSet<int> set;
    for (auto& tok : juce::StringArray::fromTokens (s, ",", ""))
        if (tok.trim().isNotEmpty()) set.add (tok.trim().getIntValue());
    return set;
}

// The i-th SOUND child of a sampler's state. te::SamplerPlugin::getSound does exactly
// this walk to resolve a pad index, but it is private — and every pad index in this file
// comes from that same numbering, so the two must agree.
static juce::ValueTree soundTreeAt (te::SamplerPlugin& sampler, int index)
{
    int n = 0;
    for (auto v : sampler.state)
        if (v.hasType (te::IDs::SOUND))
            if (n++ == index)
                return v;
    return {};
}

// The quietest gain the engine will actually STORE. te::SamplerPlugin clamps every gain
// write to [-48, +48] dB, in setSoundGains and again in the SamplerSound constructor, so
// -48 dB is silence as far as this plugin is concerned. Writing -100 does not store -100;
// it stores -48. (That mattered — see applyDrumLaneGains below.)
static constexpr float kPadMuteDb = -48.0f;

void MoshOps::applyDrumLaneGains (te::AudioTrack& track)
{
    auto* sampler = findSampler (track);
    if (sampler == nullptr) return;

    const auto muted = parseLanePitches (track.state.getProperty (ids::drumMute, "").toString());
    const auto solo  = parseLanePitches (track.state.getProperty (ids::drumSolo, "").toString());
    const bool soloActive = solo.size() > 0;

    for (int i = 0; i < sampler->getNumSounds(); ++i)
    {
        const int  key        = sampler->getKeyNote (i);
        const bool shouldMute = soloActive ? ! solo.contains (key) : muted.contains (key);

        auto sound = soundTreeAt (*sampler, i);
        if (! sound.isValid()) continue;

        // Whether a pad is currently silenced is recorded EXPLICITLY — the presence of the
        // parked gain is the flag — and never inferred from the gain itself. Inferring it
        // is precisely what broke this: the old code muted by writing -100 and detected
        // mute by reading back <= -99, but both values sit outside the engine's clamp, so
        // the stored gain was always -48, the restore branch never once fired, and a muted
        // lane stayed 48 dB down forever (persisting through save/reload). The selftest
        // beside it stayed green the whole time because it only ever asserted that the
        // muted-pitch SET rode the snapshot; nothing read a pad gain.
        const bool isMuted = sound.hasProperty (ids::moshPadGainDb);
        if (shouldMute == isMuted) continue;             // already in the state we want

        if (shouldMute)
        {
            // Park the pad's own gain before silencing it. NOTE for any future per-pad
            // gain control: while a pad is muted this parked copy — not the live gain —
            // is the user's setting, so a gain edit must be written HERE instead.
            sound.setProperty (ids::moshPadGainDb, sampler->getSoundGainDb (i), &undoManager());
            sampler->setSoundGains (i, kPadMuteDb, sampler->getSoundPan (i));
        }
        else
        {
            const auto parked = (float) (double) sound.getProperty (ids::moshPadGainDb, 0.0);
            sound.removeProperty (ids::moshPadGainDb, &undoManager());
            sampler->setSoundGains (i, parked, sampler->getSoundPan (i));
        }
    }
}

// plugin.sampler (docs/02_MOSHOPS_CONTRACT.md, Snapshot): every sound of one sampler, read
// from the SOUND children of its persisted state in one walk (the numbering every pad index
// uses, see soundTreeAt). Never from getSoundMedia / getSoundFile / getSoundLength, which
// read the list the sampler loads asynchronously, under the lock its audio thread takes, and
// which is empty or stale until that load has run. track.drumPads is a separate, older
// reading of the primary sampler and is left as it is.
//
// Per sound: `file` is the persisted source string; `path` is where the sampler finds it
// (resolved through the edit's filePathResolver, as the sampler resolves it, so an
// edit-relative source after Save-As is still absolute here; "" if it cannot be resolved);
// `missing` is true when nothing is at `path`. `silenced` is the parked-gain flag
// applyDrumLaneGains sets for a muted lane AND for a pad silenced by another lane's solo;
// `userGainDb` is the producer's level (the parked copy while silenced, else the live gain).
// `addressNote` is the lowest note the pad commands' narrowest-range rule resolves to THIS
// sound, absent when every note it covers reaches a narrower one. The file's length, rate
// and channels come from te::AudioFile's info (cached by the AudioFileManager; it takes
// only that cache's lock, never the sampler's).
juce::var MoshOps::samplerToVar (te::SamplerPlugin& sampler, te::AudioTrack* owner)
{
    std::vector<juce::ValueTree> sounds;
    for (auto v : sampler.state)
        if (v.hasType (te::IDs::SOUND))
            sounds.push_back (v);
    std::vector<std::pair<int, int>> ranges;
    for (const auto& sound : sounds)
        ranges.emplace_back ((int) sound[te::IDs::minNote], (int) sound[te::IDs::maxNote]);

    auto& edit = eng.edit();
    Array<var> list;
    for (int i = 0; i < (int) sounds.size(); ++i)
    {
        const auto& sound = sounds[(size_t) i];
        const auto source = sound[te::IDs::source].toString();
        const auto file = te::SourceFileReference::findFileFromString (edit, source);
        const bool resolved = file != juce::File();
        const bool exists = resolved && file.existsAsFile();
        const float gainDb = (float) sound[te::IDs::gainDb];
        const bool silenced = sound.hasProperty (ids::moshPadGainDb);
        const int lo = ranges[(size_t) i].first, hi = ranges[(size_t) i].second;

        auto* o = new DynamicObject();
        o->setProperty ("index", i);
        o->setProperty ("name", sound[te::IDs::name].toString());
        o->setProperty ("file", source);
        o->setProperty ("path", resolved ? file.getFullPathName() : juce::String());
        o->setProperty ("missing", ! exists);
        o->setProperty ("pitch", (int) sound[te::IDs::keyNote]);
        o->setProperty ("minNote", lo);
        o->setProperty ("maxNote", hi);
        o->setProperty ("gainDb", gainDb);
        o->setProperty ("userGainDb", silenced ? (float) sound[ids::moshPadGainDb] : gainDb);
        o->setProperty ("silenced", silenced);
        o->setProperty ("pan", (float) sound[te::IDs::pan]);
        o->setProperty ("openEnded", (bool) sound[te::IDs::openEnded]);
        if (const int group = (int) sound.getProperty (ids::moshChokeGroup, 0); group > 0)
            o->setProperty ("chokeGroup", group);
        o->setProperty ("mode", lo == hi ? "drum" : (lo == 0 && hi == 127 ? "melodic" : "range"));
        for (int note = juce::jmax (0, lo); note <= juce::jmin (127, hi); ++note)
            if (narrowestSoundCovering (ranges, note) == i)
            {
                o->setProperty ("addressNote", note);
                break;
            }
        if (exists)
        {
            const auto info = te::AudioFile (eng.engine(), file).getInfo();
            if (info.sampleRate > 0)
            {
                o->setProperty ("durationSec", (double) info.lengthInSamples / info.sampleRate);
                o->setProperty ("sampleRate", info.sampleRate);
                o->setProperty ("channels", info.numChannels);
            }
        }
        list.add (var (o));
    }

    auto* o = new DynamicObject();
    // The sampler the pad commands (set_drum_pad, clear_drum_pad, assign_sample,
    // load_drum_kit, set_drum_lane's gains) address: the first one on the track.
    const bool primary = owner != nullptr && findSampler (*owner) == &sampler;
    o->setProperty ("primary", primary);
    if (primary)
        if (const auto kit = owner->state.getProperty (ids::drumKitId, "").toString(); kit.isNotEmpty())
            o->setProperty ("kit", kit);
    o->setProperty ("sounds", list);
    // The engine's own limits (tracktion_SamplerPlugin.cpp): 32 simultaneous voices, 64
    // sounds per sampler, every gain clamped to [-48, +48] dB.
    auto* limits = new DynamicObject();
    limits->setProperty ("maxVoices", 32);
    limits->setProperty ("maxSounds", 64);
    limits->setProperty ("minGainDb", -48);
    limits->setProperty ("maxGainDb", 48);
    o->setProperty ("limits", var (limits));
    return var (o);
}

// FL drum-lane mute/solo. Stores the muted/soloed GM pitches on the track and applies
// them as sampler pad gains (a muted lane's pad is silenced; soloing lanes silences
// the rest). State persists with the Edit and rides the snapshot for the UI.
juce::var MoshOps::cmdSetDrumLane (const juce::var& args)
{
    auto* track = findTrack (args.getProperty ("trackId", var()).toString());
    if (track == nullptr) return errResult ("set_drum_lane", "no track");
    const int note = juce::jlimit (-1, 127, (int) args.getProperty ("note", -1));
    if (note < 0) return errResult ("set_drum_lane", "note (0-127) required");

    auto pack = [] (const juce::SortedSet<int>& set) {
        juce::StringArray a;
        for (int i = 0; i < set.size(); ++i) a.add (juce::String (set[i]));
        return a.joinIntoString (",");
    };

    beginTxn ("set_drum_lane");
    auto muted = parseLanePitches (track->state.getProperty (ids::drumMute, "").toString());
    auto solo  = parseLanePitches (track->state.getProperty (ids::drumSolo, "").toString());
    if (args.hasProperty ("mute")) { if ((bool) args.getProperty ("mute", false)) muted.add (note); else muted.removeValue (note); }
    if (args.hasProperty ("solo")) { if ((bool) args.getProperty ("solo", false)) solo.add (note);  else solo.removeValue (note); }
    track->state.setProperty (ids::drumMute, pack (muted), &undoManager());
    track->state.setProperty (ids::drumSolo, pack (solo),  &undoManager());
    applyDrumLaneGains (*track);

    auto* data = new DynamicObject();
    data->setProperty ("trackId", track->itemID.toString());
    data->setProperty ("note", note);
    data->setProperty ("muted", muted.contains (note));
    data->setProperty ("solo",  solo.contains (note));
    logLine ("set_drum_lane", args, true, {}, true);
    emitSnapshotInvalidated();
    reactiveTouchTrack (args.getProperty ("trackId", var()).toString());   // Phase 3 — pad mute changes the bounce
    return okResult ("set_drum_lane", var (data));
}

// DRM-001 — clear a sampler and load the 8 bundled pads, each mapped to its GM
// pitch at unity (keyNote==minNote==maxNote) and open-ended (a short note rings the
// whole one-shot). Returns the number of pads actually loaded (0 ⇒ kit not found).
int MoshOps::loadDrumKitInto (te::SamplerPlugin& sampler, const juce::String& kitId)
{
    const auto dir = drumKitDir (kitId);

    // Confirm at least one pad is actually loadable BEFORE destroying the current
    // sounds — a missing/broken kit dir must be a no-op, never a silent wipe.
    bool anyPresent = false;
    for (auto& pad : kDefaultKit)
        if (dir.getChildFile (pad.file).existsAsFile()) { anyPresent = true; break; }
    if (! anyPresent)
        return 0;

    for (int i = sampler.getNumSounds(); --i >= 0;)
        sampler.removeSound (i);

    int loaded = 0;
    for (auto& pad : kDefaultKit)
    {
        auto f = dir.getChildFile (pad.file);
        if (! f.existsAsFile()) continue;

        const int idx = sampler.getNumSounds();
        if (sampler.addSound (f.getFullPathName(), pad.name, 0.0, 0.0 /*whole file*/, 0.0f).isNotEmpty())
            continue;
        sampler.setSoundParams (idx, pad.pitch, pad.pitch, pad.pitch);
        sampler.setSoundOpenEnded (idx, true);
        ++loaded;
    }

    // Resolve sample files now (see the pump note in cmdAssignSample). This pump runs in
    // the MIDDLE of the caller's transaction (load_drum_kit then records the kit and the
    // lane gains; create_track / set_track_type then add the track's meter), and Tracktion's
    // Edit::UndoTransactionTimer, if it is due (350 ms after a change it was told of in an
    // earlier pump), would call beginNewTransaction inside it and split the command into
    // two undo steps. Inhibited for the pump; it fires again on its next tick, after the
    // command.
    if (! eng.hasAudio())
    {
        const te::Edit::UndoTransactionInhibitor oneUndoStep (eng.edit());
        drainSamplerLoad (sampler);
    }

    return loaded;
}

// DRM-001 — auto-load the sane default instrument so a freshly-created MIDI/drum
// track is audible immediately, WITHOUT clobbering an instrument the user already
// chose. Drum ⇒ sampler + bundled kit; melodic ⇒ 4OSC (the best self-contained
// built-in synth). Discoverable, not magic: the loaded plugin shows up in the
// track's snapshot plugin rack and the header's instrument badge.
void MoshOps::ensureDefaultInstrument (te::AudioTrack& track, bool drum)
{
    if (trackHasInstrument (track))
        return;

    if (drum)
    {
        if (! drumKitAvailable())   // no kit → don't insert an empty, silent sampler
            return;
        if (auto* s = ensureSampler (track))
            loadDrumKitInto (*s);
        return;
    }

    if (auto plugin = eng.edit().getPluginCache().createNewPlugin ("4osc", {}))
    {
        track.pluginList.insertPlugin (plugin, 0, nullptr);   // front of chain (instrument)
        synchronisePlaybackGraph();
    }
}


// ─────────────────────────────────────────────────────────────────────────────
// Out-of-process hosting (docs/PLUGIN-SANDBOX-DESIGN-2026-12-13.md, slice S1).
//
// None of these three is an edit to the song, so none opens a transaction and all three
// are honestly undoable:false: a restart only replaces the helper process (the restored
// state and parameter values are the ones the Edit already holds), and the hosting mode
// is a machine preference for plug-ins loaded from now on.

namespace
{
juce::var sandboxResult (te::Plugin& plugin)
{
    auto* data = new juce::DynamicObject();
    data->setProperty ("plugin", plugin.getName());
    if (auto* ext = dynamic_cast<te::ExternalPlugin*> (&plugin))
        data->setProperty ("sandbox", mosh::sandbox::describe (ext->getAudioPluginInstance()));
    return juce::var (data);
}
} // namespace

juce::var MoshOps::restartSandboxedPlugin (const juce::String& name, te::Plugin* plugin, const juce::var& args)
{
    auto* ext = dynamic_cast<te::ExternalPlugin*> (plugin);
    if (ext == nullptr) return errResult (name, "no plugin");
    const auto error = mosh::sandbox::restart (ext->getAudioPluginInstance());
    if (error.isNotEmpty()) return errResult (name, error);
    logLine (name, args, true, {}, false);
    return okResult (name, sandboxResult (*plugin));
}

juce::var MoshOps::cmdRestartPlugin (const juce::var& args)
{
    return restartSandboxedPlugin ("restart_plugin",
                                   findPlugin (args.getProperty ("trackId", var()).toString(),
                                               (int) args.getProperty ("index", -1)),
                                   args);
}

juce::var MoshOps::cmdRestartMasterPlugin (const juce::var& args)
{
    return restartSandboxedPlugin ("restart_master_plugin",
                                   findMasterPlugin ((int) args.getProperty ("index", -1)), args);
}

juce::var MoshOps::cmdSetPluginHosting (const juce::var& args)
{
    mosh::sandbox::HostingMode mode;
    if (! mosh::sandbox::parseHostingMode (args.getProperty ("mode", var()).toString(), mode))
        return errResult ("set_plugin_hosting", "mode must be inProcess or sandboxEffects");
    if (mode == mosh::sandbox::HostingMode::sandboxEffects && ! mosh::sandbox::available())
        return errResult ("set_plugin_hosting", "plug-in sandboxing needs macOS 14.4 or later");
    if (! eng.pluginHostingFile().replaceWithText (mosh::sandbox::toString (mode)))
        return errResult ("set_plugin_hosting", "could not save the setting");
    mosh::sandbox::setHostingMode (mode);
    logLine ("set_plugin_hosting", args, true, {}, false);
    emitSnapshotInvalidated();
    return okResult ("set_plugin_hosting", pluginHostingToVar());
}

juce::var MoshOps::pluginHostingToVar()
{
    auto* o = new juce::DynamicObject();
    o->setProperty ("mode", mosh::sandbox::toString (mosh::sandbox::hostingMode()));
    o->setProperty ("available", mosh::sandbox::available());
    // Applies to plug-ins loaded (or reopened) after the change; loaded ones keep their host.
    o->setProperty ("appliesTo", "newly loaded plugins");
    return juce::var (o);
}

// The supervisor reports a state change (running / late / restarting / stopped) on the
// message thread; this finds which slot holds that instance and tells the UI.
void MoshOps::onSandboxStateChanged (juce::AudioPluginInstance& inst)
{
    auto describeSlot = [&] (te::Plugin& plugin, const juce::String& trackId, int index)
    {
        auto* p = new juce::DynamicObject();
        if (trackId.isNotEmpty()) p->setProperty ("trackId", trackId);
        else                      p->setProperty ("master", true);
        p->setProperty ("index", index);
        p->setProperty ("name", plugin.getName());
        p->setProperty ("sandbox", mosh::sandbox::describe (&inst));
        emit ("plugin_sandbox_state", juce::var (p));
        emitSnapshotInvalidated();
    };
    for (auto* track : te::getAudioTracks (eng.edit()))
    {
        auto plugins = track->pluginList.getPlugins();
        for (int i = 0; i < plugins.size(); ++i)
            if (auto* ext = dynamic_cast<te::ExternalPlugin*> (plugins[i].get()); ext != nullptr && ext->getAudioPluginInstance() == &inst)
                return describeSlot (*ext, track->itemID.toString(), i);
    }
    auto master = eng.edit().getMasterPluginList().getPlugins();
    for (int i = 0; i < master.size(); ++i)
        if (auto* ext = dynamic_cast<te::ExternalPlugin*> (master[i].get()); ext != nullptr && ext->getAudioPluginInstance() == &inst)
            return describeSlot (*ext, {}, i);
}
} // namespace mosh
