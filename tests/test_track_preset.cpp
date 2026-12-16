// Track-chain presets — the engine-free half: schema validation, the pinned processor
// table, and the unit adapter. See src/moshops/TrackPreset.h and
// docs/vocal-presets/AUDIT-2026-10-01.md. The engine-linked half (the table really does
// match the pinned Tracktion plugins; applying really is one undo step; the DSP really
// does what the numbers say) lives in src/app/selftest/VocalPresetSelfTest.cpp.
#include <catch2/catch_test_macros.hpp>
#include <catch2/catch_approx.hpp>
#include "moshops/TrackPreset.h"

using namespace mosh::trackpreset;
using Catch::Approx;

namespace
{
    // A valid schema-1 document, as a mutable tree: each rejection case below breaks
    // exactly ONE thing, so a failure names the rule rather than "something was wrong".
    juce::var validDoc()
    {
        return juce::JSON::parse (R"json({
          "kind": "mosh.track-chain", "schema": 1,
          "id": "mosh.test-chain", "revision": 3, "name": "Test Chain",
          "provenance": { "origin": "original" },
          "validation": { "listening": "not-run" },
          "target": { "trackType": "audio" },
          "stages": [
            { "processor": "lowpass", "state": { "mode": "highpass" }, "bypassed": false,
              "params": { "frequency": { "value": 80, "unit": "Hz" } } },
            { "processor": "compressor", "state": { "sidechainTrigger": false }, "bypassed": true,
              "params": {
                "threshold":   { "value": -24,  "unit": "dB" },
                "ratio":       { "value": 2.5,  "unit": ":1" },
                "attack":      { "value": 20,   "unit": "ms" },
                "release":     { "value": 150,  "unit": "ms" },
                "output gain": { "value": 0,    "unit": "dB" },
                "input gain":  { "value": 0,    "unit": "dB" } } }
          ] })json");
    }

    juce::DynamicObject& obj (const juce::var& v)
    {
        auto* o = v.getDynamicObject();
        REQUIRE (o != nullptr);
        return *o;
    }

    juce::var stage (const juce::var& doc, int index)   { return doc["stages"][index]; }

    const ParamSpec& comp (const char* id)
    {
        auto* p = findParam (*findProcessor ("compressor"), id);
        REQUIRE (p != nullptr);
        return *p;
    }
}

TEST_CASE ("a valid track-chain preset parses to stages in file order with native values resolved", "[track-preset]")
{
    const auto r = parseTrackPreset (validDoc());
    INFO (r.error);
    REQUIRE (r.ok);
    CHECK (r.preset.id == "mosh.test-chain");
    CHECK (r.preset.revision == 3);
    CHECK (r.preset.name == "Test Chain");
    CHECK (r.preset.targetTrackType == "audio");
    REQUIRE (r.preset.stages.size() == 2);

    const auto& hpf = r.preset.stages[0];
    CHECK (juce::String (hpf.processor->type) == "lowpass");
    CHECK_FALSE (hpf.bypassed);
    REQUIRE (hpf.params.size() == 1);
    CHECK (hpf.params[0].native == 80.0f);
    REQUIRE (hpf.state.size() == 1);
    CHECK (hpf.state[0].value.toString() == "highpass");

    const auto& c = r.preset.stages[1];
    CHECK (juce::String (c.processor->type) == "compressor");
    CHECK (c.bypassed);
    REQUIRE (c.params.size() == 6);
    // Parameters come back in the ENGINE's order, not the file's — the state builder
    // and the readback both walk this vector.
    CHECK (juce::String (c.params[0].spec->id) == "threshold");
    CHECK (c.params[0].native == Approx (0.0630957).epsilon (1e-5));   // -24 dB as linear gain
    CHECK (juce::String (c.params[1].spec->id) == "ratio");
    CHECK (c.params[1].native == Approx (0.4f));                       // 2.5:1 as slope
    CHECK (c.params[2].native == 20.0f);
    CHECK (c.params[3].native == 150.0f);
    CHECK (juce::String (c.params[4].spec->id) == "output gain");
    CHECK (juce::String (c.params[4].spec->stateProp) == "outputDb");
    CHECK (c.params[4].native == 0.0f);
    CHECK (juce::String (c.params[5].spec->stateProp) == "inputDb");
    REQUIRE (c.state.size() == 1);
    CHECK (c.state[0].value.isBool());
    CHECK_FALSE ((bool) c.state[0].value);
}

TEST_CASE ("the compressor threshold is stored as linear gain: dB endpoints land on the range, beyond them fails", "[track-preset][units]")
{
    const auto& t = comp ("threshold");
    auto top = toNative (t, 0.0);
    REQUIRE (top.ok);
    CHECK (top.native == 1.0f);

    auto bottom = toNative (t, -40.0);
    REQUIRE (bottom.ok);
    CHECK (bottom.native == 0.01f);              // exactly the parameter's minimum

    CHECK_FALSE (toNative (t, -40.1).ok);        // below the range: an error, NOT clamped to 0.01
    CHECK_FALSE (toNative (t, 0.1).ok);          // above unity gain
    CHECK (toNative (t, -40.1).error.contains ("outside"));

    CHECK (toNative (t, -6.0).native == Approx (0.5011872f).epsilon (1e-6));
    CHECK (toCanonical (t, toNative (t, -18.0).native) == Approx (-18.0).margin (1e-4));
}

TEST_CASE ("the compressor ratio is stored as the reciprocal slope: higher ratio means a SMALLER number", "[track-preset][units]")
{
    const auto& r = comp ("ratio");
    CHECK (toNative (r, 2.0).native == 0.5f);
    CHECK (toNative (r, 4.0).native == 0.25f);
    CHECK (toNative (r, 20.0).native == Approx (0.05f));
    // The trap the 2026-09-06 calibration fell into: a stored 0.76 is 1.3:1, not "76%".
    CHECK (toCanonical (r, 0.76f) == Approx (1.3158).epsilon (1e-4));

    // The parameter's ceiling is slope 0.95 (1.0526:1). 1:1 is unrepresentable.
    auto gentlest = toNative (r, 1.0 / 0.95);
    REQUIRE (gentlest.ok);
    CHECK (gentlest.native == 0.95f);
    CHECK_FALSE (toNative (r, 1.0).ok);
    CHECK_FALSE (toNative (r, 1.05).ok);

    CHECK_FALSE (toNative (r, 0.0).ok);          // 1/0
    CHECK_FALSE (toNative (r, -2.0).ok);
    CHECK_FALSE (toNative (r, std::numeric_limits<double>::infinity()).ok);
    CHECK_FALSE (toNative (r, std::numeric_limits<double>::quiet_NaN()).ok);

    CHECK (std::isinf (toCanonical (r, 0.0f)));  // slope 0 reads back as an infinite ratio
}

TEST_CASE ("identity-encoded parameters keep their unit and reject values outside the engine range", "[track-preset][units]")
{
    const auto& freq = *findParam (*findProcessor ("lowpass"), "frequency");
    CHECK (toNative (freq, 10.0).native == 10.0f);
    CHECK (toNative (freq, 22000.0).native == 22000.0f);
    CHECK_FALSE (toNative (freq, 9.9).ok);
    CHECK_FALSE (toNative (freq, 22000.5).ok);

    CHECK (toNative (comp ("attack"), 0.3).ok);
    CHECK_FALSE (toNative (comp ("attack"), 0.2).ok);
    CHECK_FALSE (toNative (comp ("release"), 301.0).ok);
    CHECK (toNative (comp ("output gain"), -10.0).ok);
    CHECK (toNative (comp ("output gain"), 24.0).ok);
    CHECK_FALSE (toNative (comp ("output gain"), 24.5).ok);
    CHECK (toCanonical (comp ("release"), 150.0f) == 150.0);
}

TEST_CASE ("schema 1 is strict: every malformed or unsupported document is rejected with a reason", "[track-preset][schema]")
{
    SECTION ("not JSON at all")
    {
        const auto r = parseTrackPresetText ("{ this is not json");
        CHECK_FALSE (r.ok);
        CHECK (r.error.contains ("not valid JSON"));
    }
    SECTION ("valid JSON that is not an object")
    {
        CHECK_FALSE (parseTrackPresetText ("[1, 2, 3]").ok);
        CHECK_FALSE (parseTrackPresetText ("42").ok);
    }
    SECTION ("a 4OSC instrument patch is not a track-chain preset")
    {
        const auto r = parseTrackPresetText (R"({"waveShapes":[3,3,0,0],"params":{"Level 1":0.8}})");
        CHECK_FALSE (r.ok);
    }
    SECTION ("wrong kind")
    {
        auto d = validDoc(); obj (d).setProperty ("kind", "mosh.other");
        const auto r = parseTrackPreset (d);
        CHECK_FALSE (r.ok);
        CHECK (r.error.contains ("kind"));
    }
    SECTION ("a newer schema is refused rather than half-read")
    {
        // Re-specified 2026-12-15: this build reads schema 3 (TrackPreset.h, "THREE
        // SCHEMAS"), so the first schema it must refuse is 4. Schema 0 is refused too.
        auto d = validDoc(); obj (d).setProperty ("schema", 4);
        auto r = parseTrackPreset (d);
        CHECK_FALSE (r.ok);
        CHECK (r.error.contains ("unsupported preset schema"));
        d = validDoc(); obj (d).setProperty ("schema", 0);
        r = parseTrackPreset (d);
        CHECK_FALSE (r.ok);
        CHECK (r.error.contains ("schema"));
        d = validDoc(); obj (d).setProperty ("schema", 2.5);
        CHECK_FALSE (parseTrackPreset (d).ok);

        // 2^32 + 1 truncates to 1 as a 32-bit int; it must not pass as schema 1.
        CHECK_FALSE (parseTrackPresetText (juce::JSON::toString (validDoc())
                                               .replace ("\"schema\": 1", "\"schema\": 4294967297")).ok);
        d = validDoc(); obj (d).setProperty ("schema", (juce::int64) 4294967297LL);
        CHECK_FALSE (parseTrackPreset (d).ok);
        d = validDoc(); obj (d).setProperty ("schema", 1.0);        // a whole-number double is still schema 1
        CHECK (parseTrackPreset (d).ok);
    }
    SECTION ("a pathologically nested document is refused before the parser recurses into it")
    {
        const auto r = parseTrackPresetText (juce::String::repeatedString ("[", 5000));
        CHECK_FALSE (r.ok);
        CHECK (r.error.contains ("nested too deeply"));
        // Brackets inside strings do not count, and a real preset is well inside the limit.
        CHECK (detail::maxNestingDepth (R"({"a":"[[[[[[[[[[[[[[[[[[[[","b":[{"c":[1]}]})") == 4);
        CHECK (detail::maxNestingDepth (R"({"a":"a \"quoted\" [[[[ bracket"})") == 1);
        CHECK (detail::maxNestingDepth (juce::JSON::toString (validDoc())) <= 5);
        CHECK (parseTrackPresetText (juce::JSON::toString (validDoc())).ok);
    }
    SECTION ("unknown top-level key")
    {
        auto d = validDoc(); obj (d).setProperty ("macros", juce::var (juce::Array<juce::var>()));
        const auto r = parseTrackPreset (d);
        CHECK_FALSE (r.ok);
        CHECK (r.error.contains ("macros"));
    }
    SECTION ("missing top-level key")
    {
        auto d = validDoc(); obj (d).removeProperty ("provenance");
        CHECK_FALSE (parseTrackPreset (d).ok);
    }
    SECTION ("bad id / revision / name / target")
    {
        auto d = validDoc(); obj (d).setProperty ("id", "Has Spaces");
        CHECK_FALSE (parseTrackPreset (d).ok);
        d = validDoc(); obj (d).setProperty ("id", "");
        CHECK_FALSE (parseTrackPreset (d).ok);
        d = validDoc(); obj (d).setProperty ("revision", -1);
        CHECK_FALSE (parseTrackPreset (d).ok);
        d = validDoc(); obj (d).setProperty ("revision", 1.5);
        CHECK_FALSE (parseTrackPreset (d).ok);
        d = validDoc(); obj (d).setProperty ("name", "   ");
        CHECK_FALSE (parseTrackPreset (d).ok);
        d = validDoc(); obj (d["target"]).setProperty ("trackType", "drum");
        CHECK_FALSE (parseTrackPreset (d).ok);
    }
    SECTION ("no stages / too many stages")
    {
        auto d = validDoc(); obj (d).setProperty ("stages", juce::var (juce::Array<juce::var>()));
        CHECK_FALSE (parseTrackPreset (d).ok);

        d = validDoc();
        juce::Array<juce::var> many;
        for (int i = 0; i < kMaxStages + 1; ++i) many.add (stage (validDoc(), 0));
        obj (d).setProperty ("stages", many);
        CHECK_FALSE (parseTrackPreset (d).ok);
    }
    SECTION ("an unsupported processor is named, not substituted")
    {
        auto d = validDoc(); obj (stage (d, 0)).setProperty ("processor", "DeEss");
        const auto r = parseTrackPreset (d);
        CHECK_FALSE (r.ok);
        CHECK (r.error.contains ("DeEss"));

        // Registered in the engine, but not qualified into the table: still refused.
        d = validDoc(); obj (stage (d, 0)).setProperty ("processor", "reverb");
        CHECK_FALSE (parseTrackPreset (d).ok);
        // The Mosh alias is not an engine type id either.
        d = validDoc(); obj (stage (d, 0)).setProperty ("processor", "highpass");
        CHECK_FALSE (parseTrackPreset (d).ok);
    }
    SECTION ("an unknown parameter id is rejected")
    {
        auto d = validDoc();
        obj (stage (d, 1)["params"]).setProperty ("knee", obj (stage (d, 1)["params"]).getProperty ("attack"));
        const auto r = parseTrackPreset (d);
        CHECK_FALSE (r.ok);
        CHECK (r.error.contains ("knee"));
    }
    SECTION ("a missing parameter is rejected — a preset must pin every parameter")
    {
        auto d = validDoc(); obj (stage (d, 1)["params"]).removeProperty ("input gain");
        const auto r = parseTrackPreset (d);
        CHECK_FALSE (r.ok);
        CHECK (r.error.contains ("input gain"));
    }
    SECTION ("a wrong or missing unit is rejected — a bare number is ambiguous")
    {
        auto d = validDoc(); obj (stage (d, 1)["params"]["threshold"]).setProperty ("unit", "gain");
        auto r = parseTrackPreset (d);
        CHECK_FALSE (r.ok);
        CHECK (r.error.contains ("dB"));

        d = validDoc(); obj (stage (d, 1)["params"]["threshold"]).removeProperty ("unit");
        CHECK_FALSE (parseTrackPreset (d).ok);

        // A normalized 0..1 copy alongside the canonical value is not allowed.
        d = validDoc(); obj (stage (d, 1)["params"]["threshold"]).setProperty ("normalized", 0.1);
        CHECK_FALSE (parseTrackPreset (d).ok);
    }
    SECTION ("a non-numeric or out-of-range value is rejected, never clamped")
    {
        auto d = validDoc(); obj (stage (d, 1)["params"]["threshold"]).setProperty ("value", "-24");
        CHECK_FALSE (parseTrackPreset (d).ok);

        d = validDoc(); obj (stage (d, 1)["params"]["threshold"]).setProperty ("value", -60);
        auto r = parseTrackPreset (d);
        CHECK_FALSE (r.ok);
        CHECK (r.error.contains ("threshold"));

        d = validDoc(); obj (stage (d, 1)["params"]["ratio"]).setProperty ("value", 1.0);
        CHECK_FALSE (parseTrackPreset (d).ok);

        d = validDoc(); obj (stage (d, 0)["params"]["frequency"]).setProperty ("value", 5);
        CHECK_FALSE (parseTrackPreset (d).ok);

        d = validDoc();
        obj (stage (d, 1)["params"]["attack"]).setProperty ("value", std::numeric_limits<double>::quiet_NaN());
        CHECK_FALSE (parseTrackPreset (d).ok);
    }
    SECTION ("typed state is required and checked")
    {
        auto d = validDoc(); obj (stage (d, 0)["state"]).setProperty ("mode", "bandpass");
        auto r = parseTrackPreset (d);
        CHECK_FALSE (r.ok);
        CHECK (r.error.contains ("mode"));

        d = validDoc(); obj (stage (d, 0)["state"]).removeProperty ("mode");
        CHECK_FALSE (parseTrackPreset (d).ok);

        d = validDoc(); obj (stage (d, 1)["state"]).setProperty ("sidechainTrigger", "no");
        CHECK_FALSE (parseTrackPreset (d).ok);

        d = validDoc(); obj (stage (d, 0)["state"]).setProperty ("slope", 24);
        CHECK_FALSE (parseTrackPreset (d).ok);
    }
    SECTION ("bypass must be an explicit boolean")
    {
        auto d = validDoc(); obj (stage (d, 0)).setProperty ("bypassed", 0);
        CHECK_FALSE (parseTrackPreset (d).ok);
        d = validDoc(); obj (stage (d, 0)).removeProperty ("bypassed");
        CHECK_FALSE (parseTrackPreset (d).ok);
    }
}

TEST_CASE ("the bundled Mosh Clean Lead v0 preset is a valid, dry, two-stage original chain", "[track-preset][bundled]")
{
    // WORKING_DIRECTORY is the repo root for the MoshTests ctest entry, the same
    // resolution test_multiplayer_lock_manager.cpp's ledger test relies on.
    const auto file = juce::File::getCurrentWorkingDirectory()
                          .getChildFile ("resources/presets/track-chain/mosh-clean-lead-v0.json");
    REQUIRE (file.existsAsFile());

    const auto r = parseTrackPresetText (file.loadFileAsString());
    INFO (r.error);
    REQUIRE (r.ok);
    CHECK (r.preset.id == "mosh.clean-lead");
    CHECK (r.preset.name == "Mosh Clean Lead v0");
    CHECK (r.preset.revision == 0);

    REQUIRE (r.preset.stages.size() == 2);
    const auto& hpf = r.preset.stages[0];
    CHECK (juce::String (hpf.processor->type) == "lowpass");
    CHECK (hpf.state[0].value.toString() == "highpass");
    CHECK_FALSE (hpf.bypassed);
    CHECK (hpf.params[0].native == 80.0f);

    const auto& c = r.preset.stages[1];
    CHECK (juce::String (c.processor->type) == "compressor");
    CHECK_FALSE (c.bypassed);
    CHECK_FALSE ((bool) c.state[0].value);          // no sidechain trigger
    // Conservative by construction: a gentle ratio and no gain stage that adds level.
    // (That is a statement about gain, not peaks: a high-pass rotates phase and can move
    // a waveform's peak either way, which the audition report measures per recording.)
    CHECK (toCanonical (*c.params[1].spec, c.params[1].native) <= 4.0);
    CHECK (c.params[4].native <= 0.0f);              // output gain: no makeup
    CHECK (c.params[5].native == 0.0f);              // input (sidechain) gain untouched

    // Provenance and status travel with the file and must not overclaim.
    CHECK (r.preset.provenance["origin"].toString() == "original");
    CHECK (r.preset.validation["listening"].toString() == "not-run");
}

// ── Mosh AutoTune as a preset stage (docs/AUTOTUNE-SCOPE-2026-10-01.md section 8) ─────
namespace
{
    juce::var autoTuneStage()
    {
        return juce::JSON::parse (R"json({
          "processor": "moshAutoTune", "state": {}, "bypassed": false,
          "params": {
            "root":      { "value": 9,   "unit": "semitones above C" },
            "scale":     { "value": 2,   "unit": "scale index" },
            "retune":    { "value": 5,   "unit": "ms" },
            "amount":    { "value": 75,  "unit": "%" },
            "range":     { "value": 200, "unit": "cents" },
            "mix":       { "value": 50,  "unit": "%" },
            "output":    { "value": -3,  "unit": "dB" },
            "glide":     { "value": 25,  "unit": "%" },
            "lookahead": { "value": 12,  "unit": "ms" } } })json");
    }

    juce::var docWithStage (const juce::var& stageVar)
    {
        auto doc = validDoc();
        doc["stages"].getArray()->clearQuick();
        doc["stages"].getArray()->add (stageVar);
        return doc;
    }

    ParseResult withAutoTuneParam (const char* id, double value)
    {
        auto s = autoTuneStage();
        obj (s["params"][id]).setProperty ("value", value);
        return parseTrackPreset (docWithStage (s));
    }
}

TEST_CASE ("an AutoTune stage parses: percentages become fractions, choices stay whole", "[track-preset][autotune]")
{
    const auto r = parseTrackPreset (docWithStage (autoTuneStage()));
    INFO (r.error);
    REQUIRE (r.ok);
    REQUIRE (r.preset.stages.size() == 1);
    const auto& stage = r.preset.stages[0];
    CHECK (juce::String (stage.processor->type) == "moshAutoTune");
    CHECK (stage.state.empty());
    REQUIRE (stage.params.size() == 9);

    // In the plugin's own parameter order, each under the property the plugin saves it as.
    const char* ids[] = { "root", "scale", "retune", "amount", "range", "mix", "output", "glide", "lookahead" };
    const float natives[] = { 9.0f, 2.0f, 5.0f, 0.75f, 200.0f, 0.5f, -3.0f, 0.25f, 12.0f };
    for (int i = 0; i < 9; ++i)
    {
        INFO (ids[i]);
        CHECK (juce::String (stage.params[(size_t) i].spec->id) == ids[i]);
        CHECK (stage.params[(size_t) i].native == Approx (natives[i]));
        CHECK (juce::String (stage.params[(size_t) i].spec->stateProp).startsWith ("moshAutoTune"));
    }
    // Readback converts the other way.
    CHECK (toCanonical (*stage.params[3].spec, 0.75f) == Approx (75.0));
    CHECK (toCanonical (*stage.params[0].spec, 9.0f) == Approx (9.0));
}

TEST_CASE ("an AutoTune stage is as strict as the rest of schema 1", "[track-preset][autotune]")
{
    // A choice cannot be fractional: there is no note between A and A#.
    CHECK_FALSE (withAutoTuneParam ("root", 9.5).ok);
    CHECK_FALSE (withAutoTuneParam ("scale", 1.5).ok);
    CHECK (withAutoTuneParam ("root", 11).ok);
    CHECK_FALSE (withAutoTuneParam ("root", 12).ok);
    CHECK_FALSE (withAutoTuneParam ("scale", 3).ok);

    // Ranges are the plugin's, in the file's units.
    CHECK_FALSE (withAutoTuneParam ("amount", 101).ok);
    CHECK_FALSE (withAutoTuneParam ("glide", -1).ok);
    CHECK_FALSE (withAutoTuneParam ("retune", 4).ok);
    CHECK_FALSE (withAutoTuneParam ("lookahead", 12.5).ok);
    CHECK (withAutoTuneParam ("lookahead", 0).ok);

    // Every parameter is required, in its own unit, and no typed state is accepted.
    {
        auto s = autoTuneStage();
        obj (s["params"]).removeProperty ("glide");
        CHECK_FALSE (parseTrackPreset (docWithStage (s)).ok);
    }
    {
        auto s = autoTuneStage();
        obj (s["params"]["amount"]).setProperty ("unit", "ratio");
        CHECK_FALSE (parseTrackPreset (docWithStage (s)).ok);
    }
    {
        auto s = autoTuneStage();
        obj (s["state"]).setProperty ("mode", "highpass");
        CHECK_FALSE (parseTrackPreset (docWithStage (s)).ok);
    }
}

TEST_CASE ("the bundled Mosh Tuned Lead v0 preset is AutoTune ahead of the Clean Lead chain", "[track-preset][bundled][autotune]")
{
    const auto dir = juce::File::getCurrentWorkingDirectory().getChildFile ("resources/presets/track-chain");
    const auto tunedFile = dir.getChildFile ("mosh-tuned-lead-v0.json");
    const auto cleanFile = dir.getChildFile ("mosh-clean-lead-v0.json");
    REQUIRE (tunedFile.existsAsFile());
    REQUIRE (cleanFile.existsAsFile());

    const auto tuned = parseTrackPresetText (tunedFile.loadFileAsString());
    const auto clean = parseTrackPresetText (cleanFile.loadFileAsString());
    INFO (tuned.error);
    REQUIRE (tuned.ok);
    REQUIRE (clean.ok);
    CHECK (tuned.preset.id == "mosh.tuned-lead");
    CHECK (tuned.preset.id != clean.preset.id); // each preset owns its own tagged group
    CHECK (tuned.preset.name == "Mosh Tuned Lead v0");

    REQUIRE (tuned.preset.stages.size() == 3);
    const auto& tune = tuned.preset.stages[0];
    CHECK (juce::String (tune.processor->type) == "moshAutoTune"); // first: it hears the voice uncompressed
    CHECK_FALSE (tune.bypassed);
    auto native = [&tune] (const char* id)
    {
        for (const auto& p : tune.params)
            if (juce::String (p.spec->id) == id)
                return p.native;
        FAIL ("no such AutoTune parameter: " << id);
        return 0.0f;
    };
    CHECK (native ("scale") == 0.0f);     // chromatic: a preset cannot know the song's key
    CHECK (native ("lookahead") == 0.0f); // safe to sing through
    CHECK (native ("amount") == 1.0f);
    CHECK (native ("mix") == 1.0f);

    // The rest IS the Clean Lead chain: same processors, same values.
    REQUIRE (clean.preset.stages.size() == 2);
    for (size_t i = 0; i < 2; ++i)
    {
        const auto& a = tuned.preset.stages[i + 1];
        const auto& b = clean.preset.stages[i];
        CHECK (a.processor == b.processor);
        CHECK (a.bypassed == b.bypassed);
        REQUIRE (a.params.size() == b.params.size());
        for (size_t p = 0; p < a.params.size(); ++p)
            CHECK (a.params[p].native == b.params[p].native);
        REQUIRE (a.state.size() == b.state.size());
        for (size_t st = 0; st < a.state.size(); ++st)
            CHECK (a.state[st].value == b.state[st].value);
    }

    CHECK (tuned.preset.provenance["origin"].toString() == "original");
    CHECK (tuned.preset.validation["listening"].toString() == "not-run");
}

// ── schema 2 (2026-12): the rest of the native effects, numeric state, a stated slope ──
namespace
{
    // One stage of every processor a schema-2 file may name, each value legal.
    const char* const kSchema2Stages[] = {
        R"json({ "processor": "lowpass", "state": { "mode": "lowpass", "slope": 24 }, "bypassed": false,
                 "params": { "frequency": { "value": 9000, "unit": "Hz" } } })json",
        R"json({ "processor": "compressor", "state": { "sidechainTrigger": false }, "bypassed": false,
                 "params": {
                   "threshold":   { "value": -18, "unit": "dB" }, "ratio":      { "value": 3,   "unit": ":1" },
                   "attack":      { "value": 10,  "unit": "ms" }, "release":    { "value": 120, "unit": "ms" },
                   "output gain": { "value": 2,   "unit": "dB" }, "input gain": { "value": 0,   "unit": "dB" } } })json",
        R"json({ "processor": "moshAutoTune", "state": {}, "bypassed": false,
                 "params": {
                   "root":   { "value": 9,   "unit": "semitones above C" }, "scale":  { "value": 2,  "unit": "scale index" },
                   "retune": { "value": 20,  "unit": "ms" },                "amount": { "value": 80, "unit": "%" },
                   "range":  { "value": 100, "unit": "cents" },             "mix":    { "value": 100, "unit": "%" },
                   "output": { "value": 0,   "unit": "dB" },                "glide":  { "value": 25, "unit": "%" },
                   "lookahead": { "value": 0, "unit": "ms" } } })json",
        R"json({ "processor": "4bandEq", "state": { "phaseInvert": true }, "bypassed": false,
                 "params": {
                   "Low-pass freq":  { "value": 120,   "unit": "Hz" }, "Low-pass gain":  { "value": -3,  "unit": "dB" }, "Low-pass Q":  { "value": 0.7, "unit": "Q" },
                   "Mid freq 1":     { "value": 400,   "unit": "Hz" }, "Mid gain 1":     { "value": -2,  "unit": "dB" }, "Mid Q 1":     { "value": 1.2, "unit": "Q" },
                   "Mid freq 2":     { "value": 3500,  "unit": "Hz" }, "Mid gain 2":     { "value": 2.5, "unit": "dB" }, "Mid Q 2":     { "value": 0.9, "unit": "Q" },
                   "High-pass freq": { "value": 12000, "unit": "Hz" }, "High-pass gain": { "value": 4,   "unit": "dB" }, "High-pass Q": { "value": 0.5, "unit": "Q" } } })json",
        R"json({ "processor": "reverb", "state": {}, "bypassed": true,
                 "params": {
                   "room size": { "value": 45, "unit": "%" }, "damping":   { "value": 60, "unit": "%" },
                   "wet level": { "value": 20, "unit": "%" }, "dry level": { "value": 50, "unit": "%" },
                   "width":     { "value": 90, "unit": "%" }, "mode":      { "value": 0,  "unit": "0-1" } } })json",
        R"json({ "processor": "delay", "state": { "lengthMs": 375 }, "bypassed": false,
                 "params": { "feedback": { "value": -12, "unit": "dB" }, "mix proportion": { "value": 25, "unit": "%" } } })json",
        R"json({ "processor": "chorus", "state": { "depthMs": 2.5, "speedHz": 0.8, "width": 0.6, "mix": 0.35 },
                 "bypassed": false, "params": {} })json",
        R"json({ "processor": "phaser", "state": { "depth": 4.5, "rate": 0.3, "feedback": -0.5 },
                 "bypassed": false, "params": {} })json",
        R"json({ "processor": "pitchShifter", "state": {}, "bypassed": false,
                 "params": { "semitones up": { "value": -5, "unit": "semitones" } } })json",
        R"json({ "processor": "softclip", "state": {}, "bypassed": false,
                 "params": { "drive": { "value": 9, "unit": "dB" }, "ceiling": { "value": -1, "unit": "dB" } } })json",
        R"json({ "processor": "moshXFeedback", "state": {}, "bypassed": false,
                 "params": {
                   "sensitivity": { "value": 70, "unit": "%" },    "max cuts": { "value": 3, "unit": "cuts" },
                   "max depth":   { "value": 12, "unit": "dB" },   "release":  { "value": 800, "unit": "ms" },
                   "auto suppress": { "value": 1, "unit": "0-1" }, "mix":      { "value": 100, "unit": "%" },
                   "output":      { "value": -2, "unit": "dB" } } })json",
        R"json({ "processor": "moshGate", "state": {}, "bypassed": false,
                 "params": {
                   "threshold": { "value": -38, "unit": "dB" },  "attack":  { "value": 2.5, "unit": "ms" },
                   "hold":      { "value": 120, "unit": "ms" },  "release": { "value": 300, "unit": "ms" },
                   "range":     { "value": -24, "unit": "dB" } } })json",
        R"json({ "processor": "moshOTT", "state": {}, "bypassed": false,
                 "params": {
                   "amount": { "value": 65,  "unit": "%" },  "time":   { "value": 240, "unit": "ms" },
                   "low":    { "value": -2,  "unit": "dB" }, "mid":    { "value": 1.5, "unit": "dB" },
                   "high":   { "value": 3,   "unit": "dB" }, "mix":    { "value": 80,  "unit": "%" },
                   "output": { "value": -4,  "unit": "dB" }, "inGain": { "value": 6,   "unit": "dB" },
                   "upward": { "value": 150, "unit": "%" },  "downward": { "value": 70, "unit": "%" },
                   "lowThreshold":  { "value": -6, "unit": "dB" }, "midThreshold": { "value": 4.5, "unit": "dB" },
                   "highThreshold": { "value": 12, "unit": "dB" } } })json",
    };

    juce::var schema2Doc (std::initializer_list<int> stageIndices)
    {
        auto d = juce::JSON::parse (R"json({
          "kind": "mosh.track-chain", "schema": 2,
          "id": "user.test-chain", "revision": 1, "name": "Test Chain 2",
          "provenance": { "source": "user" }, "validation": { "listening": "not reviewed" },
          "target": { "trackType": "audio" }, "stages": [] })json");
        juce::Array<juce::var> stages;
        for (int i : stageIndices)
        {
            auto s = juce::JSON::parse (kSchema2Stages[i]);
            REQUIRE (s.getDynamicObject() != nullptr);
            stages.add (s);
        }
        obj (d).setProperty ("stages", stages);
        return d;
    }

    juce::var oneStage (int index)   { return schema2Doc ({ index }); }
}

TEST_CASE ("the fixture has one schema-2 stage for every processor in the table", "[track-preset][schema2]")
{
    // If a row is added to kProcessors without a stage here, the cases below would
    // silently skip it.
    REQUIRE (std::size (kSchema2Stages) == std::size (kProcessors));
    for (size_t i = 0; i < std::size (kProcessors); ++i)
        CHECK (juce::JSON::parse (kSchema2Stages[i])["processor"].toString() == kProcessors[i].type);
    // OTT joined once its thirteen-parameter set had landed, schema 2 only.
    REQUIRE (findProcessor ("moshOTT") != nullptr);
    CHECK (findProcessor ("moshOTT")->numParams == 13);
    CHECK (findProcessor ("moshOTT")->numState == 0);
    CHECK (findProcessor ("moshOTT", 1) == nullptr);
    // The Gate joined with its five parameters, schema 2 only.
    REQUIRE (findProcessor ("moshGate") != nullptr);
    CHECK (findProcessor ("moshGate")->numParams == 5);
    CHECK (findProcessor ("moshGate", 1) == nullptr);
}

TEST_CASE ("schema 2 accepts every native processor, alone, with its values resolved", "[track-preset][schema2]")
{
    for (int i = 0; i < (int) std::size (kSchema2Stages); ++i)
    {
        const auto r = parseTrackPreset (oneStage (i));
        INFO (kProcessors[i].type << ": " << r.error);
        REQUIRE (r.ok);
        CHECK (r.preset.schema == 2);
        REQUIRE (r.preset.stages.size() == 1);
        const auto& st = r.preset.stages[0];
        CHECK (st.processor == &kProcessors[i]);
        int inSchema2 = 0;   // re-specified 2026-12-15: AutoTune's detune is newer than this
        for (int k = 0; k < kProcessors[i].numParams; ++k)
            inSchema2 += kProcessors[i].params[k].sinceSchema <= 2 ? 1 : 0;
        CHECK ((int) st.params.size() == inSchema2);
        CHECK (inSchema2 == kProcessors[i].numParams - (juce::String (kProcessors[i].type) == "moshAutoTune" ? 1 : 0));
        CHECK ((int) st.state.size() == kProcessors[i].numState);
    }

    // Spot values, so "parses" also means "means what it says".
    auto r = parseTrackPreset (oneStage (0));
    REQUIRE (r.ok);
    REQUIRE (r.preset.stages[0].findState ("slope") != nullptr);
    CHECK (r.preset.stages[0].findState ("slope")->value.isInt());
    CHECK ((int) r.preset.stages[0].findState ("slope")->value == 24);

    r = parseTrackPreset (oneStage (4));   // reverb: percentages become fractions
    REQUIRE (r.ok);
    CHECK (r.preset.stages[0].bypassed);
    CHECK (r.preset.stages[0].params[0].native == Approx (0.45f));
    CHECK (r.preset.stages[0].params[2].native == Approx (0.20f));

    r = parseTrackPreset (oneStage (5));   // delay: the length is an integer in ms
    REQUIRE (r.ok);
    CHECK (r.preset.stages[0].state[0].value.isInt());
    CHECK ((int) r.preset.stages[0].state[0].value == 375);
    CHECK (r.preset.stages[0].params[1].native == Approx (0.25f));

    r = parseTrackPreset (oneStage (6));   // chorus: no parameters, four numbers
    REQUIRE (r.ok);
    CHECK (r.preset.stages[0].params.empty());
    CHECK (r.preset.stages[0].state[3].value.isDouble());
    CHECK ((double) r.preset.stages[0].state[3].value == 0.35);
    CHECK (juce::String (r.preset.stages[0].state[3].spec->stateProp) == "mixProportion");

    r = parseTrackPreset (oneStage (3));   // EQ: phase invert is typed state
    REQUIRE (r.ok);
    CHECK ((bool) r.preset.stages[0].state[0].value);
}

TEST_CASE ("schema 2 holds a full eight-stage chain", "[track-preset][schema2]")
{
    const auto r = parseTrackPreset (schema2Doc ({ 0, 3, 1, 9, 6, 7, 5, 4 }));
    INFO (r.error);
    REQUIRE (r.ok);
    REQUIRE (r.preset.stages.size() == 8);
    CHECK (juce::String (r.preset.stages[7].processor->type) == "reverb");
    CHECK_FALSE (parseTrackPreset (schema2Doc ({ 0, 3, 1, 9, 6, 7, 5, 4, 8 })).ok);   // nine
}

TEST_CASE ("schema 2 REQUIRES the filter slope; schema 1 still cannot name one", "[track-preset][schema2]")
{
    // Missing under schema 2.
    auto d = oneStage (0); obj (stage (d, 0)["state"]).removeProperty ("slope");
    auto r = parseTrackPreset (d);
    CHECK_FALSE (r.ok);
    CHECK (r.error.contains ("slope"));

    // A valid schema-1 document relabelled as schema 2 is refused for exactly that.
    d = validDoc(); obj (d).setProperty ("schema", 2);
    r = parseTrackPreset (d);
    CHECK_FALSE (r.ok);
    CHECK (r.error.contains ("slope"));

    // Every slope on the grid is accepted and nothing else is; nothing is snapped.
    for (int slope : { 6, 12, 18, 24, 30, 36, 42, 48 })
    {
        d = oneStage (0); obj (stage (d, 0)["state"]).setProperty ("slope", slope);
        INFO (slope);
        CHECK (parseTrackPreset (d).ok);
    }
    for (juce::var bad : { juce::var (0), juce::var (7), juce::var (25), juce::var (54), juce::var (12.5),
                           juce::var ("24"), juce::var (true), juce::var (-6) })
    {
        d = oneStage (0); obj (stage (d, 0)["state"]).setProperty ("slope", bad);
        r = parseTrackPreset (d);
        INFO (bad.toString());
        CHECK_FALSE (r.ok);
        CHECK (r.error.contains ("slope"));
    }
    d = oneStage (0); obj (stage (d, 0)["state"]).setProperty ("slope", 24.0);   // a whole-number double is 24
    CHECK (parseTrackPreset (d).ok);

    // Schema 1: the key is unknown, and a parsed schema-1 filter stage has no slope.
    d = validDoc(); obj (stage (d, 0)["state"]).setProperty ("slope", 12);
    r = parseTrackPreset (d);
    CHECK_FALSE (r.ok);
    CHECK (r.error.contains ("slope"));
    r = parseTrackPreset (validDoc());
    REQUIRE (r.ok);
    CHECK (r.preset.schema == 1);
    CHECK (r.preset.stages[0].state.size() == 1);
    CHECK (r.preset.stages[0].findState ("slope") == nullptr);
}

TEST_CASE ("schema 1 still refuses every schema-2 processor", "[track-preset][schema2]")
{
    for (int i = 0; i < (int) std::size (kProcessors); ++i)
    {
        if (kProcessors[i].sinceSchema <= 1)
            continue;
        auto d = oneStage (i); obj (d).setProperty ("schema", 1);
        const auto r = parseTrackPreset (d);
        INFO (kProcessors[i].type);
        CHECK_FALSE (r.ok);
        CHECK (r.error.contains ("unsupported processor"));
        CHECK (findProcessor (kProcessors[i].type, 1) == nullptr);
        CHECK (findProcessor (kProcessors[i].type, 2) == &kProcessors[i]);
    }
    CHECK (findProcessor ("compressor", 1) != nullptr);
}

TEST_CASE ("schema 2 numeric state is strict: a number in range, an integer on its grid", "[track-preset][schema2]")
{
    auto chorus = [] (const char* key, juce::var v)
    {
        auto d = oneStage (6); obj (stage (d, 0)["state"]).setProperty (key, v);
        return parseTrackPreset (d);
    };
    CHECK (chorus ("depthMs", 0.1).ok);      // both ends are inside
    CHECK (chorus ("depthMs", 20).ok);       // an integer literal is a number
    CHECK (chorus ("depthMs", (double) 0.1f).ok);   // what a float 0.1 reads back as
    auto r = chorus ("depthMs", 0.05);
    CHECK_FALSE (r.ok);
    CHECK (r.error.contains ("depthMs"));
    CHECK_FALSE (chorus ("depthMs", 20.5).ok);
    CHECK_FALSE (chorus ("mix", 1.01).ok);
    CHECK_FALSE (chorus ("mix", -0.01).ok);
    CHECK_FALSE (chorus ("mix", "0.5").ok);
    CHECK_FALSE (chorus ("mix", true).ok);
    CHECK_FALSE (chorus ("mix", std::numeric_limits<double>::quiet_NaN()).ok);
    CHECK_FALSE (chorus ("mix", std::numeric_limits<double>::infinity()).ok);

    auto d = oneStage (6); obj (stage (d, 0)["state"]).removeProperty ("width");
    CHECK_FALSE (parseTrackPreset (d).ok);                       // every key is required
    d = oneStage (6); obj (stage (d, 0)["state"]).setProperty ("mixProportion", 0.5);
    CHECK_FALSE (parseTrackPreset (d).ok);                       // the property name is not the key
    d = oneStage (6); obj (stage (d, 0)["params"]).setProperty ("depth", 1);
    CHECK_FALSE (parseTrackPreset (d).ok);                       // a chorus has no parameters

    auto phaser = [] (const char* key, juce::var v)
    {
        auto d2 = oneStage (7); obj (stage (d2, 0)["state"]).setProperty (key, v);
        return parseTrackPreset (d2).ok;
    };
    CHECK (phaser ("feedback", -0.95));
    CHECK (phaser ("feedback", (double) 0.95f));
    CHECK_FALSE (phaser ("feedback", 0.96));
    CHECK_FALSE (phaser ("rate", 0.04));
    CHECK_FALSE (phaser ("depth", 8.1));

    auto delay = [] (juce::var v)
    {
        auto d2 = oneStage (5); obj (stage (d2, 0)["state"]).setProperty ("lengthMs", v);
        return parseTrackPreset (d2).ok;
    };
    CHECK (delay (1));
    CHECK (delay (2000));
    CHECK_FALSE (delay (0));
    CHECK_FALSE (delay (2001));
    CHECK_FALSE (delay (150.5));
    CHECK_FALSE (delay ("150"));

    // Parameters of the new rows keep the rule the old ones have: range, unit, all present.
    d = oneStage (5); obj (stage (d, 0)["params"]["feedback"]).setProperty ("value", -31);
    CHECK_FALSE (parseTrackPreset (d).ok);
    d = oneStage (8); obj (stage (d, 0)["params"]["semitones up"]).setProperty ("value", 24.5);
    CHECK_FALSE (parseTrackPreset (d).ok);
    d = oneStage (9); obj (stage (d, 0)["params"]["ceiling"]).setProperty ("value", 0.5);
    CHECK_FALSE (parseTrackPreset (d).ok);
    d = oneStage (4); obj (stage (d, 0)["params"]["wet level"]).setProperty ("unit", "dB");
    CHECK_FALSE (parseTrackPreset (d).ok);
    d = oneStage (3); obj (stage (d, 0)["params"]).removeProperty ("Mid Q 2");
    CHECK_FALSE (parseTrackPreset (d).ok);
    d = oneStage (3); obj (stage (d, 0)["state"]).setProperty ("phaseInvert", 1);
    CHECK_FALSE (parseTrackPreset (d).ok);
    d = oneStage (10); obj (stage (d, 0)["params"]["max cuts"]).setProperty ("value", 5);
    CHECK_FALSE (parseTrackPreset (d).ok);

    // The Gate: its five, in range, and nothing a later version might add.
    REQUIRE (parseTrackPreset (oneStage (11)).ok);
    d = oneStage (11); obj (stage (d, 0)["params"]["threshold"]).setProperty ("value", 0.5);
    CHECK_FALSE (parseTrackPreset (d).ok);
    d = oneStage (11); obj (stage (d, 0)["params"]["range"]).setProperty ("value", -81);
    CHECK_FALSE (parseTrackPreset (d).ok);
    d = oneStage (11); obj (stage (d, 0)["params"]["attack"]).setProperty ("value", 0.05);
    CHECK_FALSE (parseTrackPreset (d).ok);
    d = oneStage (11); obj (stage (d, 0)["params"]).removeProperty ("hold");
    CHECK_FALSE (parseTrackPreset (d).ok);
    d = oneStage (11); obj (stage (d, 0)["params"]).setProperty ("hysteresis", juce::JSON::parse (R"({ "value": 3, "unit": "dB" })"));
    CHECK_FALSE (parseTrackPreset (d).ok);
}

namespace
{
    // Two parsed presets say the same thing: same header, same stages, bit-equal values.
    void requireSamePreset (const TrackPreset& a, const TrackPreset& b)
    {
        CHECK (a.schema == b.schema);
        CHECK (a.id == b.id);
        CHECK (a.revision == b.revision);
        CHECK (a.name == b.name);
        CHECK (a.targetTrackType == b.targetTrackType);
        CHECK (juce::JSON::toString (a.provenance) == juce::JSON::toString (b.provenance));
        CHECK (juce::JSON::toString (a.validation) == juce::JSON::toString (b.validation));
        REQUIRE (a.stages.size() == b.stages.size());
        for (size_t si = 0; si < a.stages.size(); ++si)
        {
            const auto& x = a.stages[si]; const auto& y = b.stages[si];
            INFO ("stage " << si << " " << x.processor->type);
            CHECK (x.processor == y.processor);
            CHECK (x.bypassed == y.bypassed);
            REQUIRE (x.params.size() == y.params.size());
            for (size_t i = 0; i < x.params.size(); ++i)
            {
                INFO (x.params[i].spec->id);
                CHECK (x.params[i].spec == y.params[i].spec);
                CHECK (x.params[i].canonical == y.params[i].canonical);   // exact, not Approx
                CHECK (x.params[i].native == y.params[i].native);
            }
            REQUIRE (x.state.size() == y.state.size());
            for (size_t i = 0; i < x.state.size(); ++i)
            {
                INFO (x.state[i].spec->key);
                CHECK (x.state[i].spec == y.state[i].spec);
                CHECK (x.state[i].value.isDouble() == y.state[i].value.isDouble());
                CHECK (x.state[i].value.isInt() == y.state[i].value.isInt());
                CHECK (x.state[i].value.isBool() == y.state[i].value.isBool());
                CHECK (x.state[i].value.equalsWithSameType (y.state[i].value));
            }
        }
    }
}

TEST_CASE ("serialise then parse is the identity for every processor, as a document and as file text", "[track-preset][schema2][serialize]")
{
    for (int i = 0; i < (int) std::size (kSchema2Stages); ++i)
    {
        const auto first = parseTrackPreset (oneStage (i));
        INFO (kProcessors[i].type << ": " << first.error);
        REQUIRE (first.ok);

        const auto again = parseTrackPreset (serializeTrackPreset (first.preset));
        INFO (again.error);
        REQUIRE (again.ok);
        requireSamePreset (first.preset, again.preset);

        const auto fromText = parseTrackPresetText (trackPresetToText (first.preset));
        INFO (fromText.error);
        REQUIRE (fromText.ok);
        requireSamePreset (first.preset, fromText.preset);
    }

    // A schema-1 preset serialises as schema 1 (no slope appears from nowhere).
    const auto one = parseTrackPreset (validDoc());
    REQUIRE (one.ok);
    const auto doc = serializeTrackPreset (one.preset);
    CHECK ((int) doc["schema"] == 1);
    CHECK_FALSE (doc["stages"][0]["state"].hasProperty ("slope"));
    const auto oneAgain = parseTrackPreset (doc);
    REQUIRE (oneAgain.ok);
    requireSamePreset (one.preset, oneAgain.preset);
}

TEST_CASE ("file text keeps awkward values exactly: what a float parameter reads back as survives the file", "[track-preset][schema2][serialize]")
{
    // The values a save captures are floats widened to double (0.1f is 0.100000001490116...),
    // and a dB or ratio conversion of one (20*log10 of a float). 15 decimal places would
    // not bring every one of these back bit-equal.
    auto parsed = parseTrackPreset (schema2Doc ({ 1, 6, 9 }));
    REQUIRE (parsed.ok);
    auto preset = parsed.preset;
    const float gain = 0.0316228f;
    preset.stages[0].params[0].canonical = 20.0 * std::log10 ((double) gain);      // threshold, dB
    preset.stages[0].params[1].canonical = 1.0 / (double) 0.3f;                    // ratio
    preset.stages[0].params[2].canonical = (double) 12.3456789f;                   // attack, ms
    preset.stages[1].state[0].value = (double) 0.1f;                               // chorus depth
    preset.stages[1].state[3].value = (double) (1.0f / 3.0f);                      // chorus mix
    preset.stages[2].params[1].canonical = (double) -0.7f;                         // ceiling, dB

    const auto text = trackPresetToText (preset);
    const auto back = parseTrackPresetText (text);
    INFO (back.error);
    INFO (text);
    REQUIRE (back.ok);
    CHECK (back.preset.stages[0].params[0].canonical == preset.stages[0].params[0].canonical);
    CHECK (back.preset.stages[0].params[1].canonical == preset.stages[0].params[1].canonical);
    CHECK (back.preset.stages[0].params[2].canonical == preset.stages[0].params[2].canonical);
    CHECK ((double) back.preset.stages[1].state[0].value == (double) 0.1f);
    CHECK ((double) back.preset.stages[1].state[3].value == (double) (1.0f / 3.0f));
    CHECK (back.preset.stages[2].params[1].canonical == (double) -0.7f);
    // And the value the engine would hold is the float the save read.
    CHECK (back.preset.stages[0].params[0].native == Approx (gain).epsilon (1.0e-6));
    CHECK (back.preset.stages[0].params[1].native == Approx (0.3f).epsilon (1.0e-6));

    // The document's key order is the bundled files' order.
    const auto doc = serializeTrackPreset (preset);
    juce::StringArray keys;
    for (auto& p : doc.getDynamicObject()->getProperties()) keys.add (p.name.toString());
    CHECK (keys.joinIntoString (",") == "kind,schema,id,revision,name,provenance,validation,target,stages");
}

TEST_CASE ("resolveUserPresetRoot: a harness never resolves the owner's library, even through the override", "[track-preset][isolation]")
{
    const juce::File home ("/Users/someone");
    const juce::File session ("/Users/someone/Library/Mosh/_harness/run-1");
    const auto ownerLibrary = home.getChildFile ("Library/Mosh/presets");
    const auto sessionRoot = session.getChildFile ("presets-user");

    // no override: the session rule
    CHECK (resolveUserPresetRoot ({}, false, session, home) == sessionRoot);
    CHECK (resolveUserPresetRoot ({}, true, session, home) == ownerLibrary);
    CHECK (resolveUserPresetRoot ("relative/dir", false, session, home) == sessionRoot);

    // an override elsewhere wins for both
    CHECK (resolveUserPresetRoot ("/tmp/presets-x", false, session, home) == juce::File ("/tmp/presets-x"));
    CHECK (resolveUserPresetRoot ("  /tmp/presets-x  ", true, session, home) == juce::File ("/tmp/presets-x"));

    // an override that is the owner's library, or inside it, is ignored by a harness...
    CHECK (resolveUserPresetRoot (ownerLibrary.getFullPathName(), false, session, home) == sessionRoot);
    CHECK (resolveUserPresetRoot (ownerLibrary.getFullPathName() + "/", false, session, home) == sessionRoot);
    CHECK (resolveUserPresetRoot (ownerLibrary.getChildFile ("track-chain").getFullPathName(), false, session, home) == sessionRoot);
    // ...a sibling whose name merely starts the same is not "inside"...
    CHECK (resolveUserPresetRoot (ownerLibrary.getFullPathName() + "-copy", false, session, home)
               == juce::File (ownerLibrary.getFullPathName() + "-copy"));
    // ...and the owner's own session may point it there.
    CHECK (resolveUserPresetRoot (ownerLibrary.getFullPathName(), true, session, home) == ownerLibrary);
}

TEST_CASE ("resolveUserPresetRoot: an override that is a link into the owner's library is ignored by a harness", "[track-preset][isolation]")
{
    // Everything lives in a temp directory: `home` is a made-up home there, so "the owner's
    // library" below is <temp>/home/Library/Mosh/presets and the real one is never touched.
    const auto root = juce::File::getSpecialLocation (juce::File::tempDirectory)
                          .getChildFile ("mosh-preset-root-" + juce::String::toHexString (juce::Random::getSystemRandom().nextInt64()));
    struct Cleanup { juce::File dir; ~Cleanup() { dir.deleteRecursively(); } } cleanup { root };
    const auto home = root.getChildFile ("home");
    const auto ownerLibrary = home.getChildFile ("Library/Mosh/presets");
    const auto elsewhere = root.getChildFile ("elsewhere");
    const auto session = root.getChildFile ("session");
    const auto sessionRoot = session.getChildFile ("presets-user");
    REQUIRE (ownerLibrary.getChildFile ("track-chain").createDirectory().wasOk());
    REQUIRE (elsewhere.createDirectory().wasOk());

    const auto toLibrary = root.getChildFile ("link-to-library");          // -> the library itself
    const auto toMoshDir = root.getChildFile ("link-to-mosh");             // -> its parent
    const auto toLink = root.getChildFile ("link-to-link");                // -> the first link
    const auto toElsewhere = root.getChildFile ("link-to-elsewhere");
    REQUIRE (ownerLibrary.createSymbolicLink (toLibrary, true));
    REQUIRE (ownerLibrary.getParentDirectory().createSymbolicLink (toMoshDir, true));
    REQUIRE (toLibrary.createSymbolicLink (toLink, true));
    REQUIRE (elsewhere.createSymbolicLink (toElsewhere, true));
    REQUIRE (toLibrary.isSymbolicLink());

    auto resolve = [&] (const juce::File& override, bool owner)
    {
        return resolveUserPresetRoot (override.getFullPathName(), owner, session, home);
    };
    // the link is the library; a path under the link is inside it
    CHECK (resolve (toLibrary, false) == sessionRoot);
    CHECK (resolve (toLibrary.getChildFile ("track-chain"), false) == sessionRoot);
    // a PARENT of the override is the link
    CHECK (resolve (toMoshDir.getChildFile ("presets"), false) == sessionRoot);
    CHECK (resolve (toMoshDir.getChildFile ("presets/track-chain/not-there-yet"), false) == sessionRoot);
    // a link to a link
    CHECK (resolve (toLink, false) == sessionRoot);
    // a link that leads somewhere else is an ordinary override, and so is a neighbour
    // of the library reached through a link
    CHECK (resolve (toElsewhere, false) == toElsewhere);
    CHECK (resolve (toMoshDir.getChildFile ("presets-copy"), false) == toMoshDir.getChildFile ("presets-copy"));
    // the owner's own session may use any of them
    CHECK (resolve (toLibrary, true) == toLibrary);

   #if ! JUCE_WINDOWS
    // macOS's data-volume spelling of the library is the library (no link in the path);
    // pure path arithmetic, so it is checked wherever paths are POSIX.
    {
        const juce::File plainHome ("/Users/nobody-mosh-test");
        const juce::File aliased ("/System/Volumes/Data/Users/nobody-mosh-test/Library/Mosh/presets");
        CHECK (resolveUserPresetRoot (aliased.getFullPathName(), false, session, plainHome) == sessionRoot);
        CHECK (resolveUserPresetRoot (aliased.getChildFile ("track-chain").getFullPathName(), false, session, plainHome) == sessionRoot);
        const juce::File aliasedNeighbour ("/System/Volumes/Data/Users/nobody-mosh-test/Library/Mosh/presets-copy");
        CHECK (resolveUserPresetRoot (aliasedNeighbour.getFullPathName(), false, session, plainHome) == aliasedNeighbour);
    }
   #endif

    // nothing was written anywhere by asking
    CHECK (ownerLibrary.getNumberOfChildFiles (juce::File::findFilesAndDirectories) == 1);
    CHECK_FALSE (session.exists());
}

TEST_CASE ("slugForName: lowercase a-z 0-9, runs of anything else become one dash", "[track-preset][schema2][slug]")
{
    CHECK (slugForName ("My Vox") == "my-vox");
    CHECK (slugForName ("  My   Vox!  ") == "my-vox");
    CHECK (slugForName ("My Vox!") == slugForName ("my vox"));       // these two collide, by design
    CHECK (slugForName ("Lead #2 (bright)") == "lead-2-bright");
    CHECK (slugForName ("--a--b--") == "a-b");
    CHECK (slugForName ("ABC123") == "abc123");
    CHECK (slugForName ("../../etc/passwd") == "etc-passwd");
    CHECK (slugForName (juce::String::fromUTF8 ("Se\xc3\xb1orita")) == "se-orita");
    CHECK (slugForName ("") == "");
    CHECK (slugForName ("   ") == "");

    // At most 59 characters, never ending on a dash, so "user." + slug is a legal id.
    const auto longSlug = slugForName (juce::String::repeatedString ("abcdefghi ", 10));
    CHECK (longSlug.length() == 59);
    CHECK_FALSE (longSlug.endsWithChar ('-'));
    CHECK (slugForName (juce::String::repeatedString ("a", 58) + " bcd") == juce::String::repeatedString ("a", 58));
    CHECK (slugForName (juce::String::repeatedString ("x", 64)).length() == 59);

    // Every slug is made only of id characters.
    for (auto name : { "My Vox", "a_b.c", "Tab\tNew\nLine", "100%", "preset-deadbeef" })
        for (auto c : slugForName (name))
            CHECK (((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-'));
}

TEST_CASE ("slugForName: a name with nothing to keep gets a stable hash slug", "[track-preset][schema2][slug]")
{
    const auto bangs = slugForName ("!!!");
    CHECK (bangs.startsWith ("preset-"));
    CHECK (bangs.length() == 15);
    CHECK (bangs == slugForName ("  !!!  "));      // trimmed first, so the same name
    CHECK (bangs != slugForName ("???"));
    // FNV-1a 32 of the UTF-8 bytes, pinned so the mock can compute the same file name.
    CHECK (slugForName ("!!!") == "preset-2d53a722");
    CHECK (slugForName ("a") == "a");               // not hashed when anything is kept
    const auto kana = slugForName (juce::String::fromUTF8 ("\xe3\x83\x9c\xe3\x83\xbc\xe3\x82\xab\xe3\x83\xab"));
    CHECK (kana.startsWith ("preset-"));
    CHECK (kana.length() == 15);
    CHECK (kana != bangs);
    for (auto c : kana.substring (7))
        CHECK (((c >= 'a' && c <= 'f') || (c >= '0' && c <= '9')));

    // A parsed preset accepts "user." + any slug as its id.
    for (auto name : { "My Vox", "!!!", "Lead #2 (bright)" })
    {
        auto d = oneStage (0);
        obj (d).setProperty ("id", "user." + slugForName (name));
        CHECK (parseTrackPreset (d).ok);
    }
}

// ── an AutoTune keeps its key (2026-12-14) ──────────────────────────────────────────────
TEST_CASE ("isTunerKeyParam: true for exactly the AutoTune's root and scale", "[track-preset][autotune][key]")
{
    int keyParams = 0;
    for (const auto& processor : kProcessors)
        for (int i = 0; i < processor.numParams; ++i)
        {
            const auto& param = processor.params[i];
            const bool expected = juce::String (processor.type) == "moshAutoTune"
                               && (juce::String (param.id) == "root" || juce::String (param.id) == "scale");
            INFO (processor.type << "." << param.id);
            CHECK (isTunerKeyParam (processor, param) == expected);
            keyParams += isTunerKeyParam (processor, param) ? 1 : 0;
        }
    CHECK (keyParams == 2);
}

TEST_CASE ("isTunerTuningParam: the key and the detune, and nothing else", "[track-preset][autotune][key][schema3]")
{
    juce::StringArray tuning;
    for (const auto& processor : kProcessors)
        for (int i = 0; i < processor.numParams; ++i)
            if (isTunerTuningParam (processor, processor.params[i]))
                tuning.add (juce::String (processor.type) + "." + processor.params[i].id);
    CHECK (tuning.joinIntoString (",") == "moshAutoTune.root,moshAutoTune.scale,moshAutoTune.detune");
}

// ── schema 3 (2026-12-15): AutoTune's detune ────────────────────────────────────────────
namespace
{
    juce::var schema3Tuner (juce::var detuneValue, const char* unit = "cents")
    {
        auto d = oneStage (2);
        obj (d).setProperty ("schema", 3);
        auto* p = new juce::DynamicObject();
        p->setProperty ("value", detuneValue);
        p->setProperty ("unit", unit);
        obj (stage (d, 0)["params"]).setProperty ("detune", juce::var (p));
        return d;
    }
}

TEST_CASE ("schema 3 REQUIRES the AutoTune's detune, in whole cents within 100", "[track-preset][autotune][schema3]")
{
    CHECK (kSchema == 3);
    const auto r = parseTrackPreset (schema3Tuner (-20));
    INFO (r.error);
    REQUIRE (r.ok);
    CHECK (r.preset.schema == 3);
    REQUIRE (r.preset.stages[0].params.size() == 10);
    const auto* detune = r.preset.stages[0].findParam ("detune");
    REQUIRE (detune != nullptr);
    CHECK (detune->native == -20.0f);
    CHECK (juce::String (detune->spec->stateProp) == "moshAutoTuneDetune");

    for (int ok : { -100, -1, 0, 1, 100 })
        CHECK (parseTrackPreset (schema3Tuner (ok)).ok);
    for (const juce::var& bad : { juce::var (-101), juce::var (101), juce::var (12.5), juce::var ("20"), juce::var (true) })
    {
        INFO (bad.toString());
        const auto refused = parseTrackPreset (schema3Tuner (bad));
        CHECK_FALSE (refused.ok);
        CHECK (refused.error.contains ("detune"));
    }
    CHECK_FALSE (parseTrackPreset (schema3Tuner (20, "semitones")).ok);

    // Not stated under schema 3: refused, never defaulted.
    auto missing = oneStage (2); obj (missing).setProperty ("schema", 3);
    const auto none = parseTrackPreset (missing);
    CHECK_FALSE (none.ok);
    CHECK (none.error.contains ("detune"));
}

TEST_CASE ("a file older than schema 3 cannot name a detune and parses without one", "[track-preset][autotune][schema3]")
{
    for (int schema : { 1, 2 })
    {
        INFO ("schema " << schema);
        auto old = oneStage (2); obj (old).setProperty ("schema", schema);
        const auto r = parseTrackPreset (old);
        INFO (r.error);
        REQUIRE (r.ok);
        CHECK (r.preset.stages[0].params.size() == 9);
        CHECK (r.preset.stages[0].findParam ("detune") == nullptr);
        // ...and it is written back as the file it was, with no detune from nowhere.
        CHECK_FALSE (serializeTrackPreset (r.preset)["stages"][0]["params"].hasProperty ("detune"));

        auto early = schema3Tuner (0); obj (early).setProperty ("schema", schema);
        const auto refused = parseTrackPreset (early);
        CHECK_FALSE (refused.ok);
        CHECK (refused.error.contains ("unknown key: detune"));
    }
}

TEST_CASE ("a schema-3 chain survives the file exactly, and every other processor is schema 2's", "[track-preset][schema3][serialize]")
{
    const auto first = parseTrackPreset (schema3Tuner (37));
    REQUIRE (first.ok);
    const auto again = parseTrackPresetText (trackPresetToText (first.preset));
    INFO (again.error);
    REQUIRE (again.ok);
    requireSamePreset (first.preset, again.preset);

    for (int i = 0; i < (int) std::size (kProcessors); ++i)
    {
        if (juce::String (kProcessors[i].type) == "moshAutoTune")
            continue;
        INFO (kProcessors[i].type);
        auto d = oneStage (i); obj (d).setProperty ("schema", 3);
        CHECK (parseTrackPreset (d).ok);
    }
}

namespace
{
    TrackPreset presetOf (std::initializer_list<const char*> types)
    {
        TrackPreset p;
        for (auto* t : types)
        {
            Stage s;
            s.processor = findProcessor (t);
            REQUIRE (s.processor != nullptr);
            p.stages.push_back (s);
        }
        return p;
    }
}

TEST_CASE ("firstTunerStage: the first AutoTune stage, or -1", "[track-preset][autotune][key]")
{
    CHECK (firstTunerStage (presetOf ({ "lowpass", "compressor" })) == -1);
    CHECK (firstTunerStage (presetOf ({ "moshAutoTune", "lowpass", "compressor" })) == 0);
    CHECK (firstTunerStage (presetOf ({ "lowpass", "moshAutoTune", "moshAutoTune" })) == 1);
}

TEST_CASE ("tunerToKeep: which AutoTune already on the track an apply keeps", "[track-preset][autotune][key]")
{
    const auto tuned = presetOf ({ "moshAutoTune", "lowpass", "compressor" });
    const auto clean = presetOf ({ "lowpass", "compressor" });
    const std::vector<RackEntry> userTuner { { "lowpass", "" }, { "moshAutoTune", "" } };

    SECTION ("a preset without an AutoTune keeps none")
    {
        CHECK (tunerToKeep (userTuner, clean) == -1);
    }
    SECTION ("a rack without an AutoTune has none to keep")
    {
        CHECK (tunerToKeep ({ { "lowpass", "mosh.clean-lead" }, { "compressor", "mosh.clean-lead" } }, tuned) == -1);
        CHECK (tunerToKeep ({}, tuned) == -1);
    }
    SECTION ("an untagged-only rack keeps the first of the user's tuners")
    {
        CHECK (tunerToKeep (userTuner, tuned) == 1);
        CHECK (tunerToKeep ({ { "moshAutoTune", "" }, { "moshAutoTune", "" } }, tuned) == 0);
    }
    SECTION ("a tagged tuner wins over an earlier untagged one")
    {
        CHECK (tunerToKeep ({ { "moshAutoTune", "" }, { "lowpass", "" }, { "moshAutoTune", "user.my-lead" } }, tuned) == 2);
    }
    SECTION ("with two tagged tuners the first wins")
    {
        CHECK (tunerToKeep ({ { "moshAutoTune", "mosh.tuned-lead" }, { "moshAutoTune", "user.x" } }, tuned) == 0);
    }
}

TEST_CASE ("tunerSeedFromSongKey: a new tuner takes an explicit major or minor song key", "[track-preset][autotune][key]")
{
    const auto fMinor = tunerSeedFromSongKey (true, 5, "minor");
    CHECK (fMinor.root == 5);
    CHECK (fMinor.scale == 2);
    const auto dMajor = tunerSeedFromSongKey (true, 2, "major");
    CHECK (dMajor.root == 2);
    CHECK (dMajor.scale == 1);
    CHECK (tunerSeedFromSongKey (false, 5, "minor").root == -1);   // nobody chose a key: the file's stands
    CHECK (tunerSeedFromSongKey (true, -1, "minor").root == -1);   // not a pitch class
    CHECK (tunerSeedFromSongKey (true, 12, "minor").root == -1);
    CHECK (tunerSeedFromSongKey (true, 5, "dorian").root == -1);   // no AutoTune scale for it
}
