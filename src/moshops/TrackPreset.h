// Track-chain presets ("Mosh Clean Lead v0") — the pure, engine-free half: the file
// schema, the pinned processor table, and the unit adapter. Header-only, juce_core ONLY
// (NO tracktion), so tests/test_track_preset.cpp runs it hermetically — the same posture
// as ExportRange.h / DrumPattern.h. cmdApplyTrackPreset (MoshOps.Plugins.cpp) calls this
// to validate a preset with ZERO engine contact, then builds the plugin state from the
// native values this header resolved.
//
// WHY A PINNED TABLE. A preset file states every value in a readable unit (dB, Hz, ms,
// N:1). The pinned Tracktion built-ins do not store those units: CompressorPlugin keeps
// its threshold as LINEAR GAIN in 0.01..1.0 and its ratio as the reciprocal SLOPE in
// 0..0.95 (tracktion_Compressor.cpp:16-25), so a number read off a UI label is not the
// number the parameter holds. The 2026-09-06 calibration swept "ratio 0.80" believing it
// compressed harder; it is 1.3:1. The table below is the one place that mapping lives.
// It cannot be read off a live plugin at validation time — constructing a te::Plugin
// writes to the edit's UndoManager — so it is pinned here and the native selftest
// (VocalPresetSelfTest.cpp) fails if the engine's real ids or ranges ever disagree.
//
// EVERY SCHEMA IS STRICT. An unknown key, a missing parameter, an unsupported processor or
// unit, a non-finite number, or a value outside the parameter's range is an ERROR. Nothing
// is clamped and nothing is defaulted: a preset that cannot be applied exactly as written
// must not be applied approximately.
//
// THREE SCHEMAS. Schema 1 is the bundled files' format: three processors (low/high-pass,
// compressor, Mosh AutoTune) and no filter slope, so a schema-1 filter is 12 dB/oct.
// Schema 2 (2026-12) adds the rest of the native effects, numeric non-parameter state (a
// delay's length, every chorus and phaser control), and REQUIRES the filter's `slope`.
// Schema 3 (2026-12-15, what a saved user preset is written as) adds and REQUIRES Mosh
// AutoTune's `detune`; a schema-1 or schema-2 AutoTune has none, so it runs at 0 cents.
// A row, a state key or a parameter carries the first schema that has it (`sinceSchema`);
// an older file naming a newer processor, key or parameter is refused exactly as before.
// A schema this build does not know (4 and up) is refused rather than half-read.
#pragma once

#include <juce_core/juce_core.h>
#include <cmath>
#include <limits>
#include <vector>

namespace mosh::trackpreset
{

inline constexpr const char* kKind = "mosh.track-chain";
/** The newest schema this build reads, and the one it writes. */
inline constexpr int kSchema = 3;
/** The oldest schema this build reads (the bundled presets). */
inline constexpr int kOldestSchema = 1;
/** The library key a track-chain preset lives under: <presets root>/track-chain/<file>. */
inline constexpr const char* kLibraryKey = "track-chain";
inline constexpr int kMaxStages = 8;

/** How a canonical (file) value becomes the value the engine parameter stores. */
enum class Encoding
{
    identity,          // Hz, ms, dB, cents stored as-is
    dbToLinearGain,    // dB in the file  -> 10^(dB/20) in the parameter
    ratioToSlope,      // N (as in N:1)   -> 1/N in the parameter
    percentToFraction, // % in the file   -> value/100 in the parameter
    wholeNumber        // stored as-is, but a fractional value is an error (a choice, not an amount)
};

struct ParamSpec
{
    const char* id;          // te::AutomatableParameter::paramID
    const char* stateProp;   // the PLUGIN ValueTree property the parameter persists under
    const char* unit;        // the canonical unit a preset file must state
    Encoding encoding;
    float nativeMin, nativeMax;   // the parameter's valueRange in the pinned engine
    int sinceSchema = 1;     // the first schema whose files carry this parameter
};

struct StateSpec
{
    // number: any finite value in [min, max], held by the plugin as a float.
    // integer: a whole number on the grid min, min + step, ... up to max.
    enum class Kind { string, boolean, number, integer };
    const char* key;         // the key in a preset file's "state" object
    const char* stateProp;   // the PLUGIN ValueTree property
    Kind kind;
    const char* allowed;     // '|'-separated legal strings (Kind::string only)
    double min = 0.0, max = 0.0;   // number and integer only
    int step = 1;                  // integer only
    int sinceSchema = 1;           // the first schema whose files carry this key
};

struct ProcessorSpec
{
    const char* type;        // the engine's genuine xmlTypeName
    const ParamSpec* params;
    int numParams;
    const StateSpec* state;
    int numState;
    int sinceSchema = 1;     // the first schema whose files may name this processor
};

// ── the pinned table: the processors the bundled presets need ────────────────────────
// tracktion_LowPass.cpp:18-25 — frequency 10..22000 Hz; `mode` is a plain CachedValue
// ("lowpass" | "highpass"), NOT a parameter, so a parameter dump alone would miss it.
inline constexpr ParamSpec kLowPassParams[] = {
    { "frequency", "frequency", "Hz", Encoding::identity, 10.0f, 22000.0f },
};
// `slope` is Mosh's own (MoshLowPassPlugin.h: "moshFilterSlope", dB/oct, 6..48 in steps of
// 6). Schema 1 has no such key and its filter is 12 dB/oct; schema 2 requires it.
inline constexpr StateSpec kLowPassState[] = {
    { "mode",  "mode",            StateSpec::Kind::string,  "lowpass|highpass" },
    { "slope", "moshFilterSlope", StateSpec::Kind::integer, "", 6.0, 48.0, 6, 2 },
};

// tracktion_Compressor.cpp:16-47, in the engine's own parameter order.
inline constexpr ParamSpec kCompressorParams[] = {
    { "threshold",   "threshold", "dB", Encoding::dbToLinearGain,  0.01f,   1.0f },
    { "ratio",       "ratio",     ":1", Encoding::ratioToSlope,    0.0f,    0.95f },
    { "attack",      "attack",    "ms", Encoding::identity,        0.3f,  200.0f },
    { "release",     "release",   "ms", Encoding::identity,       10.0f,  300.0f },
    { "output gain", "outputDb",  "dB", Encoding::identity,      -10.0f,   24.0f },
    { "input gain",  "inputDb",   "dB", Encoding::identity,      -24.0f,   24.0f },
};
inline constexpr StateSpec kCompressorState[] = {
    { "sidechainTrigger", "sidechainTrigger", StateSpec::Kind::boolean, "" },
};

// MoshAutoTunePlugin.cpp, in the plugin's own parameter order
// (docs/AUTOTUNE-SCOPE-2026-10-01.md section 8). Root and scale are choices: root counts
// semitones above C (0 = C .. 11 = B) and scale is 0 chromatic, 1 major, 2 minor. Unlike
// the two engine built-ins above, this one reports latency (about 1.8 ms plus look-ahead).
// Detune (whole cents) arrived with schema 3; a file older than that cannot name it.
inline constexpr ParamSpec kAutoTuneParams[] = {
    { "root",      "moshAutoTuneRoot",      "semitones above C", Encoding::wholeNumber,        0.0f,  11.0f },
    { "scale",     "moshAutoTuneScale",     "scale index",       Encoding::wholeNumber,        0.0f,   2.0f },
    { "retune",    "moshAutoTuneRetune",    "ms",                Encoding::identity,           5.0f, 250.0f },
    { "amount",    "moshAutoTuneAmount",    "%",                 Encoding::percentToFraction,  0.0f,   1.0f },
    { "range",     "moshAutoTuneRange",     "cents",             Encoding::identity,           0.0f, 300.0f },
    { "mix",       "moshAutoTuneMix",       "%",                 Encoding::percentToFraction,  0.0f,   1.0f },
    { "output",    "moshAutoTuneOutput",    "dB",                Encoding::identity,         -18.0f,   6.0f },
    { "glide",     "moshAutoTuneGlide",     "%",                 Encoding::percentToFraction,  0.0f,   1.0f },
    { "lookahead", "moshAutoTuneLookahead", "ms",                Encoding::identity,           0.0f,  12.0f },
    { "detune",    "moshAutoTuneDetune",    "cents",             Encoding::wholeNumber,     -100.0f, 100.0f, 3 },
};

// ── schema 2: the rest of the native effects ────────────────────────────────────────
// Every id, state property and range below is read from the pinned source, and the native
// selftest (VOCAL-PRESET TABLE) creates each one from a non-default probe and fails if the
// linked engine disagrees. The 0-1 values the plugin shows as a percentage are written as
// "%"; a 0-1 value that is a switch or has no natural unit is written as "0-1".

// tracktion_Equaliser.cpp:71-105, tracktion_Equaliser.h:44-49. The paramIDs really are
// "Low-pass ..." and "High-pass ..." (the bands are shelves; the ids are historical).
// `phaseInvert` is a CachedValue, not a parameter.
inline constexpr ParamSpec kEqParams[] = {
    { "Low-pass freq",  "loFreq",   "Hz", Encoding::identity,  20.0f, 20000.0f },
    { "Low-pass gain",  "loGain",   "dB", Encoding::identity, -20.0f,    20.0f },
    { "Low-pass Q",     "loQ",      "Q",  Encoding::identity,   0.1f,     4.0f },
    { "Mid freq 1",     "midFreq1", "Hz", Encoding::identity,  20.0f, 20000.0f },
    { "Mid gain 1",     "midGain1", "dB", Encoding::identity, -20.0f,    20.0f },
    { "Mid Q 1",        "midQ1",    "Q",  Encoding::identity,   0.1f,     4.0f },
    { "Mid freq 2",     "midFreq2", "Hz", Encoding::identity,  20.0f, 20000.0f },
    { "Mid gain 2",     "midGain2", "dB", Encoding::identity, -20.0f,    20.0f },
    { "Mid Q 2",        "midQ2",    "Q",  Encoding::identity,   0.1f,     4.0f },
    { "High-pass freq", "hiFreq",   "Hz", Encoding::identity,  20.0f, 20000.0f },
    { "High-pass gain", "hiGain",   "dB", Encoding::identity, -20.0f,    20.0f },
    { "High-pass Q",    "hiQ",      "Q",  Encoding::identity,   0.1f,     4.0f },
};
inline constexpr StateSpec kEqState[] = {
    { "phaseInvert", "phaseInvert", StateSpec::Kind::boolean, "", 0.0, 0.0, 1, 2 },
};

// tracktion_Reverb.cpp:21-52. `mode` is the freeze switch: on at 0.5 and above.
inline constexpr ParamSpec kReverbParams[] = {
    { "room size", "roomSize", "%",   Encoding::percentToFraction, 0.0f, 1.0f },
    { "damping",   "damp",     "%",   Encoding::percentToFraction, 0.0f, 1.0f },
    { "wet level", "wet",      "%",   Encoding::percentToFraction, 0.0f, 1.0f },
    { "dry level", "dry",      "%",   Encoding::percentToFraction, 0.0f, 1.0f },
    { "width",     "width",    "%",   Encoding::percentToFraction, 0.0f, 1.0f },
    { "mode",      "mode",     "0-1", Encoding::identity,          0.0f, 1.0f },
};

// tracktion_Delay.cpp:16-30, tracktion_Delay.h:81 (feedback floor -30 dB). The length is
// a CachedValue<int> ("length", ms); 1..2000 is set_plugin_state's range (PluginState.h).
inline constexpr ParamSpec kDelayParams[] = {
    { "feedback",       "feedback", "dB", Encoding::identity,          -30.0f, 0.0f },
    { "mix proportion", "mix",      "%",  Encoding::percentToFraction,   0.0f, 1.0f },
};
inline constexpr StateSpec kDelayState[] = {
    { "lengthMs", "length", StateSpec::Kind::integer, "", 1.0, 2000.0, 1, 2 },
};

// tracktion_Chorus.cpp:18-21 and tracktion_Phaser.cpp:18-20: no parameters at all, only
// float CachedValues. Tracktion gives them no range; the keys and ranges are
// set_plugin_state's (PluginState.h kSpecs), and TrackPresetEngine.h static_asserts that
// the two tables agree.
inline constexpr StateSpec kChorusState[] = {
    { "depthMs", "depthMs",       StateSpec::Kind::number, "", 0.1, 20.0, 1, 2 },
    { "speedHz", "speedHz",       StateSpec::Kind::number, "", 0.1, 10.0, 1, 2 },
    { "width",   "width",         StateSpec::Kind::number, "", 0.0,  1.0, 1, 2 },
    { "mix",     "mixProportion", StateSpec::Kind::number, "", 0.0,  1.0, 1, 2 },
};
inline constexpr StateSpec kPhaserState[] = {
    { "depth",    "depth",    StateSpec::Kind::number, "",  0.0,  8.0,  1, 2 },
    { "rate",     "rate",     StateSpec::Kind::number, "",  0.05, 10.0, 1, 2 },
    { "feedback", "feedback", StateSpec::Kind::number, "", -0.95, 0.95, 1, 2 },
};

// tracktion_PitchShift.cpp:127-138, tracktion_PitchShift.h:44 (+-24 semitones). The
// stretch `mode` and `elastiqueOptions` are not in a preset: Mosh has no control for
// them, so a preset's shifter runs the engine's default mode. It reports latency.
inline constexpr ParamSpec kPitchShiftParams[] = {
    { "semitones up", "semitonesUp", "semitones", Encoding::identity, -24.0f, 24.0f },
};

// MoshSoftClipPlugin.cpp:13-28.
inline constexpr ParamSpec kSoftClipParams[] = {
    { "drive",   "moshSoftClipDrive",   "dB", Encoding::identity,   0.0f, 24.0f },
    { "ceiling", "moshSoftClipCeiling", "dB", Encoding::identity, -12.0f,  0.0f },
};

// MoshXFeedbackPlugin.cpp, in the plugin's own parameter order. `max cuts` is a float
// the DSP rounds (1..4) and `auto suppress` is on at 0.5 and above; both are kept as the
// number the parameter holds, so a saved chain reads back exactly.
inline constexpr ParamSpec kXFeedbackParams[] = {
    { "sensitivity",   "moshXFeedbackSensitivity",  "%",    Encoding::percentToFraction,   0.0f,    1.0f },
    { "max cuts",      "moshXFeedbackMaxCuts",      "cuts", Encoding::identity,            1.0f,    4.0f },
    { "max depth",     "moshXFeedbackMaxDepth",     "dB",   Encoding::identity,            3.0f,   36.0f },
    { "release",       "moshXFeedbackRelease",      "ms",   Encoding::identity,           50.0f, 3000.0f },
    { "auto suppress", "moshXFeedbackAutoSuppress", "0-1",  Encoding::identity,            0.0f,    1.0f },
    { "mix",           "moshXFeedbackMix",          "%",    Encoding::percentToFraction,   0.0f,    1.0f },
    { "output",        "moshXFeedbackOutput",       "dB",   Encoding::identity,          -18.0f,    6.0f },
};

// MoshGatePlugin.cpp, in the plugin's own parameter order. Zero latency.
inline constexpr ParamSpec kGateParams[] = {
    { "threshold", "moshGateThreshold", "dB", Encoding::identity, -80.0f,    0.0f },
    { "attack",    "moshGateAttack",    "ms", Encoding::identity,   0.1f,  100.0f },
    { "hold",      "moshGateHold",      "ms", Encoding::identity,   0.0f, 1000.0f },
    { "release",   "moshGateRelease",   "ms", Encoding::identity,   5.0f, 2000.0f },
    { "range",     "moshGateRange",     "dB", Encoding::identity, -80.0f,    0.0f },
};

// MoshOTTPlugin.cpp, in the plugin's own parameter order: thirteen, the set that landed
// with the measured DSP (2026-12). Depth's paramID is still "amount" (its name on screen
// changed, its id did not). Upward runs to 200 %. Each threshold is one offset in dB that
// moves the band's up and down thresholds together. Zero latency.
inline constexpr ParamSpec kOttParams[] = {
    { "amount",        "moshOttAmount",   "%",  Encoding::percentToFraction,   0.0f,   1.0f },
    { "time",          "moshOttTime",     "ms", Encoding::identity,            5.0f, 500.0f },
    { "low",           "moshOttLow",      "dB", Encoding::identity,          -12.0f,  12.0f },
    { "mid",           "moshOttMid",      "dB", Encoding::identity,          -12.0f,  12.0f },
    { "high",          "moshOttHigh",     "dB", Encoding::identity,          -12.0f,  12.0f },
    { "mix",           "moshOttMix",      "%",  Encoding::percentToFraction,   0.0f,   1.0f },
    { "output",        "moshOttOutput",   "dB", Encoding::identity,          -18.0f,   6.0f },
    { "inGain",        "moshOttInGain",   "dB", Encoding::identity,          -24.0f,  24.0f },
    { "upward",        "moshOttUpward",   "%",  Encoding::percentToFraction,   0.0f,   2.0f },
    { "downward",      "moshOttDownward", "%",  Encoding::percentToFraction,   0.0f,   1.0f },
    { "lowThreshold",  "moshOttThrLow",   "dB", Encoding::identity,          -24.0f,  24.0f },
    { "midThreshold",  "moshOttThrMid",   "dB", Encoding::identity,          -24.0f,  24.0f },
    { "highThreshold", "moshOttThrHigh",  "dB", Encoding::identity,          -24.0f,  24.0f },
};

inline constexpr ProcessorSpec kProcessors[] = {
    { "lowpass",       kLowPassParams,     1, kLowPassState,    2, 1 },
    { "compressor",    kCompressorParams,  6, kCompressorState, 1, 1 },
    { "moshAutoTune",  kAutoTuneParams,   10, nullptr,          0, 1 },
    { "4bandEq",       kEqParams,         12, kEqState,         1, 2 },
    { "reverb",        kReverbParams,      6, nullptr,          0, 2 },
    { "delay",         kDelayParams,       2, kDelayState,      1, 2 },
    { "chorus",        nullptr,            0, kChorusState,     4, 2 },
    { "phaser",        nullptr,            0, kPhaserState,     3, 2 },
    { "pitchShifter",  kPitchShiftParams,  1, nullptr,          0, 2 },
    { "softclip",      kSoftClipParams,    2, nullptr,          0, 2 },
    { "moshXFeedback", kXFeedbackParams,   7, nullptr,          0, 2 },
    { "moshGate",      kGateParams,        5, nullptr,          0, 2 },
    { "moshOTT",       kOttParams,        13, nullptr,          0, 2 },
};

/** The processor row for `type` as a file of `schema` may name it: a row newer than the
    file's schema does not exist for that file. */
inline const ProcessorSpec* findProcessor (const juce::String& type, int schema = kSchema)
{
    for (auto& p : kProcessors)
        if (type == p.type)
            return p.sinceSchema <= schema ? &p : nullptr;
    return nullptr;
}

inline const StateSpec* findState (const ProcessorSpec& processor, const juce::String& key)
{
    for (int i = 0; i < processor.numState; ++i)
        if (key == processor.state[i].key)
            return &processor.state[i];
    return nullptr;
}

inline const ParamSpec* findParam (const ProcessorSpec& processor, const juce::String& id)
{
    for (int i = 0; i < processor.numParams; ++i)
        if (id == processor.params[i].id)
            return &processor.params[i];
    return nullptr;
}

// ── the unit adapter ────────────────────────────────────────────────────────────────
struct Conversion
{
    bool ok = false;
    float native = 0.0f;
    juce::String error;
};

/** A canonical (file) value -> the value the engine parameter stores. Fails, never
    clamps: a result outside the parameter's range is the caller's error to surface. */
inline Conversion toNative (const ParamSpec& spec, double canonical)
{
    Conversion out;
    const juce::String who = juce::String (spec.id) + " " + juce::String (canonical) + " " + spec.unit;
    if (! std::isfinite (canonical))
    {
        out.error = juce::String (spec.id) + " is not a finite number";
        return out;
    }

    double native = canonical;
    switch (spec.encoding)
    {
        case Encoding::identity:
            break;
        case Encoding::dbToLinearGain:
            native = std::pow (10.0, canonical / 20.0);
            break;
        case Encoding::ratioToSlope:
            if (canonical <= 0.0)
            {
                out.error = who + " is not a ratio (must be greater than 0)";
                return out;
            }
            native = 1.0 / canonical;
            break;
        case Encoding::percentToFraction:
            native = canonical / 100.0;
            break;
        case Encoding::wholeNumber:
            if (std::floor (canonical) != canonical)
            {
                out.error = who + " must be a whole number";
                return out;
            }
            break;
    }

    // Compare as float: that is the precision the parameter holds, and it is what makes
    // the exact endpoints (-40 dB -> 0.01, 1/0.95 : 1 -> 0.95) land ON the range instead
    // of a double-rounding hair outside it.
    const float f = (float) native;
    if (! std::isfinite (f) || f < spec.nativeMin || f > spec.nativeMax)
    {
        out.error = who + " is outside what this parameter can hold";
        return out;
    }
    out.ok = true;
    out.native = f;
    return out;
}

/** The inverse, for readback: what the engine parameter holds -> the canonical unit.
    A slope of 0 is an infinite ratio; it is returned as +infinity, never a made-up number. */
inline double toCanonical (const ParamSpec& spec, float native)
{
    switch (spec.encoding)
    {
        case Encoding::identity:        return (double) native;
        case Encoding::dbToLinearGain:  return native > 0.0f ? 20.0 * std::log10 ((double) native)
                                                              : -std::numeric_limits<double>::infinity();
        case Encoding::ratioToSlope:    return native > 0.0f ? 1.0 / (double) native
                                                              : std::numeric_limits<double>::infinity();
        case Encoding::percentToFraction: return (double) native * 100.0;
        case Encoding::wholeNumber:       return (double) native;
    }
    return (double) native;
}

// ── the parsed preset ───────────────────────────────────────────────────────────────
struct ParamValue
{
    const ParamSpec* spec = nullptr;
    double canonical = 0.0;   // as written in the file
    float native = 0.0f;      // what the engine parameter must hold
};

struct StateValue
{
    const StateSpec* spec = nullptr;
    juce::var value;          // juce::String, bool, double or int, per spec->kind
};

struct Stage
{
    const ProcessorSpec* processor = nullptr;
    bool bypassed = false;
    std::vector<ParamValue> params;   // in the processor's own parameter order, complete for
                                      // the preset's schema (an older AutoTune has no detune)
    std::vector<StateValue> state;    // in the processor's own state order, complete for
                                      // the preset's schema (a schema-1 filter has no slope)

    /** The stage's value for a state key, or nullptr when its schema has no such key. */
    const StateValue* findState (const juce::String& key) const
    {
        for (auto& s : state)
            if (key == s.spec->key)
                return &s;
        return nullptr;
    }

    /** The stage's value for a parameter id, or nullptr when its schema has no such one. */
    const ParamValue* findParam (const juce::String& id) const
    {
        for (auto& p : params)
            if (id == p.spec->id)
                return &p;
        return nullptr;
    }
};

struct TrackPreset
{
    int schema = kSchema;
    juce::String id;
    int revision = 0;
    juce::String name;
    juce::String targetTrackType;
    juce::var provenance, validation;
    std::vector<Stage> stages;
};

// ── an AutoTune keeps its tuning (2026-12-14; detune 2026-12-15) ────────────────────
// The owner's rule: applying a preset never changes an AutoTune's Key or Scale, nor its
// Detune (where the voice sits against the beat belongs to the song, like the key). When the
// preset has an AutoTune and the track already has one, that tuner is KEPT and the preset's
// other AutoTune settings are written onto it in place; no second tuner is added. A file's
// root/scale/detune only set up a NEWLY inserted tuner (and the song's explicit key wins
// over its root and scale; the song has no detune, so the file's stands, or the one on
// the vocal pair's other lane).

inline constexpr const char* kTunerType = "moshAutoTune";

/** True for exactly the two AutoTune parameters that make its key: root (Key) and scale. */
inline bool isTunerKeyParam (const ProcessorSpec& processor, const ParamSpec& param)
{
    if (juce::String (processor.type) != kTunerType)
        return false;
    const juce::String id (param.id);
    return id == "root" || id == "scale";
}

/** True for the AutoTune parameters a preset never writes onto a tuner that is already on
    the track: its key (root, scale) and its detune. */
inline bool isTunerTuningParam (const ProcessorSpec& processor, const ParamSpec& param)
{
    return isTunerKeyParam (processor, param)
        || (juce::String (processor.type) == kTunerType && juce::String (param.id) == "detune");
}

/** The first stage of `preset` that is an AutoTune, or -1. */
inline int firstTunerStage (const TrackPreset& preset)
{
    for (size_t i = 0; i < preset.stages.size(); ++i)
        if (preset.stages[i].processor != nullptr && juce::String (preset.stages[i].processor->type) == kTunerType)
            return (int) i;
    return -1;
}

/** One plugin of the rack the producer sees, as the planner needs it. */
struct RackEntry
{
    juce::String type;       // the engine's plugin type
    juce::String presetId;   // its ownership tag, empty when it is the user's own
};

/** Which AutoTune already in `rack` (the visible chain, in order) a preset apply keeps, or
    -1. -1 when the preset has no AutoTune or the rack has none. Otherwise the first tuner
    that carries any preset's tag, else the first untagged one. */
inline int tunerToKeep (const std::vector<RackEntry>& rack, const TrackPreset& preset)
{
    if (firstTunerStage (preset) < 0)
        return -1;
    int untagged = -1;
    for (size_t i = 0; i < rack.size(); ++i)
    {
        if (rack[i].type != kTunerType)
            continue;
        if (rack[i].presetId.isNotEmpty())
            return (int) i;
        if (untagged < 0)
            untagged = (int) i;
    }
    return untagged;
}

/** The AutoTune Key/Scale a NEWLY inserted tuner takes from the song: the song key when it
    is explicit and its mode is major or minor, as {root 0..11, scale 1 major | 2 minor};
    {-1, -1} otherwise (the file's values stand). `tonicPitchClass` is the tonic's pitch
    class (0 = C), or -1 for a name that is not one. */
struct TunerKeySeed { int root = -1; int scale = -1; };
inline TunerKeySeed tunerSeedFromSongKey (bool keyExplicit, int tonicPitchClass, const juce::String& mode)
{
    if (! keyExplicit || tonicPitchClass < 0 || tonicPitchClass > 11)
        return {};
    if (mode == "major") return { tonicPitchClass, 1 };
    if (mode == "minor") return { tonicPitchClass, 2 };
    return {};
}

struct ParseResult
{
    bool ok = false;
    juce::String error;
    TrackPreset preset;
};

namespace detail
{
    inline bool isNumber (const juce::var& v)   { return v.isInt() || v.isInt64() || v.isDouble(); }

    inline bool isWholeNumber (const juce::var& v)
    {
        if (v.isInt() || v.isInt64()) return true;
        return v.isDouble() && std::isfinite ((double) v) && std::floor ((double) v) == (double) v;
    }

    /** Every key of `object` must be in `allowed`, and every `required` key present. */
    inline juce::String checkKeys (const juce::var& object, const juce::String& where,
                                   const juce::StringArray& required, const juce::StringArray& optional = {})
    {
        auto* o = object.getDynamicObject();
        if (o == nullptr)
            return where + " must be an object";
        for (auto& p : o->getProperties())
            if (! required.contains (p.name.toString()) && ! optional.contains (p.name.toString()))
                return where + " has an unknown key: " + p.name.toString();
        for (auto& k : required)
            if (! o->hasProperty (k))
                return where + " is missing '" + k + "'";
        return {};
    }

    inline bool isPresetIdChar (juce::juce_wchar c)
    {
        return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '-' || c == '_';
    }
}

/** Validate a parsed JSON document as a track-chain preset (schema 1 to 3). Pure: no file, no
    engine. On failure `error` names the first problem; `preset` is then meaningless. */
inline ParseResult parseTrackPreset (const juce::var& json)
{
    using namespace detail;
    ParseResult out;
    auto fail = [&out] (const juce::String& message) { out.error = message; return out; };

    if (auto e = checkKeys (json, "preset",
                            { "kind", "schema", "id", "revision", "name", "provenance", "validation", "target", "stages" });
        e.isNotEmpty())
        return fail (e);

    if (! json["kind"].isString() || json["kind"].toString() != kKind)
        return fail ("not a track-chain preset (kind must be '" + juce::String (kKind) + "')");
    // Compared as a double: a 64-bit integer such as 4294967297 truncates to 1 as an int.
    if (! isWholeNumber (json["schema"]) || (double) json["schema"] < (double) kOldestSchema
        || (double) json["schema"] > (double) kSchema)
        return fail ("unsupported preset schema (this build reads schema " + juce::String (kOldestSchema)
                     + " to " + juce::String (kSchema) + ")");

    auto& p = out.preset;
    p.schema = (int) (double) json["schema"];
    p.id = json["id"].isString() ? json["id"].toString() : juce::String();
    if (p.id.isEmpty() || p.id.length() > 64)
        return fail ("preset id must be 1-64 characters");
    for (auto c : p.id)
        if (! isPresetIdChar (c))
            return fail ("preset id may only use a-z, 0-9, '.', '-' and '_'");

    if (! isWholeNumber (json["revision"]) || (double) json["revision"] < 0.0 || (double) json["revision"] > 1.0e6)
        return fail ("preset revision must be a whole number of 0 or more");
    p.revision = (int) json["revision"];

    p.name = json["name"].isString() ? json["name"].toString().trim() : juce::String();
    if (p.name.isEmpty() || p.name.length() > 64)
        return fail ("preset name must be 1-64 characters");

    if (json["provenance"].getDynamicObject() == nullptr)
        return fail ("provenance must be an object");
    if (json["validation"].getDynamicObject() == nullptr)
        return fail ("validation must be an object");
    p.provenance = json["provenance"];
    p.validation = json["validation"];

    if (auto e = checkKeys (json["target"], "target", { "trackType" }); e.isNotEmpty())
        return fail (e);
    p.targetTrackType = json["target"]["trackType"].isString() ? json["target"]["trackType"].toString() : juce::String();
    if (p.targetTrackType != "audio")
        return fail ("target.trackType must be 'audio'");

    auto* stages = json["stages"].getArray();
    if (stages == nullptr || stages->isEmpty())
        return fail ("stages must be a non-empty array");
    if (stages->size() > kMaxStages)
        return fail ("too many stages (at most " + juce::String (kMaxStages) + ")");

    for (int si = 0; si < stages->size(); ++si)
    {
        const auto& sv = stages->getReference (si);
        const juce::String where = "stage " + juce::String (si + 1);
        if (auto e = checkKeys (sv, where, { "processor", "state", "bypassed", "params" }); e.isNotEmpty())
            return fail (e);

        Stage stage;
        const auto type = sv["processor"].isString() ? sv["processor"].toString() : juce::String();
        stage.processor = findProcessor (type, p.schema);
        if (stage.processor == nullptr)
            return fail (where + " uses an unsupported processor: " + (type.isEmpty() ? juce::String ("(none)") : type));
        const auto& spec = *stage.processor;

        if (! sv["bypassed"].isBool())
            return fail (where + " 'bypassed' must be true or false");
        stage.bypassed = (bool) sv["bypassed"];

        // state — exactly the processor's typed non-parameter state, nothing more or less.
        // A key newer than the file's schema is not part of it: unknown, not optional.
        juce::StringArray stateKeys;
        for (int i = 0; i < spec.numState; ++i)
            if (spec.state[i].sinceSchema <= p.schema)
                stateKeys.add (spec.state[i].key);
        if (auto e = checkKeys (sv["state"], where + " state", stateKeys); e.isNotEmpty())
            return fail (e);
        for (int i = 0; i < spec.numState; ++i)
        {
            const auto& ss = spec.state[i];
            if (ss.sinceSchema > p.schema)
                continue;
            const auto v = sv["state"][ss.key];
            const juce::String swhere = where + " state '" + ss.key + "'";
            if (ss.kind == StateSpec::Kind::boolean)
            {
                if (! v.isBool())
                    return fail (where + " state '" + ss.key + "' must be true or false");
                stage.state.push_back ({ &ss, juce::var ((bool) v) });
            }
            else if (ss.kind == StateSpec::Kind::number)
            {
                if (! isNumber (v) || ! std::isfinite ((double) v))
                    return fail (swhere + " must be a number");
                // As a float: that is what the plugin holds, and it keeps a value read
                // back from the plugin at the edge of the range (0.1f) inside it.
                const float f = (float) (double) v;
                if (! std::isfinite (f) || f < (float) ss.min || f > (float) ss.max)
                    return fail (swhere + " " + juce::String ((double) v) + " is outside "
                                 + juce::String (ss.min) + " to " + juce::String (ss.max));
                stage.state.push_back ({ &ss, juce::var ((double) v) });
            }
            else if (ss.kind == StateSpec::Kind::integer)
            {
                if (! isNumber (v) || ! isWholeNumber (v))
                    return fail (swhere + " must be a whole number");
                const double d = (double) v;
                if (d < ss.min || d > ss.max)
                    return fail (swhere + " " + juce::String (d) + " is outside "
                                 + juce::String (ss.min) + " to " + juce::String (ss.max));
                const int step = ss.step > 1 ? ss.step : 1;
                if (((int) d - (int) ss.min) % step != 0)
                    return fail (swhere + " must be " + juce::String ((int) ss.min) + " plus a multiple of "
                                 + juce::String (step));
                stage.state.push_back ({ &ss, juce::var ((int) d) });
            }
            else
            {
                if (! v.isString() || ! juce::StringArray::fromTokens (ss.allowed, "|", "").contains (v.toString()))
                    return fail (where + " state '" + ss.key + "' must be one of: "
                                 + juce::String (ss.allowed).replace ("|", ", "));
                stage.state.push_back ({ &ss, juce::var (v.toString()) });
            }
        }

        // params — every parameter the processor has in the file's schema, each with its
        // value AND its unit. One newer than the schema is unknown, not optional.
        juce::StringArray paramKeys;
        for (int i = 0; i < spec.numParams; ++i)
            if (spec.params[i].sinceSchema <= p.schema)
                paramKeys.add (spec.params[i].id);
        if (auto e = checkKeys (sv["params"], where + " params", paramKeys); e.isNotEmpty())
            return fail (e);
        for (int i = 0; i < spec.numParams; ++i)
        {
            const auto& ps = spec.params[i];
            if (ps.sinceSchema > p.schema)
                continue;
            const auto pv = sv["params"][ps.id];
            const juce::String pwhere = where + " " + ps.id;
            if (auto e = checkKeys (pv, pwhere, { "value", "unit" }); e.isNotEmpty())
                return fail (e);
            if (! pv["unit"].isString() || pv["unit"].toString() != ps.unit)
                return fail (pwhere + " must be given in " + ps.unit);
            if (! isNumber (pv["value"]))
                return fail (pwhere + " value must be a number");
            const double canonical = (double) pv["value"];
            const auto conv = toNative (ps, canonical);
            if (! conv.ok)
                return fail (where + ": " + conv.error);
            stage.params.push_back ({ &ps, canonical, conv.native });
        }

        p.stages.push_back (std::move (stage));
    }

    out.ok = true;
    return out;
}

/** The preset as the JSON document parseTrackPreset reads: the same keys in the bundled
    files' order, every stage complete for the preset's schema, numbers as the doubles
    the preset holds (write the text with trackPresetToText: JSON's default 15 decimal
    places does not bring every float-derived value back bit-equal). Pure. It does not validate: a preset built by hand must
    still go through parseTrackPreset before it is trusted or written. */
inline juce::var serializeTrackPreset (const TrackPreset& preset)
{
    auto object = [] { return new juce::DynamicObject(); };

    juce::Array<juce::var> stages;
    for (const auto& stage : preset.stages)
    {
        auto* state = object();
        for (const auto& s : stage.state)
            state->setProperty (s.spec->key, s.value);
        auto* params = object();
        for (const auto& p : stage.params)
        {
            auto* pv = object();
            pv->setProperty ("value", p.canonical);
            pv->setProperty ("unit", juce::String (p.spec->unit));
            params->setProperty (p.spec->id, juce::var (pv));
        }
        auto* so = object();
        so->setProperty ("processor", juce::String (stage.processor != nullptr ? stage.processor->type : ""));
        so->setProperty ("state", juce::var (state));
        so->setProperty ("bypassed", stage.bypassed);
        so->setProperty ("params", juce::var (params));
        stages.add (juce::var (so));
    }

    auto* target = object();
    target->setProperty ("trackType", preset.targetTrackType);

    auto* doc = object();
    doc->setProperty ("kind", juce::String (kKind));
    doc->setProperty ("schema", preset.schema);
    doc->setProperty ("id", preset.id);
    doc->setProperty ("revision", preset.revision);
    doc->setProperty ("name", preset.name);
    doc->setProperty ("provenance", preset.provenance);
    doc->setProperty ("validation", preset.validation);
    doc->setProperty ("target", juce::var (target));
    doc->setProperty ("stages", stages);
    return juce::var (doc);
}

/** serializeTrackPreset as file text, with up to 17 decimal places per number. */
inline juce::String trackPresetToText (const TrackPreset& preset)
{
    return juce::JSON::toString (serializeTrackPreset (preset),
                                 juce::JSON::FormatOptions().withSpacing (juce::JSON::Spacing::multiLine)
                                                            .withMaxDecimalPlaces (17));
}

/** `path` with every symbolic link in it followed: the path itself and each parent, a
    link that points at another link included (at most 32 hops, so a loop ends). Parts
    that do not exist yet are kept as written. Used only to ask "where would a write to
    this path really land"; nothing is created. */
inline juce::File followLinksInPath (juce::File path)
{
    for (int hops = 0; hops < 32; ++hops)
    {
        // Root-most link first, so a link's own target is examined on the next pass.
        juce::Array<juce::File> parts;
        for (auto f = path;; f = f.getParentDirectory())
        {
            parts.add (f);
            if (f.isRoot() || f.getParentDirectory() == f)
                break;
        }
        bool followed = false;
        for (int i = parts.size(); --i >= 0 && ! followed;)
            if (parts[i].isSymbolicLink())
            {
                const auto target = parts[i].getLinkedTarget();
                if (target == parts[i])
                    return path;   // unreadable link: nothing more to learn
                const auto rest = path.getFullPathName().substring (parts[i].getFullPathName().length());
                path = juce::File (target.getFullPathName() + rest);
                followed = true;
            }
        if (! followed)
            break;
    }
    return path;
}

/** Where the user's preset library lives (MoshOps::presetsUserRoot; MoshOps.h has the
    reasons). `envOverride` is MOSH_PRESETS_USER_DIR as read; `home` is the user's home.
      1. an absolute override wins,
      2. else every engine that is not the owner's GUI session uses <session dir>/presets-user,
      3. else <home>/Library/Mosh/presets.
    An override that IS the owner's library, or lies inside it, is ignored unless this is
    the owner's session: a harness launched from a shell that exports the variable must
    not save, delete or rewrite defaults.json in the owner's real library (2026-12-03).
    That is judged by where the override LEADS as well as by how it is spelled: an
    override that is a symbolic link to the owner's library, or sits under a parent that
    is one, is ignored the same way (both sides are compared with their links followed). */
inline juce::File resolveUserPresetRoot (const juce::String& envOverride, bool isOwnerSession,
                                         const juce::File& sessionDir, const juce::File& home)
{
    const auto ownerLibrary = home.getChildFile ("Library/Mosh/presets");
    const auto env = envOverride.trim();
    if (env.isNotEmpty() && juce::File::isAbsolutePath (env))
    {
        const juce::File overridden (env);
        // macOS reaches the same directory as /System/Volumes/Data/<path> with no link
        // anywhere in it, so that spelling is folded onto the plain one on both sides.
        auto plain = [] (const juce::File& path)
        {
            const juce::String alias ("/System/Volumes/Data/");
            const auto full = path.getFullPathName();
            return full.startsWith (alias) ? juce::File ("/" + full.substring (alias.length())) : path;
        };
        auto atOrInside = [plain] (const juce::File& path, const juce::File& library)
        {
            const auto p = plain (path), l = plain (library);
            return p == l || p.isAChildOf (l);
        };
        if (isOwnerSession)
            return overridden;
        if (! atOrInside (overridden, ownerLibrary)
            && ! atOrInside (followLinksInPath (overridden), followLinksInPath (ownerLibrary)))
            return overridden;
    }
    if (! isOwnerSession)
        return sessionDir.getChildFile ("presets-user");
    return ownerLibrary;
}

/** The file-safe slug of a preset's display name: ASCII letters lowercased, every run of
    anything outside a-z and 0-9 becomes one '-', no '-' at either end, at most 59
    characters (so "user." + slug fits a preset id's 64). A name with no letter or digit
    to keep ("!!!", a name written wholly in another script) gets "preset-" and eight hex
    digits of an FNV-1a hash of its UTF-8 bytes, so it is still saveable and the same
    name always lands on the same file. Empty only for a name that is empty after trim. */
inline juce::String slugForName (const juce::String& name)
{
    const auto trimmed = name.trim();
    if (trimmed.isEmpty())
        return {};

    juce::String slug;
    bool pendingDash = false;
    for (auto c : trimmed)
    {
        if (c >= 'A' && c <= 'Z')
            c = (juce::juce_wchar) (c - 'A' + 'a');
        if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9'))
        {
            if (pendingDash && slug.isNotEmpty())
                slug << '-';
            pendingDash = false;
            slug << juce::String::charToString (c);
        }
        else
            pendingDash = true;
    }
    slug = slug.substring (0, 59);
    while (slug.endsWithChar ('-'))
        slug = slug.dropLastCharacters (1);
    if (slug.isNotEmpty())
        return slug;

    juce::uint32 hash = 2166136261u;
    const auto* utf8 = trimmed.toRawUTF8();
    for (size_t i = 0, n = trimmed.getNumBytesAsUTF8(); i < n; ++i)
    {
        hash ^= (juce::uint8) utf8[i];
        hash *= 16777619u;
    }
    return "preset-" + juce::String::toHexString ((juce::int64) hash).paddedLeft ('0', 8);
}

namespace detail
{
    /** Deepest bracket nesting in `text`, ignoring brackets inside strings. JUCE's JSON
        parser recurses once per level with no limit, so a small file of "[[[[…" can
        exhaust the stack; a preset nests five levels. */
    inline int maxNestingDepth (const juce::String& text)
    {
        int depth = 0, deepest = 0;
        bool inString = false, escaped = false;
        for (auto c : text)
        {
            if (inString)
            {
                if (escaped)        escaped = false;
                else if (c == '\\') escaped = true;
                else if (c == '"')  inString = false;
            }
            else if (c == '"')              inString = true;
            else if (c == '{' || c == '[')  deepest = juce::jmax (deepest, ++depth);
            else if (c == '}' || c == ']')  --depth;
        }
        return deepest;
    }
}

inline constexpr int kMaxNesting = 16;

/** parseTrackPreset over raw file text. A document that is not valid JSON is an error
    here rather than an empty var that happens to fail the first key check. */
inline ParseResult parseTrackPresetText (const juce::String& text)
{
    if (detail::maxNestingDepth (text) > kMaxNesting)
    {
        ParseResult out;
        out.error = "preset is not valid JSON: nested too deeply";
        return out;
    }

    juce::var parsed;
    const auto result = juce::JSON::parse (text, parsed);
    if (result.failed())
    {
        ParseResult out;
        out.error = "preset is not valid JSON: " + result.getErrorMessage();
        return out;
    }
    return parseTrackPreset (parsed);
}

} // namespace mosh::trackpreset
