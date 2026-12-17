// Track-chain presets — the engine-linked half. TrackPreset.h decides WHAT a preset says
// (pure, juce_core only); this header turns one validated stage into Tracktion plugin
// state, and reads a live plugin back into the preset's own units. Shared by
// cmdApplyTrackPreset (MoshOps.Plugins.cpp) and VocalPresetSelfTest.cpp, so the selftest
// qualifies the SAME state the command inserts rather than a hand-built look-alike.
#pragma once

#include "TrackPreset.h"
#include "PluginState.h"
#include "state/Ids.h"
#include "plugins/moshfx/MoshLowPassPlugin.h"
#include <tracktion_engine/tracktion_engine.h>

namespace te = tracktion::engine;

namespace mosh::trackpreset
{

// A preset's numeric state uses set_plugin_state's keys and ranges (PluginState.h), so
// what the rack can set and what a preset can hold cannot drift apart: every number or
// integer key in the processor table must be a key set_plugin_state has for that type,
// with the same range and grid.
namespace detail
{
    constexpr bool numericStateMatchesPluginState()
    {
        for (const auto& processor : kProcessors)
            for (int i = 0; i < processor.numState; ++i)
            {
                const auto& s = processor.state[i];
                if (s.kind != StateSpec::Kind::number && s.kind != StateSpec::Kind::integer)
                    continue;
                if (pluginstate::minOf (processor.type, s.key) != s.min
                    || pluginstate::maxOf (processor.type, s.key) != s.max)
                    return false;
                const int step = pluginstate::stepOf (processor.type, s.key);
                if (s.kind == StateSpec::Kind::integer && (step > 1 ? step : 1) != s.step)
                    return false;
            }
        return true;
    }
}
static_assert (detail::numericStateMatchesPluginState(),
               "TrackPreset.h numeric state must match PluginState.h kSpecs (key, range, step)");

/** One stage as a complete PLUGIN ValueTree, written entirely with a NULL undo manager.

    STATE-FIRST, deliberately. This is the tree a saved project carries, so creating the
    plugin from it takes the same path a reload takes: each AutomatableParameter comes up
    at its property's value (attachToCurrentValue / ParameterWithStateValue). Nothing here
    is an undoable parameter write, which is what keeps two known hazards out of reach:
      • a CachedValue assignment alone does not move the parameter the DSP reads
        (the 2026-09-02 "180 Hz" high-pass that rendered at 4 kHz), and
      • an undone parameter write leaves AutomatableParameter::currentValue stale
        (the reason SetPluginParamValueAction exists).
    The ONLY undoable action a preset apply performs is adding this finished tree to the
    track, so one undo removes it and one redo restores it exactly.

    Two things the engine would otherwise write THROUGH the edit's UndoManager while
    constructing the plugin — actions on a tree that is not even in the edit yet — are
    put in the tree up front so construction records nothing at all:
      • the MODIFIERASSIGNMENTS child (AutomatableParameter's constructor creates it), and
      • `remapOnTempoChange` (PluginCache::createNewPlugin assigns it when the engine
        behaviour asks for it; a CachedValue skips the write when the value already holds).
    Pass `remapOnTempoChange` = EngineBehaviour::arePluginsRemappedWhenTempoChanges(), the
    same value every other plugin created through the cache gets. */
inline juce::ValueTree makeStageState (const TrackPreset& preset, int stageIndex, bool remapOnTempoChange)
{
    const auto& stage = preset.stages[(size_t) stageIndex];
    juce::ValueTree v (te::IDs::PLUGIN);
    v.setProperty (te::IDs::type, juce::String (stage.processor->type), nullptr);
    v.setProperty (te::IDs::enabled, ! stage.bypassed, nullptr);
    for (const auto& s : stage.state)
    {
        // A number goes in as the float the plugin's CachedValue<float> holds, so the
        // tree is the one the plugin itself would have written.
        const auto value = s.spec->kind == StateSpec::Kind::number  ? juce::var ((double) (float) (double) s.value)
                         : s.spec->kind == StateSpec::Kind::integer ? juce::var ((int) s.value)
                                                                    : s.value;
        v.setProperty (juce::Identifier (s.spec->stateProp), value, nullptr);
    }
    for (const auto& p : stage.params)
        v.setProperty (juce::Identifier (p.spec->stateProp), p.native, nullptr);

    // Ownership: what makes this plugin "the preset's" rather than the user's. Plain
    // properties on the PLUGIN node, so they save with the edit and ride undo with it.
    v.setProperty (ids::moshPresetId, preset.id, nullptr);
    v.setProperty (ids::moshPresetRevision, preset.revision, nullptr);
    v.setProperty (ids::moshPresetStage, stageIndex, nullptr);
    v.setProperty (ids::moshPresetName, preset.name, nullptr);

    v.getOrCreateChildWithName (te::IDs::MODIFIERASSIGNMENTS, nullptr);
    if (remapOnTempoChange)
        v.setProperty (te::IDs::remapOnTempoChange, true, nullptr);
    return v;
}

/** True when `plugin` carries `presetId`'s ownership tag. */
inline bool isOwnedBy (te::Plugin& plugin, const juce::String& presetId)
{
    return plugin.state.getProperty (ids::moshPresetId).toString() == presetId;
}

/** Tolerance for "the parameter holds the value the preset asked for": float precision
    on the native value, scaled to its magnitude. */
inline bool nativeMatches (float actual, float wanted)
{
    return std::abs (actual - wanted) <= 1.0e-5f * juce::jmax (1.0f, std::abs (wanted));
}

/** What the live plugin holds for one piece of a stage's typed state.

    A number or an integer is read through the plugin's own member (pluginstate::read:
    the CachedValue the DSP reads, so a setting still at its default, whose property is
    absent from the tree, reads as that default, and a filter slope reads as the slope
    the filter runs at). The filter's mode is read the same way (te::LowPassPlugin::mode):
    a low-pass nobody flipped has no "mode" property at all and runs as "lowpass". Any
    other string, and a boolean, is the tree property; an absent boolean is false, which
    is the engine's default for both switches in the table. */
inline juce::var liveStateValue (te::Plugin& plugin, const ProcessorSpec& processor, const StateSpec& spec)
{
    if (spec.kind == StateSpec::Kind::number || spec.kind == StateSpec::Kind::integer)
        if (auto* ps = pluginstate::find (processor.type, spec.key))
            if (const auto v = pluginstate::read (plugin, *ps); ! v.isVoid())
                return v;
    if (spec.kind == StateSpec::Kind::string && juce::String (spec.stateProp) == "mode")
        if (auto* filter = dynamic_cast<te::LowPassPlugin*> (&plugin))
            return filter->mode.get();
    return plugin.state.getProperty (juce::Identifier (spec.stateProp));
}

inline juce::var liveStateValue (te::Plugin& plugin, const Stage& stage, const StateSpec& spec)
{
    return liveStateValue (plugin, *stage.processor, spec);
}

/** Does the LIVE plugin hold exactly what `stage` says? Reads the parameters the DSP
    reads (getCurrentValue), not the request and not the tree. Empty string == yes.

    Numeric state is compared the way it is held: a number as a float within
    nativeMatches' tolerance, an integer exactly.

    The filter slope: a schema-2 stage states it and it is compared like any other
    integer. A schema-1 stage cannot name one, so its low/high-pass is 12 dB/oct
    (makeStageState writes no "moshFilterSlope" for it); one the user steepened is not
    the preset any more, and re-applying the preset replaces it at 12.

    An AutoTune's Detune works the same way: a schema-3 stage states it, and an older one
    cannot, so its tuner runs at 0 cents; one the user detuned is not that stage any more.

    TunerKey::ignore (2026-12-14, an AutoTune keeps its tuning): an AutoTune's Key, Scale and
    Detune are not compared, and a parameter with automation is not compared either (apply leaves
    an automated parameter of a kept tuner alone and says so). Every other processor, and
    every other parameter, is compared exactly as with TunerKey::compare. */
enum class TunerKey { compare, ignore };

inline juce::String stageMismatch (te::Plugin& plugin, const Stage& stage, TunerKey tunerKey = TunerKey::compare)
{
    if (plugin.getPluginType() != stage.processor->type)
        return "expected a " + juce::String (stage.processor->type) + " but found " + plugin.getPluginType();
    if (plugin.isEnabled() == stage.bypassed)
        return juce::String (stage.processor->type) + (stage.bypassed ? " should be bypassed" : " should be enabled");

    const bool lenientTuner = tunerKey == TunerKey::ignore && juce::String (stage.processor->type) == kTunerType;
    for (const auto& p : stage.params)
    {
        if (lenientTuner && isTunerTuningParam (*stage.processor, *p.spec))
            continue;
        auto param = plugin.getAutomatableParameterByID (p.spec->id);
        if (param == nullptr)
            return juce::String (stage.processor->type) + " has no '" + p.spec->id + "' parameter";
        if (param->hasAutomationPoints())
        {
            if (lenientTuner)
                continue;
            return juce::String (p.spec->id) + " is automated";
        }
        if (! nativeMatches (param->getCurrentValue(), p.native))
            return juce::String (p.spec->id) + " reads " + param->getCurrentValueAsString()
                 + " (native " + juce::String (param->getCurrentValue(), 6)
                 + ", wanted " + juce::String (p.native, 6) + ")";
    }

    for (const auto& s : stage.state)
    {
        const auto actual = liveStateValue (plugin, stage, *s.spec);
        bool same = false;
        switch (s.spec->kind)
        {
            case StateSpec::Kind::boolean: same = (bool) actual == (bool) s.value; break;
            case StateSpec::Kind::string:  same = actual.toString() == s.value.toString(); break;
            case StateSpec::Kind::integer: same = ! actual.isVoid() && (int) actual == (int) s.value; break;
            case StateSpec::Kind::number:
                same = ! actual.isVoid() && nativeMatches ((float) (double) actual, (float) (double) s.value);
                break;
        }
        if (! same)
            return juce::String (s.spec->key) + " is '" + actual.toString() + "'"
                 + (s.spec->kind == StateSpec::Kind::number || s.spec->kind == StateSpec::Kind::integer
                        ? " (wanted " + s.value.toString() + ")" : juce::String());
    }

    if (auto* filter = dynamic_cast<MoshLowPassPlugin*> (&plugin); filter != nullptr && stage.findState ("slope") == nullptr)
        if (filter->getSlope() != moshfx::filterdesign::kDefaultSlope)
            return "slope is " + juce::String (filter->getSlope()) + " dB/oct (the preset's filter is "
                 + juce::String (moshfx::filterdesign::kDefaultSlope) + " dB/oct)";

    if (juce::String (stage.processor->type) == kTunerType && ! lenientTuner && stage.findParam ("detune") == nullptr)
    {
        auto detune = plugin.getAutomatableParameterByID ("detune");
        if (detune == nullptr)
            return juce::String (kTunerType) + " has no 'detune' parameter";
        if (detune->hasAutomationPoints())
            return "detune is automated";
        if (! nativeMatches (detune->getCurrentValue(), 0.0f))
            return "detune is " + detune->getCurrentValueAsString() + " (the preset's AutoTune is at 0 cents)";
    }
    return {};
}

/** One live plugin read as a preset stage, for save_track_preset. */
struct Capture
{
    enum class Refusal
    {
        none,
        missingParameter,   // the plugin has no parameter of the table's id
        automated,          // the parameter has automation points: there is no one value to save
        notFinite,          // no finite value in the preset's unit (a compressor slope of 0
                            // is "infinity to 1", which is not a number a file holds)
        unreadableState     // a numeric setting the plugin would not report
    };
    Refusal refusal = Refusal::none;
    juce::String what;      // the parameter's display name, or the state key
    const ParamSpec* param = nullptr;   // the parameter refused, when it was a parameter
    Stage stage;            // complete for the newest schema when refusal == none
};

/** Reads what the DSP reads: getCurrentValue() for a parameter, the plugin's own member
    for a setting. Touches nothing: no parameter is written and the UndoManager is not
    contacted. The stage is in the newest schema's shape (a filter states its slope). It
    is NOT validated here: the caller serialises it and puts the text through
    parseTrackPreset, then stageMismatch against this same plugin, before anything is
    written. */
inline Capture captureStage (te::Plugin& plugin, const ProcessorSpec& processor)
{
    Capture out;
    out.stage.processor = &processor;
    out.stage.bypassed = ! plugin.isEnabled();

    for (int i = 0; i < processor.numState; ++i)
    {
        const auto& spec = processor.state[i];
        if (spec.sinceSchema > kSchema)
            continue;
        const auto live = liveStateValue (plugin, processor, spec);
        juce::var value;
        switch (spec.kind)
        {
            case StateSpec::Kind::boolean: value = (bool) live; break;
            case StateSpec::Kind::string:  value = live.toString(); break;
            case StateSpec::Kind::integer:
                if (live.isVoid()) { out.refusal = Capture::Refusal::unreadableState; out.what = spec.key; return out; }
                value = (int) live;
                break;
            case StateSpec::Kind::number:
                if (live.isVoid() || ! std::isfinite ((double) live))
                    { out.refusal = Capture::Refusal::unreadableState; out.what = spec.key; return out; }
                value = (double) live;
                break;
        }
        out.stage.state.push_back ({ &spec, value });
    }

    for (int i = 0; i < processor.numParams; ++i)
    {
        const auto& spec = processor.params[i];
        if (spec.sinceSchema > kSchema)
            continue;
        auto param = plugin.getAutomatableParameterByID (spec.id);
        if (param == nullptr)
            { out.refusal = Capture::Refusal::missingParameter; out.what = spec.id; return out; }
        out.what = param->getParameterName();
        out.param = &spec;
        if (param->hasAutomationPoints())
            { out.refusal = Capture::Refusal::automated; return out; }
        const float native = param->getCurrentValue();
        const double canonical = toCanonical (spec, native);
        if (! std::isfinite (canonical))
            { out.refusal = Capture::Refusal::notFinite; return out; }
        out.stage.params.push_back ({ &spec, canonical, native });
    }
    out.what = {};
    out.param = nullptr;
    return out;
}

/** The readback a result reports for one stage: every value taken from the live plugin
    and converted to the preset's unit, alongside the engine's own display string. A
    low/high-pass stage always reports the slope it runs at (`state.slope`, dB/oct): a
    schema-2 preset states it, and a schema-1 preset cannot but stageMismatch requires 12. */
inline juce::var stageReadback (te::Plugin& plugin, const Stage& stage, int listIndex)
{
    auto* o = new juce::DynamicObject();
    o->setProperty ("index", listIndex);
    o->setProperty ("processor", plugin.getPluginType());
    o->setProperty ("enabled", plugin.isEnabled());

    auto* state = new juce::DynamicObject();
    for (const auto& s : stage.state)
    {
        const auto actual = liveStateValue (plugin, stage, *s.spec);
        switch (s.spec->kind)
        {
            case StateSpec::Kind::boolean: state->setProperty (s.spec->key, (bool) actual); break;
            case StateSpec::Kind::string:  state->setProperty (s.spec->key, actual.toString()); break;
            case StateSpec::Kind::integer: state->setProperty (s.spec->key, (int) actual); break;
            case StateSpec::Kind::number:  state->setProperty (s.spec->key, (double) actual); break;
        }
    }
    if (auto* filter = dynamic_cast<MoshLowPassPlugin*> (&plugin))
        state->setProperty ("slope", filter->getSlope());
    o->setProperty ("state", juce::var (state));

    juce::Array<juce::var> params;
    for (const auto& p : stage.params)
    {
        auto* po = new juce::DynamicObject();
        po->setProperty ("id", p.spec->id);
        po->setProperty ("unit", p.spec->unit);
        if (auto param = plugin.getAutomatableParameterByID (p.spec->id))
        {
            const float native = param->getCurrentValue();
            po->setProperty ("native", native);
            // A slope of 0 is an infinite ratio; JSON cannot carry it, so the display
            // string ("INF : 1") is the readback and the number is simply absent.
            if (const double canonical = toCanonical (*p.spec, native); std::isfinite (canonical))
                po->setProperty ("value", canonical);
            po->setProperty ("display", param->getCurrentValueAsString());
        }
        params.add (juce::var (po));
    }
    o->setProperty ("params", params);
    return juce::var (o);
}

} // namespace mosh::trackpreset
