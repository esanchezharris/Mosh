#pragma once

// RFC 001 — MoshOps partial-class split: PRIVATE cross-TU helpers.
//
// Not installed anywhere; included only by the src/moshops/MoshOps*.cpp
// translation units. A helper lands here ONLY when the compiler forces it:
// an (ex-)anonymous-namespace helper referenced by BOTH a moved domain TU
// and code remaining in MoshOps.cpp. Everything else stays file-local in
// its own TU's anonymous namespace. Bodies are verbatim moves (plus the
// `inline` keyword) — never duplicated.

#include "plugins/hosting/sandbox/Sandbox.h"
#include <tracktion_engine/tracktion_engine.h>
#include <juce_data_structures/juce_data_structures.h>
#include "state/Ids.h"
#include "plugins/hosting/PluginHost.h"
#include "plugins/spectral/MasterSpectralTapPlugin.h"
#if MOSH_HAVE_ANIRA
 #include "plugins/transform/RaveInsertPlugin.h"
#endif

namespace te = tracktion::engine;

namespace mosh
{
    inline bool lyricTextIsCompleteForSing (const juce::String& text)
    {
        const auto t = text.trim();
        if (t.isEmpty() || t.contains ("___"))
            return false;
        for (auto p = t.getCharPointer(); ! p.isEmpty(); ++p)
            if (juce::CharacterFunctions::isLetterOrDigit (*p))
                return true;
        return false;
    }

    inline bool lyricLineIsAssertedForSing (const juce::ValueTree& line)
    {
        return line.hasProperty (ids::lyricScore)
            && line[ids::status].toString() == "asserted"
            && lyricTextIsCompleteForSing (line[ids::lyricText].toString());
    }

    // ── RFC 001 (A-PR2) — promoted from MoshOps.cpp's anonymous namespace ─────
    // Each entry below is referenced by BOTH a moved domain TU and code that
    // remains in MoshOps.cpp, so the compiler forces the promotion. Bodies are
    // verbatim moves (plus the `inline` keyword); their comments still describe
    // the original file-local intent and are kept unedited on purpose.

    // AL-008 — the id of the wave clip a render-layer landed on the "Neural Renders"
    // lane via accept_render. Stored on the MOSH_RENDERLAYER node so bypass_layer can
    // mute/un-mute THAT clip (the real audio re-route), not just flip a status flag.
    // File-local on purpose: this is a MoshOps mechanism detail, not a schema field in
    // src/state (the RenderLayer node is an open ValueTree; an extra string property is
    // round-trip-safe through save/load and ignored by the fingerprint).
    inline const juce::Identifier kLandedClipId ("landedClipId");

    // Phase 2 — discriminates the drum/MIDI "hidden audio beneath the MIDI" model from the
    // legacy "Neural Renders" lane landing. When true, the render-layer auto-applied beneath a
    // MIDI/drum clip: kLandedClipId is the HIDDEN audio clip (on the SAME track) and the source
    // MIDI clip was MUTED by us. Reset/remove use it to know to remove the hidden clip + un-mute
    // (vs the legacy lane, which never touches the source clip). File-local, round-trip-safe.
    inline const juce::Identifier kSourceMutedByLayer ("sourceMutedByLayer");

    // G14 — make a VolumeAndPanPlugin fader change UNDOABLE.
    //
    // vp->setVolumeDb()/setPan() route through the AutomatableParameter, whose
    // ValueTree writeback uses a NULL UndoManager (AttachedFloatValue::handleAsyncUpdate
    // -> CachedValue::setValue(.., nullptr)). So writing the fader inside a MoshOps
    // transaction produced an EMPTY transaction — undo restored nothing even though the
    // command logged undoable:true. A bare ValueTree write through the UndoManager would
    // record the property change, but on undo Tracktion deliberately refreshes only the
    // CachedValue and does NOT push the value back into the parameter's currentValue (the
    // atomic getVolumeDb()/getPan() — and thus snapshot() — read). So the parameter must
    // be replayed on perform/undo/redo, but without nesting another UndoManager action
    // while JUCE is already inside this UndoableAction. Tracktion's Mosh patch exposes
    // setParameterWithoutUndo for that replay path.
    struct SetFaderValueAction final : public juce::UndoableAction
    {
        SetFaderValueAction (te::VolumeAndPanPlugin& p, bool panNotVol, float newValue)
            : plugin (p), isPan (panNotVol), valueAfter (newValue),
              valueBefore (panNotVol ? p.getPan() : p.getVolumeDb()) {}

        bool perform() override     { apply (valueAfter);  return true; }
        bool undo() override        { apply (valueBefore); return true; }
        int  getSizeInUnits() override { return (int) sizeof (*this); }

        void apply (float v)
        {
            if (isPan)
            {
                if (v >= -0.005f && v <= 0.005f)
                    v = 0.0f;

                plugin.panParam->setParameterWithoutUndo (juce::jlimit (-1.0f, 1.0f, v),
                                                          juce::sendNotification);
            }
            else
            {
                plugin.volParam->setParameterWithoutUndo (juce::jlimit (0.0f, 1.0f,
                                                                         te::decibelsToVolumeFaderPosition (v)),
                                                          juce::sendNotification);
            }
        }

        te::VolumeAndPanPlugin& plugin;
        const bool  isPan;
        const float valueAfter;
        const float valueBefore;
    };

    // Step-1 slice 5 (R4) — make an AuxSendPlugin level/mute/pan change UNDOABLE on ONE
    // step with a synchronous readback.
    //
    // te::AuxSendPlugin::setGainDb/setMute/setPan (pinned engine + patches 0007/0008) go
    // through AutomatableParameter::setParameter, which does two things: it stores the new
    // value in the parameter's ATOMIC currentValue — what getGainDb()/isMute()/getPan(), and
    // so the snapshot's sends[].db/mute/pan, read — and it writes the backing CachedValue
    // (gainLevel/muted/pan) THROUGH the Edit's UndoManager (patch 0003's default
    // useUndoManager=true: AttachedValue::setValue → CachedValue::operator=). So the
    // transaction beginTxn opened holds a bare SetPropertyAction on the tree. Undo reverts
    // that property, and AutomatableParameter::valueTreePropertyChanged deliberately
    // refreshes only the CachedValue, never currentValue (the engine's own "we shouldn't
    // call attachedValue->updateParameterFromValue here" note) — so the readback stays at
    // the pre-undo value until the project is reopened, and the next set to that same
    // value short-circuits as "unchanged" and never reaches the file (R4, verified headless
    // 2026-09-05, docs/pivot-2026-09/evidence/2026-09-05/b6-three-undos.txt: one send edit
    // cost TWO undo steps because a deferred message-thread write followed the revert).
    //
    // Same fix shape as SetFaderValueAction: replay the parameter on perform/undo/redo via
    // setParameterWithoutUndo (patch 0003), which updates the atomic mirror AND the tree
    // (null UndoManager) in lockstep, so THIS action is the only entry in the transaction
    // and the readback is correct the moment undo returns. Same address discipline as
    // SetPluginParamValueAction (MoshOps.Plugins.cpp): an aux send is remove_send-reachable,
    // and undo of that removal re-creates a NEW Plugin object under the SAME EditItemID, so
    // hold the id, never a reference, and re-resolve through the PluginCache on every call
    // (unresolvable ⇒ safe no-op, not a use-after-free). lastVolumeBeforeMuteDb is not
    // mirrored: the engine only reads it to migrate pre-patch files that lack a `mute`
    // property, and every file this path writes has one.
    struct SetSendParamValueAction final : public juce::UndoableAction
    {
        enum class Which { level, mute, pan };

        SetSendParamValueAction (te::AuxSendPlugin& send, Which which, float newValue)
            : edit (send.edit), sendItemId (send.itemID), param (which),
              valueAfter (newValue), valueBefore (read (send, which)) {}

        bool perform() override        { apply (valueAfter);  return true; }
        bool undo() override           { apply (valueBefore); return true; }
        int  getSizeInUnits() override { return (int) sizeof (*this); }

        static te::AutomatableParameter* parameterFor (te::AuxSendPlugin& s, Which w)
        {
            switch (w)
            {
                case Which::level: return s.gain.get();
                case Which::mute:  return s.getMuteParameter();
                case Which::pan:   return s.getPanParameter();
            }
            return nullptr;
        }

        static float read (te::AuxSendPlugin& s, Which w)
        {
            auto* p = parameterFor (s, w);
            return p != nullptr ? p->getCurrentValue() : 0.0f;
        }

        te::AuxSendPlugin* resolve() const
        {
            return dynamic_cast<te::AuxSendPlugin*> (edit.getPluginCache().getPluginFor (sendItemId).get());
        }

        void apply (float v)
        {
            if (auto* s = resolve())
                if (auto* p = parameterFor (*s, param))
                    p->setParameterWithoutUndo (p->getValueRange().clipValue (v), juce::sendNotification);
        }

        te::Edit& edit;
        const te::EditItemID sendItemId;
        const Which param;
        const float valueAfter;
        const float valueBefore;
    };

    // ── RFC 001 (A-PR3) — promoted from MoshOps.cpp's anonymous namespace ─────
    // Same promotion rule as A-PR2: each entry is referenced by BOTH a moved
    // domain TU and code that remains in MoshOps.cpp (or, for isSerumPlugin/
    // findSerumRealtimeRenderReason, by TWO different moved TUs), so the
    // compiler forces the promotion. Bodies are verbatim moves plus the
    // `inline` keyword and the two qualifications header scope requires
    // (juce::String / juce::DynamicObject — MoshOps.cpp's file-level
    // `using namespace juce` does not exist here); comments kept unedited.

    // Downsample a reader to `buckets` [min,max] pairs for a waveform overview.
    // Shared by get_clip_peaks (clip source), file_peaks (un-imported file), and
    // list_takes (per-take sources) — promoted from MoshOps.Mixer.cpp's anonymous
    // namespace for the take-lanes wave (same verbatim body, `inline` added).
    inline juce::Array<juce::var> bucketedPeaks (juce::AudioFormatReader& reader, int buckets)
    {
        const auto total = (juce::int64) reader.lengthInSamples;
        const int chans = (int) reader.numChannels;
        const juce::int64 perBucket = juce::jmax ((juce::int64) 1, total / juce::jmax (1, buckets));

        juce::Array<juce::var> peaks;
        juce::AudioBuffer<float> buf (juce::jmax (1, chans), (int) juce::jmin (perBucket, (juce::int64) 65536));
        for (int b = 0; b < buckets; ++b)
        {
            const juce::int64 startSample = (juce::int64) b * perBucket;
            if (startSample >= total) break;
            const int n = (int) juce::jmin (perBucket, total - startSample, (juce::int64) buf.getNumSamples());
            buf.clear();
            reader.read (&buf, 0, n, startSample, true, chans > 1);
            float mn = 0.0f, mx = 0.0f;
            for (int c = 0; c < buf.getNumChannels(); ++c)
            {
                auto r = juce::FloatVectorOperations::findMinAndMax (buf.getReadPointer (c), n);
                mn = juce::jmin (mn, r.getStart());
                mx = juce::jmax (mx, r.getEnd());
            }
            juce::Array<juce::var> pair; pair.add (mn); pair.add (mx);
            peaks.add (juce::var (pair));
        }
        return peaks;
    }

    // Tracktion identifies a current take by parsing the clip source as a ProjectItemID.
    // Recorded/direct-file takes store a path instead, so getCurrentTake() returns -1
    // even while that take is playing. Match the raw source strings as the fallback all
    // public take projections share; -1 remains honest when no take source matches.
    inline int effectiveCurrentTakeIndex (te::WaveAudioClip& clip)
    {
        const int tracktionIndex = clip.getCurrentTake();
        if (tracktionIndex >= 0)
            return tracktionIndex;

        const auto clipSource = clip.state[te::IDs::source].toString();
        int takeIndex = 0;
        for (auto take : clip.state.getChildWithName (te::IDs::TAKES))
        {
            if (! take.hasProperty (te::IDs::source))
                continue;
            if (take[te::IDs::source].toString() == clipSource)
                return takeIndex;
            ++takeIndex;
        }
        return -1;
    }

    // Promoted from MoshOps.Clips.cpp's anonymous namespace: the import / duplicate / paste
    // landings there, the bounce and freeze landings in MoshOps.Tracks.cpp and the render
    // landings in MoshOps.Generative.cpp all insert through it. Verbatim body, `inline` added.
    //
    // Inserts a wave clip that plays its file AS IS. te::insertWaveClip does not: when the
    // clip state it builds has no LOOPINFO child, te::insertClipWithState reads the FILE's
    // loop metadata and acts on it —
    //   • a loop (ACID / Apple-loop beats, or a tempo token in the file NAME — see
    //     te::LoopInfo::deduceTempo) → autoTempo on, and the clip's length rewritten to that
    //     many beats at the session tempo: the audio is time-stretched;
    //   • a root note alone (an ACID chunk with "root set" and zero beats — what Sony ACID
    //     writes on a one-shot a cappella) → autoPitch on: the audio is transposed to the
    //     session key.
    // Either also makes the clip play from a time-stretched proxy the engine has to render
    // first. For a dropped-in vocal that is a stretch or a transposition nobody asked for;
    // warping is an explicit command here (set_clip_warp / stretch_clip).
    //
    // The NAME rule reaches files Mosh writes itself. deduceTempo splits the name on '_',
    // ' ' and '-' and takes the LAST token that is a bare number 51–249 (or "<n>bpm") as a
    // tempo, when the file is within a tenth of a beat of a whole number of bars at it. A
    // bounce, freeze or consolidate is named "<track>-<trackId>-<n>.wav", so a track called
    // "Beat 120" qualifies, and so does any track from that command's 51st render of the run
    // on (the counter is the last token).
    //
    // So hand the engine the file's own loop info up front: the same LOOPINFO child it would
    // have added, minus the adoption.
    //
    // The rest is the file-path branch of te::insertWaveClip, step for step (Mosh edits never
    // belong to a te::Project, so that is the only branch it takes), so a file with no loop
    // metadata saves to the identical clip state. That includes its item-id allocation: the
    // engine writes one id into the new state and insertClipWithState then replaces it with a
    // second, and ids recorded in existing command logs and recovery journals only name the
    // same items on replay if both are still drawn.
    inline te::WaveAudioClip::Ptr insertPlainWaveClip (te::ClipTrack& track, const juce::String& name,
                                                       const juce::File& file, te::ClipPosition position)
    {
        auto& edit = track.edit;

        juce::ValueTree state (te::TrackItem::clipTypeToXMLType (te::TrackItem::Type::wave));
        te::addValueTreeProperties (state,
                                    te::IDs::name, name,
                                    te::IDs::start, position.getStart().inSeconds(),
                                    te::IDs::length, position.getLength().inSeconds(),
                                    te::IDs::offset, position.getOffset().inSeconds());
        edit.createNewItemID().writeID (state, nullptr);

        const bool useRelativePath = edit.filePathResolver && edit.editFileRetriever
                                     && edit.editFileRetriever().existsAsFile();
        state.setProperty (te::IDs::source,
                           te::SourceFileReference::findPathFromFile (edit, file, useRelativePath), nullptr);

        state.addChild (te::AudioFile (edit.engine, file).getInfo().loopInfo.state.createCopy(), -1, nullptr);

        return dynamic_cast<te::WaveAudioClip*> (
            te::insertClipWithState (track, state, name, te::TrackItem::Type::wave, position,
                                     te::DeleteExistingClips::no, false));
    }

   #if MOSH_HAVE_ANIRA
    inline RaveInsertPlugin* asRave (te::Plugin* p) { return dynamic_cast<RaveInsertPlugin*> (p); }
   #endif

    // Tracktion's compiled-in built-in plugin palette (registered unconditionally
    // by PluginManager). These ship inside the engine — no scan, no third-party
    // dependency — so the FX palette and built-in instruments are pure surface
    // work over the existing plugin command path. xmlTypeName strings are the
    // stable serialization ids createNewPlugin(type, {}) dispatches on.
    struct BuiltinSpec { const char* type; const char* name; const char* category; bool isInstrument; };
    inline const BuiltinSpec kBuiltins[] = {
        { "4osc",         "4OSC Synth",            "Instrument", true  },
        { "sampler",      "Sampler",               "Instrument", true  },
        { "4bandEq",      "4-Band EQ",             "EQ",         false },
        { "compressor",   "Compressor",            "Dynamics",   false },
        { "reverb",       "Reverb",                "Reverb",     false },
        { "delay",        "Delay",                 "Delay",      false },
        { "chorus",       "Chorus",                "Modulation", false },
        { "phaser",       "Phaser",                "Modulation", false },
        { "lowpass",      "Low / High-Pass Filter","Filter",     false },
        { "pitchShifter", "Pitch Shifter",         "Pitch",      false },
        { "moshAutoTune", "Mosh AutoTune",         "Mosh FX",    false },
        { "moshOTT",      "Mosh OTT",              "Mosh FX",    false },
        { "moshXFeedback","Mosh X-FDBK",           "Mosh FX",    false },
        // R3.3 — "highpass" is not its own Tracktion xmlTypeName: it's te::LowPassPlugin
        // (xmlTypeName "lowpass") with its `mode` CachedValue set to "highpass". See
        // effectiveBuiltinType/builtinCreationXmlType below for the two-way translation.
        { "highpass",     "High-Pass Filter",      "Filter",     false },
        { "softclip",     "Soft Clipper",          "Dynamics",   false },
        { "moshGate",     "Mosh Gate",             "Dynamics",   false },
    };

    inline const BuiltinSpec* findBuiltin (const juce::String& type)
    {
        for (auto& b : kBuiltins)
            if (type == b.type)
                return &b;
        return nullptr;
    }

    // R3.3 — true when `p` is really Tracktion's built-in LowPassPlugin flipped into
    // high-pass mode. LowPassPlugin::getPluginType() always reports its genuine
    // xmlTypeName ("lowpass") regardless of mode, so callers that need to distinguish
    // the two user-facing built-ins go through this instead of a raw dynamic_cast.
    inline bool isHighPassMode (te::Plugin& p)
    {
        if (auto* lp = dynamic_cast<te::LowPassPlugin*> (&p))
            return lp->mode.get() == "highpass";
        return false;
    }

    // The built-in `type` id a plugin should be reported as (list_builtins /
    // load_builtin / the snapshot's plugin.type) — "highpass" for a high-pass-mode
    // LowPassPlugin, otherwise its genuine Tracktion xmlTypeName. The inverse of
    // builtinCreationXmlType.
    inline juce::String effectiveBuiltinType (te::Plugin& p)
    {
        if (isHighPassMode (p))
            return "highpass";
        return p.getPluginType();
    }

    // The xmlTypeName createNewPlugin actually dispatches on for a given built-in id.
    // Only "highpass" differs from its own id — it's created as "lowpass" and then
    // flipped into high-pass mode by the caller. The inverse of effectiveBuiltinType.
    inline juce::String builtinCreationXmlType (const juce::String& type)
    {
        return type == "highpass" ? juce::String ("lowpass") : type;
    }

    // The display name a "highpass" built-in should report. te::LowPassPlugin::getName()
    // is a fixed override ("LPF/HPF") that Mosh cannot re-point per mode without
    // subclassing Tracktion's own plugin, so the mode-aware name lives here instead —
    // used both at load_builtin/load_master_builtin time and by the snapshot serializer,
    // so it stays consistent across a save/reload.
    inline juce::String effectiveBuiltinName (te::Plugin& p)
    {
        if (isHighPassMode (p))
            return "High-Pass";
        return p.getName();
    }

    inline bool isSerumPlugin (te::ExternalPlugin& plugin)
    {
        const auto name = plugin.getName();
        const auto vendor = plugin.getVendor();
        const auto file = plugin.desc.fileOrIdentifier;
        return vendor == "Xfer Records"
               && (name == "Serum 2"
                   || name == "Serum 2 FX"
                   || file.containsIgnoreCase ("Serum2.vst3"));
    }

    inline void addExternalPluginMetadata (juce::DynamicObject& o, te::ExternalPlugin& plugin)
    {
        o.setProperty ("manufacturer", plugin.getVendor());
        o.setProperty ("file", plugin.desc.fileOrIdentifier);
        o.setProperty ("identifier", te::createIdentifierString (plugin.desc));
        o.setProperty ("numInputs", plugin.getNumInputs());
        o.setProperty ("numOutputs", plugin.getNumOutputs());
        o.setProperty ("pluginInstanceLoaded", plugin.getAudioPluginInstance() != nullptr);
        o.setProperty ("isNonRealtime", plugin.getAudioPluginInstance() != nullptr
                                            && plugin.getAudioPluginInstance()->isNonRealtime());
        // Skill Foundry (docs/superpowers/plans/2026-08-14-...contract-registry.md, Task 2):
        // the stable catalog identity `plugin_instance_added_once` compares an after-state
        // plugin's `catalogId` against the resolved `plugin_by_name` binding's identity.
        // Missing/absent catalogId on a plugin fails that predicate closed, by construction.
        o.setProperty ("catalogId", PluginHost::idFor (plugin.desc));
        // Out-of-process hosting (sandbox design §7). Additive and only on a sandboxed
        // instance: {mode:"helper", state, restarts, dryBlocks, pid}. Absent = in-process,
        // so every existing payload stays byte-identical.
        if (const auto sb = sandbox::describe (plugin.getAudioPluginInstance()); sb.isObject())
            o.setProperty ("sandbox", sb);
    }

    // Master-bus plugins — the master plugin list also carries internal utility plugins
    // Mosh itself inserts (currently only the spectral tap that feeds Moshi reactivity,
    // MasterSpectralTapPlugin — see MoshOps::ensureMasterSpectralTap()); those must never
    // be user-visible or user-addressable. This is the single filter both master-plugin
    // index resolution (MoshOps::findMasterPlugin/masterVisibleBoundary) and snapshot
    // serialization key off of.
    inline bool isInternalMasterPlugin (te::Plugin* p)
    {
        return p != nullptr && p->getPluginType() == MasterSpectralTapPlugin::xmlTypeName;
    }

    inline juce::String findSerumRealtimeRenderReason (te::Edit& edit)
    {
        for (auto* track : te::getAudioTracks (edit))
            for (auto* plugin : track->pluginList.getPlugins())
                if (auto* ext = dynamic_cast<te::ExternalPlugin*> (plugin))
                    if (ext->isEnabled() && isSerumPlugin (*ext))
                        return "Serum compatibility: " + ext->getName();

        return {};
    }

    inline constexpr int kCommandLogInspectorMaxEntries = 500;

    inline juce::var makeCommandLogInspectorEntry (const juce::var& parsed)
    {
        if (! parsed.isObject())
            return {};

        auto* o = new juce::DynamicObject();
        o->setProperty ("ts",       parsed.getProperty ("ts", juce::var()));
        o->setProperty ("seq",      parsed.getProperty ("seq", juce::var()));
        o->setProperty ("command",  parsed.getProperty ("command", juce::var()));
        o->setProperty ("ok",       (bool) parsed.getProperty ("ok", false));
        o->setProperty ("undoable", (bool) parsed.getProperty ("undoable", false));
        // CAP-PRJ-005 — the history stamp: which undo point this line's command left the
        // session at. Absent on lines written before this shipped and on lines from an
        // earlier process, which is exactly right — neither is restorable, and the UI
        // reads a missing stamp as "not a restore point" rather than guessing.
        if (parsed.hasProperty ("txn"))
            o->setProperty ("txn", parsed.getProperty ("txn", juce::var()));
        if (parsed.hasProperty ("error"))
            o->setProperty ("error", parsed.getProperty ("error", juce::var()));
        return juce::var (o);
    }
} // namespace mosh
